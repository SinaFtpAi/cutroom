import type { FindingRegistryEntry } from './types.js';

/** One slice of the finding-code registry, split by code range. */
export const FINDINGS_PART_3: Record<string, FindingRegistryEntry> = {
  // Issue store errors (E47xx, registered by P7.09).
  'CR-E4701': {
    severity: 'error',
    title: 'Issue store is corrupt',
    hint: 'Open the issues file at the reported line, fix or remove the unreadable line, then run the command again.',
  },
  'CR-E4702': {
    severity: 'error',
    title: 'Issue store operation failed',
    hint: 'Check the .cutwright folder in the workspace is writable and has enough free space, then run again.',
  },
  'CR-E4703': {
    severity: 'error',
    title: 'Invalid issue event',
    hint: 'Fix the named field so the event matches the issue event schema, then run the command again.',
  },
  // Feedback store errors (E47xx, registered by P7.10).
  'CR-E4704': {
    severity: 'error',
    title: 'Feedback store is corrupt',
    hint: 'Open the feedback file at the reported line, fix or remove the unreadable line, then run the command again.',
  },
  'CR-E4705': {
    severity: 'error',
    title: 'Feedback store operation failed',
    hint: 'Check the .cutwright folder in the workspace is writable and has enough free space, then run again.',
  },
  'CR-E4706': {
    severity: 'error',
    title: 'Invalid feedback event',
    hint: 'Fix the named field so the event matches the feedback event schema, then run the command again.',
  },
  // Migrate part 2 (E82xx errors and W82xx warning, registered by P7.06).
  'CR-E8202': {
    severity: 'error',
    title: 'Old timeline input is invalid',
    hint: 'Fix timeline.json so it is valid JSON with segment ids and frame ranges, or remove it.',
  },
  'CR-W8201': {
    severity: 'warning',
    title: 'Legacy placement has no series block mapping',
    hint: 'Add cues for the legacy placement in the edit, or keep the old stage render for it.',
  },
  // MCP server and scoped tools (E81xx, registered by P7.04).
  'CR-E8101': {
    severity: 'error',
    title: 'Path is outside the scoped edit',
    hint: 'Pass a path inside the edit folder given to cutwright mcp --edit, or start the server without --edit.',
  },
  'CR-E8102': {
    severity: 'error',
    title: 'Write is outside the station files',
    hint: 'A station may change only edit.yaml, script.yaml, edit/choices.json, edit/segments.yaml and caption overrides.',
  },
  'CR-E8103': {
    severity: 'error',
    title: 'Mutating tool needs confirm',
    hint: 'Call the tool again with confirm: true after checking what it writes.',
  },
  'CR-E8104': {
    severity: 'error',
    title: 'The command behind the tool failed',
    hint: 'Read the finding in the envelope, fix the edit, then call the tool again.',
  },
  // Interchange writers (E83xx, registered by P7.05).
  'CR-E8301': {
    severity: 'error',
    title: 'Timeline cannot be written in the requested interchange format',
    hint: 'Export another format, or split the cut so it fits the format limit named in the message, then try again.',
  },
  // Cut-only export warnings (W83xx, registered by P7.05).
  'CR-W8301': {
    severity: 'warning',
    title: 'Effects are not in the cut-only export',
    hint: 'Re-apply the effects in your editor after importing, or keep that work in Cutwright.',
  },
  'CR-W8302': {
    severity: 'warning',
    title: 'Retiming is not in the cut-only export',
    hint: 'Re-apply the speed change in your editor after importing, or keep that work in Cutwright.',
  },
  'CR-W8303': {
    severity: 'warning',
    title: 'Adjustment segments are not in the cut-only export',
    hint: 'Re-apply the adjustment in your editor after importing, or keep that work in Cutwright.',
  },
  'CR-W8304': {
    severity: 'warning',
    title: 'Generators are not in the cut-only export',
    hint: 'Import the cut and re-add the graphic in your editor, or export the finished render from Cutwright.',
  },
  // <<< P7 end.

  // >>> P8 begin: engines, bench, CPU runtimes, render profiles, chunked render.
  //   Reserved: CR-E92xx engine registry, bench and CPU runtimes, CR-E66xx render profiles and
  //   chunked render.
  'CR-E6601': {
    severity: 'error',
    title: 'Invalid render profile settings',
    hint: 'Pass the profile target width and height together, or pass neither and let the profile derive the size.',
  },
  'CR-E6602': {
    severity: 'error',
    title: 'Render profile output does not match the plan',
    hint: 'Re-run the render so it is encoded again at the profile size with the exact planned frame count.',
  },
  // Host GPU queue codes (E923x, registered by P8.14 for
  // `cutwright gpu submit|status|drain` in media/src/gpu-queue.ts).
  'CR-E9230': {
    severity: 'error',
    title: 'GPU queue job is invalid or unsafe',
    hint: 'Submit only an allowlisted GPU job kind (matte, transcribe, depth or segment) with typed params and workspace-relative paths; never put a shell command in a GPU job.',
  },
  'CR-E9231': {
    severity: 'error',
    title: 'GPU queue file could not be read or written',
    hint: 'Check the queue file path at .cutwright/gpu-queue.jsonl and its permissions, then run the command again.',
  },
  'CR-E9232': {
    severity: 'error',
    title: 'GPU queue job failed to run',
    hint: 'Read the job failure finding in cutwright gpu status, fix the tool or its inputs, then submit the job again.',
  },
  // <<< P8 end.

  // >>> P9 begin: database, server API, accounts, scheduler, workers, media store, stations.
  //   Reserved: CR-E94xx database and migrations, CR-E95xx server API, accounts, roles and events,
  //   CR-E96xx scheduler, workers, uploads, media store, intake and stations. Route handlers that
  //   are not built yet raise CR-E0001 (NOT_IMPLEMENTED_CODE), not CR-E9001, which is the doctor's
  //   missing-tool code.
  'CR-E9501': {
    severity: 'error',
    title: 'Sign-in required',
    hint: 'Sign in at POST /api/auth/login, then send the session cookie with the request.',
  },
  'CR-E9502': {
    severity: 'error',
    title: 'Role too low for this route',
    hint: 'Ask a project owner or admin to raise your role, or use a route your role allows.',
  },
  'CR-E9503': {
    severity: 'error',
    title: 'Sign-in failed.',
    hint: 'Check the account name and password, then sign in again.',
  },
  'CR-E9504': {
    severity: 'error',
    title: 'Too many failed sign-in attempts',
    hint: 'Wait for the lockout window to pass, then sign in again.',
  },
  'CR-E9505': {
    severity: 'error',
    title: 'Invalid request',
    hint: 'Fix the request field named in the message and send the request again.',
  },
  'CR-E9506': {
    severity: 'error',
    title: 'CSRF token missing or wrong',
    hint: 'Send the csrfToken from sign-in in the x-csrf-token header with mutating requests.',
  },
  'CR-E9507': {
    severity: 'error',
    title: 'User not found',
    hint: 'Run cutwright user list to see the account names that exist.',
  },
  'CR-E9508': {
    severity: 'error',
    title: 'User already exists',
    hint: 'Pick another name, or change the password with cutwright user password <name>.',
  },
  'CR-E9509': {
    severity: 'error',
    title: 'Route not found',
    hint: 'Check the path against GET /api/openapi.json.',
  },
  'CR-E9510': {
    severity: 'error',
    title: 'Accounts file is unreadable or corrupt',
    hint: 'Fix the accounts file named in the message or remove it, then recreate accounts with cutwright user add.',
  },
  'CR-E9511': {
    severity: 'error',
    title: 'Accounts file lock timed out',
    hint: 'Stop the process holding the accounts lock named in the message, or remove that lock file if the process is gone, then run again.',
  },
  'CR-E9512': {
    severity: 'error',
    title: 'Invalid Last-Event-ID',
    hint: 'Send the numeric id of the last event received in the Last-Event-ID header, or omit the header to start live.',
  },
  'CR-E9513': {
    severity: 'error',
    title: 'Sync server did not accept the data',
    hint: 'Check the server address and CUTWRIGHT_TOKEN, then run the sync again; unacknowledged events stay unsent.',
  },
  'CR-E9514': {
    severity: 'error',
    title: 'Sync file is unreadable or corrupt',
    hint: 'Fix the line named in the message in the sync file, or remove that line, then run the sync again.',
  },
  'CR-E9515': {
    severity: 'error',
    title: 'Sync event id already belongs to another author',
    hint: 'Push the event with the account that first sent it, or fix the event id in the sync file and push again.',
  },
  'CR-E9601': {
    severity: 'error',
    title: 'Job failed after 3 attempts',
    hint: 'Open the issue event named in the finding, fix the cause, then requeue the job from the Queue page if it is still needed.',
  },
  'CR-E9602': {
    severity: 'error',
    title: 'Scheduler configuration is invalid',
    hint: 'Fix the named scheduler setting (pool slots, pressure thresholds or bench estimate), then restart cutwright serve.',
  },
  'CR-E9603': {
    severity: 'error',
    title: 'Worker job or configuration is invalid',
    hint: 'Fix the named job payload field or worker setting (pool, slots, edit id, or the database URL environment variable), then requeue the job.',
  },
  'CR-E9604': {
    severity: 'error',
    title: 'Worker could not mirror run state',
    hint: 'Check the database connection and retry the mirror from the run record; the job outcome itself was still recorded.',
  },
  // P9.06 media store and uploads.
  'CR-E9610': {
    severity: 'error',
    title: 'Media object not found',
    hint: 'Check the SHA-256 against the completed upload that stored the object, then read the media again.',
  },
  'CR-E9611': {
    severity: 'error',
    title: 'Range not satisfiable',
    hint: 'Ask for a byte range inside the object, for example bytes=0-999 for a 1000 byte object.',
  },
  'CR-E9612': {
    severity: 'error',
    title: 'Invalid media request',
    hint: 'Send one bytes range such as bytes=100-199 and a 64 character lowercase SHA-256.',
  },
  'CR-E9613': {
    severity: 'error',
    title: 'Not enough free disk above the reserve',
    hint: 'Free disk space or lower disk_reserve_gb in factory.yaml, then declare the upload or job again.',
  },
  'CR-E9614': {
    severity: 'error',
    title: 'Upload session not found',
    hint: 'Declare the upload again with POST /api/uploads and use the tusId it returns.',
  },
  'CR-E9615': {
    severity: 'error',
    title: 'Upload offset mismatch',
    hint: 'Send HEAD to the tus URL to learn the confirmed offset, then resume the chunk at that offset.',
  },
  'CR-E9616': {
    severity: 'error',
    title: 'Chunk checksum mismatch',
    hint: 'Resend the chunk unchanged with its sha1 or sha256 Upload-Checksum header; a bad chunk is never written.',
  },
  'CR-E9617': {
    severity: 'error',
    title: 'Upload size does not match the declared length',
    hint: 'Declare the exact byte length with POST /api/uploads and send no more bytes than that length.',
  },
  'CR-E9618': {
    severity: 'error',
    title: 'Media storage failed',
    hint: 'Check the media disk named in the message for space and permission errors, then retry.',
  },
  'CR-E9619': {
    severity: 'error',
    title: 'Upload is not receiving chunks',
    hint: 'Head the tus URL to see its offset, or declare a new upload if this one finished or was cancelled.',
  },
  // P9.09 stations, holds, notes and invalidation.
  'CR-E9620': {
    severity: 'error',
    title: 'Station not found',
    hint: 'Run cutwright station status <edit> --server <url> to list the station ids of the edit, then retry.',
  },
  'CR-E9621': {
    severity: 'error',
    title: 'Station state does not allow this change',
    hint: 'Read the station state named in the message, then send only the change that state allows (for example approve only a station awaiting approval).',
  },
  'CR-E9622': {
    severity: 'error',
    title: 'Another person holds this station',
    hint: 'Wait for the holder named in the message to release the station, or take the hold over from the app once it expires after 10 idle minutes.',
  },
  'CR-E9623': {
    severity: 'error',
    title: 'Direct change conflicts with an earlier change',
    hint: 'Read the earlier change named in the message, then send the change again with confirm set to true to keep yours.',
  },
  'CR-E9624': {
    severity: 'error',
    title: 'Edit not found',
    hint: 'Check the edit id against the edit list, then retry with a known edit id.',
  },
  'CR-E9625': {
    severity: 'error',
    title: 'Invalid station request',
    hint: 'Fix the field named in the message (a note scope field, a direct-change target, or the station line) and send the request again.',
  },
  // P9.13 versions, formats, export and pull/push.
  'CR-E9630': {
    severity: 'error',
    title: 'Version not found',
    hint: 'List the versions of the edit or format, then retry with a known version id.',
  },
  'CR-E9631': {
    severity: 'error',
    title: 'Push base version is stale',
    hint: 'Pull the edit again, reapply your changes, then push the new base version.',
  },
  'CR-E9632': {
    severity: 'error',
    title: 'Invalid version request',
    hint: 'Fix the named field: pass a non-empty reason and a valid author, and undo a version that has a parent.',
  },
  'CR-E9633': {
    severity: 'error',
    title: 'Format not found',
    hint: 'List formats with GET /api/formats, then retry with a known format id.',
  },
  'CR-E9634': {
    severity: 'error',
    title: 'Export or import folder could not be read or written',
    hint: 'Check the folder path and its permissions, fix any invalid exported file, then run the command again.',
  },
  'CR-E9635': {
    severity: 'error',
    title: 'Git mirror export failed',
    hint: 'Point export.git_mirror at a writable git working tree and check its origin remote, or leave it null to skip the mirror.',
  },
  'CR-E9636': {
    severity: 'error',
    title: 'Pulled edit folder not found or ambiguous',
    hint: 'Pull one edit with cutwright pull <edit-id> <dir>, then push that edit folder or workspace folder.',
  },
  'CR-E9637': {
    severity: 'error',
    title: 'Format import file is invalid',
    hint: 'Fix the named format file (preset, golden set or folder name) so it matches the layout in spec section 1.1, then run the import again.',
  },
  'CR-E9638': {
    severity: 'error',
    title: 'Playbook shape is invalid',
    hint: 'Group the playbook rules under one heading per station on the format station line, cite (source: ...) on every rule, and give every station a rubric section, then run the import again.',
  },
  // P9.11 projects, members, inbox and daily limits.
  'CR-E9640': {
    severity: 'error',
    title: 'Project not found',
    hint: 'Run cutwright project list --server <url> to see the project ids you belong to, then retry.',
  },
  'CR-E9641': {
    severity: 'error',
    title: 'Invalid project request',
    hint: 'Fix the field named in the message (project name, daily slot limit, member or assignee) and send the request again.',
  },
  'CR-E9642': {
    severity: 'error',
    title: 'Project role too low',
    hint: 'Ask a project owner to add or raise the membership named in the message, then retry.',
  },
  'CR-E9643': {
    severity: 'error',
    title: 'Edit not found in any project',
    hint: 'Check the edit id against the edit list, then retry with a known edit id.',
  },
  // <<< P9 end.

  // >>> P10 begin: the factory web app.
  //   Reserved: CR-E97xx app-side checks the server reports (the app itself shows server findings).
  'CR-E9701': {
    severity: 'error',
    title: 'The app could not complete the request',
    hint: 'Check the connection, then try again.',
  },
  // <<< P10 end.

  // >>> P12 begin: agents on the server.
  //   Reserved: CR-E93xx agent runner, adapters, sandbox, ladder and budgets.
  'CR-E9301': {
    severity: 'error',
    title: 'Agent changed a file outside its station',
    hint: "Change only the station's allowed files (edit.yaml, script.yaml, edit/choices.json, edit/segments.yaml, caption overrides).",
  },
  // Action registry codes (E93xx, registered by P12.08).
  'CR-E9350': {
    severity: 'error',
    title: 'Unknown action',
    hint: 'Run cutwright action with no name to list the registry action names.',
  },
  'CR-E9351': {
    severity: 'error',
    title: 'Invalid action input',
    hint: 'Fix the input named in the finding to match the action schema from GET /api/actions.',
  },
  'CR-E9352': {
    severity: 'error',
    title: 'Action role is too low',
    hint: 'Ask a member of the project with the minimum role the action names.',
  },
  'CR-E9353': {
    severity: 'error',
    title: 'Action is not allowed for an agent',
    hint: 'Let a person approve a station, request changes or decide a proposal.',
  },
  'CR-E9354': {
    severity: 'error',
    title: "Action needs a person's confirmation",
    hint: 'Ask a person to confirm the action before it runs.',
  },
  'CR-E9355': {
    severity: 'error',
    title: 'Action confirmation is not valid',
    hint: 'Confirm a proposed destructive or publish action that is still waiting.',
  },
  'CR-E9356': {
    severity: 'error',
    title: 'Action could not run',
    hint: 'Read the message in the finding, fix the action plan or its target, then try again.',
  },
  // <<< P12 end.

  // >>> P13 begin: feedback, judge, issues audit, learning pass, proposals, metrics.
  //   Reserved: CR-E98xx feedback events on the server, judge, issues audit, learning pass, replay
  //   and proposals.
  'CR-E9801': {
    severity: 'error',
    title: 'Judge output is invalid',
    hint: 'Return one JSON object with score from 0 to 10 and problems naming startFrame, endFrame and the rule each breaks.',
  },
  'CR-E9802': {
    severity: 'error',
    title: 'The judge found a problem in the draft',
    hint: 'Fix what breaks the playbook rule named in the finding, then draft the station again.',
  },
  'CR-E9803': {
    severity: 'error',
    title: 'The replay test request is invalid',
    hint: 'Replay a preset, playbook, skill or judge-rubric proposal that names its format and affected station, with a positive whole edit limit.',
  },
  'CR-E9804': {
    severity: 'error',
    title: 'The proposal has no replay evaluations',
    hint: 'Run the replay test for this proposal and review its numbers before approving it.',
  },
  // Triage output validation (CR-E9805, registered by P13.04).
  'CR-E9805': {
    severity: 'error',
    title: 'Triage agent output is invalid',
    hint: 'Reply with one JSON object matching the triage bundle contract: group every issue once, give canonical merge suggestions, and draft one task with a failing edit for each fix candidate.',
  },
  'CR-E9806': {
    severity: 'error',
    title: 'The replay test failed',
    hint: 'Check the station runner, judge port and approved edit inputs, then run the replay test again.',
  },
  // Issues audit and verdicts (CR-E9807 to CR-E9810, registered by P13.03).
  'CR-E9807': {
    severity: 'error',
    title: 'Issue not found',
    hint: 'Run cutwright issues audit or cutwright issues list to see the existing issue ids, then pass a matching id.',
  },
  'CR-E9808': {
    severity: 'error',
    title: 'Issue request is invalid',
    hint: 'Fix the named field: a wontfix verdict needs a reason, a duplicate needs a different primary issue, and fixed needs a commit and a regression test path.',
  },
  'CR-E9809': {
    severity: 'error',
    title: 'Idea issue needs the owner verdict',
    hint: 'Ask a project owner to decide this idea; agents never apply ideas alone.',
  },
  'CR-E9810': {
    severity: 'error',
    title: 'Issue audit request failed',
    hint: 'Pass --server with the factory server URL, set CUTWRIGHT_TOKEN for a signed-in account with viewer access, and check the server is reachable.',
  },
  // <<< P13 end.

  // >>> P14 begin: YouTube kind, self-hosting, extensions, genericity check, clip finder.
  //   Reserved: CR-E99xx extensions, genericity check, self-host and soak; YouTube and clips reuse
  //   their node ranges.
  'CR-E9901': {
    severity: 'error',
    title: 'Extension configuration or module is invalid',
    hint: 'Fix the extensions entry in factory.yaml to name a package that exports an extension with a name, declared points and a register function.',
  },
  'CR-E9902': {
    severity: 'error',
    title: 'Extension registration was refused',
    hint: 'Register only the extension points the extension declared, once per point, at an API version this Cutwright supports.',
  },
  'CR-E9903': {
    severity: 'error',
    title: 'Storage backend operation failed',
    hint: 'Check the storage endpoint, bucket and credentials named in the finding, then retry.',
  },
  'CR-E9904': {
    severity: 'error',
    title: 'Theme is invalid',
    hint: 'Fix the theme token, font or language named in the finding; color tokens need hex values with enough contrast.',
  },
  // <<< P14 end.
};
