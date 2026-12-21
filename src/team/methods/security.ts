/**
 * The caller's own sign-in security: two-step sign-in and personal API tokens.
 *
 * About the caller and nobody else. Turning a second factor off or replacing
 * its recovery codes asks for a current code, so a console left open on
 * somebody's desk cannot be used to take it away.
 *
 * That code is held to what the sign-in door holds one to ({@link secondStep}),
 * because a session somebody else has got hold of is exactly who would be
 * guessing at it, and a guess here was otherwise free.
 */
import {
  API_TOKEN_NAME_LIMIT,
  createApiToken,
  listApiTokens,
  revokeApiToken,
  type ApiTokenRecord,
} from "../../identity/apitokens.js";
import { apiTokenAccess } from "../../identity/accountPolicy.js";
import { recordDecision } from "../../identity/audit.js";
import { storedServerName } from "../../identity/settings.js";
import { sharedSignInLimiter } from "../../identity/signin.js";
import {
  beginTotp,
  confirmTotp,
  otpauthUri,
  removeTotp,
  replaceRecoveryCodes,
  totpState,
  twoFactorRequired,
  verifySecondFactor,
} from "../../identity/totp.js";
import { clearFailedSignIns, recordFailedSignIn } from "../../identity/users.js";
import { findProject } from "../../projects/registry.js";
import {
  flag,
  MethodError,
  paramsObject,
  projectVisible,
  requiredText,
  type MethodContext,
  type TeamMethod,
} from "../methods.js";
import { TEAM_METHODS } from "../protocol.js";

const CODE_LIMIT = 32;
const ID_LIMIT = 64;
const DAY_MS = 24 * 60 * 60 * 1000;

function note(context: MethodContext, resource: string, detail: string): void {
  recordDecision(context.options.database, {
    username: context.user.username,
    resource,
    allowed: true,
    detail,
  });
}

/**
 * What the limiter is told every one of these came from.
 *
 * The door keys its limiter on a name and the address it was tried from. Here
 * the caller is already an account, and it is the account whose second step is
 * being guessed at, whichever of its sessions and however many addresses the
 * guesses arrive from. So the name is the account and the place is one fixed
 * string, which is what makes the budget one per account.
 */
const SESSION = "a signed-in session";

/**
 * Check a second-step code a signed-in session presents, or refuse.
 *
 * Six digits with a step either side leave three right answers in a million at
 * any moment, and a session can ask as fast as a socket carries frames, so an
 * unlimited check is a second factor that falls to whoever holds the session
 * for a few minutes. It is held to the limiter the sign-in doors use
 * (src/identity/signin.ts): a handful of slips cost nothing, and after that
 * each wrong code doubles the wait before another is looked at.
 *
 * Filed under a name no username can be. A username has no `@` or `:` in it
 * (src/identity/users.ts), so a run of wrong codes here cannot be made to hold
 * a real person's password sign-in, or the other way about.
 *
 * A wrong code is counted against the account as one at the door is, towards
 * `security.lockout_attempts`, and each refusal is written to the audit trail:
 * somebody guessing at a second step from inside a session is something an
 * operator wants to read about afterwards.
 *
 * Counted before anything is awaited, and nothing is. Calls on a session are
 * answered one at a time, so a burst sent together is still looked at one by
 * one, and the sixth finds the first five already counted.
 */
function secondStep(context: MethodContext, code: string, what: string): void {
  const database = context.options.database;
  const limiter = context.options.signIns ?? sharedSignInLimiter();
  const name = `@second-step:${context.user.id}`;
  const refusal = (detail: string): void => {
    recordDecision(database, {
      username: context.user.username,
      resource: `account:${context.user.username}`,
      allowed: false,
      detail,
    });
  };

  const wait = limiter.waitFor(name, SESSION);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    refusal(`${what} refused: too many wrong codes, held for ${seconds}s`);
    throw new MethodError("refused", `too many wrong codes; try again in ${seconds} seconds`);
  }
  if (!verifySecondFactor(database, context.user.id, code)) {
    limiter.refused(name, SESSION);
    recordFailedSignIn(database, context.user.id);
    refusal(`${what} refused: wrong code`);
    throw new MethodError("refused", "that code is not right");
  }
  limiter.accepted(name, SESSION);
  clearFailedSignIns(database, context.user.id);
}

function tokenBody(record: ApiTokenRecord): Record<string, unknown> {
  return { ...record };
}

