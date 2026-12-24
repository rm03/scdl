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

test('hosts.json points only at files that exist', () => {
  const root = new URL('../extension/', import.meta.url);
  const hosts = JSON.parse(readFileSync(new URL('src/gates/hosts.json', root)));
  for (const { script } of Object.values(hosts)) assert.ok(existsSync(new URL(script, root)), script);
});

