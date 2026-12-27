import { createSoundCloud } from './lib/soundcloud.js';
import { accountState, takeSnapshot, undoSoundCloud, describe } from './lib/undo.js';
import { routeTrack, isGateDownload, matchHost } from './lib/route.js';
import { grabbers } from './lib/fast/index.js';
import * as spotify from './lib/spotify.js';

const DEFAULTS = { email: '', name: '', comments: ['🔥🔥'], cleanup: true, closeTab: true, autoApprove: true };
const ACTIVE = new Set(['working', 'needs_you', 'cleaning']);
const RUN_TIMEOUT_MIN = 10;
const SETTLE_MS = 10_000; // gates finish posting a moment after they release the file
const SECOND_SWEEP_MIN = 2;

// ---------- storage ----------
// `runs` is what the UI sees; `private` holds tab ids, snapshots and expectations, so a run survives a worker restart.
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn, fn));
const get = async (key, fallback) => (await chrome.storage.local.get(key))[key] ?? fallback;
const settings = async () => ({ ...DEFAULTS, ...(await get('settings', {})) });
const getRuns = () => get('runs', []);
const findRun = async (id) => (await getRuns()).find((r) => r.id === id);
// Only one gate tab works at a time. Direct and request-only downloads don't use one, so they run side by side.
const activeRun = async () => (await getRuns()).find((r) => r.usesTab && ACTIVE.has(r.state));
const getPriv = async (id) => (await get('private', {}))[id] ?? {};

const patchRun = (id, patch) => locked(async () => {
  const runs = await getRuns();
  const i = runs.findIndex((r) => r.id === id);
  if (i < 0) return;
  runs[i] = { ...runs[i], ...(typeof patch === 'function' ? patch(runs[i]) : patch) };
  await chrome.storage.local.set({ runs });
});
const patchPriv = (id, patch) => locked(async () => {
  const all = await get('private', {});
  all[id] = { ...all[id], ...patch };
  await chrome.storage.local.set({ private: all });
});
const addRun = (run, priv) => locked(async () => {
  const runs = [run, ...(await getRuns())].slice(0, 50);
  const keep = new Set(runs.map((r) => r.id));
  const all = Object.fromEntries(Object.entries(await get('private', {})).filter(([k]) => keep.has(k)));
  all[run.id] = priv;
  await chrome.storage.local.set({ runs, private: all });
});

// ---------- SoundCloud, through a soundcloud.com tab ----------
let helperTab = null;
let opening = null;
const ask = (tabId, msg) => chrome.tabs.sendMessage(tabId, msg);

async function openHelper() {
  const tab = await chrome.tabs.create({ url: 'https://soundcloud.com/discover', active: false });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await awake(tab.id)) { helperTab = tab.id; return tab.id; }
  }
  chrome.tabs.remove(tab.id).catch(() => {});
  throw new Error('Could not reach SoundCloud');
}

// Nothing a tab does may hold up a run: one that is asleep never answers, and never refuses either.
const inTime = (work, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('SoundCloud did not answer')), ms);
  work.then(resolve, reject).finally(() => clearTimeout(t));
});
const PING_MS = 1500;
const awake = (tabId) => inTime(ask(tabId, { type: 'sc:ping' }), PING_MS).then((r) => r === true, () => false);

// A tab that answers right now. Asked before every call, so a call itself is only ever sent once.
async function liveTab() {
  const tabs = (await chrome.tabs.query({ url: 'https://soundcloud.com/*', status: 'complete', discarded: false })).filter((t) => !t.frozen);
  return Promise.any(tabs.map(async ({ id }) => {
    if (await awake(id)) return id;
    // No bridge there: the tab predates the extension.
    await inTime(chrome.scripting.executeScript({ target: { tabId: id }, files: ['src/sc-bridge.js'] }), PING_MS);
    if (await awake(id)) return id;
    throw new Error('asleep');
  })).catch(() => null);
}

async function scCall(msg) {
  let tabId = await liveTab();
  if (tabId == null) {
    opening ??= openHelper().finally(() => { opening = null; });
    tabId = await opening;
  }
  return inTime(ask(tabId, { type: 'sc:call', ...msg }), 25_000);
}
const sc = createSoundCloud(scCall);

