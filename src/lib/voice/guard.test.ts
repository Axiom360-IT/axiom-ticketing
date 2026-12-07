import { describe, expect, it } from "vitest";
import {
  evaluateCallGuard,
  type GuardConfig,
  type GuardInput,
  localParts,
  RECORDED_BLOCKS,
  withinCallingWindow,
} from "./guard";

// Pure logic: no database, no provider, nothing dialled.

// 2026-12-07 is a Monday.
const MON_10_UTC = new Date("2026-12-07T10:00:00Z");

const cfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
  enabled: true,
  callOnAssignment: true,
  callOnOverdue: true,
  callRoles: ["Technician"],
  windowStartHour: 9,
  windowEndHour: 18,
  workingDaysOnly: true,
  dailyCap: 20,
  cooldownMinutes: 120,
  timeZone: "UTC",
  workingDays: ["Mon", "Tue", "Wed", "Thu", "Fri"],
  ...over,
});

const input = (over: Partial<GuardInput> = {}, c: Partial<GuardConfig> = {}): GuardInput => ({
  cfg: cfg(c),
  ready: true,
  reason: "new_assignment",
  callee: { phone: "+14165550123", roles: ["Technician"] },
  now: MON_10_UTC,
  callsLast24h: 0,
  lastCallAboutTicketAt: null,
  testCallsLastHour: 0,
  ...over,
});

const verdict = (over: Partial<GuardInput> = {}, c: Partial<GuardConfig> = {}) =>
  evaluateCallGuard(input(over, c));

describe("evaluateCallGuard — the ordinary case", () => {
  it("allows a call that passes every check", () => {
    expect(verdict()).toEqual({ ok: true });
  });

  it("refuses everything while the agent is off, and says nothing more", () => {
    expect(verdict({}, { enabled: false })).toEqual({ ok: false, reason: "disabled" });
  });

  it("refuses until the provider is fully set up", () => {
    expect(verdict({ ready: false })).toEqual({ ok: false, reason: "not_configured" });
  });

  it("honours each trigger's own switch", () => {
    expect(verdict({ reason: "new_assignment" }, { callOnAssignment: false })).toEqual({
      ok: false,
      reason: "event_off",
    });
    expect(verdict({ reason: "overdue" }, { callOnOverdue: false })).toEqual({
      ok: false,
      reason: "event_off",
    });
    // Turning one off leaves the other alone.
    expect(verdict({ reason: "overdue" }, { callOnAssignment: false })).toEqual({ ok: true });
  });

  it("only phones the roles it was told to", () => {
    expect(verdict({ callee: { phone: "+14165550123", roles: ["Coordinator"] } })).toEqual({
      ok: false,
      reason: "role_not_allowed",
    });
    expect(
      verdict({ callee: { phone: "+14165550123", roles: ["Coordinator", "Technician"] } }),
    ).toEqual({ ok: true });
  });
});

describe("evaluateCallGuard — the number", () => {
  it("will not call a person with no number", () => {
    for (const phone of [null, "", "   "]) {
      expect(verdict({ callee: { phone, roles: ["Technician"] } })).toEqual({
        ok: false,
        reason: "no_phone",
      });
    }
  });

  it("will not guess a country: a number without + is refused", () => {
    for (const phone of ["4165550123", "(416) 555-0123", "+0123456789", "+1"]) {
      expect(verdict({ callee: { phone, roles: ["Technician"] } })).toEqual({
        ok: false,
        reason: "invalid_phone",
      });
    }
  });

  it("accepts a number with stray surrounding spaces", () => {
    expect(verdict({ callee: { phone: " +14165550123 ", roles: ["Technician"] } })).toEqual({
      ok: true,
    });
  });
});

describe("evaluateCallGuard — hours", () => {
  it("calls inside the window and not at its end", () => {
    expect(verdict({ now: new Date("2026-12-07T09:00:00Z") })).toEqual({ ok: true });
    expect(verdict({ now: new Date("2026-12-07T17:59:00Z") })).toEqual({ ok: true });
    expect(verdict({ now: new Date("2026-12-07T08:59:00Z") })).toEqual({
      ok: false,
      reason: "outside_hours",
    });
    // The end hour is exclusive.
    expect(verdict({ now: new Date("2026-12-07T18:00:00Z") })).toEqual({
      ok: false,
      reason: "outside_hours",
    });
  });

  it("reads the window in the configured time zone, not UTC", () => {
    // Toronto is UTC-5 in December: 14:00Z is 09:00 there.
    const tz = { timeZone: "America/Toronto" };
    expect(verdict({ now: new Date("2026-12-07T14:00:00Z") }, tz)).toEqual({ ok: true });
    expect(verdict({ now: new Date("2026-12-07T13:59:00Z") }, tz)).toEqual({
      ok: false,
      reason: "outside_hours",
    });
  });

  it("stays off at weekends unless told otherwise", () => {
    const saturday = new Date("2026-12-05T10:00:00Z");
    expect(verdict({ now: saturday })).toEqual({ ok: false, reason: "outside_hours" });
    expect(verdict({ now: saturday }, { workingDaysOnly: false })).toEqual({ ok: true });
  });

  it("supports a window that runs overnight", () => {
    const night = { windowStartHour: 22, windowEndHour: 6, workingDaysOnly: false };
    expect(verdict({ now: new Date("2026-12-07T23:00:00Z") }, night)).toEqual({ ok: true });
    expect(verdict({ now: new Date("2026-12-07T03:00:00Z") }, night)).toEqual({ ok: true });
    expect(verdict({ now: new Date("2026-12-07T12:00:00Z") }, night)).toEqual({
      ok: false,
      reason: "outside_hours",
    });
  });

  it("treats start == end as an empty window, not as 'all day'", () => {
    expect(
      verdict({}, { windowStartHour: 9, windowEndHour: 9, workingDaysOnly: false }),
    ).toEqual({ ok: false, reason: "outside_hours" });
  });

  it("falls back to UTC for a time zone it does not know, rather than throwing", () => {
    expect(() => localParts(MON_10_UTC, "Not/AZone")).not.toThrow();
    expect(localParts(MON_10_UTC, "Not/AZone")).toEqual({ hour: 10, weekday: "Mon" });
  });

  it("reads midnight as hour 0, never 24", () => {
    expect(localParts(new Date("2026-12-07T00:00:00Z"), "UTC").hour).toBe(0);
    expect(
      withinCallingWindow(new Date("2026-12-07T00:30:00Z"), {
        timeZone: "UTC",
        startHour: 0,
        endHour: 24,
        workingDaysOnly: false,
        workingDays: [],
      }),
    ).toBe(true);
  });
});

