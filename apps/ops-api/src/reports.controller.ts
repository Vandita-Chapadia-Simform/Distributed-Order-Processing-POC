import { auditQuerySchema, type AuditQuery, type AuditResponse, type StatsResponse } from '@dop/contracts';
import { ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import type { Ops } from './ops';
import { OPS } from './tokens';


/** What an Operator reads: queue and job counts, and the record of what Operators did. */
@Controller()
export class ReportsController {
  constructor(@Inject(OPS) private readonly ops: Ops) {}

  @Get('stats')
  stats(): Promise<StatsResponse> {
    return this.ops.stats();
  }

  @Get('audit')
  async audit(@Query(new ZodValidationPipe(auditQuerySchema, () => ({ error: 'invalid_query' }))) { limit }: AuditQuery): Promise<AuditResponse> {
    return { entries: await this.ops.audit(limit) };
  }
}
