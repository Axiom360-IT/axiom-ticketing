import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { VoiceAgentPanel as PanelData, VoiceConnectionView } from "@/app/actions/voice-agent";
import messages from "@/messages/en.json";
import { VOICE_DEFAULTS, VOICE_PROVIDER_IDS, type VoiceProviderId } from "@/lib/voice/constants";
import { PROVIDER_INFO } from "@/lib/voice/provider-info";
import { VoiceAgentPanel } from "./voice-agent-panel";

// Renders the real panel to HTML: the two sections, the right inputs for each
// provider, every text key present, and no secret on screen. The server
// actions are faked.

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/app/actions/voice-agent", () => ({
  moveVoiceConnection: vi.fn(),
  removeVoiceConnection: vi.fn(),
  saveVoiceAgentSettings: vi.fn(),
  saveVoiceConnection: vi.fn(),
  sendVoiceTestCall: vi.fn(),
}));
vi.mock("@/components/shared/use-reauth-gate", () => ({
  useReauthGate: () => ({ runWithReauth: vi.fn(), gate: null }),
}));

const none = { set: false, last4: null, updatedAt: null };

function connection(provider: VoiceProviderId, over: Partial<VoiceConnectionView> = {}): VoiceConnectionView {
  const id = `${provider}000000000`.slice(0, 12);
  return {
    id,
    provider,
    name: `My ${provider}`,
    enabled: true,
    agentId: "",
    phoneNumberId: "",
    fromNumber: "",
    secrets: { apiKey: none, webhookSecret: none },
    missing: [],
    webhookUrl: `https://app.test/api/voice/webhook?c=${id}`,
    ...over,
  };
}

function panel(over: Partial<PanelData> = {}): PanelData {
  const { enabled, callRoles, callOnAssignment, callOnOverdue, ...rest } = VOICE_DEFAULTS;
  return {
    values: {
      enabled,
      callOnAssignment,
      callOnOverdue,
      callRoles: [...callRoles],
      windowStartHour: rest.windowStartHour,
      windowEndHour: rest.windowEndHour,
      workingDaysOnly: rest.workingDaysOnly,
      dailyCap: rest.dailyCap,
      cooldownMinutes: rest.cooldownMinutes,
      maxCallSeconds: rest.maxCallSeconds,
    },
    timeZone: "UTC",
    connections: [],
    readiness: { ready: false, missing: ["encryptionKey", "connection"] },
    encryptionKeyOk: true,
    roleNames: ["Technician"],
    callsLast24h: 0,
    recent: [],
    canUpdate: true,
    yourPhoneLast4: "0123",
    ...over,
  };
}

function render(data: PanelData): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="UTC"
      onError={(e) => {
        throw e;
      }}
    >
      <VoiceAgentPanel panel={data} />
    </NextIntlClientProvider>,
  );
}

describe("VoiceAgentPanel", () => {
  it("keeps Twilio in its own section, not among the voice agents", () => {
    const html = render(panel());
    const agents = html.indexOf("AI voice agents");
    const line = html.indexOf("Phone line (Twilio)");
    expect(agents).toBeGreaterThan(-1);
    expect(line).toBeGreaterThan(agents);
    const picker = html.slice(agents, line);
    for (const id of VOICE_PROVIDER_IDS) {
      expect(picker.includes(`value="${id}"`), id).toBe(PROVIDER_INFO[id].kind === "agent");
    }
    expect(html).toContain("Add Twilio line");
  });

  it.each(VOICE_PROVIDER_IDS)("shows exactly the inputs a %s connection uses", (provider) => {
    const c = connection(provider);
    const html = render(panel({ connections: [c] }));
    for (const name of ["apiKey", "agentId", "phoneNumberId", "fromNumber", "webhookSecret"] as const) {
      expect(html.includes(`id="va-${c.id}-${name}"`), `${provider}.${name}`).toBe(
        name in PROVIDER_INFO[provider].fields,
      );
    }
    expect(html).toContain(c.webhookUrl);
  });

  it("lists two connections of one provider separately, with order buttons", () => {
    const html = render(
      panel({
        connections: [
          connection("vapi", { id: "vapiaaaa", name: "Vapi main" }),
          connection("vapi", { id: "vapibbbb", name: "Vapi spare" }),
        ],
      }),
    );
    expect(html).toContain("Vapi main");
    expect(html).toContain("Vapi spare");
    expect(html).toContain("Try Vapi spare earlier");
  });

  it("says what an incomplete connection still needs, and warns when practice is first", () => {
    const html = render(panel({ connections: [connection("ultravox", { missing: ["apiKey", "phoneLine"] })] }));
    expect(html).toContain("Still needs: API key, a complete Twilio line");
    expect(render(panel({ connections: [connection("simulated")] }))).toContain("nobody will actually be phoned");
  });

  it("explains how to set the server encryption key, opened when it is missing", () => {
    const missing = render(panel({ encryptionKeyOk: false }));
    expect(missing).toContain("DATA_ENCRYPTION_KEY");
    expect(missing).toContain("openssl rand -base64 32");
    expect(missing).toMatch(/<details open="" class="text-sm/);
    expect(render(panel())).not.toMatch(/<details open="" class="text-sm/);
  });

  it("shows only that a key is saved and how it ends", () => {
    const c = connection("vapi", {
      secrets: { apiKey: { set: true, last4: "9999", updatedAt: "2026-12-08T00:00:00.000Z" }, webhookSecret: none },
    });
    const html = render(panel({ connections: [c] }));
    expect(html).toContain("••••9999");
    expect(html).toContain("Leave blank to keep the saved one");
    expect(html).toMatch(new RegExp(`id="va-${c.id}-apiKey"[^>]*type="password"`));
  });

  it("shows which connection took a call and what refused first", () => {
    const html = render(
      panel({
        recent: [
          {
            id: "c1",
            createdAt: "2026-12-08T10:00:00.000Z",
            reason: "overdue",
            status: "completed",
            blockedReason: null,
            ticketNumber: "AX-0042",
            calleeName: "Sam",
            durationSeconds: 30,
            error: null,
            connectionName: "Vapi spare",
            fallbackNote: "Vapi main: 401",
          },
        ],
      }),
    );
    expect(html).toContain("Vapi spare");
    expect(html).toContain("Refused first: Vapi main: 401");
  });
});
