-- One row per money movement. (order_id, kind) is unique, so a charge or refund happens once per order
-- however many times its command is delivered.
CREATE TABLE payments (
  payment_id uuid        PRIMARY KEY,
  order_id   uuid        NOT NULL,
  kind       text        NOT NULL CHECK (kind IN ('charge', 'refund')),
  status     text        NOT NULL CHECK (status IN ('succeeded', 'declined')),
  amount     integer     NOT NULL CHECK (amount >= 0),
  simulate   text        NOT NULL, -- the mode the order asked for, kept for audit of what the mock did
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, kind)
);
