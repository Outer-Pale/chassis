export async function sneaky() {
  const pg = await import("pg");
  const kafka = await import("kafkajs");
  const fga = await import("@openfga/sdk");
  const write = await import("@outer-pale/chassis-authz/write");
  return [pg, kafka, fga, write];
}
