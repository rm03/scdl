// The whole extension in a real browser, from the button to the cleanup, against a stand-in internet.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startWeb, startChrome, GATE_TRACK } from './fixtures/fake-web.mjs';

let web; let chrome;
before(async () => { web = await startWeb(); chrome = await startChrome(web); });
after(async () => { await chrome?.close(); web?.close(); });
beforeEach(() => web.reset());

const ended = (r) => ['done', 'failed'].includes(r.state);
const gate = (slug) => web.track(slug, { purchase_url: `https://gate.sc/?url=${encodeURIComponent('https://droploud.com/track/x')}` });
const setting = async (patch) => (await chrome.worker()).evaluate(async (p) => {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...settings, ...p } });
}, patch);
const untouched = () => {
  assert.deepEqual([...web.account.follows], [30]);
  assert.deepEqual(web.account.comments.map((c) => c.id), [1]);
  assert.equal(web.account.reposts.size, 0);
};

test('one click, the short way: requests, SoundCloud approval, file, cleanup', async () => {
  const url = gate('fast');
  await chrome.click(url);
  const landed = await chrome.until(url, (r) => r.state === 'cleaning' || ended(r));
  assert.equal(landed.detail, 'Downloaded');
  assert.ok(!web.log.includes('GET instagram.com/x'), 'never needed the page itself');
  assert.equal(web.steps.mail, 'a@example.com');
  const r = await chrome.until(url, ended);
  assert.equal(r.undone.length, 6, JSON.stringify(r));
  untouched();
  assert.equal(web.account.likes.size, 0);
  assert.equal(chrome.ctx.pages().filter((p) => /droploud/.test(p.url())).length, 0);
});

test('when the short way does not work the page takes over', async () => {
  web.manual = true; // Droploud wants the repost done by hand
  web.screens = ['sc', 'manual', 'done'];
  const url = gate('takeover');
  await chrome.click(url);
  const r = await chrome.until(url, ended, 90_000);
  assert.equal(r.state, 'done', r.detail);
  untouched();
});

test('one click, through the page: gate, SoundCloud approval, link step, download, cleanup', async () => {
  web.fast = false;
  const url = gate('full');
  await chrome.click(url);
  const r = await chrome.until(url, ended);
  assert.equal(r.state, 'done', r.detail);
  assert.ok(r.filename); // Playwright saves under its own names
  assert.equal(r.undone.length, 6, JSON.stringify(r));
  assert.deepEqual(r.leftovers, []);
  untouched();
  assert.equal(web.account.likes.size, 0);
  assert.ok(web.log.includes('GET instagram.com/x'), 'the link step really opened its link');
  assert.equal(await chrome.popups(), 'block');
  assert.equal(chrome.ctx.pages().filter((p) => /droploud|instagram/.test(p.url())).length, 0, 'its tabs are closed');
});

test('things you already had stay', async () => {
  web.account.likes.add(GATE_TRACK); web.account.reposts.add(GATE_TRACK); web.account.follows.add(21);
  const url = gate('kept');
  await chrome.click(url);
  const r = await chrome.until(url, ended);
  assert.equal(r.state, 'done', r.detail);
  assert.ok(web.account.likes.has(GATE_TRACK) && web.account.reposts.has(GATE_TRACK));
  assert.deepEqual([...web.account.follows].sort(), [21, 30]);
});

test('without auto-approve it asks, and carries on once you press Allow', async () => {
  await setting({ autoApprove: false });
  const url = gate('ask');
  await chrome.click(url);
  await chrome.until(url, (r) => r.state === 'needs_you');
  const page = chrome.ctx.pages().find((p) => p.url().includes('secure.soundcloud.com'));
  await page.click('#submit_approval');
  assert.equal((await chrome.until(url, ended)).state, 'done');
  await setting({ autoApprove: true });
  untouched();
});

test('closing the gate tab half way still cleans up', async () => {
  web.screens = ['sc', 'mystery'];
  const url = gate('closed');
  await chrome.click(url);
  await chrome.until(url, () => web.account.reposts.size > 0);
  await chrome.ctx.pages().find((p) => p.url().includes('droploud')).close();
  const r = await chrome.until(url, ended);
  assert.equal(r.detail, 'The download tab was closed');
  untouched();
});

test('cancel half way still cleans up', async () => {
  web.screens = ['sc', 'mystery'];
  const url = gate('cancelled');
  const page = await chrome.click(url);
  await chrome.until(url, () => web.account.reposts.size > 0);
  const { id } = await chrome.run(url);
  const popup = await chrome.ctx.newPage();
  await popup.goto(`chrome-extension://${new URL((await chrome.worker()).url()).host}/src/ui/popup.html`);
  await popup.evaluate((runId) => chrome.runtime.sendMessage({ type: 'run:cancel', runId }), id);
  await popup.close();
  assert.equal((await chrome.until(url, ended)).detail, 'Cancelled');
  untouched();
  await page.close();
});

