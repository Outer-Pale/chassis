import { AuthzSettings } from "@outer-pale/chassis-authz";
import { OutboundSettings } from "@outer-pale/chassis-core";
import { DbSettings } from "@outer-pale/chassis-db";
import { AuthSettings } from "@outer-pale/chassis-http";
import Type from "typebox";

const Use = (url: string) => Type.Object({ url: Type.String({ default: url, minLength: 1 }) }, { default: {} });

/**
 * The service's settings. `auth` is where tokens are checked: edge-auth's issuer and key set. `db` is where its database is.
 * `authz` is where OpenFGA is and which store and model to ask; `outbound` holds the breaker, bulkhead and retries of each
 * target. `uses` names the services this one calls: permissions (grants and revokes) and edge-auth (service tokens).
 * OpenFGA is not one of them: a `uses` entry becomes a start-up dependency, and OpenFGA must never be one (R-6).
 */
export const Config = Type.Object({
  auth: AuthSettings,
  db: DbSettings,
  authz: AuthzSettings,
  outbound: OutboundSettings,
  uses: Type.Object(
    {
      permissions: Use("http://permissions:8080"),
      "edge-auth": Use("http://edge-auth:8080"),
    },
    { default: {} },
  ),
});
