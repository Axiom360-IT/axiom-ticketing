import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Every collaborator is faked: no database, no provider, no session. (Local dev
// shares the production database; a test touching it for real would be
// changing real settings and keys.)

vi.mock("server-only", () => ({}));

const s = vi.hoisted(() => ({
  allowed: true,
  fresh: true,
  access: { viewTechnical: true, updateTechnical: true },
  settingsRaw: {} as Record<string, unknown>,
  beforeRows: [] as { key: string; value: unknown }[],
  /** Which keys each connection has saved; anything unlisted has none. */
  saved: {} as Record<string, { apiKey?: boolean; webhookSecret?: boolean }>,
  writes: [] as { key: string; value: unknown }[],
  encryptionKeyOk: true,
  saveSecret: vi.fn(),
  clearSecret: vi.fn(async () => {}),
  request: vi.fn(),
  audit: vi.fn<(entry: unknown) => Promise<void>>(async () => {}),
  rateLimit: vi.fn(async () => {}),
  revalidate: vi.fn(),
  txWrites: [] as { key: string; value: unknown }[],
  transactions: 0,
  recentRows: [] as Record<string, unknown>[],
  phone: "+14165550123" as string | null,
}));

vi.mock("next/cache", () => ({ revalidatePath: s.revalidate }));
vi.mock("@/lib/auth/session", () => ({
  requireSessionUser: vi.fn(async () => ({ id: "u1", permissions: new Set() })),
}));
vi.mock("@/lib/auth/can", () => ({ can: vi.fn(async () => s.allowed) }));
vi.mock("@/lib/auth/can-context", () => ({ productionContext: {} }));
vi.mock("@/lib/auth/reauth", () => ({
  isReauthFresh: vi.fn(async () => s.fresh),
  reauthRequiredResult: () => ({ ok: false, error: "Re-authentication required", reauthRequired: true }),
}));
vi.mock("@/lib/ratelimit", () => ({ enforceUserRateLimit: s.rateLimit }));
vi.mock("@/lib/audit", () => ({ audit: s.audit }));
vi.mock("@/lib/settings-access", () => ({ settingsAccessFor: vi.fn(async () => s.access) }));
vi.mock("@/lib/settings", () => ({ getSettings: vi.fn(async () => s.settingsRaw) }));
vi.mock("@/lib/request", () => ({ getAppUrl: () => "https://app.test" }));
vi.mock("@/lib/voice/place-call", () => ({ requestVoiceCall: s.request }));
vi.mock("@/lib/voice/secrets", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/voice/secrets")>();
  const meta = (set?: boolean) =>
    set
      ? { set: true, last4: "9999", updatedAt: "2026-12-07T00:00:00.000Z" }
      : { set: false, last4: null, updatedAt: null };
  return {
    secretProblem: real.secretProblem,
    encryptionKeyAvailable: () => s.encryptionKeyOk,
    getSecretsMeta: vi.fn(async (owner: { id: string }) => ({
      apiKey: meta(s.saved[owner.id]?.apiKey),
      webhookSecret: meta(s.saved[owner.id]?.webhookSecret),
    })),
    saveSecret: s.saveSecret,
    clearSecret: s.clearSecret,
  };
});

vi.mock("@/lib/db/client", () => {
  const respond = (table: string, keys: string[]) => {
    if (table === "settings") return s.beforeRows;
    if (table === "roles") return [{ name: "Customer" }, { name: "Technician" }, { name: "Coordinator" }];
    if (table === "users") return [{ phone: s.phone }];
    if (table === "voice_calls" && keys.includes("n")) return [{ n: 3 }];
    if (table === "voice_calls") return s.recentRows;
    return [];
  };
  const tx = {
    insert: () => ({
      values: (v: { key: string; value: unknown }) => ({
        onConflictDoUpdate: async () => {
          s.txWrites.push({ key: v.key, value: v.value });
        },
      }),
    }),
  };
  return {
    db: {
      insert: () => ({
        values: (v: { key: string; value: unknown }) => ({
          onConflictDoUpdate: async () => {
            s.writes.push({ key: v.key, value: v.value });
          },
        }),
      }),
      select: (fields: Record<string, unknown>) => {
        const keys = Object.keys(fields);
        let table = "";
        const b: Record<string, unknown> = {};
        b.from = (t: never) => {
          table = getTableName(t);
          return b;
        };
        for (const k of ["leftJoin", "innerJoin", "where", "orderBy", "limit"]) b[k] = () => b;
        b.then = (resolve: (v: unknown) => unknown) => Promise.resolve(respond(table, keys)).then(resolve);
        return b;
      },
    },
    transactional: async (fn: (t: typeof tx) => unknown) => {
      s.transactions += 1;
      return fn(tx);
    },
  };
});

