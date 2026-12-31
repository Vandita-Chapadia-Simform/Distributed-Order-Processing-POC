# Distributed Order Processing: POC Design

Status: draft for review. No code yet. Vocabulary is defined in `CONTEXT.md`; the hard-to-reverse decisions are in `docs/adr/`.

## 0. Decisions at a glance

| Concern | Decision |
|---|---|
| Services | `order-service`, `payment-service`, `inventory-service`, `notification-service`, `projector-service`, `ops-api` |
| Data | One Postgres container, one database + role per service (`orders`, `payments`, `inventory`, `notifications`, `projections`); `ops-api` has none |
| Event Sourcing | Order aggregate only; optimistic concurrency on `(stream_id, version)` |
| CQRS | Command side = `order-service`; query side = `projector-service` (read models + GET API) |
| Saga | Orchestrated by `order-service`; reserve, charge, commit, confirm; one outstanding command per order |
| RabbitMQ | Commands and replies; topic exchanges `commands` and `replies`; TTL retry tiers and DLQ per work queue |
| Redis Streams | `orders.events`: domain events to consumer groups (`projector`, `notifications`, optional `analytics`); AOF on (`appendfsync everysec`: a crash can lose about a second of writes), never trimmed |
| BullMQ | `reservation-deadline` and `payment-deadline` (order-service, delayed 60s and 30s) and `send-email` (notification-service) |
| Reliability | Outbox per service, inbox per consumer, at-least-once everywhere |
| Stack | Node + TS, pnpm workspaces, NestJS on Express, Zod, plain pg + SQL migrations, amqplib, ioredis, BullMQ, Vitest on the Compose infrastructure |

## 1. Services

### order-service (command side and saga)
- **Responsibility:** accept orders, own the Order aggregate and the saga, schedule the Reservation deadline and the Payment deadline.
- **Owned data:** `orders` DB: `events` (event store), `idempotency_keys`, `outbox`, `inbox`, static price catalogue (seed file).
- **API (commands):** `POST /orders` (requires `Idempotency-Key`; optional `X-Customer-Id`; body `{lines:[{sku,qty}], simulate}`; returns `202 {orderId}`), `POST /orders/:id/cancel`, `GET /admin/orders/:id/events` (raw stream, audit).
- **Consumes:** replies from `order.replies`; `reservation-deadline` and `payment-deadline` jobs.
- **Publishes:** order domain events to Stream; commands to RabbitMQ.

### inventory-service
- **Responsibility:** stock levels and reservations.
- **Owned data:** `inventory` DB: `stock(sku, on_hand, reserved)`, `reservations(order_id, status, lines)`, `inbox`, `outbox`. Seed includes one SKU with `on_hand = 0` and one with a low count.
- **Commands in:** `inventory.reserve` (all-or-nothing, single tx), `inventory.commit`, `inventory.release` (valid for reserved or committed reservations; commit then release returns stock to `on_hand`; a committed reservation is released too, returning its stock to on-hand, which is how a cancelled order gives its stock back).
- **Replies out:** `inventory.reserved`, `inventory.out-of-stock`, `inventory.committed`, `inventory.released`.
- **API (read-only):** `GET /stock`, `GET /stock/:sku`, `GET /orders/:id/reservation`. Stock changes only through commands, so the saga stays the one writer.

### payment-service
- **Responsibility:** charge and refund through the mock `PaymentProvider` port.
- **Owned data:** `payments` DB: `payments(payment_id, order_id, kind, status, amount, simulate, reason, reply_at, command_id, correlation_id)` unique on `(order_id, kind)`; status `pending` is a charge the provider has not answered (`timeout`, `hang`), `inbox`, `outbox`.
- **Commands in:** `payment.charge` (carries `simulate`), `payment.refund`.
- **Replies out:** `payment.succeeded`, `payment.declined`, `payment.refunded`.
- **API (read-only):** `GET /payments` (`status`, `limit`), `GET /orders/:id/payments` (the charge, then its refund).
- **Simulation modes:** `success`; `decline`; `timeout` (succeeds after 45s, so the late-payment path runs); `hang` (never replies); `flaky` (fails transiently N times, then succeeds). Delays env-configurable.

