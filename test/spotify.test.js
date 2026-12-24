import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const REDIRECT = 'https://abc.chromiumapp.org/spotify';
const json = (status, body, headers) => new Response(JSON.stringify(body), { status, headers });
const auth = (extra) => ({
  id: 'conn1', clientId: 'cid', accessToken: 'AT-old', refreshToken: 'RT-old',
  expiresAt: Date.now() + 3600e3, ...extra,
});
const item = (kind, id, extra) => ({ platform: 'spotify', kind, id, label: `${kind} ${id}`, ...extra });
const gone = (kind, id) => item(kind, id, { had: false, spotifyConn: 'conn1' });

let n = 0;
// Fresh module and fake chrome/fetch per test. `library` is the set of saved URIs.
async function setup({ stored = auth(), library = [], respond, authFlow } = {}) {
  const env = { store: stored ? { spotifyAuth: stored } : {}, library: new Set(library), calls: [], authUrl: null };
  globalThis.chrome = {
    identity: {
      getRedirectURL: (p) => `https://abc.chromiumapp.org/${p}`,
      launchWebAuthFlow: async ({ url }) => {
        env.authUrl = new URL(url);
        return authFlow
          ? authFlow(env.authUrl)
          : `${REDIRECT}?code=CODE&state=${env.authUrl.searchParams.get('state')}`;
      },
    },
    storage: {
      local: {
        get: async (k) => (k in env.store ? { [k]: structuredClone(env.store[k]) } : {}),
        set: async (o) => { Object.assign(env.store, structuredClone(o)); },
        remove: async (k) => { delete env.store[k]; },
      },
    },
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const call = {
      method: init.method, url, path: url.pathname,
      token: init.headers?.Authorization?.slice(7),
      body: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null,
      uris: url.searchParams.get('uris')?.split(',') ?? [],
    };
    env.calls.push(call);
    const custom = await respond?.(call, env);
    if (custom) return custom;
    if (url.host === 'accounts.spotify.com') {
      return json(200, { access_token: 'AT-new', refresh_token: 'RT-new', expires_in: 3600 });
    }
    if (call.path === '/v1/me/library/contains') return json(200, call.uris.map((u) => env.library.has(u)));
    if (call.method === 'DELETE') {
      call.uris.forEach((u) => env.library.delete(u));
      return new Response(null, { status: 200 });
    }
    return json(404, {});
  };
  env.spotify = await import(`../extension/src/lib/spotify.js?t=${n++}`);
  env.count = (method, path) => env.calls.filter((c) => c.method === method && c.path.endsWith(path)).length;
  return env;
}
const tokenCall = (c) => c.url.host === 'accounts.spotify.com';

test('redirectUri and webUrl', async () => {
  const { spotify } = await setup();
  assert.equal(spotify.redirectUri(), REDIRECT);
  assert.equal(spotify.webUrl(item('artist', 'abc')), 'https://open.spotify.com/artist/abc');
});

test('connect: PKCE, state, scopes, stored tokens', async () => {
  const env = await setup({ stored: null });
  assert.equal(await env.spotify.isConnected(), false);
  await env.spotify.connect();
  const p = env.authUrl.searchParams;
  const body = env.calls[0].body;
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.equal(p.get('code_challenge'), createHash('sha256').update(body.code_verifier).digest('base64url'));
  assert.ok(body.code_verifier.length >= 43 && body.code_verifier.length <= 128);
  assert.ok(p.get('state').length >= 16);
  assert.equal(p.get('redirect_uri'), REDIRECT);
  assert.equal(p.get('client_id'), body.client_id);
  assert.deepEqual(p.get('scope').split(' ').sort(), [
    'playlist-modify-public', 'playlist-read-private', 'user-follow-modify',
    'user-follow-read', 'user-library-modify', 'user-library-read',
  ]);
  assert.equal(body.grant_type, 'authorization_code');
  assert.equal(body.client_secret, undefined);
  assert.equal(env.store.spotifyAuth.refreshToken, 'RT-new');
  assert.equal(await env.spotify.isConnected(), true);
});

test('connect rejects bad state, error, cancel and failed exchange', async () => {
  for (const authFlow of [
    () => `${REDIRECT}?code=CODE&state=evil`,
    (u) => `${REDIRECT}?error=access_denied&state=${u.searchParams.get('state')}`,
    () => undefined,
  ]) {
    const env = await setup({ stored: null, authFlow });
    await assert.rejects(env.spotify.connect());
    assert.equal(env.calls.length, 0);
    assert.equal(env.store.spotifyAuth, undefined);
  }
  const env = await setup({ stored: null, respond: () => json(400, { error: 'invalid_grant' }) });
  await assert.rejects(env.spotify.connect(), (e) => !e.message.includes('CODE'));
});

test('connect refuses an account Spotify does not let the app serve; disconnect forgets the sign-in', async () => {
  const blocked = await setup({ stored: null, respond: (c) => (c.url.host === 'api.spotify.com' ? json(403, {}) : null) });
  await assert.rejects(blocked.spotify.connect(), /does not have access/);
  assert.equal(await blocked.spotify.isConnected(), false);
  const env = await setup();
  await env.spotify.disconnect();
  assert.equal(await env.spotify.isConnected(), false);
});

