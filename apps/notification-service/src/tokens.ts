/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
export const SERVICE_NAME = Symbol('SERVICE_NAME');
export const NOTIFIER = Symbol('NOTIFIER');
export const EMAIL_WORKER = Symbol('EMAIL_WORKER');
export const EMAIL_QUEUE = Symbol('EMAIL_QUEUE');
export const POOL = Symbol('POOL');
export const STREAM_REDIS = Symbol('STREAM_REDIS');
export const BULL_CONNECTION = Symbol('BULL_CONNECTION');
