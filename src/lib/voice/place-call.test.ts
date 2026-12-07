import { getTableName } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every collaborator is faked: no database, no provider, no phone. (Local dev
// shares the production database; a test that touched it for real would be
// writing call records into production.)

vi.mock("server-only", () => ({}));

const s = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>,
  /** Which keys each connection has saved; anything unlisted has both. */
  saved: {} as Record<string, { apiKey: boolean; webhookSecret: boolean }>,
  encryptionKeyOk: true,
  callee: null as Record<string, unknown> | null,
  roles: ["Technician"] as string[],
  callsLast24h: 0,
  testCalls: 0,
  lastCall: null as Date | null,
  ticket: { number: "AX-0042", subject: "Printer offline" } as Record<string, unknown> | null,
  apiKey: null as string | null,
  webhookSecret: "whsec_test_secret_123" as string | null,
  countQueries: 0,
  selects: 0,
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  updates: [] as { table: string; values: Record<string, unknown> }[],
  failSelect: false,
  failUpdate: false,
  placeCall: vi.fn(),
  audit: vi.fn(async () => {}),
}));

vi.mock("./config", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config")>();
  const meta = (set: boolean) => ({ set, last4: set ? "1234" : null, updatedAt: null });
  return {
    ...real,
    loadVoiceConfig: vi.fn(async () => s.cfg),
    encryptionKeyAvailable: () => s.encryptionKeyOk,
    loadConnectionStates: vi.fn(async (connections: { id: string }[]) =>
      real.describeConnections(
        connections as never,
        connections.map((c) => {
          const have = s.saved[c.id] ?? { apiKey: true, webhookSecret: true };
          return { apiKey: meta(have.apiKey), webhookSecret: meta(have.webhookSecret) };
        }),
      ),
    ),
  };
});
vi.mock("./secrets", () => ({
  // Each connection's own key, so a test can see whose was handed over.
  readSecret: vi.fn(async (owner: { id: string }, f: string) =>
    f === "apiKey" ? (s.apiKey ? `${s.apiKey}-${owner.id}` : null) : s.webhookSecret,
  ),
}));
vi.mock("./providers", () => ({ getVoiceProvider: () => ({ placeCall: s.placeCall }) }));
vi.mock("@/lib/audit", () => ({ audit: s.audit }));
vi.mock("@/lib/request", () => ({ getAppUrl: () => "https://app.test" }));

vi.mock("@/lib/db/client", () => {
  const respond = (table: string, keys: string[]) => {
    if (table === "users") return s.callee ? [s.callee] : [];
    if (table === "user_roles") return s.roles.map((name) => ({ name }));
    if (table === "tickets") return s.ticket ? [s.ticket] : [];
    if (table === "voice_calls" && keys.includes("at")) return [{ at: s.lastCall }];
    if (table === "voice_calls" && keys.includes("n")) {
      s.countQueries += 1;
      return [{ n: s.countQueries === 1 ? s.callsLast24h : s.testCalls }];
    }
    return [];
  };
  return {
    db: {
      select: (fields: Record<string, unknown>) => {
        s.selects += 1;
        if (s.failSelect) throw new Error("database down");
        const keys = Object.keys(fields);
        let table = "";
        const b: Record<string, unknown> = {};
        b.from = (t: never) => {
          table = getTableName(t);
          return b;
        };
        for (const k of ["innerJoin", "leftJoin", "where", "orderBy", "limit"]) b[k] = () => b;
        b.then = (resolve: (v: unknown) => unknown) => Promise.resolve(respond(table, keys)).then(resolve);
        return b;
      },
      insert: (t: never) => ({
        values(values: Record<string, unknown>) {
          s.inserts.push({ table: getTableName(t), values });
          return Object.assign(Promise.resolve(), {
            returning: async () => [{ id: "call-1" }],
          });
        },
      }),
      update: (t: never) => ({
        set(values: Record<string, unknown>) {
          s.updates.push({ table: getTableName(t), values });
          return {
            where: () => (s.failUpdate ? Promise.reject(new Error("database down")) : Promise.resolve()),
          };
        },
      }),
    },
  };
});

import type { VoiceConnection } from "./connections";
import { requestVoiceCall, scrubError } from "./place-call";
import { AmbiguousCallError } from "./providers/shared";

