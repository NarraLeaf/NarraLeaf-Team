/**
 * The server's settings: the few a team decides about itself, each a switch or
 * a choice with a line on what it does, and every other one the server has,
 * under "Advanced".
 *
 * The server hands over rows of a label and a value; a setting this page does
 * not know is still listed under "Advanced", under the name it came with.
 */
import { useCallback, useEffect, useState } from "react";

import type { TeamAdminSetting } from "@narraleaf/team-protocol";

import { locale, t, type Phrase } from "./i18n";
import { Icon } from "./Icon";
import type { TeamConnection } from "./socket";
import { Flash, SelectPanel, Skeleton, Switch, toast } from "./ui";

/** Server settings by the label the server gives them, in the reader's language. Unknown ones show as they come. */
export const SETTING_PHRASE: Readonly<Record<string, Phrase>> = {
  name: "setName",
  collaboration: "setCollaboration",
  "repeat publishes": "setRepeatPublishes",
  "who makes projects": "setWhoMakes",
  "who removes projects": "setWhoRemoves",
  "others in a new project": "setOthersInNew",
  "edit log kept (days)": "setEditLogDays",
  "sign-in token": "setSignInToken",
  "repository token": "setRepositoryToken",
  issuer: "setIssuer",
  audience: "setAudience",
  hostnames: "setHostnames",
  "pinned version": "setPinnedVersion",
  "data port": "setDataPort",
  "storage root": "setStorageRoot",
  fingerprint: "setFingerprint",
  "notifications kept (days)": "setKeepNotifications",
  "activity kept (days)": "setKeepActivity",
  "chat kept (days)": "setKeepChat",
  "audit kept (days)": "setKeepAudit",
  "webhook deliveries kept (days)": "setKeepDeliveries",
  "webhooks to private addresses": "setWebhooksPrivate",
  "studio access token (hours)": "setStudioAccessHours",
  "two-factor required": "setRequireTwoFactor",
  "allowed networks": "setAllowedNetworks",
  "lock after wrong passwords": "setLockoutAttempts",
  "lock lasts (minutes)": "setLockoutMinutes",
  "project storage quota (MB)": "setStorageQuota",
  "largest play build (MB)": "setBuildLimit",
  "backup every (hours)": "setBackupEvery",
  "backups kept": "setBackupKeep",
  "public address": "setPublicUrl",
  "smtp host": "setSmtpHost",
  "smtp port": "setSmtpPort",
  "smtp implicit tls": "setSmtpTls",
  "smtp user": "setSmtpUser",
  "smtp password": "setSmtpPassword",
  "mail from": "setMailFrom",
  "oidc issuer": "setOidcIssuer",
  "oidc client id": "setOidcClientId",
  "oidc client secret": "setOidcClientSecret",
  "oidc creates accounts": "setOidcCreate",
  "oidc button text": "setOidcButton",
  "ldap url": "setLdapUrl",
  "ldap bind dn": "setLdapBind",
  "ldap without encryption": "setLdapPlaintext",
};

const GROUP_PHRASE: Readonly<Record<string, Phrase>> = {
  server: "groupServer",
  tokens: "groupTokens",
  retention: "groupRetention",
  security: "groupSecurity",
  storage: "groupStorage",
  backup: "groupBackup",
  email: "groupEmail",
  sso: "groupSso",
};

/** What a setting does, said under its name. */
const HINT_PHRASE: Readonly<Record<string, Phrase>> = {
  "who makes projects": "setWhoMakesHint",
  "who removes projects": "setWhoRemovesHint",
  "others in a new project": "setOthersInNewHint",
  "two-factor required": "setRequireTwoFactorHint",
  "public address": "setPublicUrlHint",
  collaboration: "setCollaborationHint",
  "repeat publishes": "setRepeatPublishesHint",
  "edit log kept (days)": "setEditLogDaysHint",
};

/** The settings that are one word out of a few, each word by the phrase that says it. */
export const CHOICES: Readonly<Record<string, readonly { readonly value: string; readonly label: Phrase }[]>> = {
  "who makes projects": [
    { value: "everyone", label: "choiceEveryone" },
    { value: "creators", label: "choiceCreators" },
    { value: "admins", label: "choiceAdmins" },
  ],
  "who removes projects": [
    { value: "owners", label: "choiceOwners" },
    { value: "admins", label: "choiceAdmins" },
  ],
  "others in a new project": [
    { value: "editor", label: "choiceMayEdit" },
    { value: "viewer", label: "choiceMayRead" },
    { value: "none", label: "choiceNotAdded" },
  ],
  "repeat publishes": [
    { value: "merge", label: "choiceMerge" },
    { value: "refuse", label: "choiceRefuse" },
  ],
};

