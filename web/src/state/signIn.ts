import { SONG_ID_RE, STORAGE_KEY, readSession, type SessionConfig, type SessionEnvironment } from "./session";

/** Song that people land in when the link names none. */
const DEFAULT_SONG_ID = "main";

/**
 * Asks the server for a token when the link has none. A server behind the site password hands one
 * out to whoever got this far; any other server says 404, and the kept session is used, if any.
 */
export async function openSession(env: SessionEnvironment, fetchFn: typeof fetch = fetch): Promise<SessionConfig | null> {
  const params = new URLSearchParams(env.location.hash.replace(/^#/, ""));
  const kept = readSession(env);
  const { origin } = env.location;
  if (params.has("demo") || params.has("token") || (params.has("api") && params.get("api") !== origin)) return kept;

  const songId = params.get("song") ?? (kept?.apiBaseUrl === origin ? kept.songId : DEFAULT_SONG_ID);
  if (!SONG_ID_RE.test(songId)) return kept;
  const token = await requestToken(songId, fetchFn);
  if (token === null) return kept;

  const session = { songId, apiBaseUrl: origin, token };
  try {
    env.storage?.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Private browsing or quota: the next visit asks again.
  }
  // So that the address can be shared.
  env.history.replaceState(null, "", `${env.location.pathname}${env.location.search}#song=${songId}`);
  return session;
}

async function requestToken(songId: string, fetchFn: typeof fetch): Promise<string | null> {
  try {
    const response = await fetchFn("/api/v1/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ song_id: songId }),
    });
    if (!response.ok) return null;
    const { token } = (await response.json()) as { token?: unknown };
    return typeof token === "string" ? token : null;
  } catch {
    return null;
  }
}
