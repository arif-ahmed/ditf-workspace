import { req, poll, folder, collection, login } from './lib.mjs';

export const P = '{{publicUrl}}';
const pub = (name, o) => req(name, { base: P, ...o });

/** Booking body as the web portal sends it. */
export const booking = ({ who, adults = 1, children = 0, seats = 0, coupon = false, referral = false, couponCode, drop = 'Gulshan' }) => `(() => {
  const phone = '017' + digits(8);
  const c = { customer_phone_number: phone, customer_dial_code: '+88', customer_email: '${who}@example.com' };
  return {
    platform: 2, txn_amount: 1, booking_request_id: uuid(),
    trade_fair_ticket_booking_info: { total_adult_quantity: ${adults}, total_adult_amount: 0, total_child_quantity: ${children}, total_child_amount: 0, total_trade_fair_booking_amount: 0, ...c },
    bus_ticket_booking_info: { total_seat: ${seats}, total_bus_booking_amount: 0, pickup_point: 'DITF', drop_point: '${drop}', ...c },
    coupon_info: ${coupon ? "{ code: v('couponCode') }" : couponCode ? `{ code: '${couponCode}' }` : '{}'},
    merchant_info: { merchant_id: v('merchantId') },
    user_referral_code: ${referral ? "v('referralCode')" : "''"}
  };
})()`;

export const book = (title, who, opts = {}) => pub(title, {
  method: 'POST', path: 'booking-master', enc: 'body', body: booking({ who, ...opts }),
  test: `save('${who}Booking', data.booking_master_id);
if (data.booking_master_id) save('${who}Phone', JSON.parse(v('_plain')).trade_fair_ticket_booking_info.customer_phone_number);
pm.test('booking id returned', () => pm.expect(data.booking_master_id).to.be.a('string'));`,
});

const status = (title, who, check) => pub(title, { path: `booking-master/{{${who}Booking}}`, test: `const b = data.booking_master || {};
save('${who}Number', b.booking_number);
${check}` });

/** initiate-payment -> mock checkout Pay/Fail -> API callback. */
export const pay = (name, who, ok) => [
  pub(`${name} starts payment`, {
    method: 'POST', path: 'initiate-payment', enc: 'body', body: `{ booking_master_id: v('${who}Booking') }`,
    test: `save('txnId', String(data.webview_url || '').split('/pay/')[1]);
pm.test('checkout page returned', () => pm.expect(data.webview_url).to.include('/pay/'));`,
  }),
  req(`${name} presses ${ok ? 'Pay' : 'Fail'} on the mock checkout`, {
    path: `{{mockCheckoutUrl}}/done/{{txnId}}?ok=${ok ? 1 : 0}`, expect: { status: 302 }, followRedirects: false,
    test: `// newman on Node 20+ cannot resolve "localhost"
save('callbackUrl', String(pm.response.headers.get('Location')).replace('//localhost', '//127.0.0.1'));`,
  }),
  req(`${name} returns to the API callback`, {
    path: '{{callbackUrl}}', expect: { status: 302 }, followRedirects: false,
    test: ok ? `pm.test('redirected with paid status', () => pm.expect(pm.response.headers.get('Location')).to.include('txn_status=3'));`
      : `pm.test('redirected without paid status', () => pm.expect(pm.response.headers.get('Location')).to.not.include('txn_status=3'));`,
  }),
];

export const waitTicket = (name, who, info) => poll(`${name} waits on the status page for the ${info === 'bus_ticket_booking_info' ? 'bus' : 'fair'} ticket`, { base: P, path: `booking-master/{{${who}Booking}}` },
  `((data.booking_master || {}).${info} || {}).ticket_link`,
  `const b = data.booking_master || {};
save('${who}Number', b.booking_number);
if (done) { save('ticketLink', b.${info}.ticket_link); pm.test('paid', () => pm.expect(b.txn_status).to.eql(3)); }`);

const download = (name) => req(`${name} downloads the ticket PDF`, { path: '{{ticketLink}}', expect: { status: 200 },
  test: `pm.test('is a PDF', () => pm.expect(pm.response.text().slice(0, 4)).to.eql('%PDF'));` });

