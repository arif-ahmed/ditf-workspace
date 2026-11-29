# DITF 2027: Gate Scanning Architecture and Database Review

Date: 2026-11-27. Status: **for review; nothing has been implemented.**

| Repository | Branch | Commit |
|---|---|---|
| `dg-tms-api` | pgsql-migration | `d9a8642` |
| `dg-tms-mobile-app` | pgsql-migration | `c4dc750` |
| `dg-tms-client-portal` | pgsql-migration | `2add7ca` |
| `dg-tms-web-portal` | pgsql-migration | `4c0f61e` |

Evidence tags: **[SRC]** read in source, **[PG]** expected PostgreSQL behaviour, **[MEASURED]** run on a local test database (Appendix A), **[EST]** estimate from stated assumptions, **[REC]** recommendation, **[BIZ]** needs a business decision.

Path shorthand: `API/` = `dg-tms-api/src/main/java/com/dipon/ticketing/`, `APP/` = `dg-tms-mobile-app/lib/`, `PORTAL/` = `dg-tms-client-portal/src/app/`.

---

## 01. Executive summary

**The admission core is sound.** One conditional `UPDATE` plus a history `INSERT` runs as a single statement. In testing, 20,000 competing attempts on 500 tickets produced exactly 500 admissions and 500 history rows, and a forced history failure rolled the admission back [MEASURED].

**The database design is not the gate bottleneck at the volumes tested.** With 2 million tickets, the six-statement sequence and a two-statement variant reached the same ceiling (about 4,300 scans/s, 20 connections) because commit latency dominates [MEASURED]. The peak scenario is 30 scans/s. Reducing queries, denormalising, a new admission table or Redis would not buy measurable capacity here.

**The real risks are around the core:**

| # | Risk | Severity |
|---|---|---|
| F-01 | The app's "QR" mode says a ticket is "authorized and valid" without checking whether it is paid or already used | Critical if gates use it |
| F-02 | The success screen does not show how many people the ticket admits | High |
| F-03 | The app re-opens the camera 1 s after success; a ticket still in view gets a red "already used" | High (confirm on device) |
| F-04 | A lost response and a retry look the same as fraud: the visitor is refused | High |
| F-05 | Gate scans share one process and connection pool with the admin dashboard, which loads unpaginated booking lists into memory | High |
| F-06 | Mobile network timeouts are 30 to 60 s | High |
| F-07 | "Scanned" counts filter by ticket creation date, so they disagree with adult/child totals | High (reporting) |
| F-00 | Production secrets are committed in `application.properties` | Critical (outside gate scope) |

**Decision: optimise incrementally.** Keep the schema and the atomic claim. Fix the app behaviours, remove the redundant call, bound the dashboard queries, and run gate traffic on its own instance of the same code against the same database.

**Not established:** the cause of last year's outage. Nothing in these repositories shows it, and this PostgreSQL code is not shown to be what ran then. Do not treat this review as proof that the peak problem is solved; the API was not load-tested.

---

## 02. Current business workflow

1. A gate operator logs in to the mobile app with phone and PIN. The app talks to the **admin API** (`env/prod.example.json`: `https://admin-api.ditf2026.com/`; `APP/core/config/env.dart`) [SRC].
2. The operator opens barcode mode. The camera reads the printed EAN-13.
3. The app sends two requests at once: a barcode lookup and the scan.
4. The server checks: format and check digit, ticket exists, active, not used, booking paid. Then it claims the ticket atomically.
5. Success: green screen, "Barcode verified successfully", camera returns after 1 s. Failure: red screen with the reason and, sometimes, "You have already entered the fair using this barcode on …"; the operator taps **Scan Again**.

Example: a family buys one booking with 3 adults and 1 child. It has **one** barcode. The first scan admits all four and consumes the ticket. There is no partial entry [SRC `BookingService.save`, `claim`]. The server returns the counts, but the app shows only the message (F-02).

Three different things are called "scanning":

| Flow | Endpoint | Admits? | Writes |
|---|---|---|---|
| Visitor barcode | `GET ticket-booking/scan-barcode` | **Yes** | barcode row + `ticket_scans` |
| Customer QR verification | `POST ticket-booking/scan-qr`, then `GET booking-master/{id}` | No (look-up) | none |
| Staff QR | `POST ticket-booking/scan-staff-qrcode` | Staff stall card, daily limit | `staff_qr_scan_history` (`@Transactional`, `FOR UPDATE`) |

There is also a second barcode route on the **public API** for devices with an `X-Scanner-Key`. No client in these four repositories calls it; only tests do [SRC]. [BIZ] Will hardware scanners use it in 2027?

---

## 03. End-to-end code execution flow

### 3.1 Trace (mobile route)

| # | Component | Location | Behaviour and errors |
|---|---|---|---|
| 1 | Camera | `APP/features/scanner/presentation/widgets/camera_phase.dart:30-39,50` `_onDetect` | `MobileScanner` 7.5.0 with default detection settings; passes the first non-null raw value |
| 2 | Screen | `APP/features/scanner/presentation/scanner_screen.dart:75-89` | Camera mounted only in `scanning` phase |
| 3 | Controller | `APP/.../scanner_controller.dart:184-208` `onCodeDetected` | Ignores detections unless phase is `scanning`; sets `processing` before any `await`, so one detection burst gives one scan. On barcode success starts a 1 s resume timer (`:17`, `:200-206`) |
| 4 | Controller | `scanner_controller.dart:230-260` `_processBarcode` | Starts `_barcodeDetails` (not awaited), then awaits `scanBarcode`. Details are awaited **only on failure**; their errors become `null` |
| 5 | Repository | `APP/features/ticketing/data/ticket_repository_impl.dart:120-153` | Details: plain query parameters. Scan: AES-encrypted `requested_data` appended to the URL |
| 6 | HTTP client | `APP/core/network/api_client.dart:68-75,93-146` | Link check, new `RequestID` per call, `version: 2`, `Authorization: Token`. Timeouts: connect 30 s, send 60 s, receive 60 s. **No retry, no debounce** beyond the phase guard |
| 7 | Error mapping | `api_client.dart:153-222` | Timeout: "Request timed out". Connection error, 404, 500, 502, 503, 504: "maintenance" event. 401: logout |
| 8 | Version filter | `API/controller/VersionFilter.java` | 406 if `version` < `app.supported.version` |
| 9 | Controller | `API/admin/controller/OperatorController.java:86-96` `scan` | `auth.require(TICKET_SCANNER, QR_SCANNER, ADMIN, ADMIN_STAFF)`, decrypt, blank check. Passes device `"app"` and `scanner.id`; the payload's `scanned_by` is ignored |
| 10 | Auth | `API/admin/service/AdminAuthService.java:68-102` | HMAC and expiry in memory, then `StaffUserRepository.findActiveById` (`:25-27`) |
| 11 | Service | `API/service/ScanService.java:36-79` `scan` | Check digit (`:81-93`), find ticket (`:41`), active (`:45`), used (`:48`), booking paid (`:51-54`), head count (`:59-60`), claim (`:61`) |
| 12 | Repository | `API/repository/TicketBarcodeRepository.java:67-94` | `findTradeFair`, `claim` |
| 13 | JDBC | `API/repository/Db.java:246-252` `run` | Each call borrows a pooled connection, autocommits, returns it. `scan` has no `@Transactional` |
| 14 | Response | `API/utils/PlatformCrypto.java:57-63`, `API/controller/ApiErrors.java` | Encrypted `ScanResult`, or `{"success":0,"error":[reason]}`. SQL errors become 500 `SOMETHING_WENT_WRONG` |
| 15 | App result | `APP/features/scanner/domain/scan_result.dart`, `.../widgets/scan_result_view.dart` | Only `message` is read from the success payload |

Core snippet (`ScanService.java:48-64`):

```java
if (Boolean.TRUE.equals(ticket.trade_fair_ticket_barcode_valid)) throw refuse(ALREADY_USED, ...);
BookingMaster booking = bookings.findById(ticket.booking_master_id);
if (booking == null || !Objects.equals(booking.txn_status, PaymentService.STATUS_SUCCESS)) throw refuse(NOT_PAID, ...);
...
TicketBarcode claimed = barcodes.claim(barcode, scannedBy, device, now, adults, children);
if (claimed == null) throw refuse(ALREADY_USED, barcode, device); // another gate won the race
```

`trade_fair_ticket_barcode_valid = true` means **used**, despite the name.

### 3.2 Sequence

```mermaid
sequenceDiagram
    participant C as Camera
    participant A as ScannerController
    participant API as Admin API
    participant DB as PostgreSQL
    C->>A: barcode detected
    par details lookup
        A->>API: GET booking-barcode-details
        API->>DB: Q1 staff user by id
        API->>DB: Q2 barcode row (active)
        API-->>A: row or not found
    and admission
        A->>API: GET scan-barcode (encrypted)
        API->>DB: Q3 staff user by id
        API->>DB: Q4 barcode row
        API->>DB: Q5 booking row
        API->>DB: Q6 UPDATE + INSERT (one statement, one commit)
        API-->>A: result or refusal
    end
    alt success
        A->>A: show message, resume camera after 1 s
    else failure
        A->>A: await details, show reason and notice
    end
```

### 3.3 API contracts

| | Admin scan (mobile) | Public scan (device key) | Barcode details |
|---|---|---|---|
| Request | `GET /ticket-booking/scan-barcode?requested_data=<AES>` on admin API | same path on public API | `GET /ticket-booking/booking-barcode-details?trade_fair_ticket_barcode=…` (or `bus_ticket_barcode`, `booking_master_id`, list filters) |
| Auth | `Authorization: Token <hmac>` | `X-Scanner-Key` | Token |
| Roles | scanner (2), QR scanner (7), admin (3), admin staff (5) | configured keys only | those plus ticket generator and agent (agent: own sales) |
| Other headers | `RequestID`, `version` | optional `RequestID` | `RequestID`, `version` |
| Payload (decrypted) | `{"barcode_string","scanned_by"}` | same | query parameters, unencrypted |
| Success | `{"success":1,"error":[],"data":"<AES>"}` with `message, booking_master_id, booking_number, total_adult_quantity, total_child_quantity, scanned_date` | same | `data.ticket_barcode_details_list[]`: whole row, unencrypted, including `booking_qr_string` |
| Business refusal | HTTP **200**, `success:0`: `Invalid barcode string`, `Ticket already used`, `Ticket not paid`, `Ticket not activated` | same | `BOOKING_BARCODE_DETAILS_DATA_NOT_FOUND` |
| Other errors | 400 `BAD_REQUEST`, 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 406, 500 | 401 `UNAUTHORIZED_SCANNER` | 401, 403 |
| DB on auth | 1 query | 0 (in-memory keys, constant-time compare, `ScannerAuth.java`) | 1 query |
| Scanner identity | from session: `scanned_by` = user id, `scanned_device` = `"app"` | device from key; **`scanned_by` trusted from payload** | n/a |

