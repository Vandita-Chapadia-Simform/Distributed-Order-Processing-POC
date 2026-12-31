---
status: accepted
---

# An unreadable Stream event becomes a Dead letter and blocks only its Order

When a consumer group cannot read an entry of `orders.events`, the entry becomes a Dead letter of that group, kept in Redis, and the group stops advancing that one Order until an Operator replays or discards it. Every other Order, and every other group, carries on. ops-api records the Operator's request in Redis and the group's own consumer carries it out. This applies to `projector`, `analytics` and `notifications`. Decided for #55 and built in #57 to #60.

## Decisions and why

- **Block one Order, not the group.** A read model applies an Order's versions without gaps, so it cannot step over an unreadable event: the next version is a `GapError`, which halts the whole read model. Holding back only that Order keeps the rest moving and never serves a wrong status. Its later events are not copied: the Stream is never trimmed, so they are read again when the Order resumes. A Blocked Order therefore has one Dead letter at a time per group.
- **notification-service blocks too**, although it checks no versions. If `OrderPlaced` is the unreadable event, carrying on would log the Order's final email as `skipped`, and a later Replay would not send it.
- **Only unreadable entries become Dead letters.** Malformed JSON, a failed schema and an unsupported `schemaVersion` cannot be fixed by waiting. Any other failure is retried in place, so an outage never fills the Dead letters. An entry stuck for longer than a limit (30 seconds by default) turns `/health` to 503 until it succeeds.
- **Dead letters live in Redis, per group.** ops-api has no database and already reads Redis. A group's failure is its own: a bug is often in one consumer only. An entry is acknowledged only after its Dead letter is written, so a crash in between repeats the write under the same id.
- **The owning consumer carries out a Replay.** It reprocesses the original entry between reads, then the events waiting behind it, so a Replay never races with normal consumption and the Stream keeps one entry per event. The request travels through Redis because the projector and notification-service never touch RabbitMQ (ADR 0002).
- **A Discard freezes the Order in a read model.** A status only moves from the one it expects, so applying later events over a missing one could leave a Confirmed Order at `Placed` for good. The Order keeps its last good data, marked `stale`. notification-service, whose events stand alone, carries on with the later ones.
- **A Rebuild forgets the read model's Dead letters and Discards**, because it ends as if built from the start. Replay counts survive, so a Rebuild does not reset the limit of 5.

## Considered options

- **Halt the read model on an unreadable event.** Simplest, and visible on `/health`, but one event still stops every Order.
- **Skip the event and move the checkpoint on.** The read model would be wrong with nothing to show it.
- **Dead-letter any failure after N attempts.** A Postgres outage would turn healthy events into Dead letters.
- **Dead letters in each service's Postgres, read by ops-api over HTTP.** They could share a transaction with the checkpoint, but ops-api would depend on those services being up.
- **ops-api appends the event to `orders.events` again.** Every group would receive it, and the permanent history would hold the event twice.

## Consequences

- `replayed` from ops-api means handed over, as it does for a BullMQ job. A Dead letter that fails again comes back with its replay count one higher; if the service is down, the request waits.
- An unreadable event that was discarded comes back as a Dead letter after every Rebuild until the code can read it. A frozen Order recovers only through a Rebuild.
- Customer totals can miss an Order whose `OrderPlaced` is unreadable, and cannot say whose it was. The counts of blocked and discarded Orders in `GET /admin/read-models` are the signal.
- An entry whose Order cannot be identified blocks nothing; if it belonged to an Order, a read model halts at that Order's next event, as before.
- One consumer per group is still assumed.
