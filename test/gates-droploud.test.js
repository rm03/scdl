import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openGate, fixture } from './fixtures/hypeddit-harness.mjs';

const url = 'https://droploud.com/gate/test';
const track = 'https://soundcloud.com/edits/gate-upload';
// The shape of the flight data seen on a real gate.
const gateData = {
  track: { title: 'Song "x" {y}', soundcloud_url: track },
  steps: [
    { id: 'sc_follow', type: 'soundcloud_follow', url: 'https://soundcloud.com/edits',
      urls: ['https://soundcloud.com/edits', 'https://soundcloud.com/two'] },
    { id: 'sc_like', type: 'soundcloud_like', url: track },
    { id: 'sc_repost', type: 'soundcloud_repost', url: track },
    { id: 'sc_comment', type: 'soundcloud_comment', url: track },
    { id: 'spotify_follow', type: 'spotify_follow', urls: ['https://open.spotify.com/artist/abc'] },
  ],
  advertise_droploud_follow: true,
};
const chunk = `1:["$","$L4c",null,{"gateData":${JSON.stringify(gateData)},"trackId":"x"}]\n`;
const flight = [chunk.slice(0, 90), chunk.slice(90)]
  .map((part) => `<script>self.__next_f=self.__next_f||[]</script><script>self.__next_f.push(${JSON.stringify([1, part])})</script>`)
  .join('');
const bare = fixture('./droploud-page.html');
const html = bare + flight;

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser.close(); });

const gate = (screens, { cfg, ...options } = {}) =>
  openGate(browser, { url, html, adapter: 'droploud.js', cfg: { screens, ...cfg }, ...options });
const of = (log, type) => log.filter((m) => m.type === type);
const types = (log) => log.map((m) => m.type);

test('free download, email, SoundCloud connect, download', async () => {
  const g = await gate(['reveal', 'email', 'sc', 'done']);
  const log = await g.until('download');
  assert.deepEqual(of(log, 'email')[0], { type: 'email', email: 'a@example.com', consent: true });
  assert.deepEqual(of(log, 'connect')[0], { type: 'connect', popups: false, comment: '🔥🔥' });
  assert.ok(types(log).indexOf('gate:expect') < types(log).indexOf('connect'));
  assert.equal(of(log, 'gate:popups').length, 0);
  assert.deepEqual(of(log, 'gate:expect')[0].items, [
    { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/edits' },
    { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/two' },
    { platform: 'soundcloud', kind: 'like', url: track },
    { platform: 'soundcloud', kind: 'repost', url: track },
    { platform: 'soundcloud', kind: 'comment', url: track },
    { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/droploudofficial', loose: 'droploud' },
  ]);
  assert.ok(types(log).indexOf('gate:downloading') < types(log).indexOf('download'));
  await g.context.close();
});

test('resumes after the connect redirect without connecting twice', async () => {
  const g = await gate(['sc', 'manual', 'done'], { cfg: { redirect: true } });
  await g.page.waitForURL(/sc_connected/);
  await g.inject();
  const log = await g.until('download');
  assert.equal(of(log, 'connect').length, 0, 'the returned page must not click connect again');
  assert.equal(of(log, 'gate:perform').length, 2);
  await g.context.close();
});

test('falls back to the visible hint when there is no flight data', async () => {
  const g = await gate(['sc', 'done'], { html: bare });
  const items = of(await g.until('download'), 'gate:expect')[0].items;
  assert.deepEqual(items.filter((i) => i.kind === 'follow').map((i) => i.url), [
    'https://soundcloud.com/artist-one', 'https://soundcloud.com/two', 'https://soundcloud.com/droploudofficial',
  ]);
  assert.equal(items.filter((i) => i.platform === 'soundcloud' && i.kind !== 'follow').length, 0);
  assert.match(items.find((i) => i.platform === 'other').label, /Like, repost and comment on/);
  await g.context.close();
});

test('manual repost screen: declares, performs, then opens and verifies', async () => {
  const g = await gate(['manual', 'done']);
  const log = await g.until('download');
  const order = types(log).filter((t) => ['gate:expect', 'gate:perform', 'openTrack', 'verify'].includes(t));
  assert.deepEqual(order, ['gate:expect', 'gate:perform', 'gate:perform', 'openTrack', 'verify']);
  assert.deepEqual(of(log, 'gate:perform').map((m) => [m.kind, m.url]), [['repost', track], ['like', track]]);
  await g.context.close();
});

test('a failed repost fails the run without verifying', async () => {
  const g = await gate(['manual', 'done'], { replies: { performOk: false } });
  const log = await g.until('gate:fail');
  assert.match(of(log, 'gate:fail')[0].reason, /Could not repost/);
  assert.equal(of(log, 'verify').length, 0);
  await g.context.close();
});

test('honor rows, optional Spotify and disclaimer', async () => {
  const g = await gate(['honor', 'spotify', 'disclaimer', 'done']);
  const log = await g.until('download', 45000);
  assert.equal(of(log, 'open').length, 2);
  assert.equal(of(log, 'honorDone').length, 1);
  assert.deepEqual(of(log, 'gate:popups').map((m) => [m.allow, m.autoClose]), [[true, true], [false, undefined]]);
  assert.equal(of(log, 'spotifySkip').length, 1);
  assert.equal(of(log, 'spotifyConnect').length, 0);
  assert.equal(of(log, 'disclaimer').length, 1);
  assert.equal(of(log, 'gate:expect').length, 0);
  await g.context.close();
});

test('asks for an email when none is configured', async () => {
  const g = await gate(['email', 'done'], { settings: { email: '' } });
  const log = await g.until('gate:needsYou');
  assert.equal(of(log, 'email').length, 0);
  await g.context.close();
});

test('an unknown screen fails with its heading', async () => {
  const g = await gate(['mystery']);
  const log = await g.until('gate:fail', 70000);
  assert.match(of(log, 'gate:fail')[0].reason, /does not recognise: Something new/);
  await g.context.close();
});