### notification-service
- **Responsibility:** turn selected order events into emails.
- **Owned data:** `notifications` DB: `inbox`, `order_contacts(order_id, customer_id)`, `email_log(event_id, order_id, template, recipient, status, attempts, last_error, ...)`.
- **Consumes:** Stream group `notifications`: `OrderConfirmed`, `OrderRejected`, `PaymentFailed`, `OrderExpired`, `OrderCancelled`. Each enqueues a BullMQ `send-email` job with `jobId = eventId`. It also reads `OrderPlaced`, only to remember whose order it is: the events that end an order do not carry the customer. The consumer is a single reader of an ordered stream, so `OrderPlaced` is always seen first; an order it never saw is logged `skipped` rather than blocking every email behind it.
- **Recipient:** the POC keeps no addresses; the customer id becomes `<customer>@customers.example.test`.
- **API (read-only):** `GET /emails` (`status`, `limit`), `GET /orders/:id/emails` (empty until the order ends; 404 if the service never saw the order).
- **Sends:** SMTP to Mailpit. Not part of the saga; the saga never waits on it. The inbox row, the `email_log` row and the job are written together (the job is added before the commit, so a failed add rolls the inbox row back and the retry sends it; a lost commit re-adds the same job id, which BullMQ ignores). `email_log.status` runs `queued`, `retrying`, `sent`, `failed` or `skipped` (no recipient known). The worker records `sent` with an upsert, because it can finish before the handler that added the job has committed its row, and a late failure never overwrites `sent`. A job whose mail already went out is not sent again if it runs again; a crash between the send and that write can still send twice, which is the at-least-once cost. A job that fails with the provider down carries the connection error as its failed reason.

### projector-service (query side)
- **Responsibility:** build read models and serve GETs.
- **Owned data:** `projections` DB: `order_summary`, `order_timeline`, `projection_checkpoint(stream_id, last_version)`.
- **Consumes:** Stream groups `projector` (order summary and timeline) and `analytics` (the second read model, `customer_stats`), each with its own checkpoint table. A read model and its checkpoint change in one transaction; duplicates are skipped. A gap in a stream's versions halts that read model: it logs `ALERT projector halted`, `/health` answers 503 with the reason, and nothing is projected past the gap. The process stays up so an Operator can rebuild.
- **Unreadable events (ADR 0008):** an event a consumer cannot read (malformed JSON, a failed schema, an unsupported `schemaVersion`) becomes a Dead letter of that consumer group and blocks only its Order there. The Order is known from the entry's own fields. Its later entries are acknowledged and remembered by id, to be read again from the Stream; the Dead letter, the block and the acknowledgement are one Redis transaction, under `<stream>.<group>.dlq*`. `GET /orders/:id` and the timeline answer the last good data with `stale: true`, and `GET /admin/read-models` counts `blockedOrders`. The group's own consumer carries out Replays between reads: it handles the original entry, then those waiting, in version order, and unblocks the Order. If one cannot be read, that one is the Order's Dead letter. A Discard freezes the Order in the read model: its events are acknowledged and not applied, because a status only moves from the one it expects and could end up wrong; it stays `stale` and counts in `discardedOrders`. A request is dropped only with its outcome, so a crash runs it again. A rebuild forgets the group's Dead letters, Discards and requests in the same transaction that rewinds it, and keeps the replay counts. notification-service blocks an Order the same way, so an unreadable `OrderPlaced` delays the final email instead of losing it; after a Discard it carries on with the later events, because each email stands alone.
- **Stuck consumer:** projector-service and notification-service retry a failing entry in place. When one entry has been in hand for longer than `STREAM_STUCK_AFTER_MS` (30 seconds), `/health` answers 503 `stuck` with the entry and the failure, and 200 again once it succeeds.
- **API:** `GET /orders/:id`, `GET /orders/:id/timeline`, `GET /orders` (summary list). If the projection has not caught up: `404` with `Retry-After`.
- **Rebuild (as built):** `POST /admin/read-models/{summary|analytics}/rebuild`, not a CLI command: a separate process cannot stop the running consumer safely. In the service it stops the consumer, truncates the read model's tables and checkpoint, destroys and recreates the group at `0` (which also clears entries left pending, which would look like a gap), and restarts the consumer. It answers 202 once that is done; the replay continues in the background and `GET /admin/read-models` reports `lag`, `pending` and `caughtUp`. Reads answer 404 with `Retry-After` until the replay reaches them. A second rebuild of the same read model answers 409. Rebuilding one read model leaves the others and the Stream alone. The group is rewound before the tables are emptied, so a crash between the two leaves a replay that skips what it already applied, never empty tables under a group that resumes mid-history. One projector process is assumed: the "already rebuilding" guard and the consumer stop are per process, so a second replica would keep reading while the first rebuilds (it would then halt on the destroyed group).
- **A new read model** is a new consumer group created at `0` with its own handler and tables (`analytics` is the example); it replays all history without touching the write side.
- **API (added):** `GET /customers/:id/stats` (the `analytics` read model), `GET /admin/read-models`.

