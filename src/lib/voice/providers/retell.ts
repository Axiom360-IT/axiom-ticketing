import {
  asRecord,
  asString,
  callVariables,
  hmacHex,
  parseJson,
  postToProvider,
  requireCallId,
  requireSecret,
  safeEqual,
} from "./shared";
import type { VoiceProvider, VoiceWebhookEvent } from "./types";

// Retell. The result address is set in their dashboard; results are signed with
// the API key as `x-retell-signature: v=<ms timestamp>,d=<hex>`, an HMAC of the
// raw body followed by that timestamp.
//
// We settle on `call_ended`, which every call gets (connected or not).
// `call_analyzed` arrives later with a summary, but waiting for it would leave
// a call unfinished whenever analysis is off.

const SIGNATURE_TOLERANCE_MS = 5 * 60_000;
const NO_ANSWER = new Set(["dial_no_answer", "dial_busy", "user_declined", "voicemail_reached"]);
const FAILED = new Set([
  "dial_failed",
  "invalid_destination",
  "marked_as_spam",
  "network_blocked",
  "telephony_provider_unavailable",
  "telephony_provider_permission_denied",
  "sip_routing_error",
  "concurrency_limit_reached",
  "no_valid_payment",
  "credit_exhausted",
  "budget_reached",
  "scam_detected",
  "registered_call_timeout",
]);

export const retellProvider: VoiceProvider = {
  id: "retell",

  async placeCall(input) {
    const key = requireSecret("Retell", input.apiKey, "API key");
    const res = await postToProvider("Retell", "https://api.retellai.com/v2/create-phone-call", {
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from_number: input.from,
        to_number: input.to,
        override_agent_id: input.agentId,
        retell_llm_dynamic_variables: callVariables(input.context),
        metadata: { voice_call_id: input.callId },
      }),
    });
    return { providerCallId: requireCallId("Retell", res.call_id) };
  },

  verifyWebhook({ rawBody, headers, secret }) {
    const match = /^v=(\d+),d=([0-9a-f]+)$/i.exec(headers.get("x-retell-signature")?.trim() ?? "");
    if (!secret || !match) return false;
    const [, timestamp, digest] = match;
    if (Math.abs(Date.now() - Number(timestamp)) > SIGNATURE_TOLERANCE_MS) return false;
    return safeEqual(digest.toLowerCase(), hmacHex("sha256", secret, rawBody + timestamp));
  },

  parseWebhook(rawBody) {
    const body = parseJson(rawBody);
    if (body.event !== "call_ended") return null;
    const call = asRecord(body.call);
    const providerCallId = asString(call.call_id);
    if (!providerCallId) return null;

    const reason = asString(call.disconnection_reason) ?? "";
    if (NO_ANSWER.has(reason)) return { providerCallId, outcome: "no_answer" };
    if (FAILED.has(reason) || reason.startsWith("error_")) {
      return { providerCallId, outcome: "failed", error: `Retell: ${reason}` };
    }

    const event: VoiceWebhookEvent = { providerCallId, outcome: "completed" };
    event.transcript = asString(call.transcript);
    const ms =
      typeof call.duration_ms === "number"
        ? call.duration_ms
        : Number(call.end_timestamp) - Number(call.start_timestamp);
    if (Number.isFinite(ms) && ms >= 0) event.durationSeconds = Math.round(ms / 1000);
    return event;
  },
};
