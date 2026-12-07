import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/settings", () => ({ getSettings: vi.fn() }));
vi.mock("./secrets", () => ({
  encryptionKeyAvailable: vi.fn(() => true),
  getSecretsMeta: vi.fn(),
}));

import { buildVoiceConfig, computeReadiness, describeConnections, phoneLineOf } from "./config";
import { callingOrder, type VoiceConnection, voiceConnectionsSchema } from "./connections";
import { VOICE_DEFAULTS } from "./constants";
import { missingPieces, PROVIDER_INFO } from "./provider-info";
import type { SecretsMeta } from "./secrets";

const meta = (set: boolean) => ({ set, last4: set ? "1234" : null, updatedAt: null });
const keys = (apiKey = true, webhookSecret = true): SecretsMeta => ({
  apiKey: meta(apiKey),
  webhookSecret: meta(webhookSecret),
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

describe("buildVoiceConfig", () => {
  it("is off, cautious and technicians-only when nothing has been set", () => {
    const c = buildVoiceConfig({});
    expect(c.enabled).toBe(false);
    expect(c.callOnAssignment).toBe(false);
    expect(c.callOnOverdue).toBe(false);
    expect(c.callRoles).toEqual(["Technician"]);
    expect(c.windowStartHour).toBe(VOICE_DEFAULTS.windowStartHour);
    expect(c.workingDaysOnly).toBe(true);
    expect(c.dailyCap).toBe(VOICE_DEFAULTS.dailyCap);
    expect(c.timeZone).toBe("UTC");
    expect(c.workingDays).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri"]);
  });

  it("reads what was saved, including the business-hours time zone and working days", () => {
    const c = buildVoiceConfig({
      "voice_agent.enabled": true,
      "voice_agent.call_on_assignment": true,
      "voice_agent.daily_cap": 5,
      "voice_agent.connections": [conn("vapiaaaa", "vapi")],
      "business_hours.timezone": "America/Toronto",
      "business_hours.working_days": ["Mon", "Tue"],
    });
    expect(c.enabled).toBe(true);
    expect(c.callOnAssignment).toBe(true);
    expect(c.dailyCap).toBe(5);
    expect(c.connections).toEqual([conn("vapiaaaa", "vapi")]);
    expect(c.timeZone).toBe("America/Toronto");
    expect(c.workingDays).toEqual(["Mon", "Tue"]);
  });

  it("falls back to the cautious default for a value that is not valid, never to something looser", () => {
    const c = buildVoiceConfig({
      "voice_agent.enabled": "yes", // not a boolean
      "voice_agent.daily_cap": -3,
      "voice_agent.window_start_hour": 99,
      "voice_agent.connections": [{ ...conn("vapiaaaa", "vapi"), provider: "some-other-provider" }],
    });
    expect(c.enabled).toBe(false);
    expect(c.dailyCap).toBe(VOICE_DEFAULTS.dailyCap);
    expect(c.windowStartHour).toBe(VOICE_DEFAULTS.windowStartHour);
    expect(c.connections).toEqual([]);
  });
});

describe("a connection list", () => {
  it("rejects a number without a country code, a blank name and a repeated id", () => {
    for (const bad of [
      [conn("vapiaaaa", "vapi", { fromNumber: "4165550123" })],
      [conn("vapiaaaa", "vapi", { name: "  " })],
      [conn("vapiaaaa", "vapi"), conn("vapiaaaa", "retell")],
      Array.from({ length: 11 }, (_, i) => conn(`vapiaa${i}0`, "vapi")),
    ]) {
      expect(voiceConnectionsSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("is tried agents first, in their order, then phone lines", () => {
    const list = [conn("linezzzz", "twilio"), conn("bbbbbbbb", "retell"), conn("aaaaaaaa", "vapi")];
    expect(callingOrder(list).map((c) => c.id)).toEqual(["bbbbbbbb", "aaaaaaaa", "linezzzz"]);
  });
});

describe("what each connection still needs", () => {
  it("counts only a complete Twilio connection as a phone line, switched on or not", () => {
    const pair = [conn("ultraaaa", "ultravox"), conn("linezzzz", "twilio", { enabled: false })];
    const complete = describeConnections(pair, [keys(), keys()]);
    expect(complete.map((c) => c.missing)).toEqual([[], []]);
    expect(phoneLineOf(complete)?.id).toBe("linezzzz");

    const noToken = describeConnections(pair, [keys(), keys(false)]);
    expect(noToken[0].missing).toEqual(["phoneLine"]);
    expect(phoneLineOf(noToken)).toBeUndefined();
  });

  it("is ready only with the encryption key and one switched-on, complete connection", () => {
    const states = describeConnections(
      [conn("offaaaaa", "vapi", { enabled: false }), conn("nokeyaaa", "vapi")],
      [keys(), keys(false)],
    );
    expect(computeReadiness(states, true)).toEqual({ ready: false, missing: ["connection"] });
    const good = describeConnections([conn("vapiaaaa", "vapi")], [keys()]);
    expect(computeReadiness(good, true)).toEqual({ ready: true, missing: [] });
    expect(computeReadiness(good, false)).toEqual({ ready: false, missing: ["encryptionKey"] });
  });
});

describe("missingPieces per provider", () => {
  const nothing = {
    apiKey: false,
    webhookSecret: false,
    agentId: "",
    phoneNumberId: "",
    fromNumberValid: false,
    phoneLine: false,
  };
  const everything = {
    apiKey: true,
    webhookSecret: true,
    agentId: "agent_1",
    phoneNumberId: "pn_1",
    fromNumberValid: true,
    phoneLine: true,
  };

  it.each([
    ["twilio", ["apiKey", "agentId", "fromNumber"]],
    ["vapi", ["apiKey", "agentId", "phoneNumberId", "webhookSecret"]],
    ["retell", ["apiKey", "agentId", "fromNumber"]],
    ["elevenlabs", ["apiKey", "agentId", "phoneNumberId", "webhookSecret"]],
    ["ultravox", ["apiKey", "webhookSecret", "phoneLine"]],
    ["bland", ["apiKey", "webhookSecret"]],
    ["simulated", ["webhookSecret"]],
  ] as const)("%s needs exactly its own pieces", (provider, expected) => {
    expect(missingPieces(provider, nothing)).toEqual(expected);
    expect(missingPieces(provider, everything)).toEqual([]);
  });

  it("counts a blank id as missing", () => {
    expect(missingPieces("vapi", { ...everything, agentId: "   " })).toEqual(["agentId"]);
    expect(missingPieces("vapi", { ...everything, phoneNumberId: " " })).toEqual(["phoneNumberId"]);
  });

  it("every required field, and the secret results are verified with, has an input in the panel", () => {
    for (const [id, info] of Object.entries(PROVIDER_INFO)) {
      for (const [field, required] of Object.entries(info.needs)) {
        if (required && field !== "phoneLine") expect(info.fields, `${id}.${field}`).toHaveProperty(field);
      }
      expect(info.needs[info.verifiesWith], `${id} verifiesWith`).toBe(true);
    }
  });

  it("only Twilio is a phone line", () => {
    const lines = Object.entries(PROVIDER_INFO).filter(([, i]) => i.kind === "phone").map(([id]) => id);
    expect(lines).toEqual(["twilio"]);
  });
});