import type { VoiceConnection } from "@/lib/voice/connections";
import {
  loadVoiceAgentPanel,
  moveVoiceConnection,
  removeVoiceConnection,
  saveVoiceAgentSettings,
  saveVoiceConnection,
  sendVoiceTestCall,
  type VoiceAgentSettingsValues,
  type VoiceConnectionInput,
} from "./voice-agent";

const values = (over: Partial<VoiceAgentSettingsValues> = {}): VoiceAgentSettingsValues => ({
  enabled: false,
  callRoles: ["Technician"],
  callOnAssignment: true,
  callOnOverdue: false,
  windowStartHour: 9,
  windowEndHour: 18,
  workingDaysOnly: true,
  dailyCap: 20,
  cooldownMinutes: 120,
  maxCallSeconds: 300,
  ...over,
});

const conn = (
  id: string,
  provider: VoiceConnection["provider"],
  over: Partial<VoiceConnection> = {},
): VoiceConnection => ({
  id,
  provider,
  name: id,
  enabled: true,
  agentId: "agent_1",
  phoneNumberId: "pn_1",
  fromNumber: "+14165550100",
  ...over,
});
const draft = (over: Partial<VoiceConnectionInput> = {}): VoiceConnectionInput => ({
  provider: "vapi",
  name: "Vapi main",
  enabled: true,
  agentId: "asst_1",
  phoneNumberId: "pn_1",
  fromNumber: "",
  ...over,
});
const has = (...list: VoiceConnection[]) => {
  s.settingsRaw["voice_agent.connections"] = list;
};
const savedList = () => s.writes.at(-1)?.value as VoiceConnection[];

beforeEach(() => {
  s.allowed = true;
  s.fresh = true;
  s.access = { viewTechnical: true, updateTechnical: true };
  s.settingsRaw = { "voice_agent.connections": [conn("simaaaaa", "simulated", { name: "Practice" })] };
  s.beforeRows = [];
  s.saved = { simaaaaa: { webhookSecret: true } };
  s.writes.length = 0;
  s.encryptionKeyOk = true;
  s.saveSecret.mockReset().mockResolvedValue({ ok: true });
  s.clearSecret.mockClear();
  s.request.mockReset();
  s.audit.mockClear();
  s.rateLimit.mockClear();
  s.revalidate.mockClear();
  s.txWrites.length = 0;
  s.transactions = 0;
  s.recentRows = [];
  s.phone = "+14165550123";
});

describe.each([
  ["saveVoiceAgentSettings", () => saveVoiceAgentSettings(values())],
  ["saveVoiceConnection", () => saveVoiceConnection(draft(), { apiKey: "sk_live_ABCDEFGHIJ1234" })],
  ["removeVoiceConnection", () => removeVoiceConnection("simaaaaa")],
  ["moveVoiceConnection", () => moveVoiceConnection("simaaaaa", "down")],
  ["sendVoiceTestCall", () => sendVoiceTestCall()],
])("%s — the three gates every change goes through", (_name, act) => {
  it("is refused without the technical-settings permission, and touches nothing", async () => {
    s.allowed = false;
    await expect(act()).rejects.toThrow();
    expect(s.txWrites).toEqual([]);
    expect(s.writes).toEqual([]);
    expect(s.saveSecret).not.toHaveBeenCalled();
    expect(s.clearSecret).not.toHaveBeenCalled();
    expect(s.request).not.toHaveBeenCalled();
    expect(s.audit).not.toHaveBeenCalled();
  });

  it("asks for the password again when the confirmation has gone stale, and touches nothing", async () => {
    s.fresh = false;
    const res = await act();
    expect(res).toMatchObject({ ok: false, reauthRequired: true });
    expect(s.txWrites).toEqual([]);
    expect(s.writes).toEqual([]);
    expect(s.saveSecret).not.toHaveBeenCalled();
    expect(s.clearSecret).not.toHaveBeenCalled();
    expect(s.request).not.toHaveBeenCalled();
  });

  it("counts against the settings rate limit", async () => {
    s.request.mockResolvedValue({ ok: true, callId: "c1" });
    await act();
    expect(s.rateLimit).toHaveBeenCalledWith("authUpdateSetting", "u1");
  });
});