- **The auth query is worth keeping.** It makes deactivation and role changes immediate (`AdminAuthService` class comment) and costs 0.05 ms [MEASURED].
- **GET for admission is wrong in principle** [SRC]: it changes state, and proxies, crawlers or HTTP stacks may repeat or log GETs. The atomic claim prevents double admission. [REC] Add `POST` accepting the same encrypted body, keep `GET` until all clients (mobile app, any hardware scanner, `tests/api`, `src/test/e2e`) have moved.
- AES-128-ECB with a key shipped inside the app and portals is obfuscation, not protection. Rely on TLS and the token.

---

## 04. Current database architecture

Source: `dg-tms-api/src/main/resources/db/schema.sql`; upgrades `change.sql` (version 2, coupons only); import `scripts/migrate/mongo_to_pg.sql`. Ids are `text`, times are epoch-second `bigint`. **There are no declared foreign keys or CHECK constraints on any scan table** (partition range checks aside).

```mermaid
erDiagram
    booking_master ||--o{ booking_barcode_details : "booking_master_id (logical)"
    booking_barcode_details ||--o| ticket_scans : "barcode_id (logical)"
    booking_user_master ||--o{ ticket_scans : "scanned_by (logical)"
    user_ticket_generator ||--o{ booking_barcode_details : "user_ticket_generator_id (logical)"
    background_job }o--|| user_ticket_generator : "reference_id (logical)"
    booking_master {
        text id PK
        text booking_number
        smallint txn_status
        jsonb trade_fair_ticket_booking_info
        boolean is_active
    }
    booking_barcode_details {
        text id PK
        text booking_master_id
        text trade_fair_ticket_barcode UK
        boolean trade_fair_ticket_barcode_valid
        bigint trade_fair_ticket_barcode_scanned_date
        text scanned_by
        text scanned_device
        boolean is_active
    }
    ticket_scans {
        text barcode_id PK
        bigint scanned_date PK
        int adults
        int children
    }
    booking_user_master {
        text id PK
        smallint user_role
        boolean is_active
    }
```

### 4.1 Tables on the scan path

**`booking_barcode_details`** (`schema.sql:192-224`): one row per ticket.
- Not null with defaults: `*_valid` (false), `is_active` (true). Nullable: `booking_master_id`, both barcodes, all scan columns.
- Indexes: PK; **unique** `booking_barcode_fair_uq(trade_fair_ticket_barcode)`; partial `bus_idx`, `batch_idx(user_ticket_generator_id, created_date)`, `qr_idx`, `scanned_by_idx(scanned_by, created_date)`; `booking_idx`.
- Writers: booking creation, agent sale, batch generation, batch activation, scan claim, migration, seed. Growth: 1 row per ticket sold or generated.
- Synthetic size: 426 MB heap, 558 MB indexes at 2 M rows (214 B/row) [MEASURED].

**`booking_master`** (`:113-168`): booking and payment. `txn_status` nullable (1 pending, 2 processing, 3 success). Six `jsonb` columns, including the gateway response. 15 indexes besides the PK (GIN trigram and jsonb among them); a statement trigger sends `pg_notify` on status/insert changes. Synthetic: 2.6 GB heap, 989 MB indexes, 1.35 KB/row [MEASURED].

**`booking_user_master`** (`:280-298`): staff. PK lookup per authenticated call. Small.

**`ticket_scans`** (`:228-243`): append-only log, one row per admission. PK `(barcode_id, scanned_date)`, `PARTITION BY RANGE (scanned_date)` per Dhaka day, `ticket_scans_default`; indexes BRIN(date), `(scanned_by, scanned_date)`, partial batch. 1 M rows = 144 MB heap, 138 MB indexes [MEASURED].

Also touched indirectly: `user_ticket_generator` and `background_job` (batch activation); `user_transaction_ledger` (agent sales).

### 4.2 Sources of truth

| Fact | Authoritative location |
|---|---|
| Ticket identity, barcode | `booking_barcode_details.id`, `.trade_fair_ticket_barcode` (12 digits; check digit computed) |
| Payment status | `booking_master.txn_status` (copies inside the jsonb infos are not read by the scan) |
| Adult / child quantity | `booking_master.trade_fair_ticket_booking_info` |
| Validity / activation | `booking_barcode_details.is_active` **and** booking `is_active` **and** `txn_status = 3` |
| Admission status | `booking_barcode_details.trade_fair_ticket_barcode_valid` |
| Scanner, scan time | barcode row; copied to `ticket_scans` in the same statement |
| Scan history | `ticket_scans` (admissions only; refusals exist only in log files) |
| Head count at admission | `ticket_scans.adults / children` (snapshot) |

---

## 05. SQL execution analysis

All statements run read committed (server default; the application sets no isolation level), autocommit, one pool borrow each, one round trip each.

| ID | Statement (parameterised) | Source | R/W, index | Execution time [MEASURED] | Needed? |
|---|---|---|---|---|---|
| Q1, Q3 | `SELECT * FROM booking_user_master WHERE id=? AND is_active` | `StaffUserRepository.java:26` | R, PK (seq scan on 60 rows) | 0.05 ms | Yes (Q1 only because of the details call) |
| Q2 | `SELECT * FROM booking_barcode_details WHERE trade_fair_ticket_barcode=? AND is_active ORDER BY created_date DESC, id` | `TicketBatchController.java:136-177`, `ListParams.java:62-79` | R, unique index | 0.07 ms | No on success |
| Q4 | `SELECT * FROM booking_barcode_details WHERE trade_fair_ticket_barcode=?` | `TicketBarcodeRepository.java:67-70` | R, unique index | 0.02 ms | Gives the refusal reason |
| Q5 | `SELECT * FROM booking_master WHERE id=? AND is_active` | `BookingRepository.java:31-33` | R, PK | 0.05 ms | Yes today: payment and head count |
| Q6 | below | `TicketBarcodeRepository.java:76-94` | W, unique index + insert | 0.9 ms plus commit | Yes |

Q2 triggers one `information_schema.columns` query on its first use per process (`AdminDb.columnTypes`, cached).

```sql
WITH claimed AS (
    UPDATE booking_barcode_details
    SET trade_fair_ticket_barcode_valid = true, trade_fair_ticket_barcode_scanned_date = ?,
        scanned_by = ?, scanned_device = ?, updated_by = ?, updated_date = ?
    WHERE trade_fair_ticket_barcode = ? AND is_active AND NOT trade_fair_ticket_barcode_valid
    RETURNING *
), logged AS (
    INSERT INTO ticket_scans (barcode_id, booking_master_id, trade_fair_ticket_barcode, scanned_date,
                              scanned_by, scanned_device, user_ticket_generator_id, adults, children)
    SELECT id, coalesce(booking_master_id, ''), trade_fair_ticket_barcode, trade_fair_ticket_barcode_scanned_date,
           scanned_by, scanned_device, user_ticket_generator_id, ?, ?
    FROM claimed
)
SELECT * FROM claimed;
```

WAL for one claim: about 10 records, 1.2 KB, excluding full-page images [MEASURED].

### 5.1 Traces per scenario (mobile route, details call included)

| Scenario | Statements in order | Count = round trips | Row writes | Table operations | Concern |
|---|---|---|---|---|---|
| 1. First successful scan | Q1,Q2 ∥ Q3,Q4,Q5,Q6 | 6 | 2 (1 update, 1 insert) | 6 reads, 2 writes | Q1, Q2 wasted |
| 2. Already used | Q1,Q2 ∥ Q3,Q4 | 4 | 0 | 4 reads | none |
| 3a. Bad format or check digit | Q3; details Q1 (+Q2 if prefix `1` or `2`) | 2 to 3 | 0 | 2 to 3 reads | details still queried |
| 3b. Unknown barcode | Q1,Q2 ∥ Q3,Q4 | 4 | 0 | 4 reads | none |
| 4. Unpaid | Q1,Q2 ∥ Q3,Q4,Q5 | 5 | 0 | 5 reads | none |
| 5. Inactive | Q1,Q2 (no row) ∥ Q3,Q4 | 4 | 0 | 4 reads | "Not activated" only for batch tickets; others say "Invalid" |
| 6. Concurrent, same barcode | winner as 1; loser stops at Q4 (4) or runs Q6 and updates 0 rows (6) | 4 or 6 | winner only | row lock held until commit | loser reason is always "already used" |
| 7. Retry after timeout | committed: as 2. Not committed: as 1 | 4 or 6 | 0 or 2 | | F-04 |
| 8. Auth failure | bad or expired token: 0. Deactivated user: Q1, Q3 | 0 or 2 | 0 | | 401 logs the app out |

Transaction boundary: only Q6 writes, and it is its own transaction. Connection borrows equal the statement count. Public route: no Q1 to Q3, so 3 statements on success.

---

## 06. Hypothesis validation

### A. Redundant mobile call: **Confirmed**
- Every barcode scan starts both requests (`scanner_controller.dart:236-238`); details are read only on failure (`:243-245`). A test asserts success does not wait for it (`scanner_controller_test.dart:356`).
- Removing it changes nothing on success. On failure it feeds only the "already entered" notice (`barcode_rules.dart` `alreadyEnteredNotice`).
- Side effects today: a details call that returns 500/503 or 401 fires the maintenance alert or logout even when the scan succeeded, because the client raises the event before the controller swallows the error (`api_client.dart:196-209`). A failed scan waits for the details response, up to 60 s.
- Stale data: yes [PG]. The details read can run before a competing claim commits, so the notice is missing although the scan says "already used".
- Fetching after failure works. Better: the scan refusal already has the row (`ScanService.java:41`), so return the previous scan time and scanner in the refusal's `data`. Old apps ignore it.

### B. About six statements per success: **Confirmed for the mobile route**
Two auth, two barcode reads, one booking read, one claim (table in 5.1). The public route runs three. The count is real; its cost is small: s0 (6) and s1 (4) had the same throughput and latency [MEASURED]. Over a network each statement adds one app-to-database round trip [EST].

### C. Atomic duplicate prevention: **Confirmed**, with limits

