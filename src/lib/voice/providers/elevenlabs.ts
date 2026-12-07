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

// ElevenLabs agents, dialling through a Twilio number connected on their side.
// The post-call webhook is set up in their dashboard, which generates the
// secret. Results are signed as `ElevenLabs-Signature: t=<seconds>,v0=<hex>`,
// an HMAC of "<seconds>.<raw body>" — the scheme their own SDKs verify.

const SIGNATURE_TOLERANCE_MS = 30 * 60_000;

function transcriptFrom(turns: unknown): string | undefined {
  if (!Array.isArray(turns)) return undefined;
  const lines = turns
    .map((t) => {
      const turn = asRecord(t);
      const said = asString(turn.message);
      return said ? `${asString(turn.role) ?? "speaker"}: ${said}` : "";
    })
    .filter(Boolean);
  return lines.length ? lines.join("\n") : undefined;
}

export const elevenlabsProvider: VoiceProvider = {
  id: "elevenlabs",

  async placeCall(input) {
    const key = requireSecret("ElevenLabs", input.apiKey, "API key");
    const res = await postToProvider(
      "ElevenLabs",
      "https://api.elevenlabs.io/v1/convai/twilio/outbound-call",
      {
        headers: { "xi-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: input.agentId,
          agent_phone_number_id: input.phoneNumberId,
          to_number: input.to,
          conversation_initiation_client_data: {
            dynamic_variables: callVariables(input.context),
          },
        }),
      },
    );
    // A refusal can come back as 200 with success: false.
    if (res.success === false) {
      throw new Error(`ElevenLabs refused the call: ${asString(res.message) ?? "no reason given"}`);
    }
    return { providerCallId: requireCallId("ElevenLabs", res.conversation_id) };
  },

  verifyWebhook({ rawBody, headers, secret }) {
    const parts = (headers.get("elevenlabs-signature") ?? "").split(",").map((p) => p.trim());
    const timestamp = parts.find((p) => p.startsWith("t="))?.slice(2);
    const signature = parts.find((p) => p.startsWith("v0="));
    if (!secret || !timestamp || !signature) return false;
    const age = Date.now() - Number(timestamp) * 1000;
    if (!Number.isFinite(age) || Math.abs(age) > SIGNATURE_TOLERANCE_MS) return false;
    return safeEqual(signature, `v0=${hmacHex("sha256", secret, `${timestamp}.${rawBody}`)}`);
  },

  parseWebhook(rawBody) {
    const body = parseJson(rawBody);
    const data = asRecord(body.data);
    const providerCallId = asString(data.conversation_id);
    if (!providerCallId) return null;

    if (body.type === "call_initiation_failure") {
      const reason = asString(data.failure_reason) ?? "unknown";
      return reason === "busy" || reason === "no-answer"
        ? { providerCallId, outcome: "no_answer" }
        : { providerCallId, outcome: "failed", error: `ElevenLabs: ${reason}` };
    }
    // The audio webhook carries no outcome.
    if (body.type !== "post_call_transcription") return null;

    const event: VoiceWebhookEvent = { providerCallId, outcome: "completed" };
    event.summary = asString(asRecord(data.analysis).transcript_summary);
    event.transcript = transcriptFrom(data.transcript);
    const seconds = asRecord(data.metadata).call_duration_secs;
    if (typeof seconds === "number" && seconds >= 0) event.durationSeconds = Math.round(seconds);
    return event;
  },
};
