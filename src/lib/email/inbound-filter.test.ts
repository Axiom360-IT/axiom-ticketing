import { describe, expect, it } from "vitest";
import {
  type ParsedInbound,
  parseForwardedSender,
  shouldAcceptInbound,
  stripQuotesAndSignatures,
} from "./inbound-filter";

function fixture(
  headers: Record<string, string>,
  opts: { subject?: string | null; text?: string | null } = {},
): ParsedInbound {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) map.set(k.toLowerCase(), v);
  return {
    headers: map,
    subject: opts.subject ?? null,
    text: opts.text ?? "Hi there, this is a reply with real content.",
  };
}

describe("shouldAcceptInbound — accepts genuine replies", () => {
  it("accepts a normal reply with no special headers", () => {
    expect(
      shouldAcceptInbound(
        fixture(
          {},
          {
            subject: "Re: [AX-0042] Outlook crashes",
            text: "Yes that fixed it, thanks!",
          },
        ),
      ),
    ).toEqual({ accept: true });
  });

  it("accepts when Auto-Submitted is explicitly 'no'", () => {
    expect(
      shouldAcceptInbound(
        fixture(
          { "Auto-Submitted": "no" },
          { subject: "Re: hello", text: "All good." },
        ),
      ),
    ).toEqual({ accept: true });
  });

  it("accepts despite a quoted history (reply still has new text on top)", () => {
    const text = `Looks fixed now, cheers.

On Mon, Jan 8, 2026 at 11:14, Priya <priya@axiom.it> wrote:
> Try clearing the cache.
> -- Priya`;
    expect(
      shouldAcceptInbound(fixture({}, { subject: "Re: ticket", text })),
    ).toEqual({ accept: true });
  });
});

describe("shouldAcceptInbound — auto-replies and vacation responders", () => {
  it("rejects RFC 3834 Auto-Submitted: auto-replied", () => {
    expect(
      shouldAcceptInbound(
        fixture({ "Auto-Submitted": "auto-replied" }, { text: "I'm OOO." }),
      ),
    ).toEqual({ accept: false, reason: "auto-submitted" });
  });

  it("rejects Auto-Submitted: auto-generated", () => {
    expect(
      shouldAcceptInbound(
        fixture({ "Auto-Submitted": "auto-generated" }, { text: "ack" }),
      ),
    ).toEqual({ accept: false, reason: "auto-submitted" });
  });

  it("rejects Outlook X-Autoreply", () => {
    expect(
      shouldAcceptInbound(
        fixture(
          { "X-Autoreply": "yes" },
          { subject: "Out of office", text: "Back next week." },
        ),
      ),
    ).toEqual({ accept: false, reason: "vacation-responder" });
  });

  it("rejects X-Autorespond (older Outlook)", () => {
    expect(
      shouldAcceptInbound(fixture({ "X-Autorespond": "true" })),
    ).toEqual({ accept: false, reason: "vacation-responder" });
  });

  it("ACCEPTS a normal Outlook email that carries X-Auto-Response-Suppress", () => {
    // Outlook/Exchange put this on ordinary human mail to ask OTHER systems not
    // to auto-reply. Reading it as "this is an auto-reply" dropped every email
    // from one client for weeks. Exact header value seen on those emails.
    expect(
      shouldAcceptInbound(
        fixture(
          { "X-Auto-Response-Suppress": "DR, OOF, AutoReply" },
          {
            subject: "Printer on the 2nd floor is offline",
            text: "Hi team, the printer near reception is offline again. Screenshot attached.",
          },
        ),
      ),
    ).toEqual({ accept: true });
  });

  it("still rejects an Exchange out-of-office that also carries that header", () => {
    expect(
      shouldAcceptInbound(
        fixture(
          { "X-Auto-Response-Suppress": "All", "Auto-Submitted": "auto-replied" },
          { subject: "Automatic reply: Printer offline", text: "I'm away until Monday." },
        ),
      ),
    ).toEqual({ accept: false, reason: "auto-submitted" });
  });

  it("rejects an auto-reply recognised only by its subject", () => {
    for (const subject of [
      "Automatic reply: Printer offline",
      "Auto-Reply: your request",
      "AutoReply: ticket",
      "Out of Office: back Monday",
      "Out of office reply: away",
    ]) {
      expect(
        shouldAcceptInbound(fixture({}, { subject, text: "I'm away." })),
      ).toEqual({ accept: false, reason: "vacation-responder" });
    }
  });

  it("accepts a human subject that merely starts with 'Out of office'", () => {
    expect(
      shouldAcceptInbound(
        fixture({}, { subject: "Out of office laptop won't start", text: "Please help." }),
      ),
    ).toEqual({ accept: true });
  });
});

