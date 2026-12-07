import type { VoiceProviderId } from "./constants";

// What each provider needs before the agent can work, and what its own console
// calls each thing. Client-safe (the settings form reads it too). Adding a
// provider = one entry here plus its adapter in lib/voice/providers/.

export type ProviderNeeds = {
  apiKey: boolean;
  agentId: boolean;
  fromNumber: boolean;
  /** The vendor's own id for the calling number. */
  phoneNumberId: boolean;
  /** A secret separate from the API key, used to verify results. */
  webhookSecret: boolean;
  /** A complete Twilio connection to dial through. */
  phoneLine: boolean;
};

/** The needs that are inputs on the connection itself. */
export type ProviderFieldName = Exclude<keyof ProviderNeeds, "phoneLine">;

export type ProviderInfo = {
  label: string;
  /** A voice agent that talks, or a phone line that reads a script. */
  kind: "agent" | "phone";
  /** What trying it out costs. Vendors change these; the panel says to check. */
  freeTesting: string;
  /** One line shown under the provider picker. */
  description: string;
  needs: ProviderNeeds;
  /** Which saved secret the provider's results are verified with. */
  verifiesWith: "apiKey" | "webhookSecret";
  /** The inputs the panel shows. A field listed here but not in `needs` is optional. */
  fields: Partial<Record<ProviderFieldName, { label: string; hint: string }>>;
  /** What has to be done on the vendor's side. */
  setup: string;
  /** Shape the `agentId` value must have, where the vendor has a fixed one. */
  agentIdRule?: { pattern: RegExp; message: string };
};

const NONE: ProviderNeeds = {
  apiKey: false,
  agentId: false,
  fromNumber: false,
  phoneNumberId: false,
  webhookSecret: false,
  phoneLine: false,
};

