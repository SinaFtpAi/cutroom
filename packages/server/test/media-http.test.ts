import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CSRF_HEADER_NAME, StaticProjectMemberships, createServerApp } from '../src/index.js';
import type { ServerApp, ServerAppOptions } from '../src/index.js';
import { InMemoryIntakeStore } from '../src/intake/index.js';

/** One seeded password for every account in this file. */
const SEED_PASSWORD = 'correct horse battery';

/** One edit id; uploads declare it until P9.11 owns projects and edits. */
const EDIT_ID = '00000000-0000-4000-8000-0000000000aa';

/** The tus protocol version every tus response must carry. */
const TUS_VERSION = '1.0.0';

/** The SHA-256 hex of `content`, computed independently of the store. */
function sha256Of(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/** The base64 SHA-1 digest of `content`, as a tus Upload-Checksum header carries it. */
function sha1Base64Of(content: Uint8Array): string {
  return createHash('sha1').update(content).digest('base64');
}

/** Deterministic bytes: byte i is `(i * 31 + seed) mod 251`, so slices are recognisable. */
function patternBytes(length: number, seed = 7): Buffer {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + seed) % 251;
  }
  return bytes;
}

/** Seeds one user with a role through the app's auth service. */
async function seedUser(app: ServerApp, name: string, role: 'viewer' | 'operator'): Promise<void> {
  await app.serverService.createUser({
    name,
    displayName: name,
    password: SEED_PASSWORD,
    role,
    isAdmin: false,
  });
}

/**
 * Logs in through the real route.
 *
 * @param app - The app under test.
 * @param name - The seeded account name.
 * @returns The session cookie and its CSRF secret.
 */
async function login(app: ServerApp, name: string): Promise<{ cookie: string; csrfToken: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { name, password: SEED_PASSWORD },
  });
  expect(response.statusCode, response.body).toBe(200);
  const body = JSON.parse(response.body) as { result: { csrfToken: string } };
  const setCookie = response.headers['set-cookie'];
  const cookieLine = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return {
    cookie: String(cookieLine).split(';')[0] ?? '',
    csrfToken: body.result.csrfToken,
  };
}

/** The finding codes of an envelope body, for failure assertions. */
function findingCodes(body: string): string[] {
  const parsed = JSON.parse(body) as { findings: { code: string }[] };
  return parsed.findings.map((entry) => entry.code);
}

