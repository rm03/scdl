# scdl contract

Chrome MV3 extension, plain JS, **no build step, no runtime dependencies**. Everything shippable is under `extension/`.
Click "Free DL" on a SoundCloud track -> file downloads -> anything the run added to the user's accounts is removed.

## Ground rules
- Fast path first (`src/lib/fast/<provider>.js`): the same requests the page sends, for steps it only tracks client-side
  and for emails really submitted. Never claim a step the provider verifies. Everything else runs in a tab, using the
  page's own controls. Droploud is in between: its API only answers its own pages, so `gates/droploud.js` sends the
  requests from the gate tab, visits only the SoundCloud approval, and falls back to the page's controls if anything is off.
  Never tamper with hidden fields, solve/bypass captchas, or spoof trust signals (`isTrusted`, `gvf`, `gvt`).
- Hypeddit's SoundCloud step has been voluntary since June 2026, so no SoundCloud action is made for it.
- OAuth consent is the user's click. Exception: SoundCloud's Allow page for the current gate, unless they turned off `autoApprove`.
- Undo only what the run added: undo = (after - before) ∩ expected. Never touch follows/likes/reposts that existed before.
- Never log tokens or email.

## Files and owners
| File | Owner |
|---|---|
| `extension/manifest.json`, `src/background.js`, `src/lib/{run,undo,soundcloud,downloads}.js`, `src/sc-bridge.js` | lead |
| `src/gates/common.js`, `src/gates/hypeddit.js`, `src/gates/droploud.js`, `test/gates*.test.js`, `test/fixtures/` | gates |
| `src/ui/soundcloud-button.js`, `src/ui/soundcloud-button.css`, `src/ui/popup.{html,js,css}`, `src/ui/options.{html,js,css}`, `icons/`, `test/ui*.test.js` | ui |
| `src/lib/spotify.js`, `test/spotify.test.js` | spotify |

Content scripts are classic scripts (no `import`), wrapped in an IIFE. Background and `src/lib/*` are ES modules.

## Settings: `chrome.storage.local.settings`
`{ email:'', name:'', comments:['🔥🔥'], cleanup:true, closeTab:true, autoApprove:true }` (missing keys = these defaults)

## Run state: `chrome.storage.local.runs` (array, newest first, max 50)
`{ id, trackId, title, artist, permalink, gateUrl, gateHost, state, detail, startedAt, finishedAt, filename, undone:[label], leftovers:[{label,url,retry?}] }`
`state`: `queued | working | needs_you | cleaning | done | failed`. `detail` is one short sentence; the user only sees it for `needs_you` and `failed`.

## Messages (chrome.runtime.sendMessage)
UI -> background
- `{type:'run:start', permalink}` -> `{ok, runId}` or `{ok:false,error}`
- `{type:'run:cancel', runId}`; `{type:'run:focus', runId}` (bring gate tab forward); `{type:'run:cleanup', runId}` (retry undo)
- `{type:'track:probe', permalink}` -> `{kind:'direct'|'gate'|'link'|'none', host}`; `gate` = supported gate, `link` = a purchase link we cannot automate
- `{type:'spotify:connect'|'spotify:disconnect'}` -> `{ok, error?}`; `{type:'spotify:status'}` -> `{connected}`
UI follows progress through `chrome.storage.onChanged` on `runs`.

Gate content script -> background
- `{type:'gate:hello'}` -> `{run:null}` or `{run:{id, trackId, title, settings:{email,name,comment,cleanup}}}`. **Do nothing at all when run is null** (user is browsing normally).
- `{type:'gate:status', detail}` progress
- `{type:'gate:expect', items:[...]}` declare what the gate may do BEFORE it does it. Resolves after the "before" snapshot is stored; await it.
  Items: `{platform:'soundcloud',kind:'follow',url}`, `{platform:'soundcloud',kind:'like'|'repost'|'comment',url}` (the track the gate acts on),
  `{platform:'spotify',kind:'artist'|'playlist'|'track'|'album'|'user',id,label}`, `{platform:'other',label,url}` (cannot be undone by us; listed to the user),
  `{platform:'gate',label,url}` (only the gate's own page can undo it; listed to the user unless `gate:undo` says it is gone)
- `{type:'gate:popups', allow:true|false, autoClose?:true}` allow popups on the gate host while an OAuth popup is needed. Await before clicking.
- `{type:'gate:perform', kind:'repost'|'like', url}` -> `{ok}` background does it on SoundCloud through the user's own session (Droploud manual repost)
- `{type:'gate:needsYou', reason}` user must act (captcha, consent, missing email); background focuses the tab. Send `gate:status` when resumed.
- `{type:'gate:show'}` brings the gate tab forward, for a page that won't finish drawing in the background
- `{type:'gate:downloading'}` immediately before clicking the final download control
- `{type:'gate:file', url}` the released file; the background downloads it
- `{type:'gate:sleep', ms}` waits in the background, because Chrome slows timers in background tabs
- `{type:'gate:fail', reason, tell?}`; without `tell` the user sees a generic message

Background -> gate content script
- `{type:'gate:undo', runId}` once the run is over, before its tab closes; only if a `gate` item was declared.
  -> `{ok, undone:[label], untouched?}`; `ok` = nothing from this run is left there, `untouched` = the gate never got access at all

## `src/lib/spotify.js`
```js
export function redirectUri()                       // chrome.identity.getRedirectURL('spotify')
export async function connect(clientId)              // PKCE via chrome.identity.launchWebAuthFlow; stores tokens in chrome.storage.local.spotifyAuth
export async function isConnected()
export async function snapshot(items)                // -> [{...item, had:boolean}]
export async function undo(snapshotItems)            // removes only had===false && present now -> {undone:[label], failed:[{label,url}]}
export function webUrl(item)                         // open.spotify.com link
```

## Tests
`node --test test/`. Playwright + installed Chromium may be used as a devDependency for DOM tests.
