/**
 * Local accounts, password hashing, sessions, CSRF and the login rate
 * limit (P9.03): the `auth` feature of `@cutwright/server`.
 */
export { hashPassword, verifyPassword } from './password.js';
export {
  LOCAL_OWNER_ID,
  LOCAL_OWNER_USER,
  LOCAL_SESSION_TOKEN,
  localOwnerSession,
} from './local.js';
export {
  CSRF_FAILED_CODE,
  CSRF_HEADER_NAME,
  FORBIDDEN_CODE,
  INVALID_REQUEST_CODE,
  LOGIN_FAILED_CODE,
  LOGIN_RATE_LIMITED_CODE,
  ROUTE_NOT_FOUND_CODE,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  UNAUTHENTICATED_CODE,
  USER_EXISTS_CODE,
  USER_NOT_FOUND_CODE,
  AuthService,
  sha256Hex,
  toPublicUser,
} from './service.js';
export type {
  AuthServiceOptions,
  AuthenticatedSession,
  CreateUserInput,
  LoginResult,
  PublicUser,
} from './service.js';
export {
  ACCOUNT_STORE_CORRUPT_CODE,
  ACCOUNT_STORE_LOCK_TIMEOUT_CODE,
  FileAccountStore,
  InMemoryAccountStore,
} from './store.js';
export type { AccountStore, SessionRecord, UserRecord } from './store.js';
