import { z } from 'zod';

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

/** A service that stopped on purpose, for example a projector that found a gap in a stream: it needs an Operator. */
export const haltedHealthResponseSchema = z.object({
  status: z.literal('halted'),
  service: z.string().min(1),
  reason: z.string().min(1),
});

export type HaltedHealthResponse = z.infer<typeof haltedHealthResponseSchema>;

export * from './actor';
export * from './envelope';
export * from './inventory';
export * from './message';
export * from './notification';
export * from './ops';
export * from './orders';
export * from './payment';