test('the worker being stopped in the middle does not lose the run or the cleanup', async () => {
  web.slowFile = true;
  const url = gate('restart');
  await chrome.click(url);
  await chrome.until(url, (r) => r.detail === 'Downloading');
  const cdp = await chrome.ctx.newCDPSession(chrome.ctx.pages()[0]);
  await cdp.send('ServiceWorker.enable').catch(() => {});
  await cdp.send('ServiceWorker.stopAllWorkers');
  web.finishFile();
  const r = await chrome.until(url, ended, 90_000);
  assert.equal(r.state, 'done', r.detail);
  untouched();
});

test('a removal SoundCloud refuses is listed, not hidden', async () => {
  web.fail.add('/me/track_reposts');
  const url = gate('refused');
  await chrome.click(url);
  const r = await chrome.until(url, ended);
  assert.deepEqual(r.leftovers.map((l) => l.label), ['Repost']);
});

test('two gates queue up while a direct download runs beside them', async () => {
  const a = gate('q1'); const b = gate('q2');
  const d = web.track('direct', { downloadable: true, has_downloads_left: true });
  for (const u of [a, b, d]) await chrome.click(u);
  for (const u of [d, a, b]) assert.equal((await chrome.until(u, ended, 90_000)).state, 'done');
  const files = await Promise.all([a, b, d].map(async (u) => (await chrome.run(u)).filename));
  assert.equal(new Set(files).size, 3, 'each run has its own file');
  untouched();
});

test('signed out: a clear message and nothing touched', async () => {
  web.signedIn = false;
  const url = web.track('signedout', { downloadable: true, has_downloads_left: true });
  await chrome.click(url);
  const r = await chrome.until(url, ended);
  assert.match(r.detail, /Sign in to SoundCloud/);
});

// ---------- Hypeddit with a Spotify step ----------
const fixture = (p) => readFileSync(new URL(`./fixtures/${p}`, import.meta.url), 'utf8');
const ARTIST = 'spotify:artist:6Mek67pKmBw5N3FZnAc2J8';
const TRACK = 'spotify:track:028wyAkegY41dMtsHpjGzO';
function hypeddit(steps) {
  const html = `<script>window.__cfg=${JSON.stringify({ steps })};window.__log=[];</script>`
    + fixture('hypeddit-page.html').replace('<!--SLIDES-->', () => fixture('hypeddit-slides.html'))
      .replace("setTimeout(() => next(b), window.__cfg.approveAfter ?? 300);",
        "const w = window.open('https://accounts.spotify.com/authorize', 'x', 'width=400,height=500'); if (w) { const t = setInterval(() => { if (w.closed) { clearInterval(t); next(b); } }, 200); }")
      .replace("log('download');", "location.href = 'https://files.droploud.com/song.wav';");
  web.pages = {
    'hypeddit.com': (url) => (url.pathname === '/smart'
      ? { body: '<a class="hype-smart-link-part" href="https://hypeddit.com/real" data-button_type="download"><span class="hype-smart-link-button">Download</span></a>' }
      : { body: html }),
    'accounts.spotify.com': (url) => {
      if (url.pathname === '/authorize') { web.spotify.add(ARTIST); web.spotify.add(TRACK); }
      return { body: '<script>setTimeout(() => window.close(), 500)</script>' };
    },
  };
}
const viaHypeddit = (slug, path = 'x') => web.track(slug, { purchase_url: `https://hypeddit.com/${path}` });
const connectSpotify = async (on) => (await chrome.worker()).evaluate((v) => (v
  ? chrome.storage.local.set({ spotifyAuth: { id: 's1', clientId: 'c', accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3.6e6 } })
  : chrome.storage.local.remove('spotifyAuth')), on);

test('Hypeddit with Spotify: the pop-up opens, the file lands, only the new follow is removed', async () => {
  hypeddit(['sp']);
  await connectSpotify(true);
  web.spotify.add(TRACK); // saved before the gate
  const url = viaHypeddit('spotify');
  await chrome.click(url);
  const r = await chrome.until(url, ended);
  assert.equal(r.state, 'done', r.detail);
  assert.deepEqual([...web.spotify], [TRACK]);
  assert.equal(r.undone.length, 1);
  assert.deepEqual(r.leftovers, []);
});

