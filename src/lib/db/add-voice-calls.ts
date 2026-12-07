import { sql } from "drizzle-orm";
import { db } from "./client";

/**
 * One-shot, idempotent: create the `voice_calls` table — the log of every
 * attempt by the voice agent to phone someone (placed, failed, or refused by a
 * safeguard). A brand-new table, nothing existing is touched, so it is safe to
 * run against a live database; `IF NOT EXISTS` / `duplicate_object` make
 * re-runs a no-op.
 *
 * Run via `pnpm db:add-voice-calls`.
 */
async function main(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "voice_calls" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "ticket_id" uuid,
      "user_id" uuid,
      "requested_by_id" uuid,
      "reason" text NOT NULL,
      "status" text DEFAULT 'queued' NOT NULL,
      "blocked_reason" text,
      "provider" text NOT NULL,
      "connection_id" text,
      "connection_name" text,
      "fallback_note" text,
      "provider_call_id" text,
      "error" text,
      "summary" text,
      "transcript" text,
      "duration_seconds" integer,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
      "completed_at" timestamp with time zone
    )
  `);
  // For a database where an earlier draft of this script already made the table.
  for (const column of ["connection_id", "connection_name", "fallback_note"]) {
    await db.execute(sql.raw(`ALTER TABLE "voice_calls" ADD COLUMN IF NOT EXISTS "${column}" text`));
  }
  for (const [name, column, target] of [
    ["voice_calls_ticket_id_fk", "ticket_id", "tickets"],
    ["voice_calls_user_id_fk", "user_id", "users"],
    ["voice_calls_requested_by_id_fk", "requested_by_id", "users"],
  ] as const) {
    await db.execute(
      sql.raw(`
        DO $$ BEGIN
          ALTER TABLE "voice_calls" ADD CONSTRAINT "${name}"
            FOREIGN KEY ("${column}") REFERENCES "public"."${target}"("id") ON DELETE set null ON UPDATE no action;
        EXCEPTION
          WHEN duplicate_object THEN NULL;
        END $$
      `),
    );
  }
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS "voice_calls_created_at_idx" ON "voice_calls" USING btree ("created_at" DESC)`,
  );
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS "voice_calls_user_created_idx" ON "voice_calls" USING btree ("user_id", "created_at" DESC)`,
  );
  await db.execute(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS "voice_calls_provider_call_id_key" ON "voice_calls" USING btree ("provider", "provider_call_id") WHERE "provider_call_id" IS NOT NULL`,
  );
  console.log("✓ voice_calls table is present.");
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
