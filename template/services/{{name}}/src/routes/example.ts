import type { RouteDeclaration } from "@outer-pale/chassis-http";
import Type from "typebox";

/** The example route: answers with the id asked for and the tenant of the verified caller. It uses no database. */
export const example: RouteDeclaration = {
  method: "GET",
  path: "/v1/examples/{id}",
  auth: "internal",
  callers: "person",
  idempotent: true,
  schema: {
    params: Type.Object({ id: Type.String({ minLength: 1 }) }),
    response: { 200: Type.Object({ id: Type.String(), tenant: Type.String() }) },
  },
  handler: (request) => ({ id: (request.params as { id: string }).id, tenant: request.caller.tenant }),
};