const NOW = new Date("2026-12-07T10:00:00Z"); // a Monday, in hours

const conn = (
  id: string,
  provider: VoiceConnection["provider"],
  over: Partial<VoiceConnection> = {},
): VoiceConnection => ({
  id,
  provider,
  name: id,
  enabled: true,
  agentId: provider === "twilio" ? `AC${"0".repeat(32)}` : "agent_1",
  phoneNumberId: "pn_1",
  fromNumber: "+14165550100",
  ...over,
});

const baseCfg = () => ({
  enabled: true,
  connections: [conn("simaaaaa", "simulated", { name: "Practice" })],
  callRoles: ["Technician"],
  callOnAssignment: true,
  callOnOverdue: true,
  windowStartHour: 9,
  windowEndHour: 18,
  workingDaysOnly: true,
  dailyCap: 20,
  cooldownMinutes: 120,
  maxCallSeconds: 300,
  timeZone: "UTC",
  workingDays: ["Mon", "Tue", "Wed", "Thu", "Fri"],
});

// The fake tells the two count queries apart by order, so restart that order
// for every call under test.
const call = (over: Record<string, unknown> = {}) => {
  s.countQueries = 0;
  return requestVoiceCall({
    userId: "tech1",
    ticketId: "t1",
    reason: "new_assignment",
    now: NOW,
    ...over,
  } as never);
};

const rowsFor = (table: string) => s.inserts.filter((i) => i.table === table).map((i) => i.values);

beforeEach(() => {
  s.cfg = baseCfg();
  s.saved = {};
  s.encryptionKeyOk = true;
  s.failUpdate = false;
  s.callee = { id: "tech1", name: "Sam Tech", phone: "+14165550123", isActive: true };
  s.roles = ["Technician"];
  s.callsLast24h = 0;
  s.testCalls = 0;
  s.lastCall = null;
  s.ticket = { number: "AX-0042", subject: "Printer offline" };
  s.apiKey = null;
  s.webhookSecret = "whsec_test_secret_123";
  s.countQueries = 0;
  s.selects = 0;
  s.inserts.length = 0;
  s.updates.length = 0;
  s.failSelect = false;
  s.placeCall.mockReset().mockResolvedValue({ providerCallId: "sim_abc" });
  s.audit.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("requestVoiceCall — while the agent is off", () => {
  it("does nothing at all: no query, no row, no provider", async () => {
    s.cfg = { ...baseCfg(), enabled: false };
    expect(await call()).toEqual({ ok: false, reason: "disabled" });
    expect(s.selects).toBe(0);
    expect(s.inserts).toEqual([]);
    expect(s.placeCall).not.toHaveBeenCalled();
  });
});

describe("requestVoiceCall — a call that is allowed", () => {
  it("records the attempt, places the call, and marks it dialing", async () => {
    const res = await call();

    expect(res).toEqual({ ok: true, callId: "call-1", provider: "simulated", connectionName: "Practice" });
    const [row] = rowsFor("voice_calls");
    expect(row).toMatchObject({
      ticketId: "t1",
      userId: "tech1",
      reason: "new_assignment",
      status: "queued",
      provider: "simulated",
      connectionId: "simaaaaa",
      connectionName: "Practice",
    });
    expect(s.updates).toEqual([
      {
        table: "voice_calls",
        values: expect.objectContaining({ status: "dialing", providerCallId: "sim_abc" }),
      },
    ]);
  });

  it("hands the provider everything it needs and nothing it should not have", async () => {
    await call();

    expect(s.placeCall).toHaveBeenCalledWith({
      callId: "call-1",
      to: "+14165550123",
      from: "+14165550100",
      agentId: "agent_1",
      phoneNumberId: "pn_1",
      webhookSecret: "whsec_test_secret_123",
      apiKey: null, // the simulated provider needs no key, so none is even read
      phoneLine: null,
      maxSeconds: 300,
      context: {
        reason: "new_assignment",
        calleeName: "Sam Tech",
        ticketNumber: "AX-0042",
        ticketSubject: "Printer offline",
        webhookUrl: "https://app.test/api/voice/webhook?c=simaaaaa",
      },
    });
  });

  it("audits the call", async () => {
    await call();
    expect(s.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "voice_call.place", targetType: "voice_call", targetId: "call-1" }),
    );
  });

  it("passes a vendor connection its own saved key", async () => {
    s.cfg = { ...baseCfg(), connections: [conn("vapiaaaa", "vapi")] };
    s.apiKey = "sk_live_ABCDEFGHIJ1234";
    await call();
    expect(s.placeCall).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "sk_live_ABCDEFGHIJ1234-vapiaaaa" }),
    );
  });

  it("fails cleanly, without dialling, when the saved key cannot be read", async () => {
    s.cfg = { ...baseCfg(), connections: [conn("vapiaaaa", "vapi")] };
    s.apiKey = null;
    const res = await call();
    expect(res).toMatchObject({ ok: false, reason: "provider_error" });
    expect(s.placeCall).not.toHaveBeenCalled();
    expect(s.updates[0].values).toMatchObject({ status: "failed" });
  });
});

