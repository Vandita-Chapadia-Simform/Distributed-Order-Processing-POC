---
status: accepted
---

# An unanswered Reservation expires the Order at once, and a Late reservation is released

An Order whose Reservation is not answered within the Reservation deadline (60 seconds by default, counted from placement) becomes `Expired` immediately, or `Cancelled` if the customer had already asked to cancel. The `ReserveStock` command is not withdrawn. If inventory-service reserves the stock later, order-service records a Late reservation and sends a Release; the Order keeps its terminal state. Decided for #67; not built yet (#68 to #70).

## Decisions and why

- **Expire at once, not through `Expiring`.** The deadline exists because inventory-service may never answer. An Order that waited in `Expiring` for that answer would be stuck again under another name. A Late payment already arrives after `Expired` and is compensated there, so a terminal Order that still sends a compensation is not new.
- **React to the late answer instead of withdrawing the command.** The Release that exists does the work, and inventory-service does not change. The saga's rule of one outstanding command per Order still gives the right sequence: the Release is sent only after the reply that names the Reservation.
- **The deadline outlasts the retries.** A failing command is retried after 2, 10 and 30 seconds. A deadline shorter than that would expire Orders a retry was about to save.
- **It covers a cancelled Order too.** A cancel in `Placed` waits for the same answer, so without this it would stay in `Cancelling`. The customer asked to cancel, so it ends `Cancelled`.
- **The deadline is scheduled with the Order.** Its outbox row is written in the same transaction as `OrderPlaced` and the command, so no new Order can be without one. The job runs in a BullMQ queue of its own, `reservation-deadline`, which leaves the jobs in `payment-deadline` as they are.
- **The Order history says what happened.** `ReservationTimedOut` comes before `OrderExpired` (reason `reservation_timeout`) or `OrderCancelled`, as `PaymentTimedOut` does for a payment. A Late reservation is `LateReservationIgnored`, then `StockReleased`. Recording it as `StockReserved` would make an ended Order look as if it were progressing.

## Considered options

- **Wait in `Expiring` until inventory-service answers.** It shows that a Release may be due, but does not guarantee an end.
- **Withdraw the command.** inventory-service would never reserve for an expired Order, but it would need a new command and a record of withdrawn Orders, and the withdrawal would wait in the same queue as the command it withdraws.
- **One queue for every step deadline.** Tidier, but it renames `payment-deadline`, and jobs already waiting there would need moving.
- **A deadline for the commit as well.** The customer has paid and the stock is reserved, so expiring would undo a good Order. A Replay finishes it instead.

## Consequences

- After an outage, inventory-service reserves and then releases stock for Orders that have already expired. Another Order can be rejected as out of stock in that moment.
- If the Release fails, it is a Dead letter in `inventory.commands.dlq`, and the stock stays reserved until an Operator replays it. The Order itself shows nothing of this beyond a `LateReservationIgnored` without a `StockReleased`.
- A backlog in inventory-service longer than the deadline expires healthy Orders, because the time spent waiting in the queue counts.
- The clock starts when the outbox relay schedules the job, normally within a second of placement. If order-service or RabbitMQ is down at that moment it starts when they are back, so the command still gets its full time.
- Orders already in `Placed` when this is deployed have no deadline. They end as before: by a reply, or by a Replay of the Dead letter.
- The new event types are permanent, because Order histories are never rewritten. The projector already records unknown types in the timeline, so an older one does not halt on them.
