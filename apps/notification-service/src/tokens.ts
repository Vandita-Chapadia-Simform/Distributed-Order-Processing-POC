/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
export const SERVICE_NAME = Symbol('SERVICE_NAME');
/** The whole `NotificationRuntime`: its parts always travel together and only `NotificationLifecycle` uses them. */
export const RUNTIME = Symbol('RUNTIME');
