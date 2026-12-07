import { E164_PATTERN } from "../constants";
import {
  agentBrief,
  asString,
  callVariables,
  hmacHex,
  openingLine,
  parseJson,
  postToProvider,
  requireCallId,
  requireSecret,
  safeEqual,
} from "./shared";
import type { VoiceProvider, VoiceWebhookEvent } from "./types";

// Bland. With an Agent ID the script lives in their dashboard; without one we
// send a short script of our own. The result address goes with each call.
// Results are signed in `x-webhook-signature` (HMAC-SHA256, hex) with no
// timestamp; a replayed result is harmless because a call settles only once.

export const blandProvider: VoiceProvider = {
  id: "bland",

  async placeCall(input) {
    const key = requireSecret("Bland", input.apiKey, "API key");
    const script = input.agentId.trim()
      ? { agent_id: input.agentId.trim() }
      : { task: agentBrief(input.context), first_sentence: openingLine(input.context) };

    const res = await postToProvider("Bland", "https://api.bland.ai/v1/calls", {
      headers: { authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        phone_number: input.to,
        ...(E164_PATTERN.test(input.from) ? { from: input.from } : {}),
        ...script,
        request_data: callVariables(input.context),
        webhook: input.context.webhookUrl,
        // Bland counts minutes.
        max_duration: Math.max(1, Math.ceil(input.maxSeconds / 60)),
        metadata: { voice_call_id: input.callId },
        record: false,
        voicemail: { action: "hangup" },
      }),
    });
    if (res.status === "error") {
      throw new Error(`Bland refused the call: ${asString(res.message) ?? "no reason given"}`);
    }
    return { providerCallId: requireCallId("Bland", res.call_id) };
  },

  verifyWebhook({ rawBody, headers, secret }) {
    const given = headers.get("x-webhook-signature")?.trim().toLowerCase();
    if (!secret || !given) return false;
    if (safeEqual(given, hmacHex("sha256", secret, rawBody))) return true;
    // Their documented example signs the re-serialised JSON, not the raw bytes.
    try {
      return safeEqual(given, hmacHex("sha256", secret, JSON.stringify(JSON.parse(rawBody))));
    } catch {
      return false;
    }
  },

  parseWebhook(rawBody) {
    const body = parseJson(rawBody);
    const providerCallId = asString(body.call_id);
    if (!providerCallId) return null;

    const status = asString(body.status);
    if (status === "no-answer" || status === "busy") return { providerCallId, outcome: "no_answer" };
    if (status === "failed" || status === "canceled") {
      const why = asString(body.error_message) ?? status;
      return { providerCallId, outcome: "failed", error: `Bland: ${why}` };
    }
    if (status !== "completed" && body.completed !== true) return null;
    // "completed" includes an answering machine.
    if (body.answered_by === "voicemail" || body.answered_by === "no-answer") {
      return { providerCallId, outcome: "no_answer" };
    }

    const event: VoiceWebhookEvent = { providerCallId, outcome: "completed" };
    event.summary = asString(body.summary);
    event.transcript = asString(body.concatenated_transcript);
    const seconds = Number(body.corrected_duration ?? Number(body.call_length) * 60);
    if (Number.isFinite(seconds) && seconds >= 0) event.durationSeconds = Math.round(seconds);
    return event;
  },
};
