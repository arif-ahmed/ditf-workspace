# DITF 2027: payment callback failure and visitor ticket recovery

Investigation date: 30 Nov 2026. No application code, schema or configuration was changed.

Commits examined: workspace `0755601`, `dg-tms-api` `d9a8642`, `dg-tms-web-portal` `4c0f61e`, `dg-tms-client-portal` `2add7ca`, `dg-tms-mobile-app` `c4dc750`. Uncommitted local edits existed before this work (dev-only settings, a Maven build-directory property, `.gitignore`).

**Evidence labels:** **[R]** observed at runtime on this machine against a mock gateway · **[S]** read in source or committed configuration · **[U]** unverified external dependency.

**Test setup [R]:** API jar built from a copy of the working tree; throwaway PostgreSQL 17; the repository's DGePay/S3 mock (`dg-tms-api/src/test/e2e/mock_dgepay.py`) with an external switch that makes a status check hang past the client timeout, return HTTP 500, or makes storage uploads fail; Angular dev server. Synthetic data only. Instance A ran with reconciliation off. Instance B ran with the committed reconciliation timings.

Paths below are relative to `dg-tms-api/src/main/java/com/dipon/ticketing/` (backend) and `dg-tms-web-portal/src/app/` (web).

---

## 01. Executive summary

| Question | Answer |
|---|---|
| Is the callback issue real? | **Yes [R].** When verification throws, the callback answers `302` to the bare result URL, with no `booking_master_id`. The page says **"Session Expired"**. This also happens when the IPN has **already** marked the booking paid. |
| Does reconciliation recover the payment? | **Yes, conditionally [R].** First success came 238 s after payment initiation. If the first re-check also failed, 957 s (about 16 min). Only the booking's latest checkout is re-checked, only for 24 h. |
| Does it recover the ticket? | **Yes [R].** The PDF is generated and linked. A failed upload is retried by the job and by Find My Ticket. |
| Does it recover the visitor's ability to obtain the ticket? | **Not by itself [R].** Nothing is sent to the visitor, and the blank result page holds no identifier. The visitor needs phone number **plus** a ticket number or payment reference. |
| Can the visitor enter without manual support? | **Only if** their payment receipt shows a value matching `txn_number` or `txn_ref_no`, or shows the DITF ticket number. Whether it does is **[U]**. |
| Is the existing recovery sufficient? | **No.** Backend recovery works. Visitor recovery depends on an unverified third-party receipt, and repeated attempts before settlement lock the visitor out for 15 minutes [R]. |

**Verdict: High-Priority Production Readiness Issue** (section 09).

---

## 02. End-to-end current implementation

```mermaid
sequenceDiagram
    autonumber
    participant W as Web Portal
    participant A as DITF API
    participant D as PostgreSQL
    participant P as DGePay
    participant J as ReconciliationJob
    participant G as Gate scanner

    W->>A: POST /booking-master (encrypted)
    A->>D: INSERT booking_master + barcode (one transaction)
    A-->>W: booking_master_id only
    W->>A: POST /initiate-payment
    A->>D: txn_id, payment_attempt_ids, txn_status=1
    A->>P: initiate_payment (note "DITF ticket <booking_number>")
    A-->>W: webview_url
    W->>P: full-page redirect (Angular state is lost)
    P-->>A: GET /payment/callback/{uniqueTxnId}
    A->>D: find booking by checkout id (found)
    A->>P: check_transaction_status
    Note over A,P: FAILURE POINT: timeout or error, booking reference discarded
    A-->>W: 302 /txn-status (no parameters), "Session Expired"

    par Recovery 1: IPN [U whether and how often DGePay sends it]
        P->>A: POST /payment/ipn/{id}/{signature}
        A->>P: check_transaction_status
        A->>D: txn_status=3
    and Recovery 2: scheduled job
        J->>D: pending, at least 180 s old, every 120 s
        J->>P: check_transaction_status
        J->>D: txn_status=3
    end
    A->>D: PDF uploaded, ticket_link stored (async)

    W->>A: POST /find-ticket (phone + ticket no. or payment ref)
    A-->>W: ticket links (only if the visitor has a reference)
    G->>A: GET scan-barcode
    A->>D: barcode active, unused, booking txn_status=3
    A-->>G: admit once
```

### A. Booking and payment initiation

