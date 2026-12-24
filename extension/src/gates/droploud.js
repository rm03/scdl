// Droploud download gate (the "dltg-" React UI). A state loop: recognise the current
// screen, act on it once, wait for React to move on.
(() => {
  const S = globalThis.SCDL;
  const { visible, click, setValue, sleep, waitFor } = S;

  const clean = (text) => (text || '').replace(/\s+/g, ' ').trim(); // \s covers the non-breaking spaces
  const root = () => document.querySelector('.dltg-root');
  const q = (selector) => root()?.querySelector(selector);
  const all = (selector) => [...(root()?.querySelectorAll(selector) || [])];
  const buttons = (scope) => [...(scope?.querySelectorAll('button') || [])].filter(visible);
  const byText = (scope, pattern) => buttons(scope).find((b) => pattern.test(clean(b.textContent)));
  const enabled = (b) => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
  const title = () => clean(q('#dltg-card-t')?.textContent);
  const card = () => q('#dltg-card-t')?.closest('section');

  const DROPLOUD_FOLLOW = {
    platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/droploudofficial', loose: 'droploud',
  };

  // The page embeds the full step list in its Next.js flight data: inline
  // self.__next_f.push([1,"..."]) scripts holding escaped JSON.
  function gateData() {
    const flight = [...document.scripts].map((script) => {
      const chunk = script.textContent.match(/^\s*self\.__next_f\.push\(([\s\S]*)\)\s*;?\s*$/);
      try {
        return chunk ? JSON.parse(chunk[1])[1] || '' : '';
      } catch {
        return '';
      }
    }).join('');
    const found = flight.indexOf('"gateData":{');
    if (found < 0) return null;
    const start = flight.indexOf('{', found);
    let depth = 0;
    let quoted = false;
    for (let i = start; i < flight.length; i++) {
      const c = flight[i];
      if (quoted) {
        if (c === '\\') i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try {
          const data = JSON.parse(flight.slice(start, i + 1));
          return Array.isArray(data.steps) ? data : null;
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  // The SoundCloud track the gate acts on, often a different upload from the one the user clicked.
  const trackUrl = (data, kind) =>
    data?.steps.find((step) => step.type === `soundcloud_${kind}`)?.url || data?.track?.soundcloud_url;

  // What Droploud will do on SoundCloud once connected.
  function soundcloudItems() {
    const data = gateData();
    if (!data) return hintItems();
    const items = [];
    let soundcloud = false;
    for (const step of data.steps) {
      const kind = step.type.match(/^soundcloud_(follow|like|repost|comment)$/)?.[1];
      if (!kind) continue;
      soundcloud = true;
      if (kind === 'follow') {
        const urls = step.urls?.length ? step.urls : [step.url].filter(Boolean);
        if (!urls.length) return hintItems();
        for (const url of urls) items.push({ platform: 'soundcloud', kind, url });
      } else {
        const url = trackUrl(data, kind);
        if (!url) return hintItems();
        items.push({ platform: 'soundcloud', kind, url });
      }
    }
    if (soundcloud && data.advertise_droploud_follow !== false) items.push(DROPLOUD_FOLLOW);
    return items;
  }

  // Fallback: the visible hint. It does not say which upload is liked, reposted or
  // commented on, so those cannot be undone and are listed for the user instead.
  function hintItems() {
    const lines = all('.ds-hint[aria-label="Actions performed on your behalf"] > span, .dtr-sc-recap-line')
      .map((el) => clean(el.textContent));
    const items = [];
    for (const line of lines) {
      const follow = line.match(/^Follow (.+) on SoundCloud$/i);
      if (follow) {
        for (const who of follow[1].split(/,\s*|\s+and\s+/).filter(Boolean)) {
          if (who.startsWith('@')) {
            items.push({ platform: 'soundcloud', kind: 'follow', url: `https://soundcloud.com/${who.slice(1)}` });
          } else if (who === 'Droploud') {
            items.push(DROPLOUD_FOLLOW);
          } else {
            items.push({ platform: 'other', label: `SoundCloud follow: ${who}`, url: location.href });
          }
        }
        continue;
      }
      items.push({ platform: 'other', label: `SoundCloud: ${line}`, url: location.href });
    }
    return items;
  }

  function screen() {
    if (!root()) return null;
    const heading = title();
    if (heading === 'Download unlocked') return 'done';
    if (heading === 'Not on creator accounts') return 'creator';
    if (q('#dltg-email, .dtr-email-wrap input[type="email"]')) return 'email';
    if (q('[data-honor-go], .ds-honor-row')) return 'honor';
    if (q('.ds-sc-btn, #dtr-sc-comment-input')) return 'scConnect';
    if (q('.dltg-sc-rows')) return 'scManual';
    if (heading === 'SoundCloud connected' || q('.dtr-sc-confirm')) return 'wait';
    const body = card();
    if (q('.dtr-dlfollow-wrap')) return 'droploudFollow';
    if (body && byText(body, /^Connect Spotify$/i)) return 'spotify';
    if (body && body.querySelector('.dtr-check-block input[type="checkbox"]')) return 'disclaimer';
    if (body && byText(body, /^Continue →$/)) return 'continue';
    // First screen: one button whose label repeats the card heading ("Free download").
    const only = buttons(body);
    if (only.length === 1 && clean(only[0].textContent) === heading) return 'reveal';
    return 'unknown';
  }

  // Identifies "the same screen" so that each one is acted on only once.
  const signature = (name) => `${name}|${title()}|${all('.ds-honor-row a[title]').map((a) => a.title).join(',')}`;

  const leave = (sig, options) =>
    waitFor(() => screen() && signature(screen()) !== sig, options);

  const handlers = {
    async reveal() {
      click(buttons(card())[0]);
    },

    async email(run) {
      const input = q('#dltg-email, .dtr-email-wrap input[type="email"]');
      const scope = input.closest('form') || input.closest('.dtr-email-wrap');
      const email = (run.settings.email || '').trim();
      if (!input.value && !email) {
        await S.needsUser(
          'Enter your email on the page. Add it in Settings to skip this next time',
          () => screen() !== 'email',
        );
        return;
      }
      if (email) setValue(input, email);
      const consent = scope.querySelector('input[type="checkbox"]');
      if (consent && !consent.checked) click(consent);
      const submit = await waitFor(
        () => [...scope.querySelectorAll('button')].find(enabled),
        { timeout: 10000, message: 'Droploud did not accept your email', tell: true },
      );
      click(submit);
      await waitFor(() => screen() !== 'email' || q('#dltg-email-e'), { message: 'The email step did not advance' });
      if (q('#dltg-email-e')) throw S.stop(`Droploud did not accept your email: ${clean(q('#dltg-email-e').textContent)}`);
    },

    async scConnect(run) {
      const button = await waitFor(() => q('.ds-sc-btn') || byText(card(), /^Connect SoundCloud$/i));
      const items = soundcloudItems();
      if (!items.length) throw new Error('Could not tell what Droploud would do on SoundCloud, so did not connect');
      await S.expect(run, items);
      const comment = q('#dltg-sc-comment, #dtr-sc-comment-input');
      if (comment) {
        const wanted = (run.settings.comment || '').trim();
        setValue(comment, wanted.length >= 2 ? wanted : '🔥🔥');
      }
      await waitFor(() => enabled(button), { timeout: 10000, message: 'The SoundCloud connect button stayed disabled' });
      // No popups: with them blocked the page redirects this tab to SoundCloud and back, and
      // this script starts again on return.
      const key = `scdl:sc-connect:${run.id}`;
      const attempts = Number(sessionStorage.getItem(key) || 0);
      if (attempts >= 2) throw new Error('SoundCloud did not stay connected on Droploud');
      sessionStorage.setItem(key, String(attempts + 1));
      await S.status('Connecting SoundCloud');
      click(button);
      await waitFor(() => !['scConnect', null].includes(screen()), {
        timeout: 300000,
        message: 'SoundCloud never connected on Droploud',
      });
    },

    async scManual(run) {
      const rows = () => all('.dltg-sc-rows .ds-task-name').map((el) => clean(el.textContent));
      const like = rows().some((t) => /heart|like/i.test(t));
      const kinds = like ? ['repost', 'like'] : ['repost'];
      const data = gateData();
      const targets = kinds.map((kind) => ({ kind, url: trackUrl(data, kind) }));
      if (targets.some((t) => !t.url)) throw new Error('Could not tell which track Droploud wants reposted');
      await S.expect(run, targets.map((t) => ({ platform: 'soundcloud', ...t })));
      await S.status('Reposting on SoundCloud');
      for (const { kind, url } of targets) {
        const res = await S.send({ type: 'gate:perform', kind, url });
        if (!res?.ok) throw new Error(`Could not ${kind} the track on SoundCloud`);
      }
      const inRows = () => screen() === 'scManual';
      // Opening the track is what makes the page offer Verify; a blocked popup still counts.
      const opener = byText(card(), /^(Open track on SoundCloud|Back to SoundCloud)/);
      if (opener) click(opener);

      const end = Date.now() + 4 * 60000;
      let attempts = 0;
      let gaveUpAt = 0;
      while (inRows() && Date.now() < end) {
        const body = card();
        const next = byText(body, /^Continue$/);
        const verify = byText(body, /^Verify( again)?$/);
        const anyway = byText(body, /^Continue anyway$/);
        if (enabled(next)) {
          click(next);
        } else if (attempts >= 4 && enabled(anyway) && Date.now() - gaveUpAt > 15000) {
          gaveUpAt = Date.now();
          click(anyway);
        } else if (enabled(verify) && verify.getAttribute('aria-busy') !== 'true' && attempts < 8) {
          attempts++;
          click(verify);
          // Give the check time to report before trying again, but move on as soon as it does.
          try {
            await waitFor(() => !inRows() || enabled(byText(card(), /^Continue$/)), { timeout: 8000 });
          } catch { /* not verified yet */ }
        }
        await sleep(1000);
      }
      if (inRows()) {
        throw new Error(`Droploud could not verify the repost: ${clean(q('.ds-err, .ds-note-t')?.textContent) || 'no reason given'}`);
      }
    },

    // Honor steps only ask for the link to be opened; nothing is done on any account.
    async honor() {
      const go = () => q('[data-honor-go]');
      try {
        await S.send({ type: 'gate:popups', allow: true, autoClose: true });
        for (const row of all('.ds-honor-row')) {
          const open = byText(row, /^Open(?! here)/);
          if (open) {
            click(open);
            await sleep(500);
          }
        }
        try {
          await waitFor(() => enabled(go()), { timeout: 8000 });
        } catch {
          await S.needsUser('Open each link on the page, then press "I\'ve done it"', () => screen() !== 'honor' || enabled(go()));
        }
      } finally {
        await S.popups(false);
      }
      if (enabled(go())) click(go());
    },

    // Optional on Droploud: skipping adds nothing to the account.
    async spotify(run) {
      const body = card();
      const skip = byText(body, /^Skip$/);
      if (skip) return click(skip);
      const items = [...body.querySelectorAll('.dtr-sc-recap-line')]
        .map((el) => ({ platform: 'other', label: `Spotify: ${clean(el.textContent)}`, url: location.href }));
      await S.expect(run, items.length ? items
        : [{ platform: 'other', label: 'Spotify follow/save on this Droploud gate', url: location.href }]);
      try {
        await S.popups(true);
        click(byText(body, /^Connect Spotify$/i));
        await S.needsUser('Approve Spotify in the popup window', () => screen() !== 'spotify', { timeout: 300000 });
      } finally {
        await S.popups(false);
      }
    },

    async droploudFollow() {
      click(byText(q('.dtr-dlfollow-wrap'), /^(Skip|I'm done, continue)$/));
    },

    async disclaimer() {
      const box = card().querySelector('.dtr-check-block input[type="checkbox"]');
      if (!box.checked) click(box);
      click(await waitFor(() => buttons(card()).find(enabled), { timeout: 10000 }));
    },

    async continue() {
      click(byText(card(), /^Continue →$/));
    },
  };

  async function download(run) {
    const button = await waitFor(() => {
      const b = byText(card(), /^Download$/);
      return enabled(b) && b;
    }, { message: 'The Download button never became ready' });
    await S.status('Starting the download');
    await S.downloading(run);
    click(button);
    // The page reports failures in a toast.
    let failure;
    try {
      failure = await waitFor(
        () => document.body.innerText.match(/Download failed[^\n]*|Download link unavailable[^\n]*/)?.[0],
        { timeout: 8000 },
      );
    } catch {
      return;
    }
    throw new Error(failure);
  }

  // ---- fast path: the page's own requests, without waiting for the page. Only the SoundCloud approval is a real visit. ----
  const API = 'https://api.droploud.com/api';
  const SOUNDCLOUD = /^soundcloud_(follow|like|repost|comment)$/;
  // Steps the page completes when a link was opened, or skipped for droploud_follow; nobody checks them.
  const LINKS = /^(instagram|twitter|tiktok|youtube|facebook|beatport|mixcloud|spotify|droploud)_follow$|^spotify_save$/;

  async function post(path, body) {
    const res = await fetch(API + path, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Droploud ${path.split('/').pop()}: ${data?.error || res.status}`);
    return data;
  }

  const session = () => {
    const sid = sessionStorage.getItem('dw_sid') || crypto.randomUUID();
    sessionStorage.setItem('dw_sid', sid); // the page picks up the same one
    return sid;
  };

  // Returns false when this gate has something only the page can handle.
  async function submitSteps(run, key) {
    const data = await waitFor(() => gateData() || (document.readyState !== 'loading' && 'none'), { interval: 50 });
    const id = data.track?.id;
    if (!id || !data.steps.every(({ type }) => type === 'email' || SOUNDCLOUD.test(type) || LINKS.test(type))) return false;
    const email = (run.settings.email || '').trim();
    const emailStep = data.steps.find(({ type }) => type === 'email');
    if (emailStep && !email) return false;
    const sid = session();
    const step = (name, extra) => post(`/gate/${id}/step`, { session_id: sid, step: name, ...extra });
    const connect = data.steps.some(({ type }) => SOUNDCLOUD.test(type));
    const links = data.steps.filter(({ type }) => LINKS.test(type));
    const wanted = (run.settings.comment || '').trim();

    const submit = async () => {
      if (emailStep) await step(emailStep.id, { value: email, consent: true });
      await Promise.all([
        ...links.map((s) => step(s.id)),
        data.steps.some(({ type }) => type === 'soundcloud_comment')
          && step('sc_comment', { value: wanted.length >= 2 ? wanted : '🔥🔥' }),
      ]);
      // The page's own notes, so it resumes at the right step if it has to take over.
      sessionStorage.setItem(`dw_gate:${id}`, JSON.stringify({
        sid, revealed: true, opened: [], done: [emailStep, ...links].filter(Boolean).map((s) => s.id),
      }));
    };
    const items = connect ? soundcloudItems() : [];
    await Promise.all([submit(), items.length && S.expect(run, items)]);
    const state = { id, sid, connect, repost: data.steps.some(({ type }) => type === 'soundcloud_repost') };
    sessionStorage.setItem(key, JSON.stringify(state));
    if (!connect) return state;
    sessionStorage.setItem(`scdl:sc-connect:${run.id}`, '1');
    await S.status('Connecting SoundCloud');
    location.assign(`${API}/soundcloud/connect?track_id=${id}&session_id=${sid}&disclose_droploud=${+(data.advertise_droploud_follow !== false)}`);
    await sleep(60000); // this page goes away long before
    throw new Error('SoundCloud never opened');
  }

  // Droploud's server does the SoundCloud actions after the approval; the page waits for them the same way.
  async function settled({ id, sid, repost }) {
    let status;
    for (const end = Date.now() + 26000; Date.now() < end; await sleep(700)) {
      status = await post('/soundcloud/gate-status', { track_id: id, session_id: sid }).catch(() => status);
      if (!status?.connected) continue;
      if (!repost || status.steps?.sc_repost === true) return true;
      if (status.repost_manual_engaged) return false;
    }
    return !!status?.connected && status.repost_mode !== 'manual';
  }

  async function fast(run) {
    const key = `scdl:fast:${run.id}`;
    const saved = sessionStorage.getItem(key);
    if (saved === 'no') return false;
    try {
      const state = saved ? JSON.parse(saved) : await submitSteps(run, key);
      if (state && (!state.connect || await settled(state))) {
        const file = await post(`/gate/${state.id}/download`, { session_id: state.sid });
        // Other kinds are links to elsewhere, which the page knows how to open.
        if (file?.type === 'r2' && /^https:/.test(file.download_url)
          && (await S.send({ type: 'gate:file', url: file.download_url }))?.ok) {
          sessionStorage.setItem(`scdl:downloading:${run.id}`, '1');
          return true;
        }
      }
    } catch { /* the page does it instead */ }
    sessionStorage.setItem(key, 'no');
    return false;
  }

  async function droploud(run) {
    if (/\/success\/?$/.test(location.pathname)) return;
    if (await fast(run)) return;
    // This script starts before the page does: let it load, and React attach, before pressing anything.
    await waitFor(() => document.readyState === 'complete', { timeout: 10000 }).catch(() => {});
    await sleep(300);
    await waitFor(root, { message: 'This page has no download', tell: true });
    // Back from the SoundCloud redirect the page shows the connect step until it has asked its
    // server; give that a chance before clicking connect again.
    if (sessionStorage.getItem(`scdl:sc-connect:${run.id}`)) {
      try {
        await waitFor(() => ['done', 'scManual', 'honor', 'spotify'].includes(screen()) || title() === 'SoundCloud connected',
          { timeout: 8000 });
      } catch { /* still not connected: carry on from whatever is showing */ }
    }
    const deadline = Date.now() + 15 * 60000;
    let last = '';
    let repeats = 0;
    while (Date.now() < deadline) {
      let name;
      try {
        name = await waitFor(
          () => { const s = screen(); return s && s !== 'unknown' && s !== 'wait' && s; },
          { timeout: 60000 },
        );
      } catch {
        throw new Error(`Droploud showed a step this extension does not recognise: ${title() || 'no heading'}`);
      }
      await sleep(400); // the card cross-fades between steps
      if (screen() !== name) continue;
      if (name === 'creator') throw S.stop('Sign in to Droploud with a fan account, not a creator account');
      if (name === 'done') return download(run);
      const sig = signature(name);
      repeats = sig === last ? repeats + 1 : 0;
      if (repeats > 1) throw new Error(`Stuck on the Droploud step: ${title()}`);
      last = sig;
      await S.status(`Working on: ${title()}`);
      await handlers[name](run);
      try {
        await leave(sig, { timeout: 20000 });
      } catch { /* the same screen again is caught by the repeat guard */ }
    }
    throw new Error('The Droploud gate took too long');
  }

  S.run(droploud);
})();
