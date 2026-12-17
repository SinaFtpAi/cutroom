import { getActionDefinition, requiresPersonConfirmation } from './registry.js';
import type { ActionCommandContext, ActionCommandEdit, ProposedAction } from './types.js';
import type { ProjectPriority } from '@cutwright/schema';

/**
 * Command-box proposal parser (P12.08; `plan/architecture.md` section 12
 * `POST /api/command`): turns plain English or Persian command text and
 * the page context into validated registry action proposals. It never
 * executes anything; the person sees the proposals and runs them from
 * the app. Only agent-allowed registry actions are proposed, so a
 * command box can never sneak in an approval or a proposal decision.
 */

/** Persian and Arabic-Indic digits mapped to ASCII for numeric parsing. */
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩';

/**
 * Resolves Persian and Arabic-Indic digits to ASCII digits so the same
 * number patterns parse both languages.
 *
 * @param text - Input text.
 * @returns Text with digits normalized to ASCII.
 */
function normalizeDigits(text: string): string {
  let result = '';
  for (const character of text) {
    const index = PERSIAN_DIGITS.indexOf(character);
    result += index < 0 ? character : String(index % 10);
  }
  return result;
}

/** Priority words mapped to their registry priority, English and Persian. */
const PRIORITY_WORDS: readonly [RegExp, ProjectPriority][] = [
  [/\b(?:urgent|asap)\b|فوری|اضطراری/u, 'urgent'],
  [/\bhigh\b|بالا/u, 'high'],
  [/\bnormal\b|عادی|معمولی/u, 'normal'],
  [/\blow\b|پایین|کم/u, 'low'],
];

/**
 * Finds one known edit by the reel or edit number named in command text.
 *
 * @param edits - Known edits from the page context.
 * @param number - Decimal number such as `16`.
 * @returns The matching edit, or undefined.
 */
function editByNumber(
  edits: readonly ActionCommandEdit[] | undefined,
  number: string,
): ActionCommandEdit | undefined {
  if (edits === undefined) {
    return undefined;
  }
  const titlePattern = new RegExp(`\\b(?:reel|edit|story)\\s*#?\\s*${number}\\b`);
  // Prefer a visible title match across the whole context over a numeric
  // id fallback, so an unrelated earlier id cannot win before the edit
  // the person actually named.
  const byTitle = edits.find((edit) =>
    titlePattern.test(normalizeDigits(edit.title).toLowerCase()),
  );
  if (byTitle !== undefined) {
    return byTitle;
  }
  // Ids match only an explicit whole id such as `edit-16` or `16`, never
  // a UUID that happens to carry the number between other characters.
  const idPattern = new RegExp(`^(?:(?:edit|reel|story)[-_#]?)?${number}$`);
  return edits.find((edit) => idPattern.test(normalizeDigits(edit.id).toLowerCase()));
}

/**
 * Wraps one proposed action after validating it against the registry
 * schema and confirming agents may call it.
 *
 * @param action - Registry action name.
 * @param input - Candidate input.
 * @param proposals - Output list to append to.
 */
function addProposal(
  action: string,
  input: Record<string, unknown>,
  proposals: ProposedAction[],
): void {
  const definition = getActionDefinition(action);
  if (definition?.agentAllowed !== true) {
    return;
  }
  if (!definition.schema.safeParse(input).success) {
    return;
  }
  proposals.push({
    action,
    input,
    requiresConfirmation: requiresPersonConfirmation(definition),
  });
}

/**
 * Turns one command-box sentence and page context into proposed registry
 * actions. Supports the scheduling phrases the app's command box
 * advertises: "make reel 16 urgent", "move reel 16 before 17" (and
 * their Persian equivalents), plus "new project <name>". Unmatched text
 * returns an empty list rather than guessing an action.
 *
 * @param text - Raw command text in English or Persian.
 * @param context - Page context with known edits and current ids.
 * @returns Validated proposed actions in the order they appear.
 */
export function proposeCommandActions(
  text: string,
  context: ActionCommandContext,
): ProposedAction[] {
  const normalized = normalizeDigits(text);
  const proposals: ProposedAction[] = [];
  const priorityTargetMatch = /\b(?:reel|edit|story)\s*#?\s*(\d+)\b/i.exec(normalized);
  const namedNumber = priorityTargetMatch?.[1];
  const namedEdit =
    namedNumber === undefined ? undefined : editByNumber(context.edits, namedNumber);
  for (const [pattern, priority] of PRIORITY_WORDS) {
    if (!pattern.test(normalized)) {
      continue;
    }
    const projectId = namedEdit?.projectId ?? context.projectId;
    if (projectId !== undefined) {
      addProposal('set-priority', { projectId, priority }, proposals);
    }
    break;
  }

  const moveMatch =
    /\bmove\s+(?:(?:reel|edit|story)\s*#?\s*)?(\d+|it)\s+before\s+(?:(?:reel|edit|story)\s*#?\s*)?(\d+)\b/i.exec(
      normalized,
    );
  if (moveMatch !== null) {
    const sourceToken = (moveMatch[1] ?? '').toLowerCase();
    const beforeNumber = moveMatch[2] ?? '';
    const sourceEdit = sourceToken === 'it' ? namedEdit : editByNumber(context.edits, sourceToken);
    const beforeEdit = editByNumber(context.edits, beforeNumber);
    if (sourceEdit !== undefined && beforeEdit !== undefined) {
      addProposal('move-edit', { editId: sourceEdit.id, beforeEditId: beforeEdit.id }, proposals);
    }
  }

  const newProjectMatch = /^\s*(?:new project|project new|پروژه(?:\s+جدید)?)\s+(.+?)\s*$/iu.exec(
    text,
  );
  if (newProjectMatch !== null && proposals.length === 0) {
    addProposal('new-project', { name: newProjectMatch[1] ?? '' }, proposals);
  }
  return proposals;
}
