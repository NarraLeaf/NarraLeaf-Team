/**
 * How much of a list one answer carries, for the lists here that have no next page.
 *
 * A project's to-dos, glossary, approvals, voiced lines and the rest are read whole: the method
 * that lists them takes no cursor and answers with no "there is more", because the people who
 * wrote them had a board in mind and a board is drawn in one go. Each row, though, is as long as
 * its fields allow, and a count of rows bounds nothing by itself — a thousand to-dos with the
 * longest body there is come to eight megabytes, built whole in this process and larger than any
 * reader on the other end accepts (ANSWER_BYTES_LIMIT in the protocol, and a client that is sent
 * more drops the session rather than reads it).
 *
 * So each of those lists is cut at PAGE_BYTES_LIMIT, the figure every paged list on this server
 * ends a page at, and reads its rows one at a time so that what does not fit is never held. The
 * rows are asked for newest or most pressing first, so what is left out of a list that is too
 * long is the part of it least likely to be the part somebody came for.
 *
 * It is weighed as {@link weightOf} weighs it: the row as JSON, the whole of it. The paged lists
 * weigh only a row's long fields and leave its ids and timestamps to their count ceiling, and
 * that is what their ceiling is for; these lists have ceilings of other sizes or none, so here
 * the whole row counts and nothing is left to a second bound.
 *
 * What this cannot do is tell the reader that it happened: none of these answers has a field for
 * it. A cursor on each is the remedy, and it is a change to the contract rather than to this file.
 */
import { PAGE_BYTES_LIMIT } from "../team/protocol.js";

/** What a row weighs in an answer: its length as JSON, in bytes. */
export function weightOf(row: unknown): number {
  return Buffer.byteLength(JSON.stringify(row), "utf-8");
}

/**
 * The rows of a list that one answer carries, from the front of it.
 *
 * The first row goes on whatever it weighs, for the reason every page on this server admits its
 * first: an answer that could come back empty would leave a reader with nothing and no way past.
 * It stops at the first row that does not fit rather than looking for a lighter one behind it, so
 * what is kept is a run from the front and not a selection.
 */
export function fitting<Row>(rows: Iterable<Row>, weigh: (row: Row) => number = weightOf, limitBytes: number = PAGE_BYTES_LIMIT): Row[] {
  const kept: Row[] = [];
  let bytes = 0;
  for (const row of rows) {
    const weight = weigh(row);
    if (kept.length > 0 && bytes + weight > limitBytes) break;
    bytes += weight;
    kept.push(row);
  }
  return kept;
}

/** Rows as they are read, each turned into what the list is made of. Nothing is read before it is asked for. */
export function* each<From, To>(rows: Iterable<From>, to: (row: From) => To): Generator<To> {
  for (const row of rows) yield to(row);
}

/**
 * What was kept, put in the order the list is read in.
 *
 * For a list that is read by name: which rows fit is decided newest first, and they are then
 * handed over in the order of `ids`, which is every id the list has in its reading order.
 */
export function inOrder<Row>(kept: readonly Row[], idOf: (row: Row) => string, ids: Iterable<string>): Row[] {
  const byId = new Map(kept.map((row) => [idOf(row), row]));
  const ordered: Row[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row !== undefined) ordered.push(row);
  }
  return ordered;
}
