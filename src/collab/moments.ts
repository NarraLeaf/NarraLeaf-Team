/**
 * A time somebody sent, before it reaches a column.
 *
 * The columns are `INTEGER` in `STRICT` tables, and SQLite will keep any whole number up to
 * sixty-three bits in one. This process reads them back as JavaScript numbers, and the driver
 * refuses to hand over an integer past 2^53 rather than round it: so a due date of `-1e16` is
 * stored without complaint and then fails every read of its row, the reads `update` and `delete`
 * begin with included. Nothing in the protocol could take such a row away again.
 *
 * So a time is checked on the way in, against what a `Date` can hold, which is the only thing a
 * client could have meant by one.
 */

/** The furthest moment from the epoch a JavaScript `Date` represents, either way: 8.64e15 ms. */
export const FURTHEST_MOMENT_MS = 8.64e15;

/** Said for a time that is not one, on whichever path refuses it. */
export const NOT_A_MOMENT = "has to be a time in whole milliseconds that a date can hold";

/** Whether a value is a time this server will store: a whole number of milliseconds a `Date` can hold. */
export function isStorableMoment(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= FURTHEST_MOMENT_MS;
}
