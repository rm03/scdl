import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const UI = path('../extension/src/ui/');
const read = (p) => fs.readFileSync(p, 'utf8');
const fixture = (name) => read(path(`./fixtures/soundcloud-${name}.html`));

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

// Runs in the page before any extension script.
function stubChrome(options) {
  const state = {
    sent: [], data: structuredClone(options.data || {}), listeners: [], invalid: false,
    inFlight: 0, maxInFlight: 0, waiting: [], replies: options.replies || {}, hold: !!options.hold,
  };
  window.__stub = state;
  const kindOf = (permalink) => ['direct', 'gate', 'link', 'none'].find((k) => permalink.includes(`/${k}-`)) || 'direct';
  const change = (key, value) => {
    state.data[key] = value;
    state.listeners.forEach((fn) => fn({ [key]: { newValue: structuredClone(value) } }, 'local'));
  };
  state.setRuns = (runs) => change('runs', runs);
  state.release = () => state.waiting.splice(0).forEach((done) => done());
  const sendMessage = (message) => {
    if (state.invalid) throw new Error('Extension context invalidated.');
    state.sent.push(message);
    if (message.type === 'track:probe') {
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      return new Promise((resolve) => {
        const done = () => { state.inFlight--; resolve({ kind: kindOf(message.permalink), host: 'hypeddit.com' }); };
        if (state.hold) state.waiting.push(done); else setTimeout(done, 5);
      });
    }
    return Promise.resolve(state.replies[message.type] ?? { ok: true, runId: 'r1' });
  };
  window.chrome = {
    runtime: { get id() { return state.invalid ? undefined : 'stub'; }, sendMessage, openOptionsPage: () => state.sent.push({ type: 'openOptions' }) },
    storage: {
      local: {
        get: async (key) => (key in state.data ? { [key]: structuredClone(state.data[key]) } : {}),
        set: async (items) => Object.entries(items).forEach(([k, v]) => change(k, structuredClone(v))),
      },
      onChanged: { addListener: (fn) => state.listeners.push(fn) },
    },
    tabs: { query: async () => [{ url: options.tabUrl }] },
  };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { state.copied = t; } } });
}

async function open(url, body, options = {}) {
  const context = await browser.newContext({ viewport: options.viewport || { width: 900, height: 900 }, colorScheme: options.scheme || 'light' });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') page.errors.push(m.text()); });
  await context.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.href === url) return route.fulfill({ contentType: 'text/html', body });
    const file = UI + u.pathname.slice(1);
    if (u.hostname === 'ext.test' && fs.existsSync(file)) {
      return route.fulfill({ contentType: file.endsWith('.css') ? 'text/css' : 'text/javascript', body: read(file) });
    }
    return route.abort();
  });
  await page.addInitScript(stubChrome, options);
  await page.goto(url);
  return page;
}

async function content(name, url, options) {
  const page = await open(url, fixture(name), options);
  await page.addStyleTag({ content: read(UI + 'soundcloud-button.css') });
  await page.addScriptTag({ content: read(UI + 'soundcloud-button.js') });
  return page;
}
const LIST = 'https://soundcloud.com/dj/likes';
const TRACK = 'https://soundcloud.com/dj/gate-night';
const settle = (page) => page.waitForTimeout(400);
const sent = (page, type) => page.evaluate((t) => window.__stub.sent.filter((m) => m.type === t), type);
const buttons = (page) => page.$$eval('.scdl-btn', (list) => list.map((b) => [b.dataset.permalink.replace('https://soundcloud.com', ''), b.dataset.state]));
const run = (permalink, state, extra = {}) => ({ id: `id-${state}`, permalink, state, detail: '', ...extra });
const page$ = (page) => page.locator('.scdl-btn').first();

