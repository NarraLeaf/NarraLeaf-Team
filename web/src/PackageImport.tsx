import { useRef, useState } from "react";

import { formatBytes } from "./Builds";
import { Icon } from "./Icon";
import { language, t } from "./i18n";
import type { TeamConnection } from "./socket";
import { confirmAction, errorSentence, Flash, FormDialog, toast, toastError } from "./ui";

/** What a project may be called on a server: the rule `projects.create` holds. */
const PROJECT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
/** The largest package the server takes (src/web/uploads.ts `PACKAGE_MAX_BYTES`). */
const PACKAGE_MAX_BYTES = 8 * 1024 * 1024 * 1024;

/** What a package is called: its file name, without the ending. */
export function titleFromFile(fileName: string): string {
  return fileName.replace(/\.nlspkg$/i, "").trim();
}

/** A file name turned into a project name the server takes, or nothing. */
export function nameFromFile(fileName: string): string {
  return fileName
    .replace(/\.nlspkg$/i, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64);
}

const outcome = {
  en: {
    cleaned: "The empty project was removed. You can retry with the same name.",
    retained: "The project was kept. Check its history before retrying.",
    taken: (name: string) => `The name “${name}” is already in use.`,
    unknown: "Import outcome unknown. Check the project list and the project's history before retrying.",
  },
  zh: {
    cleaned: "已清理空项目，可以使用同名重试。",
    retained: "已保留项目，请先检查项目历史。",
    taken: (name: string) => `名称“${name}”已被占用。`,
    unknown: "导入结果未知，请先核对项目列表和同名项目的历史，再决定是否重试。",
  },
  ja: {
    cleaned: "空のプロジェクトを削除しました。同じ名前で再試行できます。",
    retained: "プロジェクトを保持しました。履歴を確認してください。",
    taken: (name: string) => `「${name}」という名前はすでに使われています。`,
    unknown: "インポート結果は不明です。再試行する前にプロジェクト一覧と同名のプロジェクトの履歴を確認してください。",
  },
}[language];

class ImportFailure extends Error {
  constructor(message: string, readonly held?: string) { super(message); }
}

/** The server owns the import. Closing the dialog only stops this transfer. */
export function sendPackage(name: string, description: string, file: File, progress: (fraction: number) => void) {
  const request = new XMLHttpRequest();
  const done = new Promise<string>((resolve, reject) => {
    request.open("POST", "/api/team/v1/projects/import");
    request.withCredentials = true;
    request.setRequestHeader("content-type", "application/octet-stream");
    request.setRequestHeader("x-project-name", name);
    request.setRequestHeader("x-project-description", encodeURIComponent(description));
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) progress(event.loaded / event.total);
    };
    const unknown = () => reject(new ImportFailure(outcome.unknown));
    request.onload = () => {
      try {
        const body = JSON.parse(request.responseText);
        if (request.status >= 200 && request.status < 300) {
          if (typeof body.projectId === "string" && /^[0-9a-f]{32}$/.test(body.projectId)) resolve(body.projectId);
          else unknown();
          return;
        }
        const state: unknown = body.cleanup;
        const conflict = request.status === 409 && state === "not-created";
        const held = conflict && typeof body.heldRepositoryId === "string" && /^[0-9a-f]{32}$/.test(body.heldRepositoryId)
          ? body.heldRepositoryId : undefined;
        // XHR can expose only the last response after a browser replay.
        // "not-created" describes that request, even if an earlier POST succeeded.
        const detail = state === "cleaned" || state === "retained" ? outcome[state] : outcome.unknown;
        const reason = conflict && held === undefined ? outcome.taken(name) : typeof body.error === "string" && body.error !== "" ? errorSentence(body.error) : undefined;
        reject(new ImportFailure(reason === undefined ? detail : `${reason} ${detail}`, held));
      } catch { unknown(); }
    };
    request.onerror = request.ontimeout = request.onabort = unknown;
    request.send(file);
  });
  return { done, cancel: () => request.abort() };
}