1. `submitForm()` calls `POST /booking-master`, handled by `BookingController.createBooking` → `BookingService.createBooking/prepare/save` → `BookingRepository.insert`, `TicketBarcodeRepository.insert`.
2. Booking id, ticket number and **barcode** are all created here, before payment [R].
3. `generatePaymentLink()` calls `POST /initiate-payment` → `PaymentController.initiatePayment` → `PaymentService.initiatePayment` → `startPaymentAttempt` → `DgePayClient.initiatePayment`.
4. There is **no separate payment transaction table**. Payment state is columns on `booking_master`. `txn_status`: `NULL` not started, `1` pending, `2` processing, `3` success, any other DGePay code = failed (`4` in the mock).
5. The browser leaves with `window.location.href`. The web app stores only `localStorage._language`; no booking or payment reference in localStorage, sessionStorage or cookies [R][S].

Request and responses [R] (bodies are AES-encrypted on the wire; shown decrypted):

```json
POST /ticket-booking/booking-master
{"platform":2,"txn_amount":130,"booking_request_id":"1e08697d…","merchant_info":{"merchant_id":"1502418a…"},
 "trade_fair_ticket_booking_info":{"total_adult_quantity":1,"total_child_quantity":0,
   "customer_phone_number":"01710000001","customer_dial_code":"+88","customer_email":"rahim@example.test"},
 "bus_ticket_booking_info":{"total_seat":0,"customer_phone_number":"01710000001","customer_dial_code":"+88"}}
→ {"success":1,"error":[],"data":{"booking_master_id":"947fda93…"}}

POST /ticket-booking/initiate-payment   {"booking_master_id":"947fda93…"}
→ {"success":1,"error":[],"data":{"webview_url":"https://checkout.mock/pay/DITF1796023708891fb3f03"}}

Sent to the gateway:
{"amount":130.0,"unique_txn_id":"DITF1796023708891fb3f03","note":"DITF ticket 3708623000",
 "meta_data":{"custom_field_1":"<booking id>","custom_field_2":"3708623000","custom_field_3":"DITF"},
 "payee_information":{"dial_code":"+88","phone_number":"01710000001"},
 "redirect_url":"<api>/ticket-booking/payment/callback/DITF1796…",
 "ipn_redirect_url":"<api>/ticket-booking/payment/ipn/DITF1796…/<signature>"}
```

### B. Callback and settlement

`settle()` in order [S]:

| Step | DB | Behaviour |
|---|---|---|
| 1 | read | Find booking by `payment_attempt_ids`. Unknown id → `UNKNOWN_TXN`. **The booking id is known from here.** |
| 2 | none | `POST {dgepay.base_url}/check_transaction_status`, body `base64(AES({"unique_txn_id": …}))`, headers `Authorization: Bearer`, `signature` |
| 3 | none | Consumes `unique_txn_id` (must match if present), `status_code`, `amount`, `txn_number`, `third_party_txn_number`, `payment_method` |
| 4a | none | status missing, 1 or 2 → `PENDING` |
| 4b | write | status 3, amount wrong → store gateway response only, `AMOUNT_MISMATCH` |
| 4c | write | status 3 → `markPaid`, then asynchronous ticket issue; already paid → `ALREADY_SUCCESS` |
| 4d | write | any other status → `markFailed` (current attempt only, never over a success) |

- Timeouts are hard-coded: connect 10 s, request 30 s (`service/DgePayClient.java:45,102`). A token refresh adds up to 30 s, and one retry follows a 401/403.
- On a timeout, `DgePayException` propagates out of `settle()`; nothing is written. The callback catches it and has no result object.
- No payment is marked failed because of a timeout [R]. A concurrent or earlier IPN success is preserved in the database but **not reflected in the redirect** [R, S11b].
- Response: `HTTP 302`, `Location: <app.payment_result_redirect_url>`. If that setting is empty, `200` with a built-in HTML page "We could not read the payment result yet." [S]

### C. Result page and download

- Reads only `booking_master_id`. `txn_status` in the URL is ignored. No fallback of any kind [S].
- Without the id [R]: heading **"Session Expired"**, text **'Already paid? Use "Find my ticket" to download your ticket.'**, buttons **Try Again** (new booking) and **Find my ticket**. No ticket number, no transaction reference, no download, no polling, no API call.
- With the id: `GET /booking-master/{id}` every 3 s for 120 s while pending or while the PDF is missing. Measured: **41 requests**, then "Your payment is still being confirmed. Use "Find my ticket" a little later." [R]
- Backend settled at 13:35:23. The open page still said processing 24 s later and made no further request. **Refresh** showed success and the download control [R, S05].
- Refresh restarts the 120 s window. Without the id, refresh changes nothing.
- If the **first** `GET` fails, `bookingDetails` stays null, polling never starts, and the page shows "Session Expired" [S].