describe("saveVoiceAgentSettings", () => {
  it("saves every setting in ONE transaction and audits once, before and after", async () => {
    s.beforeRows = [
      { key: "voice_agent.enabled", value: false },
      { key: "business_hours.timezone", value: "UTC" }, // unrelated: must not leak into the audit
    ];
    expect(await saveVoiceAgentSettings(values({ callOnOverdue: true }))).toEqual({ ok: true });

    expect(s.transactions).toBe(1);
    expect(s.txWrites.map((w) => w.key).sort()).toEqual(
      [
        "voice_agent.call_on_assignment",
        "voice_agent.call_on_overdue",
        "voice_agent.call_roles",
        "voice_agent.cooldown_minutes",
        "voice_agent.daily_cap",
        "voice_agent.enabled",
        "voice_agent.max_call_seconds",
        "voice_agent.window_end_hour",
        "voice_agent.window_start_hour",
        "voice_agent.working_days_only",
      ].sort(),
    );
    expect(s.txWrites.find((w) => w.key === "voice_agent.call_on_overdue")?.value).toBe(true);

    expect(s.audit).toHaveBeenCalledTimes(1);
    const entry = s.audit.mock.calls[0][0] as { action: string; before: object; after: Record<string, unknown> };
    expect(entry.action).toBe("voice_agent.settings_update");
    expect(entry.before).toEqual({ "voice_agent.enabled": false });
    expect(entry.after["voice_agent.call_on_overdue"]).toBe(true);
    expect(s.revalidate).toHaveBeenCalledWith("/admin/settings");
  });

  it("can be saved while off even if setup is unfinished — only switching ON needs it complete", async () => {
    s.saved = {};
    expect(await saveVoiceAgentSettings(values({ enabled: false }))).toEqual({ ok: true });
  });

  it.each([
    ["an hour of 25", { windowStartHour: 25 }],
    ["a negative cap", { dailyCap: -1 }],
    ["a cap beyond the limit", { dailyCap: 5000 }],
    ["a call longer than the limit", { maxCallSeconds: 99999 }],
    ["a role that is empty text", { callRoles: [""] }],
  ])("rejects %s and writes nothing", async (_label, over) => {
    const res = await saveVoiceAgentSettings(values(over as Partial<VoiceAgentSettingsValues>));
    expect(res.ok).toBe(false);
    expect(s.txWrites).toEqual([]);
    expect(s.audit).not.toHaveBeenCalled();
  });

  describe("switching it on", () => {
    it("works once the setup is complete", async () => {
      expect(await saveVoiceAgentSettings(values({ enabled: true }))).toEqual({ ok: true });
      expect(s.txWrites.find((w) => w.key === "voice_agent.enabled")?.value).toBe(true);
    });

    it("is refused while no connection is complete", async () => {
      s.saved = {};
      const res = await saveVoiceAgentSettings(values({ enabled: true }));
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining("add a connection") });
      expect(s.txWrites).toEqual([]);
    });

    it("is refused when the only complete connection is switched off", async () => {
      has(conn("simaaaaa", "simulated", { enabled: false }));
      expect((await saveVoiceAgentSettings(values({ enabled: true }))).ok).toBe(false);
      expect(s.txWrites).toEqual([]);
    });

    it("is refused when the server has no encryption key", async () => {
      s.encryptionKeyOk = false;
      expect((await saveVoiceAgentSettings(values({ enabled: true }))).ok).toBe(false);
      expect(s.txWrites).toEqual([]);
    });

    it("is refused with an empty calling window", async () => {
      const res = await saveVoiceAgentSettings(values({ enabled: true, windowStartHour: 9, windowEndHour: 9 }));
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining("window is empty") });
    });

    it("is refused when no role may be called", async () => {
      const res = await saveVoiceAgentSettings(values({ enabled: true, callRoles: [] }));
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining("at least one role") });
    });
  });
});

