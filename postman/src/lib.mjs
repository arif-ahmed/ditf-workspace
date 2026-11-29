// Shared builders. Scripts are generated into every request, so the collections need no external code.

const HELPERS = `const CJS = require('crypto-js');
const v = k => pm.variables.get(k);
const save = (k, val) => pm.collectionVariables.set(k, val);
const KEY = CJS.enc.Utf8.parse(v('aesKey'));
const ECB = { mode: CJS.mode.ECB, padding: CJS.pad.Pkcs7 };
const encrypt = s => CJS.AES.encrypt(s, KEY, ECB).toString();
const decrypt = s => CJS.AES.decrypt(s, KEY, ECB).toString(CJS.enc.Utf8);
const uuid = () => pm.variables.replaceIn('{{$guid}}').replace(/-/g, '');
const digits = n => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
const now = () => Math.floor(Date.now() / 1000);
const ean13 = d => d + ((10 - [...d].reduce((t, c, i) => t + Number(c) * (i % 2 ? 3 : 1), 0) % 10) % 10);
const list = d => Array.isArray(d) ? d : (Object.values(d || {}).find(Array.isArray) || []);
`;

const lines = s => s.split('\n');
// Wrapped in a function: the sandbox already owns names such as `data`.
const script = (listen, code) => ({ listen, script: { type: 'text/javascript', exec: lines(`(() => {\n${code}\n})();`) } });

/**
 * body / query are JavaScript expression source, evaluated just before sending (use v('name') for variables).
 * enc: 'body' | 'query' encrypts body or query (query is then sent as requested_data).
 * expect: 'ok' | { error, status? } | { status }
 */
export function req(name, { method = 'GET', path, base = '{{adminUrl}}', token, query, body, enc, expect = 'ok', pre = '', test = '', followRedirects = true } = {}) {
  let url = path.startsWith('{{') ? path : `${base}/${path}`;
  const header = [];
  let before = pre ? pre + '\n' : '';
  if (token) header.push({ key: 'Authorization', value: `Token {{${token}}}` });
  if (query && enc === 'query') {
    before += `const q = ${query};\nconsole.log('request', JSON.stringify(q));\npm.variables.set('_query', encodeURIComponent(encrypt(JSON.stringify(q))));\n`;
    url += '?requested_data={{_query}}';
  } else if (query) {
    before += `const q = ${query};\npm.variables.set('_query', Object.entries(q).map(([k, x]) => k + '=' + encodeURIComponent(x)).join('&'));\n`;
    url += '?{{_query}}';
  }
  const request = { method, header, url };
  if (body) {
    before += `const b = ${body};\nconsole.log('request', JSON.stringify(b));\npm.variables.set('_body', ${enc === 'body' ? 'encrypt(JSON.stringify(b))' : 'JSON.stringify(b)'});\n`;
    header.push({ key: 'Content-Type', value: enc === 'body' ? 'text/plain' : 'application/json' });
    request.body = { mode: 'raw', raw: '{{_body}}' };
  }

  let after = `let res = null; try { res = pm.response.json(); } catch (e) {}
if (res && typeof res.data === 'string') {
  try { res.data = JSON.parse(decrypt(res.data)); } catch (e) { pm.test('response data decrypts', () => { throw new Error('cannot decrypt data: check aesKey'); }); }
}
const data = (res && res.data) || {};
if (res) console.log('response', JSON.stringify(res));
`;
  if (expect === 'ok') {
    after += `pm.test('succeeds', () => { pm.expect(pm.response.code).to.eql(200); pm.expect(res, 'JSON envelope').to.not.equal(null); pm.expect(res.success, JSON.stringify(res.error)).to.eql(1); });\n`;
  } else if (expect.error) {
    after += `pm.test(${JSON.stringify('refused: ' + expect.error)}, () => { pm.expect(pm.response.code).to.eql(${expect.status || 200}); pm.expect(res && res.error && res.error[0]).to.eql(${JSON.stringify(expect.error)}); });\n`;
  } else {
    after += `pm.test('HTTP ${expect.status}', () => pm.expect(pm.response.code).to.eql(${expect.status}));\n`;
  }
  after += test;

  const item = { name, event: [script('prerequest', HELPERS + before), script('test', HELPERS + after)], request };
  if (!followRedirects) item.protocolProfileBehavior = { followRedirects: false };
  item.meta = { method, path };
  return item;
}

