import "server-only";
import { htmlToPlainText } from "@/lib/messages/sanitize";

// Resend's `email.received` webhook is METADATA-ONLY by design — the body,
// headers, and attachments are NOT in the payload. They must be fetched from
// the Receiving API by the email's id:
//   GET https://api.resend.com/emails/receiving/{id}   (Bearer RESEND_API_KEY)
// (https://resend.com/docs/dashboard/receiving/get-email-content). Without this
// our processor sees an empty body and drops every reply as "empty-body".

const RESEND_API = "https://api.resend.com";

export type ResendInboundContent = {
  text: string | null;
  html: string | null;
  /** Lower-cased header map (includes Authentication-Results, DKIM, etc.). */
  headers: Record<string, string>;
};

/**
 * Fetch a received email's full body + headers from Resend. Returns null on any
 * failure (missing key, network, non-2xx) so the caller can retry rather than
 * silently process an empty message.
 */
export async function fetchResendInboundContent(
  emailId: string,
): Promise<ResendInboundContent | null> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.error("[email/inbound] RESEND_API_KEY not set; cannot fetch body");
    return null;
  }

  let res: Response;
  try {
    res = await fetch(
      `${RESEND_API}/emails/receiving/${encodeURIComponent(emailId)}`,
      { headers: { Authorization: `Bearer ${key}` } },
    );
  } catch (err) {
    console.error("[email/inbound] received-email fetch failed:", err);
    return null;
  }
  if (!res.ok) {
    console.error(`[email/inbound] received-email fetch returned ${res.status}`);
    return null;
  }

  let body: {
    text?: string | null;
    html?: string | null;
    headers?: Record<string, string | string[]> | null;
  };
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    console.error("[email/inbound] received-email body not JSON:", err);
    return null;
  }

  const headers: Record<string, string> = {};
  if (body.headers && typeof body.headers === "object") {
    for (const [k, v] of Object.entries(body.headers)) {
      headers[k.toLowerCase()] = Array.isArray(v)
        ? String(v[0] ?? "")
        : String(v ?? "");
    }
  }

  const html = body.html ?? null;
  // Prefer the plain-text part; fall back to a text render of the HTML so an
  // HTML-only reply still threads (otherwise the empty-body filter drops it).
  const text = body.text ?? (html ? htmlToPlainText(html) : null);

  return { text, html, headers };
}

// ── Retrying a flaky fetch ──────────────────────────────────────────────
//
// Resend's API rate-limits (429) and has the odd 5xx; the signed download URLs
// are plain object-store GETs that fail the same way now and then. Giving up on
// the first such answer used to lose the customer's attachments for good — the
// message posted, the files silently did not. So these calls try a few times.

const RETRY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [500, 1500];
/** A `Retry-After` is honoured, but never for long: the webhook has 60 s in all. */
const RETRY_AFTER_CAP_MS = 2000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * `fetch` that tries again on a network error, a 429 or a 5xx — and on nothing
 * else: a 404 or 403 will not improve by asking twice. Returns the last response
 * (which may still be an error status) so callers keep their own `res.ok`
 * handling; throws only when every attempt failed to get any response.
 */
export async function fetchWithRetry(
  url: string,
  init?: RequestInit,
  opts: {
    attempts?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<Response> {
  const attempts = Math.max(1, opts.attempts ?? RETRY_ATTEMPTS);
  const sleep = opts.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt++) {
    const last = attempt >= attempts - 1;
    const wait = RETRY_BACKOFF_MS[attempt] ?? RETRY_BACKOFF_MS.at(-1)!;
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (err) {
      if (last) throw err;
      await sleep(wait);
      continue;
    }
    if (last || !retryable(res.status)) return res;
    const retryAfter = Number(res.headers.get("retry-after"));
    await sleep(
      Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, RETRY_AFTER_CAP_MS)
        : wait,
    );
  }
}

// ── Inbound attachments ─────────────────────────────────────────────────
//
// Resend's inbound webhook carries only attachment METADATA, and even the
// received-email content endpoint omits the bytes. Attachments are listed and
// downloaded separately (https://resend.com/docs/dashboard/receiving/attachments):
//   GET /emails/receiving/{id}/attachments        → [{ id, filename, size,
//        content_type, download_url, expires_at, … }]
// Each `download_url` is a short-lived signed URL to the raw bytes. We list at
// ingest time (not webhook time) so the URLs are fresh on an Inngest retry.

