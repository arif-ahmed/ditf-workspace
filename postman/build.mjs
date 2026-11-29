// node postman/build.mjs  ->  writes the collections and the local environment next to this file.
import { readFileSync, writeFileSync } from 'node:fs';
import web from './src/web.mjs';
import client from './src/client.mjs';
import mobile from './src/mobile.mjs';

const here = new URL('./', import.meta.url);
const write = (name, obj) => writeFileSync(new URL(name, here), JSON.stringify(obj, null, 2) + '\n');
const requests = (items) => items.flatMap((i) => (i.item ? requests(i.item) : [i]));
const normal = (p) => p.replace(/\{\{\w+\}\}/g, '{id}');
let failed = false;

for (const app of [web, client, mobile]) {
  const all = requests(app.collection.item);
  const covered = new Set(all.map((r) => `${r.meta.method} ${normal(r.meta.path)}`));
  for (const entry of app.inventory) if (!covered.has(entry)) { console.error(`MISSING ${app.file}: ${entry}`); failed = true; }
  const names = all.map((r) => r.name);
  for (const n of new Set(names.filter((n, i) => names.indexOf(n) !== i))) { console.error(`DUPLICATE name in ${app.file}: ${n}`); failed = true; }
  for (const r of all) delete r.meta;
  write(`${app.file}.postman_collection.json`, app.collection);
  console.log(`${app.file}: ${all.length} requests, ${app.inventory.length} endpoints`);
}

const props = readFileSync(new URL('../dg-tms-api/src/main/resources/application.properties', here), 'utf8');
const key = props.split(/\r?\n/).filter((l) => l.trim().startsWith('platform_secret_key')).at(-1).split('=').slice(1).join('=').trim().slice(0, 16);
write('ditf-local.postman_environment.json', {
  name: 'DITF Local',
  values: Object.entries({
    publicUrl: 'http://127.0.0.1:9096/ticket-booking', adminUrl: 'http://127.0.0.1:9097/ticket-booking', mockCheckoutUrl: 'http://127.0.0.1:18081',
    aesKey: key, merchantId: '1502418a38c547ed90d55e2028fe3fc4', adminPhone: '1900003001', pin: '1234',
  }).map(([k, value]) => ({ key: k, value, enabled: true })),
  _postman_variable_scope: 'environment',
});

if (failed) process.exit(1);
