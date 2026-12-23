/**
 * What waits to be looked at: the scenes and assets put up for review, the
 * ones sent back with their reason, and the reviews of a whole version that
 * Studio asks for. Asking is done where the work is, on the scene or the
 * asset; this page is for whoever answers.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { projectReviewsTopic, type TeamApproval, type TeamProjectRole, type TeamReview, type TeamReviewStatus } from "@narraleaf/team-protocol";

import type { Tree } from "./files";
import { Icon } from "./Icon";
import { t, type Phrase } from "./i18n";
import { Face } from "./Collab";
import { nameOf } from "./names";
import type { Revision } from "./revisions";
import { eachScene, useProjectData } from "./projectData";
import { moveApproval, SendBack } from "./Review";
import type { StoryPlace } from "./routes";
import { Blankslate, Flash, RelativeTime, Skeleton, Subhead, toast, toastError } from "./ui";
import type { TeamConnection } from "./socket";

const REVIEW_PHRASE: Record<TeamReviewStatus, Phrase> = {
  open: "reviewOpen",
  approved: "reviewApproved",
  changes: "reviewChanges",
  withdrawn: "reviewWithdrawn",
};

/** The newest version saved by the time of the last verdict: what has changed since is what is new to a reviewer. */
export function lastLookedAt(history: readonly Pick<TeamApproval, "status" | "at">[], revisions: readonly Pick<Revision, "id" | "at">[]): string | undefined {
  const verdict = [...history].reverse().find((change) => change.status === "approved" || change.status === "changes");
  if (verdict === undefined) return undefined;
  // Newest first, as the history lists them.
  return revisions.find((revision) => revision.at !== undefined && revision.at <= verdict.at)?.id;
}

interface Piece {
  readonly approval: TeamApproval;
  readonly name: string;
  readonly kind: "scene" | "asset";
  readonly open: (() => void) | undefined;
}

