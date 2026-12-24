// Hypeddit download gate: walks the slides using the page's own controls.
(() => {
  const S = globalThis.SCDL;
  const { visible, click, setValue, sleep, waitFor } = S;

  const STEP_NAMES = {
    email: 'email', sc: 'SoundCloud', sp: 'Spotify', ig: 'Instagram', yt: 'YouTube', tw: 'X', tk: 'TikTok',
    fb: 'Facebook', bc: 'Bandcamp', th: 'Twitch', dz: 'Deezer', ap: 'Apple Music', mc: 'Mixcloud', dw: 'download',
  };
  // Order matters: the "channel" button is what reveals the real "next" button.
  const SKIPPERS = '[id^="skipper"]';

  const activeSlide = () =>
    document.querySelector('.fangate-slider-content:not(.upcomming-slide):not(.move-left)');
  const slideKey = (slide) => Object.keys(STEP_NAMES).find((k) => slide.classList.contains(k)) || 'unknown';
  const find = (root, selector) => [...root.querySelectorAll(selector)].find(visible);
  const advanced = (slide) => () => activeSlide() !== slide;

  async function open(run) {
    await waitFor(
      () => document.querySelector('#downloadProcess, #nwSteps, .hype-smart-link-part'),
      { message: 'This page has no download', tell: true },
    );
    if (!document.querySelector('#nwSteps') && document.querySelector('.hype-smart-link-part')) {
      return followSmartLink(run);
    }
    const button = document.querySelector('#downloadProcess');
    const wrapper = document.querySelector('.hype-download-gate-steps-wrapper');
    const opened = () => !wrapper || !wrapper.classList.contains('hide');
    for (let attempt = 0; button && !opened() && attempt < 5; attempt++) {
      click(button);
      await sleep(600);
    }
    if (!opened()) throw new Error('The Hypeddit download button did not open the steps');
    return true;
  }

  // A smart link is a list of links. If one is a "Download" entry for another Hypeddit page, go there.
  function followSmartLink(run) {
    const link = [...document.querySelectorAll('a.hype-smart-link-part[href]')].find((a) => {
      const label = `${a.dataset.button_type || ''} ${a.querySelector('.hype-smart-link-button')?.textContent || ''}`;
      const url = new URL(a.href, location.href);
      return /download/i.test(label) && url.hostname.replace(/^www\./, '') === 'hypeddit.com'
        && url.pathname !== location.pathname;
    });
    if (!link || sessionStorage.getItem(`scdl:smartlink:${run.id}`)) {
      throw S.stop('This page only has links, no download');
    }
    sessionStorage.setItem(`scdl:smartlink:${run.id}`, '1');
    location.assign(link.href);
    return false;
  }

  async function emailStep(slide, run) {
    const email = (run.settings.email || '').trim();
    const emailInput = slide.querySelector('#email_address');
    const nameInput = slide.querySelector('#email_name');
    const submit = slide.querySelector('#email_to_downloads_next');
    const skip = () => find(slide, '#skipper_email');

    const missing = !email || (nameInput && !run.settings.name);
    if (missing && skip()) {
      click(skip());
      return waitFor(advanced(slide), { message: 'Skipping the email step did nothing' });
    }
    if (!emailInput || !submit) throw new Error('Unrecognised email step');
    if (missing) {
      await S.needsUser(
        'Enter your email on the page. Add it in Settings to skip this next time',
        advanced(slide),
      );
      return;
    }
    if (nameInput) setValue(nameInput, run.settings.name);
    setValue(emailInput, email);

    const response = () => slide.querySelector('[name="g-recaptcha-response"]')?.value;
    const captcha = () => visible(slide.querySelector('#gatePreviewCaptcha')) || S.hasCaptcha(slide);
    const solveCaptcha = () =>
      S.needsUser('Solve the captcha', () => response() || advanced(slide)());

    if (captcha()) await solveCaptcha();
    if (advanced(slide)()) return;
    click(submit);

    const result = await waitFor(() => {
      if (advanced(slide)()) return 'done';
      if (captcha() && !response()) return 'captcha';
      if (find(slide, '.name_error_email, .name_error_email_name')?.textContent.trim()) return 'rejected';
      return null;
    }, { message: 'Hypeddit did not accept the email step' });

    if (result === 'rejected') {
      const why = find(slide, '.name_error_email, .name_error_email_name').textContent.trim();
      throw S.stop(`Hypeddit did not accept your email: ${why}`);
    }
    if (result === 'captcha') {
      await solveCaptcha();
      if (!advanced(slide)()) click(submit);
      await waitFor(advanced(slide), { message: 'The email step did not advance after the captcha' });
    }
  }

  // Follow/like/visit steps: each link counts once clicked; then the slide's own Next buttons.
  async function linkStep(slide, run, key) {
    for (const [id, value] of [['#sc_comment_text', run.settings.comment], ['#yt_comment_text', run.settings.comment]]) {
      const field = find(slide, id);
      if (field && !field.value) setValue(field, value || '🔥🔥');
    }
    for (const link of slide.querySelectorAll('[id$="_status"] a.undone')) {
      click(link);
      await sleep(150);
    }
    const used = new Set();
    while (!advanced(slide)() && used.size < 4) {
      let button;
      try {
        button = await waitFor(
          () => advanced(slide)() || [...slide.querySelectorAll(SKIPPERS)].find((el) => !used.has(el) && visible(el)),
          { timeout: 5000 },
        );
      } catch {
        break;
      }
      if (button === true) break;
      used.add(button);
      click(button);
      await sleep(250);
    }
    await waitFor(advanced(slide), {
      timeout: 5000,
      message: `Stuck on the ${STEP_NAMES[key] || key} step`,
    });
  }

  function spotifyItems(slide) {
    const items = new Map();
    const add = (kind, id, label) => items.set(`${kind}:${id}`, { platform: 'spotify', kind, id, label });
    const unknown = new Set();
    const codes = [
      ...[...slide.querySelectorAll('[data-accid]')].map((el) => [el.dataset.accid, el.textContent.trim()]),
      ...[...slide.querySelectorAll('input[name="additional_sp_user_id[]"]')].map((el) => [el.value, '']),
    ];
    const kinds = { ART: 'artist', PLAY: 'playlist', TRACK: 'track', ALB: 'album', ALBUM: 'album', USER: 'user' };
    for (const [code, label] of codes) {
      const [type, ...rest] = code.split('|');
      const kind = kinds[type];
      const id = rest.at(-1);
      if (!kind || !id) unknown.add(code);
      else if (!items.has(`${kind}:${id}`)) add(kind, id, label || `Spotify ${kind}`);
    }
    // The "save to your library" link can be a track or an album; its href says which.
    const saves = [
      ...[...slide.querySelectorAll('[data-track_id]')]
        .map((el) => [el.dataset.track_id, el.textContent.trim(), el.getAttribute('href')]),
      ...[...slide.querySelectorAll('input#track_id')].map((el) => [el.value, '', '']),
    ];
    const saved = new Set();
    for (const [id, label, href] of saves) {
      if (!id || saved.has(id)) continue;
      saved.add(id);
      const kind = /open\.spotify\.com\/album\//.test(href || '') ? 'album' : 'track';
      add(kind, id, label || `Spotify ${kind}`);
    }
    const list = [...items.values()];
    if (unknown.size || !list.length) {
      list.push({ platform: 'other', label: 'Other Spotify actions on this Hypeddit gate', url: location.href });
    }
    return list;
  }

  const otherItems = (slide, key) => {
    const links = [...slide.querySelectorAll('a[href^="http"]')]
      .filter((a) => !/hypeddit\.com/.test(a.hostname))
      .map((a) => ({ platform: 'other', label: `${STEP_NAMES[key] || key}: ${a.textContent.trim()}`, url: a.href }));
    return links.length ? links
      : [{ platform: 'other', label: `${STEP_NAMES[key] || key} actions on this Hypeddit gate`, url: location.href }];
  };

  const POPUPS_ON = 'scdl:popups';
  async function popupsOff() {
    await S.popups(false);
    sessionStorage.removeItem(POPUPS_ON);
  }

  // Steps that need the user's account connected through an OAuth popup.
  async function connectStep(slide, run, key, button) {
    const name = STEP_NAMES[key] || key;
    // Stop the gate enrolling the account in future auto-saves, which could never be cleaned up.
    for (const optOut of slide.querySelectorAll('.optOutOption')) {
      if (visible(optOut)) click(optOut);
    }
    await S.expect(run, key === 'sp' ? spotifyItems(slide) : otherItems(slide, key));
    // The approval may reload the gate, so both the retry cap and "popups are on" outlive the page.
    const attemptsKey = `scdl:connect:${run.id}:${key}`;
    const attempts = Number(sessionStorage.getItem(attemptsKey) || 0);
    if (attempts >= 2) throw new Error(`${name} did not stay connected on Hypeddit`);
    sessionStorage.setItem(attemptsKey, String(attempts + 1));
    try {
      sessionStorage.setItem(POPUPS_ON, '1');
      await S.popups(true);
      await S.status(`Connecting ${name}; approve it in the popup if it asks`);
      click(button);
      try {
        await waitFor(advanced(slide), { timeout: 20000 });
      } catch {
        await S.needsUser(`Approve ${name} in the popup window`, advanced(slide), { timeout: 280000 });
      }
    } finally {
      await popupsOff();
    }
  }

  async function downloadStep(slide, run) {
    let button;
    try {
      button = await waitFor(() => find(slide, '#gateDownloadButton'), { timeout: 8000 });
    } catch {
      if (find(slide, '#download_email_button')) {
        throw S.stop('This page sends the download link by email');
      }
      throw new Error('No download button on the last step');
    }
    await S.status('Starting the download');
    await S.downloading(run);
    click(button);
  }

  async function hypeddit(run) {
    if (sessionStorage.getItem(POPUPS_ON)) await popupsOff();
    if (!(await open(run))) return;
    const deadline = Date.now() + 20 * 60000;
    for (let guard = 0; guard < 25 && Date.now() < deadline; guard++) {
      const slide = await waitFor(activeSlide, { message: 'Could not find the current gate step' });
      const key = slideKey(slide);
      await sleep(300); // let the slide transition settle
      if (key === 'dw') return downloadStep(slide, run);
      await S.status(`Working on the ${STEP_NAMES[key] || key} step`);

      if (key === 'email') {
        await emailStep(slide, run);
        continue;
      }
      const hasLinks = slide.querySelector('[id$="_status"] a');
      const connect = !hasLinks && find(slide, '[id^="login_to_"]:not(#login_to_spinapp)');
      if (connect) {
        // A skip control the gate itself offers means no account access is needed at all.
        const skip = find(slide, SKIPPERS);
        if (skip) {
          click(skip);
          await waitFor(advanced(slide), { message: `Skipping the ${STEP_NAMES[key] || key} step did nothing` });
        } else {
          await connectStep(slide, run, key, connect);
        }
        continue;
      }
      await linkStep(slide, run, key);
    }
    throw new Error('The gate did not reach its download step');
  }

  S.run(hypeddit);
})();