export const find = (title, phone, number, expect = 'ok', test = '') => pub(title, {
  method: 'POST', path: 'find-ticket', enc: 'body', expect, test,
  body: `{ phone_number: ${phone}, ticket_number: ${number}, payment_ref: ${number} }`,
});

export default {
  file: 'ditf-web-portal',
  inventory: ['GET booking-config', 'GET check-referral-code', 'GET check-coupon-code', 'POST booking-master', 'POST initiate-payment', 'GET booking-master/{id}', 'POST find-ticket'],
  collection: collection('DITF Web Portal', {
    description: 'Public booking site (:9096). Run folders top to bottom. Setup uses the back office to create this run\'s coupon and referral code.',
    headers: { version: '2' },
  }, [
    folder('00 Setup (back office, not part of the web portal)', [
      login('Setup: admin signs in', 'admin', "v('adminPhone')"),
      req('Setup: create a 10% coupon for this run', { method: 'POST', path: 'coupons', token: 'adminToken',
        pre: `save('couponCode', 'WEB' + digits(6));`,
        body: `{ code: v('couponCode'), description: 'Postman web demo', discount_type: 1, discount_value: 10, max_discount: 50, min_amount: 0, start_date: now() - 60, end_date: now() + 86400, is_active: true }` }),
      req('Setup: create an expired coupon', { method: 'POST', path: 'coupons', token: 'adminToken',
        pre: `save('expiredCoupon', 'EXP' + digits(6));`,
        body: `{ code: v('expiredCoupon'), discount_type: 1, discount_value: 10, start_date: now() - 7200, end_date: now() - 3600, is_active: true }` }),
      req('Setup: create a switched-off coupon', { method: 'POST', path: 'coupons', token: 'adminToken',
        pre: `save('offCoupon', 'OFF' + digits(6));`,
        body: `{ code: v('offCoupon'), discount_type: 1, discount_value: 10, is_active: false }` }),
      req('Setup: create a coupon with a high minimum', { method: 'POST', path: 'coupons', token: 'adminToken',
        pre: `save('minCoupon', 'MIN' + digits(6));`,
        body: `{ code: v('minCoupon'), discount_type: 1, discount_value: 10, min_amount: 100000, is_active: true }` }),
      req('Setup: create a referral partner', { method: 'POST', path: 'user-referral-codes', token: 'adminToken',
        body: `{ first_name: 'Rubel', last_name: 'Referrer', dial_code: '+880', phone_number: '017' + digits(8) }`,
        test: `save('referralId', data.id);` }),
      req('Setup: read the new referral code', { path: 'user-referral-codes', token: 'adminToken', query: `{ skip: 0, limit: 10000 }`,
        test: `const mine = list(data).find(r => (r.id || r._id) === v('referralId')) || {};
save('referralCode', mine.referral_code);
pm.test('referral code found', () => pm.expect(mine.referral_code).to.be.a('string'));` }),
    ]),
    folder('01 Nusrat - family visitor books fair tickets', [
      pub('Nusrat opens the booking page (prices and routes)', { path: 'booking-config', enc: 'query', query: `{ merchant_id: v('merchantId') }`,
        test: `const c = list(data.booking_configs)[0] || {};
save('adultPrice', c.adult_price); save('childPrice', c.child_price); save('busPrice', ((c.seat_price_matrix || {}).DITF || {}).Gulshan);
pm.test('prices shown, no gateway secrets', () => { pm.expect(c.adult_price).to.be.above(0); pm.expect(JSON.stringify(c)).to.not.include('client_secret_key'); });` }),
      pub('Nusrat mistypes a coupon', { path: 'check-coupon-code', query: `{ coupon_code: 'NOPE' + digits(4) }`, expect: { error: 'INVALID_COUPON_CODE' } }),
      pub('Nusrat applies the coupon', { path: 'check-coupon-code', query: `{ coupon_code: v('couponCode') }`,
        test: `pm.test('coupon valid', () => pm.expect(data.is_coupon_code_valid).to.eql(true));` }),
      pub('Nusrat enters an unknown referral code', { path: 'check-referral-code', query: `{ referral_code: '99999999' }`, expect: { status: 200 },
        test: `pm.test('not accepted', () => pm.expect(res.success !== 1 || data.is_referral_code_valid === false).to.eql(true));` }),
      pub('Nusrat enters a friend\'s referral code', { path: 'check-referral-code', query: `{ referral_code: v('referralCode') }` }),
      pub('Nusrat submits with no tickets', { method: 'POST', path: 'booking-master', enc: 'body', body: booking({ who: 'nusrat', adults: 0 }), expect: { error: 'SELECT_AT_LEAST_ONE_ADULT_OR_CHILD' } }),
      pub('Nusrat submits an unknown coupon', { method: 'POST', path: 'booking-master', enc: 'body', body: booking({ who: 'nusrat', couponCode: 'NOPE0000' }), expect: { error: 'INVALID_COUPON_CODE' } }),
      book('Nusrat books 2 adults and 1 child', 'nusrat', { adults: 2, children: 1, coupon: true, referral: true }),
      status('Nusrat sees the server price', 'nusrat', `const gross = 2 * Number(v('adultPrice')) + Number(v('childPrice'));
pm.test('server priced it with the coupon', () => pm.expect(b.txn_amount).to.be.closeTo(gross - Math.min(gross * 0.1, 50), 0.01));`),
      pay('Nusrat', 'nusrat', true),
      waitTicket('Nusrat', 'nusrat', 'trade_fair_ticket_booking_info'),
      download('Nusrat'),
      pub('Nusrat tries to pay twice', { method: 'POST', path: 'initiate-payment', enc: 'body', body: `{ booking_master_id: v('nusratBooking') }`, expect: { error: 'BOOKING_ALREADY_PAID' } }),
    ]),
    folder('02 Tanvir - fair ticket with bus seats', [
      book('Tanvir books 1 adult and 2 bus seats', 'tanvir', { seats: 2 }),
      status('Tanvir sees fair plus bus price', 'tanvir', `pm.test('price includes seats', () => pm.expect(b.txn_amount).to.be.closeTo(Number(v('adultPrice')) + 2 * Number(v('busPrice')), 0.01));`),
      pub('Tanvir picks the same pickup and drop', { method: 'POST', path: 'booking-master', enc: 'body', body: booking({ who: 'tanvir', seats: 1, drop: 'DITF' }), expect: { error: 'INVALID_BUS_ROUTE' } }),
      pay('Tanvir', 'tanvir', true),
      waitTicket('Tanvir', 'tanvir', 'trade_fair_ticket_booking_info'),
      download('Tanvir (fair)'),
      waitTicket('Tanvir', 'tanvir', 'bus_ticket_booking_info'),
      download('Tanvir (bus)'),
    ]),
    folder('03 Salma - payment fails, then succeeds', [
      book('Salma books 1 adult', 'salma'),
      pay('Salma', 'salma', false),
      status('Salma sees the payment failed', 'salma', `pm.test('not paid', () => pm.expect(b.txn_status).to.not.eql(3));`),
      pay('Salma (retry)', 'salma', true),
      waitTicket('Salma', 'salma', 'trade_fair_ticket_booking_info'),
    ]),
    folder('04 Imran - lost ticket', [
      book('Imran books 1 adult', 'imran'),
      status('Imran notes the ticket number', 'imran', `pm.test('has a ticket number', () => pm.expect(b.booking_number).to.be.ok);`),
      find('Imran searches before paying', "v('imranPhone')", "v('imranNumber')", { error: 'PAYMENT_NOT_COMPLETED' }),
      pay('Imran', 'imran', true),
      waitTicket('Imran', 'imran', 'trade_fair_ticket_booking_info'),
      find('Imran types a malformed phone', "'12345'", "v('imranNumber')", { error: 'INVALID_PHONE_NUMBER' }),
      find('Imran types the wrong phone', "'019' + digits(8)", "v('imranNumber')", { error: 'TICKET_NOT_FOUND' }),
      find('Imran finds the ticket', "v('imranPhone')", "v('imranNumber')", 'ok',
        `pm.test('same booking with a link', () => { pm.expect(data.booking_master_id).to.eql(v('imranBooking')); pm.expect(data.trade_fair_ticket_link).to.be.ok; });`),
      req('Setup: gate staff look up Imran\'s barcode', { path: 'booking-barcode-details', token: 'adminToken', query: `{ booking_master_id: v('imranBooking') }`,
        test: `save('imranBarcode', (list(data)[0] || {}).trade_fair_ticket_barcode);` }),
      req('Setup: Imran enters the fair (gate scan)', { path: 'scan-barcode', token: 'adminToken', enc: 'query', query: `{ barcode_string: ean13(v('imranBarcode')) }` }),
      find('Imran searches for the used ticket', "v('imranPhone')", "v('imranNumber')", { error: 'TICKET_ALREADY_USED' }),
    ]),
    folder('05 Farhana - mistakes and limits', [
      ...[['an expired', 'expiredCoupon'], ['a switched-off', 'offCoupon']].flatMap(([label, c]) => [
        pub(`Farhana checks ${label} coupon`, { path: 'check-coupon-code', query: `{ coupon_code: v('${c}') }`, expect: { error: 'INVALID_COUPON_CODE' } }),
        pub(`Farhana books with ${label} coupon`, { method: 'POST', path: 'booking-master', body: booking({ who: 'farhana', couponCode: `{{${c}}}` }), expect: { error: 'INVALID_COUPON_CODE' } }),
      ]),
      pub('Farhana books below the coupon minimum', { method: 'POST', path: 'booking-master', body: booking({ who: 'farhana', couponCode: '{{minCoupon}}' }), expect: { error: 'COUPON_MIN_AMOUNT_NOT_MET' } }),
      pub('Farhana enters a negative ticket count', { method: 'POST', path: 'booking-master', body: booking({ who: 'farhana', adults: -1, children: 2 }), expect: { error: 'INVALID_TICKET_QUANTITY' } }),
      pub('Farhana enters half a ticket', { method: 'POST', path: 'booking-master', body: booking({ who: 'farhana', adults: 1.5 }), expect: { error: 'INVALID_TICKET_QUANTITY' } }),
      pub('Farhana picks a bus stop that does not exist', { method: 'POST', path: 'booking-master', body: booking({ who: 'farhana', seats: 1, drop: 'Mars' }), expect: { error: 'INVALID_BUS_ROUTE' } }),
      pub('Farhana pays for a booking that does not exist', { method: 'POST', path: 'initiate-payment', body: `{ booking_master_id: 'no-such-booking' }`, expect: { status: 200 },
        test: `pm.test('refused', () => pm.expect(res.success).to.eql(0));` }),
    ]),
    folder('06 Guessing someone\'s ticket', [
      pub('Setup: choose an unknown phone and ticket number', { path: 'check-referral-code', query: `{ referral_code: '1' }`, expect: { status: 200 },
        pre: `save('guessPhone', '019' + digits(8)); save('guessTicket', '99' + digits(8));` }),
      ...[1, 2, 3, 4, 5].map((n) => find(`Stranger guesses a ticket (${n} of 5)`, "v('guessPhone')", "v('guessTicket')", { error: 'TICKET_NOT_FOUND' })),
      find('Stranger is blocked after five misses', "v('guessPhone')", "v('guessTicket')", { error: 'TOO_MANY_ATTEMPTS' }),
    ]),
    folder('07 Known gaps', [
      book('KNOWN: server accepts 11 adults although the page allows 10', 'farhana', { adults: 11 }),
      book('KNOWN: server accepts 9 bus seats above the configured limit', 'farhana', { seats: 9 }),
      book('KNOWN: server accepts a child with no adult', 'farhana', { adults: 0, children: 1 }),
    ]),
  ]),
};
