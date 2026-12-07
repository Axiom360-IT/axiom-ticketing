"use client";

import { type FormEvent, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ArrowDown, ArrowUp } from "lucide-react";
import {
  moveVoiceConnection,
  removeVoiceConnection,
  saveVoiceAgentSettings,
  saveVoiceConnection,
  sendVoiceTestCall,
  type VoiceAgentPanel as PanelData,
  type VoiceAgentSettingsValues,
  type VoiceConnectionView,
} from "@/app/actions/voice-agent";
import { useReauthGate } from "@/components/shared/use-reauth-gate";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { callingOrder, kindOf } from "@/lib/voice/connections";
import {
  MAX_ATTEMPTS_PER_CALL,
  MAX_CONNECTIONS,
  VOICE_PROVIDER_IDS,
  type VoiceProviderId,
  type VoiceSecretField,
} from "@/lib/voice/constants";
import { type MissingPiece, PROVIDER_INFO } from "@/lib/voice/provider-info";
import { cn } from "@/lib/utils";
import { SaveRow } from "./save-button";

// Settings → Voice agent. The server decides what a person may see and change
// (this page is only reachable with the technical-settings permission, and
// every action re-checks it); `canUpdate` here only greys out what would be
// refused anyway.
//
// Two lists of connections: the voice agents that hold a conversation, and the
// Twilio phone line. API keys and webhook secrets are WRITE-ONLY: typed in,
// sent to the server, encrypted, and never sent back. The panel only ever
// learns "saved, ending 1234". Each connection has its own.

const hint = "text-xs text-zinc-500 dark:text-zinc-400";
const warning = "text-xs text-amber-700 dark:text-amber-400";
// A command to copy, not a sentence to translate.
const KEY_COMMAND = "openssl rand -base64 32";
const selectClass =
  "w-full max-w-sm rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500";

type Kind = "agent" | "phone";