| Question | Answer | Evidence |
|---|---|---|
| Atomic, one transaction? | Yes: one statement, autocommit | [SRC], [PG] |
| Row locking prevents double admission? | Yes: the second `UPDATE` waits, re-checks `NOT valid`, matches nothing | T1: 20,000 attempts, 50 clients, 500 tickets: 500 admissions, 500 history rows [MEASURED] |
| History failure rolls back admission? | Yes | T4: `used=false history=0` [MEASURED] |
| Deactivation race? | Safe both orders: deactivation first, claim returns 0 after waiting; claim first, deactivation skips the used row | T2a, T2b [MEASURED] |
| Payment/cancellation race? | The claim does **not** re-check `booking_master`. Today safe because no application path moves a booking out of success or soft-deletes it (`BookingRepository.java:94-129` all guard `IS DISTINCT FROM SUCCESS`). Manual SQL, or a future refund feature, would race | T3: claim admitted after a manual status change [MEASURED] |
| Bypass? | No other application path sets `valid = true`. Booking and batch insert `false`; activation changes only `is_active`. Direct SQL and the migration can | [SRC] |
| History unique per ticket? | **Not enforced**: the PK includes the scan second | T5: second row accepted [MEASURED] |

Do not replace the claim.

### D. Dependency on `booking_master`: **Confirmed; not material**
Q5 supplies `txn_status` and the two quantities, but selects all columns, including the gateway response and merchant info (about 1.35 KB). 0.05 ms execution [MEASURED]. Narrowing columns is cosmetic.

### E. `ticket_scans` as reporting model: **Partially confirmed**
- Daily partitions: `ensure_daily_partitions` (`schema.sql:35-68`), run at schema apply and every 6 h for yesterday plus 8 days (`DbSetup.java:36-45`). Rows without a partition go to the default. If rows already sit in the default for a day, that day's partition fails with a warning and the rows stay there.
- Pruning works: a one-day query removed 38 partitions; 30 days over 1 M rows took 170 ms [MEASURED]. Queries without dates read all partitions (batch totals, 47 ms).
- Adult/child totals read only `ticket_scans` (`AdminStatsService.java:56-70`). **Scan counts do not**: mobile and portal count `booking_barcode_details` filtered by ticket `created_date` (F-07).
- DDL locking: new partitions are created apart and attached, so gate inserts into today's partition were **not blocked** (25 to 31 ms against about the same idle). Reports that touch the default partition **queue behind** a pending attach: with a 3 s report open, attach took 2.4 s and a later query 1.7 s; with 9 s, attach gave up at the 5 s lock timeout [MEASURED]. The schema comment is right about scans, incomplete about readers.
- Is partitioning needed? Not for performance at about 1 to 2 M rows a month [EST]. It exists, is tested and prunes, so keep it and create the fair's partitions in advance.
- The BRIN date index adds little inside one-day partitions; harmless.

### F. Retry and idempotency: **Confirmed**
The server cannot tell these apart. It stores user and device, and on the mobile route the device is the constant `"app"` (`OperatorController.java:95`). `RequestID` is regenerated per call (`api_client.dart:98`) and not stored. A committed scan whose response is lost returns "Ticket already used" on rescan. See 10.4.

---

## 07. Ticket lifecycle and dependency matrix

| Workflow | Source | Tables | Columns | Transaction | Effect if eligibility moved to barcode (option D) |
|---|---|---|---|---|---|
| Online booking | `BookingService.java:53-117` | booking_master, barcode | all (insert); ticket active, unused, unpaid | `@Transactional` | Must set quantities, eligible=false |
| Payment initiation | `PaymentService.java:54-104`, `BookingRepository.java:94-107` | booking_master | `txn_status`=1, attempt ids; revert on gateway error | single statements; gateway call outside | none |
| Callback / IPN success | `PaymentController`, `PaymentService.settle:117-157`, `markPaid:117-122` | booking_master | status 3, gateway fields, jsonb status | **single statement, no `@Transactional`** | **Must add barcode update in one new transaction** |
| Failed / pending / mismatch | `markFailed`, `recordGatewayResponse` | booking_master | never over success; current attempt only | single | none |
| Reconciliation (120 s, public build) | `ReconciliationJob.java` | booking_master | `payment_last_checked_date`, then settle | per statement | covered by settle |
| Ticket PDF issue | `TicketIssuer`, `TicketPdfService`, `setTicketLink` | report_export_files, booking_master | `ticket_link` in jsonb | none | none |
| Agent / mPOS cash sale | `AgentSaleService.java:42-88` | staff balance, ledger, booking_master, barcode | inserted paid (3) | `@Transactional` | Must insert eligible=true |
| Bulk generation | `TicketBatchService.java:189-228` | booking_master, barcode | paid (3), 1 adult **or** 1 child, `is_active=false` | per 500-row chunk | Must insert eligible=true |
| Batch resume | `TicketBatchService` `resume`, `generate` | same | missing tickets only | per chunk | same |
| Activation / deactivation | `TicketBatchService.java:335-344`, `TicketBarcodeRepository.java:49-52` | user_ticket_generator, barcode | `is_active` on unused rows | `@Transactional` | unchanged |
| Gate scan | `claim` | barcode, ticket_scans | scan fields; insert | one statement | predicate changes |
| QR verification | `OperatorController.java:98-117` | none | read only | n/a | none |
| Cancellation, refund, scan reversal, barcode regeneration, complimentary tickets | **No application path found** | | | | Would need to update the barcode too |
| Admin generic updates | `AdminDb.update/delete` callers: coupons, stalls, collectors, staff QR, users, jobs | no booking or barcode tables | | | none |
| MongoDB import | `scripts/migrate/mongo_to_pg.sql:131-212` | all three | historical state; duplicate barcodes skipped into `mongo_import.skipped_barcodes` | script | Must backfill |
| Seed / test data | `scripts/seed/seed.sql:199-265` | all three | | script | Must populate |
| Reporting | `AdminStatsService`, `DashboardController`, booking lists | read only | | | none |

Answers:

| Question | From code |
|---|---|
| Every issued barcode has a booking? | Yes for application writers; the schema allows null. A null booking is refused as "not paid" |
| Every admissible ticket needs payment? | Yes: `txn_status = 3`. Agent and batch tickets are stored as 3 with cash channel |
| Several barcodes per booking? | One row per booking from application code; the schema does not enforce it |
| One barcode, several visitors? | Yes |
| Quantities change after issuance? | No application path. Only status and ticket link keys of the jsonb are updated |
| Invalid after issuance? | Only by batch deactivation (or manual SQL) |
| Other eligibility conditions? | None. No date, day or time-of-entry rule exists |

### Business rules not establishable from code [BIZ]
1. Is a ticket valid for any day of the fair? Nothing restricts the date.
2. Can a group enter in parts, or re-enter?
3. Are refunds or cancellations needed? Seed data contains status 6, but no code records a refund after success.
4. Complimentary tickets: online price must be above zero (`PricingService.java:106`).
5. May a gate admit on a "QR verified" screen (F-01)?
6. What do gates do during an outage? There is no offline mode.
7. Expected ticket and admission volume; gate shift length (tokens last 12 h).
8. `max_ticket_quantity` is not enforced by the server (`tests/api/README.md`).

---

## 08. Findings

Confidence: H = verified in source or measured; M = verified in source, field effect not observed.

| ID | Finding and evidence | Business / technical impact | Sev. | Action [REC] | Conf. |
|---|---|---|---|---|---|
| F-00 | DB, DGePay, S3 and AES secrets committed (`application.properties:15-17,41,54-55,73-74`) | Payment and ticket-storage compromise | Critical | Rotate, supply by environment | H |
| F-01 | `scan-qr` checks only existence and `is_active` (`OperatorController.java:100-117`); app then shows "Ticket Verified: … authorized and valid" (`scan_result.dart` `qrVerified`, `scanner_controller.dart` `_processQr`) | A used or unpaid ticket looks valid; entry bypass if used at a gate | Critical if used for entry, else Medium | Return paid/used state and show it, or reword as "ticket details, not admission" | H |
| F-02 | Server returns head counts; app keeps only `message` (`ticket_repository_impl.dart:151`, `scan_result.dart:31`) | Operator cannot tell a 1-person from a 4-person ticket: over-admission | High | Show adults and children on success | H |
| F-03 | Camera returns 1 s after success (`scanner_controller.dart:17,200-206`); no memory of the last code | Same ticket re-read: red "already used", queue stops until "Scan Again" | High | Ignore the last admitted code for some seconds, on screen "already admitted just now" | M (needs device test) |
| F-04 | No idempotency (6F) | Legitimate visitor refused after network loss | High | 10.4 | H |
| F-05 | Gate and dashboard share the admin process and its 20-connection pool. `GET booking-master` has no default limit (`ListParams.java:70`, `BookingAdminController.java:73-90`); dashboard asks for all bookings in the range for two platforms (`PORTAL/dashboard/dashboard.component.ts:83-120,271-282`). One synthetic day, one platform: 16,866 rows, 21 MB, 105 ms in the database [MEASURED]; a month would be hundreds of MB held and AES-encrypted in memory [EST] | A manager's date filter can slow or crash the process serving the gates | High | Server-side maximum page size and aggregate endpoint; separate gate instance | H (crash itself not reproduced) |
| F-06 | Timeouts 30/60/60 s (`api_client.dart:70-72`) | A stalled request holds a gate for up to a minute | High | Shorter scan-specific timeouts (start: connect 3 s, receive 8 s; tune in test) together with F-04 | H |
| F-07 | Counts filter `created_date` (`ticket_repository_impl.dart:194-216`; `dashboard.component.ts:147-175`; `scanning-view.component.ts:77-85`); adult/child totals filter `ticket_scans.scanned_date` | Tickets bought earlier and scanned today are not counted today; two figures on one screen disagree | High | Count from `ticket_scans` by `scanned_date` | H |
| F-08 | Total-scanned count seq-scans all barcodes (57 ms), platform counts 39 ms, per dashboard action [MEASURED]; loop of 8 report clients raised scan p99 from about 11 to 20 ms at 100 scans/s | Grows with the table; competes for I/O | Medium | Serve from `ticket_scans`; cache dashboard figures briefly; limit concurrent reports | H |
| F-09 | All app scans stored as device `"app"`; shared logins indistinguishable | Weak audit; blocks per-device idempotency | Medium | App sends a device id; store it | H |
| F-10 | No query timeout configured; pool acquisition left at the framework default; SQL failure becomes 500, shown as "maintenance" | Pile-ups instead of fast failure; misleading screen | Medium | `statement_timeout` for the gate database role; explicit acquisition timeout; "retry" screen | M |
| F-11 | Every start runs `change.sql` + `schema.sql` in one transaction (`DbSetup.java:29-34`), taking SHARE locks on booking, barcode, staff and scan tables. About 30 ms when idle; a held transaction delayed a scan by 1.5 s [MEASURED] | A restart during peak blocks admissions, longer if a long write is running (writers queue behind the waiting lock [PG]) | Medium | `db.schema.apply=false` during the fair and on the gate instance | H |
| F-12 | Runtime partition DDL (6E) | Brief report stalls; a day left in the default partition if attach keeps failing | Low | Create all fair partitions beforehand; alert on rows in default | H |
| F-13 | Claim re-checks only `is_active` and unused; a lost claim always says "already used" (`ScanService.java:62-63`) | Wrong reason after concurrent deactivation; refund feature would race | Low | When refunds are added, make the claim check eligibility | H |
| F-14 | `ticket_scans` allows two rows per ticket | Reversal or manual reset would double count | Low | Document; reconciliation query (12.3) | H |
| F-15 | State-changing GET | Replay and logging exposure | Low | Add POST, retire GET later | H |
| F-16 | `booking_request_id` check-then-insert without a unique index (`BookingService.java:65`, `schema.sql:149`); public client sets `platform`, `booked_by`, `user_ticket_generator_id` (`:91-95`) | Duplicate bookings; polluted batch and platform reports | Low | Unique partial index after cleaning data; ignore those fields on the public route | H |
| F-17 | Migration imports `valid` as `coalesce(…, false)` | An archived row lacking the flag would become admissible again | Medium | Post-migration check (12.3) | M (needs real data) |
| F-18 | Public scan route trusts operator name; no client in repos | Spoofable audit field | Low | Confirm use; disable keys if unused | H |
| F-19 | Backfilling two quantity columns and a flag on 2 M rows in one `UPDATE`: 175 s, 40 GB WAL, table and indexes roughly doubled [MEASURED, default `max_wal_size`] | Any in-place bulk update of the barcode table blocks scans of locked rows for minutes | Info (constraint on option D) | Batch, off-hours, before the fair | H |
| F-20 | Each scan logs synchronously to console and file (`ScanService.java:72,102`; async logging not configured) | Slow disk adds latency | Low | Measure in API load test | M |

