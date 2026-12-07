import {
  agentBrief,
  asRecord,
  asString,
  hmacHex,
  parseJson,
  postToProvider,
  requireSecret,
  safeEqual,
} from "./shared";
import { startTwilioCall, xml } from "./twilio";
import type { VoiceProvider, VoiceWebhookEvent } from "./types";

// Ultravox is the voice agent; our own Twilio line does the dialling. Two
// requests: Ultravox prepares the conversation and returns an address, then
// Twilio rings the person and connects the audio to it.
//
// The result address and its secret are sent with each call
// (`callbacks.ended`). Their documentation gives the signature scheme for
// webhooks — HMAC of the raw body followed by the timestamp header — and does
// not say callbacks differ; we assume they match. If they do not, results are
// refused (never accepted unchecked), and registering a webhook in Ultravox
// with the same address and secret uses the documented scheme.

const SIGNATURE_TOLERANCE_MS = 5 * 60_000;

export const ultravoxProvider: VoiceProvider = {
  id: "ultravox",

  async placeCall(input) {
    const key = requireSecret("Ultravox", input.apiKey, "API key");
    const secret = requireSecret("Ultravox", input.webhookSecret, "webhook secret");
    const line = input.phoneLine;
    if (!line) throw new Error("Ultravox needs a Twilio line to dial through, and none is set up.");

    let prepared: Record<string, unknown>;
    try {
      prepared = await postToProvider("Ultravox", "https://api.ultravox.ai/api/calls", {
        headers: { "X-API-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({
          systemPrompt: agentBrief(input.context),
          medium: { twilio: {} },
          // On an outgoing call the person who picks up speaks first.
          firstSpeakerSettings: { user: {} },
          maxDuration: `${input.maxSeconds}s`,
          // Long enough to cover the ringing; after it, the call ends "unjoined".
          joinTimeout: "60s",
          metadata: { voice_call_id: input.callId },
          callbacks: { ended: { url: input.context.webhookUrl, secrets: [secret] } },
        }),
      });
    } catch (err) {
      // No phone has rung yet, so even a timeout here is safe to move on from.
      throw new Error(err instanceof Error ? err.message : String(err));
    }
    const providerCallId = asString(prepared.callId);
    const joinUrl = asString(prepared.joinUrl);
    if (!providerCallId || !joinUrl) {
      throw new Error("Ultravox did not return a call to connect to.");
    }

    await startTwilioCall(line, input.to, {
      Twiml: `<Response><Connect><Stream url="${xml(joinUrl)}"/></Connect></Response>`,
      TimeLimit: String(input.maxSeconds),
    });
    return { providerCallId };
  },

  verifyWebhook({ rawBody, headers, secret }) {
    const timestamp = headers.get("x-ultravox-webhook-timestamp");
    const signatures = headers.get("x-ultravox-webhook-signature");
    if (!secret || !timestamp || !signatures) return false;
    const age = Date.now() - Date.parse(timestamp);
    if (!Number.isFinite(age) || Math.abs(age) > SIGNATURE_TOLERANCE_MS) return false;
    const expected = hmacHex("sha256", secret, rawBody + timestamp);
    // Several, comma-separated, while a secret is being rotated.
    return signatures.split(",").some((s) => safeEqual(s.trim().toLowerCase(), expected));
  },

  parseWebhook(rawBody) {
    const body = parseJson(rawBody);
    if (body.event !== "call.ended") return null;
    const call = asRecord(body.call);
    const providerCallId = asString(call.callId);
    if (!providerCallId) return null;

    const reason = asString(call.endReason) ?? "";
    if (reason === "unjoined") return { providerCallId, outcome: "no_answer" };
    if (reason === "connection_error" || reason === "system_error") {
      return { providerCallId, outcome: "failed", error: `Ultravox: ${reason}` };
    }
    const event: VoiceWebhookEvent = { providerCallId, outcome: "completed" };
    event.summary = asString(call.summary) ?? asString(call.shortSummary);
    const ms = Date.parse(String(call.ended)) - Date.parse(String(call.joined));
    if (Number.isFinite(ms) && ms >= 0) event.durationSeconds = Math.round(ms / 1000);
    return event;
  },
};
