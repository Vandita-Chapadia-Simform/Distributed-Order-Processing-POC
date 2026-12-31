import { skuParamsSchema, type SkuParams, type StockLevel, type StockResponse } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param } from '@nestjs/common';
import { readStock, readStockLevel } from './reads';
import { POOL } from './tokens';

@Controller('stock')
export class StockController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get()
  async list(): Promise<StockResponse> {
    return { stock: await readStock(this.pool) };
  }

  @Get('{:sku}')
  async one(@Param(new ZodValidationPipe(skuParamsSchema, () => ({ error: 'invalid_sku' }))) { sku }: SkuParams): Promise<StockLevel> {
    const level = await readStockLevel(this.pool, sku);
    if (!level) throw new ReplyError(404, { error: 'not_found', message: 'No such SKU' });
    return level;
  }
}
