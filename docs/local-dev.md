# Local dev and testing guide

How to run the DITF ticketing stack on one machine and test its clients. Run commands in PowerShell 7 (`pwsh`) from the
workspace root (`ditf-workspace`). No version-controlled file in a submodule is edited: settings come from environment
variables and git-ignored files.

## 1. The picture

```
 Web portal  :4200 ──────────────▶ Public API :9096 ─┐
 (visitors: book, pay, find ticket)                    ├──▶ PostgreSQL :5432 (container ditf-pg)
 Client portal :5000 ─┐                                │
 Mobile app ──────────┴─────────▶ Admin API  :9097 ───┘     both APIs are the same code (dg-tms-api);
 (admin, agents, gate staff)                                  the admin one starts with -Dapp.module=admin

 API ──▶ DGePay (payments) and S3 (ticket PDFs)               replaced locally by mocks, see section 5
```

| Component | Folder | Port | Debug port |
|---|---|---|---|
| Database | `docker-compose.dev.yml` | 5432 | |
| Public API | `dg-tms-api` | 9096 | 5005 |
| Admin API | `dg-tms-api` | 9097 | 5006 |
| Web portal (uses the public API) | `dg-tms-web-portal` | 4200 | |
| Client portal (uses the admin API) | `dg-tms-client-portal` | 5000 | |
| Mobile app (uses the admin API) | `dg-tms-mobile-app` | | |
| Mock DGePay / S3 | | 18080 / 18090 | |
| Mock checkout / media | | 18081 / 18091 | |

> **Always run the API with local settings.** The committed `application.properties` points at shared servers (S3
> storage, the DGePay UAT gateway) and includes credentials. `dev.ps1` and the VS Code tasks override storage. A run you
> set up yourself must set `STORAGE_ENDPOINT` (section 4.2), or it can write ticket PDFs to the shared bucket.

## 2. One-time setup

1. Install Docker Desktop, JDK 21, Node 22.12+ and PowerShell 7. For the payment mocks also install Python 3. Flutter
   3.50 is needed only for the mobile app.
2. Get the code and packages:
   ```powershell
   git submodule update --init
   pip install cryptography                       # payment mocks
   npm --prefix dg-tms-web-portal install
   npm --prefix dg-tms-client-portal install
   ```
3. Mobile app only: `copy dg-tms-mobile-app\env\dev.example.json dg-tms-mobile-app\env\dev.json`.

The web portals need no configuration: their local API addresses and AES key are already set.

## 3. Starting everything

```powershell
.\scripts\dev.ps1 up -MockPayments    # database, mocks, both APIs, both web portals, one window each
.\scripts\dev.ps1 up                  # without mocks: payments go to the DGePay UAT gateway, storage is disabled
.\scripts\dev.ps1 up -NoApi           # without the APIs
.\scripts\dev.ps1 infra               # database and mocks only, logging in the current terminal
.\scripts\dev.ps1 status              # which ports are listening
.\scripts\dev.ps1 down                # stop apps and mocks (-Db also stops the database)
```

Add `-Tabs` to `up` for one Windows Terminal window with a tab per process.

`up` and `infra` create the database container if needed and seed it. `up` also installs missing web packages. The APIs
are ready when `http://localhost:9096/ticket-booking/health` and `http://localhost:9097/ticket-booking/health` answer.
The first API start downloads Maven and compiles.

Personal overrides go in `scripts\dev.local.env` (`KEY=VALUE` per line, git-ignored), read by `dev.ps1` only. Examples:
`SCANNER_KEYS=gate-1:<random key>` enables the public gate-scan endpoint; `PAYMENT_RECONCILE_INTERVAL=off` stops the
background payment checker.

The script does not start the mobile app:

```powershell
cd dg-tms-mobile-app; flutter pub get; flutter run --dart-define-from-file=env/dev.json
```

The emulator uses `BASE_URL` `http://10.0.2.2:9097/` (set in `dev.example.json`). For a physical phone, set it to
`http://<PC LAN IP>:9097/`, join the same Wi-Fi and allow port 9097 in Windows Firewall. Run
`dart run build_runner build` only after changing freezed/json models.

## 4. Running and debugging the APIs

Code changes reload on the next request.

### 4.1 VS Code

Install the **Extension Pack for Java**.

