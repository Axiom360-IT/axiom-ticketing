import { createHmac, timingSafeEqual } from "node:crypto";
import type { VoiceCallContext } from "./types";

// What every vendor adapter needs: one way to POST and turn a refusal into a
// readable error, one constant-time comparison, and one wording of why we are
// calling.

const REQUEST_TIMEOUT_MS = 12_000;

/**
 * We cannot tell whether the vendor is already dialling. The caller must NOT
 * try another connection: the person could be rung twice.
 */
export class AmbiguousCallError extends Error {}

export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function asString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

export function parseJson(raw: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** The vendors disagree on where the reason goes; take whichever is there. */
function reasonFrom(body: Record<string, unknown>, text: string): string {
  const listed = [body.errors, body.detail, body.message].find(Array.isArray) as
    | unknown[]
    | undefined;
  if (listed) {
    return listed
      .map((e) => asString(e) ?? asString(asRecord(e).message) ?? asString(asRecord(e).msg) ?? "")
      .filter(Boolean)
      .join("; ");
  }
  return (
    asString(body.message) ??
    asString(body.detail) ??
    asString(asRecord(body.detail).message) ??
    asString(body.error) ??
    asString(asRecord(body.error).message) ??
    text.slice(0, 200)
  );
}

/** Throws on a non-2xx answer. The caller scrubs secrets before storing it. */
export async function postToProvider(
  vendor: string,
  url: string,
  init: { headers: Record<string, string>; body: string },
): Promise<Record<string, unknown>> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: init.headers,
      body: init.body,
      // Credentials must never follow a redirect to somewhere else.
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new AmbiguousCallError(`${vendor} did not answer in time.`);
    }
    throw new Error(`${vendor} could not be reached.`);
  }
  const body = parseJson(text);
  if (!res.ok) {
    throw new Error(`${vendor} refused the call (${res.status}): ${reasonFrom(body, text)}`);
  }
  return body;
}

export function requireCallId(vendor: string, value: unknown): string {
  const id = asString(value);
  if (!id) {
    // It said yes, so a phone may well be about to ring.
    throw new AmbiguousCallError(`${vendor} accepted the request but returned no call id.`);
  }
  return id;
}

export function requireSecret(vendor: string, value: string | null, what: string): string {
  if (!value) throw new Error(`${vendor} needs the ${what}, and none is saved.`);
  return value;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function hmacHex(algorithm: "sha256", secret: string, message: string): string {
  return createHmac(algorithm, secret).update(message).digest("hex");
}

/** Ticket subjects are user input about to be spoken aloud: one short line. */
function spoken(s: string, max: number): string {
  return s
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function openingLine(ctx: VoiceCallContext): string {
  const hello = `Hello ${spoken(ctx.calleeName, 40)}. This is the Axiom ticketing system.`;
  const subject = ctx.ticketSubject ? `, ${spoken(ctx.ticketSubject, 80)},` : "";
  const ticket = ctx.ticketNumber ? `Ticket ${ctx.ticketNumber}${subject}` : "A ticket";
  switch (ctx.reason) {
    case "new_assignment":
      return `${hello} ${ticket} has been assigned to you.`;
    case "overdue":
      return `${hello} ${ticket} is overdue.`;
    case "test":
      return `${hello} This is a test call.`;
    case "manual":
      return `${hello} ${ticket} needs your attention.`;
  }
}

/** The instructions for an agent whose script we supply ourselves. */
export function agentBrief(ctx: VoiceCallContext): string {
  return [
    "You are the Axiom ticketing system phoning a staff member about work.",
    `Start by saying: "${openingLine(ctx)}"`,
    "Ask whether they acknowledge it and whether they want to leave a short update.",
    "Repeat their update back once, thank them, and end the call.",
    "Do not discuss anything else and do not give technical advice.",
  ].join(" ");
}

/** What an AI vendor's agent can use in its prompt, e.g. {{opening_line}}. */
export function callVariables(ctx: VoiceCallContext): Record<string, string> {
  return {
    callee_name: spoken(ctx.calleeName, 40),
    ticket_number: ctx.ticketNumber ?? "",
    ticket_subject: spoken(ctx.ticketSubject ?? "", 200),
    call_reason: ctx.reason,
    opening_line: openingLine(ctx),
  };
}
