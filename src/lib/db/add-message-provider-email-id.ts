import { sql } from "drizzle-orm";
import { db } from "./client";

/**
 * One-shot, idempotent: add `messages.provider_email_id`, the Resend id of the
 * received email a message came from. A reply held for moderation has its
 * attachments fetched by this id when a moderator approves it (they are not
 * stored while the sender is unvetted). Nullable, no default: existing rows keep
 * NULL and adding it rewrites nothing. `ADD COLUMN IF NOT EXISTS` makes re-runs
 * a no-op.
 *
 * Run via `pnpm db:add-message-provider-email-id`.
 */
async function main(): Promise<void> {
  await db.execute(
    sql`ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "provider_email_id" text`,
  );
  console.log("✓ messages.provider_email_id is present.");
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
