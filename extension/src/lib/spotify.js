// Removes Spotify follows/saves that a download gate added. PKCE with our app's client ID, which is public (no secret).
// Docs checked 2026-12-23:
//   https://developer.spotify.com/documentation/web-api/reference/check-library-contains  GET    /me/library/contains?uris= (max 40)
//   https://developer.spotify.com/documentation/web-api/reference/remove-library-items    DELETE /me/library?uris=          (max 40)
//   https://developer.spotify.com/documentation/web-api/references/changes/february-2026  old /me/following, /followers removed
//   https://developer.spotify.com/documentation/web-api/concepts/scopes
//   https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow
//   https://developer.spotify.com/documentation/web-api/tutorials/refreshing-tokens        rotation; 180 day lifetime
//   https://developer.spotify.com/documentation/web-api/concepts/redirect_uri             exact match

const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const CLIENT_ID = 'e9ef21ccbff845868079c3d2ea0fd0cc'; // "Free DL cleanup"
const KEY = 'spotifyAuth';
const BATCH = 40;
const MAX_RETRY_AFTER = 30;
const TIMEOUT_MS = 15000;
const VERIFY_DELAY_MS = 1500;
const SCOPES = [
  'user-library-read', 'user-library-modify', // tracks, albums
  'user-follow-read', 'user-follow-modify',   // artists, users
  'playlist-read-private', 'playlist-modify-public', // playlists
].join(' ');
// Batched per family so that a scope or ID problem in one cannot spoil another.
const FAMILY = { track: 'library', album: 'library', artist: 'follow', user: 'follow', playlist: 'playlist' };

export function redirectUri() {
  return chrome.identity.getRedirectURL('spotify');
}

export function webUrl(item) {
  return `https://open.spotify.com/${encodeURIComponent(item.kind)}/${encodeURIComponent(item.id)}`;
}

const loadAuth = async () => (await chrome.storage.local.get(KEY))[KEY] || null;
const saveAuth = (auth) => chrome.storage.local.set({ [KEY]: auth });

export async function isConnected() {
  return Boolean((await loadAuth())?.refreshToken);
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const random = (n) => base64url(crypto.getRandomValues(new Uint8Array(n)));

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && typeof data.access_token === 'string', data };
}

const tokensFrom = (data) => ({
  accessToken: data.access_token,
  expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
});

export const disconnect = () => chrome.storage.local.remove(KEY);

