CREATE TABLE order_summary (
  order_id    uuid        PRIMARY KEY,
  status      text        NOT NULL,
  customer_id text        NOT NULL,
  total_cents integer     NOT NULL,
  lines       jsonb       NOT NULL,
  simulate    text        NOT NULL,
  placed_at   timestamptz NOT NULL,
  version     integer     NOT NULL
);

-- Last event version applied per stream; updated in the same transaction as the read model.
CREATE TABLE projection_checkpoint (
  stream_id    text    PRIMARY KEY,
  last_version integer NOT NULL
);