### D. IPN and reconciliation

| | IPN | Reconciliation |
|---|---|---|
| Trigger | DGePay POST [U] | `@Scheduled`, every 120 s, first run 60 s after start; public build only |
| Authenticity | Per-checkout HMAC in the URL; body ignored; result re-verified with DGePay | Server-initiated |
| Calls `settle()` | Yes | Yes |
| Eligibility | any known checkout id, including old attempts | `txn_status` 1 or 2, `txn_id` set, initiated 180 s to 24 h ago, not checked in the last 600 s, batch 100, **no `ORDER BY`**, **latest `txn_id` only** |
| Verification fails | `500 ERROR` | logged; `payment_last_checked_date` already set |
| Still pending | `503 PENDING` | next eligible check |
| Retry | **none locally**; the code comment expects DGePay to resend on non-200 [U] | effective spacing **720 s** [R] (600 s with a strict `<` on a 120 s tick) |
| Bad signature | `200 IGNORED_UNVERIFIED` | n/a |

- Success writes `txn_status=3` (also into both JSON info blocks), `txn_number`, `txn_ref_no`, `payment_method`, gateway response, `payment_settled_by`, then issues the ticket [R].
- Ticket issue is a 2-thread in-memory queue. A restart loses queued work; durability comes from the job's second query (paid, no fair `ticket_link`, paid 180 s to 24 h ago) and from Find My Ticket [S]. Retry after a failed upload was observed [R]; an actual restart was not tested.
- After 24 h neither pending payments nor missing PDFs are retried automatically. No admin or support endpoint re-runs verification: `settle()` has only the three callers above [S].

### E. Find My Ticket

- Reached from the result page button (all states) and a card on the booking page.
- Page requires phone (`^01\d{9}$`) **and** one reference. It sends the same value as both `ticket_number` and `payment_ref`.
- Matches `booking_number` exactly, or `txn_ref_no` / `txn_number` case-insensitively, together with the phone used at booking.
- **Phone only → `BAD_REQUEST`** [R].
- Checkout id (`DITF…`) and booking id → `TICKET_NOT_FOUND` [R].
- Paid, unused: returns links and regenerates a missing PDF [R]. Storage down → `TICKET_NOT_READY` [R].
- Pending, searched by ticket number → `PAYMENT_NOT_COMPLETED` [R]. It does not ask DGePay.
- **Pending, searched by the genuine receipt reference → `TICKET_NOT_FOUND`**, because `txn_number`/`txn_ref_no` are written only at settlement. Five tries → `TOO_MANY_ATTEMPTS`, and the **correct** ticket number and, after settlement, the same reference are refused too [R]. Block: 15 min, per phone, ticket number and reference, in memory per instance.
- Scanned → `TICKET_ALREADY_USED` [R].
- The portal never shows the ticket number before payment; the id-only booking response goes straight to the redirect [S]. The number is sent to DGePay in `note` and `meta_data`; whether the visitor sees it there is [U].
- The help text promises "booking confirmation or … payment SMS". **DITF sends no booking confirmation.** Page also shows a help line.

### F. SMS and email

| Check | Result |
|---|---|
| SMS after payment (callback, IPN or job) | **None.** No sending code; the e2e suite asserts no SMS; mock received none [R][S] |
| Email after payment | **None.** No mail dependency in `pom.xml`, no sending code [S] |
| Content, retry, production switch | Not applicable |
| What email/mobile are used for | Printed on the PDF; mobile is the DGePay payee and the Find My Ticket key [S] |

### G. Gate admission

- Barcode is created with the booking. Settlement makes it admissible only because the gate checks `booking_master.txn_status = 3`.
- Checks: 12 or 13 digits (check digit verified), prefix `2`, row exists, `is_active`, not yet scanned, booking paid; then one atomic claim.
- Paid without `ticket_link`: **admitted** if the barcode is presented [R, S06]. Pending or failed: `Ticket not paid` [R].
- Ticket number or payment reference instead of barcode: `Invalid barcode string` [R].
- The receipt QR (`scan-qr`, admin API) only looks up a booking; it does not admit [S].
- No manual admission endpoint. No manual barcode entry found in the mobile scanner (text search only). Staff APIs can look up a barcode by ticket number or booking id; the admin portal's ticket search takes the ticket number only. No server-side search by phone or payment reference [S].

| Layer after callback timeout, once settled | State |
|---|---|
| Ticket valid in backend | Yes |
| Ticket available to visitor | Only with a reference |
| Able to enter | Only with the barcode, therefore only after obtaining the PDF |