export const PROVIDER_INFO: Record<VoiceProviderId, ProviderInfo> = {
  twilio: {
    label: "Twilio",
    kind: "phone",
    freeTesting: "Trial credit; a trial account can only call numbers you have verified.",
    description:
      "Rings the person, reads out the ticket and asks them to press 1 to acknowledge. It is not a conversation.",
    needs: { ...NONE, apiKey: true, agentId: true, fromNumber: true },
    verifiesWith: "apiKey",
    fields: {
      agentId: { label: "Account SID", hint: "Starts with AC. Twilio Console → Account Info." },
      apiKey: { label: "Auth Token", hint: "Next to the Account SID in the Twilio Console." },
      fromNumber: {
        label: "Twilio phone number",
        hint: "A number you have on Twilio with Voice enabled, like +14165550123.",
      },
    },
    setup:
      "Nothing to set up for results — the address is sent with each call. To call another country, allow it in Twilio under Voice → Settings → Geo permissions. A trial account can only call numbers you have verified.",
    agentIdRule: {
      pattern: /^AC[0-9a-f]{32}$/i,
      message: "The Account SID starts with AC and is 34 characters long.",
    },
  },
  vapi: {
    label: "Vapi",
    kind: "agent",
    freeTesting:
      "Reported $10 credit for new accounts. Its free numbers cannot dial out, so import your Twilio number into Vapi.",
    description: "A Vapi assistant calls and talks with the person; the summary comes back to the ticket.",
    needs: { ...NONE, apiKey: true, agentId: true, phoneNumberId: true, webhookSecret: true },
    verifiesWith: "webhookSecret",
    fields: {
      apiKey: { label: "Private API key", hint: "Vapi dashboard → API Keys." },
      agentId: { label: "Assistant ID", hint: "The assistant that holds the script and voice." },
      phoneNumberId: {
        label: "Phone number ID",
        hint: "Vapi dashboard → Phone Numbers. Vapi's ID for the number, not the number itself.",
      },
      webhookSecret: {
        label: "Webhook secret",
        hint: "Make up a long random string. It is sent to Vapi with each call and required on each result.",
      },
    },
    setup: "Nothing to set up for results — the address and secret are sent with each call.",
  },
  retell: {
    label: "Retell AI",
    kind: "agent",
    freeTesting:
      "Reported $10 credit for new accounts. Add the country under Allowed Outbound Countries.",
    description: "A Retell agent calls and talks with the person; the transcript comes back to the ticket.",
    needs: { ...NONE, apiKey: true, agentId: true, fromNumber: true },
    verifiesWith: "apiKey",
    fields: {
      apiKey: {
        label: "API key",
        hint: "Use the key with the Webhook badge — Retell signs results with that one.",
      },
      agentId: { label: "Agent ID", hint: "The agent that holds the script and voice." },
      fromNumber: {
        label: "Retell phone number",
        hint: "A number bought in, or imported into, Retell.",
      },
    },
    setup:
      "In Retell, add the webhook URL below (Webhooks tab, or on the agent). Set the longest call length on the agent there.",
  },
  elevenlabs: {
    label: "ElevenLabs",
    kind: "agent",
    freeTesting: "Reported free plan of about 15 minutes, not for commercial use.",
    description: "An ElevenLabs agent calls and talks with the person; the summary comes back to the ticket.",
    needs: { ...NONE, apiKey: true, agentId: true, phoneNumberId: true, webhookSecret: true },
    verifiesWith: "webhookSecret",
    fields: {
      apiKey: { label: "API key", hint: "ElevenLabs → Developers → API keys." },
      agentId: { label: "Agent ID", hint: "The agent that holds the script and voice." },
      phoneNumberId: {
        label: "Agent phone number ID",
        hint: "ElevenLabs → Phone Numbers. Must be a Twilio-connected number.",
      },
      webhookSecret: {
        label: "Webhook secret",
        hint: "ElevenLabs generates it when you create the post-call webhook. Paste it here.",
      },
    },
    setup:
      "In ElevenLabs, create a post-call webhook with the URL below, with the transcription and call-initiation-failure events on. Set the longest call length on the agent there.",
  },
  ultravox: {
    label: "Ultravox",
    kind: "agent",
    freeTesting: "30 free minutes on a new account. The Twilio line still costs its own call rate.",
    description: "An Ultravox agent talks with the person over your Twilio line (add it below).",
    needs: { ...NONE, apiKey: true, webhookSecret: true, phoneLine: true },
    verifiesWith: "webhookSecret",
    fields: {
      apiKey: { label: "API key", hint: "app.ultravox.ai → Settings → API keys." },
      webhookSecret: {
        label: "Webhook secret",
        hint: "Make up a long random string. It is sent with each call to sign the result.",
      },
    },
    setup:
      "Results are requested with each call. If a call stays on Calling, add a webhook in Ultravox (event call.ended) with this connection's URL and secret.",
  },
  bland: {
    label: "Bland AI",
    kind: "agent",
    freeTesting: "Not free: charges per connected minute.",
    description: "Bland calls and talks with the person; the summary comes back to the ticket.",
    needs: { ...NONE, apiKey: true, webhookSecret: true },
    verifiesWith: "webhookSecret",
    fields: {
      apiKey: { label: "API key", hint: "Bland dashboard." },
      agentId: { label: "Agent ID (optional)", hint: "Leave blank to use a short built-in script." },
      fromNumber: {
        label: "Calling number (optional)",
        hint: "A number you own in Bland. Blank lets Bland choose one.",
      },
      webhookSecret: {
        label: "Webhook signing secret",
        hint: "Bland → Account Settings → Keys. Shown only once there.",
      },
    },
    setup: "Nothing to set up for the address — it is sent with each call.",
  },
  simulated: {
    label: "Simulated (testing only)",
    kind: "agent",
    freeTesting: "Free: it dials nobody.",
    description:
      "Dials nobody. Records the attempt and lets you send a signed fake result to the webhook, so the whole flow can be tried without a vendor account.",
    needs: { ...NONE, webhookSecret: true },
    verifiesWith: "webhookSecret",
    fields: {
      webhookSecret: { label: "Webhook secret", hint: "Any long random string." },
    },
    setup: "Nothing to set up.",
  },
};

export type MissingPiece = keyof ProviderNeeds;

/**
 * What is still missing before calls can be placed AND their results accepted.
 * Pure: the caller passes what is set, so it is the same answer on the server
 * (deciding whether to dial) and in the form (telling you what to fill in).
 */
export function missingPieces(
  provider: VoiceProviderId,
  have: {
    apiKey: boolean;
    webhookSecret: boolean;
    agentId: string;
    phoneNumberId: string;
    fromNumberValid: boolean;
    phoneLine: boolean;
  },
): MissingPiece[] {
  const needs = PROVIDER_INFO[provider].needs;
  const out: MissingPiece[] = [];
  if (needs.apiKey && !have.apiKey) out.push("apiKey");
  if (needs.agentId && have.agentId.trim() === "") out.push("agentId");
  if (needs.phoneNumberId && have.phoneNumberId.trim() === "") out.push("phoneNumberId");
  if (needs.fromNumber && !have.fromNumberValid) out.push("fromNumber");
  if (needs.webhookSecret && !have.webhookSecret) out.push("webhookSecret");
  if (needs.phoneLine && !have.phoneLine) out.push("phoneLine");
  return out;
}
