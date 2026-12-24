/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
export const SERVICE_NAME = Symbol('SERVICE_NAME');
/** The Operator's tools the routes call: dead letters, stats and the audit log. */
export const OPS = Symbol('OPS');
/** The whole `OpsRuntime`, which `OpsLifecycle` shuts down. */
export const RUNTIME = Symbol('RUNTIME');
