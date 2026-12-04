import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The screenshot-only email: a customer pastes an image, types nothing, hits
// send. Runs the real `runInboundEmail` decision flow for a NEW email with every
// collaborator faked — no database, no Resend, no bucket, no queue, no email.
// (Local dev shares the production database; a test touching it for real would
// be creating tickets in prod.)

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  content: { text: "", html: null as string | null, headers: {} as Record<string, string> },
  list: vi.fn(),
  ingest: vi.fn(async () => ({ saved: 0, skipped: [], listFailed: null })),
  inserts: [] as { table: string; values: Record<string, unknown> }[],
}));

vi.mock("@/lib/email/fetch-inbound", () => ({
  fetchResendInboundContent: vi.fn(async () => mocks.content),
  fetchResendInboundAttachments: mocks.list,
}));

vi.mock("@/lib/email/inbound-attachments", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/email/inbound-attachments")>()),
  ingestInboundAttachments: mocks.ingest,
}));

vi.mock("@/lib/db/client", () => {
  const tx = {
    insert: (table: unknown) => ({
      values(values: Record<string, unknown>) {
        mocks.inserts.push({ table: getTableName(table as never), values });
        return { returning: () => Promise.resolve([{ id: `${getTableName(table as never)}-id` }]) };
      },
    }),
  };
  const select = () => {
    const b: Record<string, unknown> = {};
    for (const k of ["from", "where", "limit", "innerJoin"]) b[k] = () => b;
    b.then = (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve);
    return b;
  };
  return {
    db: { select },
    transactional: async (fn: (t: typeof tx) => unknown) => fn(tx),
  };
});

vi.mock("@/inngest/client", () => ({
  inngest: { createFunction: () => ({}), send: vi.fn() },
}));
vi.mock("@/lib/notifications/deliver", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/notifications/dispatch-ticket-created", () => ({
  dispatchTicketCreated: vi.fn(),
}));
vi.mock("@/lib/notifications/audience", () => ({ OVERSIGHT_ROLES: [] }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/tickets/participants", () => ({
  classifyInboundSender: vi.fn(),
  harvestParticipant: vi.fn(),
  harvestRecipients: vi.fn(async () => ({ autoJoined: [], pending: [], failed: [] })),
  listActiveParticipants: vi.fn(async () => []),
  selfAddressFilterFromSettings: vi.fn(async () => () => false),
}));
vi.mock("@/lib/tickets/inbound-threading", () => ({
  recordInboundMessageId: vi.fn(),
  resolveTicketByMessageRefs: vi.fn(async () => null),
  resolveTicketBySubjectSender: vi.fn(async () => null),
}));
vi.mock("@/lib/tokens", () => ({
  guestTicketUrl: vi.fn(() => "https://app.test/guest"),
  ticketTrackingUrl: vi.fn(() => "https://app.test/track"),
}));
vi.mock("@/lib/request", () => ({ getAppUrl: () => "https://app.test" }));
vi.mock("@/lib/settings", () => ({ getSetting: vi.fn(async () => undefined) }));
vi.mock("@/lib/sla", () => ({
  computeDueTimesForNewTicket: vi.fn(async () => ({
    responseDueAt: new Date(0),
    resolutionDueAt: new Date(0),
  })),
}));
vi.mock("@/lib/tickets/stream", () => ({ classifyStream: vi.fn(async () => "external") }));
vi.mock("@/lib/tickets/awaiting-customer", () => ({ resumeFromAwaitingCustomer: vi.fn() }));
vi.mock("@/lib/tickets/org", () => ({
  resolveTicketOrgForGuest: vi.fn(async () => ({
    organizationId: null,
    prefix: "AX",
    timeZone: "UTC",
    matchStatus: "none",
  })),
}));
vi.mock("@/lib/ticket-number", () => ({ generateTicketNumber: vi.fn(async () => "AX-0001") }));

import { createDirectStep } from "@/lib/email/direct-step";
import type { NormalizedInboundEmail } from "@/lib/email/inbound-payload";
import { runInboundEmail } from "./process-inbound-email";

const payload = (over: Partial<NormalizedInboundEmail> = {}): NormalizedInboundEmail => ({
  fromEmail: "client@example.com",
  fromName: "Client",
  toEmails: ["support@axiom.test"],
  subject: "Printer not working",
  text: null,
  html: null,
  headers: {},
  providerEmailId: "em_1",
  ...over,
});

const run = (p: NormalizedInboundEmail) =>
  runInboundEmail(
    { payload: p, eventId: "evt_1" },
    createDirectStep({ attempts: 1 }).step,
  );

const inserted = (table: string) =>
  mocks.inserts.filter((i) => i.table === table).map((i) => i.values);

beforeEach(() => {
  mocks.content = { text: "", html: null, headers: { "message-id": "<m1@example.com>" } };
  mocks.list.mockReset();
  mocks.ingest.mockClear();
  mocks.inserts.length = 0;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("runInboundEmail — an email with no typed text", () => {
  it("opens a ticket for a screenshot-only email, and attaches the file", async () => {
    mocks.list.mockResolvedValue({ ok: true, items: [{ filename: "Screenshot.png" }] });

    const result = await run(payload());

    expect(result).toMatchObject({ status: "created" });
    const [ticket] = inserted("tickets");
    const [message] = inserted("messages");
    const placeholder = "(No message text — the sender attached 1 file.)";
    expect(ticket.description).toBe(placeholder);
    expect(message.body).toBe(placeholder);
    // Which Resend email this came from is kept, so it can be traced later.
    expect(message.providerEmailId).toBe("em_1");
    expect(mocks.ingest).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "messages-id", providerEmailId: "em_1" }),
    );
  });

  it("still drops an email with no text AND no attachment", async () => {
    mocks.list.mockResolvedValue({ ok: true, items: [] });

    const result = await run(payload());

    expect(result).toEqual({ status: "dropped", reason: "empty-body" });
    expect(inserted("tickets")).toEqual([]);
    expect(mocks.ingest).not.toHaveBeenCalled();
  });

  it("keeps the email when the attachment check itself fails", async () => {
    // Losing a real report is worse than one blank ticket.
    mocks.list.mockResolvedValue({ ok: false, reason: "the email provider answered 500" });

    const result = await run(payload());

    expect(result).toMatchObject({ status: "created" });
    expect(inserted("tickets")[0].description).toContain("may have had attachments");
  });

  it("does not let an attachment rescue an auto-reply", async () => {
    mocks.content.headers = { "auto-submitted": "auto-replied" };
    mocks.list.mockResolvedValue({ ok: true, items: [{ filename: "logo.png" }] });

    const result = await run(payload());

    expect(result).toEqual({ status: "dropped", reason: "auto-submitted" });
    expect(inserted("tickets")).toEqual([]);
  });

  it("makes no extra attachment lookup for an ordinary email with text", async () => {
    mocks.content.text = "My printer on the 3rd floor is jammed again.";

    const result = await run(payload());

    expect(result).toMatchObject({ status: "created" });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(inserted("tickets")[0].description).toBe(
      "My printer on the 3rd floor is jammed again.",
    );
  });
});
