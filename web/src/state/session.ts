/**
 * Where the app gets its session from: `#song=<id>&token=<jwt>[&api=<origin>]` in the URL
 * fragment, which browsers never send to a server, or the copy of it kept in localStorage.
 */

export interface SessionConfig {
  songId: string;
  apiBaseUrl: string;
  token: string;
}

export const STORAGE_KEY = "garageblood:session";
export const SONG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface SessionEnvironment {
  location: Pick<Location, "hash" | "origin" | "pathname" | "search">;
  history: Pick<History, "replaceState">;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
}

/** `null` means demo mode: `#demo`, or nothing usable was given. */
export function readSession(env: SessionEnvironment): SessionConfig | null {
  const params = new URLSearchParams(env.location.hash.replace(/^#/, ""));
  if (params.has("demo")) return null;

  const stored = readStored(env.storage);
  const token = params.get("token");
  // Take the secret out of the address bar and the history entry before anything else runs.
  if (token !== null) {
    params.delete("token");
    const rest = params.toString();
    env.history.replaceState(null, "", `${env.location.pathname}${env.location.search}${rest ? `#${rest}` : ""}`);
  }
  if (!params.has("song") && token === null) return stored;

  const songId = params.get("song") ?? "";
  const apiBaseUrl = normalizeApiBaseUrl(params.get("api") ?? env.location.origin);
  if (!SONG_ID_RE.test(songId) || apiBaseUrl === null) return null;
  if (token) {
    const session = { songId, apiBaseUrl, token };
    try {
      env.storage?.setItem(STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Private browsing or quota: the session still works until reload.
    }
    return session;
  }
  // A link without a token may reuse the stored one, but only for the same song and server:
  // otherwise a crafted `api` could have the token sent anywhere.
  return stored?.songId === songId && stored.apiBaseUrl === apiBaseUrl ? stored : null;
}

function readStored(storage: SessionEnvironment["storage"]): SessionConfig | null {
  try {
    const raw = JSON.parse(storage?.getItem(STORAGE_KEY) ?? "null") as Partial<SessionConfig> | null;
    const apiBaseUrl = normalizeApiBaseUrl(raw?.apiBaseUrl ?? "");
    if (!raw?.token || !raw.songId || !SONG_ID_RE.test(raw.songId) || apiBaseUrl === null) return null;
    return { songId: raw.songId, apiBaseUrl, token: raw.token };
  } catch {
    return null;
  }
}

/** HTTPS only, except on this machine, so that a token never crosses a network in the clear. */
function normalizeApiBaseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}
