import { SASLMechanisms } from "@platformatic/kafka";

export interface KafkaConnection {
  brokers: string[];
  username: string;
  password: string;
  clientId: string;
}

/** Client options shared by every Kafka client in the chassis: SCRAM-SHA-512 only (D-08). Internal. */
export function kafkaOptions(connection: KafkaConnection) {
  return {
    clientId: connection.clientId,
    bootstrapBrokers: connection.brokers,
    sasl: {
      mechanism: SASLMechanisms.SCRAM_SHA_512,
      username: connection.username,
      password: connection.password,
    },
  };
}
