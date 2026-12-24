import { Body, Controller, Get, HttpCode, Module, Param, Post, Res } from '@nestjs/common';
import { createTestApp, httpShape, internalError, JSON_CONTENT_TYPE, jsonShape, routeNotFound, type TestApp } from '@dop/testing';
import type { Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createHttpApp, ReplyError, ZodValidationPipe } from './index';

// A throwaway module, not a service: it proves the shared HTTP setup gives Fastify's responses
// (the step 0 characterization tests, docs/design/nestjs-migration.md section 3.3) before any service moves.
const thingSchema = z.object({ name: z.string().min(1) });
const idParam = z.object({ id: z.uuid() });
const thingId = '11111111-1111-4111-8111-111111111111';

class PgLikeError extends Error {
  code = '23505';
}

@Controller()
class HealthController {
  @Get('health')
  health() {
    return { status: 'ok', service: 'test-service' };
  }
}

@Controller('things')
class ThingsController {
  @Post()
  @HttpCode(202)
  create(@Body(new ZodValidationPipe(thingSchema)) body: z.output<typeof thingSchema>) {
    return { created: body.name };
  }

  /** Echoes what the JSON parser made of the body. */
  @Post('echo')
  echo(@Body() body: unknown) {
    return { body: body ?? null };
  }

  @Get('fails')
  fails() {
    throw new Error('store unreachable');
  }

  @Get('fails-with-code')
  failsWithCode() {
    throw new PgLikeError('duplicate key');
  }

  @Get(':id')
  find(@Param(new ZodValidationPipe(idParam, () => ({ error: 'invalid_thing_id' }))) params: z.output<typeof idParam>, @Res({ passthrough: true }) res: Response) {
    res.status(404).header('Retry-After', '1');
    return { error: 'not_found', message: `No thing ${params.id} yet` };
  }

  @Post('conflict')
  conflict() {
    throw new ReplyError(409, { error: 'conflict', message: 'already there' });
  }
}

@Module({ controllers: [HealthController, ThingsController] })
class TestModule {}

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp(createHttpApp(TestModule));
});
afterAll(() => app.close());

const json = { 'content-type': 'application/json' };

describe('configureHttp', () => {
  it('serves a controller route as JSON', async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/health' }))).toEqual(jsonShape(200, { status: 'ok', service: 'test-service' }));
  });

  it("answers an unmatched route with Fastify's 404 body", async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/nope' }))).toEqual(routeNotFound('GET', '/nope'));
    expect(httpShape(await app.inject({ method: 'POST', url: '/health' }))).toEqual(routeNotFound('POST', '/health'));
  });

  it('answers HEAD on a GET route with the same status and Content-Type and no body', async () => {
    expect(httpShape(await app.inject({ method: 'HEAD', url: '/health' }))).toEqual({ status: 200, contentType: JSON_CONTENT_TYPE, body: '' });
  });

  it('sends no X-Powered-By header', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).headers['x-powered-by']).toBeUndefined();
  });

  it('sets the status and headers a controller chooses', async () => {
    const res = await app.inject({ method: 'GET', url: `/things/${thingId}` });
    expect(httpShape(res)).toEqual(jsonShape(404, { error: 'not_found', message: `No thing ${thingId} yet` }));
    expect(res.headers['retry-after']).toBe('1');
  });

  describe('JSON bodies (order-service rule)', () => {
    it('answers malformed JSON with 400 and the JSON.parse message', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/things/echo', headers: json, payload: '{bad' }))).toEqual(
        jsonShape(400, { statusCode: 400, error: 'Bad Request', message: "Expected property name or '}' in JSON at position 1 (line 1 column 2)" }),
      );
    });

    it('reads an empty JSON body as {}', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/things/echo', headers: json, payload: '' }))).toEqual(jsonShape(201, { body: {} }));
    });

    it('accepts application/json with a charset', async () => {
      const headers = { 'content-type': 'application/json; charset=utf-8' };
      expect(httpShape(await app.inject({ method: 'POST', url: '/things/echo', headers, payload: '{"a":1}' }))).toEqual(jsonShape(201, { body: { a: 1 } }));
    });

    it('leaves the body undefined when there is none and no Content-Type', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/things/echo' }))).toEqual(jsonShape(201, { body: null }));
    });
  });

  describe('ZodValidationPipe', () => {
    it('passes the parsed value to the handler', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/things', payload: { name: 'lamp' } }))).toEqual(jsonShape(202, { created: 'lamp' }));
    });

    it('answers a failure with invalid_request and the Zod issues', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/things', payload: { name: '' } }))).toEqual(
        jsonShape(400, {
          error: 'invalid_request',
          issues: [{ origin: 'string', code: 'too_small', minimum: 1, inclusive: true, path: ['name'], message: 'Too small: expected string to have >=1 characters' }],
        }),
      );
    });

    it('answers with a route-specific body when given one', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/things/not-a-uuid' }))).toEqual(jsonShape(400, { error: 'invalid_thing_id' }));
    });
  });

  describe('HttpErrorFilter', () => {
    it("answers a thrown error with Fastify's 500 body", async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/things/fails' }))).toEqual(internalError('store unreachable'));
    });

    it("keeps the error's code, as Fastify does", async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/things/fails-with-code' }))).toEqual(
        jsonShape(500, { statusCode: 500, code: '23505', error: 'Internal Server Error', message: 'duplicate key' }),
      );
    });

    it('sends a ReplyError as given', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/things/conflict' }))).toEqual(jsonShape(409, { error: 'conflict', message: 'already there' }));
    });
  });
});
