import { CutwrightError, STORAGE_OPERATION_CODE, finding } from '@cutwright/core';
import type { CutwrightExtension } from '@cutwright/core';

import { S3StorageBackend } from './storage-s3.js';

/**
 * Config-driven construction of the S3-compatible storage backend
 * (`factory.yaml` shape of section 17, P14.09b split from
 * `storage-s3.ts`): values or env names in the extension config block,
 * resolved by the host so a secret value never sits in config.
 */

/**
 * Reads one config string (or the env value it names) for the S3
 * extension config: keys ending `_env` resolve through the host env
 * reader, plain keys read inline. Secrets stay by env name in config.
 *
 * @param config - The extension config block.
 * @param env - Environment reader (names only, values never logged).
 * @param plainKey - The inline key, for example `bucket`.
 * @param envKey - The env-name key, for example `bucket_env`.
 * @returns The resolved string, or undefined.
 */
function configString(
  config: Readonly<Record<string, unknown>>,
  env: (name: string) => string | undefined,
  plainKey: string,
  envKey: string,
): string | undefined {
  const inline = config[plainKey];
  if (typeof inline === 'string' && inline.length > 0) {
    return inline;
  }
  const envName = config[envKey];
  if (typeof envName === 'string' && envName.length > 0) {
    return env(envName);
  }
  return undefined;
}

/**
 * Builds the S3 backend from one extension config block (the
 * `factory.yaml` shape of section 17: `bucket_env`, endpoint and the
 * credential env names). Missing values fail with `CR-E9903` naming
 * the missing key, never a value.
 *
 * @param config - The extension config block.
 * @param env - Environment reader for the named secrets.
 * @returns The configured backend.
 * @throws {CutwrightError} `CR-E9903` when a required value is missing.
 */
export function s3StorageFromConfig(
  config: Readonly<Record<string, unknown>>,
  env: (name: string) => string | undefined,
): S3StorageBackend {
  const bucket = configString(config, env, 'bucket', 'bucket_env');
  const endpoint = configString(config, env, 'endpoint', 'endpoint_env');
  const accessKeyId = configString(config, env, 'accessKeyId', 'access_key_env');
  const secretAccessKey = configString(config, env, 'secretAccessKey', 'secret_key_env');
  const regionValue = config.region;
  const missing = [
    bucket === undefined ? 'bucket (or bucket_env)' : undefined,
    endpoint === undefined ? 'endpoint (or endpoint_env)' : undefined,
    accessKeyId === undefined ? 'access_key_env' : undefined,
    secretAccessKey === undefined ? 'secret_key_env' : undefined,
  ].filter((entry) => entry !== undefined);
  if (
    bucket === undefined ||
    endpoint === undefined ||
    accessKeyId === undefined ||
    secretAccessKey === undefined
  ) {
    throw new CutwrightError(
      finding(STORAGE_OPERATION_CODE, {
        message: `The S3 storage config is missing ${missing.join(', ')}.`,
        hint: 'Set the S3 bucket, endpoint and credential env names in the storage-s3 extension config of factory.yaml.',
        data: { missing },
      }),
    );
  }
  return new S3StorageBackend({
    endpoint,
    bucket,
    ...(typeof regionValue === 'string' && regionValue.length > 0 ? { region: regionValue } : {}),
    accessKeyId,
    secretAccessKey,
  });
}

/**
 * Builds the config-driven S3 extension (the stock
 * `@cutwright/storage-s3` of factory.yaml): bucket and credentials come
 * from the env names in its config block.
 *
 * @returns The extension shape reading `api.context`.
 */
export function createS3StorageConfigExtension(): CutwrightExtension {
  return {
    name: '@cutwright/storage-s3',
    points: ['storage'],
    register(api) {
      api.register(
        'storage',
        s3StorageFromConfig(api.context.config, (name) => api.context.env(name)),
      );
    },
  };
}
