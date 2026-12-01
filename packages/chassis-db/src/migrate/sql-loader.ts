import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { MigrationBuilder, RunnerOption } from "node-pg-migrate";

type Strategy = NonNullable<RunnerOption["migrationLoaderStrategies"]>[number];
type Loader = Exclude<Strategy["loader"], string>;

const NO_TRANSACTION = /^\s*--\s*chassis:no-transaction\b/m;

/** The prefix every transactional migration gets; a file's own `set local` lines run after it and win. */
export const TIMEOUT_PREFIX = "set local lock_timeout = '5s'; set local statement_timeout = '60s';";

/**
 * Count the statements in a SQL text: semicolons outside comments, quoted strings, quoted identifiers
 * and dollar-quoted bodies split it, and empty parts do not count.
 */
export function statementCount(sql: string): number {
  let count = 0;
  let pending = false;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] as string;
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
    } else if (two === "/*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith("/*", i)) { depth++; i += 2; }
        else if (sql.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      // a comment alone is not a statement
    } else if (c === "'" || c === '"') {
      pending = true;
      i++;
      while (i < sql.length) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2; continue; }
          break;
        }
        i++;
      }
      i++;
    } else if (c === "$") {
      const tag = /^\$[A-Za-z_\u0080-￿]*[A-Za-z0-9_\u0080-￿]*\$/.exec(sql.slice(i));
      if (tag === null) { pending = true; i++; continue; }
      pending = true;
      const end = sql.indexOf(tag[0], i + tag[0].length);
      i = end < 0 ? sql.length : end + tag[0].length;
    } else if (c === ";") {
      if (pending) count++;
      pending = false;
      i++;
    } else {
      if (!/\s/.test(c)) pending = true;
      i++;
    }
  }
  return pending ? count + 1 : count;
}

/**
 * node-pg-migrate loader for `.sql` files. A file marked `-- chassis:no-transaction` runs alone outside a
 * transaction and must hold exactly one statement (so `create index concurrently` works); every other file
 * runs in the runner's transaction after {@link TIMEOUT_PREFIX}.
 */
export const sqlLoader: Loader = async (paths) =>
  Promise.all(
    paths.map(async (path) => {
      const text = await readFile(path, "utf8");
      const noTx = NO_TRANSACTION.test(text);
      if (noTx && statementCount(text) !== 1) {
        throw new Error(`${basename(path)}: a -- chassis:no-transaction file holds exactly one statement`);
      }
      return {
        id: path,
        filePaths: [path],
        actions: {
          up: (pgm: MigrationBuilder) => {
            if (noTx) pgm.noTransaction();
            else pgm.sql(TIMEOUT_PREFIX);
            pgm.sql(text);
          },
          down: false as const,
        },
      };
    }),
  );

/** The strategy list passed to the runner. */
export const sqlStrategies: Strategy[] = [{ extensions: [".sql"], loader: sqlLoader }];
