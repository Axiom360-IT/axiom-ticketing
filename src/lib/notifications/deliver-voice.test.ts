import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Wiring only: does `emitNotification` hand the people it just notified to the
// voice trigger, and can the trigger never break the notification? Everything
// else is faked — no database, no queue, no email, no SMS. (Local dev shares
// the production database; a test touching it for real would be sending real
// notifications.)

vi.mock("server-only", () => ({}));

const s = vi.hoisted(() => ({
  voice: vi.fn(async () => {}),
  send: vi.fn(async () => ({ ids: ["x"] })),
  users: [] as { id: string; email: string; phone: string | null; language: string }[],
  failUserLookup: false,
}));

vi.mock("@/lib/voice/triggers", () => ({ dispatchVoiceCallsAfterResponse: s.voice }));
vi.mock("@/inngest/client", () => ({ inngest: { send: s.send } }));
vi.mock("@/lib/email/send", () => ({ sendEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/sms/send", () => ({ sendSms: vi.fn(async () => {}) }));
vi.mock("@/lib/settings", () => ({ getSetting: vi.fn(async () => undefined) }));
vi.mock("@/lib/db/client", () => {
  const chain = (table: () => string) => {
    const b: Record<string, unknown> = {};
    for (const k of ["from", "where", "innerJoin", "leftJoin", "limit", "orderBy"]) b[k] = () => b;
    b.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      if (s.failUserLookup) return Promise.reject(new Error("database down")).then(resolve, reject);
      return Promise.resolve(table() === "users" ? s.users : []).then(resolve, reject);
    };
    return b;
  };
  return {
    db: {
      select: () => {
        let name = "";
        const b = chain(() => name);
        const from = b.from as () => unknown;
        b.from = (t: never) => {
          name = getTableName(t);
          return from();
        };
        return b;
      },
      selectDistinct: () => chain(() => ""),
      insert: () => ({ values: () => Promise.resolve() }),
    },
  };
});

import { emitNotification } from "./deliver";

const payload = (over: Record<string, unknown> = {}) =>
  ({
    type: "ticket.assigned",
    ticketId: "t1",
    ticketNumber: "AX-0042",
    recipientUserIds: ["tech1"],
    inApp: { titleArgs: { ticketNumber: "AX-0042" } },
    ...over,
  }) as never;

beforeEach(() => {
  s.voice.mockReset().mockResolvedValue(undefined);
  s.send.mockClear();
  s.users = [{ id: "tech1", email: "tech@example.com", phone: "+14165550123", language: "en" }];
  s.failUserLookup = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("emitNotification → voice agent", () => {
  it("hands the people it just notified to the voice trigger, with the event", async () => {
    const data = payload();
    const result = await emitNotification(data);

    expect(result.via).toBe("direct");
    expect(s.voice).toHaveBeenCalledTimes(1);
    expect(s.voice).toHaveBeenCalledWith(data, ["tech1"]);
  });

  it("does not call the voice trigger when nobody was notified", async () => {
    s.users = [];
    await emitNotification(payload());
    expect(s.voice).not.toHaveBeenCalled();
  });

  it("does not call it when planning fell back to the queue — nothing was sent directly", async () => {
    s.failUserLookup = true;
    const result = await emitNotification(payload());
    expect(result.via).toBe("inngest");
    expect(s.voice).not.toHaveBeenCalled();
  });
});
