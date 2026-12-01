import type { RouteDeclaration } from "@outer-pale/chassis-http";
import { example } from "./example.ts";

/** Every route of the service. `chassis openapi export --routes src/routes/index.ts` reads this list. */
export const routes: RouteDeclaration[] = [example];