---

## 09. Architecture options

| Criterion | A keep | B remove extra call | C one combined statement | D denormalise barcode | E admission table | F separate gate instance | F′ separate service + DB | G Redis |
|---|---|---|---|---|---|---|---|---|
| Correctness | good core | same | same if re-tested | depends on every writer | depends on sync | same | distributed consistency | stale or lost state risk |
| Duplicate prevention | strong | strong | strong (tested) | strong | strong | strong | must be redesigned | weaker unless DB stays authority |
| Statements per success | 6 | 4 | 2 | 2 | 2 | unchanged | n/a | 4 to 6 |
| DB throughput effect [MEASURED] | 4,328/s | 4,345/s | 4,542/s | about 4,373/s (claim-only proxy) | not measured, like D | none | unknown | auth query is 0.05 ms |
| Isolation from admin load | none | none | none | none | little (same server) | process, memory, pool | full | none |
| Complexity | none | very low | medium: harder SQL and error reasons | high: all writers, backfill | highest of D/E: a second copy of the barcode table | low: deployment | very high | medium, new infrastructure |
| Migration | none | none | none | yes (F-19) | yes | none | yes | none |
| Compatibility | full | old apps keep working | full | needs rollout order | same | routing only | breaking | full |
| Delivery risk before January | none | low | medium | high | high | low | unacceptable | medium |
| Verdict | keep core | **do** | only if API load tests show round trips matter | no | no | **do** | no | no |

C note: a join inside a data-modifying CTE reads `booking_master` from the statement snapshot and does not re-check it after waiting on the barcode row [PG]; it is no stronger than today for payment changes. Refusal reasons must treat "not admitted but looked eligible" as a concurrent change.

E duplicates the barcode table, which is already narrow and indexed on the scan key. It adds no isolation inside one database.

### Self-contained admission model (D) assessment
- **Wrong name:** `payment_confirmed` does not describe eligibility. Batch tickets are "paid" yet inactive until activation, and future complimentary tickets would have no payment. If ever built, use `admit_eligible` (or a status) kept separate from `is_active`, plus `adult_quantity`, `child_quantity`.
- **Writers to change:** online booking, agent sale, batch chunk, `markPaid` (needs a new transaction), migration, seed, tests, any manual SQL, any future refund.
- **Consistency:** all writers share one database, so same-transaction updates are possible. Drift from a missed writer shows up as admission of an ineligible ticket or refusal of a paid one. Detect with a scheduled comparison query.
- **Favourable fact:** today eligibility only moves towards paid and quantities never change, so the design is feasible.
- **Migration:** add nullable columns (3 ms, metadata only), deploy writers that fill them, backfill in batches, verify zero mismatches, then switch reads; a null must fall back to the booking join, never to "eligible". Rollback: switch reads back; drop columns later.
- **Cost against benefit:** removes one 0.05 ms primary-key read. **Not justified.**

---

## 10. Recommended architecture [REC]

```mermaid
flowchart LR
    G[Gate devices] -->|scan routes| GI[Gate instance: admin build, own pool, schema apply off]
    P[Admin portal, agents] --> AI[Admin instance]
    W[Web portal, DGePay] --> PI[Public instance]
    GI --> DB[(PostgreSQL, single source of truth)]
    AI --> DB
    PI --> DB
```

### 10.1 Keep
Schema, unique barcode index, the claim statement, per-request user check, `ticket_scans` partitions.

### 10.2 Gate isolation without code changes
Deploy a second copy of the admin image. The reverse proxy routes `ticket-booking/scan-barcode`, `scan-qr`, `booking-barcode-details`, `booking-master` calls **from scanner devices** to it (simplest: a gate hostname in the gate build's `BASE_URL`, which sends all that device's calls there). Set `DB_SCHEMA_APPLY=false` on it. It needs the same `ADMIN_TOKEN_SECRET`. Caveats: login attempt limits are per instance; verify the deployment topology, which the repo does not describe (`docker-compose-build.yml` has one container per build, no limits or replicas). It isolates JVM memory, threads and pool, **not** the database: F-05 and F-08 still need fixing.

Connection budget: 3 instances × 20 = 60, within the default `max_connections` of 100; confirm the production value and the database it shares.

### 10.3 Fewer calls, better answers
- App: call details only after a failure, or drop it once the refusal carries the data.
- Server, additive refusal payload:
```json
{"success":0,"error":["Ticket already used"],
 "data":{"scanned_date":1767240000,"scanned_by_me":true,"total_adult_quantity":3,"total_child_quantity":1}}
```
Put it in `data` as the app's encrypted string if confidentiality matters; current apps ignore it.

### 10.4 Retry safety without weakening single admission
Step 1 (no schema change): show "admitted N seconds ago by this account" from the payload above. The operator decides; the server admits nothing again.

Step 2, if the business wants automatic recovery: the app creates a `scan_attempt_id` per physical detection and **reuses it** on retry.
```sql
ALTER TABLE booking_barcode_details ADD COLUMN scan_attempt_id text;   -- nullable
-- claim also sets scan_attempt_id = :attempt
-- only when the claim returns no row:
SELECT * FROM booking_barcode_details
WHERE trade_fair_ticket_barcode = :code AND scan_attempt_id = :attempt AND scanned_by = :user;
```
A match returns the original success, flagged `replayed`. A different attempt id is a refusal as today. No second history row is written. Requests without an id behave as today. The app must persist the pending id until it gets an answer, and must not reuse it for a new detection. A time window (for example 2 minutes) limits misuse of a captured request.

### 10.5 Reporting
Counts of admissions come from `ticket_scans`:
```sql
SELECT count(*) AS scans, coalesce(sum(adults),0), coalesce(sum(children),0)
FROM ticket_scans WHERE scanned_by = :user AND scanned_date BETWEEN :from AND :to;
```
Add a maximum `limit` to booking lists and compute dashboard adult/child totals in SQL.

### 10.6 Pre-fair operations
```sql
SELECT ensure_daily_partitions('ticket_scans',          DATE '2026-12-25', 45);
SELECT ensure_daily_partitions('staff_qr_scan_history', DATE '2026-12-25', 45);
SELECT count(*) FROM ticket_scans_default;   -- expect 0
```
Each call returns only the number created; re-run until all exist.

### Why the alternatives were rejected
D and E remove a read that costs almost nothing and add a way to admit wrongly. F′ moves a one-database guarantee into a distributed one. G caches a 0.05 ms lookup and weakens immediate deactivation. C is kept in reserve.

---

## 11. Impact and risk

| Change | Repositories, files | API / DB | Tests | Main risk and control |
|---|---|---|---|---|
| Show head count (F-02) | app: repository, `scan_result.dart`, result view | none | scanner tests | parsing: handle missing counts |
| QR wording/state (F-01) | app; API `scanQr` | additive | app, `11_agent_sales.py` | operator confusion: brief gate staff |
| Same-code guard (F-03) | app controller | none | controller test | must not hide a second real attempt silently: show a message |
| Refusal payload, drop details call (A) | API `ScanService`, `ApiErrors`/`ApiException`; app | additive | `05`, `13`, e2e, app | old app versions keep calling details: keep the endpoint |
| Timeouts, retry screen (F-06) | app | none | api client tests | too short causes retries: ship with 10.4 |
| Reporting source (F-07) | app, portal, API stats | maybe new endpoint | `06_admin_ops.py`, portal e2e | numbers change: tell report users |
| List limits (F-05) | API, portal dashboard | behaviour change | portal, API | portal relies on full list for totals: ship SQL totals first |
| Gate instance | deployment, proxy, app env | none | smoke test | config drift: same image and secrets |
| Idempotency | API, app | 1 nullable column (`change.sql` + `schema.sql` v3) | new concurrency tests | wrong replay: match user and attempt id |
| Schema apply off, partitions | deployment, SQL | none | startup check | forgotten upgrade: documented manual step |

---

## 12. Load testing and validation

### 12.1 Existing coverage and gaps
Covered: admit once, wrong check digit, unpaid, second scan, six concurrent gates on one ticket, scanner keys, batch activation, partition placement (`tests/api/cases/05,11,12,13,14`; `dg-tms-api/src/test/e2e/e2e_test.py:393-482`, `e2e_admin.py`); app state machine (`scanner_controller_test.dart`). Java unit tests cover only ids and storage signing. **These suites were not run for this review.**

Missing: payment or deactivation racing a scan; history insert failure; lost response and retry; rescan after auto-resume; QR mode on used/unpaid tickets; report counts across days; database outage; migration checks; load.

### 12.2 Invariants

