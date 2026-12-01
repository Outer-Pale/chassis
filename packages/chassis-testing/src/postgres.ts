/** The password every test role has. */
export const TEST_DB_PASSWORD = "test-password";

/** The database and roles `startTestPostgres` makes for one service (design checkpoint 4.3). */
export interface TestPostgresService {
  readonly database: string;
  readonly owner: string;
  readonly app: string;
  /** The Debezium login role, with REPLICATION; the chassis event migration grants it its reads. */
  readonly cdc: string;
}

/** A running postgres:18 with a database and `<db>_owner` and `<db>_app` roles per service. */
export interface TestPostgres {
  readonly host: string;
  readonly port: number;
  /** The password of every role. */
  readonly password: string;
  readonly services: Readonly<Record<string, TestPostgresService>>;
  /** Run SQL as the superuser (`psql -tA`) and return its output; for assertions on `pg_stat_activity` and the like. */
  admin(sql: string, database?: string): Promise<string>;
  stop(): Promise<void>;
}

/** Inputs for {@link startTestPostgres}. */
export interface StartTestPostgresOptions {
  /** Service names; `sample-peer` gets the database `sample_peer`. */
  services: readonly string[];
  /** Start with `wal_level=logical` so a Debezium connector or a logical slot can run against it. Default false. */
  logical?: boolean;
}

/**
 * Start a postgres:18 Testcontainer and create, per service, the database `<db>` owned by `<db>_owner`, the login
 * role `<db>_app` (no BYPASSRLS) with default DML privileges on the owner's tables, and no access for PUBLIC.
 * testcontainers is imported here, not at the top, so a package that never calls this never loads it.
 * With no container runtime this throws: the suites that need it fail, they are never skipped (C0010 10.8).
 */
export async function startTestPostgres(opts: StartTestPostgresOptions): Promise<TestPostgres> {
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  let builder = new PostgreSqlContainer("postgres:18").withUsername("postgres").withPassword(TEST_DB_PASSWORD);
  if (opts.logical) builder = builder.withCommand(["postgres", "-c", "wal_level=logical"]);
  const container = await builder.start();

  const admin = async (sql: string, database = "postgres"): Promise<string> => {
    const r = await container.exec(["psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-tA", "-c", sql]);
    if (r.exitCode !== 0) throw new Error(`psql failed (${r.exitCode}): ${r.output}`);
    return r.output.trim();
  };

  const services: Record<string, TestPostgresService> = {};
  for (const service of opts.services) {
    const db = service.replaceAll("-", "_");
    services[service] = { database: db, owner: `${db}_owner`, app: `${db}_app`, cdc: `${db}_cdc` };
    const pw = TEST_DB_PASSWORD;
    await admin(`create role ${db}_owner login password '${pw}'`);
    await admin(`create role ${db}_app login password '${pw}'`);
    // The chassis event migration grants this role its reads, so it exists whether or not the server is logical.
    await admin(`create role ${db}_cdc login replication password '${pw}'`);
    await admin(`create database ${db} owner ${db}_owner`);
    await admin(`revoke all on database ${db} from public`);
    await admin(`grant connect on database ${db} to ${db}_app, ${db}_cdc`);
    await admin(`revoke all on schema public from public; grant usage on schema public to ${db}_app, ${db}_owner`, db);
    await admin(`alter default privileges for role ${db}_owner in schema public grant select, insert, update, delete on tables to ${db}_app`, db);
    await admin(`alter default privileges for role ${db}_owner in schema public grant usage, select on sequences to ${db}_app`, db);
  }

  return {
    host: container.getHost(),
    port: container.getMappedPort(5432),
    password: TEST_DB_PASSWORD,
    services,
    admin,
    stop: async () => {
      await container.stop();
    },
  };
}
