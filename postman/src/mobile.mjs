import { req, poll, folder, collection, login, createUser, has, lockout } from './lib.mjs';
import { book, pay, waitTicket, find } from './web.mjs';

const as = (token) => (name, o) => req(name, { token, ...o });
const admin = as('adminToken'), karim = as('karimToken'), broke = as('brokeToken'), rahim = as('rahimToken'), qrs = as('qrsToken');
const today = `{ date_field_name: 'created_date', start_date: now() - 86400, end_date: now() + 86400 }`;

/** Sale body as booking_calculator.dart builds it. */
const sale = (channel, adults = 1, children = 0, ref = '') => `(() => {
  const phone = '1811' + digits(6);
  const c = { customer_phone_number: phone, customer_dial_code: '+880', customer_email: '' };
  return {
    platform: 3, ...c, txn_status: 3, payment_channel: ${channel}, txn_ref_no: '${ref}', booking_request_id: uuid(), booked_by: v('karimId'),
    trade_fair_ticket_booking_info: { total_adult_quantity: ${adults}, total_child_quantity: ${children}, total_adult_amount: 0, total_child_amount: 0, total_trade_fair_booking_amount: 0, ...c },
    bus_ticket_booking_info: { total_seat: 0, total_bus_booking_amount: 0, pickup_point: 'DITF', drop_point: 'Gulshan' },
    coupon_info: {}, txn_amount: 1, merchant_info: { merchant_id: v('merchantId') }
  };
})()`;

const sell = (who, title, key, channel, adults, children, ref) => [
  who(title, { method: 'POST', path: 'booking-master', enc: 'body', body: sale(channel, adults, children, ref),
    test: `save('${key}Booking', data.booking_master_id); save('${key}RequestId', JSON.parse(v('_plain')).booking_request_id);
pm.test('sold, new balance returned', () => { pm.expect(data.booking_master_id).to.be.a('string'); pm.expect(data.balance).to.be.a('number'); });` }),
  who(`Karim opens the receipt (${key})`, { path: 'booking-master/{{' + key + 'Booking}}', query: `{ booking_master_id: v('${key}Booking') }`,
    test: `save('${key}Number', (data.booking_master || {}).booking_number);
pm.test('paid, sold in the app', () => { pm.expect(data.booking_master.txn_status).to.eql(3); pm.expect(data.booking_master.platform).to.eql(3); });` }),
  who(`Karim loads the receipt barcode (${key})`, { path: 'booking-barcode-details', query: `{ booking_master_id: v('${key}Booking') }`,
    test: `const t = list(data)[0] || {};
save('${key}Barcode', t.trade_fair_ticket_barcode); save('${key}Qr', t.booking_qr_string);
pm.test('barcode and QR present', () => { pm.expect(t.trade_fair_ticket_barcode).to.be.ok; pm.expect(t.booking_qr_string).to.be.ok; });` }),
];