| # | Invariant | Today | Test |
|---|---|---|---|
| I1 | A ticket admits at most once | Holds (claim) | N clients, one barcode: one success |
| I2 | Only active, paid tickets are admitted | Holds for application paths; not enforced by the claim for payment | race against each writer |
| I3 | Every admission has exactly one history row | Created atomically; uniqueness not enforced | reconciliation query |
| I4 | A refusal consumes nothing | Holds | each refusal, compare row |
| I5 | A retry creates no new admission | Holds, but reports a false refusal | drop the response after commit |
| I6 | Report totals equal committed admissions | Adult/child holds; counts do not (F-07) | scan yesterday's ticket today |
| I7 | Printed head count matches admitted head count | Server holds; operator cannot see it | UI test |

Validate I1 and I2 against business answers on re-entry, partial groups and refunds.

Scenario list to automate: success; invalid; unpaid; inactive; used; concurrent same barcode; concurrent payment confirmation; concurrent deactivation (stands in for cancellation until one exists); commit then network cut; same scanner repeat; history failure; database stopped and restarted; concurrent unique barcodes; group ticket; complimentary (only if added); reports after admission; post-migration consistency.

### 12.3 Reconciliation queries (run after tests, migration, and daily)
```sql
-- used without exactly one history row                       (expect 0 rows)
SELECT d.id, count(s.barcode_id) FROM booking_barcode_details d
LEFT JOIN ticket_scans s ON s.barcode_id = d.id
WHERE d.trade_fair_ticket_barcode_valid AND d.trade_fair_ticket_barcode IS NOT NULL
GROUP BY d.id HAVING count(s.barcode_id) <> 1;
-- history for an unused ticket                               (expect 0)
SELECT count(*) FROM ticket_scans s JOIN booking_barcode_details d ON d.id = s.barcode_id
WHERE NOT d.trade_fair_ticket_barcode_valid;
-- admitted but booking not paid                              (expect 0)
SELECT count(*) FROM ticket_scans s LEFT JOIN booking_master b ON b.id = s.booking_master_id
WHERE b.txn_status IS DISTINCT FROM 3;
-- migration: scan time present but ticket marked unused      (expect 0)
SELECT count(*) FROM booking_barcode_details
WHERE trade_fair_ticket_barcode_scanned_date IS NOT NULL AND NOT trade_fair_ticket_barcode_valid;
```

### 12.4 Workload model [EST]

Success only, mobile route. Each success writes 2 rows plus index entries.

| Scenario | Scanners × s/scan | Scans/s | HTTP/s now → B | SQL/s now → B → C | Read statements/s now | Write statements/s | Rows written/s |
|---|---|---|---|---|---|---|---|
| Normal | 20 × 5 | 4 | 8 → 4 | 24 → 16 → 8 | 20 | 4 | 8 |
| Busy | 40 × 3 | 13.3 | 27 → 13 | 80 → 53 → 27 | 67 | 13.3 | 27 |
| Peak | 60 × 2 | 30 | 60 → 30 | 180 → 120 → 60 | 150 | 30 | 60 |
| Stress | 100 × 1 | 100 | 200 → 100 | 600 → 400 → 200 | 500 | 100 | 200 |

Mean busy connections = scans/s × database time per scan, current sequence:

| Assumption (read / claim) | Per scan | Normal | Busy | Peak | Stress | Of pool 20 at stress |
|---|---|---|---|---|---|---|
| Healthy 2 ms / 10 ms | 20 ms | 0.08 | 0.27 | 0.6 | 2.0 | 10% |
| Slow 20 ms / 100 ms | 200 ms | 0.8 | 2.7 | 6.0 | 20 | **saturated** |

With C: 12 ms healthy (1.2 at stress), 120 ms slow (12). So the pool is ample unless the database itself slows about tenfold; then fix the cause, since a bigger pool will not.

Add to the gate load: refused scans (4 to 5 statements, no writes); F-03 rescans (up to one extra refusal per admission); retries. Other traffic to include, with assumed peaks to be replaced by 2026 figures: online booking 5/s (about 5 to 7 statements each, plus status polling), payment settlements 5/s (about 4 statements; the gateway call holds no connection), 20 counters at one agent sale per 15 s (1.3/s, one transaction), a bulk batch (500-row chunks), 5 dashboard users changing filters (9 or more requests each).

### 12.5 Measured database behaviour [MEASURED]
PostgreSQL 17.12 in Docker on an i5-13500 (20 threads, 15 GB to Docker), default settings, 2 M tickets, client in the same container. One pgbench transaction = all statements of one scan.

| Run | Clients | Scans/s | p50 | p95 | p99 ms |
|---|---|---|---|---|---|
| Current (6 statements), unthrottled | 20 | 4,328 | 4.5 | 5.0 | 6.5 |
| Without details (4) | 20 | 4,345 | 4.5 | 4.9 | 6.5 |
| Combined (2) | 20 | 4,542 | 4.5 | 5.0 | 6.4 |
| Self-contained row proxy (2) | 20 | 4,373 | 4.5 | 4.9 | 6.7 |
| Current at 4 / 13 / 30 /s | 20/40/60 | on target | 4.2 to 5.8 | 11 to 18 | 14 to 24 |
| Current at 100 /s | 90 | 103 | 3.6 | 7.6 | 10.7 |
| Current at 500 /s | 20 | 495 | 3.9 | 5.8 | 10.0 |
| Current 100 /s + 8 report loops | 20 | 101 | 4.6 | 11.4 | 19.7 |
| Combined 100 /s + 8 report loops | 20 | 100 | 3.7 | 6.9 | 11.7 |

No failed transactions. The low-rate runs have few samples. These are **database-only figures on local hardware**: no API, crypto, TLS, network, production storage or concurrent bookings. They show relative cost, not production capacity.

### 12.6 Load-test plan (not yet run)
1. Production-like environment: same instance sizes, database, network distance; data at expected volume; payments and storage mocked.
2. Driver (k6 or similar) logs in 100 scanner users and issues real encrypted requests with unique barcodes.
3. Gate alone: four scenarios 30 min each, then a step from 30 to 150 scans/s, then a 2 h soak at peak; 5% invalid, 5% repeats, 1% same-barcode pairs.
4. Mixed: add the other traffic above, including a month-range dashboard request and a 10,000-ticket batch.
5. Faults: restart each API instance; restart the database; add 200 ms and 1% loss on the device side; hold a long write transaction during an API start.
6. Pass criteria (proposed, [BIZ] to confirm): server p95 ≤ 300 ms and p99 ≤ 1 s at peak and stress; 0 invariant violations; 0 pool acquisition timeouts; error rate < 0.1%; recovery < 60 s after a restart; dashboard load changes scan p99 by < 20%.
7. Collect: API latency per route, pool active/waiting, JVM memory, `pg_stat_statements`, `pg_stat_activity` wait events, WAL rate, disk latency.
8. Verify production settings before testing: PostgreSQL version, `max_connections`, `synchronous_commit` (keep on), storage fsync latency, `max_wal_size`.

---

## 13. Roadmap

| Phase | Items | Gate to pass |
|---|---|---|
| 0. Now | F-00 rotate secrets | |
| 1. Low risk | F-02 head count; F-03 same-code guard (after device test); A/B drop or defer details call; F-11 `db.schema.apply=false`; F-12 pre-create partitions; F-10 timeouts in database and clear retry screen; daily reconciliation queries | existing suites green, new app tests |
| 2. Needs business answers | F-01 QR meaning; F-04 retry behaviour (step 1, then step 2); refunds, re-entry, partial groups, complimentary tickets; offline procedure; F-07 report definition; F-06 timeout values | signed rules |
| 3. Database migration | `scan_attempt_id` (if step 2); unique `booking_request_id` index (`CREATE INDEX CONCURRENTLY`, manual, per `change.sql` rule 4); device id column only if `scanned_device` is not reused | before the fair, reconciliation clean |
| 4. With load-test evidence | gate instance (recommended regardless of results because of F-05; confirm sizing); list limits and SQL dashboard totals can ship earlier; combined statement C; pool size; logging | 12.6 criteria |
| 5. Optional, after the fair | POST-only scan; real encryption or none; replicas for reporting; retention of old partitions | |

Time matters: today is 27 November and the fair starts in January. Freeze gate changes by mid December and rehearse with real devices.

---

## 14. Final decision

| Choice | Decision |
|---|---|
| Retain as-is | **No**: F-01 to F-07 affect admission, queues or reports |
| Optimise incrementally | **Yes** |
| Refactor the database | No (at most one nullable column for idempotency) |
| Dedicated admission model | No |
| Independent deployment | **Yes, same code and database** (gate instance); not a separate service or database |

The admission statement is correct and cheap. Effort should go into what the operator sees, behaviour on bad networks, and keeping admin work away from the gates, then into an end-to-end load test, which is the main thing still unknown.

---

## Appendix A. Measurements and how to repeat them

Setup used (a temporary container with no published port, removed afterwards with its anonymous volume; the existing `ditf-pg` container and volumes were not touched):

```bash
docker run -d --name ditf-gate-review --shm-size=1g -e POSTGRES_PASSWORD=review -e POSTGRES_DB=review postgres:17
# apply change.sql then schema.sql with psql -1; docker cp the scripts below to /bench
psql ... -f /bench/load.sql          # synthetic data
psql ... -f /bench/explain.sql       # plans (second run reported)
bash /bench/races.sh                 # concurrency and locks (schema.sql copied to /repo_schema.sql)
bash /bench/run.sh                   # pgbench (calls gen.sh)
psql ... -f /bench/backfill.sql      # option D cost
docker rm -fv ditf-gate-review
```

Limits: synthetic data and row widths; races use a SQL function wrapping the claim with fixed head counts; the batch-activation test and some timings include about 20 ms of `psql` start-up; the first container start failed on a Windows reserved port and was removed. In test T6 the claim on a ticket of an inactive, activating batch returned 0 without waiting; the service would have refused it earlier as not activated.

## Appendix B. Outputs

### env
```text
PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit
2
default_transaction_isolation=read committed
fsync=on
idle_in_transaction_session_timeout=0ms
lock_timeout=0ms
max_connections=100
shared_buffers=163848kB
statement_timeout=0ms
synchronous_commit=on
work_mem=4096kB
```

### sizes
```text
         relname         | n_live_tup |    heap    |  idx   
-------------------------+------------+------------+--------
 booking_master          |    2000004 | 2605 MB    | 989 MB
 booking_barcode_details |    2000476 | 424 MB     | 558 MB
 booking_user_master     |         60 | 48 kB      | 48 kB
 ticket_scans_default    |          0 | 8192 bytes | 72 kB
 booking_configs         |          0 | 8192 bytes | 16 kB
(5 rows)

  heap  |  idx   | parts 
--------+--------+-------
 144 MB | 138 MB |    40
(1 row)

 booking_row | barcode_row 
-------------+-------------
        1349 |         214
(1 row)

```