export function PackageImportDialog({
  connection,
  operator,
  onClose,
  onImported,
}: {
  connection: TeamConnection;
  operator: boolean;
  onClose: () => void;
  onImported: (projectId: string) => void;
}) {
  const [file, setFile] = useState<File | undefined>(undefined);
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [sending, setSending] = useState<{ fraction: number; cancel: () => void } | undefined>(undefined);
  /** The name the server said is held by a leftover repository, and that repository. */
  const [held, setHeld] = useState<{ name: string; repositoryId: string } | undefined>(undefined);
  const [heldBusy, setHeldBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [heldFailure, setHeldFailure] = useState<unknown>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const trimmed = name.trim();
  const nameProblem = trimmed !== "" && !PROJECT_NAME_PATTERN.test(trimmed);

  const pick = (picked: File | undefined) => {
    setFile(picked);
    if (picked === undefined) return;
    if (trimmed === "") setName(nameFromFile(picked.name));
    if (title.trim() === "") setTitle(titleFromFile(picked.name));
  };

  const submit = async () => {
    if (file === undefined || trimmed === "" || nameProblem) return false;
    if (!file.name.toLowerCase().endsWith(".nlspkg")) throw new Error(t("packageNotPackage"));
    if (file.size > PACKAGE_MAX_BYTES) throw new Error(t("packageTooLarge", { size: formatBytes(PACKAGE_MAX_BYTES) }));
    setHeld(undefined);
    setFailure(undefined);
    const sent = sendPackage(trimmed, description.trim(), file, (fraction) =>
      setSending((current) => (current === undefined ? current : { ...current, fraction })));
    setSending({ fraction: 0, cancel: sent.cancel });
    try {
      const projectId = await sent.done;
      // The name is an address and takes letters and digits alone; what people read is the title.
      const shown = title.trim();
      if (shown !== "" && shown !== trimmed) await connection.call("projects.update", { project: projectId, title: shown }).catch(toastError);
      toast(t("packageImported"));
      onImported(projectId);
    } catch (error) {
      if (!(error instanceof ImportFailure)) throw error;
      if (error.held === undefined) {
        setFailure(error.message);
        return false;
      }
      setHeldFailure(undefined);
      setHeld({ name: trimmed, repositoryId: error.held });
      return false;
    } finally {
      setSending(undefined);
    }
  };

  /** Bring back the project whose repository holds the name: recorded again under its own id. */
  const restoreOld = async () => {
    if (held === undefined) return;
    setHeldBusy(true);
    setHeldFailure(undefined);
    try {
      const made = await connection.call<{ project: { id: string } }>("projects.create", { name: held.name, repositoryId: held.repositoryId });
      toast(t("restoredProject", { name: held.name }));
      onImported(made.project.id);
    } catch (caught) {
      setHeldFailure(caught);
    } finally {
      setHeldBusy(false);
    }
  };

  /** Delete the repository holding the name, after the operator types the name; the import can then go ahead. */
  const deleteOld = async () => {
    if (held === undefined) return;
    const yes = await confirmAction({
      title: t("deleteForeverTitle"),
      body: t("deleteForeverConfirm", { name: held.name }),
      confirmLabel: t("deleteForever"),
      danger: true,
      typeToConfirm: held.name,
    });
    if (!yes) return;
    setHeldBusy(true);
    setHeldFailure(undefined);
    try {
      await connection.call("projects.delete", { name: held.name, repositoryId: held.repositoryId });
      toast(t("deletedForever", { name: held.name }));
      setHeld(undefined);
    } catch (caught) {
      setHeldFailure(caught);
    } finally {
      setHeldBusy(false);
    }
  };

  const close = () => {
    if (sending !== undefined) {
      sending.cancel();
      toast(outcome.unknown);
    }
    onClose();
  };

  return (
    <FormDialog
      title={t("packageImportTitle")}
      lead={t("packageImportLead")}
      submitLabel={t("packageImport")}
      width={560}
      ready={file !== undefined && trimmed !== "" && !nameProblem && sending === undefined}
      onSubmit={submit}
      onClose={close}
    >
      <label
        className={file === undefined ? "build-drop" : "build-drop picked"}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          pick(event.dataTransfer.files[0]);
        }}
      >
        <Icon name="upload" size={20} />
        <span>
          {file === undefined ? t("packagePick") : `${file.name} · ${formatBytes(file.size)}`}
          <span className="muted small"> {t("packagePickHint", { size: formatBytes(PACKAGE_MAX_BYTES) })}</span>
        </span>
        <input ref={input} type="file" accept=".nlspkg" hidden onChange={(event) => pick(event.target.files?.[0])} />
      </label>
      <label className="form-field">
        <span className="form-label">{t("projectTitle")}</span>
        <input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label className="form-field">
        <span className="form-label">{t("projectName")}</span>
        <input value={name} maxLength={64} onChange={(event) => setName(event.target.value)} placeholder="my-game" aria-invalid={nameProblem} />
        <span className={nameProblem ? "error small" : "muted small"}>{t(nameProblem ? "errProjectNameShape" : file !== undefined && trimmed === "" ? "packageNameAsk" : "packageNameHint")}</span>
      </label>
      <label className="form-field">
        <span className="form-label">{t("packageProjectDescription")}</span>
        <textarea value={description} rows={2} maxLength={500} onChange={(event) => setDescription(event.target.value)} />
      </label>
      {held === undefined || held.name !== trimmed ? null : (
        <Flash
          tone="warning"
          action={
            <span className="flash-actions">
              <button className="btn btn-sm" type="button" disabled={heldBusy} onClick={() => void restoreOld()}>
                {t("packageRestoreOld")}
              </button>
              {operator ? (
                <button className="btn btn-sm btn-danger" type="button" disabled={heldBusy} onClick={() => void deleteOld()}>
                  {t("deleteForever")}
                </button>
              ) : null}
            </span>
          }
        >
          {t(operator ? "packageNameHeld" : "packageNameHeldAsk", { name: held.name })}
        </Flash>
      )}
      {failure === undefined ? null : <Flash>{failure}</Flash>}
      {heldFailure === undefined ? null : <Flash error={heldFailure} />}
      {sending === undefined ? null : (
        <div className="build-progress">
          <progress value={sending.fraction} max={1} />
          <span className="muted small">{Math.round(sending.fraction * 100)}%</span>
        </div>
      )}
    </FormDialog>
  );
}
