import { Controller, Delete, Get, Module, Post, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createTestApp } from '@dop/testing';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { documentFor, registerDocs, SERVICES, setupDocs, undocumentedRoutes } from './index';

// A parsed OpenAPI document: its shapes are checked by the assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;

const operations = (doc: ReturnType<typeof documentFor>) =>
  Object.entries(doc.paths).flatMap(([path, item]) => Object.entries(item as object).map(([method, op]) => ({ key: `${method.toUpperCase()} ${path}`, op: op as Rec })));

describe('the OpenAPI catalogue', () => {
  it('has a document for every service, each with at least /health', () => {
    expect(SERVICES).toEqual(['order-service', 'projector-service', 'inventory-service', 'payment-service', 'notification-service', 'ops-api']);
    for (const service of SERVICES) {
      const doc = documentFor(service);
      expect(doc.openapi).toBe('3.1.0');
      expect(doc.info.title).toContain(service);
      expect(operations(doc).map((o) => o.key)).toContain('GET /health');
    }
  });

  it('documents every endpoint of the order, projector and ops services', () => {
    expect(operations(documentFor('order-service')).map((o) => o.key).sort()).toEqual(['GET /admin/orders/{id}/events', 'GET /health', 'POST /orders', 'POST /orders/{id}/cancel']);
    expect(operations(documentFor('projector-service')).map((o) => o.key).sort()).toEqual([
      'GET /admin/read-models',
      'GET /customers/{id}/stats',
      'GET /health',
      'GET /orders/{id}',
      'GET /orders/{id}/timeline',
      'POST /admin/read-models/{name}/rebuild',
    ]);
    expect(Object.keys((documentFor('projector-service').paths['/health']!.get as Rec).responses).sort()).toEqual(['200', '503']);
    expect(operations(documentFor('ops-api')).map((o) => o.key).sort()).toEqual([
      'DELETE /dead-letters/{queue}/{id}',
      'GET /audit',
      'GET /dead-letters',
      'GET /health',
      'GET /stats',
      'POST /dead-letters/replay',
      'POST /dead-letters/{queue}/{id}/replay',
    ]);
  });

  it('describes placing an order: required Idempotency-Key, optional X-Customer-Id, the request body, 202 and the error answers', () => {
    const op = documentFor('order-service').paths['/orders']!.post as Rec;
    const header = (name: string) => op.parameters.find((p: Rec) => p.in === 'header' && p.name === name);
    expect(header('Idempotency-Key')).toMatchObject({ required: true });
    expect(header('X-Customer-Id')).toMatchObject({ required: false });
    const body = op.requestBody.content['application/json'].schema;
    expect(body.required).toContain('lines');
    expect(body.properties.simulate.enum).toEqual(['success', 'decline', 'timeout', 'hang', 'flaky']);
    expect(Object.keys(op.responses).sort()).toEqual(['202', '400', '422']);
    expect(op.responses['202'].content['application/json'].schema.properties.orderId.format).toBe('uuid');
  });

  it('describes an id in the path as a uuid and the cancel body as optional', () => {
    const op = documentFor('order-service').paths['/orders/{id}/cancel']!.post as Rec;
    expect(op.parameters.find((p: Rec) => p.in === 'path' && p.name === 'id')).toMatchObject({ required: true, schema: { type: 'string', format: 'uuid' } });
    expect(op.requestBody.required).toBe(false);
    expect(Object.keys(op.responses).sort()).toEqual(['202', '400', '404', '409', '422', '503']);
  });

  it('asks for the operator on every ops-api change, not on reading', () => {
    const paths = documentFor('ops-api').paths as Record<string, Rec>;
    const needsOperator = (op: Rec) => op.parameters?.some((p: Rec) => p.in === 'header' && p.name === 'X-Operator-Id' && p.required === true) ?? false;
    expect(needsOperator(paths['/dead-letters/replay']!.post)).toBe(true);
    expect(needsOperator(paths['/dead-letters/{queue}/{id}/replay']!.post)).toBe(true);
    expect(needsOperator(paths['/dead-letters/{queue}/{id}']!.delete)).toBe(true);
    expect(needsOperator(paths['/dead-letters']!.get)).toBe(false);
    expect(paths['/dead-letters/{queue}/{id}']!.delete!.responses['204']).toBeDefined();
    expect(paths['/dead-letters/{queue}/{id}/replay']!.post!.responses['409']).toBeDefined();
  });

  it('gives every operation a summary and at least one response', () => {
    for (const service of SERVICES) {
      for (const { key, op } of operations(documentFor(service))) {
        expect(op.summary, `${service} ${key}`).toBeTruthy();
        expect(Object.keys(op.responses).length, `${service} ${key}`).toBeGreaterThan(0);
      }
    }
  });
});

