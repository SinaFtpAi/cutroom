import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { inputError } from '../finding.js';
import type { PicksManifest } from './manifest.js';

/**
 * The saved picks choices (task P4.02): validation against the
 * manifest, the atomic `edit/choices.json` store, and the plain table
 * `cutroom picks --read` prints. Ported from the Studio takepick
 * choices module behaviour for behaviour: a choice may only point at
 * a take or a range that exists in the manifest the page was built
 * from, and a write replaces the file atomically so a reader never
 * sees half a file.
 */

/** Largest choices body the server accepts, in bytes (the takepick limit). */
export const MAXIMUM_CHOICES_BODY_BYTES = 1_000_000;

/** Text served as the choices of a reel with nothing saved yet. */
const EMPTY_CHOICES_TEXT = '{}\n';
/** Cell shown for a missing value in the read table. */
const EMPTY_CELL = '-';
/** Decimals in the read table times (seconds, as the page writes them). */
const TIME_DECIMALS = 2;
/** Mode of the saved choices file (the takepick store mode). */
const CHOICES_FILE_MODE = 0o644;

/**
 * A line choice picking one listed take by its 1-based number.
 */
export interface TakeChoice {
  /** Choice kind discriminator. */
  choice: 'take';
  /** 1-based take number within its line. */
  take: number;
  /** Take start in proxy seconds, exactly as the manifest lists it. */
  start: number;
  /** Take end in proxy seconds, exactly as the manifest lists it. */
  end: number;
  /** Owner note for the line. */
  note: string;
}

/**
 * A line choice giving its own range inside the proxy.
 */
export interface OtherChoice {
  /** Choice kind discriminator. */
  choice: 'other';
  /** Range start in proxy seconds. */
  start: number;
  /** Range end in proxy seconds. */
  end: number;
  /** Owner note for the line. */
  note: string;
}

/**
 * A line choice leaving the line out of the reel.
 */
export interface SkipChoice {
  /** Choice kind discriminator. */
  choice: 'skip';
  /** Owner note for the line. */
  note: string;
}

/** One line's saved choice. */
export type LineChoice = TakeChoice | OtherChoice | SkipChoice;

/**
 * One question's saved answer.
 */
export interface AnswerChoice {
  /** Chosen option ids (exactly one unless the question is multi). */
  options: string[];
  /** Owner note for the question. */
  note: string;
}

/**
 * The whole saved choices object the page posts.
 */
export interface ChoicesData {
  /** Choice per script line id. */
  lines: Record<string, LineChoice>;
  /** Answer per question id. */
  answers: Record<string, AnswerChoice>;
}

/**
 * Reads a JSON number as a number, or undefined for anything else. A
 * boolean is not a number, matching the Python validator.
 *
 * @param value - The decoded value.
 * @returns The number, or undefined.
 */
function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Reads a plain object from decoded JSON, or an empty record when the
 * value is missing or not an object (the table reader behaviour).
 *
 * @param value - The decoded value.
 * @param key - The key to read.
 * @returns The nested object, or an empty record.
 */
function mappingValue(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const nested = (value as Record<string, unknown>)[key];
  return typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : {};
}

/**
 * Formats one raw saved value as one table cell: strings with white
 * space runs collapsed, integers as digits, everything else a dash.
 *
 * @param value - The decoded value.
 * @returns The cell text.
 */
function cellText(value: unknown): string {
  if (typeof value === 'string') {
    return value
      .split(/\s+/)
      .filter((part) => part.length > 0)
      .join(' ');
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return String(value);
  }
  return EMPTY_CELL;
}

/**
 * Throws the choices error naming the first wrong field, as a
 * `CR-E3701` input error (the takepick `ChoicesError` texts).
 *
 * @param message - One sentence naming what is wrong.
 * @returns Never; this function always throws.
 */
function choicesFailure(message: string): never {
  // The registry hint for CR-E3701 names script/transcript inputs, so a
  // choices error overrides it with the choices fix (finding 3).
  throw inputError(
    message,
    { reason: 'invalid-choices' },
    undefined,
    'Save the choices again on the picks page (cutroom picks --open), or fix edit/choices.json, then run cutroom picks --read.',
  );
}

/**
 * Checks that an object carries exactly the expected keys.
 *
 * @param where - Dotted path of the object, for the message.
 * @param value - The decoded object.
 * @param keys - The only keys it may have.
 */
function checkExactKeys(
  where: string,
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    choicesFailure(`${where} must have exactly the keys ${expected.join(', ')}.`);
  }
}

/**
 * Validates one line choice against its manifest line.
 *
 * @param where - Dotted path of the choice, for messages.
 * @param line - The manifest line.
 * @param choice - The decoded choice.
 * @returns The validated choice.
 */
