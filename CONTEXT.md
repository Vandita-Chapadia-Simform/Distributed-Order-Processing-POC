# Distributed Order Processing

A proof-of-concept system that takes customer orders through stock reservation, payment and confirmation asynchronously, with a full audit history of every order.

## Language

**Order**:
A customer's request to buy one or more lines of goods, tracked from placement to a terminal outcome.
_Avoid_: Purchase, transaction, basket

**Order line**:
One SKU and quantity within an Order, with the unit price fixed at placement.
_Avoid_: Item, product row

**SKU**:
The identifier of a sellable good in the seeded catalogue.
_Avoid_: Product ID, article

**Order history**:
The ordered, append-only record of everything that happened to an Order, including who caused it and when.
_Avoid_: Audit log, changelog

**Version** (of an Order):
How many Domain events its Order history holds. A Projection shows an Order at the Version it has reached, which can be behind.
_Avoid_: Revision, sequence number

**Actor**:
The party responsible for a change: a customer, a system service, or an operator.
_Avoid_: User, caller

**Reservation**:
Stock set aside for an Order, all lines or none.
_Avoid_: Hold, allocation

**Commit** (of a Reservation):
Turning a Reservation into permanently sold stock.
_Avoid_: Finalise, deduct

**Release** (of a Reservation):
Returning reserved or committed stock to availability because the Order will not complete.
_Avoid_: Unreserve, restock

**Payment**:
A charge made for an Order through the mock provider.
_Avoid_: Transaction, charge record

**Refund**:
Returning a successful Payment to the customer.
_Avoid_: Reversal, chargeback

**Late payment**:
A successful Payment that arrives after its Order has expired or been cancelled.
_Avoid_: Orphan payment

**Payment deadline**:
The time within which a Payment must report back before the Order expires.
_Avoid_: Payment timeout (that is the simulated provider mode)

**Reservation deadline**:
The time within which a Reservation must be answered before the Order ends without it: expired, or cancelled if the customer had asked for that.
_Avoid_: Reservation timeout, reservation TTL (that would be how long reserved stock is kept)

**Late reservation**:
A Reservation made after its Order has expired or been cancelled.
_Avoid_: Orphan reservation, leaked stock

**Simulation mode**:
The mock provider behaviour requested on an Order: success, decline, timeout, hang or flaky.
_Avoid_: Test flag, fault mode

## Order lifecycle

**Saga**:
The sequence of steps and compensations that carries an Order from placement to a terminal outcome.
_Avoid_: Workflow, flow

**Compensation**:
A step that undoes an earlier saga step (Release, Refund).
_Avoid_: Rollback, undo

**Terminal state**:
An Order state from which nothing further happens: Confirmed, Rejected, PaymentFailed, Expired or Cancelled.
_Avoid_: Final status

**Transient state**:
An Order state that waits for a compensation to finish: Cancelling, Expiring or ReleasingStock.
_Avoid_: Pending state

## Messaging

**Command**:
A message asking one service to do something, such as reserve stock.
_Avoid_: Request, job

**Reply**:
A message a service sends back to the Order saga reporting the outcome of a Command.
_Avoid_: Response, ack

**Domain event**:
A fact about an Order recorded in its history and fanned out to read-side consumers.
_Avoid_: Notification, message

**Dead letter**:
A message, job or Domain event that one consumer exhausted its retries on, or could never process, parked for an operator. A Domain event that several consumers fail on is one Dead letter for each of them.
_Avoid_: Failed message, poison (poison is one cause)

**Replay** (of a Dead letter):
An operator putting a Dead letter back into circulation after the cause is fixed.
_Avoid_: Retry (retry is automatic)

**Discard** (of a Dead letter):
An operator giving a Dead letter up for good: it will not be processed by the consumer that failed on it.
_Avoid_: Delete, skip

**Blocked Order**:
An Order that one consumer has stopped advancing, because one of its Domain events is a Dead letter there. The Order itself carries on, and so do other consumers and other Orders.
_Avoid_: Parked order (a Dead letter is parked), held order, stuck order

**Projection**:
A read model built from Domain events to answer queries.
_Avoid_: View, report table

**Rebuild** (of a Projection):
An operator emptying a Projection and replaying the whole Stream into it, so it ends up as if it had been built from the start. A new Projection is built the same way, through a consumer group of its own.
_Avoid_: Replay (that is for Dead letters), reindex, resync

**Operator**:
A person running the system who inspects and replays Dead letters.
_Avoid_: Admin, support user
