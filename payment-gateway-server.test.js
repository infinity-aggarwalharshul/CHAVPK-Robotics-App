'use strict';

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { test } = require('node:test');
const {
  checkoutHash,
  createPaymentServer,
  resolveOrder
} = require('./payment-gateway-server');

const origin = 'http://127.0.0.1:5500';
const env = {
  PAYMENT_MODE: 'test',
  PAYMENT_HOST: '127.0.0.1',
  PAYMENT_ALLOWED_ORIGINS: origin,
  RAZORPAY_KEY_ID: 'rzp_test_abcdefgh',
  RAZORPAY_KEY_SECRET: 'test-razorpay-secret',
  STRIPE_SECRET_KEY: 'sk_test_fake_secret',
  STRIPE_PUBLISHABLE_KEY: 'pk_test_abcdefghijklmnop',
  PAYPAL_CLIENT_ID: 'paypal-test-client-id-12345',
  PAYPAL_CLIENT_SECRET: 'paypal-test-secret'
};
const logger = { error() {} };

function providerResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

async function withServer(options, run) {
  const server = createPaymentServer({ env, logger, ...options });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function apiRequest(baseUrl, path, { method = 'GET', body, requestOrigin = origin } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Origin: requestOrigin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

test('health reports only explicitly configured connectors and public keys', async () => {
  const fetchCalls = [];
  await withServer({
    env: { ...env, RAZORPAY_KEY_SECRET: '', STRIPE_PUBLISHABLE_KEY: '', PAYPAL_CLIENT_SECRET: '' },
    fetchImpl: async (...args) => { fetchCalls.push(args); throw new Error('unexpected provider call'); }
  }, async baseUrl => {
    const result = await apiRequest(baseUrl, '/api/payments/health');
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.deepEqual(result.body.connectors, {
      razorpay: false, stripe: false, paypal: false, upi: false, crypto: false
    });
    assert.deepEqual(result.body.publicKeys, {});
    assert.equal(fetchCalls.length, 0);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  });
});

test('orders use server prices and reject unknown or altered cart totals', async () => {
  const shop = resolveOrder({
    items: [{ id: 'sp-mg996', qty: 1 }],
    amountInr: 353
  });
  assert.equal(shop.amountInr, 353);
  assert.equal(shop.items[0].unitPrice, 299);
  assert.throws(() => resolveOrder({
    items: [{ id: 'sp-mg996', qty: 1 }],
    amountInr: 299
  }), /cart total changed/i);
  assert.throws(() => resolveOrder({
    items: [{ id: 'sp-custom-123', qty: 1 }],
    amountInr: 1
  }), /unsupported cart item/i);
  assert.throws(() => resolveOrder({
    planName: 'Custom FX Invoice',
    amountInr: 999
  }), /supported fixed-price plan/i);
});

test('unapproved browser origins cannot create a payment order', async () => {
  let fetchCalls = 0;
  await withServer({
    fetchImpl: async () => { fetchCalls++; return providerResponse({}); }
  }, async baseUrl => {
    const result = await apiRequest(baseUrl, '/api/payments/razorpay/create-order', {
      method: 'POST',
      requestOrigin: 'https://attacker.invalid',
      body: { planName: 'Pro Robotics', amountInr: 999 }
    });
    assert.equal(result.status, 403);
    assert.equal(fetchCalls, 0);
  });
});

test('UPI and crypto endpoints explicitly refuse unconfigured settlement verification', async () => {
  let fetchCalls = 0;
  await withServer({
    fetchImpl: async () => { fetchCalls++; return providerResponse({ verified: true }); }
  }, async baseUrl => {
    const upi = await apiRequest(baseUrl, '/api/payments/upi/verify', {
      method: 'POST',
      body: { utr: '123456789012', amountInr: 999 }
    });
    const crypto = await apiRequest(baseUrl, '/api/payments/crypto/verify', {
      method: 'POST',
      body: { txHash: '0xdeadbeef', amountInr: 999 }
    });
    assert.equal(upi.status, 501);
    assert.equal(crypto.status, 501);
    assert.equal(fetchCalls, 0);
  });
});

test('Razorpay creates orders with the trusted amount and verifies captured payment', async () => {
  const calls = [];
  const order = resolveOrder({ planName: 'Pro Robotics', amountInr: 999 });
  const hash = checkoutHash(order);
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/orders') && options.method === 'POST') {
      const request = JSON.parse(options.body);
      assert.equal(request.amount, 99900);
      assert.equal(request.receipt, 'test-ref-12345678');
      return providerResponse({ id: 'order_test123', amount: request.amount, currency: 'INR' });
    }
    if (String(url).endsWith('/orders/order_test123')) {
      return providerResponse({
        id: 'order_test123', amount: 99900, currency: 'INR',
        notes: { checkout_hash: hash }
      });
    }
    if (String(url).endsWith('/payments/pay_test123')) {
      return providerResponse({
        id: 'pay_test123', order_id: 'order_test123', amount: 99900,
        currency: 'INR', status: 'authorized', captured: false
      });
    }
    if (String(url).endsWith('/payments/pay_test123/capture')) {
      const request = JSON.parse(options.body);
      assert.equal(request.amount, 99900);
      assert.equal(request.currency, 'INR');
      return providerResponse({
        id: 'pay_test123', order_id: 'order_test123', amount: 99900,
        currency: 'INR', status: 'captured', captured: true
      });
    }
    throw new Error(`Unexpected Razorpay request: ${url}`);
  };

  await withServer({ fetchImpl }, async baseUrl => {
    const created = await apiRequest(baseUrl, '/api/payments/razorpay/create-order', {
      method: 'POST',
      body: { planName: 'Pro Robotics', amountInr: 999, referenceId: 'test-ref-12345678' }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.orderId, 'order_test123');
    assert.equal(created.body.keyId, env.RAZORPAY_KEY_ID);

    const signature = createHmac('sha256', env.RAZORPAY_KEY_SECRET)
      .update('order_test123|pay_test123')
      .digest('hex');
    const verified = await apiRequest(baseUrl, '/api/payments/razorpay/verify', {
      method: 'POST',
      body: {
        planName: 'Pro Robotics', amountInr: 999,
        razorpay_order_id: 'order_test123',
        razorpay_payment_id: 'pay_test123',
        razorpay_signature: signature
      }
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.verified, true);
    assert.equal(verified.body.amountInr, 999);
    assert.equal(calls.length, 4);
  });
});

test('Razorpay rejects invalid signatures without querying the provider', async () => {
  let fetchCalls = 0;
  await withServer({
    fetchImpl: async () => { fetchCalls++; return providerResponse({}); }
  }, async baseUrl => {
    const result = await apiRequest(baseUrl, '/api/payments/razorpay/verify', {
      method: 'POST',
      body: {
        planName: 'Pro Robotics', amountInr: 999,
        razorpay_order_id: 'order_test123',
        razorpay_payment_id: 'pay_test123',
        razorpay_signature: '0'.repeat(64)
      }
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'Razorpay payment signature is invalid.');
    assert.equal(fetchCalls, 0);
  });
});

test('Stripe uses the allowlisted price and verifies the paid session amount', async () => {
  const order = resolveOrder({ planName: 'Pro Robotics', amountInr: 999 });
  let sessionMetadata;
  let sessionForm;
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/checkout/sessions') && options.method === 'POST') {
      sessionForm = new URLSearchParams(options.body);
      assert.equal(options.headers['Idempotency-Key'], 'chavpk_test-ref-12345678_usd');
      assert.equal(sessionForm.get('line_items[0][price_data][unit_amount]'), '1067');
      assert.equal(sessionForm.get('line_items[0][price_data][currency]'), 'usd');
      sessionMetadata = {
        planName: sessionForm.get('metadata[planName]'),
        amountInr: sessionForm.get('metadata[amountInr]'),
        checkoutHash: sessionForm.get('metadata[checkoutHash]'),
        items: sessionForm.get('metadata[items]')
      };
      return providerResponse({ id: 'cs_test_session123', url: 'https://checkout.stripe.com/c/pay' });
    }
    if (String(url).endsWith('/checkout/sessions/cs_test_session123')) {
      return providerResponse({
        id: 'cs_test_session123',
        mode: 'payment',
        status: 'complete',
        payment_status: 'paid',
        currency: 'usd',
        amount_total: 1067,
        payment_intent: 'pi_test123',
        metadata: sessionMetadata
      });
    }
    throw new Error(`Unexpected Stripe request: ${url}`);
  };

  await withServer({ fetchImpl }, async baseUrl => {
    const created = await apiRequest(baseUrl, '/api/payments/stripe/create-checkout-session', {
      method: 'POST',
      body: {
        planName: 'Pro Robotics', amountInr: 999, amount: 1, currency: 'USD', referenceId: 'test-ref-12345678',
        successUrl: `${origin}/index.html?payment=stripe_success&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/index.html?payment=cancelled`
      }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.currencyAmount, '10.67');
    assert.equal(sessionMetadata.checkoutHash, checkoutHash(order));

    const verified = await apiRequest(baseUrl, '/api/payments/stripe/verify?session_id=cs_test_session123');
    assert.equal(verified.status, 200);
    assert.equal(verified.body.verified, true);
    assert.equal(verified.body.amountInr, 999);
    assert.equal(verified.body.currencyAmount, '10.67');
    assert.equal(verified.body.ref, 'pi_test123');
  });
});

test('Stripe rejects a return URL outside the configured origins', async () => {
  let fetchCalls = 0;
  await withServer({
    fetchImpl: async () => { fetchCalls++; return providerResponse({}); }
  }, async baseUrl => {
    const result = await apiRequest(baseUrl, '/api/payments/stripe/create-checkout-session', {
      method: 'POST',
      body: {
        planName: 'Pro Robotics',
        amountInr: 999,
        currency: 'USD',
        referenceId: 'test-ref-12345678',
        successUrl: 'https://attacker.invalid/return?session_id={CHECKOUT_SESSION_ID}',
        cancelUrl: `${origin}/index.html?payment=cancelled`
      }
    });
    assert.equal(result.status, 400);
    assert.match(result.body.error, /allowed secure origin/i);
    assert.equal(fetchCalls, 0);
  });
});

test('Stripe cart checkout derives bulk pricing and tax from the server catalog', async () => {
  const input = {
    items: [{ id: 'sp-mg996', qty: 25 }],
    amountInr: 6195
  };
  const order = resolveOrder(input);
  let metadata;
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/checkout/sessions') && options.method === 'POST') {
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('line_items[0][price_data][unit_amount]'), '6617');
      metadata = {
        planName: form.get('metadata[planName]'),
        amountInr: form.get('metadata[amountInr]'),
        checkoutHash: form.get('metadata[checkoutHash]'),
        items: form.get('metadata[items]')
      };
      assert.equal(metadata.items, '[["sp-mg996",25]]');
      return providerResponse({ id: 'cs_test_shop123', url: 'https://checkout.stripe.com/c/pay' });
    }
    if (String(url).endsWith('/checkout/sessions/cs_test_shop123')) {
      return providerResponse({
        id: 'cs_test_shop123', mode: 'payment', status: 'complete',
        payment_status: 'paid', currency: 'usd', amount_total: 6617,
        metadata
      });
    }
    throw new Error(`Unexpected Stripe request: ${url}`);
  };

  await withServer({ fetchImpl }, async baseUrl => {
    const created = await apiRequest(baseUrl, '/api/payments/stripe/create-checkout-session', {
      method: 'POST',
      body: {
        planName: 'Robot Parts Shop Order (1 SKU)',
        amountInr: input.amountInr,
        items: input.items,
        currency: 'USD',
        referenceId: 'test-cart-ref-123456',
        successUrl: `${origin}/index.html?payment=stripe_success&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/index.html?payment=cancelled`
      }
    });
    assert.equal(created.status, 200);
    assert.equal(metadata.planName, 'Robot Parts Shop Order');
    assert.equal(metadata.checkoutHash, checkoutHash(order));

    const verified = await apiRequest(baseUrl, '/api/payments/stripe/verify?session_id=cs_test_shop123');
    assert.equal(verified.status, 200);
    assert.equal(verified.body.verified, true);
    assert.equal(verified.body.amountInr, 6195);
  });
});

