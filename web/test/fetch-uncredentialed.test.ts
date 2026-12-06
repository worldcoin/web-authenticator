import { expect, spyOn, test } from "bun:test";
import { fetchUncredentialed } from "../lib/fetch-uncredentialed";

test("callers cannot turn credentials, redirects, caching or the referrer back on", async () => {
  const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await fetchUncredentialed("https://service.test/", {
      method: "PUT",
      credentials: "include",
      redirect: "follow",
      cache: "default",
      referrerPolicy: "unsafe-url",
    }, new AbortController().signal);
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({
      method: "PUT",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  } finally {
    fetched.mockRestore();
  }
});