describe("requestVoiceCall — failover between connections", () => {
  const chain = () => [
    conn("linezzzz", "twilio", { name: "Twilio line" }), // saved first, tried last
    conn("vapiaaaa", "vapi", { name: "Vapi main" }),
    conn("vapibbbb", "vapi", { name: "Vapi spare" }),
  ];
  const tried = () =>
    s.placeCall.mock.calls.map((c) =>
      new URL((c[0] as { context: { webhookUrl: string } }).context.webhookUrl).searchParams.get("c"),
    );

  beforeEach(() => {
    s.cfg = { ...baseCfg(), connections: chain() };
    s.apiKey = "sk_live_ABCDEFGHIJ1234";
  });

  it("tries voice agents in order, then the phone line", async () => {
    s.placeCall.mockRejectedValue(new Error("refused"));
    await call();
    expect(tried()).toEqual(["vapiaaaa", "vapibbbb", "linezzzz"]);
  });

  it("moves on from a refusal and records which one took the call and what refused", async () => {
    s.placeCall.mockRejectedValueOnce(new Error("401 bad key")).mockResolvedValue({ providerCallId: "v2" });
    const res = await call();

    expect(res).toMatchObject({ ok: true, connectionName: "Vapi spare", note: "Vapi main: 401 bad key" });
    expect(s.updates[0].values).toMatchObject({
      status: "dialing",
      connectionId: "vapibbbb",
      connectionName: "Vapi spare",
      providerCallId: "v2",
      fallbackNote: "Vapi main: 401 bad key",
    });
    expect(rowsFor("voice_calls")).toHaveLength(1); // one call, one row, one count against the cap
  });

  it("gives each connection only its own key", async () => {
    s.placeCall.mockRejectedValueOnce(new Error("no")).mockResolvedValue({ providerCallId: "v2" });
    await call();
    expect(s.placeCall.mock.calls.map((c) => (c[0] as { apiKey: string }).apiKey)).toEqual([
      "sk_live_ABCDEFGHIJ1234-vapiaaaa",
      "sk_live_ABCDEFGHIJ1234-vapibbbb",
    ]);
  });

  it("does NOT try another after a timeout — the first may already be ringing the person", async () => {
    s.placeCall.mockRejectedValue(new AmbiguousCallError("did not answer in time."));
    const res = await call();
    expect(res).toMatchObject({ ok: false, reason: "provider_error" });
    expect(s.placeCall).toHaveBeenCalledTimes(1);
  });

  it("does NOT place a second call when only our own record-keeping fails after one was accepted", async () => {
    s.failUpdate = true;
    await call();
    expect(s.placeCall).toHaveBeenCalledTimes(1);
  });

  it("skips connections that are switched off or incomplete", async () => {
    s.cfg = {
      ...baseCfg(),
      connections: [
        conn("offaaaaa", "vapi", { enabled: false }),
        conn("nokeyaaa", "vapi"),
        conn("goodaaaa", "vapi"),
      ],
    };
    s.saved = { nokeyaaa: { apiKey: false, webhookSecret: true } };
    await call();
    expect(tried()).toEqual(["goodaaaa"]);
  });

  it("stops after four", async () => {
    s.cfg = { ...baseCfg(), connections: Array.from({ length: 7 }, (_, i) => conn(`vapiaaa${i}`, "vapi")) };
    s.placeCall.mockRejectedValue(new Error("refused"));
    await call();
    expect(s.placeCall).toHaveBeenCalledTimes(4);
  });

  it("records every reason when all of them refuse, with no key in any of it", async () => {
    s.placeCall.mockImplementation(async (i: { apiKey: string | null }) => {
      throw new Error(`401 for ${i.apiKey}`);
    });
    const res = await call();
    expect(res).toMatchObject({ ok: false, reason: "provider_error" });
    const { error } = s.updates[0].values as { error: string };
    for (const name of ["Vapi main", "Vapi spare", "Twilio line"]) expect(error).toContain(name);
    expect(JSON.stringify([res, s.updates, s.audit.mock.calls])).not.toContain("sk_live_");
  });

  it("hands Ultravox the Twilio line to dial through", async () => {
    s.cfg = { ...baseCfg(), connections: [conn("ultraaaa", "ultravox"), conn("linezzzz", "twilio")] };
    await call();
    expect(s.placeCall).toHaveBeenCalledWith(
      expect.objectContaining({
        phoneLine: {
          accountSid: `AC${"0".repeat(32)}`,
          authToken: "sk_live_ABCDEFGHIJ1234-linezzzz",
          from: "+14165550100",
        },
      }),
    );
  });

  it("treats Ultravox without a Twilio line as incomplete", async () => {
    s.cfg = { ...baseCfg(), connections: [conn("ultraaaa", "ultravox")] };
    expect(await call()).toEqual({ ok: false, reason: "not_configured" });
    expect(s.placeCall).not.toHaveBeenCalled();
  });

  it("tests only the connection asked for, even one that is switched off", async () => {
    s.cfg = {
      ...baseCfg(),
      enabled: false,
      connections: [conn("vapiaaaa", "vapi"), conn("offaaaaa", "vapi", { enabled: false })],
    };
    s.placeCall.mockRejectedValue(new Error("refused"));
    await call({ reason: "test", ticketId: null, requestedById: "tech1", connectionId: "offaaaaa" });
    expect(tried()).toEqual(["offaaaaa"]);
  });
});

