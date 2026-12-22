/**
 * Revisions, milestones and webhooks in the console.
 *
 * Milestones hang beside the revisions in the history; webhooks are an admin
 * section. Both only call the methods the
 * server already guards — the page hides what a role cannot do, the server
 * refuses it.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";

import {
  projectMilestonesTopic,
  TEAM_WEBHOOK_EVENTS,
  TEAM_WEBHOOK_FORMATS,
  type TeamDocVersion,
  type TeamMilestone,
  type TeamProjectRole,
  type TeamWebhook,
  type TeamWebhookDelivery,
  type TeamWebhookEvent,
  type TeamWebhookFormat,
} from "@narraleaf/team-protocol";

import { locale, t, type Phrase } from "./i18n";
import { ActionMenu, Blankslate, confirmAction, Flash, FormDialog, RelativeTime, SelectPanel, toast, toastError } from "./ui";
import { Icon } from "./Icon";
import type { TeamConnection } from "./socket";

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export interface Revision {
  readonly id: string;
  readonly message?: string;
  readonly by?: string;
  readonly at?: number;
  /** What the server knows about a revision it wrote as a history version. */
  readonly version?: TeamDocVersion;
}

/** The line every server-written version ends with; a version saved by hand has its name above it. */
const SNAPSHOT_TRAILER = /(?:^|\n\n)Team snapshot at seq \d+\s*$/;

/** What to call a revision: a version's name, or the first line of a commit's message. */
export function revisionTitle(revision: Revision): string {
  if (revision.version?.label !== undefined) return revision.version.label;
  return (revision.message ?? "").replace(SNAPSHOT_TRAILER, "").trim().split("\n")[0] ?? "";
}

/** Whether the server saved this version on its own: in a list of versions, folded away by default. */
export function isAutoVersion(revision: Revision): boolean {
  if (revision.version !== undefined) return revision.version.auto;
  return SNAPSHOT_TRAILER.test(revision.message ?? "") && revisionTitle(revision) === "";
}

/* ------------------------------------------------------------ milestones */

/** A project's milestones, kept current, as revision → names. */
export function useMilestones(connection: TeamConnection, open: boolean, projectId: string) {
  const [milestones, setMilestones] = useState<readonly TeamMilestone[]>([]);
  const load = useCallback(() => {
    connection
      .call<{ milestones: TeamMilestone[] }>("milestones.list", { project: projectId })
      .then((answer) => setMilestones(answer.milestones))
      .catch(() => setMilestones([]));
  }, [connection, projectId]);
  useEffect(() => {
    if (!open) return undefined;
    load();
    return connection.subscribe(projectMilestonesTopic(projectId), () => load());
  }, [open, load, connection, projectId]);
  return milestones;
}