async function closeHelper() {
  if (helperTab == null) return;
  const id = helperTab;
  helperTab = null;
  await chrome.tabs.remove(id).catch(() => {});
}

// ---------- routing ----------
let hostsCache;
const gateHosts = async () => (hostsCache ??= await (await fetch(chrome.runtime.getURL('src/gates/hosts.json'))).json());

// The button probes a track before it can be clicked, so by the time of the click this is usually cached.
const lookups = new Map();
function lookUp(permalink) {
  const hit = lookups.get(permalink);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.result;
  const result = (async () => {
    const track = await sc.resolve(permalink);
    if (track?.kind !== 'track') throw new Error('That is not a track');
    return { track, route: routeTrack(track, await gateHosts()) };
  })();
  lookups.set(permalink, { at: Date.now(), result });
  result.catch(() => lookups.delete(permalink));
  if (lookups.size > 500) lookups.delete(lookups.keys().next().value);
  return result;
}

// ---------- run lifecycle ----------
const starting = new Map(); // two quick clicks are one run
function startRun(permalink) {
  if (!starting.has(permalink)) starting.set(permalink, newRun(permalink).finally(() => starting.delete(permalink)));
  return starting.get(permalink);
}
async function newRun(permalink) {
  const existing = (await getRuns()).find((r) => r.permalink === permalink && (r.state === 'queued' || ACTIVE.has(r.state)));
  if (existing) return existing.id;
  const { track, route } = await lookUp(permalink);
  if (route.kind === 'none') throw new Error('This track has no free download');
  if (route.kind === 'link') {
    await chrome.tabs.create({ url: route.url });
    return null;
  }
  const id = crypto.randomUUID();
  await addRun({
    id, trackId: track.id, title: track.title, artist: track.user?.username ?? '', permalink,
    gateUrl: route.url ?? null, gateHost: route.host, state: 'working', detail: 'Getting the file', usesTab: false,
    startedAt: Date.now(), finishedAt: null, filename: null, undone: [], leftovers: [],
  }, { route, secret: track.secret_token });
  await touch(id);
  quickRun(id).catch((e) => finishRun(id, String(e.message ?? e)));
  return id;
}

// SoundCloud's own download, or a gate that plain requests can get through. Otherwise the run waits for a tab.
async function quickRun(id) {
  const run = await findRun(id);
  const { route, secret } = await getPriv(id);
  let url;
  if (route.kind === 'direct') {
    url = await sc.downloadUrl(run.trackId, secret);
    if (!url) throw new Error('SoundCloud did not return the file. Try again');
  } else {
    const grab = grabbers[route.host];
    const { email, name } = await settings();
    const r = grab ? await grab(route.url, { email: email.trim(), name: name.trim() }).catch((e) => ({ fallback: String(e.message ?? e) })) : {};
    if (!r.url) {
      if ((await findRun(id))?.state !== 'working') return; // cancelled meanwhile
      await patchRun(id, { state: 'queued', usesTab: true, detail: 'Waiting for the current download' });
      await chrome.alarms.clear(`timeout:${id}`); // the clock starts when its tab opens
      return pump();
    }
    url = r.url;
  }
  if ((await findRun(id))?.state !== 'working') return; // cancelled meanwhile
  const downloadId = await chrome.downloads.download({ url });
  await patchPriv(id, { downloadId });
  if ((await findRun(id))?.state !== 'working') return void chrome.downloads.cancel(downloadId).catch(() => {});
  await patchRun(id, { detail: 'Downloading' });
  await checkDownload(downloadId);
}

let gateTab = null; // settles once the new tab's id is stored; its page can say hello sooner than that
let pumping = Promise.resolve();
const pump = () => (pumping = pumping.then(pumpOnce, pumpOnce));
async function pumpOnce() {
  if (await activeRun()) return;
  const runs = await getRuns();
  const next = runs.filter((r) => r.state === 'queued').pop();
  if (!next) return runs.some((r) => ACTIVE.has(r.state)) ? undefined : closeHelper();
  await touch(next.id);
  await patchRun(next.id, { state: 'working', detail: `Opening ${next.gateHost}` });
  try {
    const { route } = await getPriv(next.id);
    const comments = (await settings()).comments.filter((c) => c.trim().length > 1); // gates refuse a single character
    const comment = comments[Math.floor(Math.random() * comments.length)] ?? '🔥🔥';
    gateTab = chrome.tabs.create({ url: route.url, active: false })
      .then((tab) => patchPriv(next.id, { tabId: tab.id, comment }));
    await gateTab;
    if ((await settings()).cleanup) before(next.id);
  } catch (e) {
    await finishRun(next.id, String(e.message ?? e));
  }
}

