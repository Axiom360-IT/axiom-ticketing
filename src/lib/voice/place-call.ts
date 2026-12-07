import "server-only";
import { and, count, eq, gt, max, ne } from "drizzle-orm";
import { audit } from "@/lib/audit";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema/auth";
import { roles, userRoles } from "@/lib/db/schema/rbac";
import { tickets } from "@/lib/db/schema/tickets";
import { voiceCalls } from "@/lib/db/schema/voice-calls";
import { getAppUrl } from "@/lib/request";
import {
  encryptionKeyAvailable,
  loadConnectionStates,
  loadVoiceConfig,
  phoneLineOf,
} from "./config";
import { callingOrder } from "./connections";
import { MAX_ATTEMPTS_PER_CALL, type VoiceCallReason, type VoiceProviderId } from "./constants";
import {
  type BlockReason,
  evaluateCallGuard,
  RECORDED_BLOCKS,
} from "./guard";
import { PROVIDER_INFO } from "./provider-info";
import { getVoiceProvider } from "./providers";
import { AmbiguousCallError } from "./providers/shared";
import type { PhoneLine } from "./providers/types";
import { readSecret } from "./secrets";

// Place one call, through every safeguard, and record what happened.
//
// FAILOVER. The complete, switched-on connections are tried in order (voice
// agents, then phone lines) until one accepts the call. A refusal or an outage
// moves on to the next. A timeout does NOT: the vendor may already be dialling,
// and trying another would ring the person twice. Once a call is accepted, how
// it goes (answered or not) never triggers a second one.
//
// NEVER THROWS. It runs inside the notification flow (a technician was just
// assigned a ticket); a voice provider that is down, slow or misconfigured must
// not be able to break that, so every failure becomes a returned value and, when
// there is something worth saying, a row in the call log.

export type RequestVoiceCallInput = {
  /** The person to phone. */
  userId: string;
  ticketId?: string | null;
  reason: VoiceCallReason;
  /** Who pressed the button, for a test call. Absent for an automatic call. */
  requestedById?: string | null;
  /** Try only this connection (a test of one of them), switched on or not. */
  connectionId?: string;
  now?: Date;
};

export type RequestVoiceCallResult =
  | {
      ok: true;
      callId: string;
      provider: VoiceProviderId;
      connectionName: string;
      /** Which connections refused before this one accepted. */
      note?: string;
    }
  | { ok: false; reason: BlockReason | "provider_error"; callId?: string; error?: string };

// Above the adapters' own request limit; one of them makes two requests.
const PROVIDER_TIMEOUT_MS = 30_000;
const MAX_NOTE_CHARS = 600;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** A provider error, made safe to store and show: no secret, one short line. */
export function scrubError(err: unknown, secrets: readonly (string | null)[]): string {
  let msg = err instanceof Error ? err.message : String(err);
  for (const s of secrets) {
    if (s && s.length >= 4) msg = msg.split(s).join("[redacted]");
  }
  return msg.replace(/\s+/g, " ").trim().slice(0, 300) || "The provider did not say why.";
}

export async function requestVoiceCall(
  input: RequestVoiceCallInput,
): Promise<RequestVoiceCallResult> {
  try {
    return await run(input);
  } catch (err) {
    console.error("[voice] could not place a call:", err instanceof Error ? err.message : err);
    return { ok: false, reason: "provider_error", error: "Something went wrong placing the call." };
  }
}

