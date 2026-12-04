import "server-only";
import { eq } from "drizzle-orm";
import { inngest } from "@/inngest/client";
import { db } from "@/lib/db/client";
import { attachments } from "@/lib/db/schema/attachments";
import { messages } from "@/lib/db/schema/messages";
import { matchesMagicBytes } from "@/lib/storage/magic-bytes";
import {
  isAllowedMimeType,
  MAX_FILE_BYTES,
  sanitizeFilename,
} from "@/lib/storage/mime";
import { attachmentStorageKey, uploadObject } from "@/lib/storage/upload";
import {
  downloadInboundAttachment,
  fetchResendInboundAttachments,
} from "./fetch-inbound";

// Saving a received email's attachments onto a ticket message.
//
// Used when an email is posted (inngest/functions/process-inbound-email.ts) and
// when a moderator approves a held one (app/actions/moderation.ts). A held
// message's files are deliberately NOT stored until then: the sender is
// unvetted, and anyone who knows a ticket number could otherwise fill our
// storage.
//
// Lists the files from Resend (fresh signed URLs), then for each enforces the
// MIME allowlist + size cap + magic-byte verify, uploads to R2 and records the
// row — identical guarantees to the browser direct-upload path (ARCHITECTURE
// §11).
//
// Best-effort: nothing here throws, so the message body always stands and the
// caller's step is never forced to retry (which could double-post). But a file
// that did NOT make it is no longer lost silently: the outcome says which and
// why, and an internal note on the ticket tells staff, who otherwise would see a
// message that "should" have a screenshot and none.

export type SkipReason =
  | "type"
  | "too-large"
  | "download-failed"
  | "content-mismatch"
  | "save-failed";

export type SkippedFile = { filename: string; reason: SkipReason };

export type IngestOutcome = {
  saved: number;
  skipped: SkippedFile[];
  /** Set when the list of attachments could not be fetched at all — files may
   *  have been lost without us knowing how many. The reason, in words. */
  listFailed: string | null;
};

const NOTHING: IngestOutcome = { saved: 0, skipped: [], listFailed: null };

export async function ingestInboundAttachments(opts: {
  ticketId: string;
  messageId: string;
  providerEmailId: string | null | undefined;
  fromEmail: string;
}): Promise<IngestOutcome> {
  const { ticketId, messageId, providerEmailId, fromEmail } = opts;
  if (!providerEmailId) return NOTHING;

  const outcome: IngestOutcome = { saved: 0, skipped: [], listFailed: null };

  const list = await fetchResendInboundAttachments(providerEmailId);
  if (!list.ok) {
    outcome.listFailed = list.reason;
  } else {
    for (const meta of list.items) {
      const skip = (reason: SkipReason) =>
        outcome.skipped.push({ filename: meta.filename, reason });
      try {
        const declared = meta.contentType.toLowerCase();
        if (!isAllowedMimeType(declared)) {
          skip("type");
          continue;
        }
        if (meta.sizeBytes > MAX_FILE_BYTES) {
          skip("too-large");
          continue;
        }

        const download = await downloadInboundAttachment(
          meta.downloadUrl,
          MAX_FILE_BYTES,
        );
        if (!download.ok) {
          skip(download.reason === "too-large" ? "too-large" : "download-failed");
          continue;
        }
        const buf = download.buffer;
        if (!matchesMagicBytes(declared, new Uint8Array(buf.subarray(0, 16)))) {
          skip("content-mismatch");
          continue;
        }

        const sanitized = sanitizeFilename(meta.filename || "attachment");
        const [row] = await db
          .insert(attachments)
          .values({
            ticketId,
            messageId,
            uploadedById: null,
            uploadedByEmail: fromEmail,
            fileName: sanitized,
            originalFileName: meta.filename,
            storageKey: "",
            mimeType: declared,
            sizeBytes: buf.byteLength,
            scanStatus: "pending",
          })
          .returning({ id: attachments.id });
        const storageKey = attachmentStorageKey(ticketId, row.id, sanitized);
        try {
          await uploadObject(storageKey, new Uint8Array(buf), declared);
          await db
            .update(attachments)
            .set({ storageKey, uploadConfirmedAt: new Date() })
            .where(eq(attachments.id, row.id));
        } catch (err) {
          console.error("[inbound-attachments] attachment upload failed:", err);
          await db.delete(attachments).where(eq(attachments.id, row.id));
          skip("save-failed");
          continue;
        }
        outcome.saved += 1;

        // The scan is a courtesy to customers (they only see a file once it is
        // clean). The file itself is already stored and shown to staff, so a
        // queue that is down or over its allowance must not throw it away — it
        // stays "pending" until a scan runs.
        try {
          await inngest.send({
            name: "attachment/uploaded",
            data: { attachmentId: row.id },
          });
        } catch (err) {
          console.error("[inbound-attachments] scan event not sent:", err);
        }
      } catch (err) {
        console.error("[inbound-attachments] attachment ingest failed:", err);
        skip("save-failed");
      }
    }
  }

  if (outcome.skipped.length > 0 || outcome.listFailed) {
    console.warn("[inbound-attachments] attachments not saved", {
      ticketId,
      providerEmailId,
      skipped: outcome.skipped,
      listFailed: outcome.listFailed,
    });
    await noteProblems({ ticketId, providerEmailId, outcome });
  }
  return outcome;
}

