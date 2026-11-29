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

// Turns a source expression into the readable JSON a tester sees; run-time values become {{variables}}.
const NOW = 1e15;
const render = (expr) => new Function('v', 'uuid', 'digits', 'now', 'ean13', `return (${expr});`)(
  k => `{{${k}}}`, () => '{{uuid}}', n => `{{random${n}}}`, () => NOW,
  x => x.replace(/^\{\{(\w+)\}\}$/, '{{ean13:$1}}'));
const template = (value, indent) => JSON.stringify(value, (k, x) => (typeof x === 'number' && x > NOW / 2 ? `__now${x - NOW}__` : x), indent)
  .replace(/"__now(-?\d+)__"/g, (m, d) => `{{now${d === '0' ? '' : (d > 0 ? '+' : '') + d}}}`);

/**
 * body / query are JavaScript expression source, rendered at build time into the request's Body tab / URL.
 * The collection scripts encrypt what the API expects encrypted (booking-config, scan-barcode etc. via requested_data).
 * enc: 'query' sends the query as one requested_data JSON parameter.
 * expect: 'ok' | { error, status? } | { status }
 */
export function req(name, { method = 'GET', path, base = '{{adminUrl}}', token, query, body, enc, expect = 'ok', pre = '', test = '', followRedirects = true } = {}) {
  let url = path.startsWith('{{') ? path : `${base}/${path}`;
  const header = [];
  if (token) header.push({ key: 'Authorization', value: `Token {{${token}}}` });
  if (query && enc === 'query') url += `?requested_data=${template(render(query))}`;
  else if (query) url += '?' + Object.entries(render(query)).map(([k, x]) => `${k}=${typeof x === 'number' && x > NOW / 2 ? JSON.parse(template([x]).replace(/\{\{[^}]+\}\}/, m => `"${m}"`))[0] : x}`).join('&');
  const request = { method, header, url };
  if (body) {
    header.push({ key: 'Content-Type', value: 'application/json' });
    request.body = { mode: 'raw', raw: template(render(body), 2), options: { raw: { language: 'json' } } };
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

  const item = { name, event: [script('test', HELPERS + after)], request };
  if (pre) item.event.unshift(script('prerequest', HELPERS + pre));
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

/** Assertion: the reply mentions the value held in `variable`. */
export const has = (variable) => `pm.test('reply contains ${variable}', () => { pm.expect(v('${variable}')).to.be.ok; pm.expect(JSON.stringify(data)).to.include(v('${variable}')); });`;

/** Six wrong PINs on a throwaway account, then the right one: the account is locked. */
export const lockout = (label, who) => [
  ...[1, 2, 3, 4, 5].map((n) => login(`${label} guesses a wrong PIN (${n} of 5)`, 'locked', `v('${who}Phone')`, { pin: "'0000'", expect: { error: 'Login pin verification failed' } })),
  login(`${label} is locked out even with the right PIN`, 'locked', `v('${who}Phone')`, { expect: { error: 'TOO_MANY_ATTEMPTS' } }),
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

// Runs before every request, including ones a tester adds by hand.
const PREPARE = `const body = (pm.request.body && pm.request.body.mode === 'raw' && pm.request.body.raw) || '';
const used = (pm.request.url.toString() + body).match(/\\{\\{[^{}]+\\}\\}/g) || [];
used.map(t => t.slice(2, -2)).forEach(name => {
  let m;
  if (name === 'uuid') pm.variables.set(name, uuid());
  else if ((m = name.match(/^random(\\d+)$/))) pm.variables.set(name, digits(Number(m[1])));
  else if ((m = name.match(/^now([+-]\\d+)?$/))) pm.variables.set(name, String(now() + Number(m[1] || 0)));
  else if ((m = name.match(/^ean13:(\\w+)$/))) pm.variables.set(name, ean13(String(v(m[1]))));
});

pm.variables.set('_plain', '');
const readable = (text, where) => {
  try { const o = JSON.parse(text); pm.variables.set('_plain', JSON.stringify(o)); console.log('request', text); return true; }
  catch (e) { pm.test(where + ' is valid JSON', () => { throw new Error(e.message); }); return false; }
};
const target = pm.variables.replaceIn(pm.request.url.toString());
if (pm.request.method === 'POST' && /\\/(booking-master|initiate-payment|find-ticket)(\\?|$)/.test(target)) {
  const text = pm.variables.replaceIn(body).trim();
  if (text.startsWith('{') && readable(text, 'Body')) {
    pm.request.body.update({ mode: 'raw', raw: encrypt(JSON.stringify(JSON.parse(text))) });
    pm.request.headers.upsert({ key: 'Content-Type', value: 'text/plain' });
  }
}
const param = pm.request.url.query.all().find(q => q.key === 'requested_data');
if (param) {
  const text = pm.variables.replaceIn(String(param.value)).trim();
  if (text.startsWith('{') && readable(text, 'requested_data')) param.value = encodeURIComponent(encrypt(JSON.stringify(JSON.parse(text))));
}`;

// Runs after every request: decrypts the reply and shows both sides in the Visualize tab.
// Handlebars escapes the values, so response text cannot inject markup.
const SHOW = `let res = null; try { res = pm.response.json(); } catch (e) {}
if (res && typeof res.data === 'string') { try { res.data = JSON.parse(decrypt(res.data)); } catch (e) {} }
const pretty = text => { try { return JSON.stringify(JSON.parse(text), null, 2); } catch (e) { return text; } };
const sent = v('_plain') || pm.variables.replaceIn((pm.request.body && pm.request.body.raw) || '');
pm.visualizer.set('<style>body{font-family:sans-serif}pre{background:#f4f4f4;color:#111;padding:8px;white-space:pre-wrap;word-break:break-word}</style>'
  + '<h3>Response {{status}}</h3><pre>{{response}}</pre><h3>Request sent</h3><p>{{target}}</p><pre>{{request}}</pre>', {
  status: pm.response.code,
  response: res ? JSON.stringify(res, null, 2) : '(not JSON, see the Body tab)',
  target: pm.request.method + ' ' + pm.variables.replaceIn(pm.request.url.toString()).split('?')[0],
  request: sent ? pretty(sent) : '(no body: see the Params tab)',
});`;

export function collection(name, { description, headers = {} }, folders) {
  const extra = Object.entries(headers).map(([k, x]) => `pm.request.headers.upsert({ key: '${k}', value: '${x}' });`).join('\n');
  return {
    info: { name, description, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    event: [script('prerequest', HELPERS + GUARD + '\n' + extra + '\n' + PREPARE), script('test', HELPERS + SHOW)],
    item: folders,
  };
}
