/**
 * Command module (task P12.09, design spec section 6): the shell's one
 * command box, its page-context mapping and its message catalogue.
 * Integration mounts `CommandBox` in the app shell header with
 * `ActionCenterProvider` and the shell's action stream payloads.
 */
export { CommandBox } from './CommandBox.js';
export type { CommandBoxProps } from './CommandBox.js';
export { commandContextForRoute, commandEditsForProject } from './context.js';
export {
  commandCatalogues,
  commandEnglishMessages,
  commandPersianMessages,
  findMissingCommandKeys,
  translateCommand,
} from './messages.js';
export type { CommandMessageKey } from './messages.js';
