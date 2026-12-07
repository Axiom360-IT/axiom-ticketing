"use server";

import { randomUUID } from "node:crypto";
import { and, count, desc, eq, gt, ne } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { audit } from "@/lib/audit";
import { can } from "@/lib/auth/can";
import { productionContext } from "@/lib/auth/can-context";
import { isReauthFresh, reauthRequiredResult } from "@/lib/auth/reauth";
import { requireSessionUser } from "@/lib/auth/session";
import { transactional } from "@/lib/db/client";
import { users } from "@/lib/db/schema/auth";
import { roles } from "@/lib/db/schema/rbac";
import { settings as settingsTable } from "@/lib/db/schema/settings";
import { tickets } from "@/lib/db/schema/tickets";
import { voiceCalls } from "@/lib/db/schema/voice-calls";
import { ForbiddenError } from "@/lib/errors";
import { db } from "@/lib/db/client";
import { enforceUserRateLimit } from "@/lib/ratelimit";
import { getAppUrl } from "@/lib/request";
import { SETTING_SCHEMAS, type SettingKey } from "@/lib/settings-registry";
import { settingsAccessFor } from "@/lib/settings-access";
import {
  computeReadiness,
  type ConnectionState,
  loadConnectionStates,
  loadVoiceConfig,
  type VoiceReadiness,
} from "@/lib/voice/config";
import { kindOf, type VoiceConnection, voiceConnectionSchema } from "@/lib/voice/connections";
import {
  MAX_CONNECTIONS,
  VOICE_SECRET_FIELDS,
  type VoiceSecretField,
} from "@/lib/voice/constants";
import { requestVoiceCall } from "@/lib/voice/place-call";
import { PROVIDER_INFO } from "@/lib/voice/provider-info";
import {
  clearSecret,
  encryptionKeyAvailable,
  saveSecret,
  secretProblem,
} from "@/lib/voice/secrets";

// Settings → Voice agent. Technical tier: every action needs
// `settings.technical.update` (the Technical Lead holds it; a Super Admin only
// if it was delegated), a fresh password confirmation, and counts against the
// settings rate limit — the same three gates as `updateSetting`.
//
// NOTHING here returns a secret. The panel gets "saved, ending 1234" and
// nothing more; the key is typed in, encrypted, and never shown again.

export type VoiceActionResult =
  | { ok: true }
  | { ok: false; error: string; reauthRequired?: true };

async function gate(): Promise<
  { ok: true; callerId: string } | { ok: false; result: VoiceActionResult }
> {
  const caller = await requireSessionUser();
  await enforceUserRateLimit("authUpdateSetting", caller.id);
  if (!(await can(caller, "settings.technical.update", { type: "global" }, productionContext))) {
    throw new ForbiddenError();
  }
  if (!(await isReauthFresh(caller.id))) {
    return { ok: false, result: reauthRequiredResult() };
  }
  return { ok: true, callerId: caller.id };
}

// ── Reading the panel ─────────────────────────────────────────────────────

/** The rules: when and who. The connections are saved one at a time. */
export type VoiceAgentSettingsValues = {
  enabled: boolean;
  callRoles: string[];
  callOnAssignment: boolean;
  callOnOverdue: boolean;
  windowStartHour: number;
  windowEndHour: number;
  workingDaysOnly: boolean;
  dailyCap: number;
  cooldownMinutes: number;
  maxCallSeconds: number;
};

export type VoiceAgentRecentCall = {
  id: string;
  createdAt: string;
  reason: string;
  status: string;
  blockedReason: string | null;
  ticketNumber: string | null;
  calleeName: string | null;
  durationSeconds: number | null;
  error: string | null;
  connectionName: string | null;
  fallbackNote: string | null;
};

/** One connection as the panel sees it: which keys are saved, never the keys. */
export type VoiceConnectionView = ConnectionState & { webhookUrl: string };

export type VoiceAgentPanel = {
  values: VoiceAgentSettingsValues;
  timeZone: string;
  /** In saved order, which is the order they are tried within their section. */
  connections: VoiceConnectionView[];
  /** For the SAVED setup: could a real notification ring anyone? */
  readiness: VoiceReadiness;
  encryptionKeyOk: boolean;
  roleNames: string[];
  callsLast24h: number;
  recent: VoiceAgentRecentCall[];
  canUpdate: boolean;
  /** Last four digits of the viewer's own number, for the test-call button. */
  yourPhoneLast4: string | null;
};

