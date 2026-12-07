import "server-only";
import { eq } from "drizzle-orm";
import { decryptField, encryptField } from "@/lib/crypto";
import { db } from "@/lib/db/client";
import { settings } from "@/lib/db/schema/settings";
import { VOICE_SECRET_FIELDS, type VoiceSecretField } from "./constants";
import type { VoiceConnection } from "./connections";

// The voice provider's API key and webhook secret, encrypted at rest with the
// app's AES-256-GCM helper (lib/crypto.ts, key = DATA_ENCRYPTION_KEY).
//
// ONE SET PER CONNECTION, with the vendor's name in the row key. A key saved
// for one vendor can never be offered to another: with a shared slot, trying
// the next connection would have sent (say) the Twilio Auth Token to a
// different company's servers.
//
// WHERE they live, and why it matters. Each secret is its own row in the
// `settings` table under a key that is deliberately NOT in SETTING_SCHEMAS:
//   * `loadSettingsSnapshot` only returns registry keys, so the settings page
//     and every other reader never receive it, even encrypted;
//   * `updateSetting` rejects unknown keys, so no generic writer can overwrite
//     it, and the MCP tools cannot reach it either;
//   * one row per secret, so saving the key and the webhook secret at the same
//     moment cannot overwrite each other.
//
// What leaves this module: only `SecretMeta` (is it set, last four characters,
// when) — enough to show "Saved ••••1234". The plaintext is returned by
// `readSecret` alone, to code that is about to use it and never stores or logs
// it.

const COLUMN: Record<VoiceSecretField, string> = {
  apiKey: "api_key",
  webhookSecret: "webhook_secret",
};

/** Which connection a secret belongs to. */
export type SecretOwner = Pick<VoiceConnection, "provider" | "id">;

function rowKey(owner: SecretOwner, field: VoiceSecretField): string {
  return `voice_agent.secret.${owner.provider}.${owner.id}.${COLUMN[field]}`;
}

type Stored = { enc: string; last4: string; updatedAt: string };

export type SecretMeta = {
  set: boolean;
  last4: string | null;
  updatedAt: string | null;
};
export type SecretsMeta = Record<VoiceSecretField, SecretMeta>;

export const MIN_SECRET_CHARS = 8;
export const MAX_SECRET_CHARS = 500;

function isStored(v: unknown): v is Stored {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Stored).enc === "string" &&
    typeof (v as Stored).last4 === "string" &&
    typeof (v as Stored).updatedAt === "string"
  );
}

async function readRow(
  owner: SecretOwner,
  field: VoiceSecretField,
): Promise<Stored | null> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, rowKey(owner, field)))
    .limit(1);
  return row && isStored(row.value) ? row.value : null;
}

/** Can the server encrypt at all? False when DATA_ENCRYPTION_KEY is missing or
 *  the wrong length — saving a key must then be refused, never stored plain. */
export function encryptionKeyAvailable(): boolean {
  try {
    encryptField("probe");
    return true;
  } catch {
    return false;
  }
}

export async function getSecretsMeta(owner: SecretOwner): Promise<SecretsMeta> {
  const out = {} as SecretsMeta;
  for (const field of VOICE_SECRET_FIELDS) {
    const row = await readRow(owner, field);
    out[field] = row
      ? { set: true, last4: row.last4, updatedAt: row.updatedAt }
      : { set: false, last4: null, updatedAt: null };
  }
  return out;
}

/**
 * The plaintext secret, for the one caller that is about to use it. Null when
 * it is not set OR cannot be decrypted (the encryption key was changed): both
 * mean "this cannot be used", and neither may crash a notification.
 */
export async function readSecret(
  owner: SecretOwner,
  field: VoiceSecretField,
): Promise<string | null> {
  const row = await readRow(owner, field);
  if (!row) return null;
  try {
    return decryptField(row.enc);
  } catch {
    console.error(
      `[voice] the stored ${owner.provider} ${field} could not be decrypted — was DATA_ENCRYPTION_KEY changed?`,
    );
    return null;
  }
}

export type SaveSecretResult = { ok: true } | { ok: false; error: string };

/** Why a typed key cannot be accepted, or null. Checked before anything is written. */
export function secretProblem(plaintext: string): string | null {
  const length = plaintext.trim().length;
  if (length < MIN_SECRET_CHARS) return `Keys must be at least ${MIN_SECRET_CHARS} characters.`;
  if (length > MAX_SECRET_CHARS) return `Keys must be at most ${MAX_SECRET_CHARS} characters.`;
  return null;
}

export async function saveSecret(
  owner: SecretOwner,
  field: VoiceSecretField,
  plaintext: string,
  actorId: string,
): Promise<SaveSecretResult> {
  const value = plaintext.trim();
  const problem = secretProblem(value);
  if (problem) return { ok: false, error: problem };
  let enc: string;
  try {
    enc = encryptField(value);
  } catch {
    return {
      ok: false,
      error:
        "The server has no encryption key set (DATA_ENCRYPTION_KEY), so this can't be stored safely. Ask whoever manages the deployment to add it, then try again.",
    };
  }
  const stored: Stored = {
    enc,
    last4: value.slice(-4),
    updatedAt: new Date().toISOString(),
  };
  await db
    .insert(settings)
    .values({
      key: rowKey(owner, field),
      value: stored,
      updatedById: actorId,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: stored, updatedById: actorId, updatedAt: new Date() },
    });
  return { ok: true };
}

export async function clearSecret(
  owner: SecretOwner,
  field: VoiceSecretField,
): Promise<void> {
  await db.delete(settings).where(eq(settings.key, rowKey(owner, field)));
}
