import { z } from "zod";

export const AnalyticsEvents = {
  selfie_check_initiated: z.strictObject({
    rp_id: z.string().regex(/^rp_[0-9a-f]{1,16}$/i),
  }),
} as const;

export type AnalyticsEventName = keyof typeof AnalyticsEvents;
export type AnalyticsEventProperties<Event extends AnalyticsEventName> = z.infer<(typeof AnalyticsEvents)[Event]>;