export async function loadVoiceAgentPanel(): Promise<VoiceAgentPanel> {
  const caller = await requireSessionUser();
  const access = await settingsAccessFor(caller);
  if (!access.viewTechnical) throw new ForbiddenError();

  const cfg = await loadVoiceConfig();
  const states = await loadConnectionStates(cfg.connections);
  const encryptionKeyOk = encryptionKeyAvailable();

  const roleRows = await db.select({ name: roles.name }).from(roles).orderBy(roles.name);
  const [{ n: callsLast24h }] = await db
    .select({ n: count() })
    .from(voiceCalls)
    .where(
      and(
        ne(voiceCalls.status, "blocked"),
        ne(voiceCalls.reason, "test"),
        gt(voiceCalls.createdAt, new Date(Date.now() - 24 * 60 * 60_000)),
      ),
    );

  const recentRows = await db
    .select({
      id: voiceCalls.id,
      createdAt: voiceCalls.createdAt,
      reason: voiceCalls.reason,
      status: voiceCalls.status,
      blockedReason: voiceCalls.blockedReason,
      ticketNumber: tickets.ticketNumber,
      calleeName: users.name,
      durationSeconds: voiceCalls.durationSeconds,
      error: voiceCalls.error,
      connectionName: voiceCalls.connectionName,
      fallbackNote: voiceCalls.fallbackNote,
    })
    .from(voiceCalls)
    .leftJoin(tickets, eq(tickets.id, voiceCalls.ticketId))
    .leftJoin(users, eq(users.id, voiceCalls.userId))
    .orderBy(desc(voiceCalls.createdAt))
    .limit(15);

  const [me] = await db
    .select({ phone: users.phone })
    .from(users)
    .where(eq(users.id, caller.id))
    .limit(1);
  const phone = me?.phone?.trim() ?? "";

  return {
    values: {
      enabled: cfg.enabled,
      callRoles: [...cfg.callRoles],
      callOnAssignment: cfg.callOnAssignment,
      callOnOverdue: cfg.callOnOverdue,
      windowStartHour: cfg.windowStartHour,
      windowEndHour: cfg.windowEndHour,
      workingDaysOnly: cfg.workingDaysOnly,
      dailyCap: cfg.dailyCap,
      cooldownMinutes: cfg.cooldownMinutes,
      maxCallSeconds: cfg.maxCallSeconds,
    },
    timeZone: cfg.timeZone,
    connections: states.map((c) => ({
      ...c,
      webhookUrl: `${getAppUrl()}/api/voice/webhook?c=${c.id}`,
    })),
    readiness: computeReadiness(states, encryptionKeyOk),
    encryptionKeyOk,
    roleNames: roleRows.map((r) => r.name).filter((n) => n !== "Customer"),
    callsLast24h,
    recent: recentRows.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
    })),
    canUpdate: access.updateTechnical,
    yourPhoneLast4: phone.length >= 4 ? phone.slice(-4) : null,
  };
}

// ── Saving the settings ───────────────────────────────────────────────────

const KEY_FOR_FIELD = {
  enabled: "voice_agent.enabled",
  callRoles: "voice_agent.call_roles",
  callOnAssignment: "voice_agent.call_on_assignment",
  callOnOverdue: "voice_agent.call_on_overdue",
  windowStartHour: "voice_agent.window_start_hour",
  windowEndHour: "voice_agent.window_end_hour",
  workingDaysOnly: "voice_agent.working_days_only",
  dailyCap: "voice_agent.daily_cap",
  cooldownMinutes: "voice_agent.cooldown_minutes",
  maxCallSeconds: "voice_agent.max_call_seconds",
} as const satisfies Record<keyof VoiceAgentSettingsValues, SettingKey>;

