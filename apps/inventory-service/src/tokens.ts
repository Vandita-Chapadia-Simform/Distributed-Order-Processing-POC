/** Injection tokens: tsx and Vitest emit no type metadata, so every injected value is named by a Symbol. */
export const SERVICE_NAME = Symbol('SERVICE_NAME');
export const POOL = Symbol('POOL');
export const INVENTORY = Symbol('INVENTORY');
