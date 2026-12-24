import { OPERATOR_HEADER, type DeadLettersResponse, type ReplayResponse } from '@dop/contracts';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Delete, Get, Headers, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { operatorOf } from './operator';
import type { Ops } from './ops';
import { OPS } from './tokens';

const queueQuery = new ZodValidationPipe(z.object({ queue: z.string().min(1).optional() }), () => ({ error: 'invalid_query' }));
const itemParams = new ZodValidationPipe(z.object({ queue: z.string().min(1), id: z.string().min(1) }), () => ({ error: 'invalid_params' }));
const notFound = { error: 'dead_letter_not_found' };

/**
 * Each handler checks its request in the order the Fastify handlers did: the operator first, then the query or the
 * params, then the queue. So it parses the raw header, query and params itself rather than through parameter pipes,
 * whose order against each other is not the handler's to decide. Parameters are written `{:queue}` so that an empty
 * segment reaches the handler, as Fastify's router let it, and gets `invalid_params` rather than a 404.
 */
@Controller('dead-letters')
export class DeadLettersController {
  constructor(@Inject(OPS) private readonly ops: Ops) {}

  @Get()
  async list(@Query() rawQuery: unknown): Promise<DeadLettersResponse> {
    const { queue } = queueQuery.transform(rawQuery);
    if (queue !== undefined) this.knownQueue(queue);
    return { deadLetters: await this.ops.list(queue) };
  }

  @Post('replay')
  @HttpCode(200)
  async replayAll(@Headers(OPERATOR_HEADER) rawOperator: unknown, @Query() rawQuery: unknown): Promise<ReplayResponse> {
    const operator = operatorOf(rawOperator);
    const { queue } = queueQuery.transform(rawQuery);
    if (queue !== undefined) this.knownQueue(queue);
    return this.ops.replayAll(operator, queue);
  }

  @Post('{:queue}/{:id}/replay')
  @HttpCode(200)
  async replay(@Headers(OPERATOR_HEADER) rawOperator: unknown, @Param() rawParams: unknown): Promise<ReplayResponse> {
    const operator = operatorOf(rawOperator);
    const { queue, id } = itemParams.transform(rawParams);
    this.knownQueue(queue);
    const outcome = await this.ops.replay(queue, id, operator);
    if (!outcome) throw new ReplyError(404, notFound);
    const body: ReplayResponse = { replayed: outcome.outcome === 'replayed' ? 1 : 0, refused: outcome.outcome === 'refused' ? 1 : 0, results: [outcome] };
    // A refusal is a 409 with the same body. Thrown, because Nest sets the route's status over one set on the response.
    if (outcome.outcome !== 'replayed') throw new ReplyError(409, body);
    return body;
  }

  @Delete('{:queue}/{:id}')
  @HttpCode(204)
  async discard(@Headers(OPERATOR_HEADER) rawOperator: unknown, @Param() rawParams: unknown): Promise<void> {
    const operator = operatorOf(rawOperator);
    const { queue, id } = itemParams.transform(rawParams);
    if (!(await this.ops.discard(queue, id, operator))) throw new ReplyError(404, notFound);
  }

  private knownQueue(queue: string): void {
    if (!this.ops.knows(queue)) throw new ReplyError(404, { error: 'unknown_queue' });
  }
}
