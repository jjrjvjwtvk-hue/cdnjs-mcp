// Shared fetch with a tiny TTL cache.
//
// Workers are short-lived, so the cache only collapses bursts within one
// isolate (e.g. npm_compat looking up the same peer twice). There is no shared
// cache to go stale.

const cache = new Map();
const TTL_MS = 5 * 60 * 1000;
const UA = "cdnjs-mcp (+https://github.com/jjrjvjwtvk-hue/cdnjs-mcp)";

export class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function get(url, accept, parse) {
  const key = `${accept} ${url}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.body;
  const res = await fetch(url, { headers: { accept, "user-agent": UA } });
  if (res.status === 404) throw new HttpError(`Not found: ${url}`, 404);
  if (!res.ok) throw new HttpError(`${new URL(url).host} returned ${res.status}`, res.status);
  const body = await parse(res);
  cache.set(key, { at: Date.now(), body });
  return body;
}

export const getJson = (url, accept = "application/json") => get(url, accept, (r) => r.json());

/** Test hook: start from a cold cache. */
export const clearCache = () => cache.clear();

export const getText = (url, accept = "*/*") => get(url, accept, (r) => r.text());
