/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
/** The read model database the order and customer routes query. */
export const POOL = Symbol('POOL');
/** The running read models: health and rebuilds are served from them. */
export const PROJECTORS = Symbol('PROJECTORS');
