import { ENVIRONMENTS } from "../../config/environment";
import { AnalyticsEvents, type AnalyticsEventName, type AnalyticsEventProperties } from "./analytics-events";
import type { ConsentClient } from "./consent";
import { currentProtocolEnvironment } from "./environment";
import { logAnalyticsFailure } from "./flow-logging";

/** In-memory correlation for the events from one request. */
export type AnalyticsSession = { distinctId?: string };

/** Delivers a consented event through the app backend's fuzzy capture proxy. */
export async function captureAnalyticsEvent<Event extends AnalyticsEventName>(
  event: Event,
  properties: AnalyticsEventProperties<Event>,
  session: AnalyticsSession,
  consentClient: ConsentClient,
): Promise<void> {
  const token = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN?.trim();
  if (!token) return;
  const parsed = AnalyticsEvents[event].safeParse(properties);
  if (!parsed.success) {
    logAnalyticsFailure(event, "invalid_properties");
    return;
  }

  try {
    const environment = currentProtocolEnvironment();
    // The proxy uses the session ID to apply the same scheduling delay to related events.
    const id = session.distinctId ??= crypto.randomUUID();
    const batchEvent = {
      event,
      uuid: crypto.randomUUID(),
      distinct_id: id,
      timestamp: new Date().toISOString(),
      properties: {
        ...parsed.data,
        source: "web_authenticator",
        environment,
        partner_analytics: true,
        partner_session_id: id,
        $session_id: id,
        drop_session_and_geo: true,
        // TODO: Have app-backend-rest preserve this flag when forwarding these events.
        $process_person_profile: false,
      },
    };
    const choice = await consentClient.read().catch(() => "unset" as const);
    if (choice !== "granted") return;

    const response = await fetch(ENVIRONMENTS[environment].posthogBatchUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: token, batch: [batchEvent] }),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      keepalive: true,
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) logAnalyticsFailure(event, "http_error", response.status);
  } catch (cause) {
    logAnalyticsFailure(event, cause instanceof DOMException && cause.name === "TimeoutError" ? "timeout" : "request_failed");
  }
}
