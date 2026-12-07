import { z } from "zod";
import { E164_PATTERN, MAX_CONNECTIONS, VOICE_PROVIDER_IDS } from "./constants";
import { missingPieces, type MissingPiece, PROVIDER_INFO } from "./provider-info";

// A CONNECTION is one account at one vendor: a name, the vendor's ids, and its
// own saved keys. There can be several, including two of the same vendor, so a
// call that one of them refuses can go through the next. Client-safe.

export const voiceConnectionSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{8,32}$/),
  provider: z.enum(VOICE_PROVIDER_IDS),
  name: z.string().trim().min(1, "Give the connection a name.").max(60),
  enabled: z.boolean(),
  agentId: z.string().trim().max(200),
  phoneNumberId: z.string().trim().max(200),
  fromNumber: z
    .string()
    .trim()
    .refine(
      (v) => v === "" || E164_PATTERN.test(v),
      "The phone number must be in international format, like +14165550123.",
    ),
});

export type VoiceConnection = z.infer<typeof voiceConnectionSchema>;

export const voiceConnectionsSchema = z
  .array(voiceConnectionSchema)
  .max(MAX_CONNECTIONS)
  .refine((list) => new Set(list.map((c) => c.id)).size === list.length, "Duplicate connection.");

export function kindOf(c: Pick<VoiceConnection, "provider">) {
  return PROVIDER_INFO[c.provider].kind;
}

/** AI agents first, in the order listed. Plain phone lines are the last resort. */
export function callingOrder<T extends Pick<VoiceConnection, "provider">>(list: readonly T[]): T[] {
  return [
    ...list.filter((c) => kindOf(c) === "agent"),
    ...list.filter((c) => kindOf(c) === "phone"),
  ];
}

type Saved = { apiKey: boolean; webhookSecret: boolean };

export function connectionMissing(
  c: VoiceConnection,
  saved: Saved,
  hasPhoneLine: boolean,
): MissingPiece[] {
  return missingPieces(c.provider, {
    apiKey: saved.apiKey,
    webhookSecret: saved.webhookSecret,
    agentId: c.agentId,
    phoneNumberId: c.phoneNumberId,
    fromNumberValid: E164_PATTERN.test(c.fromNumber),
    phoneLine: hasPhoneLine,
  });
}
