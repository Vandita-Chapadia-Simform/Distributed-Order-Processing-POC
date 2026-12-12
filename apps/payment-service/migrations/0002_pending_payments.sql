-- A charge the provider has not answered yet (the `timeout` and `hang` modes). `reply_at` is when the
-- provider answers; null means it never does. The command is kept so the late reply can name its cause.
ALTER TABLE payments DROP CONSTRAINT payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check CHECK (status IN ('succeeded', 'declined', 'pending'));
ALTER TABLE payments ADD COLUMN reply_at       timestamptz;
ALTER TABLE payments ADD COLUMN command_id     uuid;
ALTER TABLE payments ADD COLUMN correlation_id text;
CREATE INDEX payments_pending ON payments (reply_at) WHERE status = 'pending' AND reply_at IS NOT NULL;
