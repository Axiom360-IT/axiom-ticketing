import { beforeEach, describe, expect, it, vi } from "vitest";

// Approving a held email reply must now save that email's attachments. Every
// collaborator is faked — no database, no Resend, no bucket. (Local dev shares
// the production database; a test touching it for real would be writing into
// prod.)

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  msg: {} as Record<string, unknown>,
  flipped: [{ id: "m1" }] as { id: string }[],
  ingest: vi.fn(async () => ({ saved: 1, skipped: [], listFailed: null })),
  notify: vi.fn(async () => {}),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({
  requireSessionUser: vi.fn(async () => ({ id: "mod1", permissions: new Set() })),
}));
vi.mock("@/lib/auth/can", () => ({ can: vi.fn(async () => true) }));
vi.mock("@/lib/auth/can-context", () => ({ productionContext: {} }));
vi.mock("@/lib/auth/scope", () => ({ ticketsVisibilityCondition: vi.fn() }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/lib/request", () => ({ getAppUrl: () => "https://app.test" }));
vi.mock("@/lib/notifications/audience", () => ({ OVERSIGHT_ROLES: [] }));
vi.mock("@/lib/notifications/deliver", () => ({ emitNotification: state.notify }));
vi.mock("@/lib/tickets/load", () => ({
  loadTicketScope: vi.fn(async () => ({
    id: "t1",
    ticketNumber: "AX-0001",
    subject: "Printer",
    organizationId: null,
    assignedToId: null,
  })),
}));
vi.mock("@/lib/tickets/participants", () => ({
  addOrgTrustedEmail: vi.fn(),
  upsertParticipant: vi.fn(),
  listPendingParticipants: vi.fn(),
  notifyParticipantAdded: vi.fn(),
}));
vi.mock("@/lib/email/inbound-attachments", () => ({
  ingestInboundAttachments: state.ingest,
}));
vi.mock("@/lib/db/client", () => {
  const chain = () => {
    const b: Record<string, unknown> = {};
    for (const k of ["from", "where", "limit", "innerJoin", "orderBy"]) b[k] = () => b;
    b.then = (resolve: (v: unknown) => unknown) => Promise.resolve([state.msg]).then(resolve);
    return b;
  };
  const tx = {
    update: () => ({
      set: () => ({
        where: () => {
          const w = Promise.resolve(undefined) as Promise<undefined> & {
            returning?: () => Promise<{ id: string }[]>;
          };
          w.returning = () => Promise.resolve(state.flipped);
          return w;
        },
      }),
    }),
  };
  return {
    db: { select: chain },
    transactional: async (fn: (t: typeof tx) => unknown) => fn(tx),
  };
});

import { approveHeldMessage } from "./moderation";

const held = (over: Record<string, unknown> = {}) => ({
  id: "m1",
  ticketId: "t1",
  authorEmail: "stranger@other.com",
  authorName: "Stranger",
  body: "see attached",
  moderationStatus: "held",
  providerEmailId: "em_9",
  ...over,
});

beforeEach(() => {
  state.msg = held();
  state.flipped = [{ id: "m1" }];
  state.ingest.mockClear();
  state.notify.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("approveHeldMessage — attachments", () => {
  it("saves the held email's attachments once a moderator approves it", async () => {
    expect(await approveHeldMessage("m1")).toEqual({ ok: true });

    expect(state.ingest).toHaveBeenCalledTimes(1);
    expect(state.ingest).toHaveBeenCalledWith({
      ticketId: "t1",
      messageId: "m1",
      providerEmailId: "em_9",
      fromEmail: "stranger@other.com",
    });
  });

  it("saves them before telling staff, so the screenshot is there when they click through", async () => {
    await approveHeldMessage("m1");
    expect(state.ingest.mock.invocationCallOrder[0]).toBeLessThan(
      state.notify.mock.invocationCallOrder[0],
    );
  });

  it("has nothing to fetch for a message held before the email id was recorded", async () => {
    state.msg = held({ providerEmailId: null });
    expect(await approveHeldMessage("m1")).toEqual({ ok: true });
    expect(state.ingest).not.toHaveBeenCalled();
  });

  it("saves nothing when someone else already reviewed the message", async () => {
    state.msg = held({ moderationStatus: "approved" });
    expect(await approveHeldMessage("m1")).toEqual({
      ok: false,
      error: "This message has already been reviewed.",
    });
    expect(state.ingest).not.toHaveBeenCalled();
  });

  it("saves nothing when a concurrent approval won the race", async () => {
    state.flipped = [];
    expect(await approveHeldMessage("m1")).toEqual({
      ok: false,
      error: "This message has already been reviewed.",
    });
    expect(state.ingest).not.toHaveBeenCalled();
  });
});
