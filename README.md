# CHAVPK Robotics

CHAVPK Robotics is a single-page browser prototype served from `index.html`. Many
interactive areas are intentionally local demonstrations; labels in the UI and
the feature inventory below distinguish those from live integrations.

## Run locally

Open the project through a local HTTP server or a static web host. Firebase
Auth/Firestore and browser APIs such as WebCrypto, IndexedDB, camera, and
geolocation should be tested over HTTPS (localhost is treated as a secure
context by modern browsers).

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
| AI Studio, payroll, payment gateway, large-scale SQL, threat monitor | Interactive prototype/demo; no production AI, payroll, payment, or SQL backend |
| Maps and academic lookups | External public services as described in the UI |

Firebase's client SDK and Firestore access require network access. The browser
interface remains client-hosted, but local storage is not a replacement for a
server backup or access control.

## Validation

There is no package manifest or automated test suite in this repository. A
useful local check is parsing each inline JavaScript block in `index.html`,
loading the page with Firebase left unconfigured, and separately exercising
Firebase Auth/Firestore against a disposable Firebase project or Emulator Suite
with the checked-in rules. Firebase service connectivity cannot be verified
until project configuration and a test account are supplied.