function validateLineChoice(
  where: string,
  line: PicksManifest['lines'][number],
  choice: unknown,
  durationSeconds: number,
): LineChoice {
  if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) {
    choicesFailure(`${where} must be an object.`);
  }
  const record = choice as Record<string, unknown>;
  if (typeof record.note !== 'string') {
    choicesFailure(`${where}.note must be a string.`);
  }
  const note = record.note;
  if (record.choice === 'take') {
    checkExactKeys(where, record, ['choice', 'take', 'start', 'end', 'note']);
    const takeNumber = record.take;
    if (typeof takeNumber !== 'number' || !Number.isInteger(takeNumber)) {
      choicesFailure(`${where}.take must be a whole number.`);
    }
    if (takeNumber < 1 || takeNumber > line.takes.length) {
      choicesFailure(`${where}.take must be from 1 to ${String(line.takes.length)}.`);
    }
    const take = line.takes[takeNumber - 1];
    if (take === undefined) {
      choicesFailure(`${where}.take must be from 1 to ${String(line.takes.length)}.`);
    }
    if (numberValue(record.start) !== take.start) {
      choicesFailure(`${where}.start must be the start of take ${String(takeNumber)}.`);
    }
    if (numberValue(record.end) !== take.end) {
      choicesFailure(`${where}.end must be the end of take ${String(takeNumber)}.`);
    }
    return { choice: 'take', take: takeNumber, start: take.start, end: take.end, note };
  }
  if (record.choice === 'other') {
    checkExactKeys(where, record, ['choice', 'start', 'end', 'note']);
    const start = numberValue(record.start);
    const end = numberValue(record.end);
    if (
      start === undefined ||
      end === undefined ||
      !(0 <= start && start < end && end <= durationSeconds)
    ) {
      choicesFailure(
        `${where}: start and end must be numbers with 0 <= start < end <= ${String(durationSeconds)}.`,
      );
    }
    return { choice: 'other', start, end, note };
  }
  if (record.choice === 'skip') {
    checkExactKeys(where, record, ['choice', 'note']);
    return { choice: 'skip', note };
  }
  return choicesFailure(`${where}.choice must be take, other or skip.`);
}

/**
 * Validates one question answer against its manifest question.
 *
 * @param where - Dotted path of the answer, for messages.
 * @param question - The manifest question.
 * @param answer - The decoded answer.
 * @returns The validated answer.
 */
function validateAnswer(
  where: string,
  question: PicksManifest['questions'][number],
  answer: unknown,
): AnswerChoice {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    choicesFailure(`${where} must be an object.`);
  }
  const record = answer as Record<string, unknown>;
  checkExactKeys(where, record, ['options', 'note']);
  if (typeof record.note !== 'string') {
    choicesFailure(`${where}.note must be a string.`);
  }
  const options = record.options;
  if (!Array.isArray(options) || !options.every((option) => typeof option === 'string')) {
    choicesFailure(`${where}.options must be a list of option ids.`);
  }
  const validIds = new Set(question.options.map((option) => option.id));
  for (const option of options) {
    if (!validIds.has(option)) {
      choicesFailure(`${where}.options has the unknown option id ${option}.`);
    }
  }
  if (new Set(options).size !== options.length) {
    choicesFailure(`${where}.options lists the same option twice.`);
  }
  if (options.length === 0) {
    choicesFailure(`${where}.options needs at least one option.`);
  }
  if (!question.multi && options.length !== 1) {
    choicesFailure(`${where}.options must hold exactly one option, multi is false.`);
  }
  return { options: [...options], note: record.note };
}

/**
 * Validates a decoded choices object against the manifest the page
 * was built from, returning the same choices in typed form.
 *
 * @param value - The decoded JSON body.
 * @param manifest - The manifest to check against.
 * @returns The validated choices.
 * @throws {CutroomError} `CR-E3701` naming the first wrong field.
 */
export function validateChoices(value: unknown, manifest: PicksManifest): ChoicesData {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    choicesFailure('The choices body must be a JSON object.');
  }
  const record = value as Record<string, unknown>;
  checkExactKeys('The choices body', record, ['lines', 'answers']);
  const linesValue = record.lines;
  const expectedLineIds = manifest.lines.map((line) => line.id);
  if (
    typeof linesValue !== 'object' ||
    linesValue === null ||
    Array.isArray(linesValue) ||
    JSON.stringify(Object.keys(linesValue).sort()) !== JSON.stringify([...expectedLineIds].sort())
  ) {
    choicesFailure('lines must have exactly one entry for each line id.');
  }
  const linesRecord = linesValue as Record<string, unknown>;
  const lines: Record<string, LineChoice> = {};
  for (const line of manifest.lines) {
    lines[line.id] = validateLineChoice(
      `lines.${line.id}`,
      line,
      linesRecord[line.id],
      manifest.duration,
    );
  }
  const answersValue = record.answers;
  const expectedQuestionIds = manifest.questions.map((question) => question.id);
  if (
    typeof answersValue !== 'object' ||
    answersValue === null ||
    Array.isArray(answersValue) ||
    JSON.stringify(Object.keys(answersValue).sort()) !==
      JSON.stringify([...expectedQuestionIds].sort())
  ) {
    choicesFailure('answers must have exactly one entry for each question id.');
  }
  const answersRecord = answersValue as Record<string, unknown>;
  const answers: Record<string, AnswerChoice> = {};
  for (const question of manifest.questions) {
    answers[question.id] = validateAnswer(
      `answers.${question.id}`,
      question,
      answersRecord[question.id],
    );
  }
  return { lines, answers };
}

