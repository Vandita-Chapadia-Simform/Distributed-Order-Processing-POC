import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { documentFor, type ServiceName } from './catalogue';

export { documentFor, SERVICES, type OpenApiDocument, type ServiceName } from './catalogue';

const seen = new WeakMap<FastifyInstance, string[]>();

/** `/orders/:id` as OpenAPI writes it: `/orders/{id}`. */
const openApiPath = (url: string) => url.replace(/:([A-Za-z_]+)/g, '{$1}');
const isDocsRoute = (url: string) => url === '/openapi.json' || url === '/docs' || url.startsWith('/docs/');

/**
 * Serve the service's OpenAPI document at /openapi.json and Swagger UI at /docs.
 * Call it before the service's own routes: it watches them, so `undocumentedRoutes` can find any the document lacks.
 */
export function registerDocs(app: FastifyInstance, service: ServiceName): void {
  const document = documentFor(service);
  const routes: string[] = [];
  seen.set(app, routes);
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS' || isDocsRoute(route.url)) continue;
      routes.push(`${method} ${openApiPath(route.url)}`);
    }
  });
  app.get('/openapi.json', { schema: { hide: true } } as object, async () => document);
  // Static mode: the document is already written, so the plugin only has to show it.
  void app.register(swagger, { mode: 'static', specification: { document } } as never);
  void app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list' } });
}

/** The routes a service registered that its OpenAPI document does not describe; empty when the docs are complete. */
export function undocumentedRoutes(app: FastifyInstance, service: ServiceName): string[] {
  const documented = new Set(
    Object.entries(documentFor(service).paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`)),
  );
  return (seen.get(app) ?? []).filter((route) => !documented.has(route));
}