test('list: buttons only for downloadable tracks, private path kept, playlists and users skipped', async () => {
  const page = await content('list', LIST);
  await settle(page);
  assert.deepEqual(await buttons(page), [
    ['/dj/direct-one', 'ready'], ['/dj/gate-one', 'ready'], ['/dj/link-one', 'link'],
    ['/dj/secret/s-AbC12', 'ready'], ['/dj/direct-row', 'ready'],
  ]);
  assert.equal((await sent(page, 'track:probe')).length, 6);
  assert.equal(await page.getByRole('button', { name: 'Free DL: Gate one' }).count(), 1);
  assert.ok(await page.locator('.trackItem .scdl-btn--small.sc-button-icon').count());
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('rescans and re-rendered bars add no duplicates and do not probe again', async () => {
  const page = await content('list', LIST);
  await settle(page);
  await page.evaluate(() => {
    const list = document.getElementById('list');
    list.append(list.children[0].cloneNode(true)); // lazy-loaded repeat of a track
    const bar = list.children[1].querySelector('.sc-button-group');
    bar.replaceChildren(); // SoundCloud re-renders the actions
  });
  await settle(page);
  const counts = await page.$$eval('.sc-button-group', (bars) => bars.map((b) => b.querySelectorAll('.scdl-btn').length));
  assert.ok(counts.every((n) => n <= 1));
  assert.equal(counts[1], 1);
  assert.equal(counts.at(-1), 1);
  assert.equal((await sent(page, 'track:probe')).length, 6);
  const writes = await page.evaluate(() => new Promise((resolve) => {
    let n = 0;
    const seen = new MutationObserver((records) => { n += records.length; });
    seen.observe(document.body, { subtree: true, childList: true, attributes: true });
    setTimeout(() => resolve(n), 500);
  }));
  assert.equal(writes, 0, 'settles without a mutation loop');
  await page.context().close();
});

test('probes are lazy, at most four at a time', async () => {
  const page = await content('list', LIST, { hold: true, viewport: { width: 900, height: 900 } });
  await page.evaluate(() => {
    const list = document.getElementById('list');
    const first = list.children[0];
    for (let i = 0; i < 40; i++) {
      const item = first.cloneNode(true);
      item.querySelectorAll('.scdl-btn').forEach((b) => b.remove());
      item.querySelectorAll('a').forEach((a) => a.setAttribute('href', `/dj/direct-extra${i}`));
      item.style.height = '100px';
      list.append(item);
    }
  });
  await settle(page);
  assert.equal((await sent(page, 'track:probe')).length, 4);
  const drain = async () => { for (let i = 0; i < 20; i++) { await page.evaluate(() => window.__stub.release()); await page.waitForTimeout(20); } };
  await drain();
  const visible = (await sent(page, 'track:probe')).length;
  assert.ok(visible < 30, `offscreen rows not probed (${visible})`);
  await page.locator('#list > li').last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  await drain();
  assert.ok((await sent(page, 'track:probe')).some((m) => m.permalink.endsWith('extra39')));
  assert.equal(await page.evaluate(() => window.__stub.maxInFlight), 4);
  await page.context().close();
});

test('click starts a run without reaching SoundCloud handlers, then mirrors run state', async () => {
  const page = await content('list', LIST);
  await settle(page);
  await page.evaluate(() => {
    window.outer = 0;
    const item = document.querySelectorAll('.sound')[1];
    for (const type of ['click', 'mousedown', 'keydown']) item.addEventListener(type, () => window.outer++);
  });
  const button = page.locator('.scdl-btn').nth(1);
  const url = 'https://soundcloud.com/dj/gate-one';
  await button.click();
  assert.deepEqual(await sent(page, 'run:start'), [{ type: 'run:start', permalink: url }]);
  assert.equal(await button.getAttribute('data-state'), 'working');
  await button.focus();
  await page.keyboard.press('Enter');
  assert.equal((await sent(page, 'run:start')).length, 1, 'busy button ignores input');
  assert.equal(await page.evaluate(() => window.outer), 0);

  const set = async (state, extra) => {
    await page.evaluate((r) => window.__stub.setRuns([r]), run(url, state, { id: 'r1', ...extra }));
    await settle(page);
    return [await button.getAttribute('data-state'), await button.textContent(), await button.getAttribute('title')];
  };
  assert.equal((await set('queued'))[0], 'working');
  assert.deepEqual((await set('needs_you', { detail: 'Solve the captcha' })).slice(0, 2), ['needs_you', 'Your turn']);
  await button.click();
  assert.deepEqual(await sent(page, 'run:focus'), [{ type: 'run:focus', runId: 'r1' }]);
  assert.deepEqual((await set('cleaning', { detail: 'Downloaded' })).slice(0, 2), ['done', 'Downloaded']);
  await button.click();
  assert.equal((await sent(page, 'run:start')).length, 1, 'not again while it is still cleaning up');
  assert.equal((await set('done'))[0], 'done');
  assert.deepEqual(await set('failed', { detail: 'The gate closed' }), ['failed', 'Retry', 'The gate closed']);
  await button.click();
  assert.equal((await sent(page, 'run:start')).length, 2);
  await page.context().close();
});

test('a rejected run:start shows the reason', async () => {
  const page = await content('list', LIST, { replies: { 'run:start': { ok: false, error: 'Log in to SoundCloud first' } } });
  await settle(page);
  await page$(page).click();
  assert.equal(await page$(page).getAttribute('data-state'), 'failed');
  assert.equal(await page$(page).getAttribute('title'), 'Log in to SoundCloud first');
  await page.context().close();
});

test("SoundCloud's new track page, inside its /n/ frame, gets one button", async () => {
  const page = await content('new-track', TRACK.replace('soundcloud.com/', 'soundcloud.com/n/'));
  await settle(page);
  assert.deepEqual(await buttons(page), [[new URL(TRACK).pathname, 'ready']]);
  await shoot(page, 'new-track');
  await page$(page).click();
  assert.deepEqual(await sent(page, 'run:start'), [{ type: 'run:start', permalink: TRACK }]);
  await page.context().close();
});

test('track page uses the location, reads stored runs, and follows SPA navigation', async () => {
  const page = await content('track', `${TRACK}?utm=1`, { data: { runs: [run(TRACK, 'done')] } });
  await settle(page);
  assert.deepEqual(await buttons(page), [['/dj/gate-night', 'done']]);
  await page.evaluate(() => {
    history.pushState({}, '', '/dj/none-after');
    document.querySelector('h1').textContent = 'Next';
  });
  await settle(page);
  assert.deepEqual(await buttons(page), [], 'no stale button for the previous track');
  await page.evaluate(() => { history.pushState({}, '', '/dj/sets/mix'); document.body.append(document.createElement('i')); });
  await settle(page);
  assert.deepEqual(await buttons(page), []);
  await page.context().close();
});

test('likes grid: one icon button per track tile that does not follow the artwork link', async () => {
  const page = await content('likes', 'https://soundcloud.com/you/likes');
  await settle(page);
  assert.deepEqual(await buttons(page), [['/dj/direct-one', 'ready'], ['/dj/gate-one', 'ready'], ['/dj/link-one', 'link']]);
  await page$(page).click();
  assert.equal(page.url(), 'https://soundcloud.com/you/likes');
  assert.equal((await sent(page, 'run:start')).length, 1);
  await page.context().close();
});

test('invalidated extension context is handled quietly', async () => {
  const page = await content('list', LIST);
  await settle(page);
  await page.evaluate(() => { window.__stub.invalid = true; });
  await page$(page).click();
  await settle(page);
  assert.equal(await page.locator('.scdl-btn').count(), 0);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

export { open, content, run, settle };
const extPage = (name, options) => open(`https://ext.test/${name}.html`, read(`${UI}${name}.html`), options);
const SHOTS = process.env.UI_SHOTS;
const shoot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };

const RUNS = [
  run(TRACK, 'needs_you', { title: 'Night Drive (Free DL)', artist: 'DJ Example', detail: 'Click "Agree" on the Spotify page' }),
  run('https://soundcloud.com/dj/two', 'done', { title: 'Warehouse Tool', artist: 'Another DJ', undone: ['Unfollowed Another DJ', 'Deleted your comment'],
    leftovers: [{ label: 'Instagram follow: another', url: 'https://instagram.com/another' }, { label: 'Repost', url: 'https://soundcloud.com/a/b', retry: true }, { label: 'Bad link', url: 'javascript:alert(1)' }] }),
  run('https://soundcloud.com/dj/three', 'failed', { title: '<img src=x onerror=alert(1)>', artist: 'DJ Three', detail: 'The download page did not respond' }),
];

for (const scheme of ['light', 'dark']) {
  test(`popup (${scheme}): current run, recent runs, leftovers and actions`, async () => {
    const page = await extPage('popup', { scheme, viewport: { width: 360, height: 500 }, tabUrl: `${TRACK}?in=a`, data: { runs: RUNS } });
    await settle(page);
    await shoot(page, `popup-${scheme}`);
    assert.match(await page.locator('#current').textContent(), /Night Drive.*Your turn.*Agree/s);
    assert.doesNotMatch(await page.locator('#recent').textContent(), /Undone|Deleted your comment/);
    assert.match(await page.locator('#recent').textContent(), /Still on your accounts/);
    assert.equal(await page.locator('#recent img').count(), 0, 'titles are text, not markup');
    assert.equal(await page.locator('a[href^="javascript"]').count(), 0);
    await page.getByRole('button', { name: 'Show tab' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Retry cleanup' }).click();
    await page.getByRole('button', { name: 'Download this track' }).click();
    await page.getByRole('button', { name: 'Settings' }).click();
    assert.deepEqual(await page.evaluate(() => window.__stub.sent), [
      { type: 'run:focus', runId: 'id-needs_you' }, { type: 'run:cancel', runId: 'id-needs_you' },
      { type: 'run:cleanup', runId: 'id-done' }, { type: 'run:start', permalink: TRACK }, { type: 'openOptions' },
    ]);
    await page.evaluate(() => window.__stub.setRuns([]));
    assert.ok(await page.locator('#empty').isVisible());
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  test(`options (${scheme}): loads defaults, autosaves, connects Spotify`, async () => {
    const page = await extPage('options', {
      scheme, viewport: { width: 700, height: 900 }, data: { settings: { email: 'a@b.co' } },
      replies: { 'spotify:status': { connected: false }, 'spotify:connect': { ok: false, error: 'Spotify was not connected.' } },
    });
    await settle(page);
    const settings = () => page.evaluate(() => window.__stub.data.settings);
    assert.equal(await page.inputValue('#email'), 'a@b.co');
    assert.equal(await page.inputValue('#comments'), '🔥🔥');
    assert.ok(await page.isChecked('#cleanup'));
    await shoot(page, `options-${scheme}`);
    await page.fill('#name', ' Sam ');
    await page.fill('#comments', 'nice one\n\n  big tune  ');
    await page.uncheck('#closeTab');
    await page.locator('#saved', { hasText: /^Saved$/ }).waitFor();
    await settle(page);
    assert.deepEqual(await settings(), { email: 'a@b.co', name: 'Sam', comments: ['nice one', 'big tune'], closeTab: false });
    await page.fill('#comments', '');
    await settle(page);
    await settle(page);
    assert.deepEqual((await settings()).comments, ['🔥🔥'], 'an empty box never stores an empty list');
    assert.ok(await page.isChecked('#autoApprove'), 'on unless turned off');
    const tip = page.locator('.tip').nth(2);
    const shown = () => tip.evaluate((e) => getComputedStyle(e, '::after').visibility);
    assert.equal(await shown(), 'hidden');
    await tip.hover();
    assert.equal(await shown(), 'visible');
    await shoot(page, `options-tip-${scheme}`);
    await page.click('#spotify');
    await page.locator('#spotify-state', { hasText: 'not connected' }).waitFor();
    assert.ok(!(await page.isChecked('#spotify')), 'a failed sign-in turns the switch back off');
    await page.evaluate(() => { window.__stub.replies = { 'spotify:status': { connected: true } }; });
    await page.click('#spotify');
    await settle(page);
    assert.ok(await page.isChecked('#spotify'));
    await page.click('#spotify');
    await settle(page);
    assert.equal((await sent(page, 'spotify:disconnect')).length, 1);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  test(`buttons (${scheme}): every state renders`, async () => {
    const page = await content('likes', 'https://soundcloud.com/you/likes', { scheme });
    await page.evaluate((s) => { document.body.className = `theme-${s}`; if (s === 'dark') document.body.style.cssText = 'background:#121212;color:#fff'; }, scheme);
    await settle(page);
    await page.keyboard.press('Tab');
    await page$(page).focus();
    await shoot(page, `grid-fixture-${scheme}`);
    assert.equal(await page.locator('.scdl-btn').count(), 3);
    await page.context().close();
  });
}
