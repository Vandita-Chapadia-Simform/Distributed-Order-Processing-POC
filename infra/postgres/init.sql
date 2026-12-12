-- One database and one login role per service (ADR-0005). Dev-only passwords.
-- Each role owns its database; CONNECT is revoked from PUBLIC so no other role can enter it.
CREATE ROLE orders_svc        LOGIN PASSWORD 'orders_svc';
CREATE ROLE payments_svc      LOGIN PASSWORD 'payments_svc';
CREATE ROLE inventory_svc     LOGIN PASSWORD 'inventory_svc';
CREATE ROLE notifications_svc LOGIN PASSWORD 'notifications_svc';
CREATE ROLE projector_svc     LOGIN PASSWORD 'projector_svc';

CREATE DATABASE orders        OWNER orders_svc;
CREATE DATABASE payments      OWNER payments_svc;
CREATE DATABASE inventory     OWNER inventory_svc;
CREATE DATABASE notifications OWNER notifications_svc;
CREATE DATABASE projections   OWNER projector_svc;

REVOKE CONNECT ON DATABASE orders, payments, inventory, notifications, projections FROM PUBLIC;
GRANT CONNECT ON DATABASE orders        TO orders_svc;
GRANT CONNECT ON DATABASE payments      TO payments_svc;
GRANT CONNECT ON DATABASE inventory     TO inventory_svc;
GRANT CONNECT ON DATABASE notifications TO notifications_svc;
GRANT CONNECT ON DATABASE projections   TO projector_svc;