export async function connect() {
  const verifier = random(64);
  const state = random(16);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const redirect = redirectUri();
  const url = `${AUTHORIZE_URL}?${new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirect,
    state,
    scope: SCOPES,
    code_challenge_method: 'S256',
    code_challenge: base64url(new Uint8Array(digest)),
  })}`;

  const result = await chrome.identity.launchWebAuthFlow({ url, interactive: true }).catch(() => null);
  if (!result) throw new Error('Spotify was not connected.');
  const back = new URL(result).searchParams;
  const code = back.get('code');
  if (back.get('state') !== state || back.get('error') || !code) throw new Error('Spotify was not connected.');

  const { ok, data } = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirect,
    client_id: CLIENT_ID,
    code_verifier: verifier,
  }).catch(() => ({ data: {} }));
  if (!ok || !data.refresh_token) throw new Error('Could not connect to Spotify. Try again.');
  // Spotify lets anyone sign in, then refuses accounts the app's tier doesn't cover.
  const check = await fetch(`${API}/me/library/contains?${query(['spotify:track:4uLU6hMCjMI75M1A2tKUQC'])}`, {
    headers: { Authorization: `Bearer ${data.access_token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => null);
  if (check?.status === 403) throw new Error('This Spotify account does not have access yet.');
  // id marks this sign-in: a snapshot is only trusted by undo under the same one (it may be another account).
  await saveAuth({ id: random(12), clientId: CLIENT_ID, refreshToken: data.refresh_token, ...tokensFrom(data) });
}

let refreshing = null;

// Single-flight. Spotify rotates refresh tokens, so two concurrent refreshes would break the sign-in.
function refresh(staleAccessToken) {
  refreshing ??= (async () => {
    const auth = await loadAuth();
    if (!auth?.refreshToken) return null;
    // Someone else already refreshed since the caller's token was read.
    if (auth.accessToken !== staleAccessToken && auth.expiresAt > Date.now() + 60000) return auth;
    const { ok, status, data } = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: auth.refreshToken,
      client_id: auth.clientId,
    });
    // The user may have signed in again while we waited: never overwrite or erase that.
    const current = await loadAuth();
    if (current?.refreshToken !== auth.refreshToken) return current;
    if (ok) {
      const next = { ...auth, ...tokensFrom(data), refreshToken: data.refresh_token || auth.refreshToken };
      await saveAuth(next);
      return next;
    }
    // Expired (180 days), revoked or replaced. Other failures are transient, so keep the tokens.
    if (status === 400 && data.error === 'invalid_grant') await chrome.storage.local.remove(KEY);
    return null;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// Returns the Response, or null when no request could be completed. `connId` pins the sign-in.
async function api(method, path, connId) {
  let auth = await loadAuth();
  if (auth && !(auth.expiresAt > Date.now() + 60000)) auth = await refresh(auth.accessToken);
  let retried401 = false;
  let retried429 = false;
  while (auth?.accessToken && auth.id === connId) {
    const res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 && !retried401) {
      retried401 = true;
      auth = await refresh(auth.accessToken);
      continue;
    }
    if (res.status === 429 && !retried429) {
      const header = res.headers.get('Retry-After');
      const wait = header ? Number(header) : NaN;
      if (wait >= 0 && wait <= MAX_RETRY_AFTER) {
        retried429 = true;
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        continue;
      }
    }
    return res;
  }
  return null;
}

function uriOf(item) {
  if (!Object.hasOwn(FAMILY, item.kind) || typeof item.id !== 'string') return null;
  const valid = item.kind === 'user' ? /^[^\s,:/?#]+$/ : /^[A-Za-z0-9]+$/;
  return valid.test(item.id) ? `spotify:${item.kind}:${item.id}` : null;
}

function batches(uris) {
  const families = new Map();
  for (const uri of new Set(uris)) {
    const family = FAMILY[uri.split(':')[1]];
    if (!families.has(family)) families.set(family, []);
    families.get(family).push(uri);
  }
  const out = [];
  for (const list of families.values()) {
    for (let i = 0; i < list.length; i += BATCH) out.push(list.slice(i, i + BATCH));
  }
  return out;
}

const query = (uris) => new URLSearchParams({ uris: uris.join(',') }).toString();

// Map of uri -> boolean. A URI is absent when its state could not be determined.
async function contains(uris, connId) {
  const present = new Map();
  for (const batch of batches(uris)) {
    try {
      const res = await api('GET', `/me/library/contains?${query(batch)}`, connId);
      if (res?.status !== 200) continue;
      const flags = await res.json();
      if (!Array.isArray(flags) || flags.length !== batch.length) continue;
      batch.forEach((uri, i) => { if (typeof flags[i] === 'boolean') present.set(uri, flags[i]); });
    } catch {
      // unknown
    }
  }
  return present;
}

const isSpotify = (item) => !item.platform || item.platform === 'spotify';

// Never rejects for API trouble: anything it cannot determine gets had:null. Non-Spotify items pass through as is.
// Store the returned objects verbatim: undo() needs their spotifyConn field. Compare had with ===.
export async function snapshot(items) {
  const connId = (await loadAuth())?.id;
  const present = connId
    ? await contains(items.filter(isSpotify).map(uriOf).filter(Boolean), connId)
    : new Map();
  return items.map((item) => (isSpotify(item)
    ? { ...item, had: present.get(uriOf(item)) ?? null, spotifyConn: connId ?? null }
    : item));
}

// Takes the objects snapshot() returned. Non-Spotify items are ignored.
// `removed` lists the kind:id of everything it took out.
export async function undo(snapshotItems) {
  const undone = [];
  const removed = [];
  const failed = [];
  const fail = (item) => failed.push({ label: labelOf(item), url: webUrl(item) });
  const connId = (await loadAuth())?.id;

  const candidates = new Map(); // uri -> item
  const unknown = new Map();
  const existing = new Set(); // had before the run
  for (const item of snapshotItems.filter(isSpotify)) {
    const uri = uriOf(item);
    const key = uri ?? `${item.kind}:${item.id}`;
    if (item.had === true) existing.add(key);
    else if (item.had === false && uri && connId && item.spotifyConn === connId) candidates.set(uri, item);
    else unknown.set(key, item);
  }
  // Any "had it already" record wins over a conflicting one for the same thing.
  for (const key of existing) {
    candidates.delete(key);
    unknown.delete(key);
  }
  for (const [key, item] of unknown) if (!candidates.has(key)) fail(item);
  if (!candidates.size) return { undone, removed, failed };

  const before = await contains([...candidates.keys()], connId);
  const toRemove = [];
  for (const [uri, item] of candidates) {
    if (before.get(uri) === true) toRemove.push(uri);
    else if (!before.has(uri)) fail(item);
  }

  for (const batch of batches(toRemove)) {
    try {
      await api('DELETE', `/me/library?${query(batch)}`, connId);
    } catch {
      // the verification below decides
    }
  }
  const after = toRemove.length ? await contains(toRemove, connId) : new Map();
  // Reads can lag behind a delete: look once more before calling it a leftover.
  const lagging = toRemove.filter((uri) => after.get(uri) !== false);
  if (lagging.length) {
    await new Promise((resolve) => setTimeout(resolve, VERIFY_DELAY_MS));
    for (const [uri, value] of await contains(lagging, connId)) after.set(uri, value);
  }
  for (const uri of toRemove) {
    const item = candidates.get(uri);
    if (after.get(uri) === false) { undone.push(labelOf(item)); removed.push(`${item.kind}:${item.id}`); }
    else fail(item);
  }
  return { undone, removed, failed };
}

function labelOf(item) {
  return item.label || `Spotify ${item.kind} ${item.id}`;
}