test('PayPal captures only an approved order with matching server-verified metadata and amount', async () => {
  const order = resolveOrder({ planName: 'Pro Robotics', amountInr: 999 });
  const hash = checkoutHash(order);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), method: options.method });
    if (String(url).endsWith('/v1/oauth2/token')) return providerResponse({ access_token: 'mock-access-token' });
    if (String(url).endsWith('/v2/checkout/orders') && options.method === 'POST') {
      const request = JSON.parse(options.body);
      assert.equal(options.headers['PayPal-Request-Id'], 'test-ref-12345678');
      assert.equal(request.purchase_units[0].custom_id, hash);
      assert.equal(request.purchase_units[0].amount.value, '10.67');
      return providerResponse({
        id: '5O190127TN364715T',
        links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/checkoutnow?token=test' }]
      });
    }
    if (String(url).endsWith('/v2/checkout/orders/5O190127TN364715T') && options.method === 'GET') {
      return providerResponse({
        id: '5O190127TN364715T', status: 'APPROVED',
        purchase_units: [{
          custom_id: hash,
          amount: { currency_code: 'USD', value: '10.67' }
        }]
      });
    }
    if (String(url).endsWith('/v2/checkout/orders/5O190127TN364715T/capture')) {
      return providerResponse({
        id: '5O190127TN364715T', status: 'COMPLETED',
        purchase_units: [{
          payments: {
            captures: [{
              id: 'capture-test-123',
              status: 'COMPLETED',
              amount: { currency_code: 'USD', value: '10.67' }
            }]
          }
        }]
      });
    }
    throw new Error(`Unexpected PayPal request: ${url}`);
  };

  await withServer({ fetchImpl }, async baseUrl => {
    const created = await apiRequest(baseUrl, '/api/payments/paypal/create-order', {
      method: 'POST',
      body: { planName: 'Pro Robotics', amountInr: 999, referenceId: 'test-ref-12345678' }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.orderId, '5O190127TN364715T');
    assert.equal(created.body.approveUrl, 'https://www.sandbox.paypal.com/checkoutnow?token=test');

    const captured = await apiRequest(baseUrl, '/api/payments/paypal/capture-order', {
      method: 'POST',
      body: {
        orderId: '5O190127TN364715T',
        planName: 'Pro Robotics',
        amountInr: 999
      }
    });
    assert.equal(captured.status, 200);
    assert.equal(captured.body.verified, true);
    assert.equal(captured.body.captureId, 'capture-test-123');
    assert.equal(captured.body.amountInr, 999);
    assert.equal(calls.length, 5);
  });
});

test('live mode remains locked unless explicitly enabled', async () => {
  await withServer({
    env: { ...env, PAYMENT_MODE: 'live', ALLOW_LIVE_PAYMENTS: 'false' },
    fetchImpl: async () => { throw new Error('unexpected provider call'); }
  }, async baseUrl => {
    const result = await apiRequest(baseUrl, '/api/payments/health');
    assert.equal(result.body.mode, 'live');
    assert.equal(Object.values(result.body.connectors).some(Boolean), false);
  });
});
