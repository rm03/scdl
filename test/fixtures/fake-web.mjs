// A stand-in internet for the loaded extension: every host resolves to this one server, so nothing real is contacted.
// `web.account` is the user's SoundCloud account and `web.spotify` their Spotify library; gates change them like the real ones do.
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
export const SC = 'https://soundcloud.com';
export const ME = 7;
export const GATE_TRACK = 88; // the upload the gate acts on, never the one that was clicked
const USERS = { edits: 21, two: 22, droploudofficial: 23, mine: 30, other: 31 };
const nameOf = (id) => Object.keys(USERS).find((k) => USERS[k] === id);
const FILE = Buffer.alloc(200_000, 1);

const droploudData = {
  track: { id: 'gate-1', title: 'Song', soundcloud_url: `${SC}/edits/gate-upload` },
  steps: [
    { id: 'sc_follow', type: 'soundcloud_follow', urls: [`${SC}/edits`, `${SC}/two`] },
    ...['like', 'repost', 'comment'].map((k) => ({ id: `sc_${k}`, type: `soundcloud_${k}`, url: `${SC}/edits/gate-upload` })),
  ],
  advertise_droploud_follow: true,
};
const STEPS = [{ id: 'mail', type: 'email' }, ...droploudData.steps, { id: 'ig', type: 'instagram_follow', urls: ['https://instagram.com/x'] }];
const GATE_FILE = 'https://files.droploud.com/song.wav';
const MANUAL = { connected: true, repost_mode: 'manual', repost_manual_engaged: true, steps: { sc_repost: false },
};

