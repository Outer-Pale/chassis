import Type from "typebox";
import type { RouteDeclaration } from "@outer-pale/chassis-http";

const Example = Type.Object({
  id: Type.String(),
  name: Type.String(),
  createdAt: Type.String({ format: "date-time" }),
});

export const routes: RouteDeclaration[] = [
  {
    method: "GET",
    path: "/v1/examples",
    auth: "internal",
    callers: "person",
    idempotent: true,
    schema: {
      query: Type.Object({
        pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
        pageToken: Type.Optional(Type.String()),
      }),
      response: { 200: Type.Object({ items: Type.Array(Example), nextPageToken: Type.Optional(Type.String()) }) },
    },
    handler: () => ({ items: [] }),
  },
  {
    method: "GET",
    path: "/v1/examples/{id}",
    auth: "internal",
    callers: "person",
    idempotent: true,
    schema: { params: Type.Object({ id: Type.String() }), response: { 200: Example } },
    handler: () => ({ id: "1", name: "one", createdAt: "2026-12-01T00:00:00Z" }),
  },
  {
    method: "POST",
    path: "/v1/examples",
    auth: "internal",
    callers: "person",
    idempotent: false,
    schema: { body: Type.Object({ name: Type.String() }), response: { 201: Example } },
    handler: () => ({ id: "1", name: "one", createdAt: "2026-12-01T00:00:00Z" }),
  },
];
