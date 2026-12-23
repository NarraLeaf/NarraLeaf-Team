/**
 * Who is in a project and what each of them may change. Shared by a project's
 * own settings, for its owners, and the back office, for operators: the same
 * table, the same refusals, because the server decides both the same way.
 *
 * One choice says both what somebody does and what they may change: a template
 * (writer, artist, translator …) is a role with its areas. A grant that is none
 * of them, made before there was one choice or through the protocol, is shown
 * in words and stays as it is until something else is picked.
 */
import { useCallback, useEffect, useState } from "react";
import { teamTemplateOf, type TeamPermissionTemplateId, type TeamProjectMember, type TeamProjectRole } from "@narraleaf/team-protocol";
import { grantWords, TemplateSelect } from "./Access";
import { t, type Phrase } from "./i18n";
import { Face } from "./Collab";
import { ActionMenu, confirmAction, FormDialog, SelectPanel, toast, toastError } from "./ui";
import { Icon } from "./Icon";
import type { TeamConnection } from "./socket";

export function roleKey(role: TeamProjectRole): Phrase {
  return ({ owner: "roleOwner", editor: "roleEditor", reviewer: "roleReviewer", viewer: "roleViewer" } as const)[role];
}

export function ProjectMembers({ connection, projectId }: { connection: TeamConnection; projectId: string }) {
  const [members, setMembers] = useState<readonly TeamProjectMember[]>([]);
  const [accounts, setAccounts] = useState<readonly { username: string; displayName: string }[]>([]);
  const [adding, setAdding] = useState<{ username: string; template: TeamPermissionTemplateId } | undefined>(undefined);

  const load = useCallback(() => {
    void connection
      .call<{ members: TeamProjectMember[] }>("projects.members.list", { project: projectId, limit: 500 })
      .then((answer) => setMembers(answer.members))
      .catch(toastError);
  }, [connection, projectId]);
  useEffect(() => {
    load();
    void connection
      .call<{ members: { username: string; displayName: string }[] }>("members.list")
      .then((answer) => setAccounts(answer.members))
      .catch(() => setAccounts([]));
  }, [connection, load]);

  const run = (work: () => Promise<unknown>) => {
    void work()
      .then(() => {
        toast(t("done"));
        load();
      })
      .catch(toastError);
  };
  const setTemplate = (username: string, template: TeamPermissionTemplateId) =>
    run(() => connection.call("projects.members.set", { project: projectId, username, template }));
  const remove = (member: TeamProjectMember) =>
    void confirmAction({
      title: t("removeMemberTitle", { name: member.displayName || member.username }),
      body: t("removeMemberBody"),
      confirmLabel: t("removeMember"),
      danger: true,
    }).then((yes) => {
      if (yes) run(() => connection.call("projects.members.remove", { project: projectId, username: member.username }));
    });
  const outside = accounts.filter((account) => !members.some((member) => member.username === account.username));

  return (
    <div className="project-members">
      <div className="list-tools">
        <span className="muted small">{t("membersCount", { count: String(members.length) })}</span>
        {outside.length > 0 ? (
          <button className="btn btn-primary btn-sm" onClick={() => setAdding({ username: "", template: "editor" })}>
            <Icon name="plus" size={14} /> {t("addMemberTitle")}
          </button>
        ) : null}
      </div>
      <table className="admin-table">
        <thead>
          <tr>
            <th>{t("members")}</th>
            <th>{t("tplLabel")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {members.map((member) => (
            <tr key={member.username}>
              <td>
                <span className="member-cell">
                  <Face name={member.displayName || member.username} user={member.username} size={24} />
                  <span className="member-cell-text">
                    <strong>{member.displayName || member.username}</strong>
                    <span className="muted small">@{member.username}</span>
                  </span>
                </span>
              </td>
              <td>
                <TemplateSelect
                  value={teamTemplateOf(member.role, member.areas)?.id}
                  otherwise={grantWords(member.role, member.areas)}
                  change={(template) => setTemplate(member.username, template)}
                />
              </td>
              <td className="admin-actions">
                <ActionMenu triggerClassName="btn btn-invisible btn-icon btn-sm" actions={[{ label: t("removeMember"), icon: "trash", danger: true, run: () => remove(member) }]} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">{t("areasHint")}</p>
      {adding === undefined ? null : (
        <FormDialog
          title={t("addMemberTitle")}
          submitLabel={t("add")}
          ready={adding.username !== ""}
          onSubmit={async () => {
            await connection.call("projects.members.set", { project: projectId, username: adding.username, template: adding.template });
            toast(t("done"));
            load();
          }}
          onClose={() => setAdding(undefined)}
        >
          <div className="form-field">
            <span className="form-label">{t("account")}</span>
            <SelectPanel
              label={t("addMember")}
              placeholder={t("addMember")}
              filterFrom={0}
              value={adding.username === "" ? undefined : adding.username}
              onChange={(username) => setAdding({ ...adding, username })}
              options={outside.map((account) => ({
                value: account.username,
                label: account.displayName || account.username,
                ...(account.displayName ? { description: `@${account.username}` } : {}),
                leading: <Face name={account.displayName || account.username} user={account.username} size={18} />,
              }))}
            />
          </div>
          <div className="form-field">
            <span className="form-label">{t("tplLabel")}</span>
            <TemplateSelect size="medium" value={adding.template} change={(template) => setAdding({ ...adding, template })} />
          </div>
        </FormDialog>
      )}
    </div>
  );
}

