import test from 'node:test';
import assert from 'node:assert/strict';
import { takeSnapshot, undoSoundCloud } from '../extension/src/lib/undo.js';
import { routeTrack, unwrap, isGateDownload } from '../extension/src/lib/route.js';

const track = { id: 9, permalink: 'https://soundcloud.com/a/t' };
const GATE = 'https://soundcloud.com/label/same-track'; // the gate's upload, not the clicked one
const USERS = { 1: 'old', 2: 'jus_ron', 3: 'mine', 4: 'droploud-official' };
function fake(state) {
  return {
    resolve: async (url) => ({ id: url === GATE ? 88 : 0 }),
    me: async () => ({ id: state.uid ?? 7 }),
    followingIds: async () => [...state.follows],
    user: async (id) => ({ id, permalink: USERS[id], username: USERS[id], permalink_url: `https://soundcloud.com/${USERS[id]}` }),
    hasLiked: async (id) => id === 88 && state.liked, hasReposted: async (id) => id === 88 && state.reposted,
    myComments: async () => [...state.comments],
    unfollow: async (id) => { state.follows = state.follows.filter((x) => x !== id); return true; },
    unlike: async () => { state.liked = false; return true; },
    unrepost: async () => { state.reposted = false; return true; },
    deleteComment: async (id) => { state.comments = state.comments.filter((c) => c.id !== id); },
  };
}
const items = [
  { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/Jus_Ron' },
  { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/old' },
  { platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/droploud', loose: 'droploud' },
  ...['like', 'repost', 'comment'].map((kind) => ({ platform: 'soundcloud', kind, url: GATE })),
];

test('undoes only what the gate added', async () => {
  const s = { follows: [1], liked: false, reposted: false, comments: [{ id: 50, body: 'fire', trackId: 88 }] };
  const sc = fake(s);
  const snap = await takeSnapshot(sc, track, items);
  Object.assign(s, { follows: [1, 2, 3, 4], liked: true, reposted: true, comments: [{ id: 51, body: 'fire', trackId: 88 }, { id: 52, body: 'my own', trackId: 88 }, { id: 53, body: 'fire', trackId: 9 }, { id: 50, body: 'fire', trackId: 88 }] });
  const r = await undoSoundCloud(sc, track, items, snap, 'fire');
  assert.deepEqual(s.follows, [1, 3]); // previous follow and the user's own new follow stay
  assert.deepEqual(s.comments.map((c) => c.id), [52, 53, 50]);
  assert.equal(s.liked, false); assert.equal(s.reposted, false);
  assert.equal(r.undone.length, 5); assert.equal(r.failed.length, 0);
  assert.equal((await undoSoundCloud(sc, track, items, snap, 'fire')).undone.length, 0); // second sweep is a no-op
});

test('keeps an existing like and repost', async () => {
  const s = { follows: [], liked: true, reposted: true, comments: [] };
  const sc = fake(s);
  await undoSoundCloud(sc, track, items, await takeSnapshot(sc, track, items), 'x');
  assert.equal(s.liked, true); assert.equal(s.reposted, true);
});

test('a later snapshot does not replace the first', async () => {
  const s = { follows: [1], liked: false, reposted: false, comments: [] };
  const sc = fake(s);
  const first = await takeSnapshot(sc, track, items);
  s.follows = [1, 2]; s.liked = true;
  assert.deepEqual(await takeSnapshot(sc, track, items, first), first);
});

test('touches nothing without a snapshot or after an account switch', async () => {
  const s = { follows: [1, 2], liked: true, reposted: true, comments: [] };
  const sc = fake(s);
  assert.equal((await undoSoundCloud(sc, track, items, null, 'x')).failed.length, items.length);
  assert.equal((await undoSoundCloud(sc, track, items, { uid: 99, followings: [], liked: false }, 'x')).failed.length, items.length);
  assert.deepEqual(s.follows, [1, 2]); assert.equal(s.liked, true);
});

test('routing', () => {
  const hosts = { 'hypeddit.com': {}, 'droploud.com': {} };
  assert.equal(unwrap('https://gate.sc/?url=https%3A%2F%2Fhypeddit.com%2Fx&token=1'), 'https://hypeddit.com/x');
  assert.equal(routeTrack({ downloadable: true, has_downloads_left: true }, hosts).kind, 'direct');
  assert.equal(routeTrack({ downloadable: true, has_downloads_left: false, purchase_url: 'http://www.hypeddit.com/x' }, hosts).url, 'https://www.hypeddit.com/x');
  assert.equal(routeTrack({ purchase_url: 'https://beatport.com/x', description: 'dl: https://droploud.com/track/1' }, hosts).host, 'droploud.com');
  assert.equal(routeTrack({ purchase_url: 'https://nothypeddit.com/x' }, hosts).kind, 'link');
  assert.equal(routeTrack({ purchase_url: 'javascript:alert(1)' }, hosts).kind, 'none');
  assert.equal(routeTrack({}, hosts).kind, 'none');
  const links = { 'influenceplanner.com': { links: ['ipln.io', 'gate.influenceplanner.com'] } };
  assert.equal(routeTrack({ purchase_url: 'https://ipln.io/x' }, links).host, 'influenceplanner.com');
  assert.equal(routeTrack({ purchase_url: 'https://influenceplanner.com/pricing' }, links).kind, 'link', 'not a gate');
});

test('download matching', () => {
  assert.ok(isGateDownload({ url: 'https://cdn.x/a', referrer: 'https://hypeddit.com/x' }, 'hypeddit.com', 60000));
  assert.ok(isGateDownload({ url: 'https://r2.dev/song.wav', referrer: '' }, 'droploud.com', 1000));
  assert.ok(!isGateDownload({ url: 'https://other.com/report.pdf', referrer: 'https://other.com' }, 'hypeddit.com', 1000));
});

test('undoes the follow of an artist whose link uses an old name', async () => {
  const s = { follows: [1], comments: [] };
  const sc = { ...fake(s), resolve: async () => ({ id: 2 }) };
  const renamed = [{ platform: 'soundcloud', kind: 'follow', url: 'https://soundcloud.com/old-name' }];
  const snap = await takeSnapshot(sc, track, renamed);
  s.follows = [1, 2, 3];
  await undoSoundCloud(sc, track, renamed, snap, 'x');
  assert.deepEqual(s.follows, [1, 3]);
});
