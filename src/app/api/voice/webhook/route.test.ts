import { beforeEach, describe, expect, it, vi } from "vitest";

// The route is thin glue; what matters is the ORDER: prove who is calling,
// then rate-limit, then apply. Everything is faked — no database, no provider.

vi.mock("server-only", () => ({}));

const s = vi.hoisted(() => ({
  auth: vi.fn(),
  apply: vi.fn(),
  limit: vi.fn(),
}));

vi.mock("@/lib/voice/handle-webhook", () => ({
  authenticateVoiceWebhook: s.auth,
  applyVoiceWebhookEvent: s.apply,
}));
vi.mock("@/lib/ratelimit", () => ({ checkRateLimit: s.limit }));

import { POST } from "./route";

const request = (body = "{}") =>
  new Request("https://app.test/api/voice/webhook", {
    method: "POST",
    body,
    headers: { "x-forwarded-for": "203.0.113.9" },
  }) as never;

const event = { providerCallId: "sim_1", outcome: "completed" };

beforeEach(() => {
  // The address vendors were given, whatever the request URL looks like here.
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://public.test");
  s.auth.mockReset().mockResolvedValue({ ok: true, providerId: "simulated", event });
  s.apply.mockReset().mockResolvedValue({ status: 200, body: "OK" });
  s.limit.mockReset().mockResolvedValue({ allowed: true, reset: Date.now() + 1000 });
});

describe("POST /api/voice/webhook", () => {
  it("passes the raw body and headers to authentication, then applies a verified event", async () => {
    const res = await POST(request('{"a":1}'));

    expect(s.auth).toHaveBeenCalledWith(
      '{"a":1}',
      expect.any(Headers),
      "https://public.test/api/voice/webhook",
    );
    expect(s.apply).toHaveBeenCalledWith("simulated", event);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("turns away an unauthenticated request WITHOUT touching the rate limit or applying anything", async () => {
    s.auth.mockResolvedValue({ ok: false, status: 401, body: "Unauthorized" });

    const res = await POST(request());

    expect(res.status).toBe(401);
    // Junk requests must not be able to use up the budget real results need.
    expect(s.limit).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
  });

  it("relays 503 (no secret saved yet) and the 200 'Ignored' for an unintelligible payload", async () => {
    s.auth.mockResolvedValueOnce({ ok: false, status: 503, body: "Webhook not configured" });
    expect((await POST(request())).status).toBe(503);
    s.auth.mockResolvedValueOnce({ ok: false, status: 200, body: "Ignored" });
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("Ignored");
    expect(s.apply).not.toHaveBeenCalled();
  });

  it("answers 429 with Retry-After when an authenticated caller floods it, and applies nothing", async () => {
    s.limit.mockResolvedValue({ allowed: false, reset: Date.now() + 30_000 });

    const res = await POST(request());

    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(s.apply).not.toHaveBeenCalled();
  });

  it("answers Twilio in TwiML, so the person on the line is not told there was an error", async () => {
    s.auth.mockResolvedValue({ ok: true, providerId: "twilio", event });
    const res = await POST(request());
    expect(res.headers.get("content-type")).toBe("text/xml");
    expect(await res.text()).toContain("<Response>");

    s.auth.mockResolvedValue({ ok: false, status: 200, body: "Ignored", providerId: "twilio" });
    expect((await POST(request())).headers.get("content-type")).toBe("text/xml");
  });

  it("does not turn a refusal into TwiML", async () => {
    s.auth.mockResolvedValue({ ok: false, status: 401, body: "Unauthorized", providerId: "twilio" });
    const res = await POST(request());
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Unauthorized");
  });

  it("rate-limits by the caller's address, in its own bucket", async () => {
    await POST(request());
    expect(s.limit).toHaveBeenCalledWith("inboundEmail", "voice:ip:203.0.113.9");
  });
});
