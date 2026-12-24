# SoundCloud free downloads

A Chrome extension that downloads free SoundCloud tracks in one click. It gets through the download gate for you, then
removes the follows, likes, reposts and comments the gate added. Anything you had already done stays.

## Install

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick this repo's `extension` folder.
3. Open the extension's options. Add an email for pages that ask for one. Turn on **Clean up Spotify too** if you want that.
4. Reload any SoundCloud tabs that were already open.

A download button now shows on SoundCloud tracks. "Link" means the site isn't supported, so the button just opens it.

## Supported gates

See [docs/PROVIDERS.md](docs/PROVIDERS.md). Design notes are in [docs/CONTRACT.md](docs/CONTRACT.md).

## Tests

    npm install
    npm test
    SCDL_EMAIL=you@example.com node test/e2e-live.mjs <soundcloud track url>   # real downloads, signed out