describe("evaluateCallGuard — how many, how often", () => {
  it("stops at the daily cap", () => {
    expect(verdict({ callsLast24h: 19 })).toEqual({ ok: true });
    expect(verdict({ callsLast24h: 20 })).toEqual({ ok: false, reason: "daily_cap" });
    expect(verdict({ callsLast24h: 500 })).toEqual({ ok: false, reason: "daily_cap" });
  });

  it("a cap of 0 means no calls at all", () => {
    expect(verdict({ callsLast24h: 0 }, { dailyCap: 0 })).toEqual({
      ok: false,
      reason: "daily_cap",
    });
  });

  it("will not ring the same person about the same ticket inside the cooldown", () => {
    const minutesAgo = (m: number) => new Date(MON_10_UTC.getTime() - m * 60_000);
    expect(verdict({ lastCallAboutTicketAt: minutesAgo(60) })).toEqual({
      ok: false,
      reason: "cooldown",
    });
    expect(verdict({ lastCallAboutTicketAt: minutesAgo(119) })).toEqual({
      ok: false,
      reason: "cooldown",
    });
    expect(verdict({ lastCallAboutTicketAt: minutesAgo(121) })).toEqual({ ok: true });
  });

  it("a cooldown of 0 switches the cooldown off", () => {
    expect(
      verdict({ lastCallAboutTicketAt: MON_10_UTC }, { cooldownMinutes: 0 }),
    ).toEqual({ ok: true });
  });
});

describe("evaluateCallGuard — test calls", () => {
  const test = (over: Partial<GuardInput> = {}, c: Partial<GuardConfig> = {}) =>
    verdict({ reason: "test", ...over }, c);

  it("work BEFORE the agent is switched on, so the keys can be checked first", () => {
    expect(test({}, { enabled: false })).toEqual({ ok: true });
  });

  it("ignore the calling hours, the roles and the trigger switches", () => {
    expect(
      test(
        {
          now: new Date("2026-12-05T03:00:00Z"), // a Saturday night
          callee: { phone: "+14165550123", roles: ["Super Admin"] },
        },
        { callOnAssignment: false, callOnOverdue: false },
      ),
    ).toEqual({ ok: true });
  });

  it("still need a finished setup and a real number", () => {
    expect(test({ ready: false })).toEqual({ ok: false, reason: "not_configured" });
    expect(test({ callee: { phone: null, roles: [] } })).toEqual({ ok: false, reason: "no_phone" });
    expect(test({ callee: { phone: "12345", roles: [] } })).toEqual({
      ok: false,
      reason: "invalid_phone",
    });
  });

  it("are limited per person per hour, so the button cannot ring a phone repeatedly", () => {
    expect(test({ testCallsLastHour: 9 })).toEqual({ ok: true });
    expect(test({ testCallsLastHour: 10 })).toEqual({ ok: false, reason: "test_rate" });
  });

  it("do not depend on the daily cap or the cooldown", () => {
    expect(test({ callsLast24h: 999, lastCallAboutTicketAt: MON_10_UTC })).toEqual({ ok: true });
  });
});

describe("RECORDED_BLOCKS", () => {
  it("logs the refusals a person would want explained, and stays silent on the rest", () => {
    for (const r of ["no_phone", "invalid_phone", "outside_hours", "daily_cap", "cooldown", "test_rate"] as const) {
      expect(RECORDED_BLOCKS.has(r), r).toBe(true);
    }
    // Every notification passes through these while the agent is off or the
    // person is simply not a technician: logging them would drown the log.
    for (const r of ["disabled", "not_configured", "event_off", "role_not_allowed"] as const) {
      expect(RECORDED_BLOCKS.has(r), r).toBe(false);
    }
  });
});