/**
 * What stands in for the words on a ticket or reply whose email carried files
 * and no text. `count` is how many files, or null when we couldn't tell (the
 * attachment list failed) — said plainly rather than implying there were none.
 */
export function noTextPlaceholder(count: number | null): string {
  if (count === null) {
    return "(No message text came through. The email may have had attachments.)";
  }
  return `(No message text — the sender attached ${count} file${count === 1 ? "" : "s"}.)`;
}

// ── The note staff see ───────────────────────────────────────────────────

const REASON_TEXT: Record<SkipReason, string> = {
  type: "this file type isn't supported",
  "too-large": `larger than ${MAX_FILE_BYTES / (1024 * 1024)} MB`,
  "download-failed": "it couldn't be downloaded from the email provider",
  "content-mismatch": "its contents don't match its file type",
  "save-failed": "it couldn't be saved",
};

const MAX_LISTED = 20;

/** A file name goes into a note as plain text; keep it to one short line. */
function oneLine(name: string): string {
  const cleaned = name.replace(/[\r\n\t\u0000-\u001f]+/g, " ").trim();
  return (cleaned || "(unnamed file)").slice(0, 120);
}

/**
 * The text of the internal note, or null when everything went through. Pure, so
 * the wording is tested without a database.
 */
export function describeAttachmentProblems(
  outcome: IngestOutcome,
  providerEmailId: string,
): string | null {
  const where = `The email is in Resend → Receiving (id ${providerEmailId}).`;
  if (outcome.listFailed) {
    return [
      `This email may have had attachments that could not be retrieved (${outcome.listFailed}).`,
      `Ask the customer to send them again if they're missing. ${where}`,
    ].join("\n");
  }
  if (outcome.skipped.length === 0) return null;

  const lines = outcome.skipped
    .slice(0, MAX_LISTED)
    .map((s) => `• ${oneLine(s.filename)} — ${REASON_TEXT[s.reason]}`);
  const more = outcome.skipped.length - MAX_LISTED;
  if (more > 0) lines.push(`• …and ${more} more`);

  const intro =
    outcome.saved > 0
      ? "Some of this email's attachments could not be added to the ticket:"
      : "This email's attachments could not be added to the ticket:";
  return [
    intro,
    ...lines,
    `Ask the customer to send them again (as PNG, JPG or PDF if the type was the problem). ${where}`,
  ].join("\n");
}

/**
 * An internal note on the ticket, from "System": visible to staff in the thread,
 * never to the customer. Best-effort — failing to write the note must not undo
 * the ingest it is reporting on.
 */
async function noteProblems(opts: {
  ticketId: string;
  providerEmailId: string;
  outcome: IngestOutcome;
}): Promise<void> {
  const body = describeAttachmentProblems(opts.outcome, opts.providerEmailId);
  if (!body) return;
  try {
    await db.insert(messages).values({
      ticketId: opts.ticketId,
      authorId: null,
      authorEmail: "system@local",
      authorName: "System",
      // `system` is load-bearing: it keeps the automation engine from treating
      // this as a note a person wrote (see lib/rules/execute.ts).
      authorType: "system",
      body,
      bodyFormat: "text",
      channel: "system",
      isInternalNote: true,
      moderationStatus: "approved",
    });
  } catch (err) {
    console.error("[inbound-attachments] could not write the note:", err);
  }
}
