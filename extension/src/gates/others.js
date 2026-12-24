// Smaller providers, one adapter per host: TimbrGate and Fangate.eu.
(() => {
  const S = globalThis.SCDL;
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();

  // ---- TimbrGate ---------------------------------------------------------------------------------
  // Click-through steps are clicked here; steps the site verifies open its own sign-in window.
  const timbrgate = (() => {
    const q = (sel) => document.querySelector(sel);
    const row = (id) => q(`.gk-rowin[data-gk-rowin="${CSS.escape(id)}"]`);
    const rowDone = (id) => row(id)?.querySelector('.gk-row')?.dataset.state === 'done';
    const unlocked = () => { const b = q('button.gk-dl'); return b && !b.classList.contains('gk-off') ? b : null; };

    const spotifyItem = (url, label) => {
      const m = /open\.spotify\.com\/(?:intl-\w+\/)?(artist|playlist|track|album|user)\/([A-Za-z0-9]+)/.exec(url || '');
      return m && { platform: 'spotify', kind: m[1], id: m[2], label };
    };

    // Only the verified steps act on the user's accounts; a click-through just opens a page.
    // Optional ones are declared too, because the one-button sign-in can include them.
    function accountItems(gate) {
      const enforced = new Set(gate.enforcedActionIds || []);
      return (gate.actions || []).filter((a) => !a.completed && enforced.has(a.id)).map((a) => {
        const url = a.url || gate.soundcloudUrl;
        const label = `${a.actionType} on ${a.platform}`;
        if (a.platform === 'soundcloud' && ['follow', 'like', 'repost', 'comment'].includes(a.actionType)) {
          return { platform: 'soundcloud', kind: a.actionType, url };
        }
        return (a.platform === 'spotify' && spotifyItem(url, label)) || { platform: 'other', label, url };
      });
    }

    async function timbrgate(run) {
      const slug = location.pathname.split('/').filter(Boolean)[0];
      const res = await fetch(`/api/fan/${encodeURIComponent(slug)}`);
      if (!res.ok) throw new Error('TimbrGate could not load this gate');
      const gate = await res.json();
      if (gate.rewardType !== 'FILE') throw S.stop('This page unlocks a link, not a file');

      await S.waitFor(() => q('button.gk-dl'), { message: 'TimbrGate did not show the gate' });
      const enforced = new Set(gate.enforcedActionIds || []);
      const required = (gate.actions || []).filter((a) => a.required !== false);

      for (const action of required.filter((a) => !enforced.has(a.id))) {
        const button = row(action.id)?.querySelector('button.gk-pb');
        if (rowDone(action.id) || !button) continue;
        await S.status('Opening a follow page');
        // The opened page is closed again by the extension; the gate then counts the visit.
        await S.send({ type: 'gate:popups', allow: true, autoClose: true });
        S.click(button);
        await S.waitFor(() => rowDone(action.id), { timeout: 75000, message: 'A step did not complete' });
        await S.popups(false);
      }

      const verified = required.filter((a) => enforced.has(a.id) && !rowDone(a.id));
      if (verified.length) {
        await S.expect(run, accountItems(gate));
        await S.popups(true);
        const together = q('button.gk-cta');
        if (together) S.click(together);
        else row(verified[0].id)?.querySelector('button.gk-pb:not([disabled])')?.click();
        await S.needsUser('Approve the sign-in, then finish the steps on the page', unlocked);
        await S.popups(false);
      }

      if (!unlocked()) await S.needsUser('Finish the last step on the page', unlocked);
      const button = unlocked();
      if (!/download/i.test(clean(button.textContent))) throw new Error('TimbrGate did not offer a download button');
      await S.downloading(run);
      S.click(button);
    }
    return timbrgate;
  })();

  // ---- Fangate.eu (/tracks/<slug>, then /download/<session>, /oauth/<provider>) --------------------------------------
  const fangate = (() => {
    const API = 'https://api.fangate.eu/api/download_sessions';
    const uid = () => /^\/download\/([\w-]+)/.exec(location.pathname)?.[1];
    const bare = (url) => (url || '').split('?')[0];
    const KINDS = { follow_artist: 'artist', follow_playlist: 'playlist', save_track: 'track', save_album: 'album', follow_user: 'user' };

    function items(session) {
      const out = [];
      for (const step of session.steps) {
        for (const { action, display_link: link, display_name: name } of step.actions || []) {
          const [platform, ...rest] = action.split('_');
          const verb = rest.join('_');
          const id = /open\.spotify\.com\/\w+\/([A-Za-z0-9]+)/.exec(link || '')?.[1];
          if (platform === 'soundcloud' && ['follow', 'like', 'repost', 'comment'].includes(verb)) {
            out.push({ platform, kind: verb, url: bare(link) });
          } else if (platform === 'spotify' && KINDS[verb] && id) {
            out.push({ platform, kind: KINDS[verb], id, label: name });
          } else {
            out.push({ platform: 'other', label: `${verb.replace(/_/g, ' ')} on ${platform}: ${name}`, url: link });
          }
        }
        if (step.type === 'comment' && !out.some((i) => i.kind === 'comment')) out.push({ platform: 'soundcloud', kind: 'comment' });
        if (step.key === 'email_capture') out.push({ platform: 'other', label: 'Email sign-up on Fangate', url: location.href });
      }
      return out;
    }

    const load = async () => {
      const res = await fetch(`${API}/${uid()}/`);
      if (!res.ok) throw new Error('Fangate could not load this download');
      return res.json();
    };

    const buttons = () => [...document.querySelectorAll('main button, button')].filter(S.visible);
    const byText = (pattern) => buttons().find((b) => pattern.test(clean(b.textContent)) && !b.disabled);
    // Only the current step's button is enabled in the list.
    const stepButton = () => buttons().find((b) => !b.disabled && b.querySelector('[data-platform]'));
    const input = (sel) => document.querySelector(sel);

    return async function (run) {
      // Back from a sign-in the site confirms it on /oauth/<provider>, then moves on to the download page.
      if (location.pathname.startsWith('/oauth/')) {
        await S.waitFor(uid, { timeout: 60000, message: 'Fangate could not confirm the sign-in' });
      } else if (!uid()) {
        const start = await S.waitFor(() => byText(/^get the free download$/i), { message: 'Fangate did not show the download button' });
        S.click(start);
        await S.waitFor(uid, { message: 'Fangate did not start the download' });
      }
      let session = await load();
      if (!session.completed) await S.expect(run, items(session));

      while (!session.completed) {
        const step = session.steps.find((s) => !s.completed);
        if (!step) break;
        const moved = async () => {
          const next = await load();
          const now = next.steps.find((s) => s.key === step.key);
          if (next.completed || !now || now.completed) return next;
          return null;
        };
        await S.status(`Fangate: ${step.key.split(':')[0].replace(/_/g, ' ')}`);

        if (step.key === 'email_capture') {
          const email = await S.waitFor(() => input('input[name="email"]'), { message: 'Fangate did not show the email form' });
          const [first, ...last] = (run.settings.name || '').trim().split(/\s+/);
          if (run.settings.email) S.setValue(email, run.settings.email);
          if (first && input('input[name="first_name"]')) S.setValue(input('input[name="first_name"]'), first);
          if (last.length && input('input[name="last_name"]')) S.setValue(input('input[name="last_name"]'), last.join(' '));
          await S.send({ type: 'gate:needsYou', reason: 'Tick the consent box and save your details' });
        } else if (step.type === 'comment') {
          const box = await S.waitFor(() => input('input[placeholder="Say something about the track"]'), { message: 'Fangate did not show the comment box' });
          S.setValue(box, run.settings.comment);
          S.click(await S.waitFor(() => byText(/^send the comment$/i), { message: 'Fangate did not accept the comment' }));
        } else {
          const button = await S.waitFor(stepButton, { message: 'Fangate did not show the next step' });
          if (step.type === 'visit') {
            await S.send({ type: 'gate:popups', allow: true, autoClose: true });
            S.click(button);
            // The page counts the visit once this tab has focus again.
            await S.sleep(4000);
            await S.send({ type: 'gate:needsYou', reason: 'Come back to this tab to finish the step' });
          } else {
            // A full-page trip to the sign-in screen; this script starts again on the way back.
            // SoundCloud's screen is handled by the extension itself.
            if (!/soundcloud/.test(step.key)) await S.send({ type: 'gate:needsYou', reason: 'Approve the sign-in to continue' });
            S.click(button);
          }
        }

        let next = null;
        const end = Date.now() + 600000;
        while (!next) {
          if (Date.now() > end) throw new Error('Gave up waiting for a Fangate step');
          await S.sleep(2000);
          next = await moved();
        }
        session = next;
        await S.popups(false);
        await S.status('Resuming');
      }

      // The page sends the browser to the file by itself a few seconds after the last step; its
      // "Download the track" button only appears once that has started, so nothing is clicked.
      await S.downloading(run);
    };
  })();

  const adapters = { 'timbrgate.com': timbrgate, 'fangate.eu': fangate };
  const adapter = adapters[location.hostname.replace(/^www\./, '')];
  // Only gate pages; TimbrGate's and Fangate's other pages are left alone.
  if (adapter && location.pathname !== '/') S.run(adapter);
})();
