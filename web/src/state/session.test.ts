import { describe, expect, it } from "vitest";
import { readSession } from "./session";

const ORIGIN = "https://daw.example";

function open(hash: string, store = new Map<string, string>()) {
  const urls: string[] = [];
  const session = readSession({
    location: { hash, origin: ORIGIN, pathname: "/", search: "" },
    history: { replaceState: (_state, _title, url) => void urls.push(String(url)) },
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
  });
  return { session, urls, store };
}

describe("readSession", () => {
  it("takes the token out of the address bar and remembers the session", () => {
    const { session, urls, store } = open("#song=s1&token=secret");
    expect(session).toEqual({ songId: "s1", apiBaseUrl: ORIGIN, token: "secret" });
    expect(urls).toEqual(["/#song=s1"]);
    expect(open("", store).session).toEqual(session);
    expect(open("#song=s1", store).session).toEqual(session);
  });

  it("falls back to the demo without a session, or when asked to", () => {
    expect(open("").session).toBeNull();
    const { store } = open("#song=s1&token=secret");
    expect(open("#demo", store).session).toBeNull();
  });

  it("never hands a stored token to another server or song", () => {
    const { store } = open("#song=s1&token=secret");
    expect(open("#song=s1&api=https://evil.example", store).session).toBeNull();
    expect(open("#song=s2", store).session).toBeNull();
  });

  it("strips the token even when the rest of the link is unusable", () => {
    const { session, urls } = open("#song=../x&token=secret");
    expect(session).toBeNull();
    expect(urls[0]).not.toContain("secret");
  });

  it("accepts plain HTTP only on this machine", () => {
    expect(open("#song=s1&token=t&api=http://daw.example").session).toBeNull();
    expect(open("#song=s1&token=t&api=javascript:alert(1)").session).toBeNull();
    expect(open("#song=s1&token=t&api=http://127.0.0.1:8787/").session?.apiBaseUrl).toBe("http://127.0.0.1:8787");
  });

  it("survives a corrupt store", () => {
    expect(open("", new Map([["garageblood:session", "{oops"]])).session).toBeNull();
  });
});
