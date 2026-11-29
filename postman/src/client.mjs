import { req, poll, folder, collection, login, createUser, has, lockout } from './lib.mjs';

const FORBIDDEN = { status: 403 };
const as = (token) => (name, o) => req(name, { token, ...o });
const admin = as('adminToken'), staff = as('staffToken'), qr = as('qrstaffToken'), gen = as('generatorToken');
const msg = (m) => `pm.test('${m}', () => pm.expect(data.message).to.eql('${m}'));`;
const period = `{ start_date: now() - 86400 * 30, end_date: now() + 86400 }`;

const count = (title, coll, filter = '{}', dated = false) => admin(title, {
  method: 'POST', path: 'total-records',
  body: `{ collection_name: '${coll}', dropdown_filter: ${filter}, search_filter: {}, date_filter: ${dated ? "{ date_field_name: 'created_date', start_date: now() - 86400 * 30, end_date: now() + 86400 }" : '{}'} }`,
  test: `pm.test('count returned', () => pm.expect(data.total_count).to.be.a('number'));`,
});

const ROLES = [['staffNew', 'Mitu Office', 5, 'admin staff'], ['agent', 'Sumon Seller', 1, 'ticket agent'], ['qrscanner', 'Nasrin QrScan', 7, 'QR scanner'],
  ['scanner', 'Rahim Gate', 2, 'ticket scanner'], ['stallhand', 'Jannat Stallhand', 4, 'merchant staff'], ['genNew', 'Mehedi Batches', 8, 'ticket generator']];

const bookings = (who, title, query, expect = 'ok', test = '') => who(title, { path: 'booking-master', enc: 'query', query, expect, test });

/** Generate, poll, inspect, resume refusal, activate. */
const batchFlow = (who, name, token, ownerVar) => [
  who(`${name} starts a batch of 3 tickets`, { method: 'POST', path: 'user-ticket-generator', body: `{ user_id: v('${ownerVar}'), total_no_of_tickets: 3, ticket_type: 1 }`,
    test: `save('batchId', data.id); save('jobId', data.background_job_id);
${msg('USER_TICKET_GENERATOR_PROCESS_STARTED_SUCCESSFULLY')}` }),
  poll(`${name} waits for the batch to finish`, { path: 'background-job/{{jobId}}', token }, `(data.background_job || {}).status === 2`),
  who(`${name} lists batches`, { path: 'user-ticket-generator', query: `{ user_id: v('${ownerVar}'), skip: 0, limit: 10 }`, test: has('batchId') }),
  who(`${name} opens the batch`, { path: 'user-ticket-generator/{{batchId}}', test: `pm.test('inactive until activated', () => pm.expect(data.user_ticket_generator.is_active).to.eql(false));` }),
  who(`${name} loads the batch barcodes for printing`, { path: 'booking-barcode-details', query: `{ user_ticket_generator_id: v('batchId'), skip: 0, limit: 10 }`,
    test: `pm.test('3 barcodes', () => pm.expect(list(data)).to.have.lengthOf(3));` }),
  who(`${name} tries to resume a finished batch`, { method: 'POST', path: 'user-ticket-generator/{{batchId}}/resume', body: `{}`, expect: { error: 'TICKET_GENERATION_ALREADY_COMPLETED' } }),
  who(`${name} activates the batch`, { method: 'POST', path: 'user-ticket-status', body: `{ _id: v('batchId'), is_active: true }`, test: msg('USER_TICKET_GENERATOR_UPDATED_SUCCESSFULLY') }),
];

const coupon = (extra = '') => `{ ${extra}code: v('couponCode'), description: 'Winter offer', discount_type: 1, discount_value: 15, max_discount: 50, min_amount: 0, start_date: now() - 60, end_date: now() + 86400, is_active: true }`;

