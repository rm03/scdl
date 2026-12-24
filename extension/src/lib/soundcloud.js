// SoundCloud operations, built on an injected `call({method, path, query}) -> {status, data}`.
export class ScError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

const nextQuery = (href) => (href ? Object.fromEntries(new URL(href).searchParams) : null);

export function createSoundCloud(call) {
  async function req(method, path, query, okStatuses = []) {
    const r = await call({ method, path, query });
    if ((r.status >= 200 && r.status < 300) || okStatuses.includes(r.status)) return r;
    if (r.status === 401) throw new ScError('Sign in to SoundCloud first', 401);
    throw new ScError('SoundCloud is not responding. Try again', r.status);
  }

  async function* pages(path, query, maxPages = 60) {
    for (let i = 0; query; i++) {
      if (i >= maxPages) throw new ScError('Too many pages');
      const { data } = await req('GET', path, query);
      if (!Array.isArray(data?.collection)) throw new ScError('Unexpected answer from SoundCloud');
      yield data.collection;
      query = nextQuery(data?.next_href);
    }
  }

  return {
    me: async () => (await req('GET', '/me')).data,
    resolve: async (url) => (await req('GET', '/resolve', { url })).data,
    user: async (id) => (await req('GET', `/users/${id}`)).data,
    async downloadUrl(id, secret) {
      return (await req('GET', `/tracks/${id}/download`, { secret_token: secret })).data?.redirectUri;
    },
    async followingIds(uid) {
      const ids = [];
      for await (const p of pages(`/users/${uid}/followings/ids`, { limit: 5000 })) ids.push(...p);
      return ids;
    },
    async hasLiked(trackId) {
      for await (const p of pages('/me/track_likes/ids', { limit: 200 })) if (p.includes(trackId)) return true;
      return false;
    },
    async hasReposted(trackId) {
      return (await req('GET', `/me/track_reposts/${trackId}`, {}, [404])).status !== 404;
    },
    // Newest first; a comment made during a run is always near the top.
    async myComments(uid) {
      const { data } = await req('GET', `/users/${uid}/comments`, { limit: 50 });
      if (!Array.isArray(data?.collection)) throw new ScError('Unexpected answer from SoundCloud');
      return data.collection.map((c) => ({ id: c.id, body: c.body, trackId: c.track_id ?? c.track?.id }));
    },
    repost: (id) => req('PUT', `/me/track_reposts/${id}`),
    like: (uid, id) => req('PUT', `/users/${uid}/track_likes/${id}`),
    unfollow: (id) => req('DELETE', `/me/followings/${id}`, {}, [404]),
    unrepost: (id) => req('DELETE', `/me/track_reposts/${id}`, {}, [404]),
    unlike: (uid, id) => req('DELETE', `/users/${uid}/track_likes/${id}`, {}, [404]),
    deleteComment: (id) => req('DELETE', `/comments/${id}`, {}, [404]),
  };
}