/**
 * Reads the saved choices file exactly as stored, or an empty object
 * text when none are saved.
 *
 * @param choicesPath - The `choices.json` file.
 * @returns The file text.
 */
export async function readChoicesText(choicesPath: string): Promise<string> {
  try {
    return await readFile(choicesPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return EMPTY_CHOICES_TEXT;
    }
    throw error;
  }
}

/**
 * Replaces the saved choices file atomically: the new text goes to a
 * temp file in the same folder, is synced, then renamed over the old
 * file, so a reader never sees half a file.
 *
 * @param choicesPath - The `choices.json` file.
 * @param choices - The validated choices to store.
 */
export async function writeChoices(choicesPath: string, choices: ChoicesData): Promise<void> {
  const text = `${JSON.stringify(choices, null, 2)}\n`;
  const directory = dirname(choicesPath);
  const tempPath = join(directory, `.choices-${randomUUID()}.tmp`);
  await mkdir(directory, { recursive: true });
  try {
    // Fsync the file before the rename and the folder after it, so a
    // crash cannot leave an empty or half-written choices file behind.
    const handle = await open(tempPath, 'w');
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tempPath, CHOICES_FILE_MODE);
    await rename(tempPath, choicesPath);
    const directoryHandle = await open(directory, 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Formats one raw time value for the read table: two decimals, or a
 * dash when it is missing or not a number.
 *
 * @param value - The decoded value.
 * @returns The cell text.
 */
function timeText(value: unknown): string {
  const seconds = numberValue(value);
  return seconds === undefined ? EMPTY_CELL : seconds.toFixed(TIME_DECIMALS);
}

/**
 * Lays out a table with columns padded to the widest cell.
 *
 * @param header - Column names.
 * @param rows - Row cells in header order.
 * @returns The table text.
 */
function formatTable(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const allRows = [header, ...rows];
  const widths = header.map((_, column) =>
    Math.max(...allRows.map((row) => (row[column] ?? '').length)),
  );
  return allRows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join(' | ')
        .trimEnd(),
    )
    .join('\n');
}

/**
 * Formats the saved choices as the plain tables `cutroom picks
 * --read` prints: one row per manifest line, then one per question
 * when the document has questions. Missing parts show a dash, so a
 * partly saved file still reads.
 *
 * @param manifest - The manifest setting row order.
 * @param saved - The decoded saved choices (any JSON value).
 * @returns The tables as text, blocks separated by a blank line.
 */
export function renderChoicesTable(manifest: PicksManifest, saved: unknown): string {
  const lines = mappingValue(saved, 'lines');
  const answers = mappingValue(saved, 'answers');
  const lineRows = manifest.lines.map((line) => {
    const entry = lines[line.id];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return [line.id, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL];
    }
    const record = entry as Record<string, unknown>;
    const start = numberValue(record.start);
    const end = numberValue(record.end);
    const length =
      start !== undefined && end !== undefined ? (end - start).toFixed(TIME_DECIMALS) : EMPTY_CELL;
    return [
      line.id,
      cellText(record.choice),
      cellText(record.take),
      timeText(record.start),
      timeText(record.end),
      length,
      cellText(record.note),
    ];
  });
  const blocks = [
    formatTable(['id', 'choice', 'take', 'start', 'end', 'length', 'note'], lineRows),
  ];
  if (manifest.questions.length > 0) {
    const questionRows = manifest.questions.map((question) => {
      const entry = answers[question.id];
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return [question.id, EMPTY_CELL, EMPTY_CELL];
      }
      const record = entry as Record<string, unknown>;
      const chosen = Array.isArray(record.options)
        ? record.options.map((option) => cellText(option)).join(', ')
        : EMPTY_CELL;
      return [question.id, chosen, cellText(record.note)];
    });
    blocks.push(formatTable(['question', 'chosen option ids', 'note'], questionRows));
  }
  return blocks.join('\n\n');
}