// The slow half of the "before" picture, taken while the gate page loads. gate:expect waits for it and fills in the rest.
const early = new Map();
function before(id) {
  const work = accountState(sc).then((snapshot) => patchPriv(id, { snapshot })).catch(() => {}); // gate:expect tries again
  early.set(id, work.finally(() => early.delete(id)));
}

const touch = (id) => chrome.alarms.create(`timeout:${id}`, { delayInMinutes: RUN_TIMEOUT_MIN });

// Called once per run when the file has landed, or with `error` when it won't.
async function finishRun(id, error = null) {
  const run = await findRun(id);
  if (!run || !['working', 'needs_you', 'queued'].includes(run.state)) return;
  if (run.usesTab && run.state !== 'queued') await setPopups(null, false);
  const priv = await getPriv(id);
  const s = await settings();
  await patchPriv(id, { error });
  if (error && !run.why) await patchRun(id, { why: `Last step: ${run.detail}` });
  if (error === 'Cancelled' && priv.downloadId != null) chrome.downloads.cancel(priv.downloadId).catch(() => {});
  // A gate left open after a failure could still act on the account with nothing left to undo it.
  const close = () => { if (priv.tabId && (s.closeTab || error)) chrome.tabs.remove(priv.tabId).catch(() => {}); };
  const inPage = s.cleanup && (priv.expect ?? []).some((i) => i.platform === 'gate');
  if (!inPage) close();
  const undoable = (priv.expect ?? []).length > 0;
  if (!undoable || !s.cleanup) {
    await patchRun(id, {
      leftovers: undoable ? (priv.expect.map((i) => ({ label: describe(i), url: linkFor(i, run) }))) : [],
      ...endState(error),
    });
    await chrome.alarms.clear(`timeout:${id}`);
    return void pump();
  }
  // Backup if the worker is stopped: repeats until the first sweep has finished.
  await chrome.alarms.create(`sweep1:${id}`, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
  // The file is there, so the UI already calls this run downloaded (or failed); the cleanup needs nothing from the user.
  await patchRun(id, { state: 'cleaning', detail: error ?? 'Downloaded', failed: !!error });
  await chrome.alarms.clear(`timeout:${id}`);
  if (inPage) {
    // Some sites only take this from their own page, so it has to happen before the tab goes.
    const asked = priv.tabId ? inTime(ask(priv.tabId, { type: 'gate:undo', runId: id }), 15_000) : Promise.reject(new Error('no tab'));
    await patchPriv(id, { gateUndo: await asked.catch(() => null) });
    close();
  }
  const wait = SETTLE_MS - (Date.now() - (priv.downloadingAt ?? Date.now()));
  setTimeout(() => sweep(id, 1), Math.max(500, wait));
}

const endState = (error) => ({
  state: error ? 'failed' : 'done', detail: error ?? 'Downloaded', finishedAt: Date.now(),
});
const linkFor = (i, run) => i.url ?? (i.platform === 'spotify' ? spotify.webUrl(i) : run.permalink);

// Pass 1 runs right after the file lands. Pass 2, two minutes later, catches what a gate did late: Hypeddit only follows
// on Spotify once the download has started. Pass 3 is the user's Retry, limited to what failed.
const sweeping = new Set();
async function sweep(id, n) {
  if (sweeping.has(id)) return;
  sweeping.add(id);
  try {
    const run = await findRun(id);
    const priv = await getPriv(id);
    if (priv.gateUndo?.untouched) priv.expect = []; // the gate was never let in, so there is nothing to look for
    if (!run || (n === 1 && run.state !== 'cleaning')) return void (await chrome.alarms.clear(`sweep1:${id}`));
    if (n > 1 && ACTIVE.has(run.state)) return;
    const removed = priv.removed ?? [];
    const only = n === 3 ? priv.retry ?? null : null; // null: nothing could be checked last time
    const expect = priv.expect ?? [];
    const track = { id: run.trackId, permalink: run.permalink };
    const undone = [];
    let leftovers = [];
    let retry = null;
    try {
      const r = await undoSoundCloud(sc, track, expect, priv.snapshot, priv.comment, { only, removed });
      removed.push(...r.removed);
      undone.push(...r.undone);
      leftovers.push(...r.failed.map(({ label, url }) => ({ label, url, retry: true })));
      retry = r.failed.map((f) => f.key);
    } catch {
      leftovers.push(...expect.filter((i) => i.platform === 'soundcloud').map((i) => ({ label: describe(i), url: linkFor(i, run), retry: true })));
    }
    const spotifyKey = (i) => `${i.kind}:${i.id}`;
    const sp = (priv.spotify ?? []).filter((i) => !removed.includes(spotifyKey(i)) && (n < 3 || !priv.spotifyRetry || priv.spotifyRetry.includes(spotifyKey(i))));
    let spotifyRetry = [];
    if (sp.length) {
      try {
        const r = await spotify.undo(sp);
        undone.push(...r.undone);
        leftovers.push(...r.failed.map((f) => ({ ...f, retry: true })));
        removed.push(...r.removed);
        spotifyRetry = sp.filter((i) => r.failed.some((f) => f.url === spotify.webUrl(i))).map(spotifyKey);
      } catch {
        spotifyRetry = null;
        leftovers.push(...sp.map((i) => ({ label: describe(i), url: linkFor(i, run), retry: true })));
      }
    }
    undone.push(...(priv.gateUndo?.undone ?? []));
    leftovers.push(...expect.filter((i) => i.platform === 'other' || (i.platform === 'gate' && !priv.gateUndo?.ok)).map((i) => ({ label: i.label, url: i.url })));
    leftovers = leftovers.filter((l, i) => leftovers.findIndex((m) => m.label === l.label && m.url === l.url) === i);
    await patchPriv(id, { removed, retry, spotifyRetry });
    if (n === 1) await chrome.alarms.create(`sweep2:${id}`, { delayInMinutes: SECOND_SWEEP_MIN });
    await patchRun(id, (r) => ({
      undone: [...new Set([...r.undone, ...undone])], leftovers, ...(n === 1 ? endState(priv.error) : {}),
    }));
    await chrome.alarms.clear(`sweep1:${id}`);
  } finally {
    sweeping.delete(id);
    pump();
  }
}

// ---------- downloads ----------
async function runForDownload(downloadId) {
  const priv = await get('private', {});
  const id = Object.keys(priv).find((k) => priv[k].downloadId === downloadId);
  const run = id && (await findRun(id));
  return run && ['working', 'needs_you'].includes(run.state) ? run : null;
}

async function checkDownload(downloadId) {
  const run = await runForDownload(downloadId);
  if (!run) return;
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (item?.state === 'complete') {
    await patchRun(run.id, { filename: item.filename.split(/[\\/]/).pop() });
    await finishRun(run.id);
  } else if (item?.state === 'interrupted') {
    await finishRun(run.id, item.error === 'USER_CANCELED' ? 'Cancelled' : 'The download stopped. Try again');
  }
}

chrome.downloads.onCreated.addListener(async (item) => {
  if (item.byExtensionId === chrome.runtime.id) return; // started by quickRun, which tracks it itself
  const run = await activeRun();
  if (!run || run.state === 'cleaning') return;
  const priv = await getPriv(run.id);
  if (!priv.downloadingAt || priv.downloadId != null) return;
  if (!isGateDownload(item, run.gateHost, Date.now() - priv.downloadingAt)) return;
  await patchPriv(run.id, { downloadId: item.id });
  await patchRun(run.id, { state: 'working', detail: 'Downloading' });
  await checkDownload(item.id);
});
chrome.downloads.onChanged.addListener((d) => { if (d.state) checkDownload(d.id); });

// ---------- popups ----------
// Lets the current gate open its sign-in window. Removed again as soon as the step is over.
async function setPopups(host, allow) {
  await chrome.contentSettings.popups.clear({});
  if (!allow) return;
  for (const primaryPattern of [`https://${host}/*`, `https://www.${host}/*`]) {
    await chrome.contentSettings.popups.set({ primaryPattern, setting: 'allow' });
  }
}

// ---------- messages from gate pages ----------
async function onGate(msg, tab) {
  await gateTab?.catch(() => {});
  const run = await activeRun();
  const priv = run && (await getPriv(run.id));
  // A gate the user has just clicked in may open SoundCloud's approval in a window of its own.
  const own = (id) => id === priv.tabId || (msg.type === 'gate:consent' && openedBy.get(id) === priv.tabId);
  const mine = run && tab && own(tab.id) && run.state !== 'cleaning';
  if (msg.type === 'gate:hello') {
    if (!mine || priv.downloadingAt) return { run: null };
    const s = await settings();
    return { run: { id: run.id, trackId: run.trackId, title: run.title, settings: { email: s.email, name: s.name, comment: priv.comment, cleanup: s.cleanup } } };
  }
  if (!mine) return { ok: false };
  await touch(run.id);
  switch (msg.type) {
    case 'gate:status':
      await patchRun(run.id, { state: 'working', detail: msg.detail });
      return { ok: true };
    case 'gate:expect': {
      await early.get(run.id);
      priv.snapshot ??= (await getPriv(run.id)).snapshot;
      const known = new Set((priv.expect ?? []).map((i) => JSON.stringify(i)));
      const fresh = msg.items.filter((i) => !known.has(JSON.stringify(i)));
      const track = { id: run.trackId, permalink: run.permalink };
      const s = await settings();
      // Without a "before" we could not undo safely, so stop here while nothing has been posted yet.
      const snapshot = s.cleanup ? await takeSnapshot(sc, track, msg.items, priv.snapshot) : priv.snapshot;
      const seen = new Set((priv.spotify ?? []).map((i) => `${i.kind}:${i.id}`)); // keep the first "before"
      const sp = fresh.filter((i) => i.platform === 'spotify' && !seen.has(`${i.kind}:${i.id}`));
      const spotifySnap = sp.length ? await spotify.snapshot(sp).catch(() => sp.map((i) => ({ ...i, had: null }))) : [];
      await patchPriv(run.id, {
        snapshot, expect: [...(priv.expect ?? []), ...fresh], spotify: [...(priv.spotify ?? []), ...spotifySnap],
      });
      return { ok: true };
    }
    case 'gate:popups':
      await setPopups(run.gateHost, !!msg.allow);
      await patchPriv(run.id, { closePopups: !!msg.allow && !!msg.autoClose });
      return { ok: true };
    case 'gate:perform': {
      // Only something the gate declared, on a track whose earlier state we know.
      const url = msg.url ?? run.permalink;
      const declared = (priv.expect ?? []).some((i) => i.platform === 'soundcloud' && i.kind === msg.kind && (i.url ?? run.permalink) === url);
      if (!declared || !['repost', 'like'].includes(msg.kind)) return { ok: false, error: 'not declared' };
      const trackId = priv.snapshot?.tracks?.[url]?.id ?? (await sc.resolve(url)).id;
      if (msg.kind === 'repost') await sc.repost(trackId);
      else await sc.like((await sc.me()).id, trackId);
      return { ok: true };
    }
    case 'gate:consent':
      // SoundCloud's "Allow access" page, reached from the gate in the same tab.
      if ((await settings()).autoApprove && matchHost(msg.redirectUri, { [run.gateHost]: 1 })) return { approve: true };
      await patchRun(run.id, { state: 'needs_you', detail: `Allow ${run.gateHost} on SoundCloud to continue` });
      await focusTab(tab.id);
      return { approve: false };
    case 'gate:show':
      await focusTab(tab.id);
      return { ok: true };
    case 'gate:needsYou':
      await patchRun(run.id, { state: 'needs_you', detail: msg.reason });
      await focusTab(tab.id);
      return { ok: true };
    case 'gate:downloading':
      await patchPriv(run.id, { downloadingAt: Date.now() });
      await patchRun(run.id, { state: 'working', detail: 'Getting the file' });
      await chrome.alarms.create(`timeout:${run.id}`, { delayInMinutes: 1.5 });
      return { ok: true };
    case 'gate:file': {
      if (!/^https:/.test(msg.url)) return { ok: false };
      await patchPriv(run.id, { downloadingAt: Date.now() });
      const downloadId = await chrome.downloads.download({ url: msg.url });
      await patchPriv(run.id, { downloadId });
      await patchRun(run.id, { state: 'working', detail: 'Downloading' });
      await checkDownload(downloadId);
      return { ok: true };
    }
    case 'gate:fail':
      // `tell` marks a reason the user can do something with. The rest is a tooltip, for bug reports.
      await patchRun(run.id, { why: msg.tell ? null : msg.reason });
      await finishRun(run.id, msg.tell ? msg.reason : `Could not get the file from ${run.gateHost}`);
      return { ok: true };
  }
  return { ok: false };
}

async function focusTab(tabId) {
  const t = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (t) await chrome.windows.update(t.windowId, { focused: true });
}

// ---------- messages from our own UI ----------
async function onUi(msg) {
  switch (msg.type) {
    case 'run:start': return { ok: true, runId: await startRun(msg.permalink) };
    case 'run:cancel': {
      const run = await findRun(msg.runId);
      if (run?.state === 'queued') await patchRun(run.id, endState('Cancelled'));
      else await finishRun(msg.runId, 'Cancelled');
      return { ok: true };
    }
    case 'run:focus': {
      const { tabId } = await getPriv(msg.runId);
      if (tabId) await focusTab(tabId);
      return { ok: true };
    }
    case 'run:cleanup': await sweep(msg.runId, 3); return { ok: true };
    case 'track:probe': {
      const { route } = await lookUp(msg.permalink);
      return { kind: route.kind, host: route.host };
    }
    case 'spotify:connect': await spotify.connect(); return { ok: true };
    case 'spotify:disconnect': await spotify.disconnect(); return { ok: true };
    case 'spotify:status': return { connected: await spotify.isConnected() };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || typeof msg?.type !== 'string') return;
  if (msg.type === 'gate:sleep') {
    setTimeout(reply, Math.min(Number(msg.ms) || 0, 1000));
    return true;
  }
  const work = msg.type.startsWith('gate:') ? onGate(msg, sender.tab) : onUi(msg);
  work.then(reply, (e) => reply({ ok: false, error: String(e?.message ?? e) }));
  return true;
});

