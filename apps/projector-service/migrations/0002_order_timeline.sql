-- Every event of every order, one row per (stream, version): what happened, who did it, when.
-- Written in the same transaction as the read model and the checkpoint.
CREATE TABLE order_timeline (
  stream_id   text        NOT NULL,
  version     integer     NOT NULL,
  type        text        NOT NULL,
  actor       jsonb       NOT NULL,
  occurred_at timestamptz NOT NULL,
  payload     jsonb       NOT NULL,
  PRIMARY KEY (stream_id, version)
);