describe("requestVoiceCall — refusals", () => {
  it("logs a refusal a person would want explained (no number) and does not dial", async () => {
    s.callee = { id: "tech1", name: "Sam Tech", phone: null, isActive: true };
    expect(await call()).toEqual({ ok: false, reason: "no_phone" });
    expect(rowsFor("voice_calls")).toEqual([
      expect.objectContaining({ status: "blocked", blockedReason: "no_phone", userId: "tech1" }),
    ]);
    expect(s.placeCall).not.toHaveBeenCalled();
  });

  it("logs the daily cap, the cooldown and the hours", async () => {
    s.callsLast24h = 20;
    expect(await call()).toEqual({ ok: false, reason: "daily_cap" });

    s.callsLast24h = 0;
    s.lastCall = new Date(NOW.getTime() - 30 * 60_000);
    expect(await call()).toEqual({ ok: false, reason: "cooldown" });

    s.lastCall = null;
    expect(await call({ now: new Date("2026-12-07T22:00:00Z") })).toEqual({
      ok: false,
      reason: "outside_hours",
    });
    expect(rowsFor("voice_calls").map((r) => r.blockedReason)).toEqual([
      "daily_cap",
      "cooldown",
      "outside_hours",
    ]);
    expect(s.placeCall).not.toHaveBeenCalled();
  });

  it("stays silent for someone it is not meant to call (no row, or every notification would write one)", async () => {
    s.roles = ["Coordinator"];
    expect(await call()).toEqual({ ok: false, reason: "role_not_allowed" });
    expect(s.inserts).toEqual([]);
  });

  it("stays silent when the trigger is switched off", async () => {
    s.cfg = { ...baseCfg(), callOnAssignment: false };
    expect(await call()).toEqual({ ok: false, reason: "event_off" });
    expect(s.inserts).toEqual([]);
  });

  it("will not phone a deactivated account, or one that no longer exists", async () => {
    s.callee = { id: "tech1", name: "Sam", phone: "+14165550123", isActive: false };
    expect((await call()).ok).toBe(false);
    s.callee = null;
    expect((await call()).ok).toBe(false);
    expect(s.placeCall).not.toHaveBeenCalled();
  });

  it("refuses until a connection is complete", async () => {
    s.saved = { simaaaaa: { apiKey: false, webhookSecret: false } };
    expect(await call()).toEqual({ ok: false, reason: "not_configured" });
    expect(s.inserts).toEqual([]);
  });
});

