import Type, { type Static } from "typebox";

const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/**
 * The claims of an internal token: what edge-auth signs and a service accepts (ADR 0012, chassis ADR 0006).
 * One schema for both sides, so they cannot drift. There is no `act` claim in this phase.
 */
export const InternalTokenClaims = Type.Object({
  iss: Type.String({ minLength: 1 }),
  aud: Type.String({ minLength: 1 }),
  sub: Type.String({ minLength: 1 }),
  client_id: Type.String({ minLength: 1 }),
  tenant: Type.String({ pattern: UUID }),
  scope: Type.String(),
  jti: Type.String({ minLength: 1 }),
  iat: Type.Integer(),
  exp: Type.Integer(),
});
export type InternalTokenClaims = Static<typeof InternalTokenClaims>;

/** The default `auth.issuer`: edge-auth's address on the services network (D-06). */
export const DEFAULT_AUTH_ISSUER = "http://edge-auth:8080";
/** The default `auth.jwksUrl`. */
export const DEFAULT_AUTH_JWKS_URL = "http://edge-auth:8080/.well-known/jwks.json";

/**
 * The `auth` settings every service has. Put it in the service's config schema as `auth`
 * (`Type.Object({ auth: AuthSettings, ... })`); the loader then reads `AUTH__ISSUER` and
 * `AUTH__JWKS_URL` from the environment, which is what the platform generator sets.
 */
export const AuthSettings = Type.Object({
  issuer: Type.String({ default: DEFAULT_AUTH_ISSUER, minLength: 1 }),
  jwksUrl: Type.String({ default: DEFAULT_AUTH_JWKS_URL, minLength: 1 }),
}, { default: {} });
export type AuthSettings = Static<typeof AuthSettings>;
