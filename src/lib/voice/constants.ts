// Shared, client-safe constants for the voice agent. No server-only imports:
// the settings registry, the settings form and the server code all read these.

/**
 * Vendors the app can place a call through, in the order the pickers list
 * them. `twilio` is a phone line, the others are voice agents (see
 * provider-info `kind`). `simulated` dials nobody — it exercises the whole pipeline (settings →
 * guard → call log → webhook → ticket note) without a vendor account. Another
 * provider is added by writing its adapter (lib/voice/providers/), its entry in
 * provider-info.ts, and its id here.
 */
export const VOICE_PROVIDER_IDS = [
  "vapi",
  "retell",
  "elevenlabs",
  "ultravox",
  "bland",
  "twilio",
  "simulated",
] as const;
export type VoiceProviderId = (typeof VOICE_PROVIDER_IDS)[number];

/** Strict E.164. Stricter than the SMS rule (which tolerates a missing "+"):
 *  a call to a number whose country we are guessing is a call to a stranger. */
export const E164_PATTERN = /^\+[1-9]\d{6,14}$/;

export const VOICE_CALL_REASONS = [
  "new_assignment",
  "overdue",
  "test",
  "manual",
] as const;
export type VoiceCallReason = (typeof VOICE_CALL_REASONS)[number];

export const VOICE_CALL_STATUSES = [
  "queued",
  "dialing",
  "completed",
  "no_answer",
  "failed",
  "blocked",
] as const;
export type VoiceCallStatus = (typeof VOICE_CALL_STATUSES)[number];

/** The two secrets, kept encrypted and outside the ordinary settings list. */
export const VOICE_SECRET_FIELDS = ["apiKey", "webhookSecret"] as const;
export type VoiceSecretField = (typeof VOICE_SECRET_FIELDS)[number];

/** Every non-secret setting the voice agent reads, in one place. */
export const VOICE_SETTING_KEYS = [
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
] as const;

/**
 * What an unset setting means. Chosen to be the SAFE reading: off, nobody is
 * called but technicians, only in working hours, a low cap, and a long
 * cooldown so one overdue ticket cannot ring the same person all afternoon.
 */
export const VOICE_DEFAULTS = {
  enabled: false,
  callRoles: ["Technician"] as string[],
  callOnAssignment: false,
  callOnOverdue: false,
  windowStartHour: 9,
  windowEndHour: 18,
  workingDaysOnly: true,
  dailyCap: 20,
  cooldownMinutes: 120,
  maxCallSeconds: 300,
} as const;

/** Most tests of the provider connection one person may place in an hour. */
export const TEST_CALLS_PER_HOUR = 10;

export const MAX_CONNECTIONS = 10;
/** Most connections tried for one call, so a run of outages cannot go on for ever. */
export const MAX_ATTEMPTS_PER_CALL = 4;

/** Cap on what is stored from a call, so one runaway webhook cannot bloat a row. */
export const MAX_SUMMARY_CHARS = 4_000;
export const MAX_TRANSCRIPT_CHARS = 20_000;