### races
```text
## T1 50 clients x 400 attempts on 500 tickets
number of transactions actually processed: 20000/20000
number of failed transactions: 0 (0.000%)
latency average = 0.935 ms
tps = 53471.503699 (without initial connection time)
claimed=500
history_rows=500 distinct_tickets=500
## T2a deactivation holds the row, claim waits, deactivation commits
claim returned 0 after 1515ms
## T2b claim holds the row, then batch-style deactivation
rows deactivated: 0
used=true active=true
## T3 booking made unpaid after the service read it (manual SQL; no application path does this)
read: txn_status=3
claim returned 1
## T4 history insert fails
ERROR:  history insert failed
used=false history=0
## T5 second history row for the same ticket, different second
rows accepted: 1
## T6 activate a 100,000 ticket batch while gates scan
scan of a ticket in that batch -> 0 after 22ms
scan of another ticket -> 1 after 27ms
batch activate took 2376ms
## T7a: report txn open 3s, then partition ATTACH, then gate scan
gate scan during attach -> 1 after 31ms
ensure_daily_partitions -> 1 [2424ms]
last-minute totals query during attach after 1728ms
## T7b: report txn open 9s, then partition ATTACH, then gate scan
gate scan during attach -> 1 after 25ms
ensure_daily_partitions -> WARNING: partition ticket_scans_20261218 not created: canceling statement due to lock timeout 0 [5028ms]
last-minute totals query during attach after 4329ms
## T7c same with 300,000 rows sitting in the DEFAULT partition
## T7c: report txn open 1s, then partition ATTACH, then gate scan
ensure_daily_partitions -> 1 [465ms]
gate scan during attach -> 1 after 24ms
last-minute totals query during attach after 52ms
## T8 locks held by the startup schema script until it commits
booking_barcode_details:ShareLock, booking_master:ShareLock, booking_user_master:ShareLock, ticket_scans:ShareLock

gate scan while schema txn open -> 1 after 1546ms
```

### bench
```text
## M1 unthrottled, 20 clients (= JDBC pool size), 30 s each
s0 max | clients=20 tps=4327.813748 n=129823 p50=4.50 p95=4.99 p99=6.48 max=70.5 ms | admitted_rows=129823 failed=0 (0.000%) 
s1 max | clients=20 tps=4345.199714 n=130349 p50=4.50 p95=4.92 p99=6.49 max=61.9 ms | admitted_rows=130349 failed=0 (0.000%) 
s2 max | clients=20 tps=4541.853442 n=136254 p50=4.50 p95=5.01 p99=6.35 max=65.5 ms | admitted_rows=129434 failed=0 (0.000%) 
s3 max | clients=20 tps=4372.641091 n=131175 p50=4.46 p95=4.87 p99=6.71 max=56.3 ms | admitted_rows=131175 failed=0 (0.000%) 
## M2 current statement sequence at the scanner scenarios, 30 s each
s0 normal 4/s | clients=20 tps=4.195845 n=124 p50=5.77 p95=18.45 p99=23.51 max=24.8 ms | admitted_rows=124 failed=0 (0.000%) 
s0 busy 13.3/s | clients=40 tps=13.087465 n=389 p50=4.20 p95=11.23 p99=18.27 max=103.5 ms | admitted_rows=389 failed=0 (0.000%) 
s0 peak 30/s | clients=60 tps=28.356745 n=849 p50=4.18 p95=10.72 p99=13.76 max=22.3 ms | admitted_rows=849 failed=0 (0.000%) 
s0 stress 100/s | clients=90 tps=102.610539 n=3070 p50=3.59 p95=7.63 p99=10.73 max=43.5 ms | admitted_rows=3070 failed=0 (0.000%) 
s0 burst 500/s | clients=20 tps=495.186188 n=14852 p50=3.92 p95=5.82 p99=10.02 max=68.3 ms | admitted_rows=14852 failed=0 (0.000%) 
## M3 stress 100 scans/s while 8 clients loop the dashboard queries
s0 stress+reports | clients=20 tps=101.031590 n=3029 p50=4.63 p95=11.35 p99=19.68 max=54.7 ms | admitted_rows=3029 failed=0 (0.000%) 
number of transactions actually processed: 340 latency average = 959.424 ms 
s2 stress+reports | clients=20 tps=99.695916 n=2989 p50=3.71 p95=6.93 p99=11.73 max=70.8 ms | admitted_rows=2831 failed=0 (0.000%) 
number of transactions actually processed: 318 latency average = 1023.816 ms 
## M4 option C: 50 clients x 400 attempts on 500 tickets
number of transactions actually processed: 20000/20000
number of failed transactions: 0 (0.000%)
eligible_before=475
history_rows=475 distinct_tickets=475
## M5 startup schema script duration (3 runs)
32 ms
29 ms
29 ms
```

### backfill
```text
VACUUM
 ?column? |  heap  |  idx   
----------+--------+--------
 before   | 426 MB | 483 MB
(1 row)

Timing is on.
ALTER TABLE
Time: 2.864 ms
Time: 0.178 ms
UPDATE 2000000
Time: 175061.932 ms (02:55.062)
Timing is off.
 ?column? | pg_size_pretty 
----------+----------------
 wal      | 40 GB
(1 row)

 ?column? |  heap  |  idx   
----------+--------+--------
 after    | 879 MB | 966 MB
(1 row)

```

### Query execution times (second run)
```text
### Q-auth
 Execution Time: 0.048 ms
### Q-details
 Execution Time: 0.071 ms
### Q-find
 Execution Time: 0.023 ms
### Q-booking
 Execution Time: 0.051 ms
### Q-claim
 Execution Time: 0.889 ms
### R1 total-adults-children today, one scanner
         Subplans Removed: 38
 Execution Time: 1.677 ms
### R2 total-adults-children 30 days, all
                     Subplans Removed: 9
 Execution Time: 169.736 ms
### R3 mobile total-records (created_date filter, one scanner)
 Execution Time: 1.830 ms
### R4 portal dashboard total scanned (archive_booking_barcode_details, no filter)
 Execution Time: 56.722 ms
### R5 mobile scan history page
 Execution Time: 0.049 ms
### R6 manual tickets scanned, no dates
 Execution Time: 47.400 ms
### R7 total generated tickets
 Execution Time: 14.601 ms
### R8 dashboard platform count
 Execution Time: 38.794 ms
### R9 dashboard booking list with no limit (platform=2)
 Serialization: time=46.884 ms  output=21386kB  format=text
 Execution Time: 105.196 ms
```

## Appendix C. Scripts

### load.sql
```sql
-- Synthetic data: 2,000,000 tickets (one barcode per booking), n<=1,000,000 already scanned over the last 30 days,
-- 10% bulk-batch tickets, 5% unpaid among the unscanned, 60 scanner users.
INSERT INTO booking_user_master (id, first_name, phone_number, login_pin, user_role, created_date)
SELECT 'scanner-'||g, 'Gate'||g, '017'||lpad(g::text,8,'0'), '0000', 2, 1 FROM generate_series(1,60) g;

SELECT sum(ensure_daily_partitions('ticket_scans', (now() AT TIME ZONE 'Asia/Dhaka')::date - 31, 31));

CREATE UNLOGGED TABLE t AS
SELECT n, md5('b'||n) AS bid, md5('c'||n) AS cid, lpad(n::text,10,'0') AS bno, '2'||lpad(n::text,11,'0') AS code,
       n <= 1000000 AS scanned,
       extract(epoch from now())::bigint - (random()*29*86400)::bigint - 120 AS ts,
       CASE WHEN n % 10 = 0 THEN 'batch-'||(n % 200) END AS batch,
       CASE WHEN n > 1000000 AND n % 20 = 1 THEN 1 ELSE 3 END AS status,
       'scanner-'||(1 + n % 60) AS scanner, 1 + n % 4 AS adults, n % 2 AS children
FROM generate_series(1,2000000) n;

INSERT INTO booking_master (id, booking_number, booking_request_id, txn_amount, trade_fair_ticket_booking_info,
  bus_ticket_booking_info, coupon_info, merchant_info, booked_by, platform, payment_channel, user_ticket_generator_id,
  txn_id, txn_number, txn_ref_no, txn_status, payment_attempt_ids, payment_method, payment_gateway_response,
  payment_settled_by, payment_updated_date, created_date, updated_date)
SELECT bid, bno, md5('r'||n), adults*200+children*100,
  jsonb_build_object('total_adult_quantity',adults,'total_child_quantity',children,'total_adult_amount',adults*200,
    'total_child_amount',children*100,'total_trade_fair_booking_amount',adults*200+children*100,
    'customer_phone_number','017'||lpad((n%90000000)::text,8,'0'),'customer_dial_code','+88',
    'customer_email','visitor'||n||'@example.invalid','txn_status',status,
    'ticket_link','https://example.invalid/dipon-bucket/transaction1'||md5(n::text)||'.pdf'),
  '{"total_seat":0,"total_bus_booking_amount":"0.00"}', '{}',
  '{"merchant_id":"1502418a38c547ed90d55e2028fe3fc4","merchant_name":"Dhaka International Trade Fair"}',
  scanner, 1 + n%4, 1, batch, 'DITF'||n, 'TXN'||n, 'REF'||n, status, jsonb_build_array('DITF'||n), 'bKash',
  jsonb_build_object('status_code',status,'message','Payment successful','unique_txn_id','DITF'||n,'amount',adults*200,
    'txn_number','TXN'||n,'third_party_txn_number','REF'||n,'payment_method','bKash','pad',repeat(md5(n::text),8)),
  'IPN', ts-600, ts-900, ts-600
FROM t;

INSERT INTO booking_barcode_details (id, booking_master_id, booking_number, trade_fair_ticket_barcode,
  trade_fair_ticket_barcode_valid, trade_fair_ticket_barcode_scanned_date, booking_qr_string, scanned_by, scanned_device,
  user_ticket_generator_id, created_date, updated_date)
SELECT cid, bid, bno, code, scanned, CASE WHEN scanned THEN ts END, bno||'-'||ts||'-'||md5('q'||n),
  CASE WHEN scanned THEN scanner END, CASE WHEN scanned THEN 'app' END, batch, ts-900, ts FROM t;

INSERT INTO ticket_scans SELECT cid, bid, code, ts, scanner, 'app', batch, adults, children FROM t WHERE scanned;
DROP TABLE t;
CREATE SEQUENCE bench_run;
VACUUM ANALYZE;
```

