import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openGate, fixture } from './fixtures/hypeddit-harness.mjs';

const html = fixture('./hypeddit-page.html').replace('<!--SLIDES-->', () => fixture('./hypeddit-slides.html'));
const url = 'https://hypeddit.com/test';

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser.close(); });

const gate = (options) => openGate(browser, { url, html, adapter: 'hypeddit.js', ...options });
const of = (log, type) => log.filter((m) => m.type === type);
const types = (log) => log.map((m) => m.type);

test('walks email, SoundCloud and Instagram, then downloads', async () => {
  const g = await gate({ cfg: { steps: ['email', 'sc', 'ig'] } });
  const log = await g.until('download');
  assert.deepEqual(of(log, 'email')[0], { type: 'email', name: 'Sam', email: 'a@example.com' });
  assert.equal(of(log, 'link').length, 5);
  assert.deepEqual(of(log, 'skip').map((m) => m.id), ['skipper_sc_next', 'skipper_ig_next']);
  assert.ok(types(log).indexOf('gate:downloading') < types(log).indexOf('download'));
  assert.equal(of(log, 'gate:expect').length, 0, 'nothing is performed for these steps');
  assert.equal(of(log, 'gate:popups').length, 0);
  assert.equal(of(log, 'gate:fail').length, 0);
  await g.context.close();
});

test('uses the email skip link when no email is configured', async () => {
  const g = await gate({ cfg: { steps: ['email'] }, settings: { email: '' } });
  const log = await g.until('download');
  assert.deepEqual(of(log, 'skip').map((m) => m.id), ['skipper_email']);
  assert.equal(of(log, 'email').length, 0);
  await g.context.close();
});

test('asks the user about a captcha and resumes once it is solved', async () => {
  const g = await gate({ cfg: { steps: ['email'], captcha: true } });
  await g.until('gate:needsYou');
  await g.page.evaluate(() => document.querySelector('#html_element')
    .insertAdjacentHTML('beforeend', '<textarea name="g-recaptcha-response" hidden>ok</textarea>'));
  const log = await g.until('download');
  assert.equal(of(log, 'email').length, 2);
  await g.context.close();
});

test('declares Spotify actions before connecting, opts out of future saves', async () => {
  const g = await gate({ cfg: { steps: ['sp'], spotifyOptOut: true } });
  const log = await g.until('download');
  const order = types(log).filter((t) => ['optOut', 'gate:expect', 'gate:popups', 'connect', 'download'].includes(t));
  assert.deepEqual(order, ['optOut', 'gate:expect', 'gate:popups', 'connect', 'gate:popups', 'download']);
  assert.equal(of(log, 'connect')[0].popups, true);
  assert.deepEqual(of(log, 'gate:popups').map((m) => m.allow), [true, false]);
  assert.deepEqual(of(log, 'gate:expect')[0].items.map((i) => [i.platform, i.kind, i.id]), [
    ['spotify', 'artist', '6Mek67pKmBw5N3FZnAc2J8'],
    ['spotify', 'track', '028wyAkegY41dMtsHpjGzO'],
  ]);
  await g.context.close();
});

test('asks the user to approve Spotify when the slide does not advance by itself', async () => {
  const g = await gate({ cfg: { steps: ['sp'], approveAfter: 22000 } });
  const log = await g.until('download', 45000);
  assert.equal(of(log, 'gate:needsYou').length, 1);
  assert.deepEqual(of(log, 'gate:popups').map((m) => m.allow), [true, false]);
  await g.context.close();
});

test('turns popups back off if the approval reloaded the gate', async () => {
  const g = await gate({ cfg: { steps: ['sp'], approveAfter: 600000 } });
  await g.until('connect');
  await g.page.reload();
  await g.inject();
  await g.until('connect');
  const log = await g.log();
  assert.deepEqual(of(log, 'gate:popups').map((m) => m.allow), [false, true]);
  await g.context.close();
});

test('declares an album save as an album', async () => {
  const g = await gate({ cfg: { steps: ['sp'], albumSave: true } });
  const items = of(await g.until('download'), 'gate:expect')[0].items;
  assert.deepEqual(items.map((i) => i.kind), ['artist', 'album']);
  await g.context.close();
});

test('prefers a Spotify skip control when the gate offers one', async () => {
  const g = await gate({ cfg: { steps: ['sp'], spotifySkip: true } });
  const log = await g.until('download');
  assert.equal(of(log, 'connect').length, 0);
  assert.equal(of(log, 'gate:expect').length, 0);
  await g.context.close();
});

test('does nothing when there is no run', async () => {
  const g = await gate({ cfg: { steps: ['ig'] }, replies: { run: null } });
  await g.page.waitForTimeout(1500);
  assert.deepEqual(types(await g.log()), ['gate:hello']);
  await g.context.close();
});

test('stays silent when the page reloads after the download was clicked', async () => {
  const g = await gate({ cfg: { steps: ['ig'] } });
  await g.until('download');
  await g.page.reload();
  await g.inject();
  await g.page.waitForTimeout(1500);
  assert.deepEqual(types(await g.log()), ['gate:hello']);
  await g.context.close();
});

test('reports a smart link page with no download entry', async () => {
  const g = await openGate(browser, {
    url, adapter: 'hypeddit.js',
    html: '<a class="hype-smart-link-part" href="https://soundcloud.com/x" style="display:block">SoundCloud</a>',
  });
  const log = await g.until('gate:fail');
  assert.match(of(log, 'gate:fail')[0].reason, /only has links/);
  await g.context.close();
});