1. Start Docker Desktop.
2. Stop anything left from an earlier run: `.\scripts\dev.ps1 down`
3. Start the database and mocks: `.\scripts\dev.ps1 infra`. Leave this terminal open: it shows the mock requests.
4. Open the workspace root in VS Code and let the Java import finish.
5. In **Run and Debug** (`Ctrl+Shift+D`), select **Run + debug both APIs** and press `F5`. Wait until both API terminals
   print `Listening on:` and the debugger attaches. If an API fails first, VS Code keeps waiting: check its terminal.
6. Press `Ctrl+Shift+P`, choose **Tasks: Run Task**, then **both portals**. Two terminals open side by side:
   web portal `http://localhost:4200`, client portal `http://localhost:5000`.

To stop: stop the debugger, run **Tasks: Terminate Task** for the APIs and portals, then `.\scripts\dev.ps1 down`. To reattach to
APIs that are still running, select **Attach both (already running)**.

The tasks (`.vscode\tasks.json`) hold their own copy of the settings in `scripts\dev.ps1`: change both together. They do
not read `scripts\dev.local.env`.

### 4.2 IntelliJ IDEA

1. Create `dg-tms-api\.env`. Quarkus dev mode reads it; environment variables override it. It must not be committed: add
   `.env` to the file printed by `git -C dg-tms-api rev-parse --git-path info/exclude`.
   ```properties
   QUARKUS_DATASOURCE_JDBC_URL=jdbc:postgresql://127.0.0.1:5432/ditf
   QUARKUS_DATASOURCE_USERNAME=ditf
   QUARKUS_DATASOURCE_PASSWORD=ditf
   APP_PUBLIC_BASE_URL=http://localhost:9096
   APP_PAYMENT_RESULT_REDIRECT_URL=http://localhost:4200/txn-status
   DGEPAY_BASE_URL=http://127.0.0.1:18081/payment_gateway
   DGEPAY_CLIENT_ID=test-client
   DGEPAY_CLIENT_SECRET=mocksecret0123456789abcdef
   DGEPAY_API_KEY=mock-api-key
   STORAGE_ENDPOINT=http://127.0.0.1:18090
   STORAGE_ACCESS_KEY=testaccess
   STORAGE_SECRET_KEY=testsecret123
   STORAGE_PUBLIC_URL=http://127.0.0.1:18091
   ```
   Use `127.0.0.1`, not `localhost`, which can reach another PostgreSQL over IPv6.
2. Run `.\scripts\dev.ps1 infra` (or `up -NoApi -MockPayments` to include the web portals).
3. Open the `dg-tms-api` folder as the project. Set JDK 21 in Project Structure and in the Maven Runner JRE.
4. Create the run configurations (the API has no `main()`; it runs through Maven):

   | Name | Type | Settings |
   |---|---|---|
   | `Quarkus Dev` | Maven | command `quarkus:dev` |
   | `Quarkus Dev (admin)` | Maven | command `quarkus:dev -Dapp.module=admin -Dbuild.dir=target/admin-dev -Ddebug=5006`; env `QUARKUS_HTTP_PORT=9097`, `QUARKUS_LOG_FILE_PATH=logs/admin.log`, `ADMIN_TOKEN_SECRET` (32+ characters) |
   | `Attach Quarkus (Public)` | Remote JVM Debug | `localhost:5005` |
   | `Attach Quarkus (Admin)` | Remote JVM Debug | `localhost:5006` |

5. Run a `Quarkus Dev` configuration, wait for `Listening on:`, then Debug the matching `Attach` one. Debug on the Maven
   configuration would debug Maven, not the API.

## 5. Payments and ticket PDFs locally

The mocks (`dev.ps1 infra` or `up -MockPayments`) replace DGePay and S3:

| Mock | Port | Does |
|---|---|---|
| `dg-tms-api/src/test/e2e/mock_dgepay.py` | 18080, 18090 | fake DGePay with the real AES/HMAC checks; fake S3 |
| `scripts/mock_checkout.py` | 18081 | checkout page with Pay / Fail buttons; the API calls this one |
| `scripts/mock_media.py` | 18091 | serves the saved ticket PDFs (kept in `%TEMP%\ditf-mock-uploads`) |

`scripts/mocks.py` runs all of them in one process with one request log; Ctrl+C stops them.

Settings are read at startup, so restart the APIs after switching between mock and non-mock settings.

Full test, as the visitor, with the stack running on mocks:

