import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { BrandingForm } from "@/components/settings/branding-form";
import { LogoUpload } from "@/components/settings/logo-upload";
import { EmailTemplateEditor } from "@/components/settings/email-template-editor";
import { loadEmailTemplateViews } from "@/lib/email/template-fields";
import { loadBranding } from "@/lib/branding/load";
import { BusinessHoursForm } from "@/components/settings/business-hours-form";
import { HolidaysList } from "@/components/settings/holidays-list";
import { RateLimitForm } from "@/components/settings/rate-limit-form";
import {
  BooleanSettingForm,
  NumberSettingForm,
  SelectSettingForm,
  StringSettingForm,
} from "@/components/settings/scalar-form";
import { SlaTargetsForm } from "@/components/settings/sla-form";
import { RoleChecklistForm } from "@/components/settings/role-checklist-form";
import { StringListForm } from "@/components/settings/string-list-form";
import { VoiceAgentPanel } from "@/components/settings/voice-agent-panel";
import { loadVoiceAgentPanel } from "@/app/actions/voice-agent";
import { loadSettingsSnapshot } from "@/app/actions/settings";
import { db } from "@/lib/db/client";
import { roles } from "@/lib/db/schema/rbac";
import { ne } from "drizzle-orm";
import { DEFAULT_BRANDING, isAccentKey, isGradientKey } from "@/lib/branding/presets";
import { getSessionUser } from "@/lib/auth/session";
import { settingsAccessFor } from "@/lib/settings-access";
import { cn } from "@/lib/utils";
import { SUPER_ADMIN_ROLE } from "@/lib/auth/rank";

const PUBLIC_RATE_LIMITS = [
  "rate_limits.public_submit",
  "rate_limits.login",
  "rate_limits.password_reset",
  "rate_limits.guest_portal",
] as const;

const AUTH_RATE_LIMITS = [
  "rate_limits.authenticated.create_ticket",
  "rate_limits.authenticated.reply",
  "rate_limits.authenticated.internal_note",
  "rate_limits.authenticated.escalate",
  "rate_limits.authenticated.create_proc",
  "rate_limits.authenticated.create_user",
  "rate_limits.authenticated.create_role",
  "rate_limits.authenticated.update_setting",
] as const;

const SETTINGS_TABS = [
  "operations",
  "tickets",
  "billing",
  "email",
  "security",
  "branding",
  "email-templates",
  "voice-agent",
] as const;
type SettingsTab = (typeof SETTINGS_TABS)[number];

// Which tier each tab belongs to. `mixed` is the Email tab: sender identity and
// the inbound address are technical, the moderation and allow-list policy are
// business, so the tab opens for either and each card checks its own tier.
const TAB_LABEL_KEY = {
  operations: "tabOperations",
  tickets: "tabTickets",
  billing: "tabBilling",
  email: "tabEmail",
  security: "tabSecurity",
  branding: "tabBranding",
  "email-templates": "tabEmailTemplates",
  "voice-agent": "tabVoiceAgent",
} as const satisfies Record<SettingsTab, string>;

const TAB_TIER: Record<SettingsTab, "business" | "technical" | "mixed"> = {
  operations: "business",
  tickets: "business",
  billing: "business",
  email: "mixed",
  security: "technical",
  branding: "business",
  "email-templates": "business",
  // Phones people and costs money per call; holds a provider key. Technical.
  "voice-agent": "technical",
};

function num(v: unknown, fallback: number): number {
  return typeof v === "number" ? v : fallback;
}
function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}
function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}
function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
function rateLimitObj(v: unknown): Record<string, number> {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const out: Record<string, number> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === "number") out[k] = val;
    }
    return out;
  }
  return {};
}