/** The tags on one revision in the history, and (for owners and editors) a way to add one. */
export function MilestoneTags(props: {
  connection: TeamConnection;
  projectId: string;
  revision: string;
  milestones: readonly TeamMilestone[];
  canName: boolean;
  me: string;
  role: TeamProjectRole | undefined;
}) {
  const { connection, projectId, revision, milestones, canName, me, role } = props;
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const here = milestones.filter((milestone) => milestone.revision === revision);
  // Planned, and theirs to change: marking a version with one is what reaches it.
  const planned = milestones.filter((milestone) => milestone.revision === "" && (role === "owner" || milestone.createdBy === me));
  const reach = (milestone: TeamMilestone) =>
    void connection.call("milestones.update", { milestone: milestone.id, revision }).then(() => toast(t("saved"))).catch(toastError);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await connection.call("milestones.create", { project: projectId, revision, name: name.trim() });
      setName("");
      setNaming(false);
      setError(undefined);
    } catch (caught) {
      setError(errorText(caught));
    }
  };
  return (
    <span className="milestones">
      {here.map((milestone) => (
        <span key={milestone.id} className="badge milestone" title={milestone.note ?? milestone.createdBy ?? ""}>
          ⚑ {milestone.name}
          {milestone.createdBy === me || role === "owner" ? (
            <button
              className="link small"
              aria-label={t("remove")}
              onClick={() => void connection.call("milestones.delete", { milestone: milestone.id }).catch(() => undefined)}
            >
              ×
            </button>
          ) : null}
        </span>
      ))}
      {canName && !naming && planned.length === 0 ? (
        <button className="link small" onClick={() => setNaming(true)}>
          + {t("milestoneAdd")}
        </button>
      ) : null}
      {canName && !naming && planned.length > 0 ? (
        <ActionMenu
          label={t("milestoneAdd")}
          trigger={<>+ {t("milestoneAdd")}</>}
          triggerClassName="link small"
          actions={[
            ...planned.map((milestone) => ({ label: milestone.name, icon: "flag" as const, run: () => reach(milestone) })),
            { label: t("milestoneNew"), icon: "plus" as const, run: () => setNaming(true) },
          ]}
        />
      ) : null}
      {naming ? (
        <form className="milestone-new" onSubmit={(event) => void add(event)}>
          <input autoFocus value={name} placeholder={t("milestoneName")} maxLength={80} onChange={(event) => setName(event.target.value)} />
          <button className="btn btn-primary" type="submit" disabled={name.trim() === ""}>
            {t("add")}
          </button>
          <button className="btn btn-invisible" type="button" onClick={() => setNaming(false)}>
            {t("cancel")}
          </button>
        </form>
      ) : null}
      {error !== undefined ? <span className="error small">{error}</span> : null}
    </span>
  );
}

/* -------------------------------------------------------------- webhooks */

const EVENT_PHRASE: Record<TeamWebhookEvent, Phrase> = {
  commit: "whCommit",
  thread: "whThread",
  "todo-assigned": "whTodoAssigned",
  "todo-done": "whTodoDone",
  "review-requested": "whReviewRequested",
  "review-answered": "whReviewAnswered",
  milestone: "whMilestone",
  version: "whVersion",
  build: "whBuild",
};

/**
 * The webhooks list and form. Without `projectId`, every webhook on the server, for an operator;
 * with one, that project's, for its owners (`projects.webhooks.*`).
 */