### ops-api
- **Responsibility:** operator surface for dead letters. No database access.
- **API:** list RabbitMQ `*.dlq` messages and BullMQ failed jobs (message id, routing key, attempts, failure reason, payload); replay one or all (max 5 replays each, tracked in `x-replay-count`); discard one (audit-logged with `operator` actor from `X-Operator-Id`); `GET /stats` (queue depths, failed counts).
- **Stream Dead letters:** listed with source `stream` under `orders.events.<group>.dlq` and counted in `/stats`, read from Redis. A Replay checks the limit, raises the count (kept in Redis, by entry id), takes the Dead letter off the list and queues a request in one script; `replayed` means handed over. A Discard is handed over the same way.
- **Transport (as built):** AMQP only, no management HTTP API. A DLQ is read with `basic.get` and the messages are held unacknowledged, then put back, so listing is looking, not taking; replay republishes to the original queue (publisher confirm, then ack the DLQ copy) and drops `x-attempt` and the failure headers so the message gets a fresh run of retry tiers. Depths come from `checkQueue`. BullMQ `Queue` API against the three job queues, retrying through `job.retry('failed', { resetAttemptsMade: true })`. Operations on the DLQs run one at a time.
- **Replay count:** `x-replay-count` on the message; for a BullMQ job a field in a Redis hash (BullMQ has no place for it). The 6th replay of either is refused with 409.
- **Audit log:** ops-api has no database, so each replay and discard is an entry in the Redis Stream `ops.audit` (`GET /audit`), written before the action takes effect: a crash in between leaves an entry for something that did not happen, never the reverse. The routing key of a message is kept in `x-routing-key`, set by `consumeQueue` on first failure, because retry copies are sent by queue name.

## 2. Architecture

```mermaid
flowchart LR
  client([Client])
  op([Operator])

  subgraph orderSvc[order-service]
    api[Command API]
    agg[Order aggregate + saga]
    relayO[Outbox relay]
    dl[deadline workers: reservation, payment]
  end
  subgraph inv[inventory-service]
    invH[Command handlers]
    relayI[Outbox relay]
  end
  subgraph pay[payment-service]
    payH[Command handlers + mock provider]
    relayP[Outbox relay]
  end
  subgraph notif[notification-service]
    nCons[Stream consumer]
    mail[send-email worker]
  end
  subgraph proj[projector-service]
    pCons[Stream consumer]
    q[Query API]
  end
  ops[ops-api]

  pgO[(orders DB: event store + outbox)]
  pgI[(inventory DB)]
  pgP[(payments DB)]
  pgN[(notifications DB)]
  pgR[(projections DB)]
  rmq{{RabbitMQ: commands / replies, retry + DLQ}}
  redis[(Redis: Stream orders.events + BullMQ)]
  mp[Mailpit]

  client -->|POST /orders, cancel| api
  client -->|GET| q
  api --> agg --> pgO
  pgO --> relayO
  relayO -->|events| redis
  relayO -->|commands| rmq
  relayO -->|schedule deadlines| redis
  redis -->|deadline job| dl --> agg
  rmq -->|inventory.*| invH --> pgI
  pgI --> relayI -->|replies| rmq
  rmq -->|payment.*| payH --> pgP
  pgP --> relayP -->|replies| rmq
  rmq -->|order.replies| agg
  redis -->|group projector| pCons --> pgR --> q
  redis -->|group notifications| nCons --> pgN
  nCons -->|send-email job| redis
  redis --> mail --> mp
  op --> ops
  ops -.->|DLQ| rmq
  ops -.->|failed jobs| redis
```

## 3. Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> Placed: OrderPlaced
  Placed --> StockReserved: inventory.reserved
  Placed --> Rejected: inventory.out-of-stock
  Placed --> Expired: reservation deadline fires
  StockReserved --> Paid: payment.succeeded
  StockReserved --> ReleasingStock: payment.declined
  ReleasingStock --> PaymentFailed: inventory.released
  StockReserved --> Expiring: payment deadline fires
  Expiring --> Expired: inventory.released
  Paid --> Confirmed: inventory.committed
  Placed --> Cancelling: cancel
  StockReserved --> Cancelling: cancel
  Paid --> Cancelling: cancel
  Cancelling --> Cancelled: all compensations done, or reservation deadline fires
  Rejected --> [*]
  PaymentFailed --> [*]
  Expired --> [*]
  Confirmed --> [*]
  Cancelled --> [*]
