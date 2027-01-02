'use strict';

const http = require('node:http');
const {
  createHash,
  createHmac,
  timingSafeEqual
} = require('node:crypto');

const BODY_LIMIT_BYTES = 64 * 1024;
const REQUEST_WINDOW_MS = 60 * 1000;
const REQUEST_LIMIT = 30;
const MAX_ORDER_INR = 10_000_000;
const CURRENCY_RATES_INR = Object.freeze({
  INR: 1,
  USD: 0.010682,
  EUR: 0.00985,
  GBP: 0.00842,
  CHF: 0.00938,
  JPY: 1.66,
  AED: 0.0392,
  SGD: 0.0143,
  CAD: 0.0151,
  AUD: 0.0168
});
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY']);
const PLAN_PRICES_INR = Object.freeze({
  'Pro Robotics': new Set([999, 799]),
  'Enterprise Fleet': new Set([4999, 3999])
});
const SHOP_CATALOG = Object.freeze({
  'sp-mg996': { price: 299, bulk: 210 },
  'sp-grip': { price: 649, bulk: 480 },
  'sp-lidar-mnt': { price: 899, bulk: 650 },
  'sp-wrist': { price: 2450, bulk: 1850 },
  'sp-gimbal': { price: 540, bulk: 390 },
  'sp-rplidar': { price: 24900, bulk: 21800 },
  'sp-realsense': { price: 32500, bulk: 28900 },
  'sp-bmi088': { price: 1850, bulk: 1350 },
  'sp-odrive': { price: 14900, bulk: 12400 },
  'sp-harm': { price: 48500, bulk: 42000 },
  'sp-bms': { price: 8900, bulk: 7200 },
  'sp-stm32': { price: 4200, bulk: 3400 }
});
const DEFAULT_ORIGINS = [
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:8765',
  'http://127.0.0.1:8765'
];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function providerReady(config, provider) {
  if (config.mode === 'live' && !config.livePaymentsEnabled) return false;
  if (provider === 'razorpay') {
    const prefix = config.mode === 'live' ? 'rzp_live_' : 'rzp_test_';
    return config.razorpayKeyId.startsWith(prefix) && Boolean(config.razorpayKeySecret);
  }
  if (provider === 'stripe') {
    const prefix = config.mode === 'live' ? 'sk_live_' : 'sk_test_';
    const publicPrefix = config.mode === 'live' ? 'pk_live_' : 'pk_test_';
    return config.stripeSecretKey.startsWith(prefix)
      && config.stripePublishableKey.startsWith(publicPrefix);
  }
  if (provider === 'paypal') {
    return Boolean(config.paypalClientId && config.paypalClientSecret);
  }
  return false;
}

function readConfig(env) {
  const mode = (env.PAYMENT_MODE || 'test').toLowerCase();
  if (mode !== 'test' && mode !== 'live') {
    throw new Error('PAYMENT_MODE must be "test" or "live".');
  }
  const port = Number(env.PAYMENT_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PAYMENT_PORT must be an integer from 1 to 65535.');
  }
  const allowedOrigins = (env.PAYMENT_ALLOWED_ORIGINS || DEFAULT_ORIGINS.join(','))
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  for (const origin of allowedOrigins) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`Invalid origin in PAYMENT_ALLOWED_ORIGINS: ${origin}`);
    }
    if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(`Invalid origin in PAYMENT_ALLOWED_ORIGINS: ${origin}`);
    }
  }
  return {
    host: env.PAYMENT_HOST || '127.0.0.1',
    port,
    mode,
    livePaymentsEnabled: env.ALLOW_LIVE_PAYMENTS === 'true',
    allowedOrigins: new Set(allowedOrigins),
    razorpayKeyId: (env.RAZORPAY_KEY_ID || '').trim(),
    razorpayKeySecret: (env.RAZORPAY_KEY_SECRET || '').trim(),
    stripeSecretKey: (env.STRIPE_SECRET_KEY || '').trim(),
    stripePublishableKey: (env.STRIPE_PUBLISHABLE_KEY || '').trim(),
    paypalClientId: (env.PAYPAL_CLIENT_ID || '').trim(),
    paypalClientSecret: (env.PAYPAL_CLIENT_SECRET || '').trim()
  };
}

