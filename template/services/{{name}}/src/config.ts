import { AuthSettings } from "@outer-pale/chassis-http";
import Type from "typebox";

/** The service's settings. `auth` is where tokens are checked: edge-auth's issuer and key set. */
export const Config = Type.Object({
  auth: AuthSettings,
});