const BAD_COUPONS = [
  ['a code with a space', "code: 'FAIR 15', discount_type: 1, discount_value: 5", 'INVALID_COUPON_CODE_FORMAT'],
  ['no code', 'discount_type: 1, discount_value: 5', 'INVALID_COUPON_CODE_FORMAT'],
  ['an unknown discount type', "code: 'T3' + digits(6), discount_type: 3, discount_value: 5", 'INVALID_DISCOUNT_TYPE'],
  ['a zero discount', "code: 'T5' + digits(6), discount_type: 2, discount_value: 0", 'INVALID_DISCOUNT_VALUE'],
  ['a negative cap', "code: 'T6' + digits(6), discount_type: 1, discount_value: 5, max_discount: -1", 'INVALID_MAX_DISCOUNT'],
  ['a negative minimum', "code: 'T7' + digits(6), discount_type: 1, discount_value: 5, min_amount: -1", 'INVALID_MIN_AMOUNT'],
  ['an end date before the start', "code: 'T8' + digits(6), discount_type: 1, discount_value: 5, start_date: now(), end_date: now() - 60", 'INVALID_COUPON_DATES'],
];

export default {
  file: 'ditf-client-portal',
  inventory: ['POST verify-login-pin', 'GET booking-user-master/{id}', 'DELETE booking-user-master/{id}', 'GET booking-user-master', 'POST save-users-details', 'PUT save-users-details',
    'POST update-user-balance', 'GET user-transaction-ledger', 'GET booking-master', 'GET booking-barcode-details', 'POST total-records', 'POST total-adults-children',
    'POST manual-ticket-total-count', 'POST manual-ticket-scanned-count', 'POST total-generated-ticket', 'POST booking-agent-balance-count', 'POST referral-details',
    'POST user-referral-codes', 'GET user-referral-codes', 'GET coupons', 'POST coupons', 'PUT coupons', 'GET coupons/{id}', 'DELETE coupons/{id}',
    'POST merchant-stall-master', 'PUT merchant-stall-master', 'GET merchant-stall-master', 'GET merchant-stall-master/{id}', 'DELETE merchant-stall-master/{id}',
    'POST qr-codes-collector', 'GET qr-codes-collector', 'POST generate-qr-codes', 'GET staff-qr-generator', 'GET staff-qr-codes', 'PUT staff-qr-codes', 'GET staff-qr-scan-history',
    'POST user-ticket-generator', 'GET user-ticket-generator', 'GET user-ticket-generator/{id}', 'POST user-ticket-generator/{id}/resume', 'GET background-job/{id}', 'POST user-ticket-status'],
  collection: collection('DITF Client Portal', { description: 'Admin back office (:9097). Run folders top to bottom.' }, [
    folder('00 Setup - sign in and create this run\'s staff', [
      login('Arif (admin) signs in', 'admin', "v('adminPhone')"),
      createUser('staff', 'Sadia Officer', 5),
      createUser('qrstaff', 'Tasnim StallDesk', 6),
      createUser('generator', 'Shahidul Printer', 8),
      login('Sadia (admin staff) signs in', 'staff', "v('staffPhone')"),
      login('Tasnim (QR staff) signs in', 'qrstaff', "v('qrstaffPhone')"),
      login('Shahidul (ticket generator) signs in', 'generator', "v('generatorPhone')"),
    ]),
    folder('01 Admin - sign-in checks and session', [
      login('Wrong PIN is refused', 'bad', "v('staffPhone')", { pin: "'0000'", expect: { error: 'Login pin verification failed' } }),
      req('No token is refused', { path: 'booking-user-master', query: `{ user_role: 1 }`, expect: { status: 401 } }),
      admin('Admin reloads own session', { path: 'booking-user-master/{{adminId}}' , test: has('adminId') }),
    ]),
    folder('02 Admin - people', [
      ROLES.map(([who, name, role, label]) => [...createUser(who, name, role),
        admin(`Admin views the ${label} list`, { path: 'booking-user-master', query: `{ user_role: ${role}, search_keyword: v('${who}Phone'), skip: 0, limit: 10 }`, test: has(`${who}Id`) }),
        count(`Admin counts the ${label} list`, 'booking_user_master', `{ user_role: ${role} }`)]).flat(),
      admin('Admin adds a duplicate phone', { method: 'POST', path: 'save-users-details', body: `{ user_details: [{ first_name: 'Copy', dial_code: '+880', phone_number: v('agentPhone'), login_pin: v('pin'), user_role: 1 }] }`, expect: { error: 'PHONE_NUMBER_ALREADY_EXISTS' } }),
      admin('Admin opens an admin staff record', { path: 'booking-user-master/{{staffNewId}}' , test: has('staffNewId') }),
      admin('Admin edits that record', { method: 'PUT', path: 'save-users-details', body: `{ user_details: [{ id: v('staffNewId'), first_name: 'Mitu', last_name: 'Edited', dial_code: '+880', phone_number: v('staffNewPhone'), login_pin: v('pin'), user_role: 5 }] }`, test: msg('User Details Updated Successfully') }),
      admin('Admin deactivates that record', { method: 'DELETE', path: 'booking-user-master/{{staffNewId}}', test: msg('Booking user data deleted successfully') }),
      login('Deactivated user cannot sign in', 'gone', "v('staffNewPhone')", { expect: { error: 'Login pin verification failed' } }),
      admin('Admin cannot delete themself', { method: 'DELETE', path: 'booking-user-master/{{adminId}}', expect: FORBIDDEN }),
    ]),
    folder('03 Admin - agent wallet', [
      admin('Admin tops up Sumon with 500', { method: 'POST', path: 'update-user-balance', body: `{ user_id: v('agentId'), type: 1, amount: 500 }`, test: msg('User balance updated successfully') }),
      admin('Admin withdraws 100', { method: 'POST', path: 'update-user-balance', body: `{ user_id: v('agentId'), type: 2, amount: 100 }`, test: msg('User balance updated successfully') }),
      admin('Admin withdraws more than the balance', { method: 'POST', path: 'update-user-balance', body: `{ user_id: v('agentId'), type: 2, amount: 100000 }`, expect: { error: 'Insufficient balance.' } }),
      admin('Admin enters a zero amount', { method: 'POST', path: 'update-user-balance', body: `{ user_id: v('agentId'), type: 1, amount: 0 }`, expect: { error: 'Amount must be greater than 0.' } }),
      admin('Admin opens Sumon\'s ledger', { path: 'user-transaction-ledger', query: `{ user_id: v('agentId'), start_date: now() - 86400, end_date: now() + 86400 }`,
        test: `pm.test('top-up and withdrawal listed', () => pm.expect(list(data).map(r => r.amount)).to.have.members([500, 100]));` }),
      admin('Admin views agent balance totals', { method: 'POST', path: 'booking-agent-balance-count', body: period , test: `pm.test('figures returned', () => pm.expect(Object.keys(data)).to.not.be.empty);` }),
    ]),
    folder('04 Admin - coupons', [
      admin('Admin creates a coupon', { method: 'POST', path: 'coupons', pre: `save('couponCode', 'ADM' + digits(6));`, body: coupon(), test: `save('couponId', data.id);\n${msg('COUPON_SAVED_SUCCESSFULLY')}` }),
      admin('Admin repeats the same code', { method: 'POST', path: 'coupons', body: coupon(), expect: { error: 'COUPON_CODE_ALREADY_EXISTS' } }),
      admin('Admin enters a discount over 100%', { method: 'POST', path: 'coupons', body: `{ code: 'BIG' + digits(6), discount_type: 1, discount_value: 101 }`, expect: { error: 'INVALID_DISCOUNT_VALUE' } }),
      admin('Admin lists coupons', { path: 'coupons', query: `{ skip: 0, limit: 10, search_keyword: v('couponCode') }`, test: `pm.test('new coupon found', () => pm.expect(data.coupons.map(c => c.id)).to.include(v('couponId')));` }),
      admin('Admin opens the coupon', { path: 'coupons/{{couponId}}' , test: has('couponCode') }),
      admin('Admin edits the coupon', { method: 'PUT', path: 'coupons', body: coupon("id: v('couponId'), "), test: msg('COUPON_UPDATED_SUCCESSFULLY') }),
      admin('Admin switches the coupon off', { method: 'PUT', path: 'coupons', body: `{ id: v('couponId'), code: v('couponCode'), discount_type: 1, discount_value: 15, is_active: false }`, test: msg('COUPON_UPDATED_SUCCESSFULLY') }),
      admin('Admin deletes the coupon', { method: 'DELETE', path: 'coupons/{{couponId}}', test: msg('COUPON_DELETED_SUCCESSFULLY') }),
      admin('Admin opens the deleted coupon', { path: 'coupons/{{couponId}}', expect: { error: 'COUPON_NOT_FOUND' } }),
    ]),
    folder('05 Admin - referral partners', [
      admin('Admin adds a referral partner', { method: 'POST', path: 'user-referral-codes', body: `{ first_name: 'Rubel', last_name: 'Referrer', dial_code: '+880', phone_number: '17' + digits(8) }`, test: `save('referralId', data.id);` }),
      admin('Admin lists referral partners', { path: 'user-referral-codes', query: `{ skip: 0, limit: 10000 }`,
        test: `const mine = list(data).find(r => (r.id || r._id) === v('referralId')) || {};
save('referralCode', mine.referral_code);
pm.test('new partner listed', () => pm.expect(mine.referral_code).to.be.a('string'));` }),
      admin('Admin looks a partner up by code', { path: 'user-referral-codes', query: `{ user_referral_code: v('referralCode') }` , test: has('referralCode') }),
      count('Admin counts referral partners', 'user_referral_codes'),
      admin('Admin opens the leader board', { method: 'POST', path: 'referral-details', body: period }),
      bookings(admin, 'Admin views bookings for a new referral code (none yet)', `{ user_referral_code: v('referralCode'), skip: 0, limit: 10 }`, { error: 'Booking master data not found' }),
    ]),
    folder('06 Admin - merchant stalls and staff QR cards', [
      admin('Admin adds a stall', { method: 'POST', path: 'merchant-stall-master', body: `{ stall_name: 'Pitha Ghor', stall_number: 'PG-' + digits(5) }`, test: `save('stallId', data.merchant_stall_master_id);\n${msg('MERCHANT_STALL_MASTER_SAVED_SUCCESSFULLY')}` }),
      admin('Admin lists stalls', { path: 'merchant-stall-master', query: `{ skip: 0, limit: 10 }` , test: has('stallId') }),
      admin('Admin opens the stall', { path: 'merchant-stall-master/{{stallId}}' , test: has('stallId') }),
      admin('Admin renames the stall', { method: 'PUT', path: 'merchant-stall-master', body: `{ id: v('stallId'), stall_name: 'Pitha Ghor Deluxe' }`, test: msg('MERCHANT_STALL_MASTER_UPDATED_SUCCESSFULLY') }),
      count('Admin counts stalls', 'merchant_stall_master'),
      admin('Admin generates 2 staff QR cards', { method: 'POST', path: 'generate-qr-codes', body: `{ qr_label: 'Stall crew', qr_count: 2, scan_limit: 2 }`, test: `save('qrBatchId', data.id);` }),
      admin('Admin asks for 0 cards', { method: 'POST', path: 'generate-qr-codes', body: `{ qr_label: 'x', qr_count: 0, scan_limit: 2 }`, expect: { status: 400 } }),
      admin('Admin lists card batches', { path: 'staff-qr-generator', query: `{ skip: 0, limit: 10 }` , test: has('qrBatchId') }),
      admin('Admin views the cards of the batch', { path: 'staff-qr-codes', query: `{ staff_qr_generator_id: v('qrBatchId') }`,
        test: `const cards = list(data); save('cardId', (cards[0] || {}).id || (cards[0] || {})._id); save('card2Id', (cards[1] || {}).id || (cards[1] || {})._id);
pm.test('2 cards', () => pm.expect(cards).to.have.lengthOf(2));` }),
      count('Admin counts card batches', 'staff_qr_generator'),
      admin('Admin views a card\'s scan history', { path: 'staff-qr-scan-history', query: `{ staff_qr_codes_id: v('cardId'), user_id: v('adminId') }`, expect: { error: 'Staff qr scan history data not found' } }),
      count('Admin counts staff scans', 'staff_qr_scan_history'),
    ]),
    folder('07 Admin - bulk tickets', [
      batchFlow(admin, 'Admin', 'adminToken', 'generatorId'),
      admin('Admin views total generated tickets', { method: 'POST', path: 'total-generated-ticket', body: `{}` , test: `pm.test('figures returned', () => pm.expect(Object.keys(data)).to.not.be.empty);` }),
      bookings(admin, 'Admin lists the batch bookings', `{ user_ticket_generator_id: v('batchId'), skip: 0, limit: 10 }`, 'ok',
        `save('ticketBooking', (list(data)[0] || {}).id); save('ticketNumber', (list(data)[0] || {}).booking_number);`),
      count('Admin counts the batch barcodes', 'booking_barcode_details', `{ user_ticket_generator_id: v('batchId') }`),
    ]),
    folder('08 Admin - ticket search and dashboard', [
      bookings(admin, 'Admin searches a ticket by number', `{ booking_number: v('ticketNumber') }`, 'ok', has('ticketBooking')),
      admin('Admin views that ticket\'s barcode', { path: 'booking-barcode-details', query: `{ booking_master_id: v('ticketBooking') }` , test: has('ticketBooking') }),
      bookings(admin, 'Admin lists recent paid bookings', `{ txn_status: 3, skip: 0, limit: 10, start_date: now() - 86400 * 30, end_date: now() + 86400 }`, 'ok',
        `pm.test('only paid bookings', () => list(data).forEach(b => pm.expect(b.txn_status).to.eql(3)));`),
      count('Admin counts bookings', 'booking_master'),
      count('Admin counts paid bookings this month', 'booking_master', '{ txn_status: 3 }', true),
      count('Admin counts archived scans', 'archive_booking_barcode_details', '{}', true),
      admin('Dashboard: adults and children', { method: 'POST', path: 'total-adults-children', body: period , test: `pm.test('figures returned', () => pm.expect(Object.keys(data)).to.not.be.empty);` }),
      admin('Dashboard: adults and children before a date range is picked', { method: 'POST', path: 'total-adults-children', body: `{}`, expect: { error: 'BAD_REQUEST' } }),
      admin('Dashboard: manual ticket totals', { method: 'POST', path: 'manual-ticket-total-count', body: period , test: `pm.test('figures returned', () => pm.expect(Object.keys(data)).to.not.be.empty);` }),
      admin('Dashboard: manual tickets scanned', { method: 'POST', path: 'manual-ticket-scanned-count', body: `{}` , test: `pm.test('figures returned', () => pm.expect(Object.keys(data)).to.not.be.empty);` }),
    ]),
    folder('09 Admin staff (Sadia) - allowed and refused', [
      staff('Sadia views agents', { path: 'booking-user-master', query: `{ user_role: 1, search_keyword: v('agentPhone'), skip: 0, limit: 10 }` , test: has('agentId') }),
      createUser('staffAgent', 'Abdul NewAgent', 1, 'staffToken'),
      staff('Sadia reads coupons', { path: 'coupons', query: `{ skip: 0, limit: 5 }` }),
      staff('Sadia reads stalls', { path: 'merchant-stall-master', query: `{ skip: 0, limit: 5 }` , test: has('stallId') }),
      staff('Sadia reads the leader board', { method: 'POST', path: 'referral-details', body: period }),
      staff('Sadia cannot create an admin', { method: 'POST', path: 'save-users-details', body: `{ user_details: [{ first_name: 'No', dial_code: '+880', phone_number: '17' + digits(8), login_pin: v('pin'), user_role: 3 }] }`, expect: FORBIDDEN }),
      staff('Sadia cannot move money', { method: 'POST', path: 'update-user-balance', body: `{ user_id: v('agentId'), type: 1, amount: 5 }`, expect: FORBIDDEN }),
      staff('Sadia cannot create coupons', { method: 'POST', path: 'coupons', body: `{ code: 'NO' + digits(6), discount_type: 1, discount_value: 5 }`, expect: FORBIDDEN }),
      staff('Sadia cannot delete a stall', { method: 'DELETE', path: 'merchant-stall-master/{{stallId}}', expect: FORBIDDEN }),
    ]),
    folder('10 QR staff (Tasnim) - stalls and stall crew', [
      qr('Tasnim lists stalls', { path: 'merchant-stall-master', query: `{ skip: 0, limit: 10 }` , test: has('stallId') }),
      qr('Tasnim opens the stall', { path: 'merchant-stall-master/{{stallId}}' , test: has('stallId') }),
      qr('Tasnim adds a crew member', { method: 'POST', path: 'qr-codes-collector', body: `{ first_name: 'Kamal', last_name: 'Helper', dial_code: '+880', phone_number: '17' + digits(8), merchant_stall_master_id: v('stallId'), assigned_count: 1 }`, test: `save('collectorId', data.qr_codes_collector_id);` }),
      qr('Tasnim finds an unassigned card', { path: 'staff-qr-codes', query: `{ is_assigned: false, skip: 0, limit: 10 }` }),
      qr('Tasnim assigns a card to Kamal', { method: 'PUT', path: 'staff-qr-codes', body: `{ id: v('cardId'), is_assigned: true, qr_codes_collector_id: v('collectorId'), merchant_stall_master_id: v('stallId') }`, test: msg('Staff QR Code data updated successfully') }),
      qr('Tasnim views the stall crew', { path: 'qr-codes-collector', query: `{ merchant_stall_master_id: v('stallId') }`, test: `pm.test('Kamal listed', () => pm.expect(JSON.stringify(data)).to.include(v('collectorId')));` }),
      qr('Tasnim opens Kamal\'s page', { path: 'qr-codes-collector', query: `{ qr_codes_collector_id: v('collectorId') }` , test: has('collectorId') }),
      qr('Tasnim views card batches', { path: 'staff-qr-generator', query: `{ skip: 0, limit: 10 }` , test: has('qrBatchId') }),
      qr('Tasnim cannot create stalls', { method: 'POST', path: 'merchant-stall-master', body: `{ stall_name: 'No' }`, expect: FORBIDDEN }),
      qr('Tasnim cannot generate cards', { method: 'POST', path: 'generate-qr-codes', body: `{ qr_label: 'x', qr_count: 1, scan_limit: 1 }`, expect: FORBIDDEN }),
    ]),
    folder('11 Ticket generator (Shahidul)', [
      batchFlow(gen, 'Shahidul', 'generatorToken', 'generatorId'),
      gen('Shahidul opens the leader board', { method: 'POST', path: 'referral-details', body: period }),
      gen('Shahidul cannot list users', { path: 'booking-user-master', query: `{ user_role: 8 }`, expect: FORBIDDEN }),
      gen('KNOWN: bulk ticket page shows a total this role cannot load', { method: 'POST', path: 'total-generated-ticket', body: `{}`, expect: FORBIDDEN }),
    ]),
    folder('12 Admin - mistakes and limits', [
      BAD_COUPONS.map(([label, body, error]) => admin(`Admin saves a coupon with ${label}`, { method: 'POST', path: 'coupons', body: `{ ${body} }`, expect: { error } })),
      admin('Admin edits a coupon that does not exist', { method: 'PUT', path: 'coupons', body: `{ id: 'nope', code: 'ZZ' + digits(6), discount_type: 1, discount_value: 5 }`, expect: { error: 'COUPON_NOT_FOUND' } }),
      admin('Admin orders a batch of 0 tickets', { method: 'POST', path: 'user-ticket-generator', body: `{ user_id: v('generatorId'), total_no_of_tickets: 0, ticket_type: 1 }`, expect: { error: 'INVALID_TICKET_QUANTITY' } }),
      admin('Admin orders more than 100000 tickets', { method: 'POST', path: 'user-ticket-generator', body: `{ user_id: v('generatorId'), total_no_of_tickets: 100001, ticket_type: 1 }`, expect: { error: 'INVALID_TICKET_QUANTITY' } }),
      admin('Admin picks an unknown ticket type', { method: 'POST', path: 'user-ticket-generator', body: `{ user_id: v('generatorId'), total_no_of_tickets: 3, ticket_type: 7 }`, expect: { error: 'INVALID_TICKET_TYPE' } }),
      admin('Admin starts a large batch', { method: 'POST', path: 'user-ticket-generator', body: `{ user_id: v('generatorId'), total_no_of_tickets: 5000, ticket_type: 2 }`, test: `save('batchId', data.id); save('jobId', data.background_job_id);` }),
      admin('Admin activates it while it is still generating', { method: 'POST', path: 'user-ticket-status', body: `{ _id: v('batchId'), is_active: true }`, expect: { error: 'TICKET_GENERATION_IN_PROGRESS' } }),
      poll('Admin waits for the large batch', { path: 'background-job/{{jobId}}', token: 'adminToken' }, `(data.background_job || {}).status === 2`),
      admin('Admin activates the large batch', { method: 'POST', path: 'user-ticket-status', body: `{ _id: v('batchId'), is_active: true }`, test: msg('USER_TICKET_GENERATOR_UPDATED_SUCCESSFULLY') }),
      admin('Admin deactivates the batch', { method: 'POST', path: 'user-ticket-status', body: `{ _id: v('batchId'), is_active: false }`, test: msg('USER_TICKET_GENERATOR_UPDATED_SUCCESSFULLY') }),
      admin('Admin sees the batch is inactive', { path: 'user-ticket-generator/{{batchId}}', test: `pm.test('inactive', () => pm.expect(data.user_ticket_generator.is_active).to.eql(false));` }),
      admin('Admin changes a batch that does not exist', { method: 'POST', path: 'user-ticket-status', body: `{ _id: 'nope', is_active: true }`, expect: { error: 'USER_TICKET_GENERATOR_NOT_FOUND' } }),
      admin('Admin adds a second crew member', { method: 'POST', path: 'qr-codes-collector', body: `{ first_name: 'Liton', last_name: 'Second', dial_code: '+880', phone_number: '17' + digits(8), merchant_stall_master_id: v('stallId'), assigned_count: 1 }`, test: `save('collector2Id', data.qr_codes_collector_id);` }),
      admin('Admin gives Liton a card Kamal already holds', { method: 'PUT', path: 'staff-qr-codes', body: `{ id: v('cardId'), is_assigned: true, qr_codes_collector_id: v('collector2Id'), merchant_stall_master_id: v('stallId') }`, expect: { error: 'STAFF_QR_CODE_ALREADY_ASSIGNED' } }),
      req('A tampered sign-in token is refused', { path: 'booking-user-master', token: 'tamperedToken', query: `{ user_role: 1 }`, expect: { status: 401 }, pre: `save('tamperedToken', String(v('adminToken')).slice(0, -3) + 'xyz');` }),
      createUser('locked', 'Babul Forgetful', 5),
      lockout('Babul', 'locked'),
    ]),
    folder('13 Admin - clean up the demo stall', [
      admin('Admin deletes the stall', { method: 'DELETE', path: 'merchant-stall-master/{{stallId}}', test: msg('MERCHANT_STALL_MASTER_DELETED_SUCCESSFULLY') }),
    ]),
  ]),
};
