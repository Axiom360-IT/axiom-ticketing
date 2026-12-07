import type { NextRequest } from "next/server";
import { checkRateLimit } from "@/lib/ratelimit";
import { clientIp, getAppUrl } from "@/lib/request";
import type { VoiceProviderId } from "@/lib/voice/constants";
import {
  applyVoiceWebhookEvent,
  authenticateVoiceWebhook,
  type WebhookReply,
} from "@/lib/voice/handle-webhook";
import { getVoiceProvider } from "@/lib/voice/providers";

// Where the voice provider reports back on a call: what the technician said,
// or that nobody answered. Public by necessity (the provider calls it), so
// nothing is believed until the signature checks out; see
// lib/voice/handle-webhook.ts for the rules.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<Response> {
  const rawBody = await request.text();

  // The address as the provider was given it (some vendors sign it), not as a
  // proxy in front of us may have rewritten it.
  const { pathname, search } = new URL(request.url);
  const auth = await authenticateVoiceWebhook(
    rawBody,
    request.headers,
    `${getAppUrl()}${pathname}${search}`,
  );
  if (!auth.ok) return send(auth, auth.providerId);

  // Flood protection, counted only after the caller has proved who it is, so
  // junk requests cannot drain the budget real results need.
  const ip = clientIp(request.headers, "global");
  const limit = await checkRateLimit("inboundEmail", `voice:ip:${ip}`);
  if (!limit.allowed) {
    const retryAfter = Math.max(1, Math.ceil((limit.reset - Date.now()) / 1000));
    return new Response("Too Many Requests", {
      status: 429,
      headers: { "Retry-After": String(retryAfter) },
    });
  }

  const reply = await applyVoiceWebhookEvent(auth.providerId, auth.event);
  return send(reply, auth.providerId);
}

/** Twilio reads our reply as call instructions, so its 2xx answers are TwiML. */
function send(reply: WebhookReply, providerId?: VoiceProviderId): Response {
  const ack = providerId ? getVoiceProvider(providerId).webhookAck : undefined;
  if (ack && reply.status >= 200 && reply.status < 300) {
    return new Response(ack.body, {
      status: reply.status,
      headers: { "Content-Type": ack.contentType },
    });
  }
  return new Response(reply.body, { status: reply.status });
}
