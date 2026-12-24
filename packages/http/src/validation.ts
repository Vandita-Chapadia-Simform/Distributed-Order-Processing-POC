import type { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { ReplyError } from './errors';

/** What a failed parse answers by default: the shape every route used under Fastify. */
const invalidRequest = (issues: z.core.$ZodIssue[]) => ({ error: 'invalid_request', issues });

/**
 * Parses a body, params or query with a Zod schema from `@dop/contracts`. A failure answers 400 with
 * `{ error: 'invalid_request', issues }`, or with the body `onError` builds (for example `{ error: 'invalid_order_id' }`).
 */
export class ZodValidationPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(
    private readonly schema: S,
    private readonly onError: (issues: z.core.$ZodIssue[]) => unknown = invalidRequest,
  ) {}

  transform(value: unknown): z.output<S> {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) throw new ReplyError(400, this.onError(parsed.error.issues));
    return parsed.data;
  }
}
