import { writeFileSync } from "node:fs";
import { renderDeclarationsSchema } from "./schema.js";

const target = new URL("../../schema/declarations.v1.json", import.meta.url);
writeFileSync(target, renderDeclarationsSchema());
