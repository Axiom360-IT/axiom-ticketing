import {
  E164_PATTERN,
  TEST_CALLS_PER_HOUR,
  type VoiceCallReason,
} from "./constants";

// The safeguards in front of every call, as ONE pure function so they can be
// read, tested and reasoned about without a database or a provider. The voice
// agent phones real people and costs money per call; every way it could go
// wrong (a loop, a bad hour, a wrong number, a runaway bill) is refused here.
//
// Refusals split in two:
//   * silent    — the agent is off, not set up, or the trigger isn't wanted.
//                 Nothing to tell anyone; no call-log row is written.
//   * recorded  — the agent is on and wanted this call but a safeguard stopped
//                 it (no phone number, outside hours, over the cap…). These
//                 are logged as `blocked` so the Voice agent tab can show why
//                 a technician was not called.

export type BlockReason =
  | "disabled"
  | "not_configured"
  | "event_off"
  | "role_not_allowed"
  | "no_phone"
  | "invalid_phone"
  | "outside_hours"
  | "daily_cap"
  | "cooldown"
  | "test_rate";

/** Refusals worth a row in the call log. The rest are silent. */
export const RECORDED_BLOCKS: ReadonlySet<BlockReason> = new Set([
  "no_phone",
  "invalid_phone",
  "outside_hours",
  "daily_cap",
  "cooldown",
  "test_rate",
]);

export type GuardConfig = {
  enabled: boolean;
  callOnAssignment: boolean;
  callOnOverdue: boolean;
  callRoles: readonly string[];
  windowStartHour: number;
  windowEndHour: number;
  workingDaysOnly: boolean;
  dailyCap: number;
  cooldownMinutes: number;
  timeZone: string;
  workingDays: readonly string[];
};

export type GuardInput = {
  cfg: GuardConfig;
  /** Provider has everything it needs (key, number, webhook secret…). */
  ready: boolean;
  reason: VoiceCallReason;
  callee: { phone: string | null; roles: readonly string[] };
  now: Date;
  /** Calls placed (not blocked) in the last rolling 24 hours, across everyone. */
  callsLast24h: number;
  /** The last call to this person about this ticket, if any. */
  lastCallAboutTicketAt: Date | null;
  /** Test calls this person has placed in the last hour. */
  testCallsLastHour: number;
};

export type GuardResult = { ok: true } | { ok: false; reason: BlockReason };

const blocked = (reason: BlockReason): GuardResult => ({ ok: false, reason });

export function evaluateCallGuard(i: GuardInput): GuardResult {
  const { cfg } = i;

  // A test call proves the keys work, so it is allowed BEFORE the agent is
  // switched on, in any hour, and regardless of the roles and triggers. It
  // still needs a working setup and a real number, and it is rate-limited so
  // the button cannot be used to ring a phone repeatedly.
  if (i.reason === "test") {
    if (!i.ready) return blocked("not_configured");
    const phone = checkPhone(i.callee.phone);
    if (phone) return blocked(phone);
    if (i.testCallsLastHour >= TEST_CALLS_PER_HOUR) return blocked("test_rate");
    return { ok: true };
  }

  if (!cfg.enabled) return blocked("disabled");
  if (!i.ready) return blocked("not_configured");

  if (i.reason === "new_assignment" && !cfg.callOnAssignment) {
    return blocked("event_off");
  }
  if (i.reason === "overdue" && !cfg.callOnOverdue) return blocked("event_off");

  if (!i.callee.roles.some((r) => cfg.callRoles.includes(r))) {
    return blocked("role_not_allowed");
  }

  const phone = checkPhone(i.callee.phone);
  if (phone) return blocked(phone);

  if (
    !withinCallingWindow(i.now, {
      timeZone: cfg.timeZone,
      startHour: cfg.windowStartHour,
      endHour: cfg.windowEndHour,
      workingDaysOnly: cfg.workingDaysOnly,
      workingDays: cfg.workingDays,
    })
  ) {
    return blocked("outside_hours");
  }

  if (i.callsLast24h >= cfg.dailyCap) return blocked("daily_cap");

  if (
    i.lastCallAboutTicketAt &&
    cfg.cooldownMinutes > 0 &&
    i.now.getTime() - i.lastCallAboutTicketAt.getTime() <
      cfg.cooldownMinutes * 60_000
  ) {
    return blocked("cooldown");
  }

  return { ok: true };
}

function checkPhone(phone: string | null): "no_phone" | "invalid_phone" | null {
  if (phone === null || phone.trim() === "") return "no_phone";
  return E164_PATTERN.test(phone.trim()) ? null : "invalid_phone";
}

// ── Calling window ────────────────────────────────────────────────────────

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** The local hour (0–23) and weekday name in a time zone. Bad zone → UTC. */
export function localParts(
  now: Date,
  timeZone: string,
): { hour: number; weekday: (typeof WEEKDAYS)[number] } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      hourCycle: "h23",
      weekday: "short",
    }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      hour: "numeric",
      hourCycle: "h23",
      weekday: "short",
    }).formatToParts(now);
  }
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const weekdayRaw = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const weekday = (WEEKDAYS as readonly string[]).includes(weekdayRaw)
    ? (weekdayRaw as (typeof WEEKDAYS)[number])
    : "Mon";
  return { hour, weekday };
}

export function withinCallingWindow(
  now: Date,
  w: {
    timeZone: string;
    startHour: number;
    endHour: number;
    workingDaysOnly: boolean;
    workingDays: readonly string[];
  },
): boolean {
  const { hour, weekday } = localParts(now, w.timeZone);
  if (w.workingDaysOnly && !w.workingDays.includes(weekday)) return false;
  if (w.startHour === w.endHour) return false; // an empty window, not "all day"
  // start < end is a normal window; start > end runs overnight (22 → 6).
  return w.startHour < w.endHour
    ? hour >= w.startHour && hour < w.endHour
    : hour >= w.startHour || hour < w.endHour;
}
