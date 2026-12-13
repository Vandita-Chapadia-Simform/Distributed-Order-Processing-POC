-- A second read model, fed by its own consumer group (`analytics`) from the same Stream: what each customer has ordered.
CREATE TABLE customer_stats (
  customer_id        text   PRIMARY KEY,
  orders_placed      bigint NOT NULL,
  total_placed_cents bigint NOT NULL
);

-- Its own checkpoint: a read model is as far along as its own group, whatever the others have done.
CREATE TABLE analytics_checkpoint (
  stream_id    text    PRIMARY KEY,
  last_version integer NOT NULL
);
