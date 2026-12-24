// Works out and reverses what a run added to the user's SoundCloud account.
// Rule: undo = (after - before) ∩ expected. If "before" is unknown, nothing is touched and it is reported instead.

const slug = (url) => { try { return new URL(url).pathname.split('/')[1]?.toLowerCase() ?? ''; } catch { return ''; } };

// The gate often acts on a different upload from the one the user clicked, so each item names its own track.
const trackUrl = (i, track) => i.url ?? track.permalink;

// The parts that don't depend on the gate.
export async function accountState(sc) {
  const uid = (await sc.me()).id;
  const [followings, comments] = await Promise.all([sc.followingIds(uid), sc.myComments(uid)]);
  return { uid, followings, commentIds: comments.map((c) => c.id), tracks: {} };
}

// Fills in only what is missing, so a reload half way through a gate can't overwrite the true "before".
export async function takeSnapshot(sc, track, items, prev = null) {
  const mine = items.filter((i) => i.platform === 'soundcloud');
  const snap = { ...(prev ?? {}), tracks: { ...(prev?.tracks ?? {}) } };
  if (!mine.length) return snap;
  snap.uid ??= (await sc.me()).id;
  const kinds = new Set(mine.map((i) => i.kind));
  snap.follows = { ...snap.follows };
  const perTrack = new Map(); // url -> kinds
  for (const i of mine) if (i.kind !== 'follow') perTrack.set(trackUrl(i, track), new Set([...(perTrack.get(trackUrl(i, track)) ?? []), i.kind]));
  await Promise.all([
    (async () => { if (kinds.has('follow')) snap.followings ??= await sc.followingIds(snap.uid); })(),
    (async () => { if (kinds.has('comment')) snap.commentIds ??= (await sc.myComments(snap.uid)).map((c) => c.id); })(),
    // The link in the gate can be an old name, so match on the account id where possible.
    ...mine.filter((i) => i.kind === 'follow').map(async (i) => {
      snap.follows[i.url] ??= await sc.resolve(i.url).then((u) => u?.id ?? null, () => null);
    }),
    ...[...perTrack].map(async ([url, on]) => {
      const t = (snap.tracks[url] = { ...snap.tracks[url] });
      t.id ??= url === track.permalink ? track.id : (await sc.resolve(url)).id;
      await Promise.all([
        (async () => { if (on.has('like')) t.liked ??= await sc.hasLiked(t.id); })(),
        (async () => { if (on.has('repost')) t.reposted ??= await sc.hasReposted(t.id); })(),
      ]);
    }),
  ]);
  return snap;
}

// `removed`: keys already undone. They are never touched again: if one is back, the user put it there.
// `only`: when set, just these keys may be undone (the ones that failed before).
// Returns { undone: [label], removed: [key], failed: [{label, url, key}] }. A key ending in ":*" is a whole check.
export async function undoSoundCloud(sc, track, items, snap, commentBody, { only = null, removed: before = [] } = {}) {
  const mine = items.filter((i) => i.platform === 'soundcloud');
  const undone = [];
  const removed = [];
  const failed = [];
  if (!mine.length) return { undone, removed, failed };

  const allowed = (key) => !before.includes(key) && (!only || only.includes(key) || only.includes(`${key.split(':')[0]}:*`));
  const attempt = async (key, done, label, url, fn) => {
    if (!allowed(key)) return;
    try { if (await fn()) { undone.push(done); removed.push(key); } } catch { failed.push({ label, url, key }); }
  };
  const me = await sc.me();
  if (!snap?.uid || me.id !== snap.uid) {
    return { undone, removed, failed: mine.map((i) => ({ label: describe(i), url: trackUrl(i, track), key: `${i.kind}:*` })) };
  }

  const follows = mine.filter((i) => i.kind === 'follow');
  if (follows.length && (!only || only.some((k) => k.startsWith('follow:')))) {
    try {
      if (!Array.isArray(snap.followings)) throw new Error('unknown before');
      const had = new Set(snap.followings);
      const added = (await sc.followingIds(me.id)).filter((id) => !had.has(id));
      const ids = new Set(follows.map((i) => snap.follows?.[i.url]).filter(Boolean));
      const slugs = new Set(follows.map((i) => slug(i.url)).filter(Boolean));
      const loose = follows.map((i) => i.loose?.toLowerCase()).filter(Boolean);
      for (const id of added) {
        if (!allowed(`follow:${id}`)) continue;
        const u = await sc.user(id);
        const p = u.permalink.toLowerCase();
        if (!ids.has(id) && !slugs.has(p) && !loose.some((l) => p.includes(l))) continue; // the user's own follow
        await attempt(`follow:${id}`, `Unfollowed ${u.username}`, `Follow of ${u.username}`, u.permalink_url, async () => { await sc.unfollow(id); return true; });
      }
    } catch { failed.push({ label: 'Check who you follow', url: 'https://soundcloud.com/you/following', key: 'follow:*' }); }
  }
  for (const i of mine) {
    const url = trackUrl(i, track);
    const t = snap.tracks?.[url];
    if (i.kind === 'like' && t?.liked === false) {
      await attempt(`like:${t.id}`, 'Removed like', 'Like', url, async () => (await sc.hasLiked(t.id)) && !!(await sc.unlike(me.id, t.id)));
    }
    if (i.kind === 'repost' && t?.reposted === false) {
      await attempt(`repost:${t.id}`, 'Removed repost', 'Repost', url, async () => (await sc.hasReposted(t.id)) && !!(await sc.unrepost(t.id)));
    }
  }
  const comments = mine.filter((i) => i.kind === 'comment');
  if (comments.length) {
    await attempt('comment:*', 'Deleted comment', 'Comment', trackUrl(comments[0], track), async () => {
      if (!Array.isArray(snap.commentIds)) throw new Error('unknown before');
      const had = new Set(snap.commentIds);
      const on = new Set(comments.map((i) => snap.tracks?.[trackUrl(i, track)]?.id));
      const added = (await sc.myComments(me.id))
        .filter((c) => !had.has(c.id) && on.has(c.trackId) && c.body?.trim() === commentBody?.trim());
      for (const c of added) await sc.deleteComment(c.id);
      return added.length > 0;
    });
  }
  return { undone, removed, failed };
}

export function describe(i) {
  if (i.label) return i.label;
  return { follow: `Follow of ${slug(i.url)}`, like: 'Like', repost: 'Repost', comment: 'Comment' }[i.kind] ?? i.kind;
}