describe("shouldAcceptInbound — bounces", () => {
  it("rejects empty Return-Path (<>)", () => {
    expect(
      shouldAcceptInbound(
        fixture({ "Return-Path": "<>" }, { subject: "Re: hi", text: "x" }),
      ),
    ).toEqual({ accept: false, reason: "bounce-empty-return-path" });
  });

  it("rejects whitespace Return-Path", () => {
    expect(
      shouldAcceptInbound(fixture({ "Return-Path": "   " })),
    ).toEqual({ accept: false, reason: "bounce-empty-return-path" });
  });

  it("rejects 'Undeliverable' subject", () => {
    expect(
      shouldAcceptInbound(
        fixture(
          {},
          { subject: "Undeliverable: Your message", text: "Bounce body." },
        ),
      ),
    ).toEqual({ accept: false, reason: "bounce-subject" });
  });

  it("rejects 'Mail Delivery Failed' subject", () => {
    expect(
      shouldAcceptInbound(
        fixture({}, { subject: "Mail delivery failed: returning to sender" }),
      ),
    ).toEqual({ accept: false, reason: "bounce-subject" });
  });

  it("rejects 'Failure Notice' (Gmail bounces)", () => {
    expect(
      shouldAcceptInbound(fixture({}, { subject: "Failure Notice" })),
    ).toEqual({ accept: false, reason: "bounce-subject" });
  });
});

describe("shouldAcceptInbound — mailing-list mail", () => {
  it("rejects messages with List-Id", () => {
    expect(
      shouldAcceptInbound(
        fixture({ "List-Id": "<announce.example.com>" }, { text: "Newsletter content" }),
      ),
    ).toEqual({ accept: false, reason: "list-mail" });
  });

  it("rejects messages with List-Unsubscribe", () => {
    expect(
      shouldAcceptInbound(
        fixture({ "List-Unsubscribe": "<https://example.com/unsub>" }),
      ),
    ).toEqual({ accept: false, reason: "list-mail" });
  });

  it("rejects Precedence: bulk", () => {
    expect(
      shouldAcceptInbound(fixture({ Precedence: "bulk" })),
    ).toEqual({ accept: false, reason: "precedence-bulk" });
  });

  it("rejects Precedence: list", () => {
    expect(
      shouldAcceptInbound(fixture({ Precedence: "list" })),
    ).toEqual({ accept: false, reason: "precedence-bulk" });
  });
});

describe("shouldAcceptInbound — empty bodies", () => {
  it("rejects empty text", () => {
    expect(
      shouldAcceptInbound(fixture({}, { subject: "Re: hi", text: "" })),
    ).toEqual({ accept: false, reason: "empty-body" });
  });

  it("rejects body that's only a quoted reply", () => {
    const text = `On Mon, Jan 8, 2026 at 11:14, Priya <priya@axiom.it> wrote:
> Try clearing the cache.`;
    expect(
      shouldAcceptInbound(fixture({}, { text })),
    ).toEqual({ accept: false, reason: "empty-body" });
  });

  it("rejects body that's only a signature", () => {
    const text = `
--
Sent from my iPhone`;
    expect(
      shouldAcceptInbound(fixture({}, { text })),
    ).toEqual({ accept: false, reason: "empty-body" });
  });
});