test('snapshot and undo remove only what the run added, across kinds', async () => {
  const env = await setup({ library: ['spotify:artist:old'] });
  const items = [item('artist', 'old'), item('artist', 'new'), item('track', 't1'), item('album', 'al'),
    item('playlist', 'pl'), item('user', 'some.user_1')];
  const snap = await env.spotify.snapshot(items);
  assert.deepEqual(snap.map((s) => s.had), [true, false, false, false, false, false]);
  for (const s of snap) env.library.add(`spotify:${s.kind}:${s.id}`);
  const out = await env.spotify.undo(snap);
  assert.deepEqual(out.failed, []);
  assert.equal(out.undone.length, 5);
  assert.deepEqual([...env.library], ['spotify:artist:old']);
  for (const c of env.calls.filter((c) => c.method === 'DELETE')) {
    assert.equal(c.path, '/v1/me/library');
    assert.equal(c.body, null);
    assert.ok(!c.uris.includes('spotify:artist:old'));
  }
  assert.equal(env.count('DELETE', 'library'), 3); // one per scope family
});

test('not connected: had null, undo reports leftovers, no requests', async () => {
  const env = await setup({ stored: null });
  const snap = await env.spotify.snapshot([item('artist', 'a')]);
  assert.equal(snap[0].had, null);
  assert.deepEqual(await env.spotify.undo(snap), {
    undone: [], removed: [], failed: [{ label: 'artist a', url: 'https://open.spotify.com/artist/a' }],
  });
  assert.equal(env.calls.length, 0);
});

test('unknown state is never removed', async () => {
  const env = await setup({ library: ['spotify:artist:a', 'spotify:artist:b', 'spotify:artist:c'] });
  const out = await env.spotify.undo([
    item('artist', 'a', { had: null, spotifyConn: 'conn1' }),
    item('artist', 'b'), // no had at all
    item('artist', 'c', { had: false, spotifyConn: 'another-sign-in' }),
  ]);
  assert.equal(out.failed.length, 3);
  assert.equal(env.calls.length, 0);
});

test('disconnected between snapshot and undo', async () => {
  const env = await setup();
  const snap = await env.spotify.snapshot([item('artist', 'a')]);
  delete env.store.spotifyAuth;
  assert.equal((await env.spotify.undo(snap)).failed.length, 1);
  assert.equal(env.count('DELETE', 'library'), 0);
});

test('conflicting records: had true wins; duplicates reported once', async () => {
  const env = await setup({ library: ['spotify:artist:a', 'spotify:artist:b'] });
  const out = await env.spotify.undo([
    item('artist', 'a', { had: true }), gone('artist', 'a'), gone('artist', 'b'), gone('artist', 'b'),
  ]);
  assert.deepEqual(out, { undone: ['artist b'], removed: ['artist:b'], failed: [] });
  assert.ok(env.library.has('spotify:artist:a'));
});

test('not present now: nothing to do', async () => {
  const env = await setup();
  assert.deepEqual(await env.spotify.undo([gone('track', 't')]), { undone: [], removed: [], failed: [] });
  assert.equal(env.count('DELETE', 'library'), 0);
});

test('other platforms and invalid ids', async () => {
  const env = await setup();
  const other = { platform: 'soundcloud', kind: 'follow', url: 'u', had: true };
  const snap = await env.spotify.snapshot([other, item('artist', 'a,b'), item('show', 's')]);
  assert.deepEqual(snap[0], other);
  assert.deepEqual(snap.slice(1).map((s) => s.had), [null, null]);
  assert.equal(env.calls.length, 0);
  assert.equal((await env.spotify.undo(snap)).failed.length, 2);
});

test('bad contains responses are unknown and block deletion', async () => {
  for (const bad of [json(200, [true]), json(200, {}), json(403, {}), new Response('x', { status: 200 })]) {
    const env = await setup({ respond: () => bad.clone() });
    const snap = await env.spotify.snapshot([item('artist', 'a'), item('artist', 'b')]);
    assert.deepEqual(snap.map((s) => s.had), [null, null]);
    const out = await env.spotify.undo([gone('artist', 'a'), gone('artist', 'b')]);
    assert.equal(out.failed.length, 2);
    assert.equal(env.count('DELETE', 'library'), 0);
  }
});

test('one failing family does not spoil another', async () => {
  const env = await setup({
    respond: (c) => (c.uris[0]?.includes('playlist') ? json(403, {}) : null),
  });
  const snap = await env.spotify.snapshot([item('playlist', 'p'), item('track', 't')]);
  assert.deepEqual(snap.map((s) => s.had), [null, false]);
});

test('verification decides: DELETE that did nothing or threw', async () => {
  for (const respond of [
    (c) => (c.method === 'DELETE' ? json(200, {}) : null),
    (c) => { if (c.method === 'DELETE') throw new TypeError('net'); return null; },
  ]) {
    const env = await setup({ library: ['spotify:artist:a'], respond });
    const out = await env.spotify.undo([gone('artist', 'a')]);
    assert.equal(out.failed.length, 1);
    assert.deepEqual(out.undone, []);
  }
});

