export function isAdmin(caller: { roles: string[] }, token: { realm_access: unknown }) {
  const roles = caller.roles;
  const flag = roles.includes("admin");
  return [flag, token.realm_access];
}
