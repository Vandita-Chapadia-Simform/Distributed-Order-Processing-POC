/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
export const SERVICE_NAME = Symbol('SERVICE_NAME');
export const PLACE_ORDER = Symbol('PLACE_ORDER');
export const CANCEL_ORDER = Symbol('CANCEL_ORDER');
/** Reads the raw event stream of an order. */
export const READ_EVENTS = Symbol('READ_EVENTS');
/** The whole `OrderServiceRuntime`, which `OrderLifecycle` shuts down. */
export const RUNTIME = Symbol('RUNTIME');