1. Book on `http://localhost:4200` and press pay. The browser lands on `http://localhost:18081/pay/<id>`.
2. Press **Pay**: the API settles the payment and the browser returns to `/txn-status`, which waits for the ticket and
   shows the download links.
3. Press **Fail** on another booking: `/txn-status` shows the failed state and the booking can be paid again.
4. Check that `/find-ticket` (phone + ticket number) finds the booking and the API log has no `ERROR`.

`.\scripts\mock-pay.ps1` (`-Fail`, `-Booking <number>`) does the same as the buttons. Unlike production, no
server-to-server payment notification (IPN) is sent; the callback alone settles the payment.

## 6. Database and test data

Connection: `postgresql://ditf:ditf@localhost:5432/ditf?sslmode=disable` (dev only). Data lives in a Docker volume and
survives restarts. The API applies `db/schema.sql` and `db/change.sql` at startup.

| Task | Command |
|---|---|
| Create the container | `docker compose -f docker-compose.dev.yml up -d` |
| Start a stopped container | `docker start ditf-pg` |
| Seed, or refresh the dates of the seed data | `.\scripts\seed\seed.ps1` |
| Clean slate (**deletes all data**) | `docker compose -f docker-compose.dev.yml down -v`, then create and seed |

Seeding is repeatable and replaces only its own rows (ids starting `5eed5eed`). `dev.ps1` runs it on every `up` and
`infra`. All PINs are `1234`.

| Who | Login | Use |
|---|---|---|
| Admin | `1900003001` | client portal (everything) |
| Admin staff | `1900005001`..`003` | client portal, limited |
| Agent | `1900001001`..`010` | mobile: sell tickets. `1900001010` has zero balance ("Insufficient balance." test) |
| Ticket scanner | `1900002001` | mobile: gate scan |
| QR staff / scanner / ticket generator | `1900006001` / `1900007001` / `1900008001` | client portal and mobile roles |

Public bookings (web portal `/find-ticket`, phone + ticket number):

| Phone | Ticket number | State |
|---|---|---|
| `01711000001` | `7700000001` | paid, not scanned (the happy path) |
| `01711000004` | `7700000004` | paid, already scanned: the API answers `TICKET_ALREADY_USED` |
| `01711000002` | `7700000002` | pending |
| `01711000003` / `01711000005` | `7700000003` / `7700000005` | failed / never paid |

The first row returns the booking and its links, the second `TICKET_ALREADY_USED`, and a phone that does not belong to
the booking `TICKET_NOT_FOUND`. Gate barcodes are `2` + 11 digits (`200000100001` is booking 1).

Merchant staff (`190000400N`) have no PIN. The seed also has edge cases: a deactivated user per role (`190000R099`),
percent and flat coupons, a payment retried with two checkout ids, paid bookings without a PDF yet, soft-deleted
bookings, an unused referral code, an inactive stall, and QR card `50000000004` at its daily scan limit.

Seeded ticket links are placeholders (`https://example.invalid/...`). Only a booking you pay on the mocks has a real PDF.

## 7. Test scenarios (what to click, what you should see)

**A. Web portal, visitor** (public API; payment steps need the mocks)
1. `http://localhost:4200`: prices and bus routes load (needs the seeded `booking_configs`).
2. Fill the form (phone `01XXXXXXXXX`, 11 digits), try coupon `DgePay10` and a referral code, submit. The server
   re-prices the booking itself; the amount the page sends is ignored.
3. Pay: `mock-pay.ps1`, then `/txn-status` as in section 5. Expected: status becomes paid, download links appear.
4. `/find-ticket` with the phone and the new ticket number (shown on the status page). Expected: the same links.
   With the seed values from section 6 you get the paid booking; wrong values return an error, and repeated wrong
   guesses are rate limited by the API.
5. Failure path: `mock-pay.ps1 -Fail`. Expected: the booking ends as failed (`txn_status` 4). The API accepts a new
   payment on the same booking (a new attempt id); whether the page offers a retry button is not documented, so check.

**B. Client portal, admin** (admin API on 9097, nothing else needed)
1. `http://localhost:5000`, log in `1900003001` / `1234`.
2. Dashboard figures load; the bookings list shows the seeded and your new bookings.
3. Agents: top up agent `1900001001` and watch the ledger (`user-transaction-ledger`) and the balance change.
4. Ticket search finds a ticket by number; the scan history shows scans.
5. Bulk ticket batch: starts a background job; the page polls `background-job/{id}` until it ends.
A 401 sends you back to `/login`, a 403 shows "not allowed".