### explain.sql
```sql
\set code '''200001000007'''
\timing off
\echo ### Q-auth
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM booking_user_master WHERE id = 'scanner-1' AND is_active;
\echo ### Q-details
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM booking_barcode_details WHERE trade_fair_ticket_barcode = :code AND is_active ORDER BY created_date DESC, id;
\echo ### Q-find
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM booking_barcode_details WHERE trade_fair_ticket_barcode = :code;
\echo ### Q-booking
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM booking_master WHERE id = md5('b1000007') AND is_active;
\echo ### Q-claim
BEGIN;
EXPLAIN (ANALYZE, BUFFERS, WAL)
WITH claimed AS (
  UPDATE booking_barcode_details SET trade_fair_ticket_barcode_valid = true, trade_fair_ticket_barcode_scanned_date = extract(epoch from now())::bigint,
    scanned_by='scanner-1', scanned_device='app', updated_by='scanner-1', updated_date=extract(epoch from now())::bigint
  WHERE trade_fair_ticket_barcode = :code AND is_active AND NOT trade_fair_ticket_barcode_valid RETURNING *),
logged AS (
  INSERT INTO ticket_scans (barcode_id, booking_master_id, trade_fair_ticket_barcode, scanned_date, scanned_by, scanned_device, user_ticket_generator_id, adults, children)
  SELECT id, coalesce(booking_master_id,''), trade_fair_ticket_barcode, trade_fair_ticket_barcode_scanned_date, scanned_by, scanned_device, user_ticket_generator_id, 2, 0 FROM claimed)
SELECT * FROM claimed;
ROLLBACK;
\echo ### R1 total-adults-children today, one scanner
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*), coalesce(sum(adults),0), coalesce(sum(children),0) FROM ticket_scans WHERE scanned_by='scanner-5' AND scanned_date BETWEEN extract(epoch from now())::bigint-86400 AND extract(epoch from now())::bigint;
\echo ### R2 total-adults-children 30 days, all
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*), coalesce(sum(adults),0), coalesce(sum(children),0) FROM ticket_scans WHERE scanned_date BETWEEN extract(epoch from now())::bigint-30*86400 AND extract(epoch from now())::bigint;
\echo ### R3 mobile total-records (created_date filter, one scanner)
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM booking_barcode_details WHERE trade_fair_ticket_barcode_valid = CAST('true' AS boolean) AND scanned_by = CAST('scanner-5' AS text) AND created_date BETWEEN extract(epoch from now())::bigint-86400 AND extract(epoch from now())::bigint;
\echo ### R4 portal dashboard total scanned (archive_booking_barcode_details, no filter)
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM booking_barcode_details WHERE trade_fair_ticket_barcode_valid;
\echo ### R5 mobile scan history page
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM booking_barcode_details WHERE scanned_by='scanner-5' ORDER BY created_date DESC, id LIMIT 10;
\echo ### R6 manual tickets scanned, no dates
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*), sum(adults), sum(children) FROM ticket_scans WHERE user_ticket_generator_id IS NOT NULL;
\echo ### R7 total generated tickets
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM booking_master WHERE user_ticket_generator_id IS NOT NULL;
\echo ### R8 dashboard platform count
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM booking_master WHERE platform = CAST('1' AS smallint) AND txn_status = CAST('3' AS smallint);
\echo ### R9 dashboard booking list with no limit (platform=2)
EXPLAIN (ANALYZE, BUFFERS, SERIALIZE) SELECT * FROM booking_master WHERE is_active AND platform = 2 AND created_date >= extract(epoch from now())::bigint-86400 ORDER BY created_date DESC, id;
```

### claim_fn.sql
```sql
-- test-only wrapper: the body is TicketBarcodeRepository.claim, so every test runs the real statement
CREATE OR REPLACE FUNCTION claim(p_code text, p_by text) RETURNS int LANGUAGE sql AS $$
WITH claimed AS (
  UPDATE booking_barcode_details
  SET trade_fair_ticket_barcode_valid = true, trade_fair_ticket_barcode_scanned_date = extract(epoch from now())::bigint,
      scanned_by = p_by, scanned_device = 'app', updated_by = p_by, updated_date = extract(epoch from now())::bigint
  WHERE trade_fair_ticket_barcode = p_code AND is_active AND NOT trade_fair_ticket_barcode_valid
  RETURNING *),
logged AS (
  INSERT INTO ticket_scans (barcode_id, booking_master_id, trade_fair_ticket_barcode, scanned_date, scanned_by,
                            scanned_device, user_ticket_generator_id, adults, children)
  SELECT id, coalesce(booking_master_id, ''), trade_fair_ticket_barcode, trade_fair_ticket_barcode_scanned_date,
         scanned_by, scanned_device, user_ticket_generator_id, 1, 0 FROM claimed)
SELECT count(*)::int FROM claimed $$;
```

### same.pgbench
```sql
\set k random(1900001, 1900500)
SELECT claim('2' || lpad(:k::text, 11, '0'), 'scanner-' || :client_id);
```

### races.sh
```bash
set -u
P="psql -h 127.0.0.1 -U postgres -d review -qtA"
code(){ printf '2%011d' "$1"; }
ms(){ echo $(( $(date +%s%N)/1000000 )); }
$P -v ON_ERROR_STOP=1 -f /bench/claim_fn.sql

echo "## T1 50 clients x 400 attempts on 500 tickets"
pgbench -h 127.0.0.1 -U postgres -n -c 50 -j 8 -t 400 -M prepared -f /bench/same.pgbench review | grep -E 'processed|failed|latency average|tps'
$P -c "select 'claimed='||count(*) from booking_barcode_details where trade_fair_ticket_barcode between '$(code 1900001)' and '$(code 1900500)' and trade_fair_ticket_barcode_valid"
$P -c "select 'history_rows='||count(*)||' distinct_tickets='||count(distinct barcode_id) from ticket_scans where trade_fair_ticket_barcode between '$(code 1900001)' and '$(code 1900500)'"

echo "## T2a deactivation holds the row, claim waits, deactivation commits"
C=$(code 1800002)
$P -c "begin" -c "update booking_barcode_details set is_active=false where trade_fair_ticket_barcode='$C'" -c "select pg_sleep(2)" -c "commit" >/dev/null &
sleep 0.5; t=$(ms); r=$($P -c "select claim('$C','x')"); echo "claim returned $r after $(( $(ms)-t ))ms"; wait

echo "## T2b claim holds the row, then batch-style deactivation"
C=$(code 1800003)
$P -c "begin" -c "select claim('$C','x')" -c "select pg_sleep(2)" -c "commit" >/dev/null &
sleep 0.5; r=$($P -c "update booking_barcode_details set is_active=false where trade_fair_ticket_barcode='$C' and not trade_fair_ticket_barcode_valid returning 1"); echo "rows deactivated: ${r:-0}"; wait
$P -c "select 'used='||trade_fair_ticket_barcode_valid||' active='||is_active from booking_barcode_details where trade_fair_ticket_barcode='$C'"

echo "## T3 booking made unpaid after the service read it (manual SQL; no application path does this)"
C=$(code 1800004)
$P -c "select 'read: txn_status='||txn_status from booking_master where id=md5('b1800004')"
$P -c "update booking_master set txn_status=6 where id=md5('b1800004')"
echo "claim returned $($P -c "select claim('$C','x')")"

echo "## T4 history insert fails"
C=$(code 1800006)
$P -c "create function boom() returns trigger language plpgsql as 'begin raise exception ''history insert failed''; end'"
$P -c "create trigger boom before insert on ticket_scans for each row when (new.trade_fair_ticket_barcode='$C') execute function boom()"
$P -c "select claim('$C','x')" 2>&1 | head -1
$P -c "select 'used='||trade_fair_ticket_barcode_valid||' history='||(select count(*) from ticket_scans where trade_fair_ticket_barcode='$C') from booking_barcode_details where trade_fair_ticket_barcode='$C'"
$P -c "drop trigger boom on ticket_scans"; $P -c "drop function boom()"

echo "## T5 second history row for the same ticket, different second"
r=$($P -c "insert into ticket_scans select barcode_id,booking_master_id,trade_fair_ticket_barcode,scanned_date+1,scanned_by,scanned_device,user_ticket_generator_id,adults,children from ticket_scans where trade_fair_ticket_barcode='$(code 1900001)' returning 1"); echo "rows accepted: ${r:-0}"
$P -c "delete from ticket_scans a using ticket_scans b where a.barcode_id=b.barcode_id and a.scanned_date=b.scanned_date+1 and a.trade_fair_ticket_barcode='$(code 1900001)'"

echo "## T6 activate a 100,000 ticket batch while gates scan"
$P -c "update booking_barcode_details set user_ticket_generator_id='batch-big', is_active=false where trade_fair_ticket_barcode between '$(code 1700001)' and '$(code 1800000)'"
$P -c "vacuum analyze booking_barcode_details"
( t=$(ms); $P -c "update booking_barcode_details set is_active=true where user_ticket_generator_id='batch-big' and not trade_fair_ticket_barcode_valid"; echo "batch activate took $(( $(ms)-t ))ms" ) &
sleep 0.5; t=$(ms); r=$($P -c "select claim('$(code 1700001)','x')"); echo "scan of a ticket in that batch -> $r after $(( $(ms)-t ))ms"
t=$(ms); r=$($P -c "select claim('$(code 1600001)','x')"); echo "scan of another ticket -> $r after $(( $(ms)-t ))ms"; wait

part(){ # $1=day offset  $2=seconds the report transaction stays open  $3=label
  echo "## $3: report txn open ${2}s, then partition ATTACH, then gate scan"
  $P -c "begin" -c "select count(*) from ticket_scans where scanned_date >= extract(epoch from now())::bigint - 86400*40" -c "select pg_sleep($2)" -c "commit" >/dev/null &
  sleep 0.7
  ( t=$(ms); r=$($P -c "select ensure_daily_partitions('ticket_scans', (now() at time zone 'Asia/Dhaka')::date + $1, 1)" 2>&1); echo "ensure_daily_partitions -> $(echo $r | cut -c1-220) [$(( $(ms)-t ))ms]" ) &
  sleep 0.7
  ( t=$(ms); r=$($P -c "select claim('$(code $((1500000+$1*10)))','x')"); echo "gate scan during attach -> $r after $(( $(ms)-t ))ms" ) &
  ( t=$(ms); $P -c "select count(*) from ticket_scans where scanned_date >= extract(epoch from now())::bigint - 60" >/dev/null; echo "last-minute totals query during attach after $(( $(ms)-t ))ms" ) &
  wait
}
part 20 3 T7a
part 21 9 T7b
echo "## T7c same with 300,000 rows sitting in the DEFAULT partition"
$P -c "insert into ticket_scans select md5('def'||g),'',g::text, extract(epoch from now())::bigint + 86400*60 + g%86400,'s','app',null,1,0 from generate_series(1,300000) g"
$P -c "analyze ticket_scans_default"
part 22 1 T7c
$P -c "delete from ticket_scans_default"

echo "## T8 locks held by the startup schema script until it commits"
$P -c "begin" -f /repo_schema.sql -c "select string_agg(relation::regclass||':'||mode, ', ' order by relation::regclass::text) from pg_locks where pid=pg_backend_pid() and relation in ('booking_master'::regclass,'booking_barcode_details'::regclass,'ticket_scans'::regclass,'booking_user_master'::regclass) and mode not in ('AccessShareLock')" -c "select pg_sleep(3)" -c "commit" &
sleep 1.5; t=$(ms); r=$($P -c "select claim('$(code 1550000)','x')"); echo "gate scan while schema txn open -> $r after $(( $(ms)-t ))ms"; wait
```

