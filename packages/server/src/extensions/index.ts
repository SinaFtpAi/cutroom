/**
 * Built-in extensions the server ships (`plan/architecture.md` section
 * 19, P14.09): the local-disk and S3-compatible storage backends, the
 * media-store mirror bridge, and local accounts as an auth provider.
 * Instance extensions load through the core loader from factory.yaml;
 * these are the defaults a host wires in code.
 */
export { createLocalAuthExtension, localAuthProvider } from './local-auth.js';
export { storageMirror } from './media-mirror.js';
export { parseS3ListPage, sha256HexDigest, signS3Request } from './s3-sign.js';
export type { SignedS3Request } from './s3-sign.js';
export {
  LocalDiskStorageBackend,
  assertGetRange,
  assertObjectHash,
  createLocalStorageExtension,
  storageOperationFailed,
} from './storage-local.js';
export { S3StorageBackend, createS3StorageExtension } from './storage-s3.js';
export { createS3StorageConfigExtension, s3StorageFromConfig } from './storage-s3-config.js';
export type { S3StorageOptions } from './storage-s3.js';