**C. Mobile app, agent and gate** (admin API on 9097)
1. Log in as agent `1900001001`. The balance shows.
2. Sell a ticket. One call prices it, debits the balance and stores the booking as paid. The agent `1900001010` must be
   refused with "Insufficient balance."
3. Log in as scanner `1900002001`, scan a gate barcode (`2` + 11 digits; `200000100001` is booking 1). A second scan of
   the same barcode must be refused.
4. Cross-check: the sale appears in the client portal's bookings list and in the agent's ledger; a ticket just scanned
   on the phone is "already scanned" in the web portal's find-ticket.

## 8. Seeing the data (it is encrypted)

The request bodies and most response `data` fields are AES-128-ECB with the API's `platform_secret_key`.

```powershell
.\scripts\aes.ps1 d "<request body from DevTools>"                      # to readable JSON
.\scripts\aes.ps1 d '{"success":1,"error":[],"data":"<...>"}'           # a whole response works too
.\scripts\aes.ps1 e '{"booking_master_id":"<id>","payment_method":"bkash"}'   # to replay a call with curl/Postman
```

Errors are plain `{"success":0,"error":["CODE"]}`. **`SOMETHING_WENT_WRONG` always means an unexpected exception:** open
`dg-tms-api\logs\application.log` (admin API: `logs\admin.log`) and search for `Unexpected error`; the stack trace names
the cause. A database look: `docker exec ditf-pg psql -U ditf -d ditf -c "select booking_number, txn_status, txn_id from booking_master order by created_date desc limit 5"`
(`txn_status`: 1 pending, 2 processing, 3 paid, 4 failed).

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `no password was provided` | `QUARKUS_DATASOURCE_PASSWORD` not set, or `dg-tms-api\.env` not found (run from `dg-tms-api`). |
| `Connection refused` on 5432 | Container stopped (`docker start ditf-pg`), or another PostgreSQL owns the port. |
| `password authentication failed` | The app reached a different PostgreSQL. Use `127.0.0.1` in `.env`. |
| Admin API exits at startup | `ADMIN_TOKEN_SECRET` missing or shorter than 32 characters. |
| Admin login answers 404 on 9097, or `Invalid or corrupt jarfile` at startup | Both APIs ran from the same build folder. Start the admin one with `-Dbuild.dir=target/admin-dev` and restart both. The flag works only if `dg-tms-api/pom.xml` defines `build.dir` (as of 2026-11-29 a local, uncommitted edit). |
| Admin API: "port 9096 already in use" | `QUARKUS_HTTP_PORT=9097` not set for that run. |
| Client portal login or network errors | The admin API (9097) is not running; the portal does not use 9096. |
| Web portal error on pay without mocks | The call goes to the DGePay UAT gateway. Switch to the mocks and restart the public API. |
| `container name "/ditf-pg" is already in use` | The container exists: `docker start ditf-pg`, then seed. |
| `PAYMENT_GATEWAY_ERROR` on pay | The gateway rejected or could not be reached; the log has `DGePay /initiate_payment failed ...`. With the mock: are 18080 and 18081 running, and is `DGEPAY_BASE_URL` the 18081 one? |
| Find Ticket button does nothing | The form is invalid and the page shows no message: phone must be exactly 11 digits and the second field filled. |
| Download opens `example.invalid` | Seeded placeholder link. Pay a booking on the mocks to get a real one. |
| `/txn-status` waits for 2 minutes | PDF not made: the API cannot reach storage (check the mocks and `STORAGE_ENDPOINT`). The booking is still paid. |
| `mock-pay.ps1`: "mock never saw checkout" | That attempt predates the mock or the API ran without the mock settings. Start a new payment. |
| A pending booking after a failed pay | A payment attempt is recorded before the gateway call; a failure that is not a gateway error does not undo it. Pay again on the same booking, or ignore it. |
| Mobile: configuration error screen | An empty value in `env\dev.json`. |
| Mobile cannot reach the API | Emulator: `10.0.2.2`. Phone: the PC's LAN IP, not `localhost`, plus the firewall rule. |
| `release version 21 not supported` | Maven Runner JRE is not JDK 21. |

## Automated API tests (no browser)