---

## 03. Identifier lifecycle

"After timeout" means available to the visitor on the DITF side right after the failed callback.

| Identifier | Generated by | When | Database field | Visible to visitor | After timeout | Accepted by Find My Ticket |
|---|---|---|---|---|---|---|
| Booking Master ID | DITF, `Ids.uuid()` | booking | `booking_master.id` | Only inside the success URL | **No** | No |
| Booking / Ticket Number (same thing) | DITF, `Ids.ticketNumber()` | booking | `booking_number` | Result page (with id), PDF; maybe DGePay note [U] | **No** | **Yes** |
| `booking_request_id` | Browser | booking | `booking_request_id` | No | No | No |
| Unique Transaction ID | DITF, `Ids.checkoutId()` | initiation | `txn_id`, `payment_attempt_ids` | In checkout/callback URLs | Not shown | No |
| DGePay transaction number (`txn_number`) | DGePay | verified success | `txn_number` | Result page, PDF "Txn Ref No"; DGePay receipt [U] | Receipt only [U] | **Yes**, only after settlement |
| `txn_ref_no` (`third_party_txn_number`) | Wallet/card via DGePay [U] | verified success | `txn_ref_no` | Fallback on result page; wallet SMS [U] | Receipt only [U] | **Yes**, only after settlement |
| "Payment reference" | search input, not a stored id | n/a | matches the two rows above | n/a | n/a | n/a |
| Barcode | DITF, random | booking | `booking_barcode_details.trade_fair_ticket_barcode` | PDF only | **No** | No |

Returned to the frontend: booking id (creation), webview URL (initiation), and the booking view (`txn_id`, `txn_number`, `txn_ref_no`, `booking_number`) when the page has the id. Is `txn_ref_no` the number printed on the DGePay receipt? **[U].** The mock invents both values.

---

## 04. Code evidence

All in `dg-tms-api` or `dg-tms-web-portal` as marked.

### E1. The booking reference is discarded on exception (api)
`controller/PaymentController.java:56-69`, `callback()`
```java
BookingMaster booking = null;
try {
    booking = paymentService.settle(uniqueTxnId, "CALLBACK").booking();
} catch (Exception e) {
    // The IPN or the reconciliation job can still settle it; show the booking's current state.
    Log.error("DGePay callback could not be settled now. unique_txn_id=" + uniqueTxnId + ": " + e.getMessage());
}
String bookingId = booking != null ? booking.id : null;
Integer txnStatus = booking != null ? booking.txn_status : null;
String location = paymentService.resultRedirectUrl(bookingId, txnStatus);
```
**Behaviour:** the comment says "show the booking's current state", but `booking` is still null. **Consequence:** blank result page for a paying visitor.

### E2. The booking is resolved before the call that fails (api)
`service/PaymentService.java:117-124`, `settle()`
```java
BookingMaster booking = bookings.findByPaymentAttempt(uniqueTxnId);
if (booking == null) { ... return new SettleResult("UNKNOWN_TXN", null); }
Map<String, Object> data = dgePay.checkTransactionStatus(uniqueTxnId);
```
There is no short-circuit for an already-paid booking, so an IPN-settled booking still depends on this call.

`service/PaymentService.java:176-181`, `resultRedirectUrl()` adds `booking_master_id` only when non-null.

### E3. Timeouts (api)
`service/DgePayClient.java:45,101-102,165-166`
```java
private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
...  .timeout(Duration.ofSeconds(30))
...  throw new DgePayException("DGePay " + path + " unreachable: " + e.getMessage());
```
Runtime log: `check_transaction_status unreachable: request timed out`, callback `302 after 30.0s`.

### E4. Idempotent success (api)
`repository/BookingRepository.java:117-122`, `markPaid()`
```java
return db.update(SET_RESULT + ", txn_id = ?, txn_number = ?, txn_ref_no = ? WHERE id = ? AND txn_status IS DISTINCT FROM ?", ...) > 0;
```
Concurrent callback, IPN and job settle once. A good property.

### E5. Result page has one input and a bounded poll (web)
`features/ticket-status/ticket-txn-status.component.ts:13-14,57-64,123-131`
```ts
const RECHECK_EVERY_MS = 3000;
const RECHECK_FOR_MS = 120000;
...
this.bookingId = this.activatedRoute.snapshot.queryParams['booking_master_id'] || null;
if (this.bookingId) { this.loadBooking(); } else { this.loadingState = false; }
...
if (!this.bookingDetails || !(this.isProcessing || this.waitingForTicket)) { return; }
if (Date.now() - this.startedAt > RECHECK_FOR_MS) { this.gaveUp = true; return; }
```

