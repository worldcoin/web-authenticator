import { z } from "zod";

const rpEvent = z.strictObject({
  rp_id: z.string().regex(/^rp_[0-9a-f]{1,16}$/i),
});

export const AnalyticsEvents = {
  presence_check_initiated: rpEvent,
  presence_check_failed: rpEvent.extend({
    stage: z.literal("tee_checks"),
    reason: z.enum(["quality_rejected", "challenge_rejected", "poseguard_rejected"]),
  }),
  presence_check_succeeded: rpEvent,
  proof_of_presence_sharing_success: rpEvent,
} as const;

export type AnalyticsEventName = keyof typeof AnalyticsEvents;
export type AnalyticsEventProperties<Event extends AnalyticsEventName> = z.infer<(typeof AnalyticsEvents)[Event]>;