test('Hypeddit following on Spotify only after the download is caught by the second look', async () => {
  hypeddit(['sp']);
  web.pages['accounts.spotify.com'] = () => ({ body: '<script>setTimeout(() => window.close(), 500)</script>' });
  await connectSpotify(true);
  const url = viaHypeddit('late');
  await chrome.click(url);
  const { id, state } = await chrome.until(url, ended);
  assert.equal(state, 'done');
  web.spotify.add(ARTIST);
  await (await chrome.worker()).evaluate((i) => chrome.alarms.create(`sweep2:${i}`, { when: Date.now() }), id); // not wait 2 min
  assert.equal((await chrome.until(url, (r) => r.undone.length)).undone.length, 1);
  assert.equal(web.spotify.size, 0);
});

test('Hypeddit with Spotify not connected: downloads, removes nothing, lists what to check', async () => {
  hypeddit(['sp']);
  await connectSpotify(false);
  const url = viaHypeddit('nospotify');
  await chrome.click(url);
  const r = await chrome.until(url, ended);
  assert.equal(r.state, 'done', r.detail);
  assert.equal(web.spotify.size, 2);
  assert.equal(r.leftovers.length, 2);
});

test('a Hypeddit smart link is followed to the real gate', async () => {
  hypeddit(['email', 'sc', 'ig']);
  const url = viaHypeddit('smart', 'smart');
  await chrome.click(url);
  assert.equal((await chrome.until(url, ended)).state, 'done');
});

test('a gate that is gone fails with a reason', async () => {
  web.pages = { 'hypeddit.com': () => ({ status: 404, body: '<h1>Not found</h1>' }) };
  const url = viaHypeddit('gone');
  await chrome.click(url);
  const r = await chrome.until(url, ended, 90_000);
  assert.equal(r.state, 'failed');
  assert.match(r.detail, /no download/);
});

test('quitting Chrome in the middle still cleans up at the next start', async () => {
  web.screens = ['sc', 'mystery'];
  const url = gate('reloaded');
  await chrome.click(url);
  await chrome.until(url, () => web.account.reposts.size > 0);
  await chrome.restart();
  const r = await chrome.until(url, ended, 90_000);
  assert.equal(r.detail, 'Chrome closed before this finished. Try again');
  untouched();
  assert.equal(chrome.ctx.pages().filter((p) => p.url().startsWith('https://soundcloud.com/discover')).length, 0, 'the helper tab is closed');
});

test('with no email set, a gate that insists on one calls you over', async () => {
  await setting({ email: '' });
  web.screens = ['email', 'done'];
  const url = gate('noemail');
  await chrome.click(url);
  const r = await chrome.until(url, (x) => x.state === 'needs_you' || ended(x));
  assert.equal(r.state, 'needs_you', r.detail);
  const page = chrome.ctx.pages().find((p) => p.url().includes('droploud'));
  await page.fill('#dltg-email', 'me@example.com');
  await page.check('[name=consent]');
  await page.click('form button');
  assert.equal((await chrome.until(url, ended)).state, 'done');
  await setting({ email: 'a@example.com' });
});

