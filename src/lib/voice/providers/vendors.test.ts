import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The six real vendors: what we send them, whose results we believe, and how
// their words become ours. `fetch` is faked — nothing here reaches a vendor or
// rings a phone. The request and payload shapes come from each vendor's own
// documentation; none has been run against a live account.

import { getVoiceProvider } from "./index";
import { AmbiguousCallError } from "./shared";
import type { PlaceCallInput } from "./types";

const URL_ = "https://app.test/api/voice/webhook";
const SECRET = "shared_secret_value_1234";
const SID = `AC${"a1".repeat(16)}`;
const NOW = new Date("2026-12-08T10:00:00Z");

const input = (over: Partial<PlaceCallInput> = {}): PlaceCallInput => ({
  callId: "call-1",
  to: "+923001234567",
  from: "+14165550100",
  agentId: "agent_1",
  phoneNumberId: "pn_1",
  apiKey: "api_key_value_5678",
  webhookSecret: SECRET,
  maxSeconds: 300,
  phoneLine: null,
  context: {
    reason: "new_assignment",
    calleeName: "Sam Tech",
    ticketNumber: "AX-0042",
    ticketSubject: 'Printer <offline> & "stuck"',
    webhookUrl: URL_,
  },
  ...over,
});

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));
const sent = () => {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
  return { url, headers: init.headers, body: init.body as string, init };
};
const sentJson = () => JSON.parse(sent().body) as Record<string, unknown>;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const verify = (id: Parameters<typeof getVoiceProvider>[0], rawBody: string, headers: Record<string, string>, secret = SECRET) =>
  getVoiceProvider(id).verifyWebhook({ rawBody, headers: new Headers(headers), secret, url: URL_ });
const parse = (id: Parameters<typeof getVoiceProvider>[0], body: unknown) =>
  getVoiceProvider(id).parseWebhook(typeof body === "string" ? body : JSON.stringify(body));

