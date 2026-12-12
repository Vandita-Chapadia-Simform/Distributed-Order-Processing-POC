-- available = on_hand - reserved
CREATE TABLE stock (
  sku      text    PRIMARY KEY,
  on_hand  integer NOT NULL CHECK (on_hand >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  CHECK (reserved <= on_hand)
);

CREATE TABLE reservations (
  order_id       uuid        PRIMARY KEY,
  reservation_id uuid        NOT NULL UNIQUE,
  status         text        NOT NULL,
  lines          jsonb       NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Demo stock: plenty, plenty, low (3), and none.
INSERT INTO stock (sku, on_hand) VALUES
  ('SKU-WIDGET', 100),
  ('SKU-GADGET', 50),
  ('SKU-RARE', 3),
  ('SKU-SOLDOUT', 0);