describe('serving the docs', () => {
  it('serves the document at /openapi.json and Swagger UI at /docs', async () => {
    const app = Fastify();
    registerDocs(app, 'projector-service');
    app.get('/health', async () => ({ status: 'ok' }));
    const json = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(json.statusCode).toBe(200);
    expect(json.json().info.title).toContain('projector-service');
    const ui = await app.inject({ method: 'GET', url: '/docs' });
    expect(ui.statusCode).toBe(200);
    expect(ui.headers['content-type']).toContain('text/html');
    expect(ui.body.toLowerCase()).toContain('swagger');
    await app.close();
  });

  it('lists routes that the document does not describe', async () => {
    const app = Fastify();
    registerDocs(app, 'projector-service');
    app.get('/health', async () => 'ok');
    app.get('/orders/:id', async () => 'ok');
    app.get('/secret', async () => 'ok');
    await app.ready();
    expect(undocumentedRoutes(app, 'projector-service')).toEqual(['GET /secret']);
    await app.close();
  });
});

describe('serving the docs from a Nest app', () => {
  @Controller()
  class HealthController {
    @Get('health')
    health() {
      return { status: 'ok' };
    }
  }

  @Controller('orders')
  class OrdersController {
    @Get(':id')
    find() {
      return 'ok';
    }

    @Get(':id/timeline')
    timeline() {
      return 'ok';
    }
  }

  @Controller()
  class SecretController {
    @Get('secret')
    secret() {
      return 'ok';
    }

    @Post(['admin/read-models/:name/rebuild', 'admin/read-models/:name/rebuild-now'])
    rebuild() {
      return 'ok';
    }

    @Delete('/orders/:id/')
    remove() {
      return 'ok';
    }
  }

  /** Parameters written `{:id}`, as services do so that an empty segment matches as it did under Fastify. */
  @Controller('customers')
  class OptionalParamsController {
    @Get('{:id}/stats')
    stats() {
      return 'ok';
    }

    @Get('{:id}/secret')
    secret() {
      return 'ok';
    }
  }

  const nestApp = async (controllers: (new () => object)[]): Promise<INestApplication> => {
    @Module({ controllers })
    class DocsTestModule {}
    const app = await NestFactory.create(DocsTestModule, { logger: false, abortOnError: false });
    setupDocs(app, 'projector-service');
    return app;
  };

  it('serves the catalogue document verbatim at /openapi.json and Swagger UI at /docs', async () => {
    const app = await createTestApp(nestApp([HealthController]));
    const json = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(json.statusCode).toBe(200);
    expect(json.json()).toEqual(documentFor('projector-service'));
    const ui = await app.inject({ method: 'GET', url: '/docs' });
    expect(ui.statusCode).toBe(200);
    expect(ui.headers['content-type']).toContain('text/html');
    expect(ui.body.toLowerCase()).toContain('swagger');
    await app.close();
  });

  it('finds no undocumented routes when every controller route is in the document', async () => {
    const app = await createTestApp(nestApp([HealthController, OrdersController]));
    expect(undocumentedRoutes(app.app, 'projector-service')).toEqual([]);
    await app.close();
  });

  it('lists controller routes that the document does not describe, with :params as {params}', async () => {
    const app = await createTestApp(nestApp([HealthController, OrdersController, SecretController]));
    expect(undocumentedRoutes(app.app, 'projector-service').sort()).toEqual(['DELETE /orders/{id}', 'GET /secret', 'POST /admin/read-models/{name}/rebuild-now']);
    await app.close();
  });

  it('reads {:params} as {params} too', async () => {
    const app = await createTestApp(nestApp([OptionalParamsController]));
    expect(undocumentedRoutes(app.app, 'projector-service')).toEqual(['GET /customers/{id}/secret']);
    await app.close();
  });
});
