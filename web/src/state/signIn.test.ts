import { describe, expect, it, vi } from "vitest";
import { openSession } from "./signIn";

const ORIGIN = "https://daw.example";

async function open(hash: string, status: number, store = new Map<string, string>()) {
  const urls: string[] = [];
  const fetchFn = vi.fn(async () => Response.json({ token: "fresh" }, { status }));
  const session = await openSession(
    {
      location: { hash, origin: ORIGIN, pathname: "/", search: "" },
      history: { replaceState: (_state, _title, url) => void urls.push(String(url)) },
      storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    },
    fetchFn as unknown as typeof fetch,
  );
  return { session, urls, store, asked: fetchFn.mock.calls.length };
}

describe("openSession", () => {
  it("gets a token for the song in the link, the last one, or the default one", async () => {
    const first = await open("", 200);
    expect(first.session).toEqual({ songId: "main", apiBaseUrl: ORIGIN, token: "fresh" });
    expect(first.urls).toEqual(["/#song=main"]);
    const { store } = await open("#song=s1", 200);
    expect((await open("", 200, store)).session?.songId).toBe("s1");
  });

  it("keeps what it has where the server hands out no tokens", async () => {
    expect((await open("", 404)).session).toBeNull();
    const { store, asked, session } = await open("#song=s1&token=mine", 200);
    expect([asked, session?.token]).toEqual([0, "mine"]);
    expect((await open("#song=s1", 404, store)).session?.token).toBe("mine");
  });

  it("does not ask for the demo, another server or a bad song id", async () => {
    for (const hash of ["#demo", "#song=s1&api=https://other.example", "#song=../x"]) {
      expect(await open(hash, 200)).toMatchObject({ asked: 0, session: null });
    }
  });
});