describe("shouldAcceptInbound — a file with no words (screenshot-only email)", () => {
  it("accepts an empty new email when it carries an attachment", () => {
    expect(
      shouldAcceptInbound(fixture({}, { text: "" }), { hasAttachments: true }),
    ).toEqual({ accept: true });
  });

  it("accepts an empty reply when it carries an attachment", () => {
    expect(
      shouldAcceptInbound(fixture({}, { text: "" }), {
        isReply: true,
        hasAttachments: true,
      }),
    ).toEqual({ accept: true });
  });

  it("accepts a quote-only new email when it carries an attachment", () => {
    const text = `On Mon, Jan 8, 2026 at 11:14, Priya <priya@axiom.it> wrote:
> Try clearing the cache.`;
    expect(
      shouldAcceptInbound(fixture({}, { text }), { hasAttachments: true }),
    ).toEqual({ accept: true });
  });

  it("still drops an empty email with NO attachment", () => {
    expect(
      shouldAcceptInbound(fixture({}, { text: "" }), { hasAttachments: false }),
    ).toEqual({ accept: false, reason: "empty-body" });
  });

  it("does NOT let an attachment rescue an automated email", () => {
    // The auto-reply / bounce / list defences must still win: a vacation
    // responder with a logo image is not a customer request.
    const withFile = { hasAttachments: true };
    expect(
      shouldAcceptInbound(
        fixture({ "Auto-Submitted": "auto-replied" }, { text: "" }),
        withFile,
      ),
    ).toEqual({ accept: false, reason: "auto-submitted" });
    expect(
      shouldAcceptInbound(fixture({ "List-Id": "<news.example.com>" }, { text: "" }), withFile),
    ).toEqual({ accept: false, reason: "list-mail" });
    expect(
      shouldAcceptInbound(fixture({ "Return-Path": "<>" }, { text: "" }), withFile),
    ).toEqual({ accept: false, reason: "bounce-empty-return-path" });
    expect(
      shouldAcceptInbound(
        fixture({}, { subject: "Undeliverable: hi", text: "" }),
        withFile,
      ),
    ).toEqual({ accept: false, reason: "bounce-subject" });
  });
});

describe("stripQuotesAndSignatures", () => {
  it("returns reply text above a Gmail-style quote", () => {
    const text = `Thanks, that worked.

On Mon, Jan 8, 2026 at 11:14, Priya <priya@axiom.it> wrote:
> Try clearing the cache.`;
    expect(stripQuotesAndSignatures(text)).toBe("Thanks, that worked.");
  });

  it("returns reply text above an Outlook 'From: …' block", () => {
    const text = `Yes please proceed.

From: Priya <priya@axiom.it>
Sent: Monday, January 8, 2026 11:14 AM
To: Alex Dean
Subject: Your ticket
…snip…`;
    expect(stripQuotesAndSignatures(text)).toBe("Yes please proceed.");
  });

  it("removes a trailing '-- ' signature", () => {
    const text = `Issue is back.

--
Alex Dean
alex@example.com`;
    expect(stripQuotesAndSignatures(text)).toBe("Issue is back.");
  });

  it("strips '>'-prefixed quote lines that survive truncation", () => {
    const text = `Right answer:
> wrong answer
final word`;
    expect(stripQuotesAndSignatures(text)).toBe("Right answer:\nfinal word");
  });

  it("strips a Gmail attribution line that wrapped across two lines", () => {
    // HTML→text conversion can put "wrote:" on its own line after the email
    // address — the stripper must still catch the whole attribution.
    const text = `thank you for picking up my tikcet

On Fri, Jun 5, 2026 at 10:11 PM Axiom360 Support <ops@support.axiom360.it>
wrote:
> Your ticket has been assigned.`;
    expect(stripQuotesAndSignatures(text)).toBe(
      "thank you for picking up my tikcet",
    );
  });

  it("returns empty string for input that's only a quote", () => {
    const text = `On Mon, Jan 8, 2026, Priya wrote:
> hi`;
    expect(stripQuotesAndSignatures(text).trim()).toBe("");
  });

  it("handles missing input safely", () => {
    expect(stripQuotesAndSignatures("")).toBe("");
  });

  // ── Forwarded email (req 5.x) ──────────────────────────────────────────
  // A forward's real content is BELOW the marker, so it must NOT be truncated
  // like a reply — that dropped the actual request (the reported bug).

  it("keeps the forwarded body of a Gmail-style forward", () => {
    const text = `FYI, please help this client.

---------- Forwarded message ---------
From: Customer <c@client.com>
Date: Mon, Jul 7, 2026 at 9:00 AM
Subject: Printer not working
To: Evelyn <e.rueca@axiomcan.com>

My printer won't turn on. Please help.`;
    const out = stripQuotesAndSignatures(text);
    expect(out).toContain("My printer won't turn on. Please help.");
    expect(out).toContain("FYI, please help this client.");
  });

  it("preserves the request when a forward has a signature above the marker (the reported bug)", () => {
    const text = `Thank you!

Regards,
Evelyn R.
IT Coordinator

---------- Forwarded message ---------
From: Customer <c@client.com>
Subject: Need new laptop

Can I get a new laptop? Mine is broken.`;
    expect(stripQuotesAndSignatures(text)).toContain(
      "Can I get a new laptop? Mine is broken.",
    );
  });

  it("keeps an Outlook forward's body when detected by a 'FW:' subject", () => {
    const text = `Please action this.

From: Customer <c@client.com>
Sent: Monday, July 7, 2026 9:00 AM
To: Evelyn
Subject: Printer down

The printer is completely dead.`;
    expect(
      stripQuotesAndSignatures(text, { subject: "FW: Printer down" }),
    ).toContain("The printer is completely dead.");
  });

  it("still truncates an Outlook 'From:' block for a reply (no forward subject)", () => {
    const text = `Please action this.

From: Customer <c@client.com>
Sent: Monday, July 7, 2026 9:00 AM
Subject: Printer down

The printer is completely dead.`;
    expect(stripQuotesAndSignatures(text)).toBe("Please action this.");
  });

  it("treats a 'Re:' reply normally rather than as a forward", () => {
    const text = `Yes please proceed.

On Mon, Jan 8, 2026, Priya wrote:
> details`;
    expect(
      stripQuotesAndSignatures(text, { subject: "Re: Your ticket" }),
    ).toBe("Yes please proceed.");
  });
});

