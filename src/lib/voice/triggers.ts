import "server-only";
import { eq } from "drizzle-orm";
import { after } from "next/server";
import type { NotificationDispatchPayload } from "@/inngest/client";
import { db } from "@/lib/db/client";
import { tickets } from "@/lib/db/schema/tickets";
import { loadVoiceConfig } from "./config";
import type { VoiceCallReason } from "./constants";
import { requestVoiceCall } from "./place-call";

// Which notifications also ring someone, and the hook `emitNotification` calls.
//
// A phone call is a heavier, costlier version of a notification, so it is
// attached to exactly two moments — a technician is given a ticket, a ticket
// goes overdue — and each is its own switch in Settings → Voice agent. Every
// other event type is ignored here without a single query.

export function voiceReasonForEvent(type: string): VoiceCallReason | null {
  switch (type) {
    case "ticket.assigned":
      return "new_assignment";
    case "sla.breached":
      return "overdue";
    default:
      return null;
  }
}

/** Most people one notification may ring. A broadcast must not become a
 *  conference call, whatever the roles setting says. */
export const MAX_CALLS_PER_EVENT = 5;

/**
 * Ring the people this notification went to, if the agent is on and wants to.
 * Never throws; every call still passes the full set of safeguards in
 * `requestVoiceCall`.
 */
export async function dispatchVoiceCalls(
  data: NotificationDispatchPayload,
  recipientIds: readonly string[],
): Promise<void> {
  const reason = voiceReasonForEvent(data.type);
  if (!reason || recipientIds.length === 0) return;
  try {
    const cfg = await loadVoiceConfig();
    if (!cfg.enabled) return;
    if (reason === "new_assignment" && !cfg.callOnAssignment) return;
    if (reason === "overdue" && !cfg.callOnOverdue) return;

    let ticketId = data.ticketId ?? null;
    if (!ticketId && data.ticketNumber) {
      const [t] = await db
        .select({ id: tickets.id })
        .from(tickets)
        .where(eq(tickets.ticketNumber, data.ticketNumber))
        .limit(1);
      ticketId = t?.id ?? null;
    }

    for (const userId of recipientIds.slice(0, MAX_CALLS_PER_EVENT)) {
      await requestVoiceCall({ userId, ticketId, reason });
    }
  } catch (err) {
    console.error("[voice] trigger failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * Same, but off the critical path: assigning a ticket must not wait for a
 * provider to answer. Inside a request it runs after the response is sent;
 * from a background job there is no request to wait on, so it runs inline.
 */
export async function dispatchVoiceCallsAfterResponse(
  data: NotificationDispatchPayload,
  recipientIds: readonly string[],
): Promise<void> {
  if (!voiceReasonForEvent(data.type) || recipientIds.length === 0) return;
  try {
    after(() => dispatchVoiceCalls(data, recipientIds));
    return;
  } catch {
    // `after` throws outside a request scope (a cron or Inngest run).
  }
  await dispatchVoiceCalls(data, recipientIds);
}