test('a lagging read after DELETE is re-checked once', async () => {
  let reads = 0;
  const env = await setup({
    library: ['spotify:artist:a'],
    respond: (c) => (c.method === 'GET' && ++reads === 2 ? json(200, [true]) : null),
  });
  assert.deepEqual(await env.spotify.undo([gone('artist', 'a')]), { undone: ['artist a'], removed: ['artist:a'], failed: [] });
  assert.equal(reads, 3);
});

test('network failure never rejects', async () => {
  const env = await setup({ respond: () => { throw new TypeError('offline'); } });
  assert.equal((await env.spotify.snapshot([item('artist', 'a')]))[0].had, null);
  assert.equal((await env.spotify.undo([gone('artist', 'a')])).failed.length, 1);
});

test('batches of 40', async () => {
  const env = await setup();
  const items = Array.from({ length: 41 }, (_, i) => item('track', `t${i}`));
  const snap = await env.spotify.snapshot(items);
  assert.deepEqual(env.calls.map((c) => c.uris.length), [40, 1]);
  for (const s of snap) env.library.add(`spotify:track:${s.id}`);
  assert.equal((await env.spotify.undo(snap)).undone.length, 41);
  assert.equal(env.count('DELETE', 'library'), 2);
});

test('expired token refreshes first; keeps refresh token when omitted', async () => {
  const env = await setup({
    stored: auth({ expiresAt: 0 }),
    respond: (c) => (tokenCall(c) ? json(200, { access_token: 'AT-new', expires_in: 3600 }) : null),
  });
  await env.spotify.snapshot([item('artist', 'a')]);
  assert.deepEqual(env.calls[0].body, { grant_type: 'refresh_token', refresh_token: 'RT-old', client_id: 'cid' });
  assert.equal(env.calls[1].token, 'AT-new');
  assert.equal(env.store.spotifyAuth.refreshToken, 'RT-old');
  assert.equal(env.store.spotifyAuth.id, 'conn1');
});

test('concurrent 401s: one refresh, rotated token saved, one retry each', async () => {
  const env = await setup({ respond: (c) => (c.token === 'AT-old' ? json(401, {}) : null) });
  const [a, b] = await Promise.all([
    env.spotify.snapshot([item('artist', 'a')]), env.spotify.snapshot([item('artist', 'b')]),
  ]);
  assert.equal(a[0].had, false);
  assert.equal(b[0].had, false);
  assert.equal(env.calls.filter(tokenCall).length, 1);
  assert.equal(env.store.spotifyAuth.refreshToken, 'RT-new');
});

test('persistent 401 retries only once', async () => {
  const env = await setup({ respond: (c) => (tokenCall(c) ? null : json(401, {})) });
  assert.equal((await env.spotify.snapshot([item('artist', 'a')]))[0].had, null);
  assert.equal(env.count('GET', 'contains'), 2);
});

test('invalid_grant clears tokens; other refresh failures keep them', async () => {
  for (const [res, kept] of [
    [json(400, { error: 'invalid_grant' }), false], [json(503, {}), true], [json(429, {}), true],
    [json(400, { error: 'invalid_client' }), true],
  ]) {
    const env = await setup({ stored: auth({ expiresAt: 0 }), respond: () => res.clone() });
    assert.equal((await env.spotify.snapshot([item('artist', 'a')]))[0].had, null);
    assert.equal(await env.spotify.isConnected(), kept);
  }
});

test('429: waits Retry-After and retries once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let hits = 0;
  const env = await setup({ respond: () => (hits++ === 0 ? json(429, {}, { 'Retry-After': '30' }) : null) });
  let done = false;
  const p = env.spotify.snapshot([item('artist', 'a')]).then((r) => { done = true; return r; });
  const flush = () => new Promise((r) => setImmediate(r));
  for (let i = 0; i < 5; i++) await flush();
  t.mock.timers.tick(29999);
  await flush();
  assert.equal(done, false);
  assert.equal(hits, 1);
  t.mock.timers.tick(1);
  assert.equal((await p)[0].had, false);
  assert.equal(hits, 2);
});

test('429: too long or missing Retry-After gives up; repeated 429 stops', async () => {
  for (const [headers, calls] of [[{ 'Retry-After': '31' }, 1], [{}, 1], [{ 'Retry-After': '0' }, 2]]) {
    const env = await setup({ respond: () => json(429, {}, headers) });
    assert.equal((await env.spotify.snapshot([item('artist', 'a')]))[0].had, null);
    assert.equal(env.calls.length, calls);
  }
});

test('nothing is logged', async (t) => {
  const spies = ['log', 'warn', 'error', 'info', 'debug'].map((m) => t.mock.method(console, m, () => {}));
  const env = await setup({ stored: null });
  await env.spotify.connect();
  await env.spotify.undo(await env.spotify.snapshot([item('artist', 'a')]));
  assert.ok(spies.every((s) => s.mock.callCount() === 0));
});