describe("requestVoiceCall — a test call", () => {
  it("is allowed while the agent is off, in any hour, to the person who asked", async () => {
    s.cfg = { ...baseCfg(), enabled: false };
    const res = await call({
      reason: "test",
      ticketId: null,
      requestedById: "tech1",
      now: new Date("2026-12-05T03:00:00Z"), // a Saturday night
    });
    expect(res).toMatchObject({ ok: true, callId: "call-1" });
    expect(rowsFor("voice_calls")[0]).toMatchObject({ reason: "test", requestedById: "tech1" });
  });

  it("is limited per person per hour", async () => {
    s.testCalls = 10;
    expect(await call({ reason: "test", ticketId: null, requestedById: "tech1" })).toEqual({
      ok: false,
      reason: "test_rate",
    });
    expect(s.placeCall).not.toHaveBeenCalled();
  });
});

describe("requestVoiceCall — when the provider fails", () => {
  it("records the failure and never leaks a secret into the log, the audit trail, or the answer", async () => {
    s.cfg = { ...baseCfg(), connections: [conn("vapiaaaa", "vapi")] };
    s.apiKey = "sk_live_ABCDEFGHIJ1234";
    s.placeCall.mockRejectedValue(
      new Error("401 Unauthorized for key sk_live_ABCDEFGHIJ1234-vapiaaaa (whsec_test_secret_123)"),
    );
    const res = await call();

    expect(res).toMatchObject({ ok: false, reason: "provider_error", callId: "call-1" });
    const everything = JSON.stringify([res, s.updates, s.inserts, s.audit.mock.calls]);
    expect(everything).not.toContain("sk_live_ABCDEFGHIJ1234");
    expect(everything).not.toContain("whsec_test_secret_123");
    expect(s.updates[0].values).toMatchObject({ status: "failed", error: expect.stringContaining("[redacted]") });
    expect(s.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failure" }));
  });

  it("gives up on a provider that never answers", async () => {
    vi.useFakeTimers();
    // placeCall() runs before withTimeout() arms its timer, so jump the clock
    // from a microtask, which runs once that synchronous block is done.
    s.placeCall.mockImplementation(() => {
      queueMicrotask(() => vi.advanceTimersByTime(30_000));
      return new Promise(() => {});
    });
    const res = await call();
    expect(res).toMatchObject({ ok: false, reason: "provider_error", error: expect.stringContaining("too long") });
    expect(s.updates[0].values).toMatchObject({ status: "failed" });
  });
});

describe("requestVoiceCall — it never throws", () => {
  it("turns a database failure into an answer, because it runs inside the notification flow", async () => {
    s.failSelect = true;
    const res = await call();
    expect(res).toMatchObject({ ok: false, reason: "provider_error" });
  });

  it("survives the audit write failing", async () => {
    s.audit.mockRejectedValue(new Error("audit down"));
    expect((await call()).ok).toBe(true);
  });
});

describe("scrubError", () => {
  it("removes every secret, collapses whitespace, and caps the length", () => {
    const out = scrubError(new Error(`bad\n\n  key KEY_12345678 and ${"x".repeat(500)}`), ["KEY_12345678", null]);
    expect(out).not.toContain("KEY_12345678");
    expect(out).toContain("[redacted]");
    expect(out).not.toMatch(/\s{2}/);
    expect(out.length).toBeLessThanOrEqual(300);
  });

  it("does not mangle the message with a trivially short 'secret'", () => {
    expect(scrubError(new Error("abc"), ["a"])).toBe("abc");
  });

  it("copes with a thrown string and an empty message", () => {
    expect(scrubError("plain string", [])).toBe("plain string");
    expect(scrubError(new Error(""), [])).toBe("The provider did not say why.");
  });
});
