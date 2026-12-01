import { createServer } from "node:net";

/** A running single-node Kafka (KRaft, PLAINTEXT) for consumer tests. */
export interface TestKafka {
  /** `host:port` for a client's `bootstrapBrokers`. */
  readonly bootstrap: string;
  /** Create a topic with `partitions` partitions (idempotent). */
  createTopic(name: string, partitions: number): Promise<void>;
  /** Run a command inside the broker container and return its output (for `kafka-consumer-groups.sh` and the like). */
  exec(command: readonly string[]): Promise<string>;
  stop(): Promise<void>;
}

/** A free TCP port on this host: the broker advertises it, so the container port must map to the same number. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const KAFKA_BIN = "/opt/kafka/bin";

/**
 * Start `apache/kafka:4.4.0` as a plain `GenericContainer` (not `@testcontainers/kafka`, whose env and start script are
 * Confluent's). KRaft combined mode with explicit listeners: `PLAINTEXT` on 9092 is advertised as localhost at the mapped
 * port, for clients on the host, and `INTERNAL` on 9094 carries inter-broker traffic and the admin commands run inside
 * the container, so topic creation needs no Kafka client here. With no container runtime this throws: the suites that
 * need it fail, they are never skipped (C0010 10.8). testcontainers is imported here, not at the top.
 */
export async function startTestKafka(): Promise<TestKafka> {
  const { GenericContainer, Wait } = await import("testcontainers");
  const port = await freePort();
  const container = await new GenericContainer("apache/kafka:4.4.0")
    .withExposedPorts({ container: 9092, host: port })
    .withEnvironment({
      KAFKA_NODE_ID: "1",
      KAFKA_PROCESS_ROLES: "broker,controller",
      KAFKA_LISTENERS: "PLAINTEXT://:9092,INTERNAL://:9094,CONTROLLER://:9093",
      KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://localhost:${port},INTERNAL://localhost:9094`,
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: "PLAINTEXT:PLAINTEXT,INTERNAL:PLAINTEXT,CONTROLLER:PLAINTEXT",
      KAFKA_INTER_BROKER_LISTENER_NAME: "INTERNAL",
      KAFKA_CONTROLLER_LISTENER_NAMES: "CONTROLLER",
      KAFKA_CONTROLLER_QUORUM_VOTERS: "1@localhost:9093",
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: "1",
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: "1",
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: "1",
      KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: "0",
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: "false",
    })
    .withWaitStrategy(Wait.forLogMessage(/Kafka Server started/))
    .withStartupTimeout(120_000)
    .start();

  const exec = async (command: readonly string[]): Promise<string> => {
    const r = await container.exec([...command]);
    if (r.exitCode !== 0) throw new Error(`${command.join(" ")} failed (${r.exitCode}): ${r.output}`);
    return r.output;
  };

  return {
    bootstrap: `localhost:${port}`,
    createTopic: async (name, partitions) => {
      await exec([`${KAFKA_BIN}/kafka-topics.sh`, "--bootstrap-server", "localhost:9094", "--create", "--if-not-exists", "--topic", name, "--partitions", String(partitions), "--replication-factor", "1"]);
    },
    exec,
    stop: async () => {
      await container.stop();
    },
  };
}
