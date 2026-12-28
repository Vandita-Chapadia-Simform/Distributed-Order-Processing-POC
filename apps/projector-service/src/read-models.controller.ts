import { readModelParamsSchema, type ReadModelParams, type ReadModelsResponse, type RebuildResponse } from '@dop/contracts';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { RebuildInProgressError, type RunningProjector } from './projection';
import { PROJECTORS } from './tokens';


@Controller('admin/read-models')
export class ReadModelsController {
  constructor(@Inject(PROJECTORS) private readonly projectors: RunningProjector[]) {}

  @Get()
  async list(): Promise<ReadModelsResponse> {
    return { readModels: await Promise.all(this.projectors.map((p) => p.status())) };
  }

  @Post('{:name}/rebuild')
  @HttpCode(202)
  async rebuild(@Param(new ZodValidationPipe(readModelParamsSchema, () => ({ error: 'invalid_read_model' }))) { name }: ReadModelParams): Promise<RebuildResponse> {
    const projector = this.projectors.find((p) => p.name === name);
    if (!projector) throw new ReplyError(404, { error: 'unknown_read_model' });
    try {
      await projector.rebuild();
    } catch (err) {
      if (err instanceof RebuildInProgressError) throw new ReplyError(409, { error: 'rebuild_in_progress', message: err.message });
      throw err;
    }
    return { name: projector.name, group: projector.group, status: 'rebuilding' };
  }
}
