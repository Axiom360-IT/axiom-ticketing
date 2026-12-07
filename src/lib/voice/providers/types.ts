import type { VoiceCallReason, VoiceProviderId } from "../constants";

// The seam between our system and whichever voice platform places the call.
// A provider adapter does exactly three things: place a call, check that an
// incoming webhook really came from the provider, and turn the provider's
// payload into our one shape. Everything else — who may be called, when, how
// often, what happens to the result — is the same for every provider and lives
// outside the adapter.

export type VoiceCallContext = {
  reason: VoiceCallReason;
  /** Who is being phoned, for the script ("Hi Sam…"). */
  calleeName: string;
  ticketNumber?: string;
  ticketSubject?: string;
  /** Where the provider should POST the result. */
  webhookUrl: string;
};

export type PhoneLine = { accountSid: string; authToken: string; from: string };

export type PlaceCallInput = {
  /** OUR id for this call (voice_calls.id). Sent as metadata so a webhook can
   *  be matched back even before the provider's own id is stored. */
  callId: string;
  to: string;
  from: string;
  /** The vendor's id for the agent that holds the script (Twilio: Account SID). */
  agentId: string;
  /** The vendor's id for the calling number, where it has one (Vapi, ElevenLabs). */
  phoneNumberId: string;
  /** Decrypted just now; null for a provider that needs no key. Never log it. */
  apiKey: string | null;
  /** For a vendor that is told which secret to send back (Vapi). Never log it. */
  webhookSecret: string | null;
  maxSeconds: number;
  context: VoiceCallContext;
  /** The Twilio line to dial through, for an agent that has none of its own. */
  phoneLine: PhoneLine | null;
};

export type PlaceCallResult = { providerCallId: string };

/** What a provider's webhook is turned into. */
export type VoiceWebhookEvent = {
  /** The provider's id for the call, as returned by placeCall. */
  providerCallId: string;
  outcome: "completed" | "no_answer" | "failed";
  /** What the technician said, in a few sentences. */
  summary?: string;
  transcript?: string;
  durationSeconds?: number;
  /** Provider-side reason, when it failed. Scrubbed and capped before storing. */
  error?: string;
};

export interface VoiceProvider {
  id: VoiceProviderId;
  /** Throws on failure; the message is stored (scrubbed) on the call row. */
  placeCall(input: PlaceCallInput): Promise<PlaceCallResult>;
  /**
   * True only if the request proves it knows `secret` (which saved secret that
   * is comes from PROVIDER_INFO.verifiesWith). Fail closed.
   */
  verifyWebhook(args: {
    rawBody: string;
    headers: Headers;
    secret: string;
    /** The public address the request was sent to; some vendors sign it. */
    url: string;
  }): boolean;
  /** Null when the body is not an event we understand. */
  parseWebhook(rawBody: string): VoiceWebhookEvent | null;
  /** For a vendor that reads our reply (Twilio expects TwiML): sent on every 2xx. */
  webhookAck?: { contentType: string; body: string };
}