function resolveOrder(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HttpError(400, 'A JSON order is required.');
  }

  if (Array.isArray(payload.items)) {
    if (payload.items.length < 1 || payload.items.length > 12) {
      throw new HttpError(400, 'The cart must contain between 1 and 12 supported items.');
    }
    const seen = new Set();
    let subtotal = 0;
    const items = payload.items.map(item => {
      if (!item || typeof item.id !== 'string' || seen.has(item.id)) {
        throw new HttpError(400, 'Cart item identifiers must be valid and unique.');
      }
      const catalogItem = SHOP_CATALOG[item.id];
      if (!catalogItem) throw new HttpError(400, `Unsupported cart item: ${item.id}`);
      if (!Number.isSafeInteger(item.qty) || item.qty < 1 || item.qty > 1000) {
        throw new HttpError(400, `Invalid quantity for ${item.id}.`);
      }
      seen.add(item.id);
      const unitPrice = item.qty >= 25 ? catalogItem.bulk : catalogItem.price;
      subtotal += unitPrice * item.qty;
      return { id: item.id, qty: item.qty, unitPrice };
    });
    const amountInr = subtotal + Math.round(subtotal * 0.18);
    if (amountInr > MAX_ORDER_INR || !Number.isSafeInteger(amountInr)) {
      throw new HttpError(400, 'The order amount exceeds the supported limit.');
    }
    if (payload.amountInr !== amountInr) {
      throw new HttpError(400, 'The cart total changed. Refresh the cart and try again.');
    }
    return { planName: 'Robot Parts Shop Order', amountInr, items };
  }

  const planName = payload.planName;
  const amountInr = payload.amountInr;
  if (typeof planName !== 'string' || !PLAN_PRICES_INR[planName]) {
    throw new HttpError(400, 'This order is not a supported fixed-price plan.');
  }
  if (!Number.isSafeInteger(amountInr) || !PLAN_PRICES_INR[planName].has(amountInr)) {
    throw new HttpError(400, 'The plan price is invalid or has changed.');
  }
  return { planName, amountInr, items: null };
}

function requiredReferenceId(payload) {
  const referenceId = payload.referenceId;
  if (typeof referenceId !== 'string' || !/^[A-Za-z0-9_-]{8,38}$/.test(referenceId)) {
    throw new HttpError(400, 'A unique checkout reference is required.');
  }
  return referenceId;
}

function checkoutHash(order) {
  return createHash('sha256')
    .update(JSON.stringify({ planName: order.planName, amountInr: order.amountInr, items: order.items }))
    .digest('hex');
}

function currencyAmount(amountInr, currency) {
  const rate = CURRENCY_RATES_INR[currency];
  if (!rate) throw new HttpError(400, 'This payment currency is not supported.');
  const digits = ZERO_DECIMAL_CURRENCIES.has(currency) ? 0 : 2;
  const amount = Number((amountInr * rate).toFixed(digits));
  const minorUnits = Math.round(amount * (10 ** digits));
  if (!Number.isSafeInteger(minorUnits) || minorUnits < 1) {
    throw new HttpError(400, 'The converted amount is invalid.');
  }
  return { amount, minorUnits, digits };
}

function formattedCurrencyAmount(amount, digits) {
  return Number(amount).toFixed(digits);
}

async function readJsonBody(req) {
  if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > BODY_LIMIT_BYTES) {
      req.resume();
      throw new HttpError(413, 'Request body is too large.');
    }
    chunks.push(chunk);
  }
  if (bytes === 0) return {};
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Expected object.');
    }
    return payload;
  } catch {
    throw new HttpError(400, 'Request body must be a valid JSON object.');
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(body);
}

function addCorsHeaders(req, res, config) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!config.allowedOrigins.has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('Vary', 'Origin');
  return true;
}

function rateLimitKey(req, path) {
  return `${req.socket.remoteAddress || 'unknown'}:${path}`;
}

function enforceRateLimit(req, path, limits, now = Date.now()) {
  const key = rateLimitKey(req, path);
  let entry = limits.get(key);
  if (!entry || now >= entry.expiresAt) {
    entry = { count: 0, expiresAt: now + REQUEST_WINDOW_MS };
    limits.set(key, entry);
  }
  entry.count++;
  if (entry.count > REQUEST_LIMIT) throw new HttpError(429, 'Too many requests. Please retry shortly.');
  if (limits.size > 2000) {
    for (const [limitKey, limit] of limits) {
      if (now >= limit.expiresAt) limits.delete(limitKey);
    }
  }
}

