import { z } from 'zod';

export const actorKindSchema = z.enum(['customer', 'system', 'operator']);

/** Who caused a change. */
export const actorSchema = z.object({
  kind: actorKindSchema,
  id: z.string().min(1),
});
export type Actor = z.infer<typeof actorSchema>;

export const ANONYMOUS_CUSTOMER_ID = 'anonymous';
