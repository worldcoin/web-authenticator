import { abortable } from "./async";

/** Fetches without credentials, redirects, caching or a referrer, and rejects once `signal` aborts. */
export function fetchUncredentialed(url: string | URL, init: RequestInit, signal: AbortSignal): Promise<Response> {
  return abortable(fetch(url, {
    ...init,
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  }), signal);
}
