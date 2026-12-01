import type { EventsSubscription } from "@outer-pale/chassis-events";

/**
 * The topics this service subscribes to, each with its handlers. The service owns this file: a recopy of the template keeps it.
 * A subscription added here also needs its entry in `events({ subscriptions })` (src/events/example.ts), so the platform
 * generates the service's Kafka user and its inbox. A service with no subscription connects to nothing.
 */
export const subscriptions: EventsSubscription[] = [];
