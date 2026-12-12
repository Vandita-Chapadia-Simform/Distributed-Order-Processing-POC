-- Who an order belongs to, learned from OrderPlaced: the events that end an order do not carry it.
CREATE TABLE order_contacts (
  order_id    uuid PRIMARY KEY,
  customer_id text NOT NULL
);

-- One row per event that should have produced an email, keyed by the event id (the job id too).
-- status: queued -> sent, or retrying -> failed while the job is retried; skipped when no recipient was known.
CREATE TABLE email_log (
  event_id        uuid        PRIMARY KEY,
  order_id        uuid        NOT NULL,
  template        text        NOT NULL,
  recipient       text,
  status          text        NOT NULL,
  attempts        integer     NOT NULL DEFAULT 0,
  last_error      text,
  smtp_message_id text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX email_log_order ON email_log (order_id);