`.\scripts\test.ps1 -Up -Open` runs the API test cases one after another against the running stack (mock payments on) and
writes an HTML report to `reports\api\latest.html`. Details and how to add cases: `tests/api/README.md`. The tests make
real changes in the dev database (new bookings, an agent, a stall, a ticket batch), so run them only against this local
stack. `-Fast` skips the one case that takes about 2 minutes. Needs `pip install cryptography jinja2`.

## Automated web-portal tests (browser)

Playwright drives the web portal in a real Chromium: booking form (counts, totals, VAT, coupon, referral, language, terms),
pay and fail through the mock checkout, ticket download, find-ticket, redirects. Every case takes full-page screenshots.
The suite lives in `tests/web` (its own `package.json`); nothing in a submodule is touched.

```powershell
.\scripts\test-web.ps1 -Up -Open      # start the stack if needed (dev.ps1 up -MockPayments), run everything, open the HTML report
.\scripts\test-web.ps1                # stack already running
.\scripts\test-web.ps1 -Only 03       # one spec file (02-pay, 03-find-ticket, ...);  -Headed to watch the browser
```

First run installs Playwright and Chromium into `tests\web` (needs internet once). Needs the stack with `-MockPayments`
(web portal :4200, public API :9096, mock checkout :18081) and the seed data (`scripts\seed\seed.ps1`, run by `dev.ps1`).
Exit code is 0 only if every case passes. The pay cases create real bookings in the dev database (not seed rows), so run
them only against this local stack.

Output (git-ignored, in `reports\web\`): `html\index.html` (the report: each case with its steps and screenshots, plus
trace and video for failures), `results.json`, `artifacts\`. Reopen a finished report with
`cd tests\web; npm run report`. Debug one failure: `cd tests\web; npx playwright show-trace ..\..\reports\web\artifacts\<case>\trace.zip`.
To add a case, add a `test(...)` to a file in `tests\web\specs` and call `shot(page, info, 'name')` where a screenshot helps;
the helpers (`openBooking`, `pickCount`, `fillBooking`, `summary`) are in `specs\helpers.ts`.

## Automated client-portal tests (browser)

Playwright drives the admin back office in a real Chromium: login and its failures (short phone/PIN, wrong PIN, an agent
logging in), every menu screen, agents (add, validation, duplicate phone), topup/withdraw (balance, zero, over-balance),
the people screens (admin staff, QR scanners, ticket generators, referral users), coupons (percent/fixed, validation,
duplicate, edit), merchant stalls, staff QR codes, ticket batches, ticket search, leader board. Each case takes
screenshots **and is recorded on video**. The suite lives in `tests/client` (its own `package.json`); nothing in a
submodule is touched.

```powershell
.\scripts\test-client.ps1 -Up -Open      # start the stack if needed (dev.ps1 up -MockPayments), run everything, open the HTML report
.\scripts\test-client.ps1                # stack already running (needs client portal :5000 and admin API :9097)
.\scripts\test-client.ps1 -Only 06       # one spec file (03-agents, 04-topup-withdraw, 06-coupons, ...);  -Headed to watch the browser
```

First run installs Playwright and Chromium into `tests\client` (needs internet once). Run it from PowerShell 7 (`pwsh`).
Needs the seed data (`scripts\seed\seed.ps1`, run by `dev.ps1`). Exit code is 0 only if every case passes. The cases create
real rows in the dev database (agents, staff, coupons, stalls, QR codes, ticket batches), so run them only against this
local stack; they use fresh phone numbers and codes each run.

Output (git-ignored, in `reports\client\`): `html\index.html` (each case with its steps, screenshots and a video; failures
also keep a trace), `results.json`, `artifacts\`. Reopen a finished report with `cd tests\client; npm run report`. Debug one
failure: `cd tests\client; npx playwright show-trace ..\..\reports\client\artifacts\<case>\trace.zip`.
To add a case, add a `test(...)` to a file in `tests\client\specs` and call `shot(page, info, 'name')` where a screenshot
helps; helpers (`loginAdmin`, `fillPerson`, `openList`, `submit`, toast checks) are in `specs\helpers.ts`.
Behaviour found while writing the cases: the merchant-stall form accepts a duplicate stall number (no uniqueness check),
and admin-staff rows have no detail page.

## Postman collections

One collection per app (web portal, client portal, mobile app) acting out its functions as named users. With the stack up
on mocks: `.\postman\run.ps1` (needs `newman`), or import the files from `postman\` into Postman. See `postman/README.md`.
