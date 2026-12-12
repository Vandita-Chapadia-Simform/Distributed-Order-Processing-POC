# One outbox table per service, with a destination column

Every service writes its outgoing messages to an `outbox` table in the same transaction as its state change. `order-service` writes event and command rows together, so one table carries a `destination` (`stream`, `rabbit`, or `schedule` for the payment deadline job) and routing key. One polling relay per service publishes them with `FOR UPDATE SKIP LOCKED`. Delivery is at-least-once. Running a second relay instance would break per-stream ordering, so exactly one runs; that is a known limit.