export function Webhooks({ connection, projectId }: { connection: TeamConnection; projectId?: string }) {
  const scoped = projectId !== undefined;
  const method = (name: "list" | "create" | "delete" | "test" | "deliveries" | "redeliver") => (scoped ? `projects.webhooks.${name}` : `admin.webhooks.${name}`);
  const scope = scoped ? { project: projectId } : {};
  const [hooks, setHooks] = useState<readonly TeamWebhook[] | undefined>(undefined);
  const [projects, setProjects] = useState<readonly { id: string; name: string }[]>([]);
  const [url, setUrl] = useState("");
  const [format, setFormat] = useState<TeamWebhookFormat>("json");
  const [project, setProject] = useState("");
  const [events, setEvents] = useState<readonly TeamWebhookEvent[]>(["version", "review-requested", "todo-assigned"]);
  const [secret, setSecret] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<Record<string, { status: number; error?: string }>>({});
  const [error, setError] = useState<unknown>(undefined);
  const [open, setOpen] = useState<string | undefined>(undefined);
  const [logTick, setLogTick] = useState(0);

  const load = useCallback(() => {
    connection
      .call<{ webhooks: TeamWebhook[] }>(method("list"), scope)
      .then((answer) => setHooks(answer.webhooks))
      .catch((caught: unknown) => setError(caught));
  }, [connection, projectId]);
  useEffect(() => {
    load();
    if (scoped) return;
    connection
      .call<{ projects: { id: string; name: string }[] }>("projects.list")
      .then((answer) => setProjects(answer.projects))
      .catch(() => undefined);
  }, [load, connection, scoped]);

  const [adding, setAdding] = useState(false);
  const add = async () => {
    const answer = await connection.call<{ secret: string }>(method("create"), {
      url: url.trim(),
      format,
      events,
      ...(scoped ? scope : project === "" ? {} : { project }),
    });
    setSecret(answer.secret);
    load();
  };

  const projectName = (id: string | undefined) => (id === undefined ? t("whAllProjects") : (projects.find((p) => p.id === id)?.name ?? id));

  return (
    <div className="admin-section">
      <div className="list-tools">
        <p className="muted">{scoped ? t("projectWebhooksLead") : t("whLead")}</p>
        <button
          className="btn btn-primary btn-sm"
          onClick={() => {
            setUrl("");
            setAdding(true);
          }}
        >
          <Icon name="plus" size={14} /> {t("whNew")}
        </button>
      </div>
      {error !== undefined ? <Flash error={error} /> : null}
      {secret !== undefined ? (
        <p className="notice">
          {t("whSecret")} <code>{secret}</code>
        </p>
      ) : null}
      {adding ? (
      <FormDialog title={t("whNew")} submitLabel={t("add")} width={560} ready={url.trim() !== "" && events.length > 0} onSubmit={add} onClose={() => setAdding(false)}>
        <label className="form-field">
          <span className="form-label">{t("whUrl")}</span>
          <input type="url" value={url} placeholder="https://…" onChange={(event) => setUrl(event.target.value)} required autoFocus />
        </label>
        <div className="review-fields">
          <div className="form-field">
            <span className="form-label">{t("whFormat")}</span>
            <SelectPanel
              label={t("whFormat")}
              value={format}
              onChange={setFormat}
              options={TEAM_WEBHOOK_FORMATS.map((name) => ({ value: name, label: name }))}
            />
          </div>
          {scoped ? null : (
            <div className="form-field">
              <span className="form-label">{t("projects")}</span>
              <SelectPanel
                label={t("projects")}
                value={project}
                onChange={setProject}
                options={[{ value: "", label: t("whAllProjects") }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
              />
            </div>
          )}
          <div className="form-field">
            <span className="form-label">{t("whEvents")}</span>
            <SelectPanel<TeamWebhookEvent>
              multiple
              label={t("whEvents")}
              placeholder={t("whPickEvents")}
              allLabel={t("whEveryEvent")}
              value={events}
              onChange={setEvents}
              options={TEAM_WEBHOOK_EVENTS.map((name) => ({ value: name, label: t(EVENT_PHRASE[name]) }))}
            />
          </div>
        </div>
      </FormDialog>
      ) : null}
      {hooks === undefined ? (
        <p className="muted">{t("loading")}</p>
      ) : hooks.length === 0 ? (
        <Blankslate icon="link" title={t("whNone")} compact>
          {t("whNoneHint")}
        </Blankslate>
      ) : (
        <ul className="webhook-list">
          {hooks.map((hook) => (
            <li key={hook.id} className="card">
              <div>
                <code>{hook.url}</code> <span className="badge">{hook.format}</span>
              </div>
              <div className="muted small">
                {projectName(hook.project)} · {hook.events.map((name) => t(EVENT_PHRASE[name])).join("、")}
                {hook.lastStatus !== undefined ? ` · ${t("whLast", { status: String(hook.lastStatus) })}` : ""}
                {result[hook.id] !== undefined
                  ? ` · ${t("whTested", { status: String(result[hook.id]!.status) })}${result[hook.id]!.error === undefined ? "" : ` (${deliveryError(result[hook.id]!.error!)})`}`
                  : ""}
              </div>
              <div className="review-actions">
                <button
                  className="ghost small"
                  onClick={() =>
                    void connection
                      .call<{ status: number; error?: string }>(method("test"), { webhook: hook.id })
                      .then((answer) => {
                        setResult({ ...result, [hook.id]: answer });
                        setLogTick((n) => n + 1);
                        load();
                      })
                      .catch((caught: unknown) => setError(caught))
                  }
                >
                  {t("whTest")}
                </button>
                <button className="ghost small" aria-expanded={open === hook.id} onClick={() => setOpen(open === hook.id ? undefined : hook.id)}>
                  {t("whDeliveries")}
                </button>
                <button
                  className="ghost small"
                  onClick={() =>
                    void confirmAction({ title: t("whRemoveTitle"), body: hook.url, confirmLabel: t("remove"), danger: true }).then((yes) => {
                      if (!yes) return;
                      void connection
                        .call(method("delete"), { webhook: hook.id })
                        .then(() => {
                          toast(t("whRemoved"));
                          load();
                        })
                        .catch((caught: unknown) => setError(caught));
                    })
                  }
                >
                  {t("remove")}
                </button>
              </div>
              {open === hook.id ? (
                <DeliveryLog
                  key={logTick}
                  load={() => connection.call<{ deliveries: TeamWebhookDelivery[] }>(method("deliveries"), { webhook: hook.id }).then((answer) => answer.deliveries)}
                  resend={(delivery) => connection.call(method("redeliver"), { delivery })}
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** When something later is, as "in 30 seconds". */
function soon(at: number): string {
  const seconds = Math.max(1, Math.round((at - Date.now()) / 1000));
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  return seconds < 60 ? format.format(seconds, "second") : seconds < 3600 ? format.format(Math.round(seconds / 60), "minute") : format.format(Math.round(seconds / 3600), "hour");
}

/** The server's reason a delivery failed, in the reader's language where it is one we know. */
function deliveryError(error: string): string {
  if (error.includes("own network")) return t("whErrPrivate");
  if (error.startsWith("no address")) return t("whErrNoAddress");
  if (error === "no answer in time") return t("whErrTimeout");
  if (error === "could not connect") return t("whErrConnect");
  const answered = /^answered (\d+)$/.exec(error);
  if (answered !== null) return t("whErrAnswered", { status: answered[1]! });
  return error;
}

/** A delivery's answer as a word and a tone: delivered, failed, waiting to try again. */
function deliveryState(delivery: TeamWebhookDelivery): { label: string; tone: "ok" | "bad" | "wait" } {
  if (delivery.status >= 200 && delivery.status < 300) return { label: String(delivery.status), tone: "ok" };
  if (delivery.nextAt !== undefined) return { label: t("whRetrying"), tone: "wait" };
  return { label: delivery.status === 0 ? t("whNoAnswer") : String(delivery.status), tone: "bad" };
}

/** The latest deliveries of one webhook, newest first, each with "send again". */
function DeliveryLog({ load, resend }: { load: () => Promise<TeamWebhookDelivery[]>; resend: (id: number) => Promise<unknown> }) {
  const [deliveries, setDeliveries] = useState<readonly TeamWebhookDelivery[] | undefined>(undefined);
  const [error, setError] = useState<unknown>(undefined);
  const refresh = useCallback(() => {
    load()
      .then(setDeliveries)
      .catch((caught: unknown) => setError(caught));
  }, [load]);
  useEffect(() => {
    refresh();
    // A retry may land while the log is open; look again now and then.
    const timer = window.setInterval(refresh, 5_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (error !== undefined) return <Flash error={error} />;
  if (deliveries === undefined) return <p className="muted small">{t("loading")}</p>;
  if (deliveries.length === 0) return <p className="muted small">{t("whNoDeliveries")}</p>;
  return (
    <ul className="delivery-log">
      {deliveries.map((delivery) => {
        const state = deliveryState(delivery);
        return (
          <li key={delivery.id}>
            <span className={`delivery-status delivery-${state.tone}`}>{state.label}</span>
            <span className="delivery-summary">
              <span>{t(EVENT_PHRASE[delivery.event])}</span>
              <span className="muted small">
                {delivery.summary}
                {delivery.error === undefined ? "" : ` · ${deliveryError(delivery.error)}`}
                {delivery.attempts > 1 ? ` · ${t("whAttempts", { count: String(delivery.attempts) })}` : ""}
                {delivery.nextAt === undefined ? "" : ` · ${t("whNextTry", { when: soon(delivery.nextAt) })}`}
              </span>
            </span>
            <RelativeTime at={delivery.at} />
            <button
              className="ghost small"
              onClick={() =>
                void resend(delivery.id)
                  .then(() => {
                    toast(t("whResent"));
                    window.setTimeout(refresh, 800);
                  })
                  .catch(toastError)
              }
            >
              {t("whResend")}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
