CREATE TABLE events (
  stream_id      text        NOT NULL,
  version        integer     NOT NULL CHECK (version > 0),
  event_id       uuid        NOT NULL UNIQUE,
  type           text        NOT NULL,
  schema_version integer     NOT NULL,
  occurred_at    timestamptz NOT NULL,
  correlation_id text        NOT NULL,
  causation_id   text,
  actor          jsonb       NOT NULL,
  payload        jsonb       NOT NULL,
  PRIMARY KEY (stream_id, version)
);

CREATE TABLE idempotency_keys (
  key        text        PRIMARY KEY,
  order_id   uuid        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
