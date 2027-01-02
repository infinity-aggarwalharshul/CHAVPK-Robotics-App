# CHAVPK Robotics

CHAVPK Robotics is a single-page browser prototype served from `index.html`. Many
interactive areas are intentionally local demonstrations; labels in the UI and
the feature inventory below distinguish those from live integrations.

## Run locally

Open the project through a local HTTP server or a static web host. Firebase
Auth/Firestore and browser APIs such as WebCrypto, IndexedDB, camera, and
geolocation should be tested over HTTPS (localhost is treated as a secure
context by modern browsers).

To run the payment API locally, use Node.js 20.6 or newer:

1. Copy `.env.example` to `.env` and add sandbox credentials from your payment
   providers. The `.env` file is git-ignored; never add real secrets to the
   browser app or commit them.
2. Start the API with `npm start`. It listens on `http://127.0.0.1:8787` by
   default. Serve the static app from an origin listed in
   `PAYMENT_ALLOWED_ORIGINS` (the default includes localhost ports 5500 and
   8765).
3. In **Freemium Model & Billing**, set the Backend Verification API URL to
   `http://localhost:8787`, enter the matching public key IDs from `.env`,
   save, then select **Test & Verify All Connectors**.
4. Run `npm test` to execute the backend tests. They use mocked provider
   responses and do not create real orders or payments.

## Configure Firebase Auth and Firestore

The app uses Firebase's browser-compatible Auth and Firestore SDKs. To enable
the live account, client-pin, and personal-ledger paths:

1. Create a Firebase project and register a **Web app** in Firebase Console.
2. Enable **Authentication → Email/Password**.
3. Create the default **Cloud Firestore** database.
4. Copy the web app's public configuration into `firebase-config.js`. The
   Firebase web config is client-visible metadata, not a credential; do not put
   service-account keys, private keys, or Admin SDK credentials in this app.
5. Deploy the rules in `firestore.rules` to the same Firebase project. Do not
   replace them with public/unauthenticated write rules.
6. Add the deployed site and localhost to Firebase Authentication's authorized
   domains. Email verification and password-reset links are sent by Firebase.
7. Reload the page. The database console reports Firebase status. Create an
   account or sign in before reading/writing Firebase-backed client pins and
   ledger entries.

If any required config value is blank, the app clearly runs in local demo mode.
Demo data is not uploaded or migrated automatically. Firestore client pins are
shared among authenticated users; each user's ledger and account profile are
restricted to that user's Firebase UID.

## What is live vs. demonstrative

| Area | Behavior |
| --- | --- |
| Account sign-in, registration, password reset | Firebase Authentication when configured; demo profiles only when unconfigured |
| Client pins | Firestore when configured (sign-in required); local demo pins when Firebase is not configured |
| Blockchain-style SHA-256 ledger | Firestore for signed-in Firebase users; browser local storage when signed out or Firebase is not configured |
| CAD, gallery, social posts, vault files, settings | Browser IndexedDB/local storage; not uploaded to Firebase |
| AI Studio, payroll, large-scale SQL, threat monitor | Interactive prototype/demo; no production AI, payroll, or SQL backend |
| Payment gateway | Node API supports server-side Razorpay, Stripe Checkout, and PayPal Orders when configured; UPI and crypto stay locked without settlement verifiers |
| Maps and academic lookups | External public services as described in the UI |

Firebase's client SDK and Firestore access require network access. The browser
interface remains client-hosted, but local storage is not a replacement for a
server backup or access control.

Payment Gateway API URLs must use HTTPS. Plain HTTP is accepted only for
localhost while the connector is in test mode. `PAYMENT_MODE=test` is the
default; live provider calls remain disabled unless `ALLOW_LIVE_PAYMENTS=true`
is set explicitly. Never enable live payments until provider credentials,
allowed origins, prices, return URLs, and operational handling have been
reviewed.

The backend only accepts the server-defined plan prices and built-in catalog
SKUs. Arbitrary custom invoices and locally generated 3D-print SKUs are rejected
until they have an authoritative server-side price. UPI is not marked ready
without a bank/provider settlement API, and crypto is not marked ready without
a configured chain/RPC verifier.

This is not yet a production billing/fulfillment system: it does not implement
recurring subscriptions, payment webhooks, durable server-side invoices,
refunds, or account entitlements. Browser invoice history is local and is not
proof of payment. Production use requires those workflows plus deployment
behind HTTPS and provider sandbox/live testing.

## Validation

Run `npm test` for payment API tests and syntax-check the inline JavaScript in
`index.html` when changing the browser app. Firebase Auth/Firestore can be
tested only with a disposable Firebase project or Emulator Suite configured
with the checked-in rules; no Firebase project is configured in this checkout.