describe("saveVoiceConnection", () => {
  const SECRET = "sk_live_ABCDEFGHIJ1234";

  it("adds it with a new id, stores the keys under it, and audits WHICH keys — never the values", async () => {
    expect(await saveVoiceConnection(draft(), { apiKey: SECRET, webhookSecret: "" })).toEqual({ ok: true });

    const added = savedList()[1];
    expect(added).toMatchObject({ provider: "vapi", name: "Vapi main" });
    expect(added.id).toMatch(/^[a-z0-9]{16}$/);
    expect(s.saveSecret).toHaveBeenCalledTimes(1); // the blank one is left alone
    expect(s.saveSecret).toHaveBeenCalledWith(expect.objectContaining({ id: added.id, provider: "vapi" }), "apiKey", SECRET, "u1");
    expect(s.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "voice_agent.connection_save",
        after: expect.objectContaining({ keysChanged: ["apiKey"] }),
      }),
    );
    expect(JSON.stringify([s.audit.mock.calls, s.writes, s.revalidate.mock.calls])).not.toContain(SECRET);
  });

  it("allows the same provider twice", async () => {
    has(conn("vapiaaaa", "vapi"));
    expect((await saveVoiceConnection(draft({ name: "Vapi spare" }))).ok).toBe(true);
    expect(savedList().map((c) => c.provider)).toEqual(["vapi", "vapi"]);
  });

  it("changes one in place, keeping its saved key when none is typed", async () => {
    has(conn("vapiaaaa", "vapi"), conn("simaaaaa", "simulated"));
    await saveVoiceConnection(draft({ id: "vapiaaaa", name: "Renamed", enabled: false }));
    expect(savedList().map((c) => c.name)).toEqual(["Renamed", "simaaaaa"]);
    expect(s.saveSecret).not.toHaveBeenCalled();
  });

  it.each([
    ["a change of provider", { id: "vapiaaaa", provider: "retell" as const }, {}],
    ["an id that does not exist", { id: "zzzzzzzz" }, {}],
    ["a blank name", { name: " " }, {}],
    ["a number without a country code", { fromNumber: "4165550123" }, {}],
    ["a Twilio Account SID of the wrong shape", { provider: "twilio" as const, agentId: "AC123" }, {}],
    ["an unknown provider", { provider: "carrier-pigeon" as never }, {}],
    ["a key that provider does not have", { provider: "retell" as const }, { webhookSecret: SECRET }],
    ["a key that is too short", {}, { apiKey: "short" }],
    ["a good key next to a bad one", {}, { apiKey: SECRET, webhookSecret: "x" }],
  ])("rejects %s and writes nothing", async (_label, over, keys) => {
    has(conn("vapiaaaa", "vapi"));
    expect((await saveVoiceConnection(draft(over), keys)).ok).toBe(false);
    expect(s.writes).toEqual([]);
    expect(s.saveSecret).not.toHaveBeenCalled();
    expect(s.audit).not.toHaveBeenCalled();
  });

  it("will not store a key without the server's encryption key", async () => {
    s.encryptionKeyOk = false;
    s.saveSecret.mockResolvedValue({ ok: false, error: "no encryption key (DATA_ENCRYPTION_KEY)" });
    const res = await saveVoiceConnection(draft(), { apiKey: SECRET });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("DATA_ENCRYPTION_KEY") });
    expect(s.writes).toEqual([]);
  });

  it("stops at ten", async () => {
    has(...Array.from({ length: 10 }, (_, i) => conn(`vapiaaa${i}`, "vapi")));
    expect((await saveVoiceConnection(draft())).ok).toBe(false);
    expect(s.writes).toEqual([]);
  });
});

describe("removeVoiceConnection", () => {
  it("removes it and both of its keys", async () => {
    has(conn("vapiaaaa", "vapi"), conn("simaaaaa", "simulated"));
    expect(await removeVoiceConnection("vapiaaaa")).toEqual({ ok: true });
    expect(savedList().map((c) => c.id)).toEqual(["simaaaaa"]);
    expect(s.clearSecret.mock.calls).toEqual([
      [expect.objectContaining({ id: "vapiaaaa" }), "apiKey"],
      [expect.objectContaining({ id: "vapiaaaa" }), "webhookSecret"],
    ]);
  });
});

describe("moveVoiceConnection", () => {
  it("reorders among connections of its own kind, stepping over the phone line", async () => {
    has(conn("aaaaaaaa", "vapi"), conn("linezzzz", "twilio"), conn("bbbbbbbb", "retell"));
    await moveVoiceConnection("bbbbbbbb", "up");
    expect(savedList().map((c) => c.id)).toEqual(["bbbbbbbb", "linezzzz", "aaaaaaaa"]);
  });

  it("does nothing at the end of its section", async () => {
    has(conn("aaaaaaaa", "vapi"), conn("linezzzz", "twilio"));
    expect(await moveVoiceConnection("aaaaaaaa", "down")).toEqual({ ok: true });
    expect(s.writes).toEqual([]);
  });
});

