import { describe, expect, it } from "vitest";
import { getVoiceProvider } from "./index";
import { SIGNATURE_HEADER, signSimulatedBody, simulatedProvider } from "./simulated";

const SECRET = "whsec_test_secret_123";
const URL = "https://app.test/api/voice/webhook";
const body = JSON.stringify({ providerCallId: "sim_1", outcome: "completed", summary: "Fixed it." });
const headers = (v?: string) => new Headers(v === undefined ? {} : { [SIGNATURE_HEADER]: v });

describe("simulated provider", () => {
  it("places no real call, but hands back a unique id", async () => {
    const input = {
      callId: "c1",
      to: "+14165550123",
      from: "",
      agentId: "",
      phoneNumberId: "",
      webhookSecret: null,
      apiKey: null,
      phoneLine: null,
      maxSeconds: 300,
      context: { reason: "test" as const, calleeName: "Sam", webhookUrl: "https://app.test/api/voice/webhook" },
    };
    const a = await simulatedProvider.placeCall(input);
    const b = await simulatedProvider.placeCall(input);
    expect(a.providerCallId).toMatch(/^sim_/);
    expect(a.providerCallId).not.toBe(b.providerCallId);
  });

  it("is what the registry returns for its id", () => {
    expect(getVoiceProvider("simulated")).toBe(simulatedProvider);
  });
});

describe("simulated webhook signature", () => {
  it("accepts a body signed with the shared secret, bare or with a sha256= prefix", () => {
    const sig = signSimulatedBody(body, SECRET);
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers(sig), secret: SECRET, url: URL })).toBe(true);
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers(`sha256=${sig}`), secret: SECRET, url: URL })).toBe(true);
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers(sig.toUpperCase()), secret: SECRET, url: URL })).toBe(true);
  });

  it("rejects a wrong secret, a tampered body, a missing header, and garbage", () => {
    const sig = signSimulatedBody(body, SECRET);
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers(sig), secret: "other_secret_456", url: URL })).toBe(false);
    expect(simulatedProvider.verifyWebhook({ rawBody: body + " ", headers: headers(sig), secret: SECRET, url: URL })).toBe(false);
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers(), secret: SECRET, url: URL })).toBe(false);
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers("nope"), secret: SECRET, url: URL })).toBe(false);
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers(""), secret: SECRET, url: URL })).toBe(false);
  });

  it("fails closed when there is no secret to check against", () => {
    const sig = signSimulatedBody(body, "");
    expect(simulatedProvider.verifyWebhook({ rawBody: body, headers: headers(sig), secret: "", url: URL })).toBe(false);
  });
});

describe("simulated webhook payload", () => {
  it("turns a result into our shape", () => {
    expect(
      simulatedProvider.parseWebhook(
        JSON.stringify({
          providerCallId: "sim_1",
          outcome: "completed",
          summary: "Replaced the cable.",
          transcript: "Tech: replaced it.",
          durationSeconds: 61.4,
        }),
      ),
    ).toEqual({
      providerCallId: "sim_1",
      outcome: "completed",
      summary: "Replaced the cable.",
      transcript: "Tech: replaced it.",
      durationSeconds: 61,
    });
  });

  it("understands no-answer and failed, with a reason", () => {
    expect(simulatedProvider.parseWebhook(JSON.stringify({ providerCallId: "s", outcome: "no_answer" }))).toEqual({
      providerCallId: "s",
      outcome: "no_answer",
    });
    expect(
      simulatedProvider.parseWebhook(JSON.stringify({ providerCallId: "s", outcome: "failed", error: "busy" })),
    ).toEqual({ providerCallId: "s", outcome: "failed", error: "busy" });
  });

  it("returns null for anything it cannot make sense of", () => {
    for (const raw of [
      "not json",
      "null",
      "[]",
      JSON.stringify({ outcome: "completed" }), // no id
      JSON.stringify({ providerCallId: "", outcome: "completed" }),
      JSON.stringify({ providerCallId: "s", outcome: "exploded" }),
    ]) {
      expect(simulatedProvider.parseWebhook(raw), raw).toBeNull();
    }
  });

  it("ignores a duration that is not a number, and never goes negative", () => {
    const a = simulatedProvider.parseWebhook(JSON.stringify({ providerCallId: "s", outcome: "completed", durationSeconds: "9" }));
    expect(a?.durationSeconds).toBeUndefined();
    const b = simulatedProvider.parseWebhook(JSON.stringify({ providerCallId: "s", outcome: "completed", durationSeconds: -5 }));
    expect(b?.durationSeconds).toBe(0);
  });
});
