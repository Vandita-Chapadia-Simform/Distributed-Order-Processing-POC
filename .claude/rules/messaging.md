---
paths:
  - "packages/messaging/**"
  - "packages/outbox/**"
  - "packages/streams/**"
  - "apps/*/src/runtime.ts"
  - "apps/*/src/commands.ts"
  - "apps/*/src/replies.ts"
  - "apps/*/src/deadline.ts"
  - "apps/*/src/notifier.ts"
  - "apps/projector-service/src/projection.ts"
---

# Messaging, outbox and streams

- **Atomic publish.** A service writes its outgoing messages to the outbox in the same transaction as its state change (`withTransaction`), and the relay publishes them afterwards. Code never publishes directly from a request handler or a consumer.
- **Idempotent consumers.** A consumer handles each message through `processOnce` (the inbox), so a redelivery has no further effect. Each service keeps its inbox in its own database (`inboxMigration`).
- **Unreadable messages.** Parse every incoming message with `parseMessage(schema, raw)`. A message that is malformed or of an unknown type throws `NonRetryableError` for RabbitMQ or `UnrecoverableError` for BullMQ, which sends it straight to the Dead letter queue. Any other error is retried through `<queue>.retry.1..3` and then goes to `<queue>.dlq`.
- **Topology.** Queues and exchanges are declared by `systemTopology` / `declareTopology`, never inline in a service.
- **Streams.** Domain events are appended to the Redis Stream `orders.events`, which is never trimmed. A read model is a consumer group with its own checkpoint table, so a rebuild can replay the Stream from `0`.
- **Vocabulary.** Use the `CONTEXT.md` terms: Dead letter, Replay, Operator, Order history.