### E6. What the visitor sees (web)
`features/ticket-status/ticket-txn-status.component.html:30-36,123-129`
```html
<ng-container *ngIf="!bookingDetails">
    <h4 class="mb-0 status-title">{{ 'LABEL_SESSION_EXPIRED' | translate }}</h4>
    <p class="my-2">{{ 'LABEL_FIND_TICKET_HINT' | translate }}</p>
</ng-container>
...
<button ... routerLink="/trade-fair-booking">{{ (isPaid ? 'LABEL_BOOK_AGAIN' : 'LABEL_TRY_AGAIN') | translate }}</button>
<a class="btn status-find-ticket" routerLink="/find-ticket">...
```
**Consequence:** the main button, also while processing, starts a second purchase.

### E7. Nothing is persisted before leaving (web)
`features/booking/booking-table.component.ts:358,521-523`
```ts
this.generatePaymentLink(responseData?.booking_master_id);
...
const paymentUrl = res?.success ? res?.data?.webview_url : null;
if (paymentUrl) { window.location.href = paymentUrl; return; }
```

### E8. Reconciliation (api)
`service/ReconciliationJob.java:40-60` and `repository/BookingRepository.java:46-54`
```java
@Scheduled(every = "{payment.reconcile.interval}", delayed = "{payment.reconcile.initial_delay}",
        concurrentExecution = Scheduled.ConcurrentExecution.SKIP)
...
for (BookingMaster booking : bookings.findPendingPayments(oldest, newest, now - recheckSeconds, batchSize)) {
    bookings.markChecked(booking.id, booking.txn_id, now);
    ... payments.settle(booking.txn_id, "RECONCILE");
}
for (BookingMaster booking : bookings.findPaidWithoutTicket(oldest, newest, batchSize)) {
    ticketIssuer.issue(booking.id);
}
```
```sql
SELECT * FROM booking_master
WHERE is_active AND txn_status IN (1, 2) AND txn_id IS NOT NULL
  AND payment_updated_date BETWEEN ? AND ?
  AND (payment_last_checked_date IS NULL OR payment_last_checked_date < ?)
LIMIT ?
```
`src/main/resources/application.properties:69-73`
```properties
payment.reconcile.interval=120s
payment.reconcile.initial_delay=60s
payment.reconcile.min_age_seconds=180
payment.reconcile.max_age_hours=24
payment.reconcile.recheck_seconds=600
```

### E9. IPN (api)
`controller/PaymentController.java:87-98`
```java
if (!paymentService.isValidIpnSignature(uniqueTxnId, signature)) { ... return Response.ok("IGNORED_UNVERIFIED").build(); }
try {
    String outcome = paymentService.settle(uniqueTxnId, "IPN").outcome();
    return Response.status("PENDING".equals(outcome) ? 503 : 200).entity(outcome).build();
} catch (Exception e) { ... return Response.status(500).entity("ERROR").build(); }
```

### E10. Find My Ticket and the lockout (api)
`controller/TicketController.java:69-73` requires phone plus a reference.
`service/TicketLookupService.java:54-62`
```java
BookingMaster booking = bookings.findForTicketLookup(...);
if (booking == null) { limiter.recordFailure(keys); throw new ApiException("TICKET_NOT_FOUND"); }
if (!Objects.equals(booking.txn_status, PaymentService.STATUS_SUCCESS)) { throw new ApiException("PAYMENT_NOT_COMPLETED"); }
if (!barcodes.isUnused(booking.id)) { throw new ApiException("TICKET_ALREADY_USED"); }
```
`repository/BookingRepository.java:76-80`
```java
identifiers.add("lower(txn_ref_no) = lower(?)");
identifiers.add("lower(txn_number) = lower(?)");
```
`service/AttemptLimiter.java:19-22`: 5 failures, 15 minutes.

### E11. Ticket issuance (api)
`service/TicketIssuer.java:35-37` uses `executor.submit(() -> issue(bookingId))`; failures are logged only (`:54-56`).

### E12. Gate (api)
`service/ScanService.java:41-62`
```java
TicketBarcode ticket = barcodes.findTradeFair(barcode);
...
if (booking == null || !Objects.equals(booking.txn_status, PaymentService.STATUS_SUCCESS)) { throw refuse(NOT_PAID, ...); }
...
TicketBarcode claimed = barcodes.claim(barcode, scannedBy, device, now, adults, children);
```
`ticket_link` is not read.

