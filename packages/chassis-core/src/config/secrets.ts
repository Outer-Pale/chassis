import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Where a chassis service's secret files are mounted (D-10). */
export const secretsRootDefault = "/run/secrets/chassis";

/** Read one secret from its file. The content is used verbatim, with no trimming. */
export function readSecret(root: string, name: string): string {
  return readFileSync(join(root, name), "utf8");
}
