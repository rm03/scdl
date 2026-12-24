// Hypeddit without a tab: load the gate, submit the email if it asks for one, then ask for the file.
// These are the requests the page sends after its Next buttons are clicked. Only steps the page itself lets a visitor
// click through are handled here. Anything that signs in to another service (Spotify, Deezer, Apple Music...) or
// shows a captcha goes back to the tab.
const CLICK_THROUGH = new Set(['sc', 'ig', 'yt', 'tw', 'tk', 'fb', 'bc', 'th']);

const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function parseGate(html) {
  const inputs = [...html.matchAll(/<input\b[^>]*>/g)].map(([tag]) => {
    const attr = (n) => unescape(tag.match(new RegExp(`\\s${n}=(?:"([^"]*)"|'([^']*)')`))?.slice(1).find((x) => x != null) ?? '');
    return { id: attr('id'), name: attr('name'), value: attr('value') };
  });
  const val = (id) => inputs.find((i) => i.id === id)?.value ?? '';
  return {
    val,
    all: (name) => inputs.filter((i) => i.name === name).map((i) => i.value),
    steps: val('nwSteps').split(',').map((s) => s.trim()).filter(Boolean),
    file: val('current_download_file_listner'),
    csrf: html.match(/name="csrf-token"\s+content="([^"]+)/)?.[1],
    externalId: html.match(/"externID":"([^"]*)"/)?.[1] ?? '',
    asksName: /id="email_name"/.test(html),
    captcha: /id="captchalog"[^>]*data-attempts="over"/.test(html),
  };
}

export async function grab(url, { email, name }, fetchFn = fetch) {
  const page = await fetchFn(url, { credentials: 'include' });
  if (!page.ok) return { fallback: `Hypeddit returned ${page.status}` };
  const gate = parseGate(await page.text());
  if (!gate.file || !gate.steps.length) return { fallback: 'unfamiliar gate layout' };
  const unsupported = gate.steps.find((s) => s !== 'email' && !CLICK_THROUGH.has(s));
  if (unsupported) return { fallback: `needs the ${unsupported} step` };
  if (gate.val('comment_yt') === '1') return { fallback: 'needs a YouTube comment' };

  const origin = new URL(page.url || url).origin;
  const post = async (path, body) => {
    const res = await fetchFn(origin + path, {
      method: 'POST', credentials: 'include', body,
      headers: { 'X-Requested-With': 'XMLHttpRequest', ...(gate.csrf && { 'X-CSRF-TOKEN': gate.csrf }) },
    });
    return res.ok ? res.json().catch(() => null) : null;
  };

  const wantsEmail = gate.steps.includes('email');
  if (wantsEmail) {
    if (!email || (gate.asksName && !name)) return { fallback: 'needs your email and name' };
    if (gate.captcha) return { fallback: 'shows a captcha' };
    const r = await post('/verifyEmailAddress', new URLSearchParams({
      validateEmailAddress: email, fan_gate_id: gate.val('fan_gate_id'), email_name: gate.asksName ? name : '',
      adcode: gate.val('adcode'), hypesource: gate.val('hypesource'),
    }));
    if (r?.status !== 'T') return { fallback: 'the email was not accepted' };
  }

  const body = new URLSearchParams({
    file: encodeURIComponent(gate.file), download_visit: 'true', profile_downloads: 'true',
    time: String(Math.floor(Math.random() * (Number(gate.val('duration')) || 180_000))), page: 'nonsingle',
    is_skippable: gate.val('is_skippable'), steps: gate.val('nwSteps'), email: wantsEmail ? email : '',
    download_action: 'DOWNLOAD', wrndk: gate.val('wrndk'), is_mobile: gate.val('is_mobile'),
    external_id: gate.externalId, hypesource: gate.val('hypesource'), adcode: gate.val('adcode'), gvf: gate.val('gvf'),
  });
  for (const s of gate.steps) if (s !== 'email') body.append('skip_gate_steps[]', s);
  const res = await post('/gate/download/ul', body);
  if (!res?.download_status || !/^https:\/\//.test(res.URL ?? '')) return { fallback: 'Hypeddit did not release the file' };
  return { url: res.URL };
}