async function run(input: RequestVoiceCallInput): Promise<RequestVoiceCallResult> {
  const now = input.now ?? new Date();
  const cfg = await loadVoiceConfig();

  // Off means off: no further queries, no row. This is the path every
  // notification takes while the agent is not switched on.
  if (input.reason !== "test" && !cfg.enabled) return { ok: false, reason: "disabled" };

  const states = await loadConnectionStates(cfg.connections);
  const complete = states.filter((c) => c.missing.length === 0);
  const candidates = (
    input.connectionId
      ? complete.filter((c) => c.id === input.connectionId)
      : callingOrder(complete.filter((c) => c.enabled))
  ).slice(0, MAX_ATTEMPTS_PER_CALL);

  const [callee] = await db
    .select({ id: users.id, name: users.name, phone: users.phone, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!callee || !callee.isActive) return { ok: false, reason: "role_not_allowed" };

  const roleRows = await db
    .select({ name: roles.name })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(eq(userRoles.userId, callee.id));

  // Real calls only: a test must not eat into the day's cap or the cooldown.
  const real = and(ne(voiceCalls.status, "blocked"), ne(voiceCalls.reason, "test"));
  const [{ n: callsLast24h }] = await db
    .select({ n: count() })
    .from(voiceCalls)
    .where(and(real, gt(voiceCalls.createdAt, new Date(now.getTime() - DAY_MS))));

  let lastCallAboutTicketAt: Date | null = null;
  if (input.ticketId) {
    const [last] = await db
      .select({ at: max(voiceCalls.createdAt) })
      .from(voiceCalls)
      .where(and(real, eq(voiceCalls.userId, callee.id), eq(voiceCalls.ticketId, input.ticketId)));
    lastCallAboutTicketAt = last?.at ?? null;
  }

  let testCallsLastHour = 0;
  if (input.reason === "test") {
    const [t] = await db
      .select({ n: count() })
      .from(voiceCalls)
      .where(
        and(
          eq(voiceCalls.reason, "test"),
          ne(voiceCalls.status, "blocked"),
          eq(voiceCalls.requestedById, input.requestedById ?? callee.id),
          gt(voiceCalls.createdAt, new Date(now.getTime() - HOUR_MS)),
        ),
      );
    testCallsLastHour = t?.n ?? 0;
  }

  const verdict = evaluateCallGuard({
    cfg,
    ready: encryptionKeyAvailable() && candidates.length > 0,
    reason: input.reason,
    callee: { phone: callee.phone, roles: roleRows.map((r) => r.name) },
    now,
    callsLast24h,
    lastCallAboutTicketAt,
    testCallsLastHour,
  });

  if (!verdict.ok) {
    if (RECORDED_BLOCKS.has(verdict.reason)) {
      await db.insert(voiceCalls).values({
        ticketId: input.ticketId ?? null,
        userId: callee.id,
        requestedById: input.requestedById ?? null,
        reason: input.reason,
        status: "blocked",
        blockedReason: verdict.reason,
        provider: candidates[0]?.provider ?? "none",
      });
    }
    return { ok: false, reason: verdict.reason };
  }

  // Everything below dials (or pretends to). Record the attempt FIRST, so a
  // crash after the provider accepted the call still leaves a trace and still
  // counts against the cap.
  const [row] = await db
    .insert(voiceCalls)
    .values({
      ticketId: input.ticketId ?? null,
      userId: callee.id,
      requestedById: input.requestedById ?? null,
      reason: input.reason,
      status: "queued",
      provider: candidates[0].provider,
      connectionId: candidates[0].id,
      connectionName: candidates[0].name,
    })
    .returning({ id: voiceCalls.id });
  const callId = row.id;

  let ticketNumber: string | undefined;
  let ticketSubject: string | undefined;
  if (input.ticketId) {
    const [t] = await db
      .select({ number: tickets.ticketNumber, subject: tickets.subject })
      .from(tickets)
      .where(eq(tickets.id, input.ticketId))
      .limit(1);
    ticketNumber = t?.number;
    ticketSubject = t?.subject;
  }

  const line = phoneLineOf(states);
  const failures: string[] = [];
  const seen: (string | null)[] = []; // every secret used, to scrub from errors

  for (const connection of candidates) {
    const needs = PROVIDER_INFO[connection.provider].needs;
    let placed: { providerCallId: string };
    try {
      const apiKey = needs.apiKey ? await readSecret(connection, "apiKey") : null;
      const webhookSecret = await readSecret(connection, "webhookSecret");
      let phoneLine: PhoneLine | null = null;
      if (needs.phoneLine) {
        const authToken = line ? await readSecret(line, "apiKey") : null;
        if (!line || !authToken) throw new Error("There is no usable Twilio line.");
        phoneLine = { accountSid: line.agentId, authToken, from: line.fromNumber };
      }
      seen.push(apiKey, webhookSecret, phoneLine?.authToken ?? null);
      if (needs.apiKey && !apiKey) throw new Error("The saved API key could not be read.");

      placed = await withTimeout(
        getVoiceProvider(connection.provider).placeCall({
          callId,
          to: (callee.phone ?? "").trim(),
          from: connection.fromNumber,
          agentId: connection.agentId,
          phoneNumberId: connection.phoneNumberId,
          apiKey,
          webhookSecret,
          phoneLine,
          maxSeconds: cfg.maxCallSeconds,
          context: {
            reason: input.reason,
            calleeName: callee.name,
            ticketNumber,
            ticketSubject,
            webhookUrl: `${getAppUrl()}/api/voice/webhook?c=${connection.id}`,
          },
        }),
        PROVIDER_TIMEOUT_MS,
      );
    } catch (err) {
      failures.push(`${connection.name}: ${scrubError(err, seen)}`);
      if (err instanceof AmbiguousCallError) break;
      continue;
    }

    // Outside the try on purpose: the call is placed, so nothing that goes
    // wrong from here may lead to a second one.
    const note = failures.length ? failures.join(" | ").slice(0, MAX_NOTE_CHARS) : undefined;
    await db
      .update(voiceCalls)
      .set({
        status: "dialing",
        provider: connection.provider,
        connectionId: connection.id,
        connectionName: connection.name,
        providerCallId: placed.providerCallId,
        fallbackNote: note ?? null,
        updatedAt: new Date(),
      })
      .where(eq(voiceCalls.id, callId));
    await audit({
      actorId: input.requestedById ?? null,
      action: "voice_call.place",
      targetType: "voice_call",
      targetId: callId,
      after: {
        reason: input.reason,
        provider: connection.provider,
        connection: connection.name,
        status: "dialing",
        refusedBefore: failures.length,
      },
    }).catch(() => {});
    return {
      ok: true,
      callId,
      provider: connection.provider,
      connectionName: connection.name,
      note,
    };
  }
  return fail(callId, failures.join(" | ").slice(0, MAX_NOTE_CHARS), input);
}

async function fail(
  callId: string,
  error: string,
  input: RequestVoiceCallInput,
): Promise<RequestVoiceCallResult> {
  await db
    .update(voiceCalls)
    .set({ status: "failed", error, updatedAt: new Date(), completedAt: new Date() })
    .where(eq(voiceCalls.id, callId));
  await audit({
    actorId: input.requestedById ?? null,
    action: "voice_call.place",
    targetType: "voice_call",
    targetId: callId,
    outcome: "failure",
    failureReason: error,
    after: { reason: input.reason, status: "failed" },
  }).catch(() => {});
  return { ok: false, reason: "provider_error", callId, error };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new AmbiguousCallError("The provider took too long to answer.")),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
