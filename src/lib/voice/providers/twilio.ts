import { validateRequest } from "twilio/lib/webhooks/webhooks";
import { openingLine, postToProvider, requireCallId, requireSecret } from "./shared";
import type { PhoneLine, VoiceCallContext, VoiceProvider } from "./types";

// A scripted call, not a conversation: Twilio rings, reads out why, and asks
// for a key press. It needs no server of our own beyond the webhook.
//
// Two things post back to the same address:
//   * the key press (`Digits`) — Twilio waits for our reply before the call can
//     end, so it always arrives before the status callback below;
//   * the status callback when the call is over (`CallStatus`).
// Both are signed with the account's Auth Token.

const ACCOUNT_SID = /^AC[0-9a-f]{32}$/i;
const RING_SECONDS = 30;
const NOT_ACKNOWLEDGED = "Answered the call, but did not press 1 to acknowledge.";

export function xml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Create one outbound call on a Twilio line and return its id. */
export async function startTwilioCall(
  line: PhoneLine,
  to: string,
  params: Record<string, string>,
): Promise<string> {
  // The SID goes into the request path, so it must be exactly what it claims to be.
  if (!ACCOUNT_SID.test(line.accountSid)) throw new Error("The Twilio Account SID is not valid.");
  const res = await postToProvider(
    "Twilio",
    `https://api.twilio.com/2010-04-01/Accounts/${line.accountSid}/Calls.json`,
    {
      headers: {
        Authorization: `Basic ${Buffer.from(`${line.accountSid}:${line.authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        To: to,
        From: line.from,
        Timeout: String(RING_SECONDS),
        ...params,
      }).toString(),
    },
  );
  return requireCallId("Twilio", res.sid);
}

function callScript(ctx: VoiceCallContext): string {
  const ask = ctx.reason === "test" ? "Press 1 if you can hear this." : "Press 1 to acknowledge.";
  return (
    `<Response>` +
    `<Gather numDigits="1" timeout="10" action="${xml(ctx.webhookUrl)}" method="POST">` +
    `<Say>${xml(openingLine(ctx))} ${ask}</Say>` +
    `</Gather>` +
    `<Say>We did not receive a key press. Goodbye.</Say>` +
    `</Response>`
  );
}

export const twilioProvider: VoiceProvider = {
  id: "twilio",

  webhookAck: {
    contentType: "text/xml",
    body: "<Response><Say>Thank you. Goodbye.</Say><Hangup/></Response>",
  },

  async placeCall(input) {
    const authToken = requireSecret("Twilio", input.apiKey, "Auth Token");
    const sid = await startTwilioCall(
      { accountSid: input.agentId.trim(), authToken, from: input.from },
      input.to,
      {
        Twiml: callScript(input.context),
        TimeLimit: String(input.maxSeconds),
        StatusCallback: input.context.webhookUrl,
        StatusCallbackMethod: "POST",
        StatusCallbackEvent: "completed",
      },
    );
    return { providerCallId: sid };
  },

  verifyWebhook({ rawBody, headers, secret, url }) {
    const signature = headers.get("x-twilio-signature");
    if (!secret || !signature) return false;
    return validateRequest(secret, signature, url, Object.fromEntries(new URLSearchParams(rawBody)));
  },

  parseWebhook(rawBody) {
    const p = new URLSearchParams(rawBody);
    const providerCallId = p.get("CallSid");
    if (!providerCallId) return null;

    const digits = p.get("Digits");
    if (digits !== null) {
      return {
        providerCallId,
        outcome: "completed",
        summary: digits === "1" ? "Acknowledged the call by pressing 1." : NOT_ACKNOWLEDGED,
      };
    }

    const status = p.get("CallStatus");
    const seconds = Number(p.get("CallDuration"));
    const duration = Number.isFinite(seconds) && seconds > 0 ? { durationSeconds: seconds } : {};
    switch (status) {
      case "completed":
        return { providerCallId, outcome: "completed", summary: NOT_ACKNOWLEDGED, ...duration };
      case "busy":
      case "no-answer":
        return { providerCallId, outcome: "no_answer" };
      case "failed":
      case "canceled":
        return { providerCallId, outcome: "failed", error: `Twilio reported the call as ${status}.` };
      default:
        return null;
    }
  },
};
