# Postman Collections Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One runnable Postman collection per app (web portal, client portal, mobile app) covering every function through named personas.

**Architecture:** A dependency-free Node generator writes Postman v2.1 JSON. Shared encryption, assertion and polling snippets live once in the generator and are written into each request's scripts. `newman` runs the output against the local stack.

**Tech Stack:** Node 22+ (ESM, standard library only), Postman v2.1, CryptoJS from the Postman sandbox, newman, PowerShell 7.

**Spec:** `docs/superpowers/specs/2026-11-29-postman-collections-design.md`

## Global Constraints

- Local stack only: `.\scripts\dev.ps1 up -MockPayments`, seed data present.
- No change in any submodule, none to `scripts/seed`.
- No npm dependencies; generated JSON is checked in.
- Every request asserts `success`; error cases assert the exact error code.
- Seeded accounts are only used to log in. Wrong-PIN and wrong-ticket cases use users or phones created or invented by that run, never seeded ones.
- Known defects are asserted as current behaviour, request name prefixed `KNOWN:`.
- No commits unless the user asks.

**Where facts come from** (read, do not guess): request bodies are in `dg-tms-api/src/main/java/com/dipon/ticketing/{dto,admin/dto}`; error codes, statuses and role rules are asserted in `tests/api/cases/*.py`; AES, headers and envelope are in `tests/api/client.py`; what each app sends is in the caller code of that app.

## Review Focus

- Second run on the same database: no duplicate phone, coupon code, referral, `booking_request_id` or stall name failures.
- Ciphertext containing `+`, `/`, `=` in `requested_data`: reaches the API intact.
- Response `data` that fails to decrypt, or a non-JSON reply (API down): the request fails with a readable message, never passes.
- Ticket batch or PDF that never finishes: polling stops after 30 tries and fails.
- Environment pointed at a non-local URL: the request is refused before it is sent.

---

### Task 1: Generator core, environment, runner, web portal collection

**Files:**
- Create: `postman/build.mjs`, `postman/src/lib.mjs`, `postman/src/web.mjs`, `postman/run.ps1`
- Generated: `postman/ditf-web-portal.postman_collection.json`, `postman/ditf-local.postman_environment.json`

**Interfaces:**
- Produces, from `lib.mjs`:
  - `req(name, {method, path, base='{{adminUrl}}', token, query, body, enc, expect='ok', pre, test, followRedirects=true}) -> item`. `token` is a variable name. `enc` is `'body'` or `'query'`; the item keeps readable JSON and its pre-request script encrypts it (query: `requested_data`, URL-encoded). `expect` is `'ok'`, `{error, status=200}`, or `{status}` for non-envelope replies. `pre` and `test` are script strings; `test` can read `data` (already decrypted).
  - `poll(name, opts, doneExpr) -> item`: repeats itself every 2 s until `doneExpr` is true, at most 30 tries.
  - `folder(name, items)`, `collection(name, {headers}, folders)`.
- Produces, from each app module: `export default {file, collection, inventory}` where `inventory` is `string[]` of `'METHOD path'` with ids written `{id}`.
- Environment variables: `publicUrl=http://127.0.0.1:9096/ticket-booking`, `adminUrl=http://127.0.0.1:9097/ticket-booking`, `mockCheckoutUrl=http://localhost:18081`, `aesKey` (first 16 characters of `platform_secret_key`, read at build time as `client.py` does), `merchantId=1502418a38c547ed90d55e2028fe3fc4`, `adminPhone=1900003001`, `pin=1234`.

- [ ] **Step 1: Write the coverage check in `build.mjs`**

For each app module, every `inventory` entry must match at least one request (`{{var}}` path segments read as `{id}`, query ignored). Otherwise print `MISSING <file>: <entry>` and exit 1. Also exit 1 on duplicate request names within a collection (polling jumps by name).

- [ ] **Step 2: Add the web inventory with no requests, run `node postman/build.mjs`**

Inventory: `GET booking-config`, `GET check-referral-code`, `GET check-coupon-code`, `POST booking-master`, `POST initiate-payment`, `GET booking-master/{id}`, `POST find-ticket`.
Expected: exit 1, seven `MISSING` lines.

- [ ] **Step 3: Implement `lib.mjs` and the environment output**

Collection pre-request script throws unless the request host is `127.0.0.1` or `localhost`. Collection headers: `RequestID` (32 random characters per request) plus those passed in. AES-128-ECB PKCS7 Base64. Readable request and decrypted response go to `console.log`.

- [ ] **Step 4: Implement `web.mjs`**

