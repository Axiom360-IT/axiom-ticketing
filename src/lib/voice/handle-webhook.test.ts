import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The provider reports back on a call. Real signature checking (the simulated
// provider's), everything else faked: no database, no provider. (Local dev
// shares the production database; a test touching it for real would be
// writing notes onto real tickets.)

vi.mock("server-only", () => ({}));

const s = vi.hoisted(() => ({
  provider: "simulated",
  secret: "whsec_test_secret_123" as string | null,
  readSecret: vi.fn<(provider: string, field: string) => Promise<string | null>>(),
  markerInserted: true,
  call: null as Record<string, unknown> | null,
  calleeName: "Sam Tech" as string | null,
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  updates: [] as { table: string; values: Record<string, unknown> }[],
  deletes: [] as string[],
  failUpdate: false,
  audit: vi.fn(async () => {}),
}));

vi.mock("./config", () => ({
  loadVoiceConfig: vi.fn(async () => ({
    connections: [{ id: "connaaaa", provider: s.provider }],
  })),
}));
vi.mock("./secrets", () => ({ readSecret: s.readSecret }));
vi.mock("@/lib/audit", () => ({ audit: s.audit }));
vi.mock("@/lib/db/client", () => ({
  db: {
    insert: (t: never) => {
      const table = getTableName(t);
      return {
        values(values: Record<string, unknown>) {
          s.inserts.push({ table, values });
          const base = Promise.resolve();
          return Object.assign(base, {
            onConflictDoNothing: () => ({
              returning: async () => (s.markerInserted ? [{ eventId: values.eventId }] : []),
            }),
          });
        },
      };
    },
    select: () => {
      let table = "";
      const b: Record<string, unknown> = {};
      b.from = (t: never) => {
        table = getTableName(t);
        return b;
      };
      for (const k of ["where", "limit"]) b[k] = () => b;
      b.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(
          table === "voice_calls"
            ? s.call ? [s.call] : []
            : s.calleeName ? [{ name: s.calleeName }] : [],
        ).then(resolve);
      return b;
    },
    update: (t: never) => ({
      set(values: Record<string, unknown>) {
        s.updates.push({ table: getTableName(t), values });
        return {
          where: () => (s.failUpdate ? Promise.reject(new Error("database down")) : Promise.resolve()),
        };
      },
    }),
    delete: (t: never) => ({
      where() {
        s.deletes.push(getTableName(t));
        return Promise.resolve();
      },
    }),
  },
}));

import { SIGNATURE_HEADER, signSimulatedBody } from "./providers/simulated";
import { applyVoiceWebhookEvent, authenticateVoiceWebhook } from "./handle-webhook";

const SECRET = "whsec_test_secret_123";
const URL = "https://app.test/api/voice/webhook?c=connaaaa";
const signed = (payload: unknown, secret = SECRET) => {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  return { raw, headers: new Headers({ [SIGNATURE_HEADER]: signSimulatedBody(raw, secret) }) };
};
const body = (over: Record<string, unknown> = {}) => ({
  providerCallId: "sim_1",
  outcome: "completed",
  summary: "Replaced the cable; the printer is back.",
  durationSeconds: 75,
  ...over,
});

const messageRows = () => s.inserts.filter((i) => i.table === "messages").map((i) => i.values);

beforeEach(() => {
  s.provider = "simulated";
  s.secret = SECRET;
  s.readSecret.mockReset().mockImplementation(async () => s.secret);
  s.markerInserted = true;
  s.call = { id: "call-1", status: "dialing", ticketId: "t1", userId: "tech1" };
  s.calleeName = "Sam Tech";
  s.inserts.length = 0;
  s.updates.length = 0;
  s.deletes.length = 0;
  s.failUpdate = false;
  s.audit.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("authenticateVoiceWebhook — who is calling", () => {
  it("accepts a correctly signed result", async () => {
    const { raw, headers } = signed(body());
    const res = await authenticateVoiceWebhook(raw, headers, URL);
    expect(res).toMatchObject({ ok: true, providerId: "simulated", event: { providerCallId: "sim_1", outcome: "completed" } });
  });

  it("rejects an unsigned or wrongly signed request, so nobody can write to a ticket", async () => {
    const raw = JSON.stringify(body());
    expect(await authenticateVoiceWebhook(raw, new Headers(), URL)).toMatchObject({ ok: false, status: 401 });
    expect(await authenticateVoiceWebhook(raw, signed(body(), "some_other_secret_9").headers, URL)).toMatchObject({
      ok: false,
      status: 401,
    });
    // Signed for a DIFFERENT body: a replayed signature on an altered payload.
    const other = signed(body({ summary: "original" }));
    expect(
      await authenticateVoiceWebhook(JSON.stringify(body({ summary: "tampered" })), other.headers, URL),
    ).toMatchObject({ ok: false, status: 401 });
  });

  it("accepts NOTHING until a webhook secret is saved — it does not fall back to unsigned", async () => {
    s.secret = null;
    const { raw, headers } = signed(body());
    expect(await authenticateVoiceWebhook(raw, headers, URL)).toMatchObject({ ok: false, status: 503 });
  });

  it("answers 200 to a signed payload it cannot understand, so the provider stops retrying", async () => {
    const { raw, headers } = signed("not json at all");
    expect(await authenticateVoiceWebhook(raw, headers, URL)).toEqual({
      ok: false,
      status: 200,
      body: "Ignored",
      providerId: "simulated",
    });
  });
});

describe("authenticateVoiceWebhook — which secret proves the sender", () => {
  it.each([
    ["twilio", "apiKey"],
    ["retell", "apiKey"],
    ["vapi", "webhookSecret"],
    ["elevenlabs", "webhookSecret"],
    ["bland", "webhookSecret"],
    ["ultravox", "webhookSecret"],
  ])("%s results are checked against that connection's own %s", async (provider, field) => {
    s.provider = provider;
    const res = await authenticateVoiceWebhook("{}", new Headers(), URL);
    expect(s.readSecret).toHaveBeenCalledWith({ id: "connaaaa", provider }, field);
    expect(res).toMatchObject({ ok: false, status: 401 });
  });
});

describe("authenticateVoiceWebhook — which connection", () => {
  it.each([
    ["no connection id", "https://app.test/api/voice/webhook"],
    ["a connection that does not exist", "https://app.test/api/voice/webhook?c=zzzzzzzz"],
  ])("refuses a result with %s, without reading any secret", async (_label, url) => {
    const { raw, headers } = signed(body());
    expect(await authenticateVoiceWebhook(raw, headers, url)).toMatchObject({ ok: false, status: 404 });
    expect(s.readSecret).not.toHaveBeenCalled();
  });
});

describe("applyVoiceWebhookEvent — a finished call", () => {
  it("records the outcome on the call", async () => {
    await applyVoiceWebhookEvent("simulated", {
      providerCallId: "sim_1",
      outcome: "completed",
      summary: "Done.",
      transcript: "Tech: done.",
      durationSeconds: 75,
    });
    expect(s.updates).toEqual([
      {
        table: "voice_calls",
        values: expect.objectContaining({
          status: "completed",
          summary: "Done.",
          transcript: "Tech: done.",
          durationSeconds: 75,
          error: null,
          completedAt: expect.any(Date),
        }),
      },
    ]);
  });

  it("writes what the technician said as an INTERNAL note — never a customer-visible resolution", async () => {
    const reply = await applyVoiceWebhookEvent("simulated", {
      providerCallId: "sim_1",
      outcome: "completed",
      summary: "Replaced the cable; the printer is back.",
    });

    expect(reply).toEqual({ status: 200, body: "OK" });
    const [note] = messageRows();
    expect(note).toMatchObject({
      ticketId: "t1",
      authorName: "Voice agent",
      authorType: "system", // keeps the automation engine from reacting to it
      channel: "system",
      isInternalNote: true, // staff only
      isResolutionNote: false, // a resolution note is shown to the customer
      moderationStatus: "approved",
    });
    expect(note.body).toContain("Voice update from Sam Tech");
    expect(note.body).toContain("Replaced the cable; the printer is back.");
  });

  it("falls back to the start of the transcript when there is no summary", async () => {
    await applyVoiceWebhookEvent("simulated", {
      providerCallId: "sim_1",
      outcome: "completed",
      transcript: "Tech: I replaced the cable.",
    });
    expect(messageRows()[0].body).toContain("Tech: I replaced the cable.");
  });

  it("writes no note when the call produced nothing to say", async () => {
    await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed" });
    expect(messageRows()).toEqual([]);
  });

  it("caps what is stored, so one runaway payload cannot bloat a row", async () => {
    await applyVoiceWebhookEvent("simulated", {
      providerCallId: "sim_1",
      outcome: "completed",
      summary: "s".repeat(10_000),
      transcript: "t".repeat(50_000),
    });
    const set = s.updates[0].values as { summary: string; transcript: string };
    expect(set.summary).toHaveLength(4_000);
    expect(set.transcript).toHaveLength(20_000);
    expect((messageRows()[0].body as string).length).toBeLessThan(4_100);
  });

  it("writes no ticket note for a call that was not about a ticket", async () => {
    s.call = { id: "call-1", status: "dialing", ticketId: null, userId: "tech1" };
    await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed", summary: "Hi." });
    expect(messageRows()).toEqual([]);
    expect(s.updates).toHaveLength(1);
  });

  it("audits the result", async () => {
    await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed", durationSeconds: 9 });
    expect(s.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "voice_call.result", targetId: "call-1", after: { outcome: "completed", durationSeconds: 9 } }),
    );
  });
});

describe("applyVoiceWebhookEvent — no answer and failure", () => {
  it("leaves a short staff note when nobody answered", async () => {
    await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "no_answer" });
    expect(s.updates[0].values).toMatchObject({ status: "no_answer" });
    expect(messageRows()[0].body).toBe("The voice agent called Sam Tech about this ticket, but nobody answered.");
    expect(messageRows()[0]).toMatchObject({ isInternalNote: true, isResolutionNote: false });
  });

  it("records a failure with a capped reason and no ticket note", async () => {
    await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "failed", error: "e".repeat(900) });
    const set = s.updates[0].values as { status: string; error: string };
    expect(set.status).toBe("failed");
    expect(set.error).toHaveLength(300);
    expect(messageRows()).toEqual([]);
  });

  it("gives a failure with no stated reason a default one", async () => {
    await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "failed" });
    expect(s.updates[0].values).toMatchObject({ error: "The call failed." });
  });
});