// Influence Planner's site: signing in acts on the account, the comment goes up with the download, the file is a blob.
function influencePlanner(trackId, gate, fans = []) {
  web.fans = fans;
  let status = 'LOCKED';
  const to = (location) => ({ status: 302, headers: { location } });
  const act = () => { web.account.follows.add(21); web.account.likes.add(trackId); web.account.reposts.add(trackId); status = 'COMMENT_REQUIRED'; };
  const page = `<script>window.__cfg=${JSON.stringify({ gate: { trackUrn: `soundcloud:tracks:${trackId}`, ...gate } })};
    window.__on = {
      status: () => fetch('/status').then((r) => r.text()),
      connect: () => { location.href = 'https://secure.soundcloud.com/authorize?redirect_uri=' + encodeURIComponent('https://api.influenceplanner.com/auth/soundcloud/callback'); },
      download: async (comment) => {
        const blob = await (await fetch('/file', { method: 'POST', body: comment })).blob();
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'Song.mp3'; a.click();
      },
    };</script>${readFileSync(new URL('./fixtures/influenceplanner-page.html', import.meta.url), 'utf8')}`;
  web.pages = {
    'ipln.io': (url) => to(`https://gate.influenceplanner.com${url.pathname}`),
    'api.influenceplanner.com': (url, req) => {
      if (url.pathname.startsWith('/superfan/v1/me/artists')) {
        if (req.headers.origin && req.headers.origin !== 'https://gate.influenceplanner.com') return { status: 403 }; // like the real one
        const headers = { 'access-control-allow-origin': 'https://gate.influenceplanner.com', 'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'GET,DELETE' };
        if (req.method === 'DELETE' && !web.fansStuck) web.fans = web.fans.filter((f) => f.artistUserId !== url.pathname.split('/').at(-1));
        return { type: 'application/json', headers, body: JSON.stringify({ first: true, last: true, results: web.fans.length ? web.fans : null, size: web.fans.length, totalElements: web.fans.length, totalPages: web.fans.length ? 1 : 0 }) }; // null when empty, like the real one
      }
      act();
      if (gate?.superfanRequired && !web.fans.some((f) => f.permalink === 'edits')) web.fans.push(fan('1', 'edits', Date.now()));
      return to('https://gate.influenceplanner.com/x');
    },
    'gate.influenceplanner.com': (url, req, body) => {
      if (url.pathname === '/status') return { type: 'text/plain', body: status };
      if (url.pathname !== '/file') return { body: page };
      web.account.comments.unshift({ id: 900, body, track_id: trackId });
      return { type: 'application/octet-stream', body: 'x'.repeat(5000) };
    },
  };
}
const fan = (artistUserId, permalink, createdAt, subscribedVia = 'x') => ({ artistUserId, permalink, username: permalink, createdAt, subscribedVia });
const iplnTrack = (slug, gate, fans) => {
  const url = web.track(slug, { purchase_url: 'https://ipln.io/x' });
  influencePlanner(web.tracks[url].id, gate, fans);
  web.fansStuck = false;
  return url;
};

test('Influence Planner through its short link: sign-in, comment, blob download, cleanup', async () => {
  const url = iplnTrack('ipln');
  await chrome.click(url);
  const r = await chrome.until(url, ended);
  assert.equal(r.state, 'done', r.detail);
  assert.equal(r.undone.length, 4, JSON.stringify(r));
  assert.deepEqual(r.leftovers, []);
  untouched();
  assert.equal(web.account.likes.size, 0);
});

const finished = async (url) => {
  const r = await chrome.until(url, ended);
  assert.equal(r.state, 'done', r.detail);
  return r;
};
const YEAR = 365 * 86_400_000;

test('Influence Planner Superfan gate: one click, then it is unsubscribed', async () => {
  const url = iplnTrack('superfan', { superfanRequired: true }, [fan('2', 'two', Date.now() - YEAR), fan('3', 'other', Date.now(), 'another-gate')]);
  await chrome.click(url);
  const r = await finished(url);
  untouched();
  assert.deepEqual(web.fans.map((f) => f.permalink), ['two', 'other'], 'only what this gate added');
  assert.ok(r.undone.includes('Unsubscribed as a Superfan of edits'), JSON.stringify(r));
  assert.deepEqual(r.leftovers, []);
  assert.equal(chrome.ctx.pages().filter((p) => /influenceplanner/.test(p.url())).length, 0, 'its tab is closed');
});

test('Influence Planner Superfan: the only subscription there is leaves an empty list, and nothing to list', async () => {
  const url = iplnTrack('superfan-only', { superfanRequired: true });
  await chrome.click(url);
  const r = await finished(url);
  assert.deepEqual(web.fans, []);
  assert.ok(r.undone.includes('Unsubscribed as a Superfan of edits'), JSON.stringify(r));
  assert.deepEqual(r.leftovers, []);
});

test('Influence Planner Superfan: one you already were stays', async () => {
  const url = iplnTrack('superfan-old', { superfanRequired: true }, [fan('1', 'edits', Date.now() - YEAR)]);
  await chrome.click(url);
  const r = await finished(url);
  assert.equal(web.fans.length, 1);
  assert.deepEqual(r.leftovers, []);
});

test('Influence Planner Superfan: an unsubscribe that does not take is listed, not hidden', async () => {
  const url = iplnTrack('superfan-stuck', { superfanRequired: true });
  web.fansStuck = true;
  await chrome.click(url);
  const r = await finished(url);
  assert.deepEqual(r.leftovers.map((l) => l.url), ['https://influenceplanner.com/superfan/artists']);
  untouched();
});

test('Influence Planner Superfan: cancelled before connecting, there is nothing to list', async () => {
  await setting({ email: '' }); // so it stops and asks
  const url = iplnTrack('superfan-cancelled', { superfanRequired: true });
  await chrome.click(url);
  const { id } = await chrome.until(url, (r) => r.state === 'needs_you' || ended(r));
  const popup = await chrome.ctx.newPage();
  await popup.goto(`${(await chrome.worker()).url().split('/src/')[0]}/src/ui/popup.html`);
  await popup.evaluate((runId) => chrome.runtime.sendMessage({ type: 'run:cancel', runId }), id);
  const r = await chrome.until(url, ended);
  await popup.close();
  await setting({ email: 'a@example.com' });
  assert.equal(r.detail, 'Cancelled');
  assert.match(r.why, /Enter your email/);
  assert.deepEqual(r.leftovers, []);
});
