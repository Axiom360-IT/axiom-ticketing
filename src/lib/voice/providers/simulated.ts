import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { VoiceProvider, VoiceWebhookEvent } from "./types";

// The provider that dials nobody. It exists so the whole pipeline — settings,
// safeguards, call log, signed webhook, note on the ticket — can be run end to
// end before a real voice platform is chosen, and stays useful afterwards as a
// way to rehearse a change without ringing a phone.
//
// Its webhook is signed the way most platforms sign theirs: HMAC-SHA256 of the
// raw body with the shared secret, sent in `x-voice-signature` (optionally as
// `sha256=<hex>`). A real adapter replaces `verifyWebhook` / `parseWebhook`
// with that platform's own scheme and payload.

export const SIGNATURE_HEADER = "x-voice-signature";

export function signSimulatedBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export const simulatedProvider: VoiceProvider = {
  id: "simulated",

  async placeCall() {
    // Nothing is dialled. The id only has to be unique and recognisable.
    return { providerCallId: `sim_${randomUUID()}` };
  },

  verifyWebhook({ rawBody, headers, secret }) {
    if (!secret) return false;
    const header = headers.get(SIGNATURE_HEADER);
    if (!header) return false;
    const given = header.trim().replace(/^sha256=/i, "").toLowerCase();
    const expected = signSimulatedBody(rawBody, secret);
    // Equal-length hex only: timingSafeEqual throws on a length mismatch.
    if (given.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  },

  parseWebhook(rawBody) {
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return null;
    }
    if (typeof json !== "object" || json === null) return null;
    const o = json as Record<string, unknown>;
    if (typeof o.providerCallId !== "string" || o.providerCallId === "") return null;
    if (o.outcome !== "completed" && o.outcome !== "no_answer" && o.outcome !== "failed") {
      return null;
    }
    const event: VoiceWebhookEvent = {
      providerCallId: o.providerCallId,
      outcome: o.outcome,
    };
    if (typeof o.summary === "string") event.summary = o.summary;
    if (typeof o.transcript === "string") event.transcript = o.transcript;
    if (typeof o.error === "string") event.error = o.error;
    if (typeof o.durationSeconds === "number" && Number.isFinite(o.durationSeconds)) {
      event.durationSeconds = Math.max(0, Math.round(o.durationSeconds));
    }
    return event;
  },
};