describe("applyVoiceWebhookEvent — repeats, strangers and late reports", () => {
  it("ignores an event it has already handled", async () => {
    s.markerInserted = false;
    expect(await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed", summary: "x" })).toEqual({
      status: 200,
      body: "Already processed",
    });
    expect(s.updates).toEqual([]);
    expect(messageRows()).toEqual([]);
  });

  it("says nothing about a call it has no record of", async () => {
    s.call = null;
    expect(await applyVoiceWebhookEvent("simulated", { providerCallId: "nope", outcome: "completed", summary: "x" })).toEqual({
      status: 200,
      body: "Unknown call",
    });
    expect(s.updates).toEqual([]);
    expect(messageRows()).toEqual([]);
  });

  it("a call settles once: a late or contradictory second report changes nothing", async () => {
    for (const status of ["completed", "failed", "no_answer", "blocked"]) {
      s.call = { id: "call-1", status, ticketId: "t1", userId: "tech1" };
      s.updates.length = 0;
      expect(await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed", summary: "x" })).toEqual({
        status: 200,
        body: "Already final",
      });
      expect(s.updates, status).toEqual([]);
    }
  });

  it("accepts a result for a call still marked queued (the webhook can beat our own update)", async () => {
    s.call = { id: "call-1", status: "queued", ticketId: "t1", userId: "tech1" };
    await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed", summary: "x" });
    expect(s.updates[0].values).toMatchObject({ status: "completed" });
  });
});

describe("applyVoiceWebhookEvent — when applying fails", () => {
  it("releases the 'already handled' marker and rethrows, so the provider's retry is not waved through", async () => {
    s.failUpdate = true;
    await expect(
      applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed", summary: "x" }),
    ).rejects.toThrow("database down");
    expect(s.deletes).toEqual(["processed_webhook_events"]);
  });

  it("still settles the call if only the note could not be written", async () => {
    // The note insert is the one `messages` insert; make just that one fail.
    const original = s.inserts.push.bind(s.inserts);
    s.inserts.push = ((...items: { table: string; values: Record<string, unknown> }[]) => {
      if (items[0].table === "messages") throw new Error("messages down");
      return original(...items);
    }) as typeof s.inserts.push;
    try {
      const reply = await applyVoiceWebhookEvent("simulated", { providerCallId: "sim_1", outcome: "completed", summary: "x" });
      expect(reply).toEqual({ status: 200, body: "OK" });
      expect(s.updates[0].values).toMatchObject({ status: "completed" });
    } finally {
      s.inserts.push = original;
    }
  });
});