/** Gate journey: lookup, scan, rescan, staff card, history, counts. */
const gate = (who, name, key) => [
  who(`${name} scans the ticket`, { path: 'scan-barcode', enc: 'query', query: `{ barcode_string: ean13(v('${key}Barcode')), scanned_by: v('${name === 'Rahim' ? 'rahim' : 'qrs'}Id') }`,
    test: `pm.test('admitted', () => pm.expect(data.booking_master_id).to.eql(v('${key}Booking')));` }),
  who(`${name} scans the same ticket again`, { path: 'scan-barcode', enc: 'query', query: `{ barcode_string: ean13(v('${key}Barcode')) }`, expect: { error: 'Ticket already used' } }),
  who(`${name} looks up when it was used`, { path: 'booking-barcode-details', query: `{ trade_fair_ticket_barcode: v('${key}Barcode') }`,
    test: `pm.test('scan time recorded', () => pm.expect(list(data)[0].trade_fair_ticket_barcode_scanned_date).to.be.above(0));` }),
  who(`${name} opens the admitted booking`, { path: 'booking-master/{{' + key + 'Booking}}', query: `{ booking_master_id: v('${key}Booking') }`, test: has(`${key}Booking`) }),
  who(`${name} scans an invalid barcode`, { path: 'scan-barcode', enc: 'query', query: `{ barcode_string: '2999999999999' }`, expect: { status: 200 },
    test: `pm.test('refused', () => pm.expect(res.success).to.eql(0));` }),
  who(`${name} scans a staff card`, { method: 'POST', path: 'scan-staff-qrcode', body: `{ staff_qrcode_string: v('cardString'), scanned_by: v('${name === 'Rahim' ? 'rahim' : 'qrs'}Id') }`,
    test: `pm.test('scan counted', () => pm.expect(data.remaining_limit).to.be.a('number'));` }),
  who(`${name} sees whose card it is`, { path: 'qr-codes-collector/{{collectorId}}', test: has('collectorId') }),
  who(`${name} opens scan history`, { path: 'booking-barcode-details', query: `{ scanned_by: v('${name === 'Rahim' ? 'rahim' : 'qrs'}Id'), skip: 0, limit: 10 }`, test: has(`${key}Booking`) }),
  who(`${name} loads the history bookings`, { path: 'booking-master', enc: 'query', query: `{ id_filter: [v('${key}Booking')] }`,
    test: `pm.test('that booking', () => pm.expect(list(data)[0].id).to.eql(v('${key}Booking')));` }),
  who(`${name} checks today's scanned count`, { method: 'POST', path: 'total-records', body: `{ collection_name: 'booking_barcode_details', dropdown_filter: { trade_fair_ticket_barcode_valid: true, scanned_by: v('${name === 'Rahim' ? 'rahim' : 'qrs'}Id') }, search_filter: {}, date_filter: ${today} }`,
    test: `pm.test('counted', () => pm.expect(data.total_count).to.be.at.least(1));` }),
  who(`${name} checks today's adults and children`, { method: 'POST', path: 'total-adults-children', body: `{ start_date: now() - 86400, end_date: now() + 86400, scanned_by: v('${name === 'Rahim' ? 'rahim' : 'qrs'}Id') }`, test: `pm.test('counts returned', () => pm.expect(data.booking_master_data).to.be.an('object'));` }),
];

const printer = as('printerToken');
const readBarcode = (title, variable, booking, field = 'trade_fair_ticket_barcode') =>
  admin(title, { path: 'booking-barcode-details', query: `{ booking_master_id: v('${booking}') }`, test: `save('${variable}', (list(data)[0] || {}).${field});` });
const refusedScan = (title, variable, error) => rahim(title, { path: 'scan-barcode', enc: 'query', query: `{ barcode_string: v('${variable}') }`, expect: { error } });
const cardScan = (title, variable, test) =>
  rahim(title, { method: 'POST', path: 'scan-staff-qrcode', body: `{ staff_qrcode_string: v('${variable}'), scanned_by: v('rahimId') }`, test });