type SearchParams = Promise<{ tab?: string }>;

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/admin/login");
  // Two tiers of settings, each with its own view permission. Either opens the
  // page; WHICH tabs and cards appear depends on which the user holds. The
  // values themselves are filtered again on the server in
  // loadSettingsSnapshot, so hiding a card here is presentation, not the
  // boundary.
  const access = await settingsAccessFor(user);
  if (!access.viewAny) {
    redirect("/admin");
  }

  const tabVisible = (t: SettingsTab): boolean => {
    switch (TAB_TIER[t]) {
      case "business":
        return access.viewBusiness;
      case "technical":
        return access.viewTechnical;
      case "mixed":
        return access.viewAny;
    }
  };
  const visibleTabs = SETTINGS_TABS.filter(tabVisible);

  const sp = await searchParams;
  const requestedTab = (SETTINGS_TABS as readonly string[]).includes(
    sp.tab ?? "",
  )
    ? (sp.tab as SettingsTab)
    : null;
  // A tab the user cannot see is not an error — land on the first one they can.
  const tab: SettingsTab =
    requestedTab && visibleTabs.includes(requestedTab)
      ? requestedTab
      : (visibleTabs[0] ?? "operations");

  const snapshot = await loadSettingsSnapshot();
  const v = snapshot.values;

  // Staff role names for the SLA-breach recipient picker (Operations tab only).
  const staffRoles =
    tab === "operations"
      ? (
          await db
            .select({ name: roles.name })
            .from(roles)
            .where(ne(roles.name, "Customer"))
            .orderBy(roles.name)
        ).map((r) => r.name)
      : [];

  // Email-template copy, loaded only for its own tab — 33 templates worth of
  // fields has no business being fetched while someone edits SLA hours.
  const emailTemplates =
    tab === "email-templates" ? await loadEmailTemplateViews() : null;

  // Current logo (signed URL) for the branding tab's uploader.
  const brandingLogoUrl =
    tab === "branding" ? ((await loadBranding()).logoUrl ?? null) : null;

  // Voice agent panel, loaded only for its own tab. The action re-checks the
  // technical-view permission itself; this tab being listed is presentation.
  const voiceAgentPanel =
    tab === "voice-agent" ? await loadVoiceAgentPanel() : null;

  const t = await getTranslations("settings.page");
  const tBh = await getTranslations("settings.businessHours");
  const tSla = await getTranslations("settings.sla");
  const tSwn = await getTranslations("settings.slaWarningNotify");
  const tSbn = await getTranslations("settings.slaBreachNotify");
  const tHol = await getTranslations("settings.holidays");
  const tDom = await getTranslations("settings.domains");
  const tProc = await getTranslations("settings.procurement");
  const tRw = await getTranslations("settings.responseWindow");
  const tUa = await getTranslations("settings.unassignedAlert");
  const tCf = await getTranslations("settings.customerFollowup");
  const tCsms = await getTranslations("settings.customerSms");
  const tEm = await getTranslations("settings.emails");
  const tEt = await getTranslations("emailTemplates");
  const tFu = await getTranslations("settings.fileUpload");
  const tVs = await getTranslations("settings.virusScan");
  const tRl = await getTranslations("settings.rateLimits");
  const tBill = await getTranslations("settings.billing");
  const tMod = await getTranslations("settings.moderation");
  const tPd = await getTranslations("settings.permissionDisplay");

  return (
    <div className="space-y-6 max-w-4xl">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold sm:text-2xl">{t("title")}</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          {t("subtitle")}
        </p>
      </header>

      <nav
        aria-label={t("title")}
        className="flex gap-1 border-b border-zinc-200 dark:border-zinc-800 -mt-2 overflow-x-auto"
      >
        {visibleTabs.map((tabId) => (
          <SettingsTabLink
            key={tabId}
            tab={tabId}
            active={tab === tabId}
            label={t(TAB_LABEL_KEY[tabId])}
          />
        ))}
      </nav>

      {/* ── Operations ─────────────────────────────────────────────── */}
      {tab === "operations" ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{tBh("title")}</CardTitle>
              <CardDescription>{tBh("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent>
              <BusinessHoursForm
                initial={{
                  timezone: str(v["business_hours.timezone"], "UTC"),
                  startHour: num(v["business_hours.start_hour"], 9),
                  endHour: num(v["business_hours.end_hour"], 18),
                  workingDays: strArr(v["business_hours.working_days"]),
                }}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tSla("title")}</CardTitle>
              <CardDescription>{tSla("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent>
              <SlaTargetsForm
                initial={{
                  critical: {
                    responseMinutes: num(v["sla.critical.response_minutes"], 60),
                    resolveMinutes: num(v["sla.critical.resolve_minutes"], 240),
                    respectBusinessHours: bool(
                      v["sla.critical.respect_business_hours"],
                      false,
                    ),
                  },
                  high: {
                    responseMinutes: num(v["sla.high.response_minutes"], 240),
                    resolveMinutes: num(v["sla.high.resolve_minutes"], 1440),
                    respectBusinessHours: bool(
                      v["sla.high.respect_business_hours"],
                      true,
                    ),
                  },
                  medium: {
                    responseMinutes: num(v["sla.medium.response_minutes"], 480),
                    resolveMinutes: num(v["sla.medium.resolve_minutes"], 2880),
                    respectBusinessHours: bool(
                      v["sla.medium.respect_business_hours"],
                      true,
                    ),
                  },
                  low: {
                    responseMinutes: num(v["sla.low.response_minutes"], 1440),
                    resolveMinutes: num(v["sla.low.resolve_minutes"], 7200),
                    respectBusinessHours: bool(
                      v["sla.low.respect_business_hours"],
                      true,
                    ),
                  },
                }}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tSwn("title")}</CardTitle>
              <CardDescription>{tSwn("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="mb-1.5 text-sm font-medium">{tSwn("rolesLabel")}</p>
              <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
                {tSwn("rolesHint")}
              </p>
              <RoleChecklistForm
                settingKey="sla.warning_notify_roles"
                allRoles={staffRoles}
                initial={
                  strArr(v["sla.warning_notify_roles"]).length > 0
                    ? strArr(v["sla.warning_notify_roles"])
                    : [SUPER_ADMIN_ROLE, "IT Director", "Coordinator"]
                }
                emptyHint={tSwn("rolesEmpty")}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tSbn("title")}</CardTitle>
              <CardDescription>{tSbn("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <p className="mb-1.5 text-sm font-medium">{tSbn("rolesLabel")}</p>
                <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
                  {tSbn("rolesHint")}
                </p>
                <RoleChecklistForm
                  settingKey="sla.breach_notify_roles"
                  allRoles={staffRoles}
                  initial={
                    strArr(v["sla.breach_notify_roles"]).length > 0
                      ? strArr(v["sla.breach_notify_roles"])
                      : [SUPER_ADMIN_ROLE, "IT Director", "Coordinator"]
                  }
                  emptyHint={tSbn("rolesEmpty")}
                />
              </div>
              <NumberSettingForm
                settingKey="sla.breach_repeat_hours"
                label={tSbn("repeatLabel")}
                hint={tSbn("repeatHint")}
                initial={num(v["sla.breach_repeat_hours"], 0)}
                min={0}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tHol("title")}</CardTitle>
              <CardDescription>{tHol("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent>
              <HolidaysList initial={snapshot.holidays} />
            </CardContent>
          </Card>
        </>
      ) : null}

      {/* ── Tickets ────────────────────────────────────────────────── */}
      {tab === "tickets" ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{tRw("title")}</CardTitle>
            </CardHeader>
            <CardContent>
              <NumberSettingForm
                settingKey="customer_response_window_hours"
                label={tRw("label")}
                initial={num(v["customer_response_window_hours"], 24)}
                min={1}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tUa("title")}</CardTitle>
              <CardDescription>{tUa("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <BooleanSettingForm
                settingKey="unassigned_alert.enabled"
                label={tUa("enabledLabel")}
                description={tUa("enabledHint")}
                initial={bool(v["unassigned_alert.enabled"], true)}
              />
              <NumberSettingForm
                settingKey="unassigned_alert.threshold_minutes"
                label={tUa("thresholdLabel")}
                hint={tUa("thresholdHint")}
                initial={num(v["unassigned_alert.threshold_minutes"], 120)}
                min={20}
              />
              <NumberSettingForm
                settingKey="unassigned_alert.repeat_minutes"
                label={tUa("repeatLabel")}
                hint={tUa("repeatHint")}
                initial={num(v["unassigned_alert.repeat_minutes"], 0)}
                min={0}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tCf("title")}</CardTitle>
              <CardDescription>{tCf("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <BooleanSettingForm
                settingKey="customer_followup.enabled"
                label={tCf("enabledLabel")}
                description={tCf("enabledHint")}
                initial={bool(v["customer_followup.enabled"], true)}
              />
              <BooleanSettingForm
                settingKey="customer_followup.daily"
                label={tCf("dailyLabel")}
                description={tCf("dailyHint")}
                initial={bool(v["customer_followup.daily"], true)}
              />
              <NumberSettingForm
                settingKey="customer_followup.followup_days"
                label={tCf("followupLabel")}
                hint={tCf("followupHint")}
                initial={num(v["customer_followup.followup_days"], 1)}
                min={1}
              />
              <NumberSettingForm
                settingKey="customer_followup.max_reminders"
                label={tCf("maxRemindersLabel")}
                hint={tCf("maxRemindersHint")}
                initial={num(v["customer_followup.max_reminders"], 3)}
                min={1}
              />
              <NumberSettingForm
                settingKey="customer_followup.close_days"
                label={tCf("closeLabel")}
                hint={tCf("closeHint")}
                initial={num(v["customer_followup.close_days"], 4)}
                min={1}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tCsms("title")}</CardTitle>
              <CardDescription>{tCsms("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <BooleanSettingForm
                settingKey="customer_sms.enabled"
                label={tCsms("enabledLabel")}
                description={tCsms("enabledHint")}
                initial={bool(v["customer_sms.enabled"], true)}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tProc("title")}</CardTitle>
            </CardHeader>
            <CardContent>
              <NumberSettingForm
                settingKey="procurement_approval_threshold"
                label={tProc("thresholdLabel")}
                hint={tProc("thresholdHint")}
                initial={num(v["procurement_approval_threshold"], 0)}
                min={0}
                step={0.01}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tDom("title")}</CardTitle>
              <CardDescription>{tDom("subtitle")}</CardDescription>
            </CardHeader>
            <CardContent>
              <StringListForm
                settingKey="internal_email_domains"
                initial={strArr(v["internal_email_domains"])}
                i18nNamespace="settings.domains"
              />
            </CardContent>
          </Card>
        </>
      ) : null}

      {/* ── Billing / accountants ──────────────────────────────────── */}
      {tab === "billing" ? (
        <Card>
          <CardHeader>
            <CardTitle>{tBill("title")}</CardTitle>
            <CardDescription>{tBill("subtitle")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div>
              <p className="mb-1.5 text-sm font-medium">{tBill("emailsTitle")}</p>
              <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
                {tBill("emailsHint")}
              </p>
              <StringListForm
                settingKey="billing.accountant_emails"
                initial={strArr(v["billing.accountant_emails"])}
                i18nNamespace="settings.accountantEmails"
              />
            </div>
            <div>
              <p className="mb-1.5 text-sm font-medium">{tBill("phonesTitle")}</p>
              <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
                {tBill("phonesHint")}
              </p>
              <StringListForm
                settingKey="billing.accountant_phones"
                initial={strArr(v["billing.accountant_phones"])}
                i18nNamespace="settings.accountantPhones"
              />
            </div>
            <div className="border-t border-zinc-200 pt-4 dark:border-zinc-800">
              <BooleanSettingForm
                settingKey="billing.superadmin_receive_copy"
                label={tBill("superadminLabel")}
                description={tBill("superadminHint")}
                initial={bool(v["billing.superadmin_receive_copy"], false)}
              />
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* ── Email ──────────────────────────────────────────────────── */}
      {tab === "email" ? (
        <>
          {access.viewTechnical ? (
          <Card>
            <CardHeader>
              <CardTitle>{tEm("title")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <StringSettingForm
                settingKey="support_email"
                label={tEm("supportEmail")}
                initial={str(v["support_email"], "")}
                type="email"
              />
              <StringSettingForm
                settingKey="inbound_email_domain"
                label={tEm("inboundDomain")}
                hint={tEm("inboundDomainHint")}
                initial={str(v["inbound_email_domain"], "")}
                readOnly={Boolean(v["inbound_email_domain"])}
              />
              <StringSettingForm
                settingKey="default_sender_name"
                label={tEm("defaultSenderName")}
                initial={str(v["default_sender_name"], "")}
                maxLength={120}
              />
              <StringSettingForm
                settingKey="default_sender_email"
                label={tEm("defaultSenderEmail")}
                initial={str(v["default_sender_email"], "")}
                type="email"
              />
            </CardContent>
          </Card>
          ) : null}

          {access.viewBusiness ? (
            <>
          <Card>
            <CardHeader>
              <CardTitle>{tEm("allowlistTitle")}</CardTitle>
              <CardDescription>{tEm("allowlistDescription")}</CardDescription>
            </CardHeader>
            <CardContent>
              <BooleanSettingForm
                settingKey="inbound_sender_allowlist_only"
                label={tEm("allowlistToggle")}
                initial={bool(v["inbound_sender_allowlist_only"], false)}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tMod("title")}</CardTitle>
              <CardDescription>{tMod("description")}</CardDescription>
            </CardHeader>
            <CardContent>
              <BooleanSettingForm
                settingKey="inbound_moderation_enabled"
                label={tMod("toggle")}
                description={tMod("toggleHint")}
                initial={bool(v["inbound_moderation_enabled"], true)}
              />
              <BooleanSettingForm
                settingKey="inbound_harvest_cc"
                label={tMod("harvestCcLabel")}
                description={tMod("harvestCcHint")}
                initial={bool(v["inbound_harvest_cc"], true)}
              />
            </CardContent>
          </Card>
            </>
          ) : null}
        </>
      ) : null}

      {/* ── Security ───────────────────────────────────────────────── */}
      {tab === "security" ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{tFu("title")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <NumberSettingForm
                settingKey="file_upload.max_size_bytes"
                label={tFu("maxSizeLabel")}
                hint={tFu("maxSizeHint")}
                initial={num(v["file_upload.max_size_bytes"], 10_485_760)}
                min={1}
                step={1}
                scale={1_048_576}
                unitSuffix="MB"
              />
              <NumberSettingForm
                settingKey="file_upload.max_files_per_message"
                label={tFu("maxFilesLabel")}
                hint={tFu("maxFilesHint")}
                initial={num(v["file_upload.max_files_per_message"], 5)}
                min={1}
              />
              <div>
                <p className="text-sm font-medium mb-1.5">
                  {tFu("mimeTypesLabel")}
                </p>
                <StringListForm
                  settingKey="file_upload.allowed_mime_types"
                  initial={strArr(v["file_upload.allowed_mime_types"])}
                  i18nNamespace="settings.fileUpload"
                />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tVs("title")}</CardTitle>
              <CardDescription>{tVs("description")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <BooleanSettingForm
                settingKey="virus_scan.enabled"
                label={tVs("enabled")}
                initial={bool(v["virus_scan.enabled"], false)}
              />
              <SelectSettingForm
                settingKey="virus_scan.provider"
                label={tVs("providerLabel")}
                hint={tVs("providerHint")}
                initial={str(v["virus_scan.provider"], "disabled")}
                options={[
                  { value: "disabled", label: tVs("providerDisabled") },
                  { value: "eicar", label: tVs("providerEicar") },
                  { value: "clamav-rest", label: tVs("providerClamavRest") },
                ]}
              />
              <StringSettingForm
                settingKey="virus_scan.endpoint"
                label={tVs("endpointLabel")}
                hint={tVs("endpointHint")}
                initial={str(v["virus_scan.endpoint"], "")}
                optional
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tRl("publicTitle")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {PUBLIC_RATE_LIMITS.map((k) => (
                <RateLimitForm
                  key={k}
                  settingKey={k}
                  initial={rateLimitObj(v[k])}
                />
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{tRl("authTitle")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {AUTH_RATE_LIMITS.map((k) => (
                <RateLimitForm
                  key={k}
                  settingKey={k}
                  initial={rateLimitObj(v[k])}
                />
              ))}
            </CardContent>
          </Card>

          {/* Technical tier, so only the Technical Lead can change how much the
              people it restricts get to see. */}
          <Card>
            <CardHeader>
              <CardTitle>{tPd("title")}</CardTitle>
              <CardDescription>{tPd("description")}</CardDescription>
            </CardHeader>
            <CardContent>
              <SelectSettingForm
                settingKey="permissions.undelegable_display"
                label={tPd("label")}
                hint={tPd("hint")}
                initial={str(v["permissions.undelegable_display"], "hidden")}
                options={[
                  { value: "hidden", label: tPd("hidden") },
                  { value: "locked", label: tPd("locked") },
                ]}
              />
            </CardContent>
          </Card>
        </>
      ) : null}

      {/* ── Branding ───────────────────────────────────────────────── */}
      {tab === "branding" ? (
        <Card>
          <CardHeader>
            <CardTitle>{(await getTranslations("settings.branding"))("title")}</CardTitle>
            <CardDescription>
              {(await getTranslations("settings.branding"))("subtitle")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <LogoUpload currentLogoUrl={brandingLogoUrl} />
            <div className="border-t border-zinc-200 pt-6 dark:border-zinc-800">
              <BrandingForm
                initial={(() => {
                  const raw = v["branding"];
                const obj = raw && typeof raw === "object" && !Array.isArray(raw)
                  ? (raw as Record<string, unknown>)
                  : {};
                return {
                  brandName:
                    typeof obj.brandName === "string"
                      ? obj.brandName
                      : DEFAULT_BRANDING.brandName,
                  brandAccent:
                    typeof obj.brandAccent === "string"
                      ? obj.brandAccent
                      : DEFAULT_BRANDING.brandAccent,
                  accentColor: isAccentKey(obj.accentColor)
                    ? obj.accentColor
                    : DEFAULT_BRANDING.accentColor,
                  gradientPreset: isGradientKey(obj.gradientPreset)
                    ? obj.gradientPreset
                    : DEFAULT_BRANDING.gradientPreset,
                };
                })()}
              />
            </div>
          </CardContent>
        </Card>
      ) : null}
      {/* ── Voice agent ────────────────────────────────────────────── */}
      {tab === "voice-agent" && voiceAgentPanel ? (
        <VoiceAgentPanel panel={voiceAgentPanel} />
      ) : null}
      {tab === "email-templates" && emailTemplates ? (
        <div className="space-y-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">{tEt("title")}</h2>
            <p className="text-sm text-zinc-500 dark:text-zinc-400">
              {tEt("subtitle")}
            </p>
          </div>
          <EmailTemplateEditor templates={emailTemplates} />
        </div>
      ) : null}

    </div>
  );
}

function SettingsTabLink({
  tab,
  active,
  label,
}: {
  tab: SettingsTab;
  active: boolean;
  label: string;
}) {
  return (
    <Link
      href={`/admin/settings?tab=${tab}`}
      aria-current={active ? "page" : undefined}
      className={cn(
        "shrink-0 whitespace-nowrap px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors",
        active
          ? "border-blue-600 text-blue-700 dark:border-blue-500 dark:text-blue-400"
          : "border-transparent text-zinc-600 hover:text-zinc-900 hover:border-zinc-300 dark:text-zinc-400 dark:hover:text-zinc-100 dark:hover:border-zinc-700",
      )}
    >
      {label}
    </Link>
  );
}
