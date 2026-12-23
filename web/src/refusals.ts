/**
 * What a refusal of the server's means, in the reader's language.
 *
 * The server says why in English and carries a code only for the kind of
 * refusal, so the ones a person runs into are known here by a piece of their
 * sentence. The first that matches is said; what matches nothing is said in
 * general, with the server's own words under "details".
 */
import type { Phrase } from "./i18n";

export const REFUSALS: readonly (readonly [RegExp, Phrase])[] = [
  // The connection, and a server that is not the one this page is for.
  [/^not connected$|socket|networkerror|failed to fetch|load failed/i, "errOffline"],
  [/no method called/i, "errOldServer"],
  [/timed out|timeout|no answer in time/i, "errTimeout"],
  // Signing in and setting up.
  [/the username or password is not right/i, "errPassword"],
  [/too many (sign-ins|wrong codes)|refused; try again in|password checks are waiting/i, "errTooManyTries"],
  [/that code is not right/i, "errCode"],
  [/not the setup code/i, "errSetupCode"],
  [/already set up; sign in/i, "errAlreadySetUp"],
  [/sign in again|sign in to |sign in first/i, "errSignInAgain"],
  // Accounts.
  [/a password (must be|is) at least/i, "errPasswordShort"],
  [/cannot be a username/i, "errUsernameShape"],
  [/already an account called/i, "errUsernameTaken"],
  [/only operator this server has/i, "errLastOperator"],
  [/that is not an email address/i, "errEmailShape"],
  [/two-step sign-in is required/i, "errTwoStepRequired"],
  // Projects.
  [/already a project called/i, "errProjectNameTaken"],
  [/cannot be a project name/i, "errProjectNameShape"],
  [/this project is archived/i, "errArchived"],
  [/closed to collaboration/i, "errCollaborationClosed"],
  [/all the storage this server gives it/i, "errProjectFull"],
  [/no room left on its disk/i, "errDiskFull"],
  [/holds no NarraLeaf project|not a NarraLeaf Studio project package/i, "errPackageNot"],
  [/exported by a newer NarraLeaf Studio/i, "errPackageNewer"],
  [/exported by an older NarraLeaf Studio/i, "errPackageOlder"],
  [/damaged or incomplete|has nothing in it/i, "errPackageDamaged"],
  [/larger than/i, "errTooLarge"],
  [/holds that asset/i, "errAssetHeld"],
  [/not a member of the project/i, "errNotMember"],
  [/already has a milestone of that name|two milestones are called/i, "errMilestoneTaken"],
  [/already has that term/i, "errTermTaken"],
  [/already a template of that name/i, "errTemplateTaken"],
  [/sending it back needs a reason/i, "errReasonNeeded"],
  [/you have changed your picture as often|try again later|notes it takes for now/i, "errTryLater"],
  [/a backup is being taken already/i, "errBackupRunning"],
  [/as many project packages as it does at once/i, "errImportsBusy"],
  // An address the server posts to.
  [/does not post to addresses|no address found|posts to http or https|that is not an address/i, "errAddress"],
  // In general.
  [/not one this server can read/i, "errNotFound"],
  [/forbidden|not allowed|permission|may not|cannot create|does not edit it|^only |is for its operators|may (edit|change)/i, "errForbidden"],
  [/not found|no such|there is no .*(of that|called|by that|in that|on this server)|nothing at that address|is gone|no longer/i, "errNotFound"],
];

/** The phrase for a refusal, or undefined for one that is not known here. */
export function refusalPhrase(raw: string): Phrase | undefined {
  return REFUSALS.find(([pattern]) => pattern.test(raw))?.[1];
}