export type InboundAttachmentMeta = {
  filename: string;
  contentType: string;
  sizeBytes: number;
  downloadUrl: string;
};

/**
 * "Could not list" is NOT the same as "there are none": the first means files
 * may have been lost and staff must be told, the second is the ordinary case.
 */
export type InboundAttachmentList =
  | { ok: true; items: InboundAttachmentMeta[] }
  | { ok: false; reason: string };

// One page is plenty — real support emails don't carry hundreds of files, and
// the per-file size/type/magic-byte gates run downstream regardless.
const ATTACHMENT_PAGE_LIMIT = 100;

/**
 * List a received email's attachments (metadata + fresh signed download URLs).
 * Never throws — a missing attachment must never fail the surrounding ingest
 * (the message body still posts) — but a failure is reported, not hidden.
 */
export async function fetchResendInboundAttachments(
  emailId: string,
): Promise<InboundAttachmentList> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.error("[email/inbound] RESEND_API_KEY not set; cannot list attachments");
    return { ok: false, reason: "RESEND_API_KEY is not set" };
  }

  let res: Response;
  try {
    res = await fetchWithRetry(
      `${RESEND_API}/emails/receiving/${encodeURIComponent(emailId)}/attachments?limit=${ATTACHMENT_PAGE_LIMIT}`,
      { headers: { Authorization: `Bearer ${key}` } },
    );
  } catch (err) {
    console.error("[email/inbound] attachment list fetch failed:", err);
    return { ok: false, reason: "the email provider could not be reached" };
  }
  if (!res.ok) {
    console.error(`[email/inbound] attachment list returned ${res.status}`);
    return { ok: false, reason: `the email provider answered ${res.status}` };
  }

  let body: {
    data?: Array<{
      filename?: string | null;
      content_type?: string | null;
      size?: number | null;
      download_url?: string | null;
    }>;
  };
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    console.error("[email/inbound] attachment list body not JSON:", err);
    return { ok: false, reason: "the email provider's answer was unreadable" };
  }

  const items = Array.isArray(body.data) ? body.data : [];
  const out: InboundAttachmentMeta[] = [];
  for (const a of items) {
    if (!a || typeof a.download_url !== "string" || a.download_url.length === 0) {
      continue;
    }
    out.push({
      filename: (a.filename ?? "attachment").toString(),
      contentType: (a.content_type ?? "application/octet-stream")
        .toString()
        .toLowerCase(),
      sizeBytes: typeof a.size === "number" ? a.size : 0,
      downloadUrl: a.download_url,
    });
  }
  return { ok: true, items: out };
}

export type InboundDownload =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: "too-large" | "failed" };

/**
 * Download an attachment's raw bytes from its signed `download_url`, capping at
 * `maxBytes` so a hostile Content-Length can't exhaust memory.
 */
export async function downloadInboundAttachment(
  downloadUrl: string,
  maxBytes: number,
): Promise<InboundDownload> {
  let res: Response;
  try {
    res = await fetchWithRetry(downloadUrl);
  } catch (err) {
    console.error("[email/inbound] attachment download failed:", err);
    return { ok: false, reason: "failed" };
  }
  if (!res.ok) {
    console.error(`[email/inbound] attachment download returned ${res.status}`);
    return { ok: false, reason: "failed" };
  }

  // Trust nothing: bail early on an oversized declared length, then re-check the
  // actual byte count after reading.
  const declaredLen = Number(res.headers.get("content-length") ?? "0");
  if (declaredLen > maxBytes) {
    console.warn("[email/inbound] attachment exceeds size cap (declared); skipped");
    return { ok: false, reason: "too-large" };
  }
  try {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false, reason: "too-large" };
    if (buf.byteLength === 0) return { ok: false, reason: "failed" };
    return { ok: true, buffer: buf };
  } catch (err) {
    console.error("[email/inbound] attachment read failed:", err);
    return { ok: false, reason: "failed" };
  }
}
