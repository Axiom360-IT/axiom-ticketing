import "server-only";
import { inngest } from "@/inngest/client";
import { runScanAttachment } from "@/inngest/functions/scan-attachment";
import { createDirectStep } from "@/lib/email/direct-step";

// Scan a just-uploaded attachment in-process, with Inngest only as a fallback.
//
// WHY. Every upload used to be scanned only by the `scan-attachment` Inngest
// function. Inngest is metered; when its allowance ran out (2026-11-08) it kept
// accepting `attachment/uploaded` events but ran nothing, so every file
// uploaded from 10 Nov stayed `pending` — and customers and guest links only
// ever see `clean` files. Same fix as inbound email (2026-11-10): run the same
// code directly via the step shim, and hand to Inngest only if that fails.
//
// Handing over is always safe: `runScanAttachment` does nothing for a row that
// is no longer pending, so a second run can't double-quarantine or re-notify.
//
// Never throws. A failure leaves the file `pending` (staff still see it).

export async function scanAttachmentDirect(attachmentId: string): Promise<void> {
  const { step, trace } = createDirectStep();
  try {
    const outcome = await runScanAttachment(attachmentId, step);
    console.info("[scan-attachment] scanned directly", {
      attachmentId,
      status: outcome.status,
    });
    return;
  } catch (err) {
    console.error("[scan-attachment] direct scan failed; handing to Inngest", {
      attachmentId,
      failedStep: trace.failedStep,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    await inngest.send({ name: "attachment/uploaded", data: { attachmentId } });
  } catch (err) {
    console.error(
      "[scan-attachment] fallback enqueue failed; the file stays pending",
      { attachmentId, error: err instanceof Error ? err.message : String(err) },
    );
  }
}
