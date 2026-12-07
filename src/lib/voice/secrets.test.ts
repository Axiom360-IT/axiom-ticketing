import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// REAL encryption (lib/crypto.ts), with a fake `settings` table standing in for
// the database: nothing here touches a real one. (Local dev shares the
// production database; a test writing to it would be writing real settings.)

vi.mock("server-only", () => ({}));

const store = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));

// Pull the settings key out of a drizzle `eq(settings.key, "…")` condition: it
// is a SQL object whose chunks include a Param carrying the value.
function keyFromCondition(node: unknown, seen = new Set<unknown>()): string | null {
  if (!node || typeof node !== "object" || seen.has(node)) return null;
  seen.add(node);
  const n = node as { value?: unknown; queryChunks?: unknown[] };
  if (typeof n.value === "string" && n.value.startsWith("voice_agent.")) return n.value;
  for (const chunk of n.queryChunks ?? []) {
    const k = keyFromCondition(chunk, seen);
    if (k) return k;
  }
  return null;
}

vi.mock("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: unknown) => ({
          limit: async () => {
            const key = keyFromCondition(cond);
            return key && store.rows.has(key) ? [{ value: store.rows.get(key) }] : [];
          },
        }),
      }),
    }),
    insert: () => ({
      values: (v: { key: string; value: unknown }) => ({
        onConflictDoUpdate: async () => {
          store.rows.set(v.key, v.value);
        },
      }),
    }),
    delete: () => ({
      where: async (cond: unknown) => {
        const key = keyFromCondition(cond);
        if (key) store.rows.delete(key);
      },
    }),
  },
}));

import {
  clearSecret,
  encryptionKeyAvailable,
  getSecretsMeta,
  readSecret,
  saveSecret,
} from "./secrets";

const VAPI = { provider: "vapi" as const, id: "vapiaaaa" };
const TWILIO = { provider: "twilio" as const, id: "lineaaaa" };
const KEY_A = Buffer.alloc(32, 7).toString("base64");
const KEY_B = Buffer.alloc(32, 9).toString("base64");
const API_KEY = "sk_live_ABCDEFGHIJ1234";

