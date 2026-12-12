# RabbitMQ carries commands and replies; Redis Streams carries domain events

Commands and replies between the Order saga and Inventory/Payment go over RabbitMQ, because they are single-consumer, routed, and need TTL retry tiers and a DLQ. Order domain events go to a Redis Stream, because they fan out to several consumer groups and a new consumer must be able to replay from offset 0. The two brokers deliberately do not overlap: the projector and notification service never touch RabbitMQ.

Considered: putting every integration event on RabbitMQ. Rejected because replaying history to a new read model is awkward on a queue broker.

Consequence: the stream is a derived feed (Postgres is the source of truth). It is kept untrimmed with AOF on for the POC; a production system would trim and rebuild from the event store.