export function ReviewsPage(props: {
  connection: TeamConnection;
  open: boolean;
  projectId: string;
  tree: Tree | undefined;
  approvals: ReadonlyMap<string, TeamApproval>;
  me: string;
  role: TeamProjectRole | undefined;
  openPlace: (place: StoryPlace) => void;
  openAsset: (id: string) => void;
  viewAt: (revision: string) => void;
  compare: (range: string) => void;
}) {
  const { connection, open, projectId, tree, approvals, me, role, openPlace, openAsset, viewAt, compare } = props;
  const [reviews, setReviews] = useState<readonly TeamReview[] | undefined>(undefined);
  const [error, setError] = useState<unknown>(undefined);
  const [sendingBack, setSendingBack] = useState<{ label: string; send: (note: string) => void } | undefined>(undefined);
  const [showClosed, setShowClosed] = useState(false);
  const data = useProjectData(projectId, tree);
  const mayJudge = role === "owner" || role === "reviewer";

  const load = useCallback(() => {
    connection
      .call<{ reviews: TeamReview[] }>("reviews.list", { project: projectId, includeClosed: true })
      .then((answer) => setReviews(answer.reviews))
      .catch(setError);
  }, [connection, projectId]);
  useEffect(() => {
    if (!open) return undefined;
    load();
    return connection.subscribe(projectReviewsTopic(projectId), () => load());
  }, [open, load, connection, projectId]);

  const pieces = useMemo((): readonly Piece[] | undefined => {
    if (data === undefined) return undefined;
    const scenes = new Map(data instanceof Error ? [] : eachScene(data).map(({ place }) => [place.sceneId, place]));
    return [...approvals.values()]
      .filter((approval) => approval.status === "pending" || approval.status === "changes")
      .sort((a, b) => b.at - a.at)
      .map((approval) => {
        const id = approval.target.slice(approval.target.indexOf(":") + 1);
        if (approval.target.startsWith("asset:")) {
          const asset = data instanceof Error ? undefined : data.assets.get(id);
          return { approval, kind: "asset", name: asset?.name ?? t("approvalAssetGone"), open: asset === undefined ? undefined : () => openAsset(id) };
        }
        const place = scenes.get(id);
        return { approval, kind: "scene", name: place?.sceneName ?? t("approvalSceneGone"), open: place === undefined ? undefined : () => openPlace(place) };
      });
  }, [approvals, data, openAsset, openPlace]);

  const changesSince = async (piece: Piece) => {
    const [history, past] = await Promise.all([
      connection.call<{ changes: TeamApproval[] }>("approvals.history", { project: projectId, target: piece.approval.target }),
      connection.call<{ revisions: Revision[] }>("projects.history", { project: projectId, limit: 100 }),
    ]);
    const from = lastLookedAt(history.changes, past.revisions);
    if (from === undefined) {
      toast(t("reviewFirstTime"));
      piece.open?.();
    } else compare(`${from}...current`);
  };
  const answer = (review: TeamReview, status: TeamReviewStatus, note?: string) =>
    void connection.call("reviews.update", { review: review.id, status, ...(note === undefined ? {} : { verdictNote: note }) }).catch(toastError);

  if (error !== undefined) return <Flash error={error} />;
  if (pieces === undefined || reviews === undefined) return <Skeleton />;
  const waiting = pieces.filter((piece) => piece.approval.status === "pending");
  const sentBack = pieces.filter((piece) => piece.approval.status === "changes");
  const openReviews = reviews.filter((review) => review.status === "open" || review.status === "changes");
  const closed = reviews.filter((review) => review.status === "approved" || review.status === "withdrawn");

  const row = (piece: Piece) => (
    <li key={piece.approval.target} className="review-row">
      <Icon name={piece.kind === "scene" ? "book" : "image"} size={16} />
      <div className="review-row-text">
        <strong>{piece.name}</strong>
        <span className="muted small">
          {t(piece.approval.status === "pending" ? "reviewAskedBy" : "reviewSentBackBy", { who: nameOf(piece.approval.by ?? "?") })} · <RelativeTime at={piece.approval.at} />
        </span>
        {piece.approval.note === undefined ? null : <p className="review-row-note">{piece.approval.note}</p>}
      </div>
      <div className="review-row-actions">
        {piece.open === undefined ? null : (
          <button className="btn btn-sm" onClick={piece.open}>
            {t("reviewLook")}
          </button>
        )}
        {piece.kind === "scene" && piece.open !== undefined ? (
          <button className="btn btn-sm" onClick={() => void changesSince(piece).catch(toastError)}>
            {t("reviewSeeChanges")}
          </button>
        ) : null}
        {mayJudge && piece.approval.status === "pending" ? (
          <>
            <button
              className="btn btn-sm"
              onClick={() =>
                setSendingBack({ label: piece.name, send: (note) => void moveApproval(connection, projectId, piece.approval.target, piece.name, "changes", note) })
              }
            >
              {t("approvalSendBack")}
            </button>
            <button className="btn btn-primary btn-sm" onClick={() => void moveApproval(connection, projectId, piece.approval.target, piece.name, "approved")}>
              {t("approvalApprove")}
            </button>
          </>
        ) : null}
      </div>
    </li>
  );
  const version = (review: TeamReview) => (
    <li key={review.id} className="review-row">
      <Face name={nameOf(review.requester)} user={review.requester} size={20} />
      <div className="review-row-text">
        <strong>
          {review.title} <span className={`badge review-${review.status}`}>{t(REVIEW_PHRASE[review.status])}</span>
        </strong>
        <span className="muted small">
          {t("reviewWho", { requester: nameOf(review.requester), reviewer: nameOf(review.reviewer) })} · <RelativeTime at={review.updatedAt} />
        </span>
        {review.note ? <p className="review-row-note">{review.note}</p> : null}
        {review.verdictNote ? <p className="review-row-note">{t("reviewVerdict", { who: nameOf(review.reviewer), note: review.verdictNote })}</p> : null}
      </div>
      <div className="review-row-actions">
        <button className="btn btn-sm" onClick={() => (review.fromRevision === undefined ? viewAt(review.toRevision) : compare(`${review.fromRevision}...${review.toRevision}`))}>
          {t(review.fromRevision === undefined ? "reviewLook" : "reviewSeeChanges")}
        </button>
        {review.requester === me ? (
          <button className="btn btn-sm" onClick={() => answer(review, review.status === "withdrawn" ? "open" : "withdrawn")}>
            {t(review.status === "withdrawn" ? "reviewReopen" : "reviewWithdraw")}
          </button>
        ) : null}
        {review.reviewer === me && review.status !== "withdrawn" ? (
          <>
            <button className="btn btn-sm" onClick={() => setSendingBack({ label: review.title, send: (note) => answer(review, "changes", note) })}>
              {t("approvalSendBack")}
            </button>
            {review.status === "approved" ? null : (
              <button className="btn btn-primary btn-sm" onClick={() => answer(review, "approved")}>
                {t("approvalApprove")}
              </button>
            )}
          </>
        ) : null}
      </div>
    </li>
  );

  return (
    <div className="reviews">
      <Subhead title={t(mayJudge ? "reviewsForYou" : "reviewsWaiting")}>{t("reviewsLead")}</Subhead>
      {waiting.length === 0 ? (
        <Blankslate icon="review" title={t("noReviews")} compact>
          {role === "owner" || role === "editor" ? t("noReviewsHint") : undefined}
        </Blankslate>
      ) : (
        <ul className="review-rows">{waiting.map(row)}</ul>
      )}
      {sentBack.length === 0 ? null : (
        <>
          <Subhead title={t("approvalChanges")} />
          <ul className="review-rows">{sentBack.map(row)}</ul>
        </>
      )}
      {reviews.length === 0 ? null : (
        <>
          <Subhead title={t("reviewsVersions")}>{t("reviewsVersionsLead")}</Subhead>
          {openReviews.length === 0 ? <p className="muted">{t("reviewsVersionsNone")}</p> : <ul className="review-rows">{openReviews.map(version)}</ul>}
          {closed.length === 0 ? null : (
            <button className="btn btn-invisible btn-sm" onClick={() => setShowClosed((value) => !value)}>
              {t(showClosed ? "reviewsHideClosed" : "reviewsShowClosed", { count: String(closed.length) })}
            </button>
          )}
          {showClosed ? <ul className="review-rows">{closed.map(version)}</ul> : null}
        </>
      )}
      {sendingBack === undefined ? null : (
        <SendBack
          label={sendingBack.label}
          done={(note) => {
            setSendingBack(undefined);
            if (note !== undefined) sendingBack.send(note);
          }}
        />
      )}
    </div>
  );
}
