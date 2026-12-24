/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
export const SERVICE_NAME = Symbol('SERVICE_NAME');
/** The read model database the order and customer routes query. */
export const POOL = Symbol('POOL');
/** The running read models: health and rebuilds are served from them. */
export const PROJECTORS = Symbol('PROJECTORS');
/** The whole `ProjectorRuntime`, which `ProjectorLifecycle` shuts down. */
export const RUNTIME = Symbol('RUNTIME');
