import { z } from 'zod';

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

export * from './actor';
export * from './envelope';
export * from './inventory';
export * from './message';
export * from './notification';
export * from './ops';
export * from './orders';
export * from './payment';