export function securityMethods(): TeamMethod[] {
  return [
    {
      name: TEAM_METHODS.accountTotpStatus,
      capability: "two-factor",
      handle: (_params: unknown, context: MethodContext) => ({
        ...totpState(context.options.database, context.user.id),
        required: twoFactorRequired(context.options.database, context.user.id),
      }),
    },
    {
      name: TEAM_METHODS.accountTotpBegin,
      capability: "two-factor",
      handle: (_params: unknown, context: MethodContext) => {
        const database = context.options.database;
        let secret: string;
        try {
          secret = beginTotp(database, context.user.id);
        } catch (error) {
          throw new MethodError("conflict", error instanceof Error ? error.message : String(error));
        }
        const issuer = storedServerName(database, "NarraLeaf Team");
        return { secret, uri: otpauthUri(secret, context.user.username, issuer) };
      },
    },
    {
      name: TEAM_METHODS.accountTotpConfirm,
      capability: "two-factor",
      handle: (params: unknown, context: MethodContext) => {
        const code = requiredText(paramsObject(params), "code", CODE_LIMIT);
        const codes = confirmTotp(context.options.database, context.user.id, code);
        if (codes === undefined) {
          throw new MethodError("bad-params", "that code is not right; check the time on your phone and try the next one");
        }
        note(context, `account:${context.user.username}`, "two-step sign-in on");
        return { recoveryCodes: codes };
      },
    },
    {
      name: TEAM_METHODS.accountTotpDisable,
      capability: "two-factor",
      handle: (params: unknown, context: MethodContext) => {
        const database = context.options.database;
        const code = requiredText(paramsObject(params), "code", CODE_LIMIT);
        if (twoFactorRequired(database, context.user.id)) {
          throw new MethodError("refused", "two-step sign-in is required for this account, so it cannot be turned off");
        }
        secondStep(context, code, "turning two-step sign-in off");
        removeTotp(database, context.user.id);
        note(context, `account:${context.user.username}`, "two-step sign-in off");
        return {};
      },
    },
    {
      name: TEAM_METHODS.accountTotpRecovery,
      capability: "two-factor",
      handle: (params: unknown, context: MethodContext) => {
        const database = context.options.database;
        const code = requiredText(paramsObject(params), "code", CODE_LIMIT);
        if (!totpState(database, context.user.id).enabled) {
          throw new MethodError("conflict", "two-step sign-in is not on for this account");
        }
        secondStep(context, code, "new recovery codes");
        note(context, `account:${context.user.username}`, "new recovery codes");
        return { recoveryCodes: replaceRecoveryCodes(database, context.user.id) };
      },
    },
    {
      name: TEAM_METHODS.accountTokensList,
      capability: "api-tokens",
      handle: (_params: unknown, context: MethodContext) => ({
        tokens: listApiTokens(context.options.database, context.user.id).map(tokenBody),
      }),
    },
    {
      name: TEAM_METHODS.accountTokensCreate,
      capability: "api-tokens",
      handle: (params: unknown, context: MethodContext) => {
        const read = paramsObject(params);
        const database = context.options.database;
        const name = requiredText(read, "name", API_TOKEN_NAME_LIMIT).trim();
        if (name === "") {
          throw new MethodError("bad-params", "a token needs a name, so you can tell it apart later");
        }
        let projects: string[] | undefined;
        const raw = read["projects"];
        if (raw !== undefined && raw !== null) {
          if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100 || raw.some((item) => typeof item !== "string")) {
            throw new MethodError("bad-params", "projects is a list of project ids, or left out for all of yours");
          }
          projects = [];
          for (const reference of raw as string[]) {
            const project = findProject(database, reference);
            if (project === undefined || !projectVisible(context, project.id)) {
              throw new MethodError("not-found", `there is no project ${reference} you may reach`);
            }
            if (!projects.includes(project.id)) projects.push(project.id);
          }
        }
        const days = read["expiresInDays"];
        if (days !== undefined && (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 3650)) {
          throw new MethodError("bad-params", "expiresInDays is a whole number from 0 (never) to 3650");
        }
        const allowed = apiTokenAccess(database, context.user.id);
        if (allowed.access === "off") {
          throw new MethodError("refused", "an admin has turned personal API tokens off for your account");
        }
        if (allowed.access === "read" && flag(read, "write", false)) {
          throw new MethodError("refused", "an admin allows your account read-only API tokens only");
        }
        const max = allowed.maxDays;
        if (max !== undefined && days !== undefined && (days === 0 || days > max)) {
          throw new MethodError("refused", `an admin allows your account API tokens of at most ${max} days`);
        }
        const lifetime = days === undefined ? (max === undefined ? 90 : Math.min(90, max)) : days;
        let made;
        try {
          made = createApiToken(database, context.user.id, {
            name,
            ...(projects === undefined ? {} : { projects }),
            write: flag(read, "write", false),
            ...(lifetime === 0 ? {} : { expiresAt: Date.now() + lifetime * DAY_MS }),
          });
        } catch (error) {
          throw new MethodError("conflict", error instanceof Error ? error.message : String(error));
        }
        note(context, `account:${context.user.username}`, `API token made: ${name}`);
        return { token: made.token, record: tokenBody(made.record) };
      },
    },
    {
      name: TEAM_METHODS.accountTokensRevoke,
      capability: "api-tokens",
      handle: (params: unknown, context: MethodContext) => {
        const id = requiredText(paramsObject(params), "token", ID_LIMIT);
        if (revokeApiToken(context.options.database, context.user.id, id)) {
          note(context, `account:${context.user.username}`, "API token revoked");
        }
        return {};
      },
    },
  ];
}
