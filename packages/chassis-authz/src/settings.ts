import Type from "typebox";
import type { Static } from "typebox";

/** The preshared key's secret file name under `/run/secrets/chassis` (RESEARCH A6; Phase 1's file name wins when it lands). */
export const OPENFGA_KEY_SECRET = "openfga-key";

/**
 * Where OpenFGA is and which store and model to ask. The loader's rule gives the variables `AUTHZ__URL`,
 * `AUTHZ__STORE_ID` and `AUTHZ__MODEL_ID`; `generated/fga.env` writes the last two.
 */
export const AuthzSettings = Type.Object(
  {
    url: Type.String({ default: "http://openfga:8080", description: "OpenFGA's origin." }),
    storeId: Type.String({ minLength: 1, description: "The OpenFGA store id (from fga-init)." }),
    modelId: Type.String({ minLength: 1, description: "The authorization model id (from fga-init)." }),
  },
  { default: {} },
);
export type AuthzSettingsType = Static<typeof AuthzSettings>;
