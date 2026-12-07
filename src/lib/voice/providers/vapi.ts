import {
  asRecord,
  asString,
  callVariables,
  parseJson,
  postToProvider,
  requireCallId,
  requireSecret,
  safeEqual,
} from "./shared";
import type { VoiceProvider, VoiceWebhookEvent } from "./types";

// Vapi. The result address and the secret it must send back are set on each
// call (`assistantOverrides.server`), so there is nothing to configure in their
// dashboard. Their results are authenticated by that shared secret in a header,
// not by a signature over the body.

const NO_ANSWER = new Set(["customer-did-not-answer", "customer-busy", "voicemail"]);
const FAILED = /error|failed|fault|unallocated|never-connected|carrier-released|misdialed/;

function durationBetween(start: unknown, end: unknown): number | undefined {
  const ms = Date.parse(String(end)) - Date.parse(String(start));
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 1000) : undefined;
}

export const vapiProvider: VoiceProvider = {
  id: "vapi",

  async placeCall(input) {
    const key = requireSecret("Vapi", input.apiKey, "private API key");
    const secret = requireSecret("Vapi", input.webhookSecret, "webhook secret");
    const res = await postToProvider("Vapi", "https://api.vapi.ai/call", {
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        assistantId: input.agentId,
        phoneNumberId: input.phoneNumberId,
        customer: { number: input.to },
        assistantOverrides: {
          variableValues: callVariables(input.context),
          maxDurationSeconds: input.maxSeconds,
          server: { url: input.context.webhookUrl, headers: { "X-Vapi-Secret": secret } },
        },
      }),
    });
    return { providerCallId: requireCallId("Vapi", res.id) };
  },

  verifyWebhook({ headers, secret }) {
    const given =
      headers.get("x-vapi-secret") ?? headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    return !!secret && !!given && safeEqual(given, secret);
  },

  parseWebhook(rawBody) {
    const message = asRecord(parseJson(rawBody).message);
    // Vapi sends many message types; only the end-of-call report settles a call.
    if (message.type !== "end-of-call-report") return null;
    const providerCallId = asString(asRecord(message.call).id);
    if (!providerCallId) return null;

    const reason = asString(message.endedReason) ?? "";
    if (NO_ANSWER.has(reason)) return { providerCallId, outcome: "no_answer" };
    if (FAILED.test(reason)) return { providerCallId, outcome: "failed", error: `Vapi: ${reason}` };

    const event: VoiceWebhookEvent = { providerCallId, outcome: "completed" };
    event.summary = asString(asRecord(message.analysis).summary);
    event.transcript = asString(asRecord(message.artifact).transcript);
    event.durationSeconds = durationBetween(message.startedAt, message.endedAt);
    return event;
  },
};
