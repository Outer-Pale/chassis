import { DbSettings } from "@outer-pale/chassis-db";
import { AuthSettings } from "@outer-pale/chassis-http";
import Type from "typebox";

/** The service's settings. `auth` is where tokens are checked: edge-auth's issuer and key set. `db` is where its database is. */
export const Config = Type.Object({
  auth: AuthSettings,
  db: DbSettings,
});