Header `version: 2`. Folders `00 Setup` (admin login; create that run's coupon and referral code, labelled setup), then Nusrat, Tanvir, Salma, Imran per the spec's table. Bodies as the web portal sends them (`booking-table.component.ts`), `platform: 2`.
Payment: `initiate-payment` stores `webview_url`; Pay/Fail is `GET {{mockCheckoutUrl}}/done/{txnId}?ok=1|0` with redirects off, then `GET` the returned `Location` with redirects off, asserting 302 and its `txn_status`. Poll `booking-master/{id}` for `ticket_link`, then GET it and assert 200 with a PDF body.
Refusals: unknown coupon and referral, zero adults and children, payment of unknown booking, find-ticket with wrong phone (invented), already-used ticket (setup or admin scan, labelled setup). `KNOWN:` 11 adults accepted.

- [ ] **Step 5: Write `run.ps1`**

Runs `node postman/build.mjs`, then `newman run` for each generated collection with the environment (`-Only web|client|mobile` to pick one). Exit non-zero if the build or any run fails.

- [ ] **Step 6: Run `.\postman\run.ps1 -Only web` twice**

Expected: 0 failed assertions both times. Then run once with `--env-var publicUrl=http://example.com` and expect every public request refused before sending.

### Task 2: Client portal collection

**Files:**
- Create: `postman/src/client.mjs`; Modify: `postman/build.mjs`
- Generated: `postman/ditf-client-portal.postman_collection.json`

**Interfaces:**
- Consumes: `req`, `poll`, `folder`, `collection` from Task 1.

- [ ] **Step 1: Add the inventory, run the build, expect exit 1**

`POST verify-login-pin`; `GET|DELETE booking-user-master/{id}`; `GET booking-user-master`; `POST|PUT save-users-details`; `POST update-user-balance`; `GET user-transaction-ledger`; `GET booking-master`; `GET booking-barcode-details`; `POST total-records`; `POST total-adults-children`; `POST manual-ticket-total-count`; `POST manual-ticket-scanned-count`; `POST total-generated-ticket`; `POST booking-agent-balance-count`; `POST referral-details`; `POST|GET user-referral-codes`; `GET|POST|PUT coupons`; `GET|DELETE coupons/{id}`; `POST|PUT|GET merchant-stall-master`; `GET|DELETE merchant-stall-master/{id}`; `POST|GET qr-codes-collector`; `POST generate-qr-codes`; `GET staff-qr-generator`; `GET|PUT staff-qr-codes`; `GET staff-qr-scan-history`; `POST|GET user-ticket-generator`; `GET user-ticket-generator/{id}`; `POST user-ticket-generator/{id}/resume`; `GET background-job/{id}`; `POST user-ticket-status`.

- [ ] **Step 2: Implement `client.mjs`**

No `version` header. Folders: `00 Setup` (seeded admin login; create this run's admin staff, QR staff and ticket generator personas and log each in), Admin, Admin staff, QR staff, Ticket generator. Admin creates every role the portal offers (5, 1, 7, 2, 4, 8). Allowed and refused calls per role follow the controllers and `tests/api/cases/02` and `07`. `resume` on a completed batch asserts the refusal. Dashboard counts send `start_date` and `end_date`. Every `total-records` collection name the portal uses gets a request.

- [ ] **Step 3: Run `.\postman\run.ps1 -Only client` twice**

Expected: 0 failed assertions both times.

### Task 3: Mobile app collection

**Files:**
- Create: `postman/src/mobile.mjs`; Modify: `postman/build.mjs`
- Generated: `postman/ditf-mobile-app.postman_collection.json`

**Interfaces:**
- Consumes: `req`, `folder`, `collection` from Task 1.

- [ ] **Step 1: Add the inventory, run the build, expect exit 1**

`POST verify-login-pin`; `GET booking-user-master/{id}`; `GET booking-config`; `POST booking-master`; `GET booking-master/{id}`; `GET booking-master`; `GET booking-barcode-details`; `GET scan-barcode`; `POST scan-qr`; `POST scan-staff-qrcode`; `GET qr-codes-collector/{id}`; `POST total-records`; `POST total-adults-children`; `GET user-transaction-ledger`.

- [ ] **Step 2: Implement `mobile.mjs`**

Header `version: 2`. `00 Setup` (labelled): admin creates Karim (agent, topped up), a zero-balance agent, Rahim (scanner), a QR scanner, a stall, a staff member and an assigned QR card. Sale body as `booking_calculator.dart` builds it (`platform: 3`, `customer_dial_code: "+880"`, `txn_status: 3`, `payment_channel` 1 and 2). Scan rules as `barcode_rules.dart`: lookup drops the 13th digit, scan sends the raw string. Receipt QR plaintext comes from the booking's QR string, as the ticket repository does after decrypting. Refusals: no balance, scanner selling, agent scanning, second scan, bad barcode. Persona journeys per the spec's table.

- [ ] **Step 3: Run `.\postman\run.ps1 -Only mobile` twice**

Expected: 0 failed assertions both times.

### Task 4: README and full verification

**Files:**
- Create: `postman/README.md`; Modify: `docs/local-dev.md` (short "Postman collections" section after the automated tests)

- [ ] **Step 1: Write both**

README: prerequisites, import into Postman, run with `run.ps1`, persona table, "runs create real rows", edit `src/*.mjs` and rebuild (edits in Postman are overwritten).

- [ ] **Step 2: Run `.\postman\run.ps1` twice in a row**

Expected: exit 0 both times. Record request and assertion counts.

- [ ] **Step 3: Check nothing else changed**

Run: `git status --porcelain` and `git submodule foreach --quiet git status --porcelain`
Expected: only `postman/`, `docs/` additions beyond what was already modified before this work.