describe.each(["twilio", "vapi", "retell", "elevenlabs", "bland"] as const)("%s — in common", (id) => {
  const ok = { sid: "x1", id: "x1", call_id: "x1", conversation_id: "x1" };
  const forId = () => input(id === "twilio" ? { agentId: SID } : {});

  it("returns the vendor's call id, and never follows a redirect with our key", async () => {
    answer(ok, 201);
    expect(await getVoiceProvider(id).placeCall(forId())).toEqual({ providerCallId: "x1" });
    expect(sent().url).toMatch(/^https:\/\//);
    expect(sent().init.redirect).toBe("error");
  });

  it("fails loudly with the vendor's reason when refused", async () => {
    answer({ message: "Number not allowed" }, 400);
    await expect(getVoiceProvider(id).placeCall(forId())).rejects.toThrow(/400.*Number not allowed/);
  });

  it("fails when accepted without a call id, rather than recording a call it cannot match", async () => {
    answer({});
    await expect(getVoiceProvider(id).placeCall(forId())).rejects.toThrow(/no call id/);
  });

  it("says a timeout is ambiguous (do not try another) and a refusal is not", async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error("slow"), { name: "TimeoutError" }));
    await expect(getVoiceProvider(id).placeCall(forId())).rejects.toBeInstanceOf(AmbiguousCallError);
    answer({ message: "bad key" }, 401);
    const refused = await getVoiceProvider(id).placeCall(forId()).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Error);
    expect(refused).not.toBeInstanceOf(AmbiguousCallError);
    // Nothing was reached at all: safe to try the next one.
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const unreachable = await getVoiceProvider(id).placeCall(forId()).catch((e: unknown) => e);
    expect(unreachable).not.toBeInstanceOf(AmbiguousCallError);
  });

  it("does not dial without its key", async () => {
    await expect(getVoiceProvider(id).placeCall({ ...forId(), apiKey: null })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("believes nobody who sends no proof, and ignores nonsense", () => {
    expect(verify(id, "{}", {})).toBe(false);
    expect(parse(id, "not json")).toBeNull();
    expect(parse(id, {})).toBeNull();
  });
});

describe("twilio", () => {
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  // Twilio's documented scheme: HMAC-SHA1 over the URL then each sorted key+value.
  const sign = (params: Record<string, string>, token = SECRET, url = URL_) =>
    createHmac("sha1", token)
      .update(url + Object.keys(params).sort().map((k) => k + params[k]).join(""))
      .digest("base64");

  it("calls the account's endpoint with a script that asks for a key press", async () => {
    answer({ sid: "CA1" }, 201);
    await getVoiceProvider("twilio").placeCall(input({ agentId: SID }));
    const { url, headers, body } = sent();
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Calls.json`);
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:api_key_value_5678`).toString("base64")}`);
    const p = new URLSearchParams(body);
    expect(p.get("To")).toBe("+923001234567");
    expect(p.get("From")).toBe("+14165550100");
    expect(p.get("TimeLimit")).toBe("300");
    expect(p.get("StatusCallback")).toBe(URL_);
    const twiml = p.get("Twiml")!;
    expect(twiml).toContain("AX-0042");
    expect(twiml).toContain("Press 1 to acknowledge");
    // A ticket subject is user input going into XML.
    expect(twiml).toContain("&lt;offline&gt; &amp; &quot;stuck&quot;");
    expect(twiml).not.toContain("<offline>");
  });

  it("refuses an Account SID that could steer the request path", async () => {
    await expect(getVoiceProvider("twilio").placeCall(input({ agentId: "AC1/../x" }))).rejects.toThrow(/Account SID/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts only a request signed with the Auth Token for this address", () => {
    const params = { CallSid: "CA1", CallStatus: "completed" };
    const raw = form(params);
    expect(verify("twilio", raw, { "x-twilio-signature": sign(params) })).toBe(true);
    expect(verify("twilio", raw, { "x-twilio-signature": sign(params, "another_token") })).toBe(false);
    expect(verify("twilio", raw, { "x-twilio-signature": sign(params, SECRET, "https://evil.test/x") })).toBe(false);
    expect(verify("twilio", form({ ...params, CallStatus: "busy" }), { "x-twilio-signature": sign(params) })).toBe(false);
  });

  it("records whether the call was acknowledged, unanswered or failed", () => {
    expect(parse("twilio", form({ CallSid: "CA1", Digits: "1" }))).toMatchObject({
      outcome: "completed",
      summary: "Acknowledged the call by pressing 1.",
    });
    expect(parse("twilio", form({ CallSid: "CA1", Digits: "9" }))?.summary).toContain("did not press 1");
    expect(parse("twilio", form({ CallSid: "CA1", CallStatus: "completed", CallDuration: "21" }))).toMatchObject({
      outcome: "completed",
      durationSeconds: 21,
    });
    for (const s of ["busy", "no-answer"]) {
      expect(parse("twilio", form({ CallSid: "CA1", CallStatus: s }))?.outcome).toBe("no_answer");
    }
    expect(parse("twilio", form({ CallSid: "CA1", CallStatus: "failed" }))?.outcome).toBe("failed");
    expect(parse("twilio", form({ CallSid: "CA1", CallStatus: "ringing" }))).toBeNull();
  });
});

describe("vapi", () => {
  it("sends the assistant, the number, the limit, and where and how to report back", async () => {
    answer({ id: "v1" }, 201);
    await getVoiceProvider("vapi").placeCall(input());
    expect(sent().url).toBe("https://api.vapi.ai/call");
    expect(sent().headers.Authorization).toBe("Bearer api_key_value_5678");
    expect(sentJson()).toMatchObject({
      assistantId: "agent_1",
      phoneNumberId: "pn_1",
      customer: { number: "+923001234567" },
      assistantOverrides: {
        maxDurationSeconds: 300,
        server: { url: URL_, headers: { "X-Vapi-Secret": SECRET } },
        variableValues: { ticket_number: "AX-0042", callee_name: "Sam Tech" },
      },
    });
  });

  it("accepts the shared secret, as the header or a bearer token, and nothing else", () => {
    expect(verify("vapi", "{}", { "x-vapi-secret": SECRET })).toBe(true);
    expect(verify("vapi", "{}", { authorization: `Bearer ${SECRET}` })).toBe(true);
    expect(verify("vapi", "{}", { "x-vapi-secret": "wrong" })).toBe(false);
    expect(verify("vapi", "{}", { "x-vapi-secret": "" }, "")).toBe(false);
  });

  const report = (endedReason: string, over: object = {}) => ({
    message: { type: "end-of-call-report", call: { id: "v1" }, endedReason, ...over },
  });

  it("settles only on the end-of-call report", () => {
    expect(parse("vapi", { message: { type: "status-update", call: { id: "v1" } } })).toBeNull();
    expect(
      parse("vapi", report("customer-ended-call", {
        analysis: { summary: "Will look today." },
        artifact: { transcript: "AI: hi" },
        startedAt: "2026-12-08T09:00:00Z",
        endedAt: "2026-12-08T09:01:05Z",
      })),
    ).toEqual({ providerCallId: "v1", outcome: "completed", summary: "Will look today.", transcript: "AI: hi", durationSeconds: 65 });
  });

  it("tells unanswered from broken", () => {
    for (const r of ["customer-did-not-answer", "customer-busy", "voicemail"]) {
      expect(parse("vapi", report(r))?.outcome, r).toBe("no_answer");
    }
    for (const r of ["twilio-failed-to-connect-call", "call.start.error-get-assistant", "pipeline-error-openai-llm-failed"]) {
      expect(parse("vapi", report(r))?.outcome, r).toBe("failed");
    }
    for (const r of ["assistant-ended-call", "silence-timed-out", "exceeded-max-duration"]) {
      expect(parse("vapi", report(r))?.outcome, r).toBe("completed");
    }
  });
});

describe("retell", () => {
  const sign = (body: string, ts = NOW.getTime(), key = SECRET) =>
    `v=${ts},d=${createHmac("sha256", key).update(body + ts).digest("hex")}`;

  it("sends the numbers, the agent and the ticket details", async () => {
    answer({ call_id: "r1" }, 201);
    await getVoiceProvider("retell").placeCall(input());
    expect(sent().url).toBe("https://api.retellai.com/v2/create-phone-call");
    expect(sentJson()).toMatchObject({
      from_number: "+14165550100",
      to_number: "+923001234567",
      override_agent_id: "agent_1",
      retell_llm_dynamic_variables: { ticket_number: "AX-0042" },
      metadata: { voice_call_id: "call-1" },
    });
  });

  it("checks the signature and refuses an old or altered one", () => {
    const body = '{"event":"call_ended"}';
    expect(verify("retell", body, { "x-retell-signature": sign(body) })).toBe(true);
    expect(verify("retell", body + " ", { "x-retell-signature": sign(body) })).toBe(false);
    expect(verify("retell", body, { "x-retell-signature": sign(body, NOW.getTime(), "other") })).toBe(false);
    expect(verify("retell", body, { "x-retell-signature": sign(body, NOW.getTime() - 6 * 60_000) })).toBe(false);
  });

  const ended = (reason: string, over: object = {}) => ({
    event: "call_ended",
    call: { call_id: "r1", disconnection_reason: reason, ...over },
  });

  it("maps how the call ended", () => {
    expect(parse("retell", { event: "call_analyzed", call: { call_id: "r1" } })).toBeNull();
    expect(parse("retell", ended("user_hangup", { transcript: "Hi", duration_ms: 30_400 }))).toEqual({
      providerCallId: "r1",
      outcome: "completed",
      transcript: "Hi",
      durationSeconds: 30,
    });
    expect(parse("retell", ended("dial_no_answer"))?.outcome).toBe("no_answer");
    expect(parse("retell", ended("voicemail_reached"))?.outcome).toBe("no_answer");
    expect(parse("retell", ended("dial_failed"))?.outcome).toBe("failed");
    expect(parse("retell", ended("error_llm_websocket_open"))?.outcome).toBe("failed");
  });
});

describe("elevenlabs", () => {
  const seconds = Math.floor(NOW.getTime() / 1000);
  const sign = (body: string, t = seconds, key = SECRET) =>
    `t=${t},v0=${createHmac("sha256", key).update(`${t}.${body}`).digest("hex")}`;

  it("sends the agent, its number id and the ticket details with the xi-api-key", async () => {
    answer({ success: true, conversation_id: "e1" });
    await getVoiceProvider("elevenlabs").placeCall(input());
    expect(sent().url).toBe("https://api.elevenlabs.io/v1/convai/twilio/outbound-call");
    expect(sent().headers["xi-api-key"]).toBe("api_key_value_5678");
    expect(sentJson()).toMatchObject({
      agent_id: "agent_1",
      agent_phone_number_id: "pn_1",
      to_number: "+923001234567",
      conversation_initiation_client_data: { dynamic_variables: { ticket_number: "AX-0042" } },
    });
  });

  it("treats success:false as a failure even with a 200", async () => {
    answer({ success: false, message: "No credits" });
    await expect(getVoiceProvider("elevenlabs").placeCall(input())).rejects.toThrow(/No credits/);
  });

  it("checks the signature and refuses an old or altered one", () => {
    const body = '{"type":"post_call_transcription"}';
    expect(verify("elevenlabs", body, { "elevenlabs-signature": sign(body) })).toBe(true);
    expect(verify("elevenlabs", body + " ", { "elevenlabs-signature": sign(body) })).toBe(false);
    expect(verify("elevenlabs", body, { "elevenlabs-signature": sign(body, seconds, "other") })).toBe(false);
    expect(verify("elevenlabs", body, { "elevenlabs-signature": sign(body, seconds - 31 * 60) })).toBe(false);
  });

  it("reads the summary and transcript, or why it never connected", () => {
    expect(
      parse("elevenlabs", {
        type: "post_call_transcription",
        data: {
          conversation_id: "e1",
          analysis: { transcript_summary: "On it." },
          transcript: [{ role: "agent", message: "Hi" }, { role: "user", message: "On it" }],
          metadata: { call_duration_secs: 12 },
        },
      }),
    ).toEqual({ providerCallId: "e1", outcome: "completed", summary: "On it.", transcript: "agent: Hi\nuser: On it", durationSeconds: 12 });
    const failure = (failure_reason: string) => ({ type: "call_initiation_failure", data: { conversation_id: "e1", failure_reason } });
    expect(parse("elevenlabs", failure("busy"))?.outcome).toBe("no_answer");
    expect(parse("elevenlabs", failure("unknown"))?.outcome).toBe("failed");
    expect(parse("elevenlabs", { type: "post_call_audio", data: { conversation_id: "e1" } })).toBeNull();
  });
});

describe("bland", () => {
  const sign = (body: string, key = SECRET) => createHmac("sha256", key).update(body).digest("hex");

  it("uses a built-in script without an Agent ID, and the agent when there is one", async () => {
    answer({ status: "success", call_id: "b1" });
    await getVoiceProvider("bland").placeCall(input({ agentId: "", from: "" }));
    const scripted = sentJson();
    expect(scripted.task).toContain("AX-0042");
    expect(scripted).not.toHaveProperty("agent_id");
    expect(scripted).not.toHaveProperty("from");
    expect(scripted).toMatchObject({ phone_number: "+923001234567", webhook: URL_, max_duration: 5, record: false });

    fetchMock.mockReset();
    answer({ status: "success", call_id: "b2" });
    await getVoiceProvider("bland").placeCall(input({ agentId: "ag_9" }));
    expect(sentJson()).toMatchObject({ agent_id: "ag_9", from: "+14165550100" });
    expect(sentJson()).not.toHaveProperty("task");
  });

  it("accepts a signature over the raw body or the re-serialised JSON", () => {
    const raw = '{ "call_id": "b1" }';
    expect(verify("bland", raw, { "x-webhook-signature": sign(raw) })).toBe(true);
    expect(verify("bland", raw, { "x-webhook-signature": sign('{"call_id":"b1"}') })).toBe(true);
    expect(verify("bland", raw, { "x-webhook-signature": sign(raw, "other") })).toBe(false);
  });

  it("does not mistake an answering machine for a person", () => {
    const done = (over: object) => ({ call_id: "b1", status: "completed", ...over });
    expect(parse("bland", done({ answered_by: "voicemail" }))?.outcome).toBe("no_answer");
    expect(parse("bland", done({ answered_by: "human", summary: "Ok", corrected_duration: "11" }))).toMatchObject({
      outcome: "completed",
      summary: "Ok",
      durationSeconds: 11,
    });
    expect(parse("bland", { call_id: "b1", status: "busy" })?.outcome).toBe("no_answer");
    expect(parse("bland", { call_id: "b1", status: "failed", error_message: "Call failed." })).toMatchObject({
      outcome: "failed",
      error: "Bland: Call failed.",
    });
  });
});

describe("ultravox", () => {
  const line = { accountSid: SID, authToken: "twilio_token_value", from: "+14165550100" };
  const withLine = (over: Partial<PlaceCallInput> = {}) => input({ phoneLine: line, ...over });
  const reply = (body: unknown, status = 201) => new Response(JSON.stringify(body), { status });

  it("prepares the agent, then has Twilio ring and connect to it", async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ callId: "u1", joinUrl: "wss://voice.test/j?a=1&b=2" }))
      .mockResolvedValueOnce(reply({ sid: "CA1" }));
    expect(await getVoiceProvider("ultravox").placeCall(withLine())).toEqual({ providerCallId: "u1" });

    const [first, second] = fetchMock.mock.calls as [string, { headers: Record<string, string>; body: string }][];
    expect(first[0]).toBe("https://api.ultravox.ai/api/calls");
    expect(first[1].headers["X-API-Key"]).toBe("api_key_value_5678");
    expect(JSON.parse(first[1].body)).toMatchObject({
      medium: { twilio: {} },
      maxDuration: "300s",
      callbacks: { ended: { url: URL_, secrets: [SECRET] } },
    });
    // Each company gets only its own key.
    expect(JSON.stringify(first)).not.toContain("twilio_token_value");
    expect(second[1].headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:twilio_token_value`).toString("base64")}`);
    expect(new URLSearchParams(second[1].body).get("Twiml")).toBe(
      '<Response><Connect><Stream url="wss://voice.test/j?a=1&amp;b=2"/></Connect></Response>',
    );
  });

  it("rings nobody without a Twilio line or when Ultravox refuses, and says it is safe to move on", async () => {
    await expect(getVoiceProvider("ultravox").placeCall(input())).rejects.toThrow(/Twilio line/);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockRejectedValue(Object.assign(new Error("slow"), { name: "TimeoutError" }));
    const err = await getVoiceProvider("ultravox").placeCall(withLine()).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(AmbiguousCallError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("checks the signature and refuses an old or altered one", () => {
    const body = '{"event":"call.ended"}';
    const headers = (time: Date, key = SECRET, signed = body) => ({
      "x-ultravox-webhook-timestamp": time.toISOString(),
      "x-ultravox-webhook-signature": `junk,${createHmac("sha256", key).update(signed + time.toISOString()).digest("hex")}`,
    });
    expect(verify("ultravox", body, headers(NOW))).toBe(true);
    expect(verify("ultravox", body + " ", headers(NOW))).toBe(false);
    expect(verify("ultravox", body, headers(NOW, "other"))).toBe(false);
    expect(verify("ultravox", body, headers(new Date(NOW.getTime() - 6 * 60_000)))).toBe(false);
    expect(verify("ultravox", body, {})).toBe(false);
  });

  it("maps how the call ended", () => {
    const ended = (endReason: string, over: object = {}) => ({ event: "call.ended", call: { callId: "u1", endReason, ...over } });
    expect(parse("ultravox", ended("unjoined"))?.outcome).toBe("no_answer");
    expect(parse("ultravox", ended("system_error"))?.outcome).toBe("failed");
    expect(
      parse("ultravox", ended("agent_hangup", { shortSummary: "Acknowledged.", joined: "2026-12-08T10:00:00Z", ended: "2026-12-08T10:00:40Z" })),
    ).toEqual({ providerCallId: "u1", outcome: "completed", summary: "Acknowledged.", durationSeconds: 40 });
    expect(parse("ultravox", { event: "call.started", call: { callId: "u1" } })).toBeNull();
  });
});