```

Rules that the diagram cannot show:
- **Cancel from `Confirmed` or any terminal state** is rejected with `409`.
- **One outstanding command per order.** Compensations are queued and sent one at a time, in this order: refund (if paid), then release. A cancel that arrives while a command is outstanding moves the order to `Cancelling` immediately; the saga continues when the outstanding reply lands, then runs the compensation queue. Example: cancel in `Placed` while `reserve` is outstanding: if the reply is `reserved`, queue a release; if `out-of-stock`, go straight to `Cancelled`; if neither arrives, the Reservation deadline ends it. Example: cancel while `commit` is outstanding: wait for `committed`, then refund, then release (which returns committed stock).
- **Late payment.** `payment.succeeded` arriving in `Expiring`, `Expired` or `Cancelling` records `LatePaymentIgnored` and queues `payment.refund`. The order's state does not change, but an `Expiring`/`Cancelling` order is not terminal until the refund reply also arrives.
- **A cancelling order never abandons the command it was waiting for.** In `StockReserved` that is the charge, which may never answer (`hang`): the Payment deadline then ends the wait, as it does for any order, and the late payment rule refunds a payment that arrives afterwards. A decline recorded while cancelling is stored as `PaymentFailed` but does not move the order out of `Cancelling`.
- **Cancel from `Expiring`, `ReleasingStock` or `Cancelling`:** `Expiring` and `ReleasingStock` are already compensating, so a cancel gets `409`; a second cancel of a `Cancelling` order is accepted and changes nothing. A refund for a payment taken in time goes before the release; a late payment is refunded after the release that was already outstanding.
- **Compensation in the DLQ** leaves the order in its transient state until an operator replays it. The release of a late reservation is the exception: the order has already ended, and only its stock waits for the replay.
- **Reservation deadline (ADR 0009).** An Order still waiting for its Reservation 60 seconds after placement (`RESERVATION_DEADLINE_MS`) ends at once: `Expired` from `Placed`, `Cancelled` if it was cancelled there. It does not wait in `Expiring`, because inventory-service may never answer. The default outlasts the retry tiers (42 seconds), so a retry can still save the Order.
- **Late reservation.** `inventory.reserved` arriving after that records `LateReservationIgnored` and queues `inventory.release`; the state does not change. A late `inventory.out-of-stock` records nothing.
- **Reserve and charge have a deadline; commit, release and refund do not.** Those rely on retry, DLQ and operator replay.
- **Aggregate version checks** resolve races such as a cancel colliding with a reply: the loser reloads and re-decides.

## 4. Sagas

Notation: `OS` order-service, `INV`, `PAY`, `RMQ`, `STR` = Redis Stream, `BQ` = BullMQ. Every arrow out of a service passes through that service's outbox (omitted for brevity); every inbound message is deduplicated through the inbox.

### 4.1 Happy path

```mermaid
sequenceDiagram
  participant C as Client
  participant OS as order-service
  participant RMQ
  participant INV
  participant PAY
  participant STR as Stream
  participant P as projector
  participant N as notification
  C->>OS: POST /orders (Idempotency-Key)
  OS->>OS: append OrderPlaced + outbox (stream, inventory.reserve, schedule reservation deadline)
  OS-->>C: 202 {orderId}
  OS->>STR: OrderPlaced
  STR->>P: update order_summary/timeline
  OS->>RMQ: inventory.reserve
  RMQ->>INV: reserve (all-or-nothing)
  INV->>RMQ: inventory.reserved
  RMQ->>OS: reply
  OS->>OS: append StockReserved + outbox (payment.charge, schedule payment deadline)
  OS->>RMQ: payment.charge {simulate: success}
  RMQ->>PAY: charge
  PAY->>RMQ: payment.succeeded
  RMQ->>OS: reply
  OS->>OS: append PaymentSucceeded + outbox (inventory.commit)
  OS->>RMQ: inventory.commit
  RMQ->>INV: commit
  INV->>RMQ: inventory.committed
  RMQ->>OS: reply
  OS->>OS: append StockCommitted, OrderConfirmed
  OS->>STR: events
  STR->>N: OrderConfirmed -> send-email job
```

### 4.2 Payment declined

```mermaid
sequenceDiagram
  participant OS as order-service
  participant RMQ
  participant PAY
  participant INV
  Note over OS: state StockReserved, charge outstanding
  OS->>RMQ: payment.charge {simulate: decline}
  RMQ->>PAY: charge
  PAY->>RMQ: payment.declined
  RMQ->>OS: reply
  OS->>OS: append PaymentFailed -> ReleasingStock
  OS->>RMQ: inventory.release
  RMQ->>INV: release
  INV->>RMQ: inventory.released
  RMQ->>OS: reply
  OS->>OS: append StockReleased -> state PaymentFailed (terminal)
  Note over OS: Stream carries PaymentFailed -> email
