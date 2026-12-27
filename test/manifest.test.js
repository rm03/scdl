import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { grabbers } from '../extension/src/lib/fast/index.js';

const read = (p) => JSON.parse(readFileSync(new URL(`../extension/${p}`, import.meta.url)));
const manifest = read('manifest.json');
const hosts = read('src/gates/hosts.json');
const has = (p) => existsSync(new URL(`../extension/${p}`, import.meta.url));

test('every supported gate is wired into the manifest', () => {
  for (const [host, { script, fast, links }] of Object.entries(hosts)) {
    const at = links?.at(-1) ?? host; // where the gate page itself is
    const cs = manifest.content_scripts.find((c) => c.matches.includes(`https://${at}/*`));
    assert.ok(cs?.js.includes(script), `${host} content script`);
    assert.equal(cs.js[0], 'src/gates/common.js');
    assert.ok(manifest.host_permissions.some((p) => p === `https://${at}/*` || p === `https://*.${host}/*`), `${host} permission`);
    assert.equal(!!fast, host in grabbers, `${host} fast path`);
  }
});

test('every file the manifest names exists', () => {
  const files = [manifest.background.service_worker, manifest.action.default_popup, manifest.options_ui.page,
    ...Object.values(manifest.icons), ...manifest.content_scripts.flatMap((c) => [...c.js, ...(c.css ?? [])])];
  for (const f of files) assert.ok(has(f), f);
});