export async function saveVoiceAgentSettings(
  input: VoiceAgentSettingsValues,
): Promise<VoiceActionResult> {
  const g = await gate();
  if (!g.ok) return g.result;

  // Validate every field against the SAME rules the settings registry holds.
  const clean: Record<string, unknown> = {};
  for (const field of Object.keys(KEY_FOR_FIELD) as (keyof VoiceAgentSettingsValues)[]) {
    const key = KEY_FOR_FIELD[field];
    const parsed = SETTING_SCHEMAS[key].safeParse(input[field]);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? `Invalid ${field}` };
    }
    clean[key] = parsed.data;
  }

  // Switching it ON is the one change with consequences, so it has to make
  // sense: a working setup, a window that isn't empty, someone it may call.
  if (input.enabled) {
    const states = await loadConnectionStates((await loadVoiceConfig()).connections);
    if (!computeReadiness(states, encryptionKeyAvailable()).ready) {
      return {
        ok: false,
        error: "It can't be switched on yet — add a connection, complete it and switch it on first.",
      };
    }
    if (input.windowStartHour === input.windowEndHour) {
      return { ok: false, error: "The calling window is empty. Choose different start and end hours." };
    }
    if (input.callRoles.length === 0) {
      return { ok: false, error: "Choose at least one role the agent may call." };
    }
  }

  const keys = Object.values(KEY_FOR_FIELD);
  const beforeRows = await db.select({ key: settingsTable.key, value: settingsTable.value }).from(settingsTable);
  const before: Record<string, unknown> = {};
  for (const r of beforeRows) if ((keys as string[]).includes(r.key)) before[r.key] = r.value;

  await transactional(async (tx) => {
    for (const key of keys) {
      await tx
        .insert(settingsTable)
        .values({ key, value: clean[key] as object, updatedById: g.callerId, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: settingsTable.key,
          set: { value: clean[key] as object, updatedById: g.callerId, updatedAt: new Date() },
        });
    }
  });

  // One entry for the whole save, secrets not involved (they never pass here).
  await audit({
    actorId: g.callerId,
    action: "voice_agent.settings_update",
    targetType: "setting",
    targetId: "voice_agent",
    before,
    after: clean,
  });

  revalidatePath("/admin/settings");
  return { ok: true };
}

// ── Connections (each with its own keys) ──────────────────────────────────

export type VoiceConnectionInput = Omit<VoiceConnection, "id"> & { id?: string };
export type VoiceSecretInput = Partial<Record<VoiceSecretField, string>>;

const GONE = "That connection no longer exists. Reload the page.";

async function writeConnections(list: VoiceConnection[], actorId: string): Promise<void> {
  await db
    .insert(settingsTable)
    .values({ key: "voice_agent.connections", value: list, updatedById: actorId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: settingsTable.key,
      set: { value: list, updatedById: actorId, updatedAt: new Date() },
    });
  revalidatePath("/admin/settings");
}

/**
 * Add a connection or change one, with any keys typed alongside it. A key left
 * blank keeps the saved one.
 */