async function providerFetch(fetchImpl, provider, url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new HttpError(502, `${provider} returned an invalid response.`);
      }
    }
    if (!response.ok) {
      throw new HttpError(502, `${provider} request failed with HTTP ${response.status}.`);
    }
    return data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error && error.name === 'AbortError') {
      throw new HttpError(504, `${provider} request timed out.`);
    }
    throw new HttpError(502, `${provider} is unavailable.`);
  } finally {
    clearTimeout(timer);
  }
}

function providerUrl(config, provider, path) {
  if (provider === 'razorpay') return `https://api.razorpay.com/v1${path}`;
  if (provider === 'stripe') return `https://api.stripe.com/v1${path}`;
  const host = config.mode === 'live' ? 'api-m.paypal.com' : 'api-m.sandbox.paypal.com';
  return `https://${host}${path}`;
}

function razorpayAuth(config) {
  return `Basic ${Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString('base64')}`;
}

async function requestRazorpay(fetchImpl, config, path, method, body) {
  return providerFetch(fetchImpl, 'Razorpay', providerUrl(config, 'razorpay', path), {
    method,
    headers: {
      Authorization: razorpayAuth(config),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

async function stripeFetch(fetchImpl, config, path, method, body, extraHeaders = {}) {
  return providerFetch(fetchImpl, 'Stripe', providerUrl(config, 'stripe', path), {
    method,
    headers: {
      Authorization: `Bearer ${config.stripeSecretKey}`,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...extraHeaders
    },
    ...(body ? { body: body.toString() } : {})
  });
}

async function paypalToken(fetchImpl, config) {
  const credentials = Buffer.from(`${config.paypalClientId}:${config.paypalClientSecret}`).toString('base64');
  const body = new URLSearchParams({ grant_type: 'client_credentials' });
  const token = await providerFetch(fetchImpl, 'PayPal', providerUrl(config, 'paypal', '/v1/oauth2/token'), {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: body.toString()
  });
  if (typeof token.access_token !== 'string' || !token.access_token) {
    throw new HttpError(502, 'PayPal did not return an access token.');
  }
  return token.access_token;
}

async function paypalFetch(fetchImpl, config, token, path, method, body, extraHeaders = {}) {
  return providerFetch(fetchImpl, 'PayPal', providerUrl(config, 'paypal', path), {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...extraHeaders
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

function planFromStripeMetadata(metadata) {
  if (!metadata || typeof metadata.planName !== 'string') {
    throw new HttpError(400, 'Stripe session is missing verified order metadata.');
  }
  let items = null;
  if (metadata.items) {
    try {
      const encodedItems = JSON.parse(metadata.items);
      if (!Array.isArray(encodedItems) || encodedItems.some(item => !Array.isArray(item) || item.length !== 2)) {
        throw new Error('Invalid item list.');
      }
      items = encodedItems.map(([id, qty]) => ({ id, qty }));
    } catch {
      throw new HttpError(400, 'Stripe session has invalid order metadata.');
    }
  }
  const amountInr = Number(metadata.amountInr);
  const order = resolveOrder({ planName: metadata.planName, amountInr, items });
  if (metadata.checkoutHash !== checkoutHash(order)) {
    throw new HttpError(400, 'Stripe session order metadata does not match.');
  }
  return order;
}

function validCallbackUrl(value, config, mustContainSessionPlaceholder = false) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'A valid payment return URL is required.');
  }
  if (!config.allowedOrigins.has(url.origin)
    || !['https:', 'http:'].includes(url.protocol)
    || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new HttpError(400, 'Payment return URLs must use an allowed secure origin.');
  }
  if (mustContainSessionPlaceholder && !value.includes('{CHECKOUT_SESSION_ID}')) {
    throw new HttpError(400, 'The Stripe success URL must include its session ID placeholder.');
  }
  return value;
}

function safeEqualHex(left, right) {
  if (!/^[a-f\d]{64}$/i.test(left) || !/^[a-f\d]{64}$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function paymentInfo(order, currency, amount, digits, ref) {
  return {
    verified: true,
    planName: order.planName,
    amountInr: order.amountInr,
    currency,
    currencyAmount: formattedCurrencyAmount(amount, digits),
    ref
  };
}

function createPaymentServer({
  env = process.env,
  fetchImpl = globalThis.fetch,
  logger = console
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A Fetch-compatible provider client is required.');
  const config = readConfig(env);
  const limits = new Map();
  const ready = {
    razorpay: providerReady(config, 'razorpay'),
    stripe: providerReady(config, 'stripe'),
    paypal: providerReady(config, 'paypal'),
    upi: false,
    crypto: false
  };
  const publicKeys = {
    ...(ready.razorpay ? { razorpay: config.razorpayKeyId } : {}),
    ...(ready.stripe ? { stripe: config.stripePublishableKey } : {}),
    ...(ready.paypal ? { paypal: config.paypalClientId } : {})
  };

  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const requestUrl = new URL(req.url || '/', 'http://localhost');
    const path = requestUrl.pathname;

    if (!addCorsHeaders(req, res, config)) {
      sendJson(res, 403, { error: 'Origin is not allowed.' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (path === '/api/payments/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        mode: config.mode,
        connectors: ready,
        publicKeys
      });
      return;
    }
    if (req.method === 'GET' && path === '/api/payments/stripe/verify') {
      try {
        enforceRateLimit(req, path, limits);
        if (!ready.stripe) throw new HttpError(503, 'Stripe is not configured for this server mode.');
        const sessionId = requestUrl.searchParams.get('session_id') || '';
        const sessionPrefix = config.mode === 'live' ? 'cs_live_' : 'cs_test_';
        if (!sessionId.startsWith(sessionPrefix) || !/^cs_(test|live)_[A-Za-z0-9_]+$/.test(sessionId)) {
          throw new HttpError(400, 'A valid Stripe Checkout Session ID is required.');
        }
        const session = await stripeFetch(fetchImpl, config, `/checkout/sessions/${encodeURIComponent(sessionId)}`, 'GET');
        if (session.mode !== 'payment' || session.status !== 'complete' || session.payment_status !== 'paid') {
          throw new HttpError(409, 'Stripe has not confirmed a completed payment.');
        }
        const order = planFromStripeMetadata(session.metadata);
        const currency = String(session.currency || '').toUpperCase();
        const converted = currencyAmount(order.amountInr, currency);
        if (session.amount_total !== converted.minorUnits) {
          throw new HttpError(409, 'Stripe payment amount does not match the order.');
        }
        sendJson(res, 200, paymentInfo(order, currency, converted.amount, converted.digits, session.payment_intent || session.id));
      } catch (error) {
        handleError(error, res, logger);
      }
      return;
    }

    const postRoutes = new Set([
      '/api/payments/razorpay/create-order',
      '/api/payments/razorpay/verify',
      '/api/payments/stripe/create-checkout-session',
      '/api/payments/paypal/create-order',
      '/api/payments/paypal/capture-order',
      '/api/payments/upi/verify',
      '/api/payments/crypto/verify'
    ]);
    if (!postRoutes.has(path)) {
      sendJson(res, 404, { error: 'Payment API route not found.' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST, OPTIONS' });
      return;
    }
    if (!req.headers.origin || !config.allowedOrigins.has(req.headers.origin)) {
      sendJson(res, 403, { error: 'A configured browser origin is required for payment requests.' });
      return;
    }
    try {
      enforceRateLimit(req, path, limits);
      const payload = await readJsonBody(req);

      if (path === '/api/payments/razorpay/create-order') {
        if (!ready.razorpay) throw new HttpError(503, 'Razorpay is not configured for this server mode.');
        const order = resolveOrder(payload);
        const referenceId = requiredReferenceId(payload);
        const hash = checkoutHash(order);
        const created = await requestRazorpay(fetchImpl, config, '/orders', 'POST', {
          amount: order.amountInr * 100,
          currency: 'INR',
          receipt: referenceId,
          notes: { plan_name: order.planName, checkout_hash: hash }
        });
        if (typeof created.id !== 'string' || created.currency !== 'INR' || created.amount !== order.amountInr * 100) {
          throw new HttpError(502, 'Razorpay returned an order with unexpected amount details.');
        }
        sendJson(res, 200, {
          orderId: created.id,
          amount: created.amount,
          currency: created.currency,
          keyId: config.razorpayKeyId,
          planName: order.planName,
          amountInr: order.amountInr,
          checkoutHash: hash
        });
        return;
      }

      if (path === '/api/payments/razorpay/verify') {
        if (!ready.razorpay) throw new HttpError(503, 'Razorpay is not configured for this server mode.');
        const orderId = payload.razorpay_order_id;
        const paymentId = payload.razorpay_payment_id;
        const signature = payload.razorpay_signature;
        if (typeof orderId !== 'string' || !/^order_[A-Za-z0-9]+$/.test(orderId)
          || typeof paymentId !== 'string' || !/^pay_[A-Za-z0-9]+$/.test(paymentId)
          || typeof signature !== 'string') {
          throw new HttpError(400, 'Razorpay order, payment, and signature fields are required.');
        }
        const order = resolveOrder(payload);
        const hash = checkoutHash(order);
        const expected = createHmac('sha256', config.razorpayKeySecret)
          .update(`${orderId}|${paymentId}`)
          .digest('hex');
        if (!safeEqualHex(expected, signature)) {
          throw new HttpError(400, 'Razorpay payment signature is invalid.');
        }
        const [providerOrder, payment] = await Promise.all([
          requestRazorpay(fetchImpl, config, `/orders/${encodeURIComponent(orderId)}`, 'GET'),
          requestRazorpay(fetchImpl, config, `/payments/${encodeURIComponent(paymentId)}`, 'GET')
        ]);
        if (providerOrder.notes?.checkout_hash !== hash
          || providerOrder.amount !== order.amountInr * 100
          || providerOrder.currency !== 'INR'
          || payment.order_id !== orderId
          || payment.amount !== order.amountInr * 100
          || payment.currency !== 'INR') {
          throw new HttpError(409, 'Razorpay has not confirmed a captured payment for this order.');
        }
        const capturedPayment = payment.status === 'authorized' && payment.captured !== true
          ? await requestRazorpay(fetchImpl, config, `/payments/${encodeURIComponent(paymentId)}/capture`, 'POST', {
            amount: order.amountInr * 100,
            currency: 'INR'
          })
          : payment;
        if (capturedPayment.id !== paymentId
          || capturedPayment.order_id !== orderId
          || capturedPayment.amount !== order.amountInr * 100
          || capturedPayment.currency !== 'INR'
          || capturedPayment.status !== 'captured'
          || capturedPayment.captured !== true) {
          throw new HttpError(409, 'Razorpay has not confirmed a captured payment for this order.');
        }
        sendJson(res, 200, paymentInfo(order, 'INR', order.amountInr, 2, paymentId));
        return;
      }

      if (path === '/api/payments/stripe/create-checkout-session') {
        if (!ready.stripe) throw new HttpError(503, 'Stripe is not configured for this server mode.');
        const order = resolveOrder(payload);
        const referenceId = requiredReferenceId(payload);
        const currency = String(payload.currency || '').toUpperCase();
        const converted = currencyAmount(order.amountInr, currency);
        const successUrl = validCallbackUrl(payload.successUrl, config, true);
        const cancelUrl = validCallbackUrl(payload.cancelUrl, config);
        const metadata = {
          planName: order.planName,
          amountInr: String(order.amountInr),
          checkoutHash: checkoutHash(order),
          items: order.items ? JSON.stringify(order.items.map(({ id, qty }) => [id, qty])) : ''
        };
        const form = new URLSearchParams({
          mode: 'payment',
          success_url: successUrl,
          cancel_url: cancelUrl,
          client_reference_id: referenceId,
          'line_items[0][price_data][currency]': currency.toLowerCase(),
          'line_items[0][price_data][unit_amount]': String(converted.minorUnits),
          'line_items[0][price_data][product_data][name]': order.planName,
          'line_items[0][quantity]': '1'
        });
        for (const [key, value] of Object.entries(metadata)) {
          form.set(`metadata[${key}]`, value);
        }
        const session = await stripeFetch(fetchImpl, config, '/checkout/sessions', 'POST', form, {
          'Idempotency-Key': `chavpk_${referenceId}_${currency.toLowerCase()}`
        });
        if (typeof session.id !== 'string' || typeof session.url !== 'string') {
          throw new HttpError(502, 'Stripe did not return a Checkout Session URL.');
        }
        sendJson(res, 200, {
          sessionId: session.id,
          url: session.url,
          planName: order.planName,
          amountInr: order.amountInr,
          currency,
          currencyAmount: formattedCurrencyAmount(converted.amount, converted.digits)
        });
        return;
      }

      if (path === '/api/payments/paypal/create-order') {
        if (!ready.paypal) throw new HttpError(503, 'PayPal is not configured for this server mode.');
        const order = resolveOrder(payload);
        const referenceId = requiredReferenceId(payload);
        const converted = currencyAmount(order.amountInr, 'USD');
        const token = await paypalToken(fetchImpl, config);
        const hash = checkoutHash(order);
        const created = await paypalFetch(fetchImpl, config, token, '/v2/checkout/orders', 'POST', {
          intent: 'CAPTURE',
          purchase_units: [{
            reference_id: referenceId,
            custom_id: hash,
            description: order.planName,
            amount: {
              currency_code: 'USD',
              value: formattedCurrencyAmount(converted.amount, converted.digits)
            }
          }],
          application_context: { user_action: 'PAY_NOW' }
        }, { 'PayPal-Request-Id': referenceId });
        const approveUrl = created.links?.find(link => link.rel === 'approve' || link.rel === 'payer-action')?.href;
        let approvalHostIsTrusted = false;
        try {
          const approvalUrl = new URL(approveUrl);
          approvalHostIsTrusted = approvalUrl.protocol === 'https:'
            && (approvalUrl.hostname === 'paypal.com' || approvalUrl.hostname.endsWith('.paypal.com'));
        } catch {
          approvalHostIsTrusted = false;
        }
        if (typeof created.id !== 'string' || !approvalHostIsTrusted) {
          throw new HttpError(502, 'PayPal did not return an approval URL.');
        }
        sendJson(res, 200, {
          orderId: created.id,
          approveUrl,
          planName: order.planName,
          amountInr: order.amountInr,
          currency: 'USD',
          currencyAmount: formattedCurrencyAmount(converted.amount, converted.digits)
        });
        return;
      }

      if (path === '/api/payments/paypal/capture-order') {
        if (!ready.paypal) throw new HttpError(503, 'PayPal is not configured for this server mode.');
        const orderId = payload.orderId;
        if (typeof orderId !== 'string' || !/^[A-Z0-9-]{8,40}$/.test(orderId)) {
          throw new HttpError(400, 'A valid PayPal order ID is required.');
        }
        const order = resolveOrder(payload);
        const converted = currencyAmount(order.amountInr, 'USD');
        const hash = checkoutHash(order);
        const token = await paypalToken(fetchImpl, config);
        const providerOrder = await paypalFetch(fetchImpl, config, token, `/v2/checkout/orders/${encodeURIComponent(orderId)}`, 'GET');
        const purchase = providerOrder.purchase_units?.[0];
        if (!purchase
          || purchase.custom_id !== hash
          || purchase.amount?.currency_code !== 'USD'
          || Number(purchase.amount?.value) !== converted.amount) {
          throw new HttpError(409, 'PayPal order does not match this checkout.');
        }
        let captured = providerOrder;
        if (providerOrder.status !== 'COMPLETED') {
          if (providerOrder.status !== 'APPROVED') {
            throw new HttpError(409, 'PayPal approval has not completed.');
          }
          captured = await paypalFetch(fetchImpl, config, token, `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, 'POST', {}, {
            Prefer: 'return=representation'
          });
        }
        const capture = captured.purchase_units?.[0]?.payments?.captures?.[0];
        if (captured.status !== 'COMPLETED'
          || !capture
          || capture.status !== 'COMPLETED'
          || capture.amount?.currency_code !== 'USD'
          || Number(capture.amount?.value) !== converted.amount) {
          throw new HttpError(409, 'PayPal has not confirmed a completed capture.');
        }
        sendJson(res, 200, {
          ...paymentInfo(order, 'USD', converted.amount, converted.digits, capture.id || orderId),
          captureId: capture.id || orderId
        });
        return;
      }

      if (path === '/api/payments/upi/verify') {
        throw new HttpError(501, 'UPI settlement verification is unavailable until a bank or payment-provider verifier is configured.');
      }
      if (path === '/api/payments/crypto/verify') {
        throw new HttpError(501, 'Crypto settlement verification is unavailable until a chain/RPC verifier is configured.');
      }
    } catch (error) {
      handleError(error, res, logger);
    }
  });
}

function handleError(error, res, logger) {
  if (!(error instanceof HttpError)) {
    logger.error('Unexpected payment API error:', error);
  }
  const status = error instanceof HttpError ? error.status : 500;
  const message = error instanceof HttpError ? error.message : 'Payment request failed.';
  if (!res.headersSent) sendJson(res, status, { error: message });
  else res.destroy();
}

if (require.main === module) {
  try {
    const server = createPaymentServer();
    const config = readConfig(process.env);
    server.listen(config.port, config.host, () => {
      console.log(`CHAVPK payment API listening on http://${config.host}:${config.port} (${config.mode} mode).`);
      if (config.mode === 'live' && !config.livePaymentsEnabled) {
        console.warn('Live payments are disabled. Set ALLOW_LIVE_PAYMENTS=true only after production checks.');
      }
    });
  } catch (error) {
    console.error(`Could not start payment API: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  createPaymentServer,
  resolveOrder,
  checkoutHash,
  currencyAmount,
  readConfig
};
