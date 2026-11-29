# Trade fair booking: the "at least 1 adult" rule can be bypassed

| | |
|---|---|
| Date | 2026-11-29 |
| Status | Open, no fix applied |
| Affected | `POST ticket-booking/booking-master` (`dg-tms-api`) |
| Confirmed on | Local, UAT (`http://192.168.0.19:4200`) |
| Not tested | Production, payment, ticket issue, gate scan, agent sale |

## 1. Context

On `/trade-fair-booking`, the **Adult** dropdown offers 1 to 10, so a customer cannot choose 0 (`booking-table.component.ts:199`).

This is enforced only in the browser. The API accepts any booking with at least one adult **or** child:

`dg-tms-api/src/main/java/com/dipon/ticketing/service/PricingService.java:61`

```java
if (adults + children < 1) {
    throw new ApiException("SELECT_AT_LEAST_ONE_ADULT_OR_CHILD");
}
```

The page's own submit check needs only a valid form and an amount above 0, so a child-only booking passes that too.

Anyone using the page can change the request with browser DevTools before it is encrypted, or build the request in a script (the encryption key is shipped to the browser). Changes to the page alone cannot fix this.

### Test results

| Adults / children | Result |
|---|---|
| 0 / 1 | **Accepted** (local and UAT) |
| 0 / 0 | Rejected by API (local) |
| -1 / 2 | Rejected by API (local) |
| 0.5 / 1 | Rejected by API (local) |

Stored UAT booking `fabd3369ab0f4e73a250ce2a8a4715f8`: adults **0**, children 1, amount 25, unpaid.

## 2. Consequences

Confirmed:

- A booking with no adult can be created, against the business rule.
- The API calculates the price itself, so the stored amount is the child price. The amounts sent by the browser are ignored.

Likely from reading the code, **not tested**:

- Once paid, a child-only booking would get a ticket: `TicketIssuer` issues when adults + children is above 0. It could then admit a child with no adult.

Related gap, from reading the code, **not tested**:

- The API does not check `max_ticket_quantity`. The only cap is 10,000 per quantity (`PricingService.java:160`), so a booking above 10 tickets would likely be accepted. Bus seats appear to have no configured limit either.

## 3. Reproducing steps

Use local or UAT only. Chrome or Edge.

1. Open `http://192.168.0.19:4200/trade-fair-booking`. Note that **Adult** starts at 1.
2. Press `F12`, then `Ctrl+Shift+P` and run **Show Network request blocking**. Enable it and add `*initiate-payment*`, so nothing reaches the payment gateway.
3. Paste this into the **Console** and press Enter (type `allow pasting` first if Chrome asks):

   ```js
   const s = JSON.stringify;
   JSON.stringify = function (v, ...a) {
     const f = v && v.trade_fair_ticket_booking_info;
     if (f) {
       f.total_adult_quantity = 0;
       f.total_child_quantity = 1;
       console.log('SENT adults=0 children=1');
     }
     return s.call(this, v, ...a);
   };
   ```

4. Leave Adult at 1, enter a test mobile number, accept the terms and click **Pay Now**.
5. Expected today:
   - Console shows `SENT adults=0 children=1`.
   - `booking-master` returns 200 with `"success":1`.
   - `initiate-payment` is blocked and the page shows an error (expected).
6. Confirm what was stored. In Network, open `booking-master`, then the **Response** tab (not Payload), and copy the `data` value into:

   ```js
   const c = ng.getComponent(document.querySelector('app-booking-table'));
   const dec = x => JSON.parse(c.encryptionService.decrypt(x));
   const id = dec('PASTE_DATA_HERE').booking_master_id;
   c.bookingService.getTicketBookingDetails(id).subscribe(r => {
     const d = typeof r.data === 'string' ? dec(r.data) : r.data;
     const m = d.booking_master || d;
     console.log(id, m.txn_amount, m.trade_fair_ticket_booking_info);
   });
   ```

   It shows `total_adult_quantity: 0`. `ng` exists only on development builds (UAT is one today); otherwise check the `booking_master` table.
7. Reload the page to remove the change. Note the booking ID for cleanup.

The steps above were run with an automated browser. Step 2 and the console snippets as written here have not had a manual dry run.

## 4. Fix (proposed, not applied or compiled)

**Decision needed:** should agent sales (mobile app) also require an adult? The code below applies the adult rule to **online bookings only**.

### 4.1 Require an adult

`dg-tms-api/src/main/java/com/dipon/ticketing/service/BookingService.java`

```java
public String createBooking(BookingRequest request) {
    BookingMaster booking = prepare(request);
    if (Maps.count(booking.trade_fair_ticket_booking_info, "total_adult_quantity") < 1) {
        throw new ApiException("SELECT_AT_LEAST_ONE_ADULT");
    }
    save(booking, request.token_user_id);
    return booking.id;
}
```

Agent sales call `prepare` directly (`AgentSaleService.sell`), so they are unchanged. If they also need the rule, change the condition in `PricingService.java:61` to `adults < 1` instead, and update the mobile app (`booking_calculator.dart`) and the tests that expect the current error code.

### 4.2 Enforce the maximum quantity

`PricingService.calculate`, after the "at least one" check. This covers online and agent sales.

```java
Integer max = config.max_ticket_quantity;
if (max != null && (adults > max || children > max)) {
    throw new ApiException("INVALID_TICKET_QUANTITY");
}
```

Bus seats need a separate decision: the web page offers up to `max_ticket_quantity * 2`, while the config also has `max_seat_count`.

### 4.3 Supporting changes

| File | Change |
|---|---|
| `dg-tms-web-portal/src/assets/i18n/en.json`, `bn.json` | Message for `SELECT_AT_LEAST_ONE_ADULT` |
| `tests/api/cases/03_booking_public.py` | 0 adults + 1 child rejected; 11 adults rejected |
| `dg-tms-api/src/test/e2e/e2e_test.py` | Same two cases |

No database change is needed.

### 4.4 Verify

- Repeat section 3 on UAT: `booking-master` returns `SELECT_AT_LEAST_ONE_ADULT` and no booking is created.
- 1 adult + 0 children and 1 adult + 1 child still succeed.
- 11 adults is rejected.
- Agent sales behave as decided.

## 5. Follow-ups

- Check for existing child-only bookings: `booking_master` rows with 0 adults and at least 1 child.
- UAT serves a development build. Consider deploying the production configuration so UAT tests what is released.
- Remove the unpaid test bookings:

| Environment | Booking ID or phone number |
|---|---|
| UAT | `fabd3369ab0f4e73a250ce2a8a4715f8` (phone `01700000003`) |
| UAT | phone `01700000002` |
| Local | `33aa294181cf4dfeb3bf8f63399c5e9c` |
| Local | `c62dfe6e0686481c9c151f3142d5c96f` |

Manual reproductions may have added more.
