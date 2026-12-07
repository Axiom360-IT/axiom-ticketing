import "server-only";
import type { ZodType } from "zod";
import { getSettings } from "@/lib/settings";
import {
  SETTING_SCHEMAS,
  type SettingKey,
  type SettingValueFor,
} from "@/lib/settings-registry";
import { VOICE_DEFAULTS } from "./constants";
import { connectionMissing, kindOf, type VoiceConnection } from "./connections";
import type { GuardConfig } from "./guard";
import type { MissingPiece } from "./provider-info";
import { encryptionKeyAvailable, getSecretsMeta, type SecretsMeta } from "./secrets";

// The voice agent's settings, read once and made safe: anything missing or
// invalid falls back to the cautious default (off, nobody but technicians,
// working hours, low cap), so a half-saved or hand-edited row can never make
// the agent more eager than its defaults.

export type VoiceConfig = GuardConfig & {
  connections: VoiceConnection[];
  maxCallSeconds: number;
};

const KEYS = [
  "voice_agent.enabled",
  "voice_agent.connections",
  "voice_agent.call_roles",
  "voice_agent.call_on_assignment",
  "voice_agent.call_on_overdue",
  "voice_agent.window_start_hour",
  "voice_agent.window_end_hour",
  "voice_agent.working_days_only",
  "voice_agent.daily_cap",
  "voice_agent.cooldown_minutes",
  "voice_agent.max_call_seconds",
  "business_hours.timezone",
  "business_hours.working_days",
] as const;

function pick<K extends SettingKey>(
  raw: Record<string, unknown>,
  key: K,
  fallback: SettingValueFor<K>,
): SettingValueFor<K> {
  const parsed = (
    SETTING_SCHEMAS[key] as unknown as ZodType<SettingValueFor<K>>
  ).safeParse(raw[key]);
  return parsed.success ? parsed.data : fallback;
}

/** Pure part of loading, so it can be tested without a database. */
export function buildVoiceConfig(raw: Record<string, unknown>): VoiceConfig {
  const D = VOICE_DEFAULTS;
  return {
    enabled: pick(raw, "voice_agent.enabled", D.enabled),
    connections: pick(raw, "voice_agent.connections", []),
    callRoles: pick(raw, "voice_agent.call_roles", [...D.callRoles]),
    callOnAssignment: pick(raw, "voice_agent.call_on_assignment", D.callOnAssignment),
    callOnOverdue: pick(raw, "voice_agent.call_on_overdue", D.callOnOverdue),
    windowStartHour: pick(raw, "voice_agent.window_start_hour", D.windowStartHour),
    windowEndHour: pick(raw, "voice_agent.window_end_hour", D.windowEndHour),
    workingDaysOnly: pick(raw, "voice_agent.working_days_only", D.workingDaysOnly),
    dailyCap: pick(raw, "voice_agent.daily_cap", D.dailyCap),
    cooldownMinutes: pick(raw, "voice_agent.cooldown_minutes", D.cooldownMinutes),
    maxCallSeconds: pick(raw, "voice_agent.max_call_seconds", D.maxCallSeconds),
    timeZone: pick(raw, "business_hours.timezone", "UTC"),
    workingDays: pick(raw, "business_hours.working_days", [
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
    ]),
  };
}

export async function loadVoiceConfig(): Promise<VoiceConfig> {
  return buildVoiceConfig(await getSettings<Record<string, unknown>>(KEYS));
}

/** A connection with what is saved for it and what it still lacks. */
export type ConnectionState = VoiceConnection & {
  secrets: SecretsMeta;
  missing: MissingPiece[];
};

/** The Twilio connection agents without a line of their own dial through. */
export function phoneLineOf<T extends ConnectionState>(states: readonly T[]): T | undefined {
  return states.find((c) => kindOf(c) === "phone" && c.missing.length === 0);
}

/** Pure: `secrets[i]` is what is saved for `connections[i]`. */
export function describeConnections(
  connections: readonly VoiceConnection[],
  secrets: readonly SecretsMeta[],
): ConnectionState[] {
  const own = connections.map((c, i) => {
    const saved = { apiKey: secrets[i].apiKey.set, webhookSecret: secrets[i].webhookSecret.set };
    return { ...c, secrets: secrets[i], missing: connectionMissing(c, saved, false) };
  });
  // Lines are judged first (they need none themselves), then who can use one.
  const hasLine = phoneLineOf(own) !== undefined;
  return own.map((c) => ({
    ...c,
    missing: hasLine ? c.missing.filter((m) => m !== "phoneLine") : c.missing,
  }));
}

export async function loadConnectionStates(
  connections: readonly VoiceConnection[],
): Promise<ConnectionState[]> {
  return describeConnections(connections, await Promise.all(connections.map(getSecretsMeta)));
}

export type VoiceReadiness = {
  ready: boolean;
  missing: ("encryptionKey" | "connection")[];
};

/** Can a real notification ring anyone? */
export function computeReadiness(
  states: readonly ConnectionState[],
  encryptionKeyOk: boolean,
): VoiceReadiness {
  const missing: VoiceReadiness["missing"] = [];
  if (!encryptionKeyOk) missing.push("encryptionKey");
  if (!states.some((c) => c.enabled && c.missing.length === 0)) missing.push("connection");
  return { ready: missing.length === 0, missing };
}

export { encryptionKeyAvailable };
