/**
 * Matching tokenization for script-to-takes discovery (task P4.01):
 * the folds and character rules both sides of a comparison pass
 * through, so a script token and a spoken token only meet when they
 * spell the same spoken word.
 *
 * The character rules mirror the Python Ghost tokenization the bridge
 * scoring uses (`ghost.py`): Arabic yeh/kaf fold to the Persian
 * letters, Persian and Arabic-Indic digits fold to ASCII, Latin is
 * lowercased, Arabic diacritics and tatweel drop, punctuation,
 * symbols and controls drop, and letters, digits, whitespace, ZWNJ
 * and non-diacritic combining marks survive.
 */

/** Zero width non-joiner (نیم‌فاصله), part of Persian spelling. */
export const ZWNJ = '\u200C';

/** Arabic letters Persian writes with its own: yeh and kaf. */
const ARABIC_TO_PERSIAN: Readonly<Record<string, string>> = {
  '\u064A': '\u06CC',
  '\u0643': '\u06A9',
};

/** Persian verb prefixes the ASR often writes joined to the stem. */
export const VERB_PREFIXES = ['نمی', 'می'] as const;

/**
 * Code point ranges of Arabic combining diacritics normalization
 * drops, the same ranges `ghost.py` defines: vowel marks and Quranic
 * annotation marks that never change which word was said.
 */
const DIACRITIC_RANGES: readonly (readonly [number, number])[] = [
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0670, 0x0670],
  [0x06d6, 0x06dc],
  [0x06df, 0x06e8],
  [0x06ea, 0x06ed],
];

/** Tatweel (kashida), dropped like the diacritics. */
const TATWEEL = '\u0640';

/**
 * Whether a code point is an Arabic combining diacritic.
 *
 * @param codePoint - Unicode code point of one character.
 * @returns True when the code point sits in a diacritic range.
 */
function isArabicDiacritic(codePoint: number): boolean {
  return DIACRITIC_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high);
}

/**
 * Folds one character for matching: Arabic yeh/kaf become the Persian
 * letters and Persian or Arabic-Indic digits become ASCII digits, the
 * same folds the Python Ghost rules apply.
 *
 * @param character - One code point of the input text.
 * @returns The folded character.
 */
function foldCharacter(character: string): string {
  const mapped = ARABIC_TO_PERSIAN[character];
  if (mapped !== undefined) {
    return mapped;
  }
  const codePoint = character.codePointAt(0);
  if (codePoint !== undefined && codePoint >= 0x06f0 && codePoint <= 0x06f9) {
    return String.fromCodePoint(codePoint - 0x06f0 + 48);
  }
  if (codePoint !== undefined && codePoint >= 0x0660 && codePoint <= 0x0669) {
    return String.fromCodePoint(codePoint - 0x0660 + 48);
  }
  return character;
}

/** Characters matching keeps: letters, digits, marks, whitespace and ZWNJ. */
const KEEP_TOKEN_CHARACTER = /[\p{L}\p{N}\p{M}\s\u200C]/u;

/**
 * Whether one folded character survives tokenization: ZWNJ and
 * whitespace always survive, Arabic diacritics and tatweel never do,
 * and everything else survives when Ghost would keep it.
 *
 * @param character - One folded character.
 * @returns True when the character is part of a matching token.
 */
function survivesTokenization(character: string): boolean {
  if (character === TATWEEL) {
    return false;
  }
  const codePoint = character.codePointAt(0);
  if (codePoint !== undefined && isArabicDiacritic(codePoint)) {
    return false;
  }
  return KEEP_TOKEN_CHARACTER.test(character);
}

/**
 * Splits text into matching tokens: NFKC-folded, Arabic letters and
 * digits folded, punctuation and Arabic diacritics dropped, other
 * combining marks kept, ZWNJ kept inside a token, Latin lowercased.
 *
 * @param text - Raw script or transcript text.
 * @returns The tokens in order, ZWNJ intact inside compound words.
 */
export function rawMatchTokens(text: string): string[] {
  const kept: string[] = [];
  for (const character of text.normalize('NFKC')) {
    const folded = foldCharacter(character);
    if (survivesTokenization(folded)) {
      kept.push(folded);
    }
  }
  return kept
    .join('')
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
}

/**
 * The matching form of script text: the tokens discovery compares
 * against, split at ZWNJ so a compound such as «میلی‌ثانیه» becomes the
 * two spoken words «میلی» and «ثانیه» the aligner writes.
 *
 * @param text - Script line text.
 * @returns The target tokens in order.
 */
export function matchTargetTokens(text: string): string[] {
  const parts: string[] = [];
  for (const token of rawMatchTokens(text)) {
    for (const part of token.split(ZWNJ)) {
      if (part.length > 0) {
        parts.push(part);
      }
    }
  }
  return parts;
}

/**
 * Persian words for whole numbers the ASR may write as digits instead
 * (reel 15 line 14b says «14» where the script writes «چهارده»): the
 * closed small-number vocabulary, 0 to 20 and the round tens. Composite
 * numbers (21, 1400) are several spoken words and stay unmatched here;
 * they are related to their script words only through the tokens
 * themselves when the script also writes digits.
 */
const PERSIAN_NUMBER_WORDS: Readonly<Record<string, string>> = {
  '0': 'صفر',
  '1': 'یک',
  '2': 'دو',
  '3': 'سه',
  '4': 'چهار',
  '5': 'پنج',
  '6': 'شش',
  '7': 'هفت',
  '8': 'هشت',
  '9': 'نه',
  '10': 'ده',
  '11': 'یازده',
  '12': 'دوازده',
  '13': 'سیزده',
  '14': 'چهارده',
  '15': 'پانزده',
  '16': 'شانزده',
  '17': 'هفده',
  '18': 'هجده',
  '19': 'نوزده',
  '20': 'بیست',
  '30': 'سی',
  '40': 'چهل',
  '50': 'پنجاه',
  '60': 'شصت',
  '70': 'هفتاد',
  '80': 'هشتاد',
  '90': 'نود',
};

/**
 * The Persian word for a digit token, when the token is a whole number
 * in the small-number vocabulary above.
 *
 * @param token - One matching token (digits already folded to ASCII).
 * @returns The Persian number word, or undefined for other tokens.
 */
export function persianNumberWord(token: string): string | undefined {
  return PERSIAN_NUMBER_WORDS[token];
}

/**
 * Whether a token is mostly Latin letters. Persian ASR (Taraneh)
 * transcribes Latin proper nouns (Next.js, Django, Postgres) in Persian
 * script, so script Latin tokens can never match a transcript token;
 * discovery coverage therefore rests on the Persian tokens, while the
 * bridge score keeps the Ghost rules unchanged.
 *
 * @param token - One matching token.
 * @returns True when Latin letters are most of its letters.
 */
export function isLatinScriptToken(token: string): boolean {
  let letters = 0;
  let latin = 0;
  for (const character of token) {
    if (!/\p{L}/u.test(character)) {
      continue;
    }
    letters += 1;
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && codePoint < 128) {
      latin += 1;
    }
  }
  return letters > 0 && latin > letters / 2;
}
