---
status: accepted
---

# A read can ask for a minimum Version, and waits briefly for it

Placing or cancelling an Order returns the Order's Version. A client can send it back as `?minVersion=N` when it reads the Order or its timeline. projector-service then answers with the Order at Version N or later, waiting up to 2 seconds for the Projection to catch up, and otherwise answers 503 `not_caught_up` with `Retry-After`. Only an Order that cannot catch up by itself is served older than asked, and it is marked `stale`. Without the parameter, reads are unchanged. Decided for #75; not built yet.

## Decisions and why

- **Wait briefly instead of answering at once.** The Projection is normally about 250 ms behind, because the outbox relay polls every 200 ms. An immediate "not yet" would be the usual first answer, and `Retry-After` cannot ask for less than a second. The limit is `MIN_VERSION_WAIT_MS`; 0 turns waiting off.
- **503 when the Order is visible but behind.** The request is right and will succeed later, which is what 503 with `Retry-After` says. order-service already answers this way for `order_busy`.
- **404, as today, when the Order is not visible after the wait.** projector-service cannot tell an Order it has not seen from one that does not exist, and clients already handle this answer. 503 therefore has one meaning.
- **A Blocked Order, or one frozen by a Discard, is served at once with `stale: true`.** It stays behind until an Operator acts, so waiting and retrying are pointless. The answer carries its Version, so the client can see how old it is.
- **A halted read model answers without waiting:** 503 if the Order is behind, 404 if it is not visible. A Rebuild gets no special case: the Projection is advancing, so the normal wait applies.
- **The Version travels in the response body,** under the name the reads already use. A repeated cancel records nothing and returns the current Version, which already includes the first cancel.
- **A waiting read polls the database** every 50 ms and holds a connection only during each check, because the pool is small and shared with the consumers. It stops when the client disconnects or the service shuts down.

## Considered options

- **Answer at once and let the client retry.** Simpler for the service, but it moves the wait into every client.
- **404 for every "not yet".** After a cancel it would say that an Order the client has just read does not exist.
- **409 or 425.** 409 already means that an Order cannot be cancelled; 425 belongs to TLS early data.
- **Refuse a Blocked Order.** The client would retry until an Operator acted, and see nothing meanwhile.
- **An `ETag` header.** It would suggest conditional requests and caching, which the reads do not offer.
- **Have the consumer wake the waiting read.** Faster and without polling, but it works only while both run in one process.
- **Read from the event store when the Projection is behind.** Always current, but the query side would depend on order-service's database (ADR 0005).
- **Let the client choose the wait.** Nobody has asked for it, and it can be added later.

## Consequences

- With `minVersion`, a 200 can still be older than asked, so a client has to check `stale`.
- A `minVersion` the Order never reaches costs the full wait and ends in 503 every time. projector-service cannot recognise it, so clients should send only Versions they got from a write.
- A lagging Projection now shows up as 503s, which monitoring may count as server errors.
- Each waiting read costs up to 40 small queries.
- `GET /customers/{id}/stats` has no such parameter: it covers many Orders, so the Version of one says nothing about it.
