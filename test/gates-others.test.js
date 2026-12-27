import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { launch, openGate, fixture } from './fixtures/hypeddit-harness.mjs';

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser.close(); });

const open = (url, adapter, page, options = {}) =>
  openGate(browser, { url, html: fixture(`./${page}-page.html`), adapter, ...options });
const of = (log, type) => log.filter((m) => m.type === type);
const types = (log) => log.map((m) => m.type);
const before_ = (log, a, b) => assert.ok(types(log).indexOf(a) >= 0 && types(log).indexOf(a) < types(log).indexOf(b), `${a} before ${b}`);

const tgGate = {
  rewardType: 'FILE', enforcedActionIds: ['sc'],
  actions: [
    { id: 'sc', platform: 'soundcloud', actionType: 'follow', url: 'https://soundcloud.com/a', required: true },
    { id: 'ig', platform: 'instagram', actionType: 'follow', url: 'https://instagram.com/a', required: true },
  ],
};

test('TimbrGate: click-through, declared sign-in, then download', async () => {
  const g = await open('https://timbrgate.com/slug', 'others.js', 'timbrgate', { cfg: { gate: tgGate } });
  const log = await g.until('download');
  before_(log, 'visit', 'connect');
  before_(log, 'gate:expect', 'connect');
  before_(log, 'gate:needsYou', 'gate:downloading');
  before_(log, 'gate:downloading', 'download');
  assert.deepEqual(of(log, 'gate:expect')[0].items, [{ platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/a' }]);
  await g.context.close();
});

test('TimbrGate: a link reward is refused before anything is clicked', async () => {
  const g = await open('https://timbrgate.com/slug', 'others.js', 'timbrgate', { cfg: { gate: { ...tgGate, rewardType: 'LINK' } } });
  const log = await g.until('gate:fail');
  assert.equal(of(log, 'visit').length + of(log, 'connect').length, 0);
  await g.context.close();
});

test('Fangate: declares every account action, walks the steps, announces the download', async () => {
  const g = await open('https://www.fangate.eu/tracks/x', 'others.js', 'fangate');
  const log = await g.until('gate:downloading', 40000);
  assert.deepEqual(of(log, 'gate:expect')[0].items, [
    { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/a' },
    { platform: 'soundcloud', kind: 'repost', url: 'https://soundcloud.com/a/t/s-abc' },
    { platform: 'spotify', kind: 'artist', id: 'abc123', label: 'A' },
    { platform: 'soundcloud', kind: 'comment' },
  ]);
  assert.deepEqual(of(log, 'step').map((m) => m.key), ['instagram_visit:1', 'soundcloud_oauth', 'spotify_oauth']);
  assert.equal(of(log, 'comment')[0].text, '🔥🔥');
  before_(log, 'gate:expect', 'step');
  await g.context.close();
});

test('Fangate: resumes from the sign-in return page', async () => {
  const g = await open('https://www.fangate.eu/oauth/soundcloud', 'others.js', 'fangate');
  const log = await g.until('gate:downloading', 40000);
  assert.deepEqual(of(log, 'step').map((m) => m.key), ['spotify_oauth']);
  assert.equal(of(log, 'gate:fail').length, 0);
  await g.context.close();
});

test('StillHype: declares the follow, waits for approval, unlocks', async () => {
  const g = await open('https://www.stillhype.io/g/x', 'stillhype.js', 'stillhype');
  const log = await g.until('download');
  assert.deepEqual(of(log, 'gate:expect')[0].items, [{ platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/artist' }]);
  before_(log, 'gate:expect', 'connect');
  before_(log, 'gate:needsYou', 'gate:downloading');
  before_(log, 'gate:downloading', 'download');
  await g.context.close();
});

test('PumpYourSound: declares, connects, comments with the set text, downloads', async () => {
  const g = await open('https://pumpyoursound.com/f/a/b/1', 'pumpyoursound.js', 'pumpyoursound');
  const log = await g.until('download');
  const url = 'https://soundcloud.com/one/track';
  assert.deepEqual(of(log, 'gate:expect')[0].items, [
    { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/one' },
    { platform: 'soundcloud', kind: 'repost', url },
    { platform: 'soundcloud', kind: 'like', url },
    { platform: 'soundcloud', kind: 'comment', url },
  ]);
  assert.equal(of(log, 'comment')[0].text, '🔥🔥');
  before_(log, 'gate:expect', 'connect');
  before_(log, 'connect', 'comment');
  before_(log, 'gate:downloading', 'download');
  await g.context.close();
});

const ipln = (cfg, options = {}) => open('https://gate.influenceplanner.com/x', 'influenceplanner.js', 'influenceplanner', { cfg, ...options });

test('Influence Planner: declares what connecting does, then connects', async () => {
  const g = await ipln({});
  const log = await g.until('connect');
  const url = 'https://api.soundcloud.com/tracks/88';
  assert.deepEqual(of(log, 'gate:expect')[0].items, [
    { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/edits' },
    { platform: 'soundcloud', kind: 'like', url },
    { platform: 'soundcloud', kind: 'repost', url },
    { platform: 'soundcloud', kind: 'comment', url },
  ]);
  before_(log, 'gate:expect', 'connect');
  assert.equal(of(log, 'connect')[0].email, 'a@example.com');
  await g.context.close();
});

test('Influence Planner: a Superfan gate connects by itself when it will be cleaned up', async () => {
  const g = await ipln({ gate: { superfanRequired: true } }, { settings: { cleanup: true } });
  const log = await g.until('connect');
  before_(log, 'gate:expect', 'connect');
  assert.equal(of(log, 'gate:needsYou').length, 0);
  await g.context.close();
});

test('Influence Planner: with cleanup off, becoming a Superfan is left to the user', async () => {
  const g = await ipln({ gate: { superfanRequired: true } }, { settings: { cleanup: false } });
  await g.until('gate:needsYou');
  await g.page.waitForTimeout(1500);
  const log = await g.log();
  assert.equal(of(log, 'connect').length, 0, 'never pressed for them');
  assert.match(of(log, 'gate:needsYou')[0].reason, /Superfan.*reposted/);
  assert.ok(of(log, 'gate:expect')[0].items.some((i) => i.platform === 'gate' && /Superfan/.test(i.label)));
  await g.page.click('button[type=submit]');
  assert.equal(of(await g.log(), 'connect')[0].email, 'a@example.com', 'the email is filled in');
  await g.context.close();
});

const hiddenIpln = (draft) => openGate(browser, { url: 'https://gate.influenceplanner.com/x', adapter: 'influenceplanner.js', cfg: { draft },
  html: `<script>Object.defineProperty(document, 'hidden', { get: () => !window.__log.some((m) => m.type === 'gate:show') });</script>${fixture('./influenceplanner-page.html')}` });

test('Influence Planner: a page left half drawn in the background is finished there', async () => {
  const g = await hiddenIpln('theme');
  const log = await g.until('connect');
  assert.equal(of(log, 'gate:show').length + of(log, 'gate:fail').length, 0);
  await g.context.close();
});

test('Influence Planner: if that does not help, the tab is brought forward', async () => {
  const g = await hiddenIpln('stuck');
  const log = await g.until('connect');
  before_(log, 'gate:show', 'gate:expect');
  assert.equal(of(log, 'gate:fail').length, 0);
  await g.context.close();
});

test('Influence Planner: comments, then downloads', async () => {
  const g = await ipln({ status: 'COMMENT_REQUIRED' });
  const log = await g.until('download');
  assert.deepEqual(of(log, 'gate:expect')[0].items.map((i) => i.kind), ['comment']);
  assert.equal(of(log, 'download')[0].comment, '🔥🔥');
  before_(log, 'gate:expect', 'download');
  before_(log, 'gate:downloading', 'download');
  await g.context.close();
});

test('Influence Planner: an unlocked gate just downloads, a refusal is passed on', async () => {
  const g = await ipln({ status: 'UNLOCKED', toast: 'Too many download attempts. Try again later.' });
  const log = await g.until('gate:fail');
  assert.equal(of(log, 'gate:expect').length, 0);
  before_(log, 'gate:downloading', 'download');
  assert.deepEqual([of(log, 'gate:fail')[0].reason, of(log, 'gate:fail')[0].tell], ['Too many download attempts. Try again later.', true]);
  await g.context.close();
});

test('Influence Planner: a file kept elsewhere calls the user over', async () => {
  const g = await ipln({ status: 'UNLOCKED', toast: 'Your download is ready <button>Open</button>' });
  assert.match(of(await g.until('gate:needsYou'), 'gate:needsYou')[0].reason, /another site/);
  await g.context.close();
});

test('hosts.json points only at files that exist', () => {
  const root = new URL('../extension/', import.meta.url);
  const hosts = JSON.parse(readFileSync(new URL('src/gates/hosts.json', root)));
  for (const { script } of Object.values(hosts)) assert.ok(existsSync(new URL(script, root)), script);
});

