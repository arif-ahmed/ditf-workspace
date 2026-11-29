# Postman collections for the three apps (design)

Date: 2026-11-29. Status: approved.

## Intent

One Postman collection per app (web portal, client portal, mobile app) that acts out every function of that app as named
users. Used both ways: clicking through demos and manual testing, and unattended regression runs.

## Goals and non-goals

- Goal: every call in the app's inventory appears in its collection, with the role that uses it.
- Goal: each collection runs on its own, repeatedly, in the Postman app and in `newman`.
- Non-goals: UI testing, load testing, UAT or production runs, publishing to a Postman cloud workspace, CI wiring.
- Non-goals: endpoints no app calls (public device-key gate scan, ticket report, QR collector edit, direct payment
  notification). `tests/api` already covers them.

## Constraints

- Local stack only, started with `.\scripts\dev.ps1 up -MockPayments`, seed data present. Runs create real rows.
- No change in any submodule and no change to the seed.
- Business errors are HTTP 200: every request asserts `success`, and error cases assert the error code.
- AES-128-ECB with CryptoJS (built into Postman). The key and PINs live in the environment file.

## Approaches

1. **Node script that generates the three collections (chosen, proposed by Claude).** Shared encryption and login logic
   written once. Edits made inside Postman are lost on regeneration.
2. Hand-written collection JSON. Editable in Postman, but the shared scripts are copied three times and drift.
3. Postman YAML folder format. Better diffs, but `newman` cannot run it.

## Layout

| File | Content |
|---|---|
| `postman/build.mjs` | source of truth; writes the files below; no npm dependencies |
| `postman/ditf-web-portal.postman_collection.json` | public API, :9096 |
| `postman/ditf-client-portal.postman_collection.json` | admin API, :9097 |
| `postman/ditf-mobile-app.postman_collection.json` | admin API, :9097 |
| `postman/ditf-local.postman_environment.json` | URLs, AES key, merchant id, seeded logins |
| `postman/run.ps1` | runs the three with `newman`; non-zero exit on any failure |
| `postman/README.md` | import, run, what each persona does |

Generated JSON is checked in, so importing needs no build step.

## Behaviour

- **Folders:** `00 Setup`, then one folder per persona journey, run in order. Request names read as actions
  ("Karim sells 2 adult tickets, cash").
- **Setup:** creates that run's named users through the admin API with fresh phone numbers, plus balance and tickets
  where needed. Seeded accounts are only used to log in. Setup calls the app itself does not make are labelled as setup.
- **Encryption:** a request holds its readable JSON; a shared script encrypts it before sending (body or
  `requested_data`) and decrypts `data` afterwards. Readable request and response are logged to the Postman console.
- **Headers:** each collection sends what its app sends (`RequestID`; `version: 2` for web and mobile; token).
- **Payments:** the request calls the mock checkout's Pay or Fail link without following redirects, then the API
  callback, so the web portal does not need to be running.
- **Async work** (ticket batch, ticket PDF): poll with a bounded retry, then fail.
- **Manual use:** run a folder from the top, or any request after its folder's earlier ones.
- **Known defects** found along the way (for example quantity limits not enforced) are asserted as current behaviour and
  named "KNOWN:" so runs stay green and a fix shows up.

## Personas and coverage

| Collection | Persona | Journey |
|---|---|---|
| Web | Nusrat, family visitor | config, coupon, referral, book, pay, status, download |
| Web | Tanvir, bus rider | fair ticket and bus seats, pay, both tickets |
| Web | Salma, payment fails | fail, status, retry, paid |
| Web | Imran, lost ticket | find ticket, wrong details, already used |
| Client | Admin | login, users of every role (add, list, edit, deactivate), wallet and ledger, coupons, referrals and leaderboard, stalls, collectors, staff QR cards and history, bulk tickets (generate, poll, activate, resume), ticket search, barcodes, dashboard counts |
| Client | Admin staff | allowed actions, refused actions |
| Client | QR staff | stalls, add stall staff, assign cards |
| Client | Ticket generator | bulk tickets, leaderboard, refused user calls |
| Mobile | Karim, agent | login, balance, prices, sell cash and online, receipt, booking and wallet history |
| Mobile | Agent with no balance | sale refused |
| Mobile | Rahim, ticket scanner | lookup, scan, second scan refused, staff card, history, counts |
| Mobile | QR scanner | the same plus receipt QR scan |

Each collection also covers bad login and the forbidden actions relevant to its roles.

## Done when

- `.\postman\run.ps1` passes twice in a row on the running local stack.
- A check in `build.mjs` fails if any inventoried method and path is missing from its app's collection.

## Left to the builder

Persona names beyond those above, folder numbering, and test data values.
