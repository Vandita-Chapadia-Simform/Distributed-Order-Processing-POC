import type { INestApplication } from '@nestjs/common';
import { documentFor, type ServiceName } from './catalogue';
import { nestRoutes } from './nest';

export { documentFor, SERVICES, type OpenApiDocument, type ServiceName } from './catalogue';
export { setupDocs } from './nest';

/** The routes a service's controllers declare that its OpenAPI document does not describe; empty when the docs are complete. */
export function undocumentedRoutes(app: INestApplication, service: ServiceName): string[] {
  const documented = new Set(
    Object.entries(documentFor(service).paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`)),
  );
  return nestRoutes(app).filter((route) => !documented.has(route));
}
