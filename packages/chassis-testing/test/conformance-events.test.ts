import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EVENT_CALLER,
  checkChangeWithoutEventFails,
  checkEnvelopeFromCaller,
  checkEventTables,
  checkOutboxPrivileges,
  checkUndeclaredTypeRefused,
  readOutboxAs,
  type EventCheckContext,
} from "../src/conformance-events.js";
import type { ConformanceConnection } from "../src/conformance-tenancy.js";
import { startTestPostgres, type TestPostgres } from "../src/postgres.js";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const EVENTS_SQL = readFileSync(here("../../chassis-db/migrations/0002_events.sql"), "utf8");
const fixture = (name: string): string => readFileSync(here(`./fixtures/conformance-events/${name}`), "utf8");

// One database per variant, so a broken one cannot spoil a passing one.
const DATABASES = ["pass", "noindex", "appupdate"] as const;
let postgres: TestPostgres;

const conn = (service: string, user: "owner" | "app" | "super"): ConformanceConnection => {
  const s = postgres.services[service];
  if (s === undefined) throw new Error(`no test database ${service}`);
  return { host: postgres.host, port: postgres.port, database: s.database, user: user === "super" ? "postgres" : s[user], password: postgres.password };
};

async function run(c: ConformanceConnection, sql: string): Promise<void> {
  const client = new pg.Client(c);
  await client.connect();
  try {
    await client.query(`begin; ${sql}; commit`);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  postgres = await startTestPostgres({ services: [...DATABASES] });
  for (const db of DATABASES) await run(conn(db, "owner"), EVENTS_SQL);
  await run(conn("noindex", "owner"), fixture("broken-no-index.sql"));
  await run(conn("appupdate", "owner"), fixture("broken-app-update.sql"));
}, 240_000);
afterAll(async () => {
  await postgres?.stop();
}, 60_000);

/** Insert one outbox row as the superuser, with the actor columns given. */
async function insertRow(db: string, actor: { authid: string; authtype?: string; tenant?: string; claims?: string }): Promise<void> {
  const client = new pg.Client(conn(db, "super"));
  await client.connect();
  try {
    await client.query(
      `insert into chassis_outbox (id, kind, topic, aggregatetype, aggregateid, type, payload, ce_subject, ce_dataschema, ce_tenantid, ce_aggregateversion, ce_authtype, ce_authid, ce_authclaims)
       values (gen_random_uuid(), 'event', 'ev.conf.thing', 'thing', $5, 'conf.thing.created.v1', '{}', $5, 'https://example.test/s', $1, 1, $2, $3, $4)`,
      [actor.tenant ?? EVENT_CALLER.tenant, actor.authtype ?? "app_user", actor.authid, actor.claims ?? JSON.stringify({ client_id: EVENT_CALLER.client_id }), randomUUID()],
    );
  } finally {
    await client.end();
  }
}

const ctxFor = (db: string): EventCheckContext => ({ caller: EVENT_CALLER, readOutbox: () => readOutboxAs(conn(db, "super")) });

describe("events: chassis tables match the design", () => {
  it("events tables: pass", async () => {
    expect(await checkEventTables(conn("pass", "owner"))).toEqual([]);
  });

  it("events tables: missing index fails", async () => {
    const failures = await checkEventTables(conn("noindex", "owner"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("chassis_outbox_version");
  });
});

describe("events: app role cannot rewrite the outbox", () => {
  it("app role: pass", async () => {
    expect(await checkOutboxPrivileges(conn("pass", "owner"), "pass_app")).toEqual([]);
  });

  it("app role: update granted back fails", async () => {
    expect(await checkOutboxPrivileges(conn("appupdate", "owner"), "appupdate_app")).toEqual(["role appupdate_app has update on chassis_outbox"]);
  });
});

describe("events: undeclared type refused at write", () => {
  it("undeclared type: a rejecting probe passes", async () => {
    expect(await checkUndeclaredTypeRefused(ctxFor("pass"), async () => Promise.reject(new Error("UndeclaredEventTypeError")))).toEqual([]);
  });

  it("undeclared type: a probe that resolves and writes fails", async () => {
    const failures = await checkUndeclaredTypeRefused(ctxFor("pass"), () => insertRow("pass", { authid: EVENT_CALLER.sub }));
    expect(failures.join("\n")).toContain("undeclared type was written");
    expect(failures).toHaveLength(2);
  });
});

describe("events: envelope from the caller", () => {
  it("envelope: a row carrying the caller's identity passes", async () => {
    expect(await checkEnvelopeFromCaller(ctxFor("pass"), () => insertRow("pass", { authid: EVENT_CALLER.sub }))).toEqual([]);
  });

  it("envelope: a row naming someone else fails, naming the column", async () => {
    const failures = await checkEnvelopeFromCaller(ctxFor("pass"), () => insertRow("pass", { authid: "someone-else" }));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("ce_authid");
  });

  it("envelope: a probe that publishes nothing fails", async () => {
    expect(await checkEnvelopeFromCaller(ctxFor("pass"), async () => undefined)).toEqual(["the create probe left 0 outbox row(s), not one"]);
  });
});

describe("events: change without event fails commit", () => {
  it("change without event: a rejecting probe passes", async () => {
    expect(await checkChangeWithoutEventFails(ctxFor("pass"), async () => Promise.reject(new Error("MissingEventError")))).toEqual([]);
  });

  it("change without event: a probe that commits fails", async () => {
    const failures = await checkChangeWithoutEventFails(ctxFor("pass"), async () => undefined);
    expect(failures).toEqual(["a change without an event committed: the probe resolved"]);
  });
});

describe("chassis-testing stays free of the packages it checks", () => {
  it("imports neither chassis-db nor chassis-events (D-07)", () => {
    for (const file of ["../src/conformance-events.ts", "../src/conformance.ts", "../src/index.ts"]) {
      expect(readFileSync(here(file), "utf8")).not.toMatch(/from\s+["']@outer-pale\/chassis-(db|events)["']/);
    }
  });
});