describe('media uploads over HTTP (P9.06)', () => {
  let root: string;
  let stagingDir: string;
  let app: ServerApp;
  let operator: { cookie: string; csrfToken: string };
  let viewer: { cookie: string; csrfToken: string };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutwright-media-http-'));
    stagingDir = await mkdtemp(join(tmpdir(), 'cutwright-upload-http-staging-'));
    const options: ServerAppOptions = { mediaRoot: root, uploadStagingDir: stagingDir };
    app = createServerApp(options);
    await seedUser(app, 'operator1', 'operator');
    await seedUser(app, 'viewer1', 'viewer');
    operator = await login(app, 'operator1');
    viewer = await login(app, 'viewer1');
  });

  afterEach(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
    await rm(stagingDir, { recursive: true, force: true });
  });

  /**
   * Declares one upload for the phone-sized fixture and returns its tus id.
   *
   * @param bytesExpected - The fixture length in bytes.
   * @returns The tus session id from the declaration result.
   */
  async function declareUpload(bytesExpected: number): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: { editId: EDIT_ID, bytesExpected },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = JSON.parse(response.body) as { result: { id: string; tusId: string } };
    return body.result.tusId;
  }

  /**
   * Declares and tus-uploads one whole file through one app, asserting
   * each step, so intake and membership tests drive the real HTTP path.
   *
   * @param appUnderTest - The app whose upload routes to drive.
   * @param session - The operator session doing the upload.
   * @param content - The whole file bytes.
   */
  async function uploadWholeFile(
    appUnderTest: ServerApp,
    session: { cookie: string; csrfToken: string },
    content: Buffer,
  ): Promise<void> {
    const declared = await appUnderTest.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: session.cookie, [CSRF_HEADER_NAME]: session.csrfToken },
      payload: { editId: EDIT_ID, bytesExpected: content.length },
    });
    expect(declared.statusCode, declared.body).toBe(200);
    const tusId = (JSON.parse(declared.body) as { result: { tusId: string } }).result.tusId;
    const patch = await appUnderTest.inject({
      method: 'PATCH',
      url: `/api/uploads/tus/${tusId}`,
      headers: {
        cookie: session.cookie,
        [CSRF_HEADER_NAME]: session.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: content,
    });
    expect(patch.statusCode, patch.body).toBe(204);
  }

  it('uploads a MOV-sized fixture in chunks, resumes after a drop and plays back by Range', async () => {
    const chunkA = patternBytes(4096);
    const chunkB = patternBytes(8192, 41);
    const chunkC = patternBytes(2048, 97);
    const whole = Buffer.concat([chunkA, chunkB, chunkC]);
    const tusId = await declareUpload(whole.length);
    const tusUrl = `/api/uploads/tus/${tusId}`;

    // Discovery: the version and extensions a tus client negotiates from.
    const options = await app.inject({
      method: 'OPTIONS',
      url: '/api/uploads/tus/',
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
    });
    expect(options.statusCode).toBe(204);
    expect(options.headers['tus-resumable']).toBe(TUS_VERSION);
    expect(options.headers['tus-version']).toBe(TUS_VERSION);
    expect(String(options.headers['tus-extension'])).toContain('checksum');

    // Creation of the declared session, then the first chunk with its checksum.
    const created = await app.inject({
      method: 'POST',
      url: tusUrl,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: Buffer.alloc(0),
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(String(created.headers.location)).toContain(tusId);

    const firstChunk = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'upload-checksum': `sha1 ${sha1Base64Of(chunkA)}`,
        'content-type': 'application/offset+octet-stream',
      },
      payload: chunkA,
    });
    expect(firstChunk.statusCode, firstChunk.body).toBe(204);
    expect(firstChunk.headers['upload-offset']).toBe(String(chunkA.length));

    // The connection drops: HEAD reports the confirmed offset to resume from.
    const head = await app.inject({
      method: 'HEAD',
      url: tusUrl,
      headers: { cookie: operator.cookie, 'tus-resumable': TUS_VERSION },
    });
    expect(head.statusCode).toBe(200);
    expect(head.headers['upload-offset']).toBe(String(chunkA.length));
    expect(head.headers['upload-length']).toBe(String(whole.length));

    // A chunk at the wrong offset is refused with the expected offset named.
    const wrongOffset = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: chunkB,
    });
    expect(wrongOffset.statusCode).toBe(409);
    expect(findingCodes(wrongOffset.body)).toContain('CR-E9615');

    // Resumed at the confirmed offset, the remaining chunks complete the upload.
    const resumed = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': String(chunkA.length),
        'content-type': 'application/offset+octet-stream',
      },
      payload: chunkB,
    });
    expect(resumed.statusCode, resumed.body).toBe(204);
    expect(resumed.headers['upload-offset']).toBe(String(chunkA.length + chunkB.length));

    const lastChunk = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': String(chunkA.length + chunkB.length),
        'upload-checksum': `sha1 ${sha1Base64Of(chunkC)}`,
        'content-type': 'application/offset+octet-stream',
      },
      payload: chunkC,
    });
    expect(lastChunk.statusCode, lastChunk.body).toBe(204);

    const sha256 = sha256Of(whole);

    // Playback: the whole object, then byte-exact ranges.
    const full = await app.inject({
      method: 'GET',
      url: `/api/media/${sha256}`,
      headers: { cookie: viewer.cookie },
    });
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['content-length']).toBe(String(whole.length));
    expect(Buffer.from(full.rawPayload).equals(whole)).toBe(true);

    const middle = await app.inject({
      method: 'GET',
      url: `/api/media/${sha256}`,
      headers: { cookie: viewer.cookie, range: 'bytes=1000-1999' },
    });
    expect(middle.statusCode).toBe(206);
    expect(middle.headers['content-range']).toBe(`bytes 1000-1999/${String(whole.length)}`);
    expect(Buffer.from(middle.rawPayload).equals(whole.subarray(1000, 2000))).toBe(true);

    const tail = await app.inject({
      method: 'GET',
      url: `/api/media/${sha256}`,
      headers: { cookie: viewer.cookie, range: 'bytes=-128' },
    });
    expect(tail.statusCode).toBe(206);
    expect(tail.headers['content-range']).toBe(
      `bytes ${String(whole.length - 128)}-${String(whole.length - 1)}/${String(whole.length)}`,
    );
    expect(Buffer.from(tail.rawPayload).equals(whole.subarray(whole.length - 128))).toBe(true);

    const unsatisfiable = await app.inject({
      method: 'GET',
      url: `/api/media/${sha256}`,
      headers: { cookie: viewer.cookie, range: `bytes=${String(whole.length)}-` },
    });
    expect(unsatisfiable.statusCode).toBe(416);
    expect(findingCodes(unsatisfiable.body)).toContain('CR-E9611');
    expect(unsatisfiable.headers['content-range']).toBe(`bytes */${String(whole.length)}`);

    const malformed = await app.inject({
      method: 'GET',
      url: `/api/media/${sha256}`,
      headers: { cookie: viewer.cookie, range: 'bytes=soon' },
    });
    expect(malformed.statusCode).toBe(400);
    expect(findingCodes(malformed.body)).toContain('CR-E9612');

    const missing = await app.inject({
      method: 'GET',
      url: `/api/media/${'0'.repeat(64)}`,
      headers: { cookie: viewer.cookie },
    });
    expect(missing.statusCode).toBe(404);
    expect(findingCodes(missing.body)).toContain('CR-E9610');

    const badHash = await app.inject({
      method: 'GET',
      url: '/api/media/not-a-hash',
      headers: { cookie: viewer.cookie },
    });
    expect(badHash.statusCode).toBe(400);
    expect(findingCodes(badHash.body)).toContain('CR-E9612');
  });

  it('guard the tus session: sign-in, role and CSRF', async () => {
    const tusId = await declareUpload(10);
    const tusUrl = `/api/uploads/tus/${tusId}`;

    const signedOut = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: { 'upload-offset': '0', 'content-type': 'application/offset+octet-stream' },
      payload: patternBytes(10),
    });
    expect(signedOut.statusCode).toBe(401);

    const viewerPatch = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: {
        cookie: viewer.cookie,
        [CSRF_HEADER_NAME]: viewer.csrfToken,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: patternBytes(10),
    });
    expect(viewerPatch.statusCode).toBe(403);
    expect(findingCodes(viewerPatch.body)).toContain('CR-E9502');

    const noCsrf = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: {
        cookie: operator.cookie,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: patternBytes(10),
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(findingCodes(noCsrf.body)).toContain('CR-E9506');
  });

  it('refuses a viewer declaring an upload and a signed-out media read', async () => {
    const viewerDeclare = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: viewer.cookie, [CSRF_HEADER_NAME]: viewer.csrfToken },
      payload: { editId: EDIT_ID, bytesExpected: 10 },
    });
    expect(viewerDeclare.statusCode).toBe(403);

    const signedOutRead = await app.inject({
      method: 'GET',
      url: `/api/media/${'0'.repeat(64)}`,
    });
    expect(signedOutRead.statusCode).toBe(401);
  });

  it('answers a bad chunk checksum over HTTP as CR-E9616 and keeps the offset', async () => {
    const chunk = patternBytes(100);
    const tusId = await declareUpload(chunk.length);
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uploads/tus/${tusId}`,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'upload-checksum': `sha1 ${sha1Base64Of(patternBytes(100, 3))}`,
        'content-type': 'application/offset+octet-stream',
      },
      payload: chunk,
    });
    expect(response.statusCode).toBe(400);
    expect(findingCodes(response.body)).toContain('CR-E9616');

    const head = await app.inject({
      method: 'HEAD',
      url: `/api/uploads/tus/${tusId}`,
      headers: { cookie: operator.cookie, 'tus-resumable': TUS_VERSION },
    });
    expect(head.headers['upload-offset']).toBe('0');
  });

  it('refuses admission over HTTP as CR-E9613 with status 507', async () => {
    const tinyDiskApp = createServerApp({
      mediaRoot: root,
      uploadStagingDir: stagingDir,
      diskReserveBytes: 0,
      diskSpaceProvider: { freeBytes: () => Promise.resolve(10) },
    });
    await seedUser(tinyDiskApp, 'operator2', 'operator');
    const tinyOperator = await login(tinyDiskApp, 'operator2');
    const response = await tinyDiskApp.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: tinyOperator.cookie, [CSRF_HEADER_NAME]: tinyOperator.csrfToken },
      payload: { editId: EDIT_ID, bytesExpected: 11 },
    });
    expect(response.statusCode).toBe(507);
    expect(findingCodes(response.body)).toContain('CR-E9613');
    await tinyDiskApp.close();
  });

  it('binds every tus method to the declaring account', async () => {
    await seedUser(app, 'operator2', 'operator');
    const intruder = await login(app, 'operator2');
    const tusId = await declareUpload(64);
    const tusUrl = `/api/uploads/tus/${tusId}`;

    const head = await app.inject({
      method: 'HEAD',
      url: tusUrl,
      headers: { cookie: intruder.cookie },
    });
    expect(head.statusCode).toBe(404);

    const patch = await app.inject({
      method: 'PATCH',
      url: tusUrl,
      headers: {
        cookie: intruder.cookie,
        [CSRF_HEADER_NAME]: intruder.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: patternBytes(64),
    });
    expect(patch.statusCode).toBe(404);
    expect(findingCodes(patch.body)).toContain('CR-E9614');

    const remove = await app.inject({
      method: 'DELETE',
      url: tusUrl,
      headers: { cookie: intruder.cookie, [CSRF_HEADER_NAME]: intruder.csrfToken },
    });
    expect(remove.statusCode).toBe(404);
    expect(findingCodes(remove.body)).toContain('CR-E9614');

    // Nothing of the owner's session moved or vanished.
    const ownerHead = await app.inject({
      method: 'HEAD',
      url: tusUrl,
      headers: { cookie: operator.cookie },
    });
    expect(ownerHead.statusCode).toBe(200);
    expect(ownerHead.headers['upload-offset']).toBe('0');
    expect(ownerHead.headers['upload-length']).toBe('64');

    // An instance admin keeps support access to any session.
    await app.serverService.createUser({
      name: 'admin1',
      displayName: 'admin1',
      password: SEED_PASSWORD,
      role: 'owner',
      isAdmin: true,
    });
    const admin = await login(app, 'admin1');
    const adminHead = await app.inject({
      method: 'HEAD',
      url: tusUrl,
      headers: { cookie: admin.cookie },
    });
    expect(adminHead.statusCode).toBe(200);
  });

  it('streams one chunk larger than 1 MiB to completion', async () => {
    // Above Fastify's 1 MiB bodyLimit: only a streaming tus parser accepts it.
    const content = patternBytes(1024 * 1024 + 4096);
    const tusId = await declareUpload(content.length);
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/uploads/tus/${tusId}`,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: content,
    });
    expect(patch.statusCode, patch.body).toBe(204);
    expect(patch.headers['upload-offset']).toBe(String(content.length));

    const playback = await app.inject({
      method: 'GET',
      url: `/api/media/${sha256Of(content)}`,
      headers: { cookie: viewer.cookie },
    });
    expect(playback.statusCode).toBe(200);
    expect(Buffer.from(playback.rawPayload).equals(content)).toBe(true);
  });

  it('refuses a streamed chunk past the declared length as CR-E9617', async () => {
    const tusId = await declareUpload(1024);
    // 2 MiB against a 1 KiB declaration: refused while it streams, not after.
    const oversized = patternBytes(2 * 1024 * 1024);
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uploads/tus/${tusId}`,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: oversized,
    });
    expect(response.statusCode).toBe(400);
    expect(findingCodes(response.body)).toContain('CR-E9617');

    const head = await app.inject({
      method: 'HEAD',
      url: `/api/uploads/tus/${tusId}`,
      headers: { cookie: operator.cookie, 'tus-resumable': TUS_VERSION },
    });
    expect(head.headers['upload-offset']).toBe('0');
  });

  it('refuses an oversized body sent under another content type', async () => {
    // Only the tus content type streams; every other type is buffered under
    // the 1 MiB limit, so it can never grow without a bound.
    const tusId = await declareUpload(4 * 1024 * 1024);
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uploads/tus/${tusId}`,
      headers: {
        cookie: operator.cookie,
        [CSRF_HEADER_NAME]: operator.csrfToken,
        'tus-resumable': TUS_VERSION,
        'upload-offset': '0',
        'content-type': 'application/octet-stream',
      },
      payload: patternBytes(2 * 1024 * 1024),
    });
    expect(response.statusCode).toBe(413);
    expect(findingCodes(response.body)).toContain('CR-E9505');
  });

  it('counts a duplicate HTTP upload once, with two references', async () => {
    const content = patternBytes(2000);
    for (let round = 0; round < 2; round += 1) {
      const tusId = await declareUpload(content.length);
      const patch = await app.inject({
        method: 'PATCH',
        url: `/api/uploads/tus/${tusId}`,
        headers: {
          cookie: operator.cookie,
          [CSRF_HEADER_NAME]: operator.csrfToken,
          'tus-resumable': TUS_VERSION,
          'upload-offset': '0',
          'content-type': 'application/offset+octet-stream',
        },
        payload: content,
      });
      expect(patch.statusCode, patch.body).toBe(204);
    }
    const object = await app.mediaStore.get(sha256Of(content));
    expect(object?.refCount).toBe(2);
    expect(await app.mediaStore.totalBytes()).toBe(content.length);
  });

  it('queues intake jobs when a tus upload completes over HTTP (M1)', async () => {
    const projectId = '00000000-0000-4000-8000-0000000000b1';
    const intakeStore = new InMemoryIntakeStore();
    intakeStore.seedEdit({
      editId: EDIT_ID,
      projectId,
      priorityRank: 2,
      deadline: null,
      stations: ['rough-cut', 'captions', 'graphics-sound', 'final'],
    });
    const intakeApp = createServerApp({
      mediaRoot: root,
      uploadStagingDir: stagingDir,
      intakeStore,
    });
    try {
      await seedUser(intakeApp, 'intake-operator', 'operator');
      const intakeOperator = await login(intakeApp, 'intake-operator');
      const content = patternBytes(512, 5);

      await uploadWholeFile(intakeApp, intakeOperator, content);

      // Completing the tus upload alone queued the edit's intake: no
      // second intake call from the route or the test (audit M1).
      const jobs = intakeStore.jobs();
      expect(jobs.map((job) => job.kind)).toEqual(['ingest', 'proxy', 'transcribe']);
      expect(jobs.map((job) => job.pool)).toEqual(['light', 'render', 'heavy']);
      expect(jobs.every((job) => job.state === 'queued')).toBe(true);
      expect(jobs.every((job) => job.editId === EDIT_ID)).toBe(true);
      expect(jobs.every((job) => job.projectId === projectId)).toBe(true);
      expect(jobs[0]?.payload.mediaSha256).toBe(sha256Of(content));
      expect(jobs[0]?.payload.uploaderId).toBeTruthy();
      expect(intakeStore.editState(EDIT_ID)).toBe('in-line');
      expect(intakeStore.stationsFor(EDIT_ID)[0]?.state).toBe('queued');
      expect(intakeApp.intakeStore).toBe(intakeStore);
    } finally {
      await intakeApp.close();
    }
  });

  it('refuses media reads outside the owning project and sends nosniff (m1)', async () => {
    const projectId = '00000000-0000-4000-8000-0000000000b2';
    const memberships = new StaticProjectMemberships();
    const intakeStore = new InMemoryIntakeStore();
    intakeStore.seedEdit({
      editId: EDIT_ID,
      projectId,
      priorityRank: 1,
      deadline: null,
      stations: ['rough-cut', 'captions', 'graphics-sound', 'final'],
    });
    const memberApp = createServerApp({
      mediaRoot: root,
      uploadStagingDir: stagingDir,
      intakeStore,
      memberships,
    });
    try {
      await seedUser(memberApp, 'member-operator', 'operator');
      await seedUser(memberApp, 'member-viewer', 'viewer');
      await seedUser(memberApp, 'outsider-viewer', 'viewer');
      const memberOperator = await login(memberApp, 'member-operator');
      const memberViewer = await login(memberApp, 'member-viewer');
      const outsiderViewer = await login(memberApp, 'outsider-viewer');
      const users = await memberApp.serverService.listUsers();
      const memberUserId = users.find((user) => user.name === 'member-viewer')?.id;
      expect(memberUserId).toBeTruthy();
      memberships.grant(memberUserId ?? '', projectId);

      const content = patternBytes(1024, 11);
      await uploadWholeFile(memberApp, memberOperator, content);
      const sha256 = sha256Of(content);

      // A project member reads the object, with the sniffing guard.
      const memberRead = await memberApp.inject({
        method: 'GET',
        url: `/api/media/${sha256}`,
        headers: { cookie: memberViewer.cookie },
      });
      expect(memberRead.statusCode, memberRead.body).toBe(200);
      expect(memberRead.headers['x-content-type-options']).toBe('nosniff');
      expect(Buffer.from(memberRead.rawPayload).equals(content)).toBe(true);

      const memberRange = await memberApp.inject({
        method: 'GET',
        url: `/api/media/${sha256}`,
        headers: { cookie: memberViewer.cookie, range: 'bytes=0-99' },
      });
      expect(memberRange.statusCode, memberRange.body).toBe(206);
      expect(memberRange.headers['x-content-type-options']).toBe('nosniff');

      // A signed-in viewer outside the project is refused.
      const outsiderRead = await memberApp.inject({
        method: 'GET',
        url: `/api/media/${sha256}`,
        headers: { cookie: outsiderViewer.cookie },
      });
      expect(outsiderRead.statusCode).toBe(403);
      expect(findingCodes(outsiderRead.body)).toContain('CR-E9502');
    } finally {
      await memberApp.close();
    }
  });
});
