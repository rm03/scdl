// Content script: adds a "Free DL" button to tracks on soundcloud.com.
(() => {
  'use strict';
  if (window.__scdlButton) return;
  window.__scdlButton = true;

  const ORIGIN = 'https://soundcloud.com';
  const ITEMS = '.trackItem, .soundBadge, .audibleTile, .badgeList__item, .sound, .searchItem';
  const TITLE_LINKS = 'a.trackItem__trackTitle, a.soundTitle__title, a.playableTile__mainHeading, a.audibleTile__heading';
  const ART_LINKS = 'a.sound__coverArt, a.playableTile__artworkLink, a.audibleTile__artworkLink';
  const RESERVED_USERS = new Set(['you', 'discover', 'tags', 'search', 'stream', 'charts', 'settings', 'messages',
    'notifications', 'upload', 'pages', 'people', 'stations', 'feed', 'jobs', 'mobile', 'imprint']);
  const RESERVED_SLUGS = new Set(['tracks', 'popular-tracks', 'albums', 'sets', 'reposts', 'likes', 'followers',
    'following', 'comments', 'spotlight', 'toptracks']);
  const MAX_PROBES = 4;
  const RETRY_AFTER_MS = 60000;
  const BUSY = new Set(['queued', 'working']);
  // SoundCloud's new track page lives in a frame at /n/<artist>/<track>, with its own copy of this script.
  const IN_FRAME = location.pathname.startsWith('/n/');

  const probes = new Map();   // permalink -> {kind, host, at, failed}
  const queue = [];           // permalinks waiting for a probe
  const pending = new Set();  // queued or in flight
  const local = new Map();    // permalink -> optimistic/failed state not (yet) in storage
  const watched = new WeakMap(); // observed item element -> permalink
  let runs = new Map();       // permalink -> newest run
  let inFlight = 0;
  let scanTimer = 0;
  let dead = false;

  const ICONS = {
    download: '<path d="M7.25 1.5h1.5v7.19l2.22-2.22 1.06 1.06L8 11.56 3.97 7.53l1.06-1.06 2.22 2.22V1.5zM2.5 13h11v1.5h-11V13z" fill="currentColor"/>',
    check: '<path d="M6.2 12.3 2.4 8.5l1.1-1.1 2.7 2.7 6.3-6.3 1.1 1.1-7.4 7.4z" fill="currentColor"/>',
    spinner: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray="22 13"/>',
    alert: '<path d="M7.25 2.5h1.5v7h-1.5v-7zM8 11.25a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 0 1 0-2.2z" fill="currentColor"/>',
    hand: '<path d="M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2zm0 1.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM8 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4z" fill="currentColor"/>',
    link: '<path d="M9 2h5v5h-1.5V4.56L7.53 9.53 6.47 8.47l4.97-4.97H9V2zM3 4h4v1.5H3.5v7h7V9H12v5H2V4h1z" fill="currentColor"/>',
  };

  function normalize(href) {
    let url;
    try { url = new URL(href, ORIGIN); } catch { return null; }
    if (url.hostname.replace(/^(www|m)\./, '') !== 'soundcloud.com') return null;
    const parts = url.pathname.replace(/^\/n\//, '/').split('/').filter(Boolean);
    if (parts.length < 2 || parts.length > 3) return null;
    const [user, slug, secret] = parts;
    if (RESERVED_USERS.has(user) || RESERVED_SLUGS.has(slug)) return null;
    if (secret !== undefined && !secret.startsWith('s-')) return null;
    return `${ORIGIN}/${parts.join('/')}`;
  }

  function alive() {
    if (dead) return false;
    try { if (chrome.runtime.id) return true; } catch { /* invalidated */ }
    shutdown();
    return false;
  }

  function shutdown() {
    if (dead) return;
    dead = true;
    mutations.disconnect();
    visibility.disconnect();
    clearTimeout(scanTimer);
    queue.length = 0;
    document.querySelectorAll('.scdl-btn').forEach((b) => b.remove());
    window.__scdlButton = false;
  }

  async function send(message) {
    if (!alive()) return null;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      if (/context invalidated/i.test(String(error))) { shutdown(); return null; }
      return { ok: false, error: 'The extension did not respond. Try again.' };
    }
  }

  // ---- probing ----
  function needsProbe(permalink) {
    const known = probes.get(permalink);
    return !pending.has(permalink) && (!known || (known.failed && Date.now() - known.at > RETRY_AFTER_MS));
  }

  function enqueue(permalink) {
    if (!needsProbe(permalink)) return;
    pending.add(permalink);
    queue.push(permalink);
    pump();
  }

  function pump() {
    while (!dead && inFlight < MAX_PROBES && queue.length) {
      const permalink = queue.shift();
      inFlight++;
      send({ type: 'track:probe', permalink }).then((reply) => {
        inFlight--;
        pending.delete(permalink);
        if (dead) return;
        const ok = reply && typeof reply.kind === 'string';
        probes.set(permalink, ok ? { kind: reply.kind, host: reply.host } : { kind: 'none', failed: true, at: Date.now() });
        schedule();
        pump();
      });
    }
  }

  const visibility = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      visibility.unobserve(entry.target);
      const permalink = watched.get(entry.target);
      watched.delete(entry.target);
      if (permalink) enqueue(permalink);
    }
  });

  function watch(element, permalink) {
    if (watched.get(element) === permalink || !needsProbe(permalink)) return;
    watched.set(element, permalink);
    visibility.unobserve(element); // re-observing forces a fresh intersection report
    visibility.observe(element);
  }

  // ---- finding tracks ----
  function itemPermalink(item) {
    const link = item.querySelector(TITLE_LINKS) || item.querySelector(ART_LINKS);
    if (link) return normalize(link.getAttribute('href'));
    if (!item.matches('.audibleTile, .badgeList__item')) return null;
    for (const a of item.querySelectorAll('a[href]')) {
      const permalink = normalize(a.getAttribute('href'));
      if (permalink) return permalink;
    }
    return null;
  }

  function targets() {
    const found = [];
    if (IN_FRAME) {
      // Its class names are generated, so go by the "more" menu that sits next to the comment box.
      for (const menu of document.querySelectorAll('button[id^="desktop-menu-button"]')) {
        const bar = menu.parentElement;
        if (bar.previousElementSibling?.querySelector(':scope > form input')) found.push({ host: bar, observe: bar, permalink: normalize(location.pathname), variant: 'bar' });
      }
      return found;
    }
    for (const actions of document.querySelectorAll('.soundActions')) {
      const bar = actions.querySelector('.sc-button-group');
      if (!bar || actions.closest('.playableTile, .audibleTile')) continue;
      const item = actions.closest(ITEMS);
      const onTrackPage = !item && actions.closest('.listenEngagement');
      if (!item && !onTrackPage) continue;
      const permalink = item ? itemPermalink(item) : normalize(location.pathname);
      const small = bar.classList.contains('sc-button-group-small');
      found.push({ host: bar, observe: item || bar, permalink, variant: small ? 'small' : 'bar' });
    }
    for (const tile of document.querySelectorAll('.audibleTile, .badgeList__item')) {
      if (tile.matches('.badgeList__item') && tile.querySelector('.audibleTile')) continue;
      const host = tile.querySelector('.playableTile__artwork, .audibleTile__artwork') || tile;
      found.push({ host, observe: tile, permalink: itemPermalink(tile), variant: 'tile' });
    }
    return found;
  }

  // ---- rendering ----
  function view(permalink) {
    const state = local.get(permalink) || runs.get(permalink);
    if (state) {
      const reason = state.detail || '';
      const finished = state.failed ? 'failed' : 'done'; // cleaning up after the download is not worth a word
      switch (state.state === 'cleaning' ? finished : state.state) {
        case 'needs_you': return { key: 'needs_you', icon: 'hand', label: 'Your turn', title: reason || 'Finish a step in the download tab' };
        case 'done': return { key: 'done', icon: 'check', label: 'Downloaded', title: 'Downloaded. Click to download again' };
        case 'failed': return { key: 'failed', icon: 'alert', label: 'Retry', title: reason || 'Download failed. Click to retry' };
        default:
          if (BUSY.has(state.state)) return { key: 'working', icon: 'spinner', label: 'Working', title: state.state === 'queued' ? 'Waiting for another download' : 'Downloading' };
      }
    }
    const probe = probes.get(permalink);
    if (probe?.kind === 'direct' || probe?.kind === 'gate') {
      const via = probe.kind === 'gate' && probe.host ? ` through ${probe.host}` : '';
      return { key: 'ready', icon: 'download', label: 'Free DL', title: `Download this track${via}` };
    }
    if (probe?.kind === 'link') {
      return { key: 'link', icon: 'link', label: 'Link', title: `Open the download link${probe.host ? ` on ${probe.host}` : ''}` };
    }
    return null;
  }

  function createButton(permalink, variant) {
    const button = document.createElement('button');
    button.type = 'button';
    const size = variant === 'bar' ? 'sc-button-medium' : 'sc-button-small';
    button.className = `scdl-btn scdl-btn--${variant} sc-button sc-button-secondary ${size}`;
    if (variant !== 'bar') button.classList.add('sc-button-icon');
    button.dataset.permalink = permalink;
    const icon = document.createElement('div');
    const label = document.createElement('span');
    label.className = `sc-button-label${variant === 'bar' ? '' : ' scdl-hidden sc-visuallyhidden'}`;
    button.append(icon, label);
    button.addEventListener('click', onClick);
    // SoundCloud rows play, drag and open on their own handlers.
    for (const type of ['mousedown', 'mouseup', 'dblclick', 'pointerdown', 'keydown', 'keyup', 'dragstart']) {
      button.addEventListener(type, (event) => {
        if (event.key === 'Tab' || event.key === 'Escape') return;
        event.stopPropagation();
      });
    }
    return button;
  }

  // Writes only when something changed, so our own edits settle the MutationObserver.
  function paint(button, shown) {
    const signature = `${shown.key}|${shown.title}`;
    if (button.dataset.sig === signature) return;
    button.dataset.sig = signature;
    button.dataset.state = shown.key;
    button.title = shown.title;
    const name = button.closest(ITEMS)?.querySelector(TITLE_LINKS)?.textContent.trim();
    const detail = shown.key === 'failed' || shown.key === 'needs_you' ? `. ${shown.title}` : '';
    button.setAttribute('aria-label', `${shown.label}${name ? `: ${name}` : ''}${detail}`);
    button.setAttribute('aria-busy', String(shown.key === 'working'));
    button.firstChild.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">${ICONS[shown.icon]}</svg>`;
    button.lastChild.textContent = shown.label;
  }

  function scan() {
    scanTimer = 0;
    if (!alive()) return;
    const kept = new Set();
    for (const { host, observe, permalink, variant } of targets()) {
      let button = host.querySelector(':scope > .scdl-btn');
      if (button && button.dataset.permalink !== permalink) { button.remove(); button = null; }
      if (!permalink) continue;
      const shown = view(permalink);
      if (!shown) {
        button?.remove();
        watch(observe, permalink);
        continue;
      }
      if (!button) {
        button = createButton(permalink, variant);
        if (variant === 'tile') host.classList.add('scdl-host');
        host.append(button);
      }
      paint(button, shown);
      kept.add(button);
      // A run can show a button before the track was ever probed.
      watch(observe, permalink);
    }
    // Buttons left in reused containers that are no longer targets.
    for (const button of document.querySelectorAll('.scdl-btn')) if (!kept.has(button)) button.remove();
  }

  // Throttled rather than debounced: the player mutates the page constantly.
  function schedule() {
    if (!scanTimer && !dead) scanTimer = setTimeout(scan, 120);
  }

  // ---- actions ----
  async function onClick(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
    const button = event.currentTarget;
    const permalink = button.dataset.permalink;
    const key = button.dataset.state;
    if (key === 'working' || runs.get(permalink)?.state === 'cleaning' || !alive()) return;
    if (key === 'needs_you') {
      const run = runs.get(permalink);
      if (run) await send({ type: 'run:focus', runId: run.id });
      return;
    }
    const optimistic = key !== 'link'; // opening a link may not create a run
    if (optimistic) { local.set(permalink, { state: 'working', detail: 'Starting' }); scan(); }
    const reply = await send({ type: 'run:start', permalink });
    if (dead) return;
    if (!reply?.ok) {
      local.set(permalink, { state: 'failed', detail: reply?.error || 'Could not start the download' });
    } else if (optimistic) {
      const stored = runs.get(permalink);
      if (stored?.id === reply.runId) local.delete(permalink);
      else local.set(permalink, { state: 'working', detail: 'Starting', runId: reply.runId });
    } else {
      local.delete(permalink);
    }
    scan();
  }

  function setRuns(list) {
    const next = new Map();
    for (const run of Array.isArray(list) ? list : []) {
      const permalink = run?.permalink && normalize(run.permalink);
      if (permalink && !next.has(permalink)) next.set(permalink, run);
    }
    for (const [permalink, state] of local) {
      const run = next.get(permalink);
      const changed = run && run.id !== runs.get(permalink)?.id;
      if (changed || (run && run.id === state.runId)) local.delete(permalink);
    }
    runs = next;
    schedule();
  }

  const mutations = new MutationObserver(schedule);

  document.querySelectorAll('.scdl-btn').forEach((b) => b.remove());
  if (!alive()) return;
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.runs && alive()) setRuns(changes.runs.newValue);
    });
    Promise.resolve(chrome.storage.local.get('runs')).then((stored) => setRuns(stored?.runs), () => alive());
  } catch {
    shutdown();
    return;
  }
  mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
  scan();
})();
