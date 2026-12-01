import { readFileSync } from "node:fs";

/** The version of the chassis this package belongs to: the `version` in this package's own package.json. */
export const chassisVersion: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;