export async function saveVoiceConnection(
  input: VoiceConnectionInput,
  secrets: VoiceSecretInput = {},
): Promise<VoiceActionResult> {
  const g = await gate();
  if (!g.ok) return g.result;

  const { connections } = await loadVoiceConfig();
  const existing = input.id ? connections.find((c) => c.id === input.id) : undefined;
  if (input.id && !existing) return { ok: false, error: GONE };
  if (existing && existing.provider !== input.provider) {
    return { ok: false, error: "A connection can't change provider. Add a new one instead." };
  }
  if (!existing && connections.length >= MAX_CONNECTIONS) {
    return { ok: false, error: `At most ${MAX_CONNECTIONS} connections.` };
  }

  const parsed = voiceConnectionSchema.safeParse({
    ...input,
    id: existing?.id ?? randomUUID().replace(/-/g, "").slice(0, 16),
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid connection." };
  }
  const connection = parsed.data;
  const info = PROVIDER_INFO[connection.provider];
  if (info.agentIdRule && connection.agentId !== "" && !info.agentIdRule.pattern.test(connection.agentId)) {
    return { ok: false, error: info.agentIdRule.message };
  }

  // Check every key before writing anything, so a bad one leaves no half-save.
  const typed = Object.entries(secrets).filter(([, v]) => (v ?? "").trim() !== "") as [
    VoiceSecretField,
    string,
  ][];
  for (const [field, value] of typed) {
    if (!(VOICE_SECRET_FIELDS as readonly string[]).includes(field) || !info.fields[field]) {
      return { ok: false, error: "Unknown field." };
    }
    const problem = secretProblem(value);
    if (problem) return { ok: false, error: problem };
  }
  for (const [field, value] of typed) {
    const saved = await saveSecret(connection, field, value, g.callerId);
    if (!saved.ok) return saved;
  }

  await writeConnections(
    existing
      ? connections.map((c) => (c.id === connection.id ? connection : c))
      : [...connections, connection],
    g.callerId,
  );
  // The audit entry names WHICH keys changed — never what they are.
  await audit({
    actorId: g.callerId,
    action: "voice_agent.connection_save",
    targetType: "setting",
    targetId: `voice_agent.connection.${connection.id}`,
    before: existing,
    after: { ...connection, keysChanged: typed.map(([field]) => field) },
  });
  return { ok: true };
}

/** Removes the connection and its saved keys. */
export async function removeVoiceConnection(id: string): Promise<VoiceActionResult> {
  const g = await gate();
  if (!g.ok) return g.result;
  const { connections } = await loadVoiceConfig();
  const target = connections.find((c) => c.id === id);
  if (!target) return { ok: false, error: GONE };

  await writeConnections(connections.filter((c) => c.id !== id), g.callerId);
  for (const field of VOICE_SECRET_FIELDS) await clearSecret(target, field);
  await audit({
    actorId: g.callerId,
    action: "voice_agent.connection_remove",
    targetType: "setting",
    targetId: `voice_agent.connection.${id}`,
    before: target,
  });
  return { ok: true };
}

/** Move a connection one place earlier or later among those of its own kind. */
export async function moveVoiceConnection(
  id: string,
  direction: "up" | "down",
): Promise<VoiceActionResult> {
  const g = await gate();
  if (!g.ok) return g.result;
  const { connections } = await loadVoiceConfig();
  const target = connections.find((c) => c.id === id);
  if (!target) return { ok: false, error: GONE };

  const peers = connections.filter((c) => kindOf(c) === kindOf(target));
  const swapWith = peers[peers.indexOf(target) + (direction === "up" ? -1 : 1)];
  if (!swapWith) return { ok: true }; // already at that end

  const next = connections.map((c) => (c === target ? swapWith : c === swapWith ? target : c));
  await writeConnections(next, g.callerId);
  await audit({
    actorId: g.callerId,
    action: "voice_agent.connection_reorder",
    targetType: "setting",
    targetId: "voice_agent.connections",
    after: { order: next.map((c) => c.name) },
  });
  return { ok: true };
}

// ── Test call ─────────────────────────────────────────────────────────────

export type VoiceTestResult =
  | { ok: true; message: string }
  | { ok: false; error: string; reauthRequired?: true };

const BLOCKED_MESSAGES: Record<string, string> = {
  not_configured: "That connection isn't complete yet — see what it says it needs.",
  no_phone: "Your account has no phone number. Add one to your profile, then try again.",
  invalid_phone:
    "Your phone number isn't in international format (for example +14165550123). Fix it in your profile, then try again.",
  test_rate: "You have already placed the most test calls allowed in an hour. Try again later.",
  role_not_allowed: "Your account can't be called.",
};

/**
 * Places a test call to the person pressing the button — nobody else. With an
 * id, through that connection only; without, through the whole chain.
 */
export async function sendVoiceTestCall(connectionId?: string): Promise<VoiceTestResult> {
  const g = await gate();
  if (!g.ok) return g.result as VoiceTestResult;

  const result = await requestVoiceCall({
    userId: g.callerId,
    reason: "test",
    requestedById: g.callerId,
    connectionId,
  });
  revalidatePath("/admin/settings");
  if (!result.ok) {
    if (result.reason === "provider_error") {
      return { ok: false, error: `The call was not accepted. ${result.error ?? "No reason given."}` };
    }
    if (result.reason === "not_configured" && !connectionId) {
      return { ok: false, error: "No connection is complete and switched on yet." };
    }
    return { ok: false, error: BLOCKED_MESSAGES[result.reason] ?? "The call was not placed." };
  }
  const placed =
    result.provider === "simulated"
      ? `Simulated test call recorded through ${result.connectionName} — nobody was phoned.`
      : `Test call placed through ${result.connectionName}. Your phone should ring shortly.`;
  return {
    ok: true,
    message: result.note ? `${placed} Refused first: ${result.note}` : placed,
  };
}