// ---------- housekeeping ----------
chrome.alarms.onAlarm.addListener(async ({ name }) => {
  const [kind, id] = name.split(':');
  if (kind === 'sweep1') await sweep(id, 1);
  else if (kind === 'sweep2') await sweep(id, 2);
  else if (kind === 'timeout') {
    const { downloadId } = await getPriv(id);
    if (downloadId != null) {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item?.state === 'in_progress') return void touch(id); // big WAV on a slow connection
    }
    await finishRun(id, downloadId == null ? 'The download page took too long. Try again' : 'The download did not finish. Try again');
  }
});

// Links a gate opens just so they count as visited. (A tab's openerTabId is no use here: for a gate working in the
// background it names whichever tab the user is looking at.)
const openedBy = new Map(); // tab -> the tab that opened it
chrome.webNavigation.onCreatedNavigationTarget.addListener(async ({ sourceTabId, tabId }) => {
  openedBy.set(tabId, sourceTabId);
  const run = await activeRun();
  if (!run) return;
  const priv = await getPriv(run.id);
  if (priv.closePopups && priv.tabId === sourceTabId) setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 1500);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  openedBy.delete(tabId);
  if (tabId === helperTab) helperTab = null;
  const run = await activeRun();
  if (!run || run.state === 'cleaning') return;
  const priv = await getPriv(run.id);
  if (priv.tabId === tabId && priv.downloadId == null) await finishRun(run.id, 'The download tab was closed');
});

// Picks up whatever a browser restart or an extension reload cut off. Both can drop alarms and tab ids.
async function recover() {
  await setPopups(null, false);
  for (const r of await getRuns()) {
    if (r.state === 'cleaning') {
      await chrome.alarms.create(`sweep1:${r.id}`, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
      sweep(r.id, 1);
    } else if (ACTIVE.has(r.state)) {
      const { downloadId } = await getPriv(r.id);
      if (downloadId != null) {
        await touch(r.id);
        await checkDownload(downloadId);
      } else await finishRun(r.id, 'Chrome closed before this finished. Try again');
    }
  }
  await pump();
}
chrome.runtime.onStartup.addListener(recover);
chrome.runtime.onInstalled.addListener(recover);