### gen.sh
```bash
#!/bin/bash
# Writes the pgbench scripts. One pgbench "transaction" = one physical scan; every statement is its own autocommit
# round trip, as in Db.run(). n is unique per client and iteration, so every scan is a first-time admission.
cd /bench
HEAD='\set seq :seq + 1
\set n :base + :client_id * :span + :seq
\set u 1 + :client_id % 60'
CODE="'2' || lpad(:n::text, 11, '0')"
AUTH="SELECT * FROM booking_user_master WHERE id = 'scanner-' || :u AND is_active;"
DETAILS="SELECT * FROM booking_barcode_details WHERE trade_fair_ticket_barcode = $CODE AND is_active ORDER BY created_date DESC, id;"
FIND="SELECT * FROM booking_barcode_details WHERE trade_fair_ticket_barcode = $CODE;"
BOOKING="SELECT * FROM booking_master WHERE id = md5('b' || :n) AND is_active;"
SET="SET trade_fair_ticket_barcode_valid = true, trade_fair_ticket_barcode_scanned_date = extract(epoch from now())::bigint, scanned_by = 'scanner-' || :u, scanned_device = 'app', updated_by = 'scanner-' || :u, updated_date = extract(epoch from now())::bigint"
LOG="INSERT INTO ticket_scans (barcode_id, booking_master_id, trade_fair_ticket_barcode, scanned_date, scanned_by, scanned_device, user_ticket_generator_id, adults, children) SELECT id, coalesce(booking_master_id, ''), trade_fair_ticket_barcode, trade_fair_ticket_barcode_scanned_date, scanned_by, scanned_device, user_ticket_generator_id,"
CLAIM="WITH claimed AS (UPDATE booking_barcode_details $SET WHERE trade_fair_ticket_barcode = $CODE AND is_active AND NOT trade_fair_ticket_barcode_valid RETURNING *), logged AS ($LOG 1, 0 FROM claimed) SELECT * FROM claimed;"
COMBINED="WITH t AS (SELECT d.id, d.is_active, d.trade_fair_ticket_barcode_valid AS used, d.user_ticket_generator_id, b.id AS booking_id, b.booking_number, b.txn_status, coalesce((b.trade_fair_ticket_booking_info ->> 'total_adult_quantity')::numeric::int, 0) AS adults, coalesce((b.trade_fair_ticket_booking_info ->> 'total_child_quantity')::numeric::int, 0) AS children FROM booking_barcode_details d LEFT JOIN booking_master b ON b.id = d.booking_master_id AND b.is_active WHERE d.trade_fair_ticket_barcode = $CODE), claimed AS (UPDATE booking_barcode_details d $SET FROM t WHERE d.id = t.id AND d.is_active AND NOT d.trade_fair_ticket_barcode_valid AND t.txn_status = 3 RETURNING d.*, t.adults, t.children), logged AS ($LOG adults, children FROM claimed) SELECT t.*, c.id IS NOT NULL AS admitted FROM t LEFT JOIN claimed c ON c.id = t.id;"
printf '%s\n' "$HEAD" "$AUTH" "$DETAILS" "$AUTH" "$FIND" "$BOOKING" "$CLAIM" > s0.pgbench   # current: details + scan
printf '%s\n' "$HEAD" "$AUTH" "$FIND" "$BOOKING" "$CLAIM"                    > s1.pgbench   # option B: scan only
printf '%s\n' "$HEAD" "$AUTH" "$COMBINED"                                    > s2.pgbench   # option C: one statement
printf '%s\n' "$HEAD" "$AUTH" "$CLAIM"                                       > s3.pgbench   # option D/E: self-contained row
# option C race: many clients, few tickets
{ echo '\set n random(1960001, 1960500)'; echo '\set u 1 + :client_id % 60'; echo "$COMBINED"; } > s2same.pgbench
cat > reports.pgbench <<'SQL'
SELECT count(*), coalesce(sum(adults),0), coalesce(sum(children),0) FROM ticket_scans WHERE scanned_date BETWEEN extract(epoch from now())::bigint - 30*86400 AND extract(epoch from now())::bigint;
SELECT count(*) FROM booking_barcode_details WHERE trade_fair_ticket_barcode_valid;
SELECT count(*), sum(adults), sum(children) FROM ticket_scans WHERE user_ticket_generator_id IS NOT NULL;
SELECT count(*) FROM booking_master WHERE platform = 1 AND txn_status = 3;
SELECT * FROM booking_master WHERE is_active AND platform = 2 AND created_date >= extract(epoch from now())::bigint - 86400 ORDER BY created_date DESC, id;
SQL
```

### run.sh
```bash
#!/bin/bash
cd /bench && bash gen.sh
P="psql -h 127.0.0.1 -U postgres -d review -qtA"
DB="-h 127.0.0.1 -U postgres"

reset() {  # puts the benchmark tickets (n 1,000,001..1,500,000) back to unused
  $P -c "delete from ticket_scans where trade_fair_ticket_barcode between '200001000001' and '200001500000'" \
     -c "update booking_barcode_details set trade_fair_ticket_barcode_valid=false, trade_fair_ticket_barcode_scanned_date=null, scanned_by=null, scanned_device=null where trade_fair_ticket_barcode between '200001000001' and '200001500000' and trade_fair_ticket_barcode_valid"
  $P -c "vacuum analyze booking_barcode_details" -c "vacuum analyze ticket_scans" -c "checkpoint"
}

bench() {  # label script clients span extra-args...
  label=$1; script=$2; c=$3; span=$4; shift 4
  reset
  rm -f log.*
  out=$(pgbench $DB -n -M prepared -c "$c" -j 8 -D seq=0 -D base=1000000 -D span="$span" -l --log-prefix=log -f "$script" "$@" review 2>&1)
  tps=$(echo "$out" | awk '/^tps/{print $3}')
  failed=$(echo "$out" | awk -F': ' '/failed transactions/{print $2}')
  lag=$(echo "$out" | awk -F'= ' '/rate limit schedule lag/{print $2}')
  pct=$(cat log.* | awk '{print $3}' | sort -n | awk '{a[NR]=$1} END{printf "n=%d p50=%.2f p95=%.2f p99=%.2f max=%.1f ms", NR, a[int(NR*.50)]/1000, a[int(NR*.95)]/1000, a[int(NR*.99)]/1000, a[NR]/1000}')
  done_=$($P -c "select count(*) from ticket_scans where trade_fair_ticket_barcode between '200001000001' and '200001500000'")
  echo "$label | clients=$c tps=$tps $pct | admitted_rows=$done_ failed=$failed ${lag:+lag=$lag}"
}

echo "## M1 unthrottled, 20 clients (= JDBC pool size), 30 s each"
for s in s0 s1 s2 s3; do bench "$s max" $s.pgbench 20 20000 -T 30; done
echo "## M2 current statement sequence at the scanner scenarios, 30 s each"
bench "s0 normal 4/s"    s0.pgbench 20  5000 -R 4     -T 30
bench "s0 busy 13.3/s"   s0.pgbench 40  5000 -R 13.33 -T 30
bench "s0 peak 30/s"     s0.pgbench 60  5000 -R 30    -T 30
bench "s0 stress 100/s"  s0.pgbench 90  5000 -R 100   -T 30
bench "s0 burst 500/s"   s0.pgbench 20 20000 -R 500   -T 30
echo "## M3 stress 100 scans/s while 8 clients loop the dashboard queries"
for s in s0 s2; do
  pgbench $DB -n -c 8 -j 4 -T 40 -f reports.pgbench review > rep.out 2>&1 &
  sleep 3; bench "$s stress+reports" $s.pgbench 20 5000 -R 100 -T 30; wait
  grep -E 'processed|latency average' rep.out | tr '\n' ' '; echo
done
echo "## M4 option C: 50 clients x 400 attempts on 500 tickets"
$P -c "vacuum analyze booking_barcode_details"
paid=$($P -c "select count(*) from booking_barcode_details d join booking_master b on b.id=d.booking_master_id where d.trade_fair_ticket_barcode between '200001960001' and '200001960500' and b.txn_status=3 and not d.trade_fair_ticket_barcode_valid")
pgbench $DB -n -M prepared -c 50 -j 8 -t 400 -f s2same.pgbench review 2>&1 | grep -E 'processed|failed'
echo "eligible_before=$paid"
$P -c "select 'history_rows='||count(*)||' distinct_tickets='||count(distinct barcode_id) from ticket_scans where trade_fair_ticket_barcode between '200001960001' and '200001960500'"
reset
echo "## M5 startup schema script duration (3 runs)"
for i in 1 2 3; do s=$(date +%s%N); psql -h 127.0.0.1 -U postgres -d review -q -1 -f /repo_schema.sql >/dev/null; echo "$(( ($(date +%s%N)-s)/1000000 )) ms"; done
```

### backfill.sql
```sql
-- Option D cost on 2,000,000 barcode rows (test database only; the container is removed afterwards)
VACUUM FULL booking_barcode_details;
SELECT 'before', pg_size_pretty(pg_table_size('booking_barcode_details')) heap, pg_size_pretty(pg_indexes_size('booking_barcode_details')) idx;
\timing on
ALTER TABLE booking_barcode_details ADD COLUMN admit_eligible boolean, ADD COLUMN adult_quantity int, ADD COLUMN child_quantity int;
SELECT pg_current_wal_lsn() AS l0 \gset
UPDATE booking_barcode_details d
SET admit_eligible = (b.txn_status = 3),
    adult_quantity = coalesce((b.trade_fair_ticket_booking_info ->> 'total_adult_quantity')::numeric::int, 0),
    child_quantity = coalesce((b.trade_fair_ticket_booking_info ->> 'total_child_quantity')::numeric::int, 0)
FROM booking_master b WHERE b.id = d.booking_master_id AND b.is_active;
\timing off
SELECT 'wal', pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), :'l0'));
SELECT 'after', pg_size_pretty(pg_table_size('booking_barcode_details')) heap, pg_size_pretty(pg_indexes_size('booking_barcode_details')) idx;
```
