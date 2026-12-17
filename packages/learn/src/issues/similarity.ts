/**
 * Title similarity for near-duplicate issue groups, mirrored from
 * `@cutwright/core` so the dependency-free learn package can compute the
 * same SequenceMatcher-style ratio as the workspace grouping code.
 */

/**
 * Normalises one title for similarity comparison: lowercase, then
 * collapse every whitespace run to one space and trim.
 *
 * @param title - Title to normalise.
 * @returns The normalised title.
 */
function normaliseTitle(title: string): string {
  return title.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * One longest contiguous match between two title ranges: start indexes
 * into each title and the match length.
 */
interface TitleMatch {
  firstStart: number;
  secondStart: number;
  length: number;
}

/**
 * Finds the longest contiguous block shared by two title ranges (the
 * core of difflib's SequenceMatcher). Ties keep the earliest block in
 * the first title, then the earliest in the second.
 *
 * @param firstTitle - First normalised title.
 * @param secondTitle - Second normalised title.
 * @param firstLow - First window start (inclusive).
 * @param firstHigh - First window end (exclusive).
 * @param secondLow - Second window start (inclusive).
 * @param secondHigh - Second window end (exclusive).
 * @returns The longest shared block, length 0 when there is none.
 */
function longestTitleMatch(
  firstTitle: string,
  secondTitle: string,
  firstLow: number,
  firstHigh: number,
  secondLow: number,
  secondHigh: number,
): TitleMatch {
  let best: TitleMatch = { firstStart: firstLow, secondStart: secondLow, length: 0 };
  // Row of longest common suffix lengths ending at the previous
  // first-title character, keyed by second-title index.
  let previousRow = new Map<number, number>();
  for (let firstIndex = firstLow; firstIndex < firstHigh; firstIndex += 1) {
    const currentRow = new Map<number, number>();
    for (let secondIndex = secondLow; secondIndex < secondHigh; secondIndex += 1) {
      if (firstTitle[firstIndex] !== secondTitle[secondIndex]) {
        continue;
      }
      const length = (previousRow.get(secondIndex - 1) ?? 0) + 1;
      currentRow.set(secondIndex, length);
      if (length > best.length) {
        best = {
          firstStart: firstIndex - length + 1,
          secondStart: secondIndex - length + 1,
          length,
        };
      }
    }
    previousRow = currentRow;
  }
  return best;
}

/**
 * Counts the matched characters between two title ranges the way
 * difflib's matching blocks do: the longest shared block, plus the
 * matches in the ranges before and after it.
 *
 * @param firstTitle - First normalised title.
 * @param secondTitle - Second normalised title.
 * @param firstLow - First window start (inclusive).
 * @param firstHigh - First window end (exclusive).
 * @param secondLow - Second window start (inclusive).
 * @param secondHigh - Second window end (exclusive).
 * @returns The number of matched characters.
 */
function countTitleMatches(
  firstTitle: string,
  secondTitle: string,
  firstLow: number,
  firstHigh: number,
  secondLow: number,
  secondHigh: number,
): number {
  const match = longestTitleMatch(
    firstTitle,
    secondTitle,
    firstLow,
    firstHigh,
    secondLow,
    secondHigh,
  );
  if (match.length === 0) {
    return 0;
  }
  const beforeCount = countTitleMatches(
    firstTitle,
    secondTitle,
    firstLow,
    match.firstStart,
    secondLow,
    match.secondStart,
  );
  const afterCount = countTitleMatches(
    firstTitle,
    secondTitle,
    match.firstStart + match.length,
    firstHigh,
    match.secondStart + match.length,
    secondHigh,
  );
  return match.length + beforeCount + afterCount;
}

/**
 * Scores two issue titles by SequenceMatcher-style similarity: twice
 * the matched characters over the combined length, after lowercasing
 * and collapsing whitespace.
 *
 * @param firstTitle - First issue title.
 * @param secondTitle - Second issue title.
 * @returns The similarity ratio between 0 and 1.
 */
export function issueTitleSimilarity(firstTitle: string, secondTitle: string): number {
  const first = normaliseTitle(firstTitle);
  const second = normaliseTitle(secondTitle);
  const totalLength = first.length + second.length;
  if (totalLength === 0) {
    return 1;
  }
  if (first.length === 0 || second.length === 0) {
    return 0;
  }
  const matches = countTitleMatches(first, second, 0, first.length, 0, second.length);
  return (2 * matches) / totalLength;
}