```

### 4.3 Out of stock

```mermaid
sequenceDiagram
  participant OS as order-service
  participant RMQ
  participant INV
  OS->>RMQ: inventory.reserve
  RMQ->>INV: reserve (zero-stock SKU)
  INV->>INV: tx rolls back, nothing reserved
  INV->>RMQ: inventory.out-of-stock {missing lines}
  RMQ->>OS: reply
  OS->>OS: append OrderRejected (terminal)
  Note over OS: no payment, no compensation needed
```

### 4.4 Payment timeout (late success, then refund)

```mermaid
sequenceDiagram
  participant OS as order-service
  participant BQ as BullMQ
  participant RMQ
  participant PAY
  participant INV
  OS->>RMQ: payment.charge {simulate: timeout}
  OS->>BQ: delayed job payment-deadline, jobId deadline-{orderId} (30s)
  RMQ->>PAY: charge (provider answers after 45s)
  BQ-->>OS: deadline fires (30s)
  OS->>OS: still awaiting payment: append PaymentTimedOut -> Expiring
  OS->>RMQ: inventory.release
  RMQ->>INV: release
  INV->>RMQ: inventory.released
  RMQ->>OS: reply
  OS->>OS: append StockReleased, OrderExpired (terminal)
  PAY->>RMQ: payment.succeeded (t = 45s)
  RMQ->>OS: reply
  OS->>OS: append LatePaymentIgnored
  OS->>RMQ: payment.refund
  RMQ->>PAY: refund
  PAY->>RMQ: payment.refunded
  RMQ->>OS: reply
  OS->>OS: append PaymentRefunded
```

If the deadline job fires but the order is no longer awaiting payment, the handler is a no-op. With `hang`, only the first half happens (no late success).

### 4.5 Inventory outage (late reservation, then release)

```mermaid
sequenceDiagram
  participant C as Client
  participant OS as order-service
  participant BQ as BullMQ
  participant RMQ
  participant INV
  C->>OS: POST /orders
  OS->>OS: append OrderPlaced + outbox (inventory.reserve, schedule deadline)
  OS->>RMQ: inventory.reserve
  OS->>BQ: delayed job reservation-deadline, jobId reservation-deadline-{orderId} (60s)
  Note over RMQ,INV: inventory-service is down: the command waits in its queue
  BQ-->>OS: deadline fires (60s)
  OS->>OS: still Placed: append ReservationTimedOut, OrderExpired (terminal, one email)
  Note over INV: inventory-service is back
  RMQ->>INV: reserve
  INV->>RMQ: inventory.reserved
  RMQ->>OS: reply
  OS->>OS: append LateReservationIgnored
  OS->>RMQ: inventory.release
  RMQ->>INV: release
  INV->>RMQ: inventory.released
  RMQ->>OS: reply
  OS->>OS: append StockReleased
```

An Order cancelled during the outage ends the same way, with `OrderCancelled` instead of `OrderExpired`. If the deadline job fires after the reply, the handler is a no-op. A `ReleaseStock` that fails here lands in `inventory.commands.dlq`: the Order has already ended, and its stock stays reserved until an operator replays it.

### 4.6 Email provider down

```mermaid
sequenceDiagram
  participant STR as Stream
  participant N as notification-service
  participant BQ as BullMQ send-email
  participant M as Mailpit
  participant Op as operator
  participant OPS as ops-api
  STR->>N: OrderConfirmed (eventId E)
  N->>N: one transaction: inbox(E), email_log, then add job {jobId: E}, then commit
  BQ->>M: SMTP send
  M--xBQ: connection refused (docker compose stop mailpit)
  loop attempts 1..5, exponential EMAIL_BACKOFF_MS base (1s default) + jitter
    BQ->>M: retry
    M--xBQ: refused
  end
  Note over BQ: job moves to failed set; order unaffected
  Op->>M: docker compose start mailpit
  Op->>OPS: replay failed job
  OPS->>BQ: job.retry() with resetAttemptsMade, for a fresh run of 5 attempts
  BQ->>M: SMTP send ok
```

### 4.7 Poison message

```mermaid
sequenceDiagram
  participant S as demo script
  participant RMQ
  participant INV as inventory-service
  participant OPS as ops-api
  S->>RMQ: publish schema-invalid message to inventory.commands
  RMQ->>INV: deliver
  INV->>INV: Zod validation fails (non-retryable)
  INV->>RMQ: publish to inventory.commands.dlq with x-failure-reason, x-failed-at, x-failed-service
  INV->>RMQ: ack original
  Note over INV: no retry tiers used
  OPS->>RMQ: list DLQ shows reason + payload
  OPS->>RMQ: discard (operator audit) or replay (cap 5)