/** Repeats the request every 2 s until doneExpr (JS, may use data) is true; fails after 30 tries. */
export function poll(name, opts, doneExpr, test = '') {
  return req(name, { ...opts, test: `const done = Boolean(${doneExpr});
const tries = Number(pm.collectionVariables.get('_tries') || 0) + 1;
if (!done && tries < 30) {
  save('_tries', tries);
  postman.setNextRequest(pm.info.requestName);
  setTimeout(() => {}, 2000);
} else {
  save('_tries', 0);
  pm.test('finished within 30 tries', () => pm.expect(done).to.eql(true));
}
${test}` });
}

/** Login request that stores <who>Token and <who>Id. phone is JavaScript expression source. */
export const login = (name, who, phone, { pin = "v('pin')", test = '', expect = 'ok' } = {}) =>
  req(name, {
    method: 'POST', path: 'verify-login-pin', body: `{ phone_number: ${phone}, login_pin: ${pin} }`, expect,
    test: expect === 'ok' ? `save('${who}Token', data.token); save('${who}Id', (data.booking_user_master || {}).id);
pm.test('token returned, PIN not echoed', () => { pm.expect(data.token).to.be.a('string'); pm.expect(pm.response.text()).to.not.include('login_pin'); });
${test}` : test,
  });

/** Creates a user of `role` with a fresh phone, then finds its id by phone. Stores <who>Phone and <who>Id. */
export const createUser = (who, label, role, token = 'adminToken') => [
  req(`${label}: create account`, {
    method: 'POST', path: 'save-users-details', token,
    pre: `save('${who}Phone', '17' + digits(8));`,
    body: `{ user_details: [{ first_name: ${JSON.stringify(label.split(' ')[0])}, last_name: ${JSON.stringify(label.split(' ').slice(1).join(' ') || 'Demo')}, dial_code: '+880', phone_number: v('${who}Phone'), ${role === 4 ? '' : "login_pin: v('pin'), "}user_role: ${role}, printer_type: 1 }] }`,
  }),
  req(`${label}: find account by phone`, {
    path: 'booking-user-master', token,
    query: `{ user_role: ${role}, search_keyword: v('${who}Phone'), skip: 0, limit: 10 }`,
    test: `const found = ((data.booking_user_master || {}).content || [])[0] || {};
save('${who}Id', found.id);
pm.test('found with that phone', () => pm.expect(found.phone_number).to.eql(v('${who}Phone')));`,
  }),
];

export const folder = (name, item) => ({ name, item: item.flat() });

const GUARD = `const local = u => /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?(\\/|$)/.test(u || '');
['publicUrl', 'adminUrl', 'mockCheckoutUrl'].forEach(k => {
  if (pm.environment.get(k) && !local(pm.environment.get(k))) {
    pm.variables.set(k, 'http://127.0.0.1:1/blocked-non-local');
    pm.test(k + ' must point to localhost', () => { throw new Error('refused: these collections change data and run against the local stack only'); });
  }
});
pm.request.headers.upsert({ key: 'RequestID', value: pm.variables.replaceIn('{{$guid}}').replace(/-/g, '') });`;

export function collection(name, { description, headers = {} }, folders) {
  const extra = Object.entries(headers).map(([k, x]) => `pm.request.headers.upsert({ key: '${k}', value: '${x}' });`).join('\n');
  return {
    info: { name, description, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    event: [script('prerequest', GUARD + '\n' + extra)],
    item: folders,
  };
}