describe("parseForwardedSender", () => {
  it("parses a Gmail-style forwarded block", () => {
    const text = `FYI, please handle this for the client.

---------- Forwarded message ---------
From: Jane Client <jane@acme-corp.com>
Date: Mon, Jul 7, 2026 at 9:00 AM
Subject: Printer down
To: Support Tech <tech@axiom360.it>

Our office printer is completely dead.`;
    expect(parseForwardedSender(text)).toEqual({
      email: "jane@acme-corp.com",
      name: "Jane Client",
    });
  });

  it("parses an Outlook-style forwarded block (no marker line)", () => {
    const text = `Please action this.

From: Customer <c@client.com>
Sent: Monday, July 7, 2026 9:00 AM
To: Tech <tech@axiom360.it>
Subject: Printer down

The printer is completely dead.`;
    expect(parseForwardedSender(text)).toEqual({
      email: "c@client.com",
      name: "Customer",
    });
  });

  it("parses an Apple Mail 'Begin forwarded message' block", () => {
    const text = `Passing this along.

Begin forwarded message:

From: "Bob Jones" <bob@widgets.io>
Date: 7 July 2026
Subject: Access request

I need VPN access.`;
    expect(parseForwardedSender(text)).toEqual({
      email: "bob@widgets.io",
      name: "Bob Jones",
    });
  });

  it("handles a bare email with no display name", () => {
    const text = `---------- Forwarded message ---------
From: dave@example.org
Subject: Help`;
    expect(parseForwardedSender(text)).toEqual({
      email: "dave@example.org",
      name: null,
    });
  });

  it("lower-cases the parsed address", () => {
    const text = `Begin forwarded message:
From: Jane <Jane.Client@Acme-Corp.COM>`;
    expect(parseForwardedSender(text)?.email).toBe("jane.client@acme-corp.com");
  });

  it("returns null when there is no forwarded From line", () => {
    expect(parseForwardedSender("Just a normal note, no forward.")).toBeNull();
    expect(parseForwardedSender("")).toBeNull();
    expect(parseForwardedSender(null)).toBeNull();
  });

  it("prefers the From after the forward marker over an earlier one", () => {
    // A forwarder's own signature could contain a 'From:' — the marker wins.
    const text = `From: tech@axiom360.it note in my signature

---------- Forwarded message ---------
From: Real Client <real@client.com>
Subject: Issue`;
    expect(parseForwardedSender(text)?.email).toBe("real@client.com");
  });
});