export function VoiceAgentPanel({ panel }: { panel: PanelData }) {
  const t = useTranslations("settings.voiceAgent");
  const { readiness, canUpdate } = panel;
  const first = callingOrder(
    panel.connections.filter((c) => c.enabled && c.missing.length === 0),
  )[0];

  return (
    <div className="space-y-4">
      {/* Status */}
      <Card>
        <CardHeader>
          <CardTitle>{t("title")}</CardTitle>
          <CardDescription>{t("subtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <p
            className={cn(
              "text-sm font-medium",
              readiness.ready
                ? "text-emerald-700 dark:text-emerald-400"
                : "text-amber-700 dark:text-amber-400",
            )}
          >
            {readiness.ready ? t("status.ready") : t("status.notReady")}
          </p>
          {!readiness.ready ? (
            <ul className="list-disc pl-5 text-sm text-zinc-700 dark:text-zinc-300">
              {readiness.missing.map((m) => (
                <li key={m}>{t(`missing.${m}`)}</li>
              ))}
            </ul>
          ) : null}
          {first?.provider === "simulated" ? (
            <p className={warning}>{t("status.simulatedFirst")}</p>
          ) : null}
          <p className={hint}>
            {panel.values.enabled ? t("status.on") : t("status.off")}{" "}
            {t("status.calls24h", { count: panel.callsLast24h })}
          </p>
          <p className={hint}>{t("status.order", { count: MAX_ATTEMPTS_PER_CALL })}</p>
          {!canUpdate ? <p className={hint}>{t("readOnly")}</p> : null}
        </CardContent>
      </Card>

      <EncryptionKeyCard ok={panel.encryptionKeyOk} />
      <ConnectionSection kind="agent" panel={panel} />
      <ConnectionSection kind="phone" panel={panel} />
      <RulesForm panel={panel} />
      <TestAndRecent panel={panel} />
    </div>
  );
}

// ── The one setting that cannot be entered here ───────────────────────────

function EncryptionKeyCard({ ok }: { ok: boolean }) {
  const t = useTranslations("settings.voiceAgent.encryptionKey");
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{ok ? t("ok") : t("missing")}</CardDescription>
      </CardHeader>
      <CardContent>
        <details open={!ok} className="text-sm text-zinc-700 dark:text-zinc-300">
          <summary className="cursor-pointer">{t("how")}</summary>
          <ol className="mt-2 list-decimal space-y-1 pl-5">
            <li>
              {t("step1")}{" "}
              <code className="rounded bg-zinc-100 px-1 dark:bg-zinc-800">{KEY_COMMAND}</code>
            </li>
            <li>{t("step2")}</li>
            <li>{t("step3")}</li>
            <li>{t("step4")}</li>
          </ol>
        </details>
      </CardContent>
    </Card>
  );
}

// ── Connections ───────────────────────────────────────────────────────────

function ConnectionSection({ kind, panel }: { kind: Kind; panel: PanelData }) {
  const t = useTranslations("settings.voiceAgent.connections");
  const offered = VOICE_PROVIDER_IDS.filter((id) => PROVIDER_INFO[id].kind === kind);
  const list = panel.connections.filter((c) => kindOf(c) === kind);
  const [choice, setChoice] = useState<VoiceProviderId>(offered[0]);
  const [adding, setAdding] = useState<VoiceProviderId | null>(null);
  const full = panel.connections.length >= MAX_CONNECTIONS;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t(`${kind}.title`)}</CardTitle>
        <CardDescription>{t(`${kind}.description`)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {list.length === 0 && !adding ? <p className={hint}>{t(`${kind}.empty`)}</p> : null}
        {list.map((c, i) => (
          <ConnectionCard
            key={c.id}
            panel={panel}
            provider={c.provider}
            connection={c}
            position={i}
            of={list.length}
          />
        ))}
        {adding ? (
          <ConnectionCard
            key={`new-${adding}`}
            panel={panel}
            provider={adding}
            onClose={() => setAdding(null)}
          />
        ) : panel.canUpdate && !full ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              {offered.length > 1 ? (
                <select
                  aria-label={t("providerLabel")}
                  value={choice}
                  onChange={(e) => setChoice(e.target.value as VoiceProviderId)}
                  className={selectClass}
                >
                  {offered.map((id) => (
                    <option key={id} value={id}>
                      {PROVIDER_INFO[id].label}
                    </option>
                  ))}
                </select>
              ) : null}
              <Button type="button" onClick={() => setAdding(choice)}>
                {t(`${kind}.add`)}
              </Button>
            </div>
            <p className={hint}>
              {t("freeTesting", { info: PROVIDER_INFO[choice].freeTesting })}
            </p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** One account at one vendor. Without `connection`, a new one being added. */
function ConnectionCard({
  panel,
  provider,
  connection,
  position = 0,
  of = 1,
  onClose,
}: {
  panel: PanelData;
  provider: VoiceProviderId;
  connection?: VoiceConnectionView;
  position?: number;
  of?: number;
  onClose?: () => void;
}) {
  const t = useTranslations("settings.voiceAgent.connections");
  const router = useRouter();
  const { runWithReauth, gate } = useReauthGate();
  const info = PROVIDER_INFO[provider];
  const [v, setV] = useState({
    name: connection?.name ?? info.label,
    enabled: connection?.enabled ?? true,
    agentId: connection?.agentId ?? "",
    phoneNumberId: connection?.phoneNumberId ?? "",
    fromNumber: connection?.fromNumber ?? "",
  });
  const [keys, setKeys] = useState({ apiKey: "", webhookSecret: "" });
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [pending, startTransition] = useTransition();
  const disabled = !panel.canUpdate || pending;
  const idPrefix = `va-${connection?.id ?? "new"}`;

  function run(
    action: () => ReturnType<typeof removeVoiceConnection>,
    onDone: () => void = () => {},
  ) {
    setError(null);
    setMessage(null);
    setSaved(false);
    startTransition(async () => {
      const res = await runWithReauth(action, "settings");
      if (!res.ok) {
        setError(res.error);
        return;
      }
      onDone();
      router.refresh();
    });
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    run(
      () => saveVoiceConnection({ id: connection?.id, provider, ...v }, keys),
      () => {
        setKeys({ apiKey: "", webhookSecret: "" });
        setSaved(true);
        onClose?.();
      },
    );
  }

  function test(id: string) {
    setError(null);
    setMessage(null);
    setSaved(false);
    startTransition(async () => {
      const res = await runWithReauth(() => sendVoiceTestCall(id), "settings");
      if (res.ok) setMessage(res.message);
      else setError(res.error);
      router.refresh();
    });
  }

  const missingLabel = (m: MissingPiece) =>
    m === "phoneLine" ? t("needsPhoneLine") : (info.fields[m]?.label ?? m);

  const textField = (name: "agentId" | "phoneNumberId" | "fromNumber") => {
    const field = info.fields[name];
    if (!field) return null;
    return (
      <div className="space-y-1.5 max-w-sm">
        <Label htmlFor={`${idPrefix}-${name}`}>{field.label}</Label>
        <Input
          id={`${idPrefix}-${name}`}
          name={name}
          value={v[name]}
          disabled={disabled}
          onChange={(e) => setV({ ...v, [name]: e.target.value })}
          maxLength={200}
          autoComplete="off"
        />
        <p className={hint}>{field.hint}</p>
      </div>
    );
  };

  const keyField = (name: VoiceSecretField) => {
    const field = info.fields[name];
    if (!field) return null;
    const meta = connection?.secrets[name];
    return (
      <div className="space-y-1.5 max-w-sm">
        <Label htmlFor={`${idPrefix}-${name}`}>{field.label}</Label>
        <p className="text-sm">
          {meta?.set ? (
            <span className="text-emerald-700 dark:text-emerald-400">
              {t("savedEnding", { last4: `••••${meta.last4 ?? ""}` })}
            </span>
          ) : (
            <span className="text-zinc-500 dark:text-zinc-400">{t("notSaved")}</span>
          )}
        </p>
        {/* type=password + autoComplete=off: a browser must not offer to
            remember an API key, and it must not show on screen. */}
        <Input
          id={`${idPrefix}-${name}`}
          name={name}
          type="password"
          autoComplete="off"
          value={keys[name]}
          disabled={disabled || !panel.encryptionKeyOk}
          onChange={(e) => setKeys({ ...keys, [name]: e.target.value })}
          placeholder={meta?.set ? t("keepPlaceholder") : t("pastePlaceholder")}
        />
        <p className={hint}>{field.hint}</p>
      </div>
    );
  };

  const complete = connection !== undefined && connection.missing.length === 0;

  return (
    <div className="rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">
          {connection ? connection.name : t("newTitle", { provider: info.label })}
          {connection ? <span className={cn("ml-2 font-normal", hint)}>{info.label}</span> : null}
        </p>
        {connection ? (
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "text-xs font-medium",
                !connection.enabled
                  ? "text-zinc-500"
                  : complete
                    ? "text-emerald-700 dark:text-emerald-400"
                    : "text-amber-700 dark:text-amber-400",
              )}
            >
              {!connection.enabled ? t("off") : complete ? t("ready") : t("incomplete")}
            </span>
            {panel.canUpdate && of > 1 ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending || position === 0}
                  onClick={() => run(() => moveVoiceConnection(connection.id, "up"))}
                  aria-label={t("moveUp", { name: connection.name })}
                >
                  <ArrowUp className="size-4" aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending || position === of - 1}
                  onClick={() => run(() => moveVoiceConnection(connection.id, "down"))}
                  aria-label={t("moveDown", { name: connection.name })}
                >
                  <ArrowDown className="size-4" aria-hidden />
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      {connection && !complete ? (
        <p className={warning}>
          {t("needs", { list: connection.missing.map(missingLabel).join(", ") })}
        </p>
      ) : null}

      <details open={!complete} className="mt-2">
        <summary className="cursor-pointer text-sm">{t("details")}</summary>
        <form onSubmit={onSubmit} noValidate className="mt-3 space-y-4">
          <p className={hint}>{info.description}</p>
          <p className={hint}>{info.setup}</p>
          {provider !== "simulated" ? <p className={warning}>{t("untested")}</p> : null}

          <div className="space-y-1.5 max-w-sm">
            <Label htmlFor={`${idPrefix}-name`}>{t("nameLabel")}</Label>
            <Input
              id={`${idPrefix}-name`}
              name="name"
              value={v.name}
              disabled={disabled}
              onChange={(e) => setV({ ...v, name: e.target.value })}
              maxLength={60}
            />
          </div>
          {textField("agentId")}
          {keyField("apiKey")}
          {textField("phoneNumberId")}
          {textField("fromNumber")}
          {keyField("webhookSecret")}

          {connection ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-url`}>{t("webhookUrlLabel")}</Label>
              <Input id={`${idPrefix}-url`} value={connection.webhookUrl} readOnly />
            </div>
          ) : null}

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={v.enabled}
              disabled={disabled}
              onChange={(e) => setV({ ...v, enabled: e.target.checked })}
            />
            {t("enabledLabel")}
          </label>

          {panel.canUpdate ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={pending}>
                {t("save")}
              </Button>
              {connection ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={pending || !complete || panel.yourPhoneLast4 === null}
                    onClick={() => test(connection.id)}
                  >
                    {t("test")}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={pending}
                    onClick={() =>
                      confirmingRemove
                        ? run(() => removeVoiceConnection(connection.id))
                        : setConfirmingRemove(true)
                    }
                  >
                    {confirmingRemove ? t("confirmRemove") : t("remove")}
                  </Button>
                </>
              ) : (
                <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
                  {t("cancel")}
                </Button>
              )}
            </div>
          ) : null}
        </form>
      </details>
      <SaveRow pending={pending} saved={saved} error={error} />
      {message ? (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {message}
        </p>
      ) : null}
      {gate}
    </div>
  );
}

// ── The rules ─────────────────────────────────────────────────────────────

function RulesForm({ panel }: { panel: PanelData }) {
  const t = useTranslations("settings.voiceAgent");
  const router = useRouter();
  const { runWithReauth, gate } = useReauthGate();
  const [v, setV] = useState<VoiceAgentSettingsValues>(panel.values);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();
  const disabled = !panel.canUpdate || pending;
  const set = <K extends keyof VoiceAgentSettingsValues>(k: K, val: VoiceAgentSettingsValues[K]) =>
    setV((prev) => ({ ...prev, [k]: val }));

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    startTransition(async () => {
      const res = await runWithReauth(() => saveVoiceAgentSettings(v), "settings");
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setSaved(true);
      router.refresh();
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      <Card>
        <CardHeader>
          <CardTitle>{t("rules.title")}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={v.enabled}
                disabled={disabled}
                onChange={(e) => set("enabled", e.target.checked)}
              />
              {t("rules.enabledLabel")}
            </label>
            <p className={hint}>{t("rules.enabledHint")}</p>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={v.callOnAssignment}
              disabled={disabled}
              onChange={(e) => set("callOnAssignment", e.target.checked)}
            />
            {t("rules.onAssignment")}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={v.callOnOverdue}
              disabled={disabled}
              onChange={(e) => set("callOnOverdue", e.target.checked)}
            />
            {t("rules.onOverdue")}
          </label>

          <div className="space-y-1.5">
            <p className="text-sm font-medium">{t("rules.rolesLabel")}</p>
            <ul className="flex flex-wrap gap-2">
              {panel.roleNames.map((role) => {
                const checked = v.callRoles.includes(role);
                return (
                  <li key={role}>
                    <label
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-sm",
                        checked
                          ? "border-blue-400 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-200"
                          : "border-zinc-200 text-zinc-700 dark:border-zinc-800 dark:text-zinc-300",
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        className="size-3.5 accent-blue-600"
                        onChange={(e) =>
                          set(
                            "callRoles",
                            e.target.checked
                              ? [...v.callRoles, role]
                              : v.callRoles.filter((r) => r !== role),
                          )
                        }
                      />
                      {role}
                    </label>
                  </li>
                );
              })}
            </ul>
            <p className={hint}>{t("rules.rolesHint")}</p>
          </div>

          <div className="space-y-1.5">
            <p className="text-sm font-medium">{t("rules.windowLabel")}</p>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={0}
                max={23}
                value={v.windowStartHour}
                disabled={disabled}
                onChange={(e) => set("windowStartHour", Number(e.target.value))}
                className="w-20"
                aria-label={t("rules.windowLabel")}
              />
              <span className="text-sm text-zinc-500">{t("rules.windowTo")}</span>
              <Input
                type="number"
                min={1}
                max={24}
                value={v.windowEndHour}
                disabled={disabled}
                onChange={(e) => set("windowEndHour", Number(e.target.value))}
                className="w-20"
                aria-label={t("rules.windowLabel")}
              />
            </div>
            <p className={hint}>{t("rules.windowHint", { timeZone: panel.timeZone })}</p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={v.workingDaysOnly}
                disabled={disabled}
                onChange={(e) => set("workingDaysOnly", e.target.checked)}
              />
              {t("rules.workingDaysOnly")}
            </label>
          </div>

          <NumberRow
            id="va-cap"
            label={t("rules.dailyCapLabel")}
            hintText={t("rules.dailyCapHint")}
            value={v.dailyCap}
            min={0}
            max={1000}
            disabled={disabled}
            onChange={(n) => set("dailyCap", n)}
          />
          <NumberRow
            id="va-cooldown"
            label={t("rules.cooldownLabel")}
            hintText={t("rules.cooldownHint")}
            value={v.cooldownMinutes}
            min={0}
            max={1440}
            disabled={disabled}
            onChange={(n) => set("cooldownMinutes", n)}
          />
          <NumberRow
            id="va-max"
            label={t("rules.maxCallLabel")}
            hintText={t("rules.maxCallHint")}
            value={v.maxCallSeconds}
            min={30}
            max={1800}
            disabled={disabled}
            onChange={(n) => set("maxCallSeconds", n)}
          />

          {panel.canUpdate ? (
            <SaveRow pending={pending} saved={saved} error={error} />
          ) : null}
          {panel.canUpdate ? (
            <Button type="submit" disabled={pending}>
              {t("save")}
            </Button>
          ) : null}
          {gate}
        </CardContent>
      </Card>
    </form>
  );
}

function NumberRow({
  id,
  label,
  hintText,
  value,
  min,
  max,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hintText: string;
  value: number;
  min: number;
  max: number;
  disabled: boolean;
  onChange: (n: number) => void;
}) {
  return (
    <div className="space-y-1.5 max-w-sm">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <p className={hint}>{hintText}</p>
    </div>
  );
}

// ── Test call and the log ─────────────────────────────────────────────────

function TestAndRecent({ panel }: { panel: PanelData }) {
  const t = useTranslations("settings.voiceAgent");
  const router = useRouter();
  const { runWithReauth, gate } = useReauthGate();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const canTest = panel.canUpdate && panel.readiness.ready && panel.yourPhoneLast4 !== null;

  function test() {
    setMessage(null);
    setError(null);
    startTransition(async () => {
      const res = await runWithReauth(() => sendVoiceTestCall(), "settings");
      if (res.ok) setMessage(res.message);
      else setError(res.error);
      router.refresh();
    });
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>{t("test.title")}</CardTitle>
          <CardDescription>{t("test.description")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <Button type="button" onClick={test} disabled={!canTest || pending}>
            {t("test.button")}
          </Button>
          <p className={hint}>
            {panel.yourPhoneLast4
              ? t("test.yourNumber", { last4: `••••${panel.yourPhoneLast4}` })
              : t("test.noNumber")}
            {!panel.readiness.ready ? ` ${t("test.needsSetup")}` : ""}
          </p>
          {message ? (
            <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
              {message}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {error}
            </p>
          ) : null}
          {gate}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("recent.title")}</CardTitle>
        </CardHeader>
        <CardContent>
          {panel.recent.length === 0 ? (
            <p className={hint}>{t("recent.empty")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-zinc-500 dark:text-zinc-400">
                  <tr>
                    <th className="py-1 pr-3 font-medium">{t("recent.when")}</th>
                    <th className="py-1 pr-3 font-medium">{t("recent.why")}</th>
                    <th className="py-1 pr-3 font-medium">{t("recent.who")}</th>
                    <th className="py-1 pr-3 font-medium">{t("recent.ticket")}</th>
                    <th className="py-1 pr-3 font-medium">{t("recent.via")}</th>
                    <th className="py-1 font-medium">{t("recent.result")}</th>
                  </tr>
                </thead>
                <tbody>
                  {panel.recent.map((c) => (
                    <tr key={c.id} className="border-t border-zinc-200 dark:border-zinc-800">
                      <td className="py-1.5 pr-3 whitespace-nowrap">
                        {/* UTC, so the server and the browser print the same text. */}
                        {c.createdAt.slice(0, 16).replace("T", " ")}
                      </td>
                      <td className="py-1.5 pr-3">{t(`reasons.${c.reason}` as never)}</td>
                      <td className="py-1.5 pr-3">{c.calleeName ?? "—"}</td>
                      <td className="py-1.5 pr-3">{c.ticketNumber ?? "—"}</td>
                      <td className="py-1.5 pr-3">{c.connectionName ?? "—"}</td>
                      <td className="py-1.5">
                        {t(`statuses.${c.status}` as never)}
                        {c.status === "blocked" && c.blockedReason
                          ? ` — ${t(`blocked.${c.blockedReason}` as never)}`
                          : ""}
                        {c.status === "failed" && c.error ? ` — ${c.error}` : ""}
                        {c.fallbackNote ? (
                          <p className={hint}>{t("recent.refusedFirst", { note: c.fallbackNote })}</p>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </>
  );
}
