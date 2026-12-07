import "server-only";
import { and, eq } from "drizzle-orm";
import { audit } from "@/lib/audit";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema/auth";
import { messages } from "@/lib/db/schema/messages";
import { voiceCalls } from "@/lib/db/schema/voice-calls";
import { processedWebhookEvents } from "@/lib/db/schema/webhooks";
import { loadVoiceConfig } from "./config";
import {
  MAX_SUMMARY_CHARS,
  MAX_TRANSCRIPT_CHARS,
  type VoiceProviderId,
} from "./constants";
import { PROVIDER_INFO } from "./provider-info";
import { getVoiceProvider } from "./providers";
import type { VoiceWebhookEvent } from "./providers/types";
import { readSecret } from "./secrets";

// What happens when the voice provider reports back on a call.
//
// Two halves, so the route can rate-limit only AFTER the caller has proved who
// it is (the same order as the inbound-email route — junk requests must not be
// able to drain the budget real ones need):
//
//   authenticateVoiceWebhook  — is this really the provider? what does it say?
//   applyVoiceWebhookEvent    — record it, and tell staff on the ticket.
//
// WHAT IT WRITES ON THE TICKET. What the technician said goes in as an INTERNAL
// note authored by "Voice agent" (authorType `system`, so the automation engine
// does not react to it). It is deliberately NOT a resolution note: a resolution
// note is shown to the customer, and a machine's transcription of a phone call
// must not reach a customer without a person reading it first. Staff can
// promote it to the resolution themselves.

export type WebhookReply = { status: number; body: string };

export type AuthenticatedWebhook =
  | { ok: true; providerId: VoiceProviderId; event: VoiceWebhookEvent }
  | ({ ok: false; providerId?: VoiceProviderId } & WebhookReply);

export async function authenticateVoiceWebhook(
  rawBody: string,
  headers: Headers,
  url: string,
): Promise<AuthenticatedWebhook> {
  const cfg = await loadVoiceConfig();
  // Each connection has its own result address (`?c=<id>`), which says whose
  // keys to check against and how to read what follows.
  const id = new URL(url).searchParams.get("c");
  const connection = cfg.connections.find((c) => c.id === id);
  if (!connection) return { ok: false, status: 404, body: "Unknown connection" };
  const provider = getVoiceProvider(connection.provider);

  // Which secret proves the sender differs by vendor (some sign with the API key).
  const secret = await readSecret(connection, PROVIDER_INFO[connection.provider].verifiesWith);
  if (!secret) {
    // Same stance as the inbound-email route: until the secret is set, accept
    // nothing, and say so, rather than quietly accepting unsigned results.
    console.error("[voice/webhook] no secret to verify results with is saved; rejecting");
    return { ok: false, status: 503, body: "Webhook not configured" };
  }
  if (!provider.verifyWebhook({ rawBody, headers, secret, url })) {
    console.warn("[voice/webhook] signature verification failed");
    return { ok: false, status: 401, body: "Unauthorized" };
  }
  const event = provider.parseWebhook(rawBody);
  // Signed but not something we understand: answer 200 so the provider stops
  // retrying a payload that will never make sense.
  if (!event) return { ok: false, status: 200, body: "Ignored", providerId: connection.provider };
  return { ok: true, providerId: connection.provider, event };
}

const cap = (s: string | undefined, n: number): string | null =>
  s === undefined ? null : s.slice(0, n);

export async function applyVoiceWebhookEvent(
  providerId: VoiceProviderId,
  event: VoiceWebhookEvent,
): Promise<WebhookReply> {
  // The provider may deliver the same event more than once.
  const marker = {
    provider: `voice:${providerId}`,
    eventId: `${event.providerCallId}:${event.outcome}`,
  };
  const inserted = await db
    .insert(processedWebhookEvents)
    .values(marker)
    .onConflictDoNothing()
    .returning({ eventId: processedWebhookEvents.eventId });
  if (inserted.length === 0) return { status: 200, body: "Already processed" };

  try {
    return await settleCall(providerId, event);
  } catch (err) {
    // The marker says "done", so if applying it failed the provider's retry
    // would be waved through as a duplicate and the result lost. Release it.
    await db
      .delete(processedWebhookEvents)
      .where(
        and(
          eq(processedWebhookEvents.provider, marker.provider),
          eq(processedWebhookEvents.eventId, marker.eventId),
        ),
      )
      .catch(() => {});
    throw err;
  }
}

async function settleCall(
  providerId: VoiceProviderId,
  event: VoiceWebhookEvent,
): Promise<WebhookReply> {
  const [call] = await db
    .select({
      id: voiceCalls.id,
      status: voiceCalls.status,
      ticketId: voiceCalls.ticketId,
      userId: voiceCalls.userId,
    })
    .from(voiceCalls)
    .where(
      and(
        eq(voiceCalls.provider, providerId),
        eq(voiceCalls.providerCallId, event.providerCallId),
      ),
    )
    .limit(1);
  // A signed event for a call we have no record of. Nothing to do, and no
  // reason to tell the caller which ids we do know.
  if (!call) return { status: 200, body: "Unknown call" };
  // A call settles once. A late or contradictory second report is ignored.
  if (call.status !== "queued" && call.status !== "dialing") {
    return { status: 200, body: "Already final" };
  }

  const summary = cap(event.summary, MAX_SUMMARY_CHARS);
  await db
    .update(voiceCalls)
    .set({
      status: event.outcome,
      summary,
      transcript: cap(event.transcript, MAX_TRANSCRIPT_CHARS),
      durationSeconds: event.durationSeconds ?? null,
      error: event.outcome === "failed" ? (cap(event.error, 300) ?? "The call failed.") : null,
      updatedAt: new Date(),
      completedAt: new Date(),
    })
    .where(eq(voiceCalls.id, call.id));

  if (call.ticketId) {
    const [callee] = call.userId
      ? await db.select({ name: users.name }).from(users).where(eq(users.id, call.userId)).limit(1)
      : [];
    const who = callee?.name ?? "the technician";
    const body =
      event.outcome === "completed" && (summary ?? event.transcript)
        ? `Voice update from ${who}:\n\n${(summary ?? cap(event.transcript, MAX_SUMMARY_CHARS) ?? "").trim()}`
        : event.outcome === "no_answer"
          ? `The voice agent called ${who} about this ticket, but nobody answered.`
          : null;
    if (body) {
      try {
        await db.insert(messages).values({
          ticketId: call.ticketId,
          authorId: null,
          authorEmail: "system@local",
          authorName: "Voice agent",
          // `system` keeps the automation engine from reacting to it as if a
          // person had written it (see lib/rules/execute.ts).
          authorType: "system",
          body,
          bodyFormat: "text",
          channel: "system",
          // Staff only — never shown to the customer. See the note up top.
          isInternalNote: true,
          isResolutionNote: false,
          moderationStatus: "approved",
        });
      } catch (err) {
        console.error("[voice/webhook] could not write the ticket note:", err);
      }
    }
  }

  await audit({
    actorId: null,
    action: "voice_call.result",
    targetType: "voice_call",
    targetId: call.id,
    after: { outcome: event.outcome, durationSeconds: event.durationSeconds ?? null },
  }).catch(() => {});

  return { status: 200, body: "OK" };
}