export default {
  file: 'ditf-mobile-app',
  inventory: ['POST verify-login-pin', 'GET booking-user-master/{id}', 'GET booking-config', 'POST booking-master', 'GET booking-master/{id}', 'GET booking-master',
    'GET booking-barcode-details', 'GET scan-barcode', 'POST scan-qr', 'POST scan-staff-qrcode', 'GET qr-codes-collector/{id}', 'POST total-records', 'POST total-adults-children', 'GET user-transaction-ledger'],
  collection: collection('DITF Mobile App', { description: 'Agent and gate-staff app (:9097). Run folders top to bottom. Setup uses the back office to create this run\'s people and staff card.', headers: { version: '2' } }, [
    folder('00 Setup (back office, not part of the app)', [
      login('Setup: admin signs in', 'admin', "v('adminPhone')"),
      createUser('karim', 'Karim Agent', 1),
      createUser('broke', 'Rubel EmptyWallet', 1),
      createUser('rahim', 'Rahim Scanner', 2),
      createUser('qrs', 'Nusrat QrScanner', 7),
      admin('Setup: top up Karim with 5000', { method: 'POST', path: 'update-user-balance', body: `{ user_id: v('karimId'), type: 1, amount: 5000 }` }),
      admin('Setup: add a stall', { method: 'POST', path: 'merchant-stall-master', body: `{ stall_name: 'Cha Corner', stall_number: 'CC-' + digits(5) }`, test: `save('stallId', data.merchant_stall_master_id);` }),
      admin('Setup: add a stall crew member', { method: 'POST', path: 'qr-codes-collector', body: `{ first_name: 'Kamal', last_name: 'Helper', dial_code: '+880', phone_number: '17' + digits(8), merchant_stall_master_id: v('stallId'), assigned_count: 1 }`, test: `save('collectorId', data.qr_codes_collector_id);` }),
      admin('Setup: generate a staff card', { method: 'POST', path: 'generate-qr-codes', body: `{ qr_label: 'Mobile demo', qr_count: 1, scan_limit: 5 }`, test: `save('qrBatchId', data.id);` }),
      admin('Setup: read the card', { path: 'staff-qr-codes', query: `{ staff_qr_generator_id: v('qrBatchId') }`,
        test: `const c = list(data)[0] || {}; save('cardId', c.id || c._id); save('cardString', c.staff_qr_string);
pm.test('card string present', () => pm.expect(c.staff_qr_string).to.be.ok);` }),
      admin('Setup: assign the card', { method: 'PUT', path: 'staff-qr-codes', body: `{ id: v('cardId'), is_assigned: true, qr_codes_collector_id: v('collectorId'), merchant_stall_master_id: v('stallId') }` }),
    ]),
    folder('01 Karim - ticket agent', [
      login('Karim mistypes the PIN', 'bad', "v('karimPhone')", { pin: "'0000'", expect: { error: 'Login pin verification failed' } }),
      login('Karim signs in', 'karim', "v('karimPhone')"),
      karim('Karim sees balance on the home screen', { path: 'booking-user-master/{{karimId}}', query: `{ user_id: v('karimId') }`,
        test: `pm.test('balance 5000', () => pm.expect(data.booking_user_master.balance).to.eql(5000));` }),
      karim('Karim opens the sale screen (prices)', { path: 'booking-config', enc: 'query', query: `{ merchant_id: v('merchantId') }`,
        test: `pm.test('prices', () => pm.expect(list(data.booking_configs)[0].adult_price).to.be.above(0));` }),
      sell(karim, 'Karim sells 2 adults for cash', 'cash', 1, 2, 0),
      sell(karim, 'Karim sells 1 adult and 1 child paid online', 'online', 2, 1, 1, 'BKS12345'),
      karim('Karim opens booking history', { path: 'booking-master', enc: 'query', query: `{ booking_number: '', booked_by: v('karimId'), skip: 0, limit: 10 }`,
        test: `pm.test('only own sales', () => list(data).forEach(b => pm.expect(b.booked_by).to.eql(v('karimId'))));` }),
      karim('Karim searches history by booking number', { path: 'booking-master', enc: 'query', query: `{ booking_number: v('cashNumber'), booked_by: v('karimId'), skip: 0, limit: 10 }`, test: has('cashBooking') }),
      karim('Karim opens transaction history', { path: 'user-transaction-ledger', query: `{ user_id: v('karimId') }`,
        test: `pm.test('top-up and two sales', () => pm.expect(list(data)).to.have.lengthOf(3));` }),
      karim('Karim cannot admit visitors', { path: 'scan-barcode', enc: 'query', query: `{ barcode_string: ean13(v('cashBarcode')) }`, expect: { status: 403 } }),
    ]),
    folder('02 Rubel - agent with no balance', [
      login('Rubel signs in', 'broke', "v('brokePhone')"),
      broke('Rubel cannot sell without balance', { method: 'POST', path: 'booking-master', enc: 'body', body: sale(1).replace("v('karimId')", "v('brokeId')"), expect: { error: 'Insufficient balance.' } }),
    ]),
    folder('03 Rahim - ticket scanner', [
      login('Rahim signs in', 'rahim', "v('rahimPhone')"),
      rahim('Rahim loads profile', { path: 'booking-user-master/{{rahimId}}', query: `{ user_id: v('rahimId') }`, test: has('rahimId') }),
      rahim('Rahim checks the barcode before scanning', { path: 'booking-barcode-details', query: `{ trade_fair_ticket_barcode: v('cashBarcode') }` }),
      gate(rahim, 'Rahim', 'cash'),
      rahim('Rahim cannot sell tickets', { method: 'POST', path: 'booking-master', enc: 'body', body: sale(1), expect: { status: 403 } }),
    ]),
    folder('04 Nusrat - QR scanner', [
      login('Nusrat signs in', 'qrs', "v('qrsPhone')"),
      qrs('Nusrat scans the receipt QR', { method: 'POST', path: 'scan-qr', body: `{ qrcode_string: v('onlineQr') }`,
        test: `pm.test('finds the booking', () => pm.expect(data.booking_master_id).to.eql(v('onlineBooking')));` }),
      qrs('Nusrat scans an unknown QR', { method: 'POST', path: 'scan-qr', body: `{ qrcode_string: 'not-a-ticket' }`, expect: { error: 'Invalid QR code.' } }),
      gate(qrs, 'Nusrat', 'online'),
    ]),
    folder('05 One ticket across apps - bought on the web, scanned at the gate', [
      book('Visitor Shirin books on the web', 'shirin', { adults: 2 }),
      pay('Shirin', 'shirin', true),
      waitTicket('Shirin', 'shirin', 'trade_fair_ticket_booking_info'),
      readBarcode('Setup: read the printed barcode of Shirin', 'shirinBarcode', 'shirinBooking'),
      rahim('Rahim admits Shirin at the gate', { path: 'scan-barcode', enc: 'query', query: `{ barcode_string: v('shirinBarcode') }`, test: has('shirinBooking') }),
      find('Shirin searches the web for the used ticket', "v('shirinPhone')", "v('shirinNumber')", { error: 'TICKET_ALREADY_USED' }),
    ]),
    folder('06 Gate - tickets that must be refused', [
      book('Visitor Dipu books but never pays', 'dipu'),
      readBarcode('Setup: read the barcode of Dipu', 'unpaidBarcode', 'dipuBooking'),
      refusedScan('Rahim scans an unpaid ticket', 'unpaidBarcode', 'Ticket not paid'),
      admin('Setup: print a ticket batch but leave it inactive', { method: 'POST', path: 'user-ticket-generator', body: `{ user_id: v('adminId'), total_no_of_tickets: 1, ticket_type: 1 }`, test: `save('batchId', data.id); save('jobId', data.background_job_id);` }),
      poll('Setup: wait for the batch', { path: 'background-job/{{jobId}}', token: 'adminToken' }, `(data.background_job || {}).status === 2`),
      admin('Setup: read the batch barcode', { path: 'booking-barcode-details', query: `{ user_ticket_generator_id: v('batchId') }`, test: `save('inactiveBarcode', (list(data)[0] || {}).trade_fair_ticket_barcode);` }),
      refusedScan('Rahim scans an inactive batch ticket', 'inactiveBarcode', 'Ticket not activated'),
      book('Visitor Mitali books with a bus seat', 'mitali', { seats: 1 }),
      pay('Mitali', 'mitali', true),
      readBarcode('Setup: read the bus barcode of Mitali', 'busBarcode', 'mitaliBooking', 'bus_ticket_barcode'),
      rahim('Rahim looks up a bus ticket', { path: 'booking-barcode-details', query: `{ bus_ticket_barcode: v('busBarcode') }`, test: has('mitaliBooking') }),
      refusedScan('Rahim tries to admit with the bus ticket', 'busBarcode', 'Invalid barcode string'),
    ]),
    folder('07 Sale and card limits', [
      karim('The phone of Karim sends the same sale twice', { method: 'POST', path: 'booking-master', body: sale(1).replace('uuid()', "v('cashRequestId')"), expect: { error: 'Booking request id already exists' } }),
      admin('Setup: generate a card good for one scan a day', { method: 'POST', path: 'generate-qr-codes', body: `{ qr_label: 'One scan', qr_count: 1, scan_limit: 1 }`, test: `save('qrBatchId', data.id);` }),
      admin('Setup: read the one-scan card', { path: 'staff-qr-codes', query: `{ staff_qr_generator_id: v('qrBatchId') }`, test: `save('oneScanCard', (list(data)[0] || {}).staff_qr_string);` }),
      cardScan('Rahim scans the card the first time', 'oneScanCard', `pm.test('none left', () => pm.expect(data.remaining_limit).to.eql(0));`),
      cardScan('Rahim scans the card past its daily limit', 'oneScanCard', `pm.test('limit reached', () => pm.expect(data.message).to.eql('Maximum scan limit for today reached.'));`),
      rahim('Rahim scans an unknown card', { method: 'POST', path: 'scan-staff-qrcode', body: `{ staff_qrcode_string: 'not-a-card', scanned_by: v('rahimId') }`, expect: { error: 'Invalid QR code.' } }),
    ]),
    folder('08 Accounts that must not work', [
      createUser('former', 'Former Agent', 1),
      admin('Setup: admin deactivates the former agent', { method: 'DELETE', path: 'booking-user-master/{{formerId}}' }),
      login('Deactivated agent cannot sign in', 'former', "v('formerPhone')", { expect: { error: 'Login pin verification failed' } }),
      createUser('printer', 'Ratan Printer', 8),
      login('Ratan (a role with no app screens) signs in', 'printer', "v('printerPhone')"),
      printer('Ratan cannot sell', { method: 'POST', path: 'booking-master', body: sale(1), expect: { status: 403 } }),
      printer('Ratan cannot scan', { path: 'scan-barcode', enc: 'query', query: `{ barcode_string: v('cashBarcode') }`, expect: { status: 403 } }),
      createUser('forgetful', 'Babul Forgetful', 1),
      lockout('Babul', 'forgetful'),
    ]),
  ]),
};
