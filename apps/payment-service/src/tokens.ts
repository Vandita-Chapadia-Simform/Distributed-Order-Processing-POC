/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
/** The service's own database, which the read routes query. */
export const POOL = Symbol('POOL');
