import { z } from "zod";

const rpEvent = z.strictObject({
  /** The relying party ID from the validated request. */
  rp_id: z.string().regex(/^rp_[0-9a-f]{1,16}$/i),
});

export const AnalyticsEvents = {
  /** A verified request became visible with analytics consent. */
  proof_of_presence_request_opened: rpEvent,
  /** The Presence Check camera screen became visible. */
  presence_check_initiated: rpEvent,
  /** The TEE rejected one capture attempt. */
  presence_check_failed: rpEvent.extend({
    /** Quality rejections can come from the center frame or a challenge frame. */
    reason: z.enum(["quality_rejected", "challenge_rejected", "poseguard_rejected"]),
  }),
  /** The wallet saved the new Proof of Presence credential. */
  presence_check_succeeded: rpEvent,
  /** The Bridge accepted the encrypted proof response. */
  proof_of_presence_sharing_success: rpEvent.extend({
    /** Whether the wallet already held the credential or enrolled it for this request. */
    credential_source: z.enum(["existing", "enrolled"]),
  }),
} as const;

export type AnalyticsEventName = keyof typeof AnalyticsEvents;
export type AnalyticsEventProperties<Event extends AnalyticsEventName> = z.infer<(typeof AnalyticsEvents)[Event]>;
