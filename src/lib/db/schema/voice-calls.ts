import { sql } from "drizzle-orm";
import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { tickets } from "./tickets";

// One row per attempt by the voice agent to phone someone — placed, failed,
// or refused by a safeguard (see lib/voice/guard.ts). This is the record the
// daily cap and the per-person cooldown count against, and what the Voice
// agent settings tab lists as "recent calls".
//
// No secret ever lands here: not the provider key, not the webhook secret, and
// `error` is a short scrubbed string. `transcript`/`summary` are what the
// technician said, capped before they are stored.
export const voiceCalls = pgTable(
  "voice_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Both nullable + SET NULL: a call record outlives the ticket or account
    // it was about, like the audit log does.
    ticketId: uuid("ticket_id").references(() => tickets.id, {
      onDelete: "set null",
    }),
    // Who was called.
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    // Who asked for it, when a person did (a test call); NULL for automatic.
    requestedById: uuid("requested_by_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // new_assignment | overdue | test | manual
    reason: text("reason").notNull(),
    // queued | dialing | completed | no_answer | failed | blocked
    status: text("status").notNull().default("queued"),
    // Why a safeguard refused it (status = blocked): no_phone, outside_hours, …
    blockedReason: text("blocked_reason"),
    // The vendor that took (or was first asked to take) the call.
    provider: text("provider").notNull(),
    // Which connection that was, with its name kept even if it is later removed.
    connectionId: text("connection_id"),
    connectionName: text("connection_name"),
    // What refused before this connection accepted. Scrubbed like `error`.
    fallbackNote: text("fallback_note"),
    // The provider's own id for the call, used to match its webhook back to us.
    providerCallId: text("provider_call_id"),
    error: text("error"),
    summary: text("summary"),
    transcript: text("transcript"),
    durationSeconds: integer("duration_seconds"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    index("voice_calls_created_at_idx").on(t.createdAt.desc()),
    index("voice_calls_user_created_idx").on(t.userId, t.createdAt.desc()),
    uniqueIndex("voice_calls_provider_call_id_key")
      .on(t.provider, t.providerCallId)
      .where(sql`${t.providerCallId} IS NOT NULL`),
  ],
);

export type VoiceCallRow = typeof voiceCalls.$inferSelect;