export async function startWeb() {
  const dir = mkdtempSync(join(tmpdir(), 'scdl-web-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=x',
    '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
  const web = { log: [], tracks: {}, screens: ['reveal', 'email', 'sc', 'honor', 'done'], signedIn: true, fail: new Set(), slowFile: false };
  web.reset = () => {
    web.account = { follows: new Set([USERS.mine]), likes: new Set(), reposts: new Set(), comments: [{ id: 1, body: '🔥🔥', track_id: GATE_TRACK }] };
    web.spotify = new Set();
    web.log = []; web.acted = false; web.fail.clear(); web.signedIn = true; web.slowFile = false; web.fast = true; web.steps = {}; web.manual = false;
    web.screens = ['reveal', 'email', 'sc', 'honor', 'done'];
  };
  web.reset();
  let nextId = 1;
  web.track = (slug, extra) => {
    const id = 1000 + nextId++;
    web.tracks[`${SC}/mine/${slug}`] = { kind: 'track', id, title: slug, user: { username: 'mine' }, ...extra };
    return `${SC}/mine/${slug}`;
  };
  web.act = () => {
    web.acted = true; // what Droploud does once it has access
    for (const u of ['edits', 'two', 'droploudofficial']) web.account.follows.add(USERS[u]);
    web.account.likes.add(GATE_TRACK); web.account.reposts.add(GATE_TRACK);
    web.account.comments.unshift({ id: 100 + nextId++, body: web.comment, track_id: GATE_TRACK });
  };

  const api = (method, path, q) => {
    const a = web.account;
    const id = Number(path.split('/').at(-1));
    if (!web.signedIn && path.startsWith('/me')) return [401, {}];
    if (method !== 'GET' && [...web.fail].some((f) => path.includes(f))) return [500, {}];
    const flip = (set) => { if (method === 'PUT') set.add(id); if (method === 'DELETE') set.delete(id); return [method === 'GET' && !set.has(id) ? 404 : 200, {}]; };
    if (path === '/me') return [200, { id: ME }];
    if (path === '/resolve') {
      const url = q.get('url');
      if (url === `${SC}/edits/gate-upload`) return [200, { kind: 'track', id: GATE_TRACK }];
      if (web.tracks[url]) return [200, web.tracks[url]];
      const user = USERS[new URL(url).pathname.slice(1)];
      return user ? [200, { kind: 'user', id: user }] : [404, {}];
    }
    if (path.endsWith('/download')) return web.signedIn ? [200, { redirectUri: 'https://cf-media.sndcdn.com/direct.wav' }] : [401, {}];
    if (path.endsWith('/followings/ids')) return [200, { collection: [...a.follows] }];
    if (path.endsWith('/comments')) return [200, { collection: a.comments }];
    if (path === '/me/track_likes/ids') return [200, { collection: [...a.likes] }];
    if (path.startsWith('/me/track_reposts/')) return flip(a.reposts);
    if (path.startsWith('/me/followings/')) return flip(a.follows);
    if (path.includes('/track_likes/')) return flip(a.likes);
    if (path.startsWith('/comments/')) { a.comments = a.comments.filter((c) => c.id !== id); return [200, {}]; }
    if (path.startsWith('/users/')) return [200, { id, permalink: nameOf(id), username: nameOf(id), permalink_url: `${SC}/${nameOf(id)}` }];
    return [404, {}];
  };

  const droploud = () => {
    const chunk = `1:${JSON.stringify({ gateData: { ...droploudData, // a test that picks its own screens is about the page, so give it a step only the page can do
      steps: web.fast && (web.manual || web.screens.length === 5) ? STEPS : [...droploudData.steps, { type: 'mystery' }] } })}\n`;
    return `<script>window.__cfg=${JSON.stringify({ screens: web.screens })};window.__log=[];</script>`
      + read('./droploud-page.html')
        .replace("if (window.__cfg.redirect) { location.search = '?sc_connected=true'; return; }",
          `fetch('/comment', { method: 'POST', body: comment }).then(() => { const auth = 'https://secure.soundcloud.com/authorize?redirect_uri=' + encodeURIComponent('https://api.droploud.com/callback'); if (!window.open(auth)) location.href = auth; }); return;`)
        .replace('if (!window.__popups)', "if (!window.open('https://instagram.com/x'))")
        .replace("log('download')", "(location.href = 'https://files.droploud.com/song.wav')")
      + `<script>self.__next_f=[]</script><script>self.__next_f.push(${JSON.stringify([1, chunk])})</script>`;
  };

  const server = createServer({ key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }, async (req, res) => {
    const url = new URL(req.url, `https://${req.headers.host}`);
    const host = url.hostname;
    let body = '';
    for await (const part of req) body += part;
    const send = (status, type, data, headers = {}) => { res.writeHead(status, { 'content-type': type, ...headers }); res.end(data); };
    const html = (data, headers) => send(200, 'text/html; charset=utf-8', data, headers);
    const cors = { 'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-headers': '*, authorization', 'access-control-allow-methods': '*, PUT, DELETE' };
    web.log.push(`${req.method} ${host}${url.pathname}`);
    if (host === 'api-v2.soundcloud.com' || host === 'api.spotify.com') {
      if (req.method === 'OPTIONS') return send(204, 'text/plain', '', cors);
      if (host === 'api-v2.soundcloud.com') {
        const [status, data] = api(req.method, url.pathname, url.searchParams);
        return send(status, 'application/json', JSON.stringify(data), cors);
      }
      const uris = url.searchParams.get('uris').split(',');
      if (req.method === 'DELETE') uris.forEach((u) => web.spotify.delete(u));
      return send(200, 'application/json', JSON.stringify(uris.map((u) => web.spotify.has(u))), cors);
    }
    if (host === 'soundcloud.com') {
      return html(`<script>window.__sc_hydration=[{"hydratable":"apiClient","data":{"id":"cid"}}];</script>${read('./soundcloud-track.html')}`,
        { 'set-cookie': web.signedIn ? 'oauth_token=fake; Path=/; Secure; Max-Age=9999' : 'oauth_token=; Max-Age=0; Path=/; Secure' });
    }
    if (host === 'secure.soundcloud.com') {
      return html(`<button id="submit_approval" onclick="location.href=new URLSearchParams(location.search).get('redirect_uri')">Allow</button>`);
    }
    if (host === 'api.droploud.com' && url.pathname !== '/callback') {
      const own = { 'access-control-allow-origin': 'https://droploud.com', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'content-type' };
      if (req.method === 'OPTIONS') return send(204, 'text/plain', '', own);
      const json = (status, data) => send(status, 'application/json', JSON.stringify(data), own);
      if (url.pathname === '/api/soundcloud/connect') {
        web.comment = web.steps.sc_comment;
        return send(302, 'text/plain', '', { location: `https://secure.soundcloud.com/authorize?redirect_uri=${encodeURIComponent('https://api.droploud.com/callback')}` });
      }
      if (req.headers.origin !== 'https://droploud.com') return json(403, {}); // like the real one
      const msg = JSON.parse(body);
      if (url.pathname.endsWith('/step')) { web.steps[msg.step] = msg.value ?? true; return json(200, {}); }
      if (url.pathname.endsWith('/gate-status')) return json(200, web.manual ? MANUAL : { connected: web.acted, repost_mode: 'api', steps: { sc_repost: web.acted } });
      if (!['mail', 'ig', 'sc_comment'].every((s) => web.steps[s]) || !web.acted) return json(403, { error: 'steps' });
      return json(200, { download_url: GATE_FILE, type: 'r2' });
    }
    if (host === 'api.droploud.com') { web.act(); return send(302, 'text/plain', '', { location: 'https://droploud.com/track/x?sc_connected=true' }); }
    if (host === 'droploud.com' && url.pathname === '/comment') { web.comment = body; return send(200, 'text/plain', ''); }
    if (host === 'droploud.com') return html(droploud());
    if (host === 'files.droploud.com' || host === 'cf-media.sndcdn.com') {
      const headers = { 'content-disposition': `attachment; filename="${url.pathname.slice(1)}"`, 'content-length': FILE.length };
      if (!web.slowFile) return send(200, 'audio/wav', FILE, headers);
      res.writeHead(200, { 'content-type': 'audio/wav', ...headers });
      res.write(FILE.subarray(0, 1000));
      web.finishFile = () => res.end(FILE.subarray(1000));
      return;
    }
    const custom = web.pages?.[host]?.(url, req, body);
    if (custom) return send(custom.status ?? 200, custom.type ?? 'text/html; charset=utf-8', custom.body ?? '', custom.headers);
    return html('<p>page</p>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  web.port = server.address().port;
  web.close = () => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); };
  return web;
}

export async function startChrome(web, { settings = {} } = {}) {
  const ext = resolve(import.meta.dirname, '../../extension');
  const dir = mkdtempSync(join(tmpdir(), 'scdl-chrome-'));
  const launch = () => chromium.launchPersistentContext(dir, {
    channel: 'chromium', headless: true, acceptDownloads: true, ignoreHTTPSErrors: true,
    ignoreDefaultArgs: ['--disable-popup-blocking'], // the real blocker, so the extension has to lift it itself
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--host-resolver-rules=MAP * 127.0.0.1:${web.port}`, '--ignore-certificate-errors',
      '--no-proxy-server'], // a proxy from the environment would be asked for the made-up hosts
  });
  let ctx = await launch();
  const worker = async () => ctx.serviceWorkers().findLast((w) => w.url().includes('background')) ?? ctx.waitForEvent('serviceworker', { timeout: 15000 });
  await (await worker()).evaluate((s) => chrome.storage.local.set({ settings: s }), { email: 'a@example.com', name: 'Sam', autoApprove: true, ...settings });
  const store = async (key) => (await worker()).evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
  const run = async (permalink) => (await store('runs'))?.find((r) => r.permalink === permalink);
  const until = async (permalink, test, ms = 60_000) => {
    let last;
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
      last = await run(permalink).catch(() => last);
      if (last && test(last)) return last;
    }
    throw new Error(`gave up waiting: ${JSON.stringify(last)}`);
  };
  const click = async (permalink) => {
    const page = ctx.pages().find((p) => p.url() === permalink) ?? await ctx.newPage();
    if (page.url() !== permalink) await page.goto(permalink);
    await page.locator('.scdl-btn').click({ timeout: 15000 });
    return page;
  };
  const popups = async () => (await worker()).evaluate(() => chrome.contentSettings.popups.get({ primaryUrl: 'https://droploud.com/' }).then((r) => r.setting));
  return { get ctx() { return ctx; }, restart: async () => { await ctx.close(); ctx = await launch(); }, worker, store, run, until, click, popups, close: async () => { await ctx.close(); rmSync(dir, { recursive: true, force: true }); } };
}
