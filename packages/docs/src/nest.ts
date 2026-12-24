import { RequestMethod, type INestApplication } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import { SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { documentFor, type ServiceName } from './catalogue';

/**
 * Serve the service's OpenAPI document verbatim at /openapi.json and Swagger UI at /docs, as `registerDocs` does
 * for Fastify. Call it before `init()` or `listen()`.
 */
export function setupDocs(app: INestApplication, service: ServiceName): void {
  const document = documentFor(service) as unknown as OpenAPIObject;
  SwaggerModule.setup('docs', app, document, { jsonDocumentUrl: 'openapi.json', raw: ['json'], swaggerOptions: { docExpansion: 'list' } });
}

const paths = (value: unknown): string[] => (Array.isArray(value) ? value : [value ?? '']).map(String);

/** `/orders/:id`, or `/orders/{:id}` (a parameter that may be empty), as OpenAPI writes it: `/orders/{id}`. */
const openApiPath = (prefix: string, path: string) =>
  ('/' + [prefix, path].map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')).replace(/\{?:([A-Za-z_]+)\}?/g, '{$1}');

/**
 * Every route the app's controllers declare, as `METHOD /path`. The docs routes `setupDocs` adds are not
 * controllers, so they never appear. Reads the same container `DiscoveryService` reads, so no module needs to import
 * `DiscoveryModule`.
 */
export function nestRoutes(app: INestApplication): string[] {
  const routes: string[] = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: never[]) => object) | null;
      if (!controller) continue;
      const prefixes = paths(Reflect.getMetadata(PATH_METADATA, controller));
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = (controller.prototype as Record<string, unknown>)[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (method === undefined) continue;
        for (const prefix of prefixes) {
          for (const path of paths(Reflect.getMetadata(PATH_METADATA, handler))) routes.push(`${RequestMethod[method]} ${openApiPath(prefix, path)}`);
        }
      }
    }
  }
  return routes;
}
