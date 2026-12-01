import { describe, expect, it } from "vitest";
import { Consumer, SASLMechanisms } from "@platformatic/kafka";
import { kafkaOptions } from "../src/kafka.js";

describe("client", () => {
  it("client: Consumer constructs with SCRAM-SHA-512", async () => {
    expect(Object.values(SASLMechanisms)).toContain("SCRAM-SHA-512");
    const options = kafkaOptions({ brokers: ["kafka:9092"], username: "svc", password: "pw", clientId: "svc-events" });
    expect(options.sasl.mechanism).toBe("SCRAM-SHA-512");
    const consumer = new Consumer({ ...options, groupId: "svc" });
    expect(consumer).toBeInstanceOf(Consumer);
    await consumer.close();
  });
});