---

## 05. Database state transitions [R]

Rahim = booking `3884633000` (S03: callback timeout, no IPN, job recovers). Stages 1–2 are identical in shape for every booking. Ids and links are shortened.

| Stage | txn_status | txn_id / attempts | txn_number, txn_ref_no | settled_by | payment_updated / last_checked | ticket_link | barcode scanned |
|---|---|---|---|---|---|---|---|
| 1. Booking created | NULL | NULL / NULL | NULL | NULL | NULL / NULL | NULL | false |
| 2. Payment initiated | 1 | `DITF…4aba5e` / `[that]` | NULL | NULL | 1796023884 / NULL | NULL | false |
| 3. Provider success | 1 (DITF unchanged) | same | NULL | NULL | same | NULL | false |
| 4. Callback timed out | 1 | same | NULL | NULL | same | NULL | false |
| 5. Job succeeded | **3** | same | `DG-4aba5e`, `TP-ba5e` | `RECONCILE` | 1796024122 / 1796024122 | NULL for a moment | false |
| 6. Ticket generated | 3 | same | same | same | same | set, same second | false |
| 7. Scanned | 3 | same | same | same | same | set | **true** (`scanned_device=gate-1`, row added to `ticket_scans`) |

Row at stage 4:
```json
{"id":"e99f5f6a…","booking_number":"3884633000","txn_amount":130.0,"txn_status":1,
 "txn_id":"DITF17960238848704aba5e","payment_attempt_ids":["DITF17960238848704aba5e"],
 "txn_number":null,"txn_ref_no":null,"payment_method":null,"payment_settled_by":null,
 "payment_updated_date":1796023884,"payment_last_checked_date":null,
 "ticket_link":null,"barcode":"212287464465","barcode_active":true,"scanned":false}
```
The same row at stage 6:
```json
{"id":"e99f5f6a…","booking_number":"3884633000","txn_status":3,"txn_number":"DG-4aba5e","txn_ref_no":"TP-ba5e",
 "payment_method":"bKash","payment_settled_by":"RECONCILE","payment_updated_date":1796024122,
 "payment_last_checked_date":1796024122,"ticket_link":"http://127.0.0.1:18091/…pdf","scanned":false}
```

---

## 06. Failure scenario matrix

In all rows the provider status and `txn_amount` are the mock's. There is one status field (`txn_status`) for both payment and booking. A barcode exists from creation; "valid" means the gate would admit it.

### State

| ID | Provider | `txn_status` | Barcode valid | PDF | Callback redirect | Basis |
|---|---|---|---|---|---|---|
| S01 success | paid | 3 | yes | yes | `?booking_master_id=…&txn_status=3` | R |
| S02 timeout, IPN ok | paid | 1 → 3 | after IPN | after IPN | bare URL | R (first IPN attempt also timed out: `500`) |
| S03 timeout, job ok | paid | 1 → 3 at +238 s | after job | after job | bare URL | R |
| S04 callback + IPN fail, job later | paid | 1 → 3 at +957 s | after job | after job | bare URL (HTTP 500 variant) | R |
| S05 job after polling ends | paid | 1 → 3 | after job | after job | bare URL; page shown with id for the test | R |
| S06 PDF fails | paid | 3 | **yes** | **no**, until retry | `?…&txn_status=3` | R |
| S07 browser closed | paid | 1 → 3 at about +240 s | after job | after job | none | R |
| S08 phone only | paid | any | n/a | n/a | n/a | R |
| S09 receipt reference | paid | 3 | yes | yes | n/a | R lookup; receipt content U |
| S10 genuinely failed, timeout | failed | 1 → 4 | no | no | bare URL | R |
| S11a IPN first, callback ok | paid | 3 | yes | yes | `?…&txn_status=3` | R |
| S11b IPN first, callback times out | paid | 3 | yes | yes | **bare URL** | R |
| S12 timeout, buys again | paid twice | 3 and 3 | **both** | both | bare URL, then success | R |

### Visitor outcome