```

A genuine handler failure (a transient error) differs: it goes to `.retry.1`, then `.retry.2`, then `.retry.3`, and only after the third failure to the DLQ.

A `ReleaseStock` that exhausts its retries lands in `inventory.commands.dlq` and the Order stays in `ReleasingStock`, with its stock still reserved, until an operator replays the dead letter (the operator replay is the ops-api slice, #11). If it was releasing a late reservation, the Order has already ended and only the stock waits (4.5).

## 5. Event catalogue

### 5.1 Envelope (all domain events, in `packages/contracts`)

`eventId`, `schemaVersion`, `type`, `streamId` (= orderId), `version`, `occurredAt`, `correlationId`, `causationId`, `actor: {kind: customer|system|operator, id}`, `payload`.

Commands and replies carry a smaller envelope: `messageId`, `schemaVersion`, `type`, `orderId`, `correlationId`, `causationId`, `occurredAt`, `actor`, `payload`.

### 5.2 Order domain events (producer: order-service; transport: Redis Stream `orders.events`)

| Event | Consumers | Payload fields |
|---|---|---|
| OrderPlaced | projector, notification (remembers the customer only) | lines[{sku,qty,unitPriceCents}], totalCents, simulate, customerId |
| StockReserved | projector | reservationId |
| OrderRejected | projector, notification | reason, missingLines[] |
| PaymentSucceeded | projector | paymentId, amount |
| PaymentFailed | projector, notification | reason |
| PaymentTimedOut | projector | deadlineAt |
| ReservationTimedOut | projector | deadlineAt |
| LateReservationIgnored | projector | reservationId |
| LatePaymentIgnored | projector | paymentId |
| PaymentRefunded | projector | paymentId |
| StockCommitted | projector | reservationId |
| OrderConfirmed | projector, notification | total |
| CancellationRequested | projector | reason, fromState |
| StockReleased | projector | reservationId |
| OrderExpired | projector, notification | reason |
| OrderCancelled | projector, notification | reason |

### 5.3 Commands and replies (transport: RabbitMQ)

| Message | Exchange / routing key | Producer | Consumer | Payload fields |
|---|---|---|---|---|
| ReserveStock | commands / `inventory.reserve` | order | inventory | orderId, lines[] |
| CommitStock | commands / `inventory.commit` | order | inventory | orderId, reservationId |
| ReleaseStock | commands / `inventory.release` | order | inventory | orderId, reservationId |
| ChargePayment | commands / `payment.charge` | order | payment | orderId, amount, simulate |
| RefundPayment | commands / `payment.refund` | order | payment | orderId, paymentId, amount |
| StockReserved (reply) | replies / `inventory.reserved` | inventory | order | orderId, reservationId |
| OutOfStock (reply) | replies / `inventory.out-of-stock` | inventory | order | orderId, missingLines[] |
| StockCommitted (reply) | replies / `inventory.committed` | inventory | order | orderId, reservationId |
| StockReleased (reply) | replies / `inventory.released` | inventory | order | orderId, reservationId |
| PaymentSucceeded (reply) | replies / `payment.succeeded` | payment | order | orderId, paymentId, amount |
| PaymentDeclined (reply) | replies / `payment.declined` | payment | order | orderId, reason |
| PaymentRefunded (reply) | replies / `payment.refunded` | payment | order | orderId, paymentId |

### 5.4 Background jobs (transport: BullMQ)

| Job | Queue | Producer | Consumer | Data |
|---|---|---|---|---|
| payment-deadline | `payment-deadline` (delay 30s, `jobId = deadline-{orderId}` (BullMQ rejects `:` in ids)) | order-service relay (`schedule` destination) | order-service | orderId |
| reservation-deadline | `reservation-deadline` (delay 60s, `jobId = reservation-deadline-{orderId}`) | order-service relay (`schedule` destination) | order-service | orderId |
| send-email | `send-email` (`jobId = eventId`) | notification-service | notification-service | to, template, orderId, params (the facts the template fills in) |

## 6. Retry and DLQ policy

Delays are env-configurable. Demo defaults are short; production-style values are documented alongside.

| Queue / job | Attempts | Backoff (demo / production-style) | Lands in DLQ when | Replay |
|---|---|---|---|---|
| `inventory.commands` | 1 + 3 retries | 2s, 10s, 30s / 5s, 30s, 2m (TTL queues `.retry.1-3`) | handler fails after the 3rd retry, or the message can never be read (not JSON, schema invalid, unknown type, unsupported `schemaVersion`; skips retries) | ops-api republishes to the original work queue with `x-replay-count + 1`; refuse above 5 |
| `payment.commands` | same | same | same | same |
| `order.replies` | same | same | same | same |
| BullMQ `send-email` | 5 | exponential from `EMAIL_BACKOFF_MS` (default 1s), jitter 0.5 | attempts exhausted, or a job that cannot be read (`UnrecoverableError`, no retry); stays in the failed set | ops-api `job.retry()`; counts toward the cap of 5 |
| BullMQ `reservation-deadline`, `payment-deadline` | 3 | exponential from 1s | attempts exhausted, or a job that cannot be read (`UnrecoverableError`, no retry) | `job.retry()` |

Headers added when a message is dead-lettered: `x-failure-reason`, `x-failed-at`, `x-failed-service`, `x-original-queue`, and `x-attempt` (the attempt count). `x-attempt` is the number of failures so far (1 for a message that fails for good on its first delivery, 4 after three retries); the broker's `x-death` is not relied on.

Non-retryable (go straight to the DLQ, with `x-attempt` 1 and no wait in a retry tier): a body that is not JSON, a Zod validation failure, an unknown message type, an unsupported `schemaVersion` (only version 1 is read). A consumer reads a message with `parseMessage`, which throws `NonRetryableError` for these; a handler may throw it for any other failure that trying again cannot fix. The schema version is checked before the shape, so a message from a newer producer is reported as unsupported, not as invalid. Business outcomes (out of stock, declined) are normal replies, never failures.

## 7. Idempotency and ordering

| Layer | Mechanism |
|---|---|
| HTTP `POST /orders` | Required `Idempotency-Key`; unique constraint; a repeat returns the original `orderId`; the same key with a different request is rejected with 422 (a request fingerprint is stored with the key) |
| Aggregate writes | `expectedVersion` on append; unique `(stream_id, version)` backstop; on conflict the saga reloads and re-decides |
| RabbitMQ consumers | `inbox(consumer, message_id)` unique; inbox insert and business write in one transaction; duplicate = ack silently. `message_id` is set by the sender and is stable across retries and replays |
| Stream consumers | notification: inbox on `eventId`, and `jobId = eventId`. projector: transactional `(stream_id, last_version)` checkpoint; `version <= last` skip, `version > last + 1` gap (stop and alert) |
| Business-level | payments unique on `(order_id, kind)` for charge and refund; reservations unique on `order_id`; release/commit are no-ops if already applied |
| Publishing | Outbox in the same tx as the state change; one polling relay per service (200ms, `FOR UPDATE SKIP LOCKED`); marks `published_at` after publish, so a crash between publish and mark causes a duplicate, which consumers absorb |
| Ordering | Per-order order comes from the saga's one-outstanding-command rule and `(stream_id, version)` ordering in the outbox; prefetch 1 is a mitigation, not the guarantee. Replies for different orders may interleave. A single relay per service is required to keep order |

Order-service outbox: one table, `destination` in (`stream`, `rabbit`, `schedule`) plus routing key. Event and command rows are inserted in the same transaction as the append, event row first.

## 8. Repository layout

```
apps/
  order-service/        (src/domain: aggregate, saga; eventstore.ts; app.ts; deadline.ts = deadline queues, publishers and workers)
  payment-service/      (src/provider: PaymentProvider port + mock)
  inventory-service/
  notification-service/
  projector-service/
  ops-api/
