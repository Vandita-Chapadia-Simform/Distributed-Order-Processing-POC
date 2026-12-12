# Event-source only the Order aggregate

Only Order is persisted as an append-only event stream. Payment and Inventory use ordinary state tables and publish replies through their own outboxes. Order is where the audit history and replay have value; event-sourcing all three would triple the POC's cost without demonstrating anything new. Reversing this later means migrating a state table into a stream.