| ID | UI | Recovery, needed information | Has it? | Download | Enter |
|---|---|---|---|---|---|
| S01 | Success, download | none | yes | yes | yes |
| S02 | "Session Expired" | Find My Ticket: phone + ref | receipt only [U] | conditional | conditional |
| S03 | "Session Expired" | same, after about 4 min | receipt only [U] | conditional | conditional |
| S04 | "Session Expired" | same, after about 16 min | receipt only [U] | conditional | conditional |
| S05 | Spinner, "use Find my ticket"; refresh works | refresh, or ticket number shown on page | yes, **if** the page had the id | yes | yes |
| S06 | Success, "Preparing your ticket…" | wait, refresh, Find My Ticket | yes | after storage recovers | only with barcode, so after PDF |
| S07 | nothing | Find My Ticket | receipt only [U] | conditional | conditional |
| S08 | validation error; API `BAD_REQUEST` | none | no | no | no |
| S09 | ticket returned if the value matches | phone + `txn_number`/`txn_ref_no` | [U] | if matching | if matching |
| S10 | "Session Expired / Already paid?" (misleading) | none needed; `PAYMENT_NOT_COMPLETED` | n/a | no | no |
| S11a | Success | none | yes | yes | yes |
| S11b | "Session Expired" although ticket exists | Find My Ticket | receipt only [U] | conditional | conditional |
| S12 | second purchase succeeds | first ticket via Find My Ticket | partly | yes (second) | yes; **charged twice**, both tickets admit; terms say no refund |

Supporting code: S01/S11a E2, E4 · S02–S04, S07 E1, E8, E9 · S05 E5 · S06 E11, E12 · S08–S09 E10 · S10–S12 E1, E6.

**Additional case [R]: first checkout paid, same booking starts a second checkout.** The job re-checked only the second id; after 17 minutes the booking was still `1` although money had been taken for the first. Only an IPN for the old id would settle it. The API permits this; the current web portal always creates a new booking, so it does not do it.

---

## 07. Visitor recovery assessment (after callback timeout)

| Route | Classification | Why |
|---|---|---|
| Current result page | **Not Supported** | no id, no polling |
| Page refresh | **Not Supported** | same URL, same page |
| Browser storage | **Not Supported** | only language stored |
| Find My Ticket | **Conditional** | needs settlement **and** a matching reference |
| Payment receipt reference | **Not Verified** | matching works with mock values; real receipt unknown |
| SMS (from DITF) | **Not Supported** | not implemented |
| Email | **Not Supported** | not implemented |
| Customer support | **Conditional** | help line shown on Find My Ticket; UI search needs the ticket number; phone or TrxID search needs database access or an API date-range listing |
| Alternative gate admission | **Not Supported** | barcode only |

---

## 08. Architectural decision inputs

1. **Is a callback change necessary?** For a visitor to recover without depending on DGePay's receipt, yes. The system knows the booking at the moment of failure and discards it.
2. **Is reconciliation sufficient for the business?** No. It restores payment and ticket records, not the visitor's access.
3. **Gap between backend and visitor recovery?** Yes, demonstrated: S03 was fully recovered in the database while its visitor had a blank page.
4. **Existing mitigations?** Find My Ticket with a receipt reference; PDF regeneration; the ticket number in the DGePay `note` [U whether shown]; IPN [U]; help line. Reloading the callback URL after the gateway recovers redirects correctly, but a visitor cannot normally get back to a 302 URL.
5. **Smallest change (not implemented).** In `PaymentController.callback()`'s failure path, look the booking up with the existing `findByPaymentAttempt(uniqueTxnId)` (inside its own error guard) and redirect with `booking_master_id` and the stored `txn_status`. The existing page then shows the ticket number, polls, handles S11b, and its "use Find my ticket" message becomes usable. No frontend or schema change is needed for that. The existing e2e suite is the natural place for a regression check.
6. **New failure modes?**
   - Exposure: the booking id opens the ticket via an unauthenticated `GET /booking-master/{id}`. The success path already returns it to whoever calls the callback with a valid checkout id, even while pending, so this extends existing behaviour to the failure case. The checkout id is time plus 24 random bits.
   - If the database is also down, the fallback fails; it must keep today's redirect.
   - Genuinely failed payments (S10) would show "Payment Processing" with a **Try Again** button until verified.
   - Each such visitor adds about 41 status requests per page load.
7. **Polling versus reconciliation timing?** Yes. The page polls 120 s from landing. The job first qualifies a booking 180 s **after initiation**, so it runs 180–300 s after initiation (more after restarts or backlog). A visitor who pays quickly and hits a 30 s timeout normally finishes polling first. One who spent long at checkout may be caught inside the window. After one failed job check the next is 720 s later.
8. **Peak fair traffic** (derived from code, **not load tested**):
   - Each hanging verification holds a worker thread for 30 s or more. Held threads ≈ arrival rate × 30. At the load test's worst case of 28/s, if all were online purchases, that is about 840, above Quarkus's usual default worker limit (not set in this repo). At 2.8/s it is about 84.
   - Token refresh is `synchronized`; a slow `/authenticate` queues all gateway calls.
   - Job capacity: 100 per run, effective re-check cycle 720 s, so about 600 pending checkouts can be kept on schedule. Abandoned checkouts stay pending for 24 h if DGePay reports them pending [U]. Beyond that, with no `ORDER BY`, delay is unbounded and unfair. During an outage one run of 100 × 30 s takes 50 min, and the missing-PDF pass waits behind it.
   - The staff mobile app scans through the admin API, a separate process, so callback thread pressure does not directly block it.
