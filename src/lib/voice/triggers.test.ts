import { beforeEach, describe, expect, it, vi } from "vitest";

// Which notifications ring someone. Everything is faked: no database, no
// provider, no phone. (Local dev shares the production database.)

vi.mock("server-only", () => ({}));

const s = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>,
  ticketRow: { id: "t-from-number" } as { id: string } | undefined,
  afterMode: "run" as "run" | "throw",
  afterCalls: 0,
  request: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true, callId: "c1" })),
}));

vi.mock("./config", () => ({ loadVoiceConfig: vi.fn(async () => s.cfg) }));
vi.mock("./place-call", () => ({ requestVoiceCall: s.request }));
vi.mock("next/server", () => ({
  after: (fn: () => unknown) => {
    s.afterCalls += 1;
    if (s.afterMode === "throw") throw new Error("`after` was called outside a request scope");
    void fn();
  },
}));
vi.mock("@/lib/db/client", () => ({
  db: {
    select: () => {
      const b: Record<string, unknown> = {};
      for (const k of ["from", "where", "limit"]) b[k] = () => b;
      b.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(s.ticketRow ? [s.ticketRow] : []).then(resolve);
      return b;
    },
  },
}));

import {
  dispatchVoiceCalls,
  dispatchVoiceCallsAfterResponse,
  MAX_CALLS_PER_EVENT,
  voiceReasonForEvent,
} from "./triggers";

const event = (over: Record<string, unknown> = {}) =>
  ({ type: "ticket.assigned", ticketId: "t1", ticketNumber: "AX-0042", ...over }) as never;

beforeEach(() => {
  s.cfg = { enabled: true, callOnAssignment: true, callOnOverdue: true };
  s.ticketRow = { id: "t-from-number" };
  s.afterMode = "run";
  s.afterCalls = 0;
  s.request.mockReset().mockResolvedValue({ ok: true, callId: "c1" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("voiceReasonForEvent", () => {
  it("maps exactly the two moments a phone call is attached to", () => {
    expect(voiceReasonForEvent("ticket.assigned")).toBe("new_assignment");
    expect(voiceReasonForEvent("sla.breached")).toBe("overdue");
  });

  it("ignores every other notification", () => {
    for (const t of [
      "ticket.created",
      "ticket.reassigned",
      "ticket.assigned_customer",
      "ticket.customer_replied",
      "sla.warning_50",
      "sla.warning_80",
      "ticket.closed",
      "automation.rule",
      "",
    ]) {
      expect(voiceReasonForEvent(t), t).toBeNull();
    }
  });
});

describe("dispatchVoiceCalls", () => {
  it("rings the technician who was assigned, about that ticket", async () => {
    await dispatchVoiceCalls(event(), ["tech1"]);
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.request).toHaveBeenCalledWith({ userId: "tech1", ticketId: "t1", reason: "new_assignment" });
  });

  it("rings about an overdue ticket for sla.breached", async () => {
    await dispatchVoiceCalls(event({ type: "sla.breached" }), ["tech1"]);
    expect(s.request).toHaveBeenCalledWith({ userId: "tech1", ticketId: "t1", reason: "overdue" });
  });

  it("does nothing, and asks nothing, for an event that never gets a call", async () => {
    await dispatchVoiceCalls(event({ type: "ticket.created" }), ["tech1"]);
    expect(s.request).not.toHaveBeenCalled();
  });

  it("does nothing while the agent is off", async () => {
    s.cfg = { enabled: false, callOnAssignment: true, callOnOverdue: true };
    await dispatchVoiceCalls(event(), ["tech1"]);
    expect(s.request).not.toHaveBeenCalled();
  });

  it("respects each trigger's own switch before asking anyone to place a call", async () => {
    s.cfg = { enabled: true, callOnAssignment: false, callOnOverdue: true };
    await dispatchVoiceCalls(event(), ["tech1"]);
    expect(s.request).not.toHaveBeenCalled();
    await dispatchVoiceCalls(event({ type: "sla.breached" }), ["tech1"]);
    expect(s.request).toHaveBeenCalledTimes(1);
  });

  it("never rings more than a handful of people for one event, whatever the broadcast size", async () => {
    const many = Array.from({ length: 40 }, (_, i) => `u${i}`);
    await dispatchVoiceCalls(event({ type: "sla.breached" }), many);
    expect(s.request).toHaveBeenCalledTimes(MAX_CALLS_PER_EVENT);
    expect(s.request.mock.calls.map((c) => (c[0] as { userId: string }).userId)).toEqual(many.slice(0, MAX_CALLS_PER_EVENT));
  });

  it("finds the ticket by number when the event carries only that", async () => {
    await dispatchVoiceCalls(event({ ticketId: undefined }), ["tech1"]);
    expect(s.request).toHaveBeenCalledWith(expect.objectContaining({ ticketId: "t-from-number" }));
  });

  it("still places the call, about no ticket, if the number matches nothing", async () => {
    s.ticketRow = undefined;
    await dispatchVoiceCalls(event({ ticketId: undefined }), ["tech1"]);
    expect(s.request).toHaveBeenCalledWith(expect.objectContaining({ ticketId: null }));
  });

  it("has nobody to ring when there are no recipients", async () => {
    await dispatchVoiceCalls(event(), []);
    expect(s.request).not.toHaveBeenCalled();
  });

  it("never throws, so a notification cannot fail because of the voice agent", async () => {
    s.cfg = new Proxy({}, { get: () => { throw new Error("settings unreadable"); } });
    await expect(dispatchVoiceCalls(event(), ["tech1"])).resolves.toBeUndefined();
  });
});

describe("dispatchVoiceCallsAfterResponse", () => {
  it("defers to after the response when there is a request to defer to", async () => {
    await dispatchVoiceCallsAfterResponse(event(), ["tech1"]);
    expect(s.afterCalls).toBe(1);
    await vi.waitFor(() => expect(s.request).toHaveBeenCalledTimes(1));
  });

  it("runs inline from a background job, where there is no request to wait on", async () => {
    s.afterMode = "throw";
    await dispatchVoiceCallsAfterResponse(event(), ["tech1"]);
    // Awaited, not fire-and-forget: a serverless job may be frozen the moment it returns.
    expect(s.request).toHaveBeenCalledTimes(1);
  });

  it("does not even try to defer an event that never gets a call", async () => {
    await dispatchVoiceCallsAfterResponse(event({ type: "ticket.created" }), ["tech1"]);
    expect(s.afterCalls).toBe(0);
    expect(s.request).not.toHaveBeenCalled();
  });
});
