# Orchestrated saga inside order-service

The saga is a process manager in `order-service`, driven by replies. It sends at most one outstanding command per order and sequences compensations one at a time. Choreography was rejected because compensations, the payment deadline and cancellation races would be scattered across three services. Ordering of an order's commands is guaranteed by this one-outstanding rule, not by RabbitMQ.
