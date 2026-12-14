/**
 * The Fastify app factory: every section 12 route registered from the
 * route table behind the session, role, CSRF and zod gates (P9.03).
 */
export { createServerApp } from './build-app.js';
export type { ServerApp, ServerAppOptions } from './build-app.js';