packages/
  contracts/            Zod schemas, envelope, command/reply/event catalogue (runtime dep: zod only)
  messaging/            amqplib wrapper, declareTopology(), retry/DLQ consumer, failure headers, createMessage()/createReplyRow(), inbox
  db/                   pg pool, transactions, SQL migration runner
  outbox/               outbox migration, writer, polling relay
  streams/              Redis Streams producer and consumer-group helpers
  config/               env parsing
  testing/              Testcontainers fixtures
infra/
  docker-compose.yml    infra by default; `--profile apps` adds the services
  rabbitmq/             definitions
  postgres/             init SQL: databases and roles
scripts/demo/           one script per scenario (decline, out-of-stock, timeout, cancel, mailpit-down, inventory outage, poison)
docs/
  design/  adr/
CONTEXT.md
```

- The event store and Order aggregate live in `order-service`, not a package.
- `apps/*` must not import each other; enforced by an ESLint boundary rule or `dependency-cruiser` in CI (ADR-0005).
- Run: `docker compose --profile apps up` for the demo path; `pnpm dev` (tsx) for the inner loop.

## 9. Testing strategy

**Unit (no I/O):** Order aggregate `decide`/`evolve`; saga `nextStep(state, message)` including cancel races and late payment; projector `apply`; retry-tier and backoff calculators; mock provider mode logic; Zod contracts.

**Integration (Testcontainers: Postgres, RabbitMQ, Redis, Mailpit):**
- event-store append and `expectedVersion` conflict
- outbox relay, including crash between publish and mark
- RabbitMQ retry tiers and DLQ with millisecond TTLs, unreadable messages straight to the DLQ, failure headers
- inbox dedupe under duplicate delivery
- projector against a real Stream: replay from `0`, duplicate, gap, rebuild
- BullMQ `send-email` against Mailpit, including Mailpit down
- Payment and Reservation deadline jobs: fire, no-op, and races with a reply or a cancel; late payment and late reservation
- ops-api list, replay (cap), discard

**End-to-end (compose, driven over HTTP):** five scenarios only: happy path; payment decline; out of stock; timeout with late refund; cancel after paid (`e2e/`, `pnpm test:e2e`). Deterministic through `simulate` modes and seeded SKUs; cancel after paid also uses `COMMIT_DELAY_MS` on inventory-service, a demo lever that holds each commit so the order stays `Paid` for a moment instead of racing the cancel.

Manual acceptance: the scripts in `scripts/demo/`. CI runs them all; `inventory-outage.sh` is the only check in which the real inventory-service stops and comes back.

## 10. Implementation slices

1. Walking skeleton: compose (Postgres, RabbitMQ, Redis, Mailpit), monorepo, `contracts`, `config`, one health-checked Fastify service, CI for lint, typecheck and boundaries.
2. Event-sourced order placement: `POST /orders`, idempotency key, aggregate, event store, outbox relay to the Stream, projector, `GET /orders/:id`.
3. Inventory reservation: `declareTopology()`, `inventory-service`, reserve reply, saga first step, out-of-stock rejection.
4. Payment and confirmation: `payment-service`, mock provider modes, charge, commit, `Confirmed`, timeline projection.
5. Payment failure compensation: decline, release, `ReleasingStock`.
6. Payment timeout and late refund: BullMQ deadline, `Expired`, `LatePaymentIgnored`, refund.
7. Cancellation: each allowed state, compensation queue, races.
8. Notifications: Stream consumer group, BullMQ `send-email`, Mailpit.
9. Retry and DLQ hardening: full tier and poison coverage. Each earlier slice already includes its own retry and idempotency behaviour; this slice only adds the cross-cutting coverage.
10. `ops-api`.
11. Replay and rebuild: projector rebuild command, second read model through a new consumer group.
12. Demo scripts and the five E2E scenarios.

## 11. Out of scope

Snapshots; event upcasting and schema versioning beyond the `schemaVersion` field; multiple relay instances; reservation TTL; order amendment; multi-currency and tax; auth.

## 12. Risks and open questions

**Risks**
1. **Single relay per service** is a throughput and availability limit; a second instance would break per-stream order.
2. **Stream as replay source** depends on AOF and no trimming. Production would trim and rebuild from the event store.
3. **Eventual consistency on reads:** a GET right after `POST` can 404. `?minVersion=` is the known improvement.
4. **Reservation deadline trade-offs (ADR 0009):** time spent waiting in the queue counts, so a backlog in `inventory-service` longer than the deadline expires healthy orders. After an outage it reserves and then releases stock for orders that have already ended, and another order can be rejected as out of stock in that moment. Orders placed before the deadline was deployed have none. A `Paid` order whose commit fails still waits for a replay.
5. **Release of committed stock** must be correct and idempotent in `inventory-service`; it is the least obvious compensation.
6. **Dual write to Redis for the `schedule` destination** (deadline job) is outside the Postgres transaction; mitigated by an idempotent `jobId` and at-least-once relay.
7. **Compensation ordering** (refund then release, one at a time) makes cancel slower than parallel compensation; chosen for the one-outstanding-command invariant.
8. **Poison replay loops** are bounded only by the cap of 5.
9. **Unreadable Stream events stay in the Stream:** it is never trimmed, so an event a consumer cannot read (ADR 0008) becomes a Dead letter again after every rebuild, until the code can read it. An entry that names no Order blocks nothing; if it did belong to one, a read model halts on the gap at that Order's next event.
10. **Process-manager decision must be pure and deterministic,** or at-least-once reply handling can double-emit commands; the version check and outbox dedupe are the safety net.

**Open questions for review**
1. ADR-0004 adds a third outbox destination, `schedule`, for the deadline jobs; you approved `stream` and `rabbit` only. Confirm, or move scheduling into the saga handler (non-atomic) instead.
2. Should a refund failure (DLQ) block `Cancelled`/`Expired` from being terminal? Current design: yes, the order stays transient until replayed.
3. Should `flaky` fail a configurable number of times per order (default 2) or per service lifetime? Proposed: per order.
4. Should `GET /orders` (list) be in the POC, or only by-id and timeline?
