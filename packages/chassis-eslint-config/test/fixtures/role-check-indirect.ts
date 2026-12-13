export function isAdmin(caller: { roles: string[] }) {
  const { roles } = caller;
  return roles.includes("administrator");
}