describe("sendVoiceTestCall", () => {
  it("rings the person who pressed the button — and only them", async () => {
    s.request.mockResolvedValue({ ok: true, callId: "c1", provider: "simulated", connectionName: "Practice" });
    const res = await sendVoiceTestCall();
    expect(s.request).toHaveBeenCalledWith({
      userId: "u1",
      reason: "test",
      requestedById: "u1",
      connectionId: undefined,
    });
    expect(res).toEqual({
      ok: true,
      message: "Simulated test call recorded through Practice — nobody was phoned.",
    });
  });

  it("can test one connection, and says what refused before the one that took it", async () => {
    s.request.mockResolvedValue({ ok: true, callId: "c1", provider: "vapi", connectionName: "Spare", note: "Main: 401" });
    const res = await sendVoiceTestCall("vapiaaaa");
    expect(s.request).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "vapiaaaa" }));
    expect(res).toMatchObject({ ok: true, message: expect.stringContaining("Refused first: Main: 401") });
  });

  it.each([
    ["not_configured", "complete and switched on"],
    ["no_phone", "no phone number"],
    ["invalid_phone", "international format"],
    ["test_rate", "most test calls"],
  ])("explains a refusal for %s in plain words", async (reason, fragment) => {
    s.request.mockResolvedValue({ ok: false, reason });
    const res = await sendVoiceTestCall();
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining(fragment) });
  });

  it("passes on what the provider said when it refuses the call", async () => {
    s.request.mockResolvedValue({ ok: false, reason: "provider_error", error: "401 Unauthorized" });
    expect(await sendVoiceTestCall()).toEqual({
      ok: false,
      error: "The call was not accepted. 401 Unauthorized",
    });
  });
});

describe("loadVoiceAgentPanel", () => {
  it("is refused to anyone without the technical view permission", async () => {
    s.access = { viewTechnical: false, updateTechnical: false };
    await expect(loadVoiceAgentPanel()).rejects.toThrow();
  });

  it("gives the panel what it needs — and only ever 'saved, ending 9999' for a secret", async () => {
    s.recentRows = [
      {
        id: "c1",
        createdAt: new Date("2026-12-07T10:00:00Z"),
        reason: "new_assignment",
        status: "completed",
        blockedReason: null,
        ticketNumber: "AX-0042",
        calleeName: "Sam Tech",
        durationSeconds: 61,
        error: null,
      },
    ];
    const panel = await loadVoiceAgentPanel();

    expect(panel.values.enabled).toBe(false);
    expect(panel.connections).toEqual([
      expect.objectContaining({
        id: "simaaaaa",
        name: "Practice",
        missing: [],
        webhookUrl: "https://app.test/api/voice/webhook?c=simaaaaa",
        secrets: {
          apiKey: { set: false, last4: null, updatedAt: null },
          webhookSecret: { set: true, last4: "9999", updatedAt: "2026-12-07T00:00:00.000Z" },
        },
      }),
    ]);
    expect(panel.callsLast24h).toBe(3);
    expect(panel.canUpdate).toBe(true);
    expect(panel.yourPhoneLast4).toBe("0123");
    expect(panel.roleNames).toEqual(["Technician", "Coordinator"]); // never "Customer"
    expect(panel.recent).toEqual([expect.objectContaining({ id: "c1", createdAt: "2026-12-07T10:00:00.000Z", ticketNumber: "AX-0042" })]);
    expect(panel.readiness).toEqual({ ready: true, missing: [] });
    // The whole payload, serialised, holds no ciphertext and no full number.
    expect(JSON.stringify(panel)).not.toContain('"enc"');
    expect(JSON.stringify(panel)).not.toContain("+14165550123");
  });

  it("reports a viewer who may look but not change as read-only", async () => {
    s.access = { viewTechnical: true, updateTechnical: false };
    expect((await loadVoiceAgentPanel()).canUpdate).toBe(false);
  });

  it("copes with an account that has no phone number", async () => {
    s.phone = null;
    expect((await loadVoiceAgentPanel()).yourPhoneLast4).toBeNull();
  });

  it("tells the panel what is missing, including a server with no encryption key", async () => {
    s.encryptionKeyOk = false;
    s.saved = {};
    const panel = await loadVoiceAgentPanel();
    expect(panel.readiness.ready).toBe(false);
    expect(panel.readiness.missing).toEqual(["encryptionKey", "connection"]);
    expect(panel.encryptionKeyOk).toBe(false);
  });
});