/** The settings that are on or off, by the two words the server keeps them as. */
export const SWITCHES: Readonly<Record<string, readonly [on: string, off: string]>> = {
  collaboration: ["open", "closed"],
  "two-factor required": ["on", "off"],
  "webhooks to private addresses": ["on", "off"],
  "smtp implicit tls": ["on", "off"],
  "oidc creates accounts": ["on", "off"],
  "ldap without encryption": ["on", "off"],
};

/** What a team decides about itself; the rest is under "Advanced". */
export const MAIN_SETTINGS: readonly string[] = ["who makes projects", "who removes projects", "others in a new project", "two-factor required", "public address"];
/** On other pages: the team's name with its logo, and when to back up with the backups. */
const ELSEWHERE = new Set(["name", "backup every (hours)", "backups kept"]);

const settingName = (label: string) => (SETTING_PHRASE[label] === undefined ? label : t(SETTING_PHRASE[label]));
const groupName = (group: string) => (GROUP_PHRASE[group] === undefined ? group : t(GROUP_PHRASE[group]));

/** Every setting the server has, and a way to change one: it is kept at once, and said so. */
export function useServerSettings(connection: TeamConnection) {
  const [settings, setSettings] = useState<readonly TeamAdminSetting[] | undefined>(undefined);
  const [failure, setFailure] = useState<unknown>(undefined);
  const load = useCallback(() => {
    void connection
      .call<{ settings: TeamAdminSetting[] }>("admin.settings.list")
      .then((answer) => setSettings(answer.settings))
      .catch(setFailure);
  }, [connection]);
  useEffect(() => load(), [load]);
  const set = async (label: string, value: string): Promise<boolean> => {
    try {
      const answer = await connection.call<{ setting: TeamAdminSetting }>("admin.settings.set", { label, value });
      setSettings((current) => current?.map((row) => (row.label === label ? answer.setting : row)));
      setFailure(undefined);
      toast(t("saved"));
      return true;
    } catch (caught) {
      setFailure(caught);
      return false;
    }
  };
  return { settings, set, view: failure === undefined ? null : <Flash error={failure} /> };
}

/** A length of time the server wrote as English words, from the seconds beside them. */
function durationWords(seconds: number): string {
  const [unit, size] = seconds % 86_400 === 0 ? (["day", 86_400] as const) : seconds % 3600 === 0 ? (["hour", 3600] as const) : (["minute", 60] as const);
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(seconds / size);
}

type Change = (label: string, value: string) => Promise<boolean>;

function SettingRow({ row, set }: { row: TeamAdminSetting; set: Change }) {
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const name = settingName(row.label);
  const hint = HINT_PHRASE[row.label];
  const choices = CHOICES[row.label];
  const words = SWITCHES[row.label];
  const control = words !== undefined ? (
    <Switch label={name} checked={row.value === words[0]} onChange={(on) => void set(row.label, on ? words[0] : words[1])} />
  ) : choices !== undefined ? (
    <SelectPanel
      label={name}
      align="end"
      size="small"
      value={row.value}
      placeholder={row.value}
      onChange={(value) => void set(row.label, value)}
      options={choices.map((choice) => ({ value: choice.value, label: t(choice.label) }))}
    />
  ) : draft === undefined ? (
    <span className="box-row-actions">
      <span className="setting-row-value">{row.value === "" ? <span className="muted">{t("setEmpty")}</span> : row.seconds === undefined ? row.value : durationWords(row.seconds)}</span>
      <button className="btn btn-sm" onClick={() => setDraft(row.label === "smtp password" || row.label === "oidc client secret" ? "" : row.value)}>
        {t("edit")}
      </button>
    </span>
  ) : (
    <form
      className="box-row-actions"
      onSubmit={(event) => {
        event.preventDefault();
        void set(row.label, draft).then((kept) => kept && setDraft(undefined));
      }}
    >
      <input value={draft} aria-label={name} onChange={(event) => setDraft(event.target.value)} autoFocus />
      <button className="btn btn-primary btn-sm" type="submit">
        {t("save")}
      </button>
      <button className="btn btn-sm" type="button" onClick={() => setDraft(undefined)}>
        {t("cancel")}
      </button>
    </form>
  );
  return (
    <div className="box-row setting-row">
      <div className="box-row-text">
        <strong>{name}</strong>
        {hint === undefined ? null : <span>{t(hint)}</span>}
      </div>
      {control}
    </div>
  );
}