beforeEach(() => {
  store.rows.clear();
  vi.stubEnv("DATA_ENCRYPTION_KEY", KEY_A);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("saving a secret", () => {
  it("stores it ENCRYPTED: the plaintext is nowhere in what reaches the database", async () => {
    expect(await saveSecret(VAPI, "apiKey", API_KEY, "u1")).toEqual({ ok: true });

    const stored = JSON.stringify([...store.rows.values()]);
    expect(stored).not.toContain(API_KEY);
    expect(stored).not.toContain("ABCDEFGHIJ"); // not even most of it
    const row = store.rows.get("voice_agent.secret.vapi.vapiaaaa.api_key") as { enc: string; last4: string };
    expect(row.enc).not.toBe(API_KEY);
    expect(row.last4).toBe("1234");
  });

  it("keeps the two secrets in separate rows, so saving one cannot overwrite the other", async () => {
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    await saveSecret(VAPI, "webhookSecret", "whsec_other_secret_99", "u1");
    expect([...store.rows.keys()].sort()).toEqual([
      "voice_agent.secret.vapi.vapiaaaa.api_key",
      "voice_agent.secret.vapi.vapiaaaa.webhook_secret",
    ]);
    expect(await readSecret(VAPI, "apiKey")).toBe(API_KEY);
    expect(await readSecret(VAPI, "webhookSecret")).toBe("whsec_other_secret_99");
  });

  it("trims surrounding whitespace pasted along with the key", async () => {
    await saveSecret(VAPI, "apiKey", `  ${API_KEY}\n`, "u1");
    expect(await readSecret(VAPI, "apiKey")).toBe(API_KEY);
  });

  it("refuses a value that is too short or absurdly long, and stores nothing", async () => {
    expect((await saveSecret(VAPI, "apiKey", "short", "u1")).ok).toBe(false);
    expect((await saveSecret(VAPI, "apiKey", "   ", "u1")).ok).toBe(false);
    expect((await saveSecret(VAPI, "apiKey", "x".repeat(501), "u1")).ok).toBe(false);
    expect(store.rows.size).toBe(0);
  });

  it("REFUSES to store anything when the server has no encryption key — never plain", async () => {
    vi.stubEnv("DATA_ENCRYPTION_KEY", "");
    const res = await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error).toContain("DATA_ENCRYPTION_KEY");
    expect(store.rows.size).toBe(0);
  });

  it("refuses when the encryption key is the wrong length", async () => {
    vi.stubEnv("DATA_ENCRYPTION_KEY", Buffer.alloc(8, 1).toString("base64"));
    expect((await saveSecret(VAPI, "apiKey", API_KEY, "u1")).ok).toBe(false);
    expect(store.rows.size).toBe(0);
  });
});

describe("one set of keys per connection", () => {
  it("never offers one vendor's key to another", async () => {
    await saveSecret(TWILIO, "apiKey", "twilio_auth_token_9999", "u1");
    // Switching the provider must find nothing, not Twilio's token.
    expect(await readSecret(VAPI, "apiKey")).toBeNull();
    expect((await getSecretsMeta(VAPI)).apiKey.set).toBe(false);
    expect(await readSecret(TWILIO, "apiKey")).toBe("twilio_auth_token_9999");
  });

  it("keeps two accounts at the same vendor apart", async () => {
    const spare = { provider: "vapi" as const, id: "vapibbbb" };
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    await saveSecret(spare, "apiKey", "sk_spare_key_00000000", "u1");
    expect(await readSecret(VAPI, "apiKey")).toBe(API_KEY);
    expect(await readSecret(spare, "apiKey")).toBe("sk_spare_key_00000000");
  });

  it("never lets a vendor read a key saved under the same id for another", async () => {
    await saveSecret({ provider: "twilio", id: "sameidaa" }, "apiKey", "twilio_auth_token_9999", "u1");
    expect(await readSecret({ provider: "vapi", id: "sameidaa" }, "apiKey")).toBeNull();
  });

  it("removing one provider's key leaves the others alone", async () => {
    await saveSecret(TWILIO, "apiKey", "twilio_auth_token_9999", "u1");
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    await clearSecret(VAPI, "apiKey");
    expect(await readSecret(TWILIO, "apiKey")).toBe("twilio_auth_token_9999");
  });
});

describe("reading it back", () => {
  it("round-trips the plaintext for the code about to use it", async () => {
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    expect(await readSecret(VAPI, "apiKey")).toBe(API_KEY);
  });

  it("is null when nothing is saved", async () => {
    expect(await readSecret(VAPI, "apiKey")).toBeNull();
  });

  it("is null, not a crash, when the encryption key has changed since it was saved", async () => {
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    vi.stubEnv("DATA_ENCRYPTION_KEY", KEY_B);
    expect(await readSecret(VAPI, "apiKey")).toBeNull();
  });

  it("is null, not a crash, for a row that has been tampered with", async () => {
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    const row = store.rows.get("voice_agent.secret.vapi.vapiaaaa.api_key") as { enc: string };
    store.rows.set("voice_agent.secret.vapi.vapiaaaa.api_key", { ...row, enc: "AAAA" + row.enc.slice(4) });
    expect(await readSecret(VAPI, "apiKey")).toBeNull();
  });

  it("ignores a row that is not shaped like one of ours", async () => {
    store.rows.set("voice_agent.secret.vapi.vapiaaaa.api_key", { enc: 5 });
    expect(await readSecret(VAPI, "apiKey")).toBeNull();
  });
});

describe("what the panel is allowed to learn", () => {
  it("is only: is it set, the last four characters, and when", async () => {
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    const meta = await getSecretsMeta(VAPI);
    expect(meta.apiKey).toEqual({
      set: true,
      last4: "1234",
      updatedAt: expect.any(String),
    });
    expect(meta.webhookSecret).toEqual({ set: false, last4: null, updatedAt: null });
    // Nothing in the whole object resembles the secret or its ciphertext.
    const text = JSON.stringify(meta);
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain((store.rows.get("voice_agent.secret.vapi.vapiaaaa.api_key") as { enc: string }).enc);
  });
});

describe("removing", () => {
  it("deletes only the named secret", async () => {
    await saveSecret(VAPI, "apiKey", API_KEY, "u1");
    await saveSecret(VAPI, "webhookSecret", "whsec_other_secret_99", "u1");
    await clearSecret(VAPI, "apiKey");
    expect(await readSecret(VAPI, "apiKey")).toBeNull();
    expect(await readSecret(VAPI, "webhookSecret")).toBe("whsec_other_secret_99");
  });
});

describe("encryptionKeyAvailable", () => {
  it("reports whether saving a secret could work at all", () => {
    expect(encryptionKeyAvailable()).toBe(true);
    vi.stubEnv("DATA_ENCRYPTION_KEY", "");
    expect(encryptionKeyAvailable()).toBe(false);
  });
});
