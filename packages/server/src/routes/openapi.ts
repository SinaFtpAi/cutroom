import { z } from 'zod';

import type { RouteDefinition } from './route-table.js';

/**
 * Converts one zod schema to a JSON Schema object for the OpenAPI
 * document, dropping zod's `$schema` dialect marker (OpenAPI carries
 * its own dialect line). A route without a schema accepts anything.
 *
 * @param schema - The zod schema to convert, when the route has one.
 * @returns The JSON Schema object for the document.
 */
function toJsonSchema(schema: z.ZodType | undefined): Record<string, unknown> {
  if (schema === undefined) {
    return {};
  }
  const converted = z.toJSONSchema(schema) as Record<string, unknown>;
  delete converted.$schema;
  return converted;
}

/**
 * Converts a route-table path to its OpenAPI template form:
 * `:id` becomes `{id}` and the tus trailing `*` becomes `{path}`.
 *
 * @param path - Route-table path.
 * @returns The OpenAPI path template.
 */
function toOpenApiPath(path: string): string {
  return path
    .replaceAll(':sha256', '{sha256}')
    .replaceAll(':id', '{id}')
    .replaceAll(':name', '{name}')
    .replaceAll('*', '{path}');
}

/**
 * Lists the path parameters of one route-table path, in order.
 *
 * @param path - Route-table path.
 * @returns Parameter names without their colon.
 */
function pathParameters(path: string): string[] {
  const names: string[] = [];
  for (const segment of path.split('/')) {
    if (segment.startsWith(':')) {
      names.push(segment.slice(1));
    } else if (segment === '*') {
      names.push('path');
    }
  }
  return names;
}

/**
 * Builds the envelope JSON Schema every response uses (section 4),
 * with one route's result schema inside it.
 *
 * @param resultSchema - The route's result schema, when built.
 * @returns The response JSON Schema.
 */
function envelopeSchema(resultSchema: z.ZodType | undefined): Record<string, unknown> {
  return {
    type: 'object',
    required: ['ok', 'command', 'version', 'durationMs', 'findings'],
    properties: {
      ok: { type: 'boolean' },
      command: { type: 'string' },
      version: { type: 'string' },
      durationMs: { type: 'number' },
      result: toJsonSchema(resultSchema),
      findings: {
        type: 'array',
        items: {
          type: 'object',
          required: ['code', 'severity', 'message', 'hint'],
          properties: {
            code: { type: 'string' },
            severity: { type: 'string', enum: ['error', 'warning', 'info'] },
            message: { type: 'string' },
            hint: { type: 'string' },
          },
        },
      },
    },
  };
}

/**
 * The OpenAPI document generated from the route table: one operation
 * per route, request and response bodies from the route's zod
 * schemas, envelopes everywhere (F-100). Regenerated per request from
 * the same data the app registers, so it cannot drift from the code.
 */
export interface OpenApiDocument {
  /** OpenAPI dialect version. */
  openapi: string;
  /** Document metadata. */
  info: { title: string; version: string };
  /** One entry per route-table path. */
  paths: Record<string, Record<string, unknown>>;
}

/**
 * Builds the OpenAPI document for a route table.
 *
 * @param routes - The route table to document.
 * @returns The complete document as plain JSON data.
 */
export function buildOpenApiDocument(routes: readonly RouteDefinition[]): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const openApiPath = toOpenApiPath(route.path);
    const parameters = pathParameters(route.path).map((name) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    const operation: Record<string, unknown> = {
      operationId: route.id,
      summary: route.summary,
      ...(parameters.length > 0 ? { parameters } : {}),
      responses: {
        '200': {
          description: 'Success envelope.',
          content: { 'application/json': { schema: envelopeSchema(route.resultSchema) } },
        },
        default: {
          description: 'Error envelope carrying findings.',
          content: { 'application/json': { schema: envelopeSchema(undefined) } },
        },
      },
    };
    if (route.method === 'POST') {
      operation.requestBody = {
        required: route.bodySchema !== undefined,
        content: { 'application/json': { schema: toJsonSchema(route.bodySchema) } },
      };
    }
    const existing = paths[openApiPath] ?? {};
    paths[openApiPath] = { ...existing, [route.method.toLowerCase()]: operation };
  }
  return { openapi: '3.1.0', info: { title: 'Cutwright server API', version: '0.1.0' }, paths };
}
