-- Fingerprint of the request that claimed the key, so a reused key with a different body is detectable.
ALTER TABLE idempotency_keys ADD COLUMN request_hash text;
