import { Body, Controller, Delete, Get, HttpCode, Injectable, Module, Param, Post, Res, type OnModuleDestroy } from '@nestjs/common';
import { createTestApp, httpShape, internalError, JSON_CONTENT_TYPE, jsonShape, routeNotFound, type TestApp } from '@dop/testing';
import type { Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

  /** Echoes the body even on GET, to show it is ignored there. */
  @Get('echo')
  echoGet(@Body() body: unknown) {
    return { body: body ?? null };
  }

  @Delete('echo')
  echoDelete(@Body() body: unknown) {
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

/** order-service's JSON rule. */
let app: TestApp;
/** Fastify's own JSON parser, as projector-service and ops-api have it. */
let strict: TestApp;
beforeAll(async () => {
  app = await createTestApp(createHttpApp(TestModule, { json: 'lenient' }));
  strict = await createTestApp(createHttpApp(TestModule));
});
afterAll(async () => {
  await app.close();
  await strict.close();
});

const json = { 'content-type': 'application/json' };

describe('configureHttp', () => {
  it('serves a controller route as JSON', async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/health' }))).toEqual(jsonShape(200, { status: 'ok', service: 'test-service' }));
  });

  it("answers an unmatched route with Fastify's 404 body", async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/nope' }))).toEqual(routeNotFound('GET', '/nope'));
    expect(httpShape(await app.inject({ method: 'POST', url: '/health' }))).toEqual(routeNotFound('POST', '/health'));
  });

  it('puts the raw URL, query included, in the 404 message', async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/nope?x=1' }))).toEqual(routeNotFound('GET', '/nope?x=1'));
  });

  it('matches paths strictly: a trailing slash or other case is 404', async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/health/' }))).toEqual(routeNotFound('GET', '/health/'));
    expect(httpShape(await app.inject({ method: 'GET', url: '/HEALTH' }))).toEqual(routeNotFound('GET', '/HEALTH'));
    expect(httpShape(await app.inject({ method: 'GET', url: `/Things/${thingId}` }))).toEqual(routeNotFound('GET', `/Things/${thingId}`));
  });

  it('answers OPTIONS with 404, on a known path too', async () => {
    expect(httpShape(await app.inject({ method: 'OPTIONS', url: '/health' }))).toEqual(routeNotFound('OPTIONS', '/health'));
    expect(httpShape(await app.inject({ method: 'OPTIONS', url: '/nope' }))).toEqual(routeNotFound('OPTIONS', '/nope'));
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

  describe('JSON bodies (lenient: order-service rule)', () => {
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

  describe('request bodies, either JSON mode', () => {
    const unsupported = jsonShape(415, { statusCode: 415, code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE', error: 'Unsupported Media Type', message: 'Unsupported Media Type' });

    it('passes a text/plain body through as a string', async () => {
      for (const target of [app, strict]) {
        const headers = { 'content-type': 'text/plain' };
        expect(httpShape(await target.inject({ method: 'POST', url: '/things/echo', headers, payload: 'hi' }))).toEqual(jsonShape(201, { body: 'hi' }));
        expect(httpShape(await target.inject({ method: 'POST', url: '/things/echo', headers, payload: '' }))).toEqual(jsonShape(201, { body: '' }));
      }
    });

    it('answers an unsupported content type with 415, even with an empty body', async () => {
      for (const target of [app, strict]) {
        for (const payload of ['<x/>', '']) {
          const res = await target.inject({ method: 'POST', url: '/things/echo', headers: { 'content-type': 'application/xml' }, payload });
          expect(httpShape(res)).toEqual(unsupported);
        }
        const form = await target.inject({ method: 'DELETE', url: '/things/echo', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'a=1' });
        expect(httpShape(form)).toEqual(unsupported);
      }
    });

    it('answers a body without a Content-Type with 415', async () => {
      for (const target of [app, strict]) {
        expect(httpShape(await target.inject({ method: 'POST', url: '/things/echo', payload: 'abc' }))).toEqual(unsupported);
      }
    });

    it('ignores the body of a GET', async () => {
      for (const target of [app, strict]) {
        const res = await target.inject({ method: 'GET', url: '/things/echo', headers: { 'content-type': 'application/xml' }, payload: '<x/>' });
        expect(httpShape(res)).toEqual(jsonShape(200, { body: null }));
      }
    });

    it('accepts the media type in any case', async () => {
      for (const target of [app, strict]) {
        const res = await target.inject({ method: 'POST', url: '/things/echo', headers: { 'content-type': 'APPLICATION/JSON' }, payload: '{"a":1}' });
        expect(httpShape(res)).toEqual(jsonShape(201, { body: { a: 1 } }));
      }
    });

    it('answers a body over 1 MiB with 413', async () => {
      for (const target of [app, strict]) {
        const res = await target.inject({ method: 'POST', url: '/things/echo', headers: json, payload: `"${'x'.repeat(1024 * 1024)}"` });
        expect(httpShape(res)).toEqual(jsonShape(413, { statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE', error: 'Payload Too Large', message: 'Request body is too large' }));
      }
    });
  });

  describe("JSON bodies (strict: Fastify's parser)", () => {
    const invalid = jsonShape(400, { statusCode: 400, code: 'FST_ERR_CTP_INVALID_JSON_BODY', error: 'Bad Request', message: "Body is not valid JSON but content-type is set to 'application/json'" });

    it('answers malformed JSON with 400 FST_ERR_CTP_INVALID_JSON_BODY', async () => {
      expect(httpShape(await strict.inject({ method: 'POST', url: '/things/echo', headers: json, payload: '{bad' }))).toEqual(invalid);
    });

    it('refuses a __proto__ or constructor.prototype key as invalid JSON', async () => {
      expect(httpShape(await strict.inject({ method: 'POST', url: '/things/echo', headers: json, payload: '{"__proto__":{"x":1}}' }))).toEqual(invalid);
      expect(httpShape(await strict.inject({ method: 'POST', url: '/things/echo', headers: json, payload: '{"constructor":{"prototype":{"x":1}}}' }))).toEqual(invalid);
    });

    it('answers an empty JSON body with 400 FST_ERR_CTP_EMPTY_JSON_BODY', async () => {
      expect(httpShape(await strict.inject({ method: 'DELETE', url: '/things/echo', headers: json, payload: '' }))).toEqual(
        jsonShape(400, { statusCode: 400, code: 'FST_ERR_CTP_EMPTY_JSON_BODY', error: 'Bad Request', message: "Body cannot be empty when content-type is set to 'application/json'" }),
      );
    });

    it('reaches the route with no body and no Content-Type', async () => {
      expect(httpShape(await strict.inject({ method: 'POST', url: '/things/echo' }))).toEqual(jsonShape(201, { body: null }));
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

@Injectable()
class FailingRuntime implements OnModuleDestroy {
  onModuleDestroy(): Promise<void> {
    return Promise.reject(new Error('runtime stop failed'));
  }
}

@Module({ providers: [FailingRuntime] })
class FailingShutdownModule {}

describe('createHttpApp shutdown', () => {
  it('prints a lifecycle hook that fails during close, which Nest catches and carries on past', async () => {
    const app = await createHttpApp(FailingShutdownModule);
    await app.init();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await app.close();
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('runtime stop failed');
    } finally {
      stderr.mockRestore();
    }
  });
});
