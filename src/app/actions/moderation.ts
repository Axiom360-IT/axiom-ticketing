"use server";
import { emitNotification } from "@/lib/notifications/deliver";
import { and, desc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { audit } from "@/lib/audit";
import { type SessionUser, can } from "@/lib/auth/can";
import { productionContext } from "@/lib/auth/can-context";
import { ingestInboundAttachments } from "@/lib/email/inbound-attachments";
import { requireSessionUser } from "@/lib/auth/session";
import { db, transactional } from "@/lib/db/client";
import { messages } from "@/lib/db/schema/messages";
import { tickets } from "@/lib/db/schema/tickets";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { ticketParticipants } from "@/lib/db/schema/ticket-participants";
import {
  listPendingParticipants,
  notifyParticipantAdded,
  type PendingParticipant,
} from "@/lib/tickets/participants";
import { ticketsVisibilityCondition } from "@/lib/auth/scope";
import { getAppUrl } from "@/lib/request";
import { loadTicketScope } from "@/lib/tickets/load";
import {
  addOrgTrustedEmail,
  upsertParticipant,
} from "@/lib/tickets/participants";
import { OVERSIGHT_ROLES } from "@/lib/notifications/audience";

// Inbound-moderation queue (req 5.2). Email replies from senders whose domain
// doesn't belong to the ticket's organization are stored `held` and surfaced
// here for a coordinator to approve (post + add the sender as a participant) or
// reject. Visible per the same scope as the underlying ticket.

export type HeldMessage = {
  id: string;
  ticketId: string;
  ticketNumber: string;
  ticketSubject: string;
  authorName: string;
  authorEmail: string;
  body: string;
  createdAt: Date;
};

type Result = { ok: true } | { ok: false; error: string };

export async function listHeldMessages(): Promise<HeldMessage[]> {
  const user = await requireSessionUser();
  return db
    .select({
      id: messages.id,
      ticketId: messages.ticketId,
      ticketNumber: tickets.ticketNumber,
      ticketSubject: tickets.subject,
      authorName: messages.authorName,
      authorEmail: messages.authorEmail,
      body: messages.body,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(tickets, eq(messages.ticketId, tickets.id))
    .where(
      and(
        eq(messages.moderationStatus, "held"),
        ticketsVisibilityCondition(user),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(200);
}

async function loadHeldForModeration(messageId: string, user: SessionUser) {
  const [msg] = await db
    .select({
      id: messages.id,
      ticketId: messages.ticketId,
      authorEmail: messages.authorEmail,
      authorName: messages.authorName,
      body: messages.body,
      moderationStatus: messages.moderationStatus,
      providerEmailId: messages.providerEmailId,
    })
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);
  if (!msg) throw new NotFoundError();
  const ticket = await loadTicketScope(msg.ticketId);
  if (!ticket) throw new NotFoundError();
  // Whoever can act on the ticket can moderate its held inbound (coordinators
  // see every ticket; a strict tech only their own).
  if (
    !(await can(
      user,
      "tickets.update",
      { type: "ticket", ticket },
      productionContext,
    ))
  ) {
    throw new ForbiddenError();
  }
  return { msg, ticket };
}

// Post a held message. `trust: "none"` = approve THIS message only (the sender
// stays moderated — "approve once"); `trust: "trust"` = also mark the sender as
// legit so future replies auto-post — org-wide when the ticket has an
// organization, else for this ticket only (guest fallback).
async function applyApproval(
  messageId: string,
  user: SessionUser,
  trust: "none" | "trust",
): Promise<Result> {
  const { msg, ticket } = await loadHeldForModeration(messageId, user);
  if (msg.moderationStatus !== "held") {
    return { ok: false, error: "This message has already been reviewed." };
  }

  // Atomic: the status flip is CONDITIONAL on the row still being 'held' (so a
  // concurrent approve/reject can't double-apply), and the trust write + ticket
  // touch commit together with it.
  let transitioned = false;
  await transactional(async (tx) => {
    const updated = await tx
      .update(messages)
      .set({
        moderationStatus: "approved",
        reviewedById: user.id,
        reviewedAt: new Date(),
      })
      .where(
        and(eq(messages.id, messageId), eq(messages.moderationStatus, "held")),
      )
      .returning({ id: messages.id });
    if (updated.length === 0) return; // someone else reviewed it first
    transitioned = true;

    if (trust === "trust") {
      if (ticket.organizationId) {
        // Org-wide trust — future replies to ANY ticket of this org auto-post.
        await addOrgTrustedEmail(
          {
            organizationId: ticket.organizationId,
            email: msg.authorEmail,
            name: msg.authorName,
            addedById: user.id,
          },
          tx,
        );
      } else {
        // Guest ticket has no org — fall back to trusting for this ticket only.
        await upsertParticipant(
          {
            ticketId: ticket.id,
            email: msg.authorEmail,
            name: msg.authorName,
            addedVia: "moderation",
            addedById: user.id,
          },
          tx,
        );
      }
    }

    await tx
      .update(tickets)
      .set({ updatedAt: new Date() })
      .where(eq(tickets.id, ticket.id));
  });

  if (!transitioned) {
    return { ok: false, error: "This message has already been reviewed." };
  }

  await audit({
    actorId: user.id,
    action: "ticket.moderate_message",
    targetType: "ticket",
    targetId: ticket.ticketNumber,
    after: {
      messageId,
      decision: trust === "trust" ? "approved_trusted" : "approved",
      from: msg.authorEmail,
    },
  });

  // A held message's files were not stored while its sender was unvetted; a
  // moderator has now vouched for it, so fetch them from Resend and attach them
  // (and note on the ticket any that could not be). Before the notification, so
  // whoever clicks through finds the screenshot already there. Messages held
  // before the id was recorded have none to fetch. Never throws.
  if (msg.providerEmailId) {
    await ingestInboundAttachments({
      ticketId: ticket.id,
      messageId,
      providerEmailId: msg.providerEmailId,
      fromEmail: msg.authorEmail,
    });
  }

  // The message is now live — notify the assignee (if any), plus
  // Coordinator + Super Admin always, like every other customer-reply path.
  try {
    const appUrl = getAppUrl();
    const ticketUrl = `${appUrl}/admin/tickets/${ticket.id}`;
    await emitNotification({
      type: "ticket.customer_replied",
      recipientUserIds: ticket.assignedToId ? [ticket.assignedToId] : [],
      recipientRoles: [...OVERSIGHT_ROLES],
      ticketId: ticket.id,
      ticketNumber: ticket.ticketNumber,
      email: {
        // Staff-voiced template — NOT customer-facing `ticket_reply` (req 6.3).
        template: {
          template: "customer_replied_staff",
          data: {
            ticketNumber: ticket.ticketNumber,
            customerName: msg.authorName,
            subject: ticket.subject,
            body: msg.body,
            ticketUrl,
          },
        },
        ticketNumber: ticket.ticketNumber,
      },
      sms: {
        template: {
          template: "customer_replied",
          data: { ticketNumber: ticket.ticketNumber, ticketUrl },
        },
      },
      inApp: {
        titleArgs: { ticketNumber: ticket.ticketNumber },
        bodyArgs: { customerName: msg.authorName },
        linkUrl: `/admin/tickets/${ticket.id}`,
      },
    });
  } catch (err) {
    console.error("[approveHeldMessage] dispatch failed:", err);
  }

  revalidatePath("/admin/moderation");
  revalidatePath(`/admin/tickets/${ticket.id}`);
  return { ok: true };
}

/** Post this held message only — the sender remains moderated ("approve once"). */
export async function approveHeldMessage(messageId: string): Promise<Result> {
  const user = await requireSessionUser();
  return applyApproval(messageId, user, "none");
}

/** Post this held message AND trust the sender so future replies auto-post
 *  (org-wide, or this ticket for a guest ticket). */
export async function approveAndTrustHeldMessage(
  messageId: string,
): Promise<Result> {
  const user = await requireSessionUser();
  return applyApproval(messageId, user, "trust");
}

export async function rejectHeldMessage(messageId: string): Promise<Result> {
  const user = await requireSessionUser();
  const { msg, ticket } = await loadHeldForModeration(messageId, user);
  if (msg.moderationStatus !== "held") {
    return { ok: false, error: "This message has already been reviewed." };
  }

  // Conditional on still-held so a concurrent decision can't double-apply.
  const updated = await db
    .update(messages)
    .set({
      moderationStatus: "rejected",
      reviewedById: user.id,
      reviewedAt: new Date(),
    })
    .where(
      and(eq(messages.id, messageId), eq(messages.moderationStatus, "held")),
    )
    .returning({ id: messages.id });
  if (updated.length === 0) {
    return { ok: false, error: "This message has already been reviewed." };
  }

  await audit({
    actorId: user.id,
    action: "ticket.moderate_message",
    targetType: "ticket",
    targetId: ticket.ticketNumber,
    after: { messageId, decision: "rejected", from: msg.authorEmail },
  });

  revalidatePath("/admin/moderation");
  return { ok: true };
}

// ── Pending participants (decision 2) ─────────────────────────────────
//
// Addresses proposed by a GUEST on the submit form, or harvested from an
// inbound To/CC where the sender isn't recognized. They sit inert as
// `status='pending'` until a staff member decides.
//
// Gated on `tickets.update` — deliberately NOT `tickets.manage_participants`,
// which the ticket's own customer holds. Gating approval on that permission
// would let a guest approve the very strangers they proposed, which is the
// entire thing the approval step exists to prevent.

export type PendingParticipantResult =
  /** `warning`: the decision was saved but the invitation email did not send.
   *  Same contract as ParticipantResult — a flat success would be misleading. */
  | { ok: true; warning?: string }
  | { ok: false; error: string };

export async function listPendingParticipantsForModeration(): Promise<
  PendingParticipant[]
> {
  const user = await requireSessionUser();
  if (!user.permissions.has("tickets.update")) throw new ForbiddenError();
  return listPendingParticipants(ticketsVisibilityCondition(user));
}

/** Shared gate: load the pending row and prove the caller may act on its
 *  ticket. Mirrors loadHeldForModeration exactly. */
async function loadPendingForDecision(participantId: string) {
  const user = await requireSessionUser();
  const [row] = await db
    .select({
      id: ticketParticipants.id,
      ticketId: ticketParticipants.ticketId,
      email: ticketParticipants.email,
      status: ticketParticipants.status,
    })
    .from(ticketParticipants)
    .where(eq(ticketParticipants.id, participantId))
    .limit(1);
  if (!row) throw new NotFoundError();
  const ticket = await loadTicketScope(row.ticketId);
  if (!ticket) throw new NotFoundError();
  if (
    !(await can(
      user,
      "tickets.update",
      { type: "ticket", ticket },
      productionContext,
    ))
  ) {
    throw new ForbiddenError();
  }
  return { user, row, ticket };
}

export async function approvePendingParticipant(
  participantId: string,
): Promise<PendingParticipantResult> {
  const { user, row, ticket } = await loadPendingForDecision(participantId);

  // Conditional on still being pending so two coordinators clicking at once
  // can't both apply a decision.
  const updated = await db
    .update(ticketParticipants)
    .set({
      status: "active",
      addedVia: "moderation",
      addedById: user.id,
    })
    .where(
      and(
        eq(ticketParticipants.id, row.id),
        eq(ticketParticipants.status, "pending"),
      ),
    )
    .returning({ id: ticketParticipants.id });
  if (updated.length === 0) {
    return { ok: false, error: "That request has already been decided." };
  }

  // A human just vouched for this address — now it's safe to tell them.
  const notified = await notifyParticipantAdded({
    ticketId: ticket.id,
    email: row.email,
  });

  await audit({
    actorId: user.id,
    action: "ticket.approve_participant",
    targetType: "ticket",
    targetId: ticket.ticketNumber,
    before: { email: row.email, status: "pending" },
    after: { status: "active" },
  });

  revalidatePath("/admin/moderation");
  revalidatePath(`/admin/tickets/${ticket.id}`);
  revalidatePath(`/portal/tickets/${ticket.ticketNumber}`);
  return notified
    ? { ok: true }
    : {
        ok: true,
        warning: `${row.email} was approved, but we couldn't send their invitation email. They'll still get the next reply.`,
      };
}

export async function rejectPendingParticipant(
  participantId: string,
): Promise<PendingParticipantResult> {
  const { user, row, ticket } = await loadPendingForDecision(participantId);

  // Rejected and removed are the same operational state — off the thread, and
  // never silently re-added by an automatic path. The audit carries the intent.
  const updated = await db
    .update(ticketParticipants)
    .set({ status: "removed" })
    .where(
      and(
        eq(ticketParticipants.id, row.id),
        eq(ticketParticipants.status, "pending"),
      ),
    )
    .returning({ id: ticketParticipants.id });
  if (updated.length === 0) {
    return { ok: false, error: "That request has already been decided." };
  }

  await audit({
    actorId: user.id,
    action: "ticket.reject_participant",
    targetType: "ticket",
    targetId: ticket.ticketNumber,
    before: { email: row.email, status: "pending" },
    after: { status: "removed" },
  });

  revalidatePath("/admin/moderation");
  revalidatePath(`/admin/tickets/${ticket.id}`);
  return { ok: true };
}