9. **Impact of doing nothing.** Every verification failure on return shows a paying visitor "Session Expired". Some will pay again (S12, no refunds under the terms), some will lock themselves out (E10), some will call the help line, where staff cannot search by phone or TrxID in the UI. Some will arrive at the gate with no barcode. How often depends on DGePay's real error rate [U].
10. **Mandatory before go-live?** **Yes**, recommended: the exposure is on the main revenue path and the change in point 5 is small. Also confirm the items in section 10 first.

---

## 09. Final verdict

**High-Priority Production Readiness Issue.**

| For | Evidence |
|---|---|
| Paying visitor gets no reference or path to this purchase | S02–S04, S11b [R]; E1, E5–E7 |
| No push channel to compensate | section F |
| Recovery attempt can lock the visitor out | section E [R] |
| Primary button invites a second charge | E6, S12 [R] |

| Why not Critical Go-Live Blocker | Evidence |
|---|---|
| No payment was lost or wrongly failed by the timeout | S02–S04, S10 [R] |
| Tickets are generated and admissible after recovery | S03, S04, S06 [R] |
| A working self-service route exists **if** the receipt carries a matching reference | S09 [R/U] |

**Upgrade to Critical** if DGePay UAT shows that the visitor receives neither a matching reference nor the ticket number, or that IPN is not delivered while reconciliation is at risk of backlog. **Lower** if the receipt is confirmed to show the DITF ticket number to every payer; the lockout and misleading page would remain.

Separate go-live checks found on the way:

1. Committed `app.public_base_url` and `app.payment_result_redirect_url` are private LAN addresses (`application.properties:63,66`) and `dgepay.base_url` is the **UAT** gateway (`:52`). `docker-compose-build.yml` does not override them. With a LAN base URL, DGePay cannot deliver IPN and visitors cannot return. Production overrides were not visible [U].
2. Credentials and keys are committed in `application.properties`. Move and rotate them.
3. Orphaned paid checkout on a re-initiated booking (section 06).
4. PDF drawing errors are caught inside `TicketPdf` (`utils/TicketPdf.java:862`), so a defective file could be uploaded and linked, and not retried [S, not reproduced].
5. The booking view omits `payment_method`, so the success page shows "-" [R].

---

## 10. Limitations and unverified dependencies

**External, unverified**
- Whether DGePay sends IPN, how soon, and whether it retries on 500/503.
- What the DGePay / bKash / Nagad / card receipt or SMS shows, and whether `txn_number` or `third_party_txn_number` matches it.
- Whether DGePay displays `note` or `meta_data` to the payer.
- Real status codes, their meanings, and what is reported for abandoned checkouts. The code treats every code except 1, 2, 3 and "missing" as final failure.
- Real verification latency and error rate. No DGePay documentation is in the repositories.

**Not tested**
- No real gateway, storage, production service, native binary or Docker image. JVM build only.
- No load test, multi-instance run, or restart between payment and PDF generation.
- IPN was simulated by this test.
- Browser checks covered the web result page and Find My Ticket in headless Chromium, not the payment webview or a phone.
- Gate checks used the public API; the admin-API scan and the mobile app were read in source only. Gate hardware is unknown.
- Production environment variables, proxy timeouts (a proxy limit under 30 s would give the visitor a gateway error instead of the redirect) and monitoring were not visible.
- The `ditf-db` MCP connection failed; it was not needed.

### Reproduction
Scripts, logs and screenshots are in `reports/payment-callback-investigation/` (git-ignored). `harness/up.sh` starts the throwaway database, mock and both instances (its paths point at the original temporary folder; adjust them). `harness/run.py <api copy> a|b` runs the scenarios (`b` takes about 17 minutes).

Minimal manual version: start the API on local mocks, book and initiate, set the mock result to status 3, make `check_transaction_status` for that id respond after 30 s, then request `/ticket-booking/payment/callback/<id>`. Expect `302` with no query string and `txn_status` still `1`.