/** The settings page: what a team decides about itself. */
export function MainSettings({ connection }: { connection: TeamConnection }) {
  const { settings, set, view } = useServerSettings(connection);
  if (settings === undefined) return view ?? <Skeleton />;
  return (
    <div className="admin-section">
      {view}
      <div className="box">
        {MAIN_SETTINGS.flatMap((label) => settings.filter((row) => row.label === label)).map((row) => (
          <SettingRow key={row.label} row={row} set={set} />
        ))}
      </div>
    </div>
  );
}

/** Every other setting, under the headings the server gives them. */
export function AdvancedSettings({ connection }: { connection: TeamConnection }) {
  const { settings, set, view } = useServerSettings(connection);
  const [mailTo, setMailTo] = useState("");
  const [mailFailure, setMailFailure] = useState<unknown>(undefined);
  if (settings === undefined) return view ?? <Skeleton />;
  // The rows nobody can change here say how the server was started; the server page says what matters of it.
  const rest = settings.filter((row) => row.editable && !MAIN_SETTINGS.includes(row.label) && !ELSEWHERE.has(row.label));
  const groups = [...new Set(rest.map((row) => row.group))];
  return (
    <div className="admin-section">
      {view}
      {groups.map((group) => (
        <section key={group}>
          <h3 className="form-section-title">{groupName(group)}</h3>
          <div className="box">
            {rest
              .filter((row) => row.group === group)
              .map((row) => (
                <SettingRow key={row.label} row={row} set={set} />
              ))}
            {group === "email" ? (
              <form
                className="box-row setting-row"
                onSubmit={(event) => {
                  event.preventDefault();
                  const to = mailTo.trim();
                  setMailFailure(undefined);
                  void connection
                    .call<{ to: string }>("admin.email.test", to === "" ? {} : { to })
                    .then((answer) => toast(t("emailTestSent", { to: answer.to })))
                    .catch(setMailFailure);
                }}
              >
                <div className="box-row-text">
                  <strong>{t("emailTest")}</strong>
                  <span>{t("emailTestLead")}</span>
                </div>
                <span className="box-row-actions">
                  <input type="email" value={mailTo} aria-label={t("emailTestTo")} placeholder={t("emailTestTo")} onChange={(event) => setMailTo(event.target.value)} maxLength={254} />
                  <button className="btn btn-sm" type="submit">
                    <Icon name="send" size={14} /> {t("chatSend")}
                  </button>
                </span>
              </form>
            ) : null}
          </div>
          {group === "email" && mailFailure !== undefined ? <Flash error={mailFailure} /> : null}
        </section>
      ))}
    </div>
  );
}

/** How often a backup is taken by itself, in hours; 0 is never. */
const BACKUP_CHOICES: readonly { readonly hours: string; readonly label: Phrase }[] = [
  { hours: "0", label: "backupNever" },
  { hours: "6", label: "backupEvery6h" },
  { hours: "24", label: "backupDaily" },
  { hours: "168", label: "backupWeekly" },
];

/** When backups are taken by themselves and how many are kept, on the page that lists them. */
export function BackupSchedule({ connection, changed }: { connection: TeamConnection; changed: () => void }) {
  const { settings, set, view } = useServerSettings(connection);
  const every = settings?.find((row) => row.label === "backup every (hours)");
  const keep = settings?.find((row) => row.label === "backups kept");
  if (every === undefined || keep === undefined) return view;
  const change: Change = async (label, value) => {
    const kept = await set(label, value);
    if (kept) changed();
    return kept;
  };
  const known = BACKUP_CHOICES.some((choice) => choice.hours === every.value);
  return (
    <>
      {view}
      <div className="box">
        <div className="box-row setting-row">
          <div className="box-row-text">
            <strong>{t("backupAutomatic")}</strong>
            <span>{t("backupAutomaticHint")}</span>
          </div>
          <SelectPanel
            label={t("backupAutomatic")}
            align="end"
            size="small"
            value={every.value}
            onChange={(hours) => void change(every.label, hours)}
            options={[
              ...BACKUP_CHOICES.map((choice) => ({ value: choice.hours, label: t(choice.label) })),
              ...(known ? [] : [{ value: every.value, label: t("backupEveryHours", { hours: every.value }) }]),
            ]}
          />
        </div>
        <SettingRow row={keep} set={change} />
      </div>
    </>
  );
}
