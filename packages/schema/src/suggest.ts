/**
 * Computes the true (unrestricted) Damerau-Levenshtein distance between
 * two strings, working on Unicode code points rather than UTF-16 code
 * units so text such as Persian with ZWNJ is measured correctly.
 *
 * The unrestricted distance allows a substring to be edited more than
 * once, so `CA` to `ABC` is 2 (transpose `CA`, then insert `B`) where the
 * simpler optimal-string-alignment distance would give 3. The algorithm
 * is the classic one with a sentinel row and column and a table of the
 * last row on which each character of the second string was seen.
 *
 * @param first - First string.
 * @param second - Second string.
 * @returns The minimum number of insertions, deletions, substitutions
 *   and adjacent transpositions needed to turn `first` into `second`.
 */
export function damerauLevenshtein(first: string, second: string): number {
  const firstCharacters = Array.from(first);
  const secondCharacters = Array.from(second);
  const firstLength = firstCharacters.length;
  const secondLength = secondCharacters.length;
  if (firstLength === 0) {
    return secondLength;
  }
  if (secondLength === 0) {
    return firstLength;
  }
  // The matrix is stored flat with two sentinel rows and columns, as in
  // the classic algorithm formulation, which keeps every lookup in range.
  const maximumDistance = firstLength + secondLength;
  const columnCount = secondLength + 2;
  const distances = new Array<number>((firstLength + 2) * columnCount).fill(0);
  // Every cell is set below before it is read, so lookups never miss.
  const cellAt = (row: number, column: number): number =>
    distances[row * columnCount + column] ?? maximumDistance;
  const setCell = (row: number, column: number, value: number): void => {
    distances[row * columnCount + column] = value;
  };
  setCell(0, 0, maximumDistance);
  for (let row = 0; row <= firstLength; row += 1) {
    setCell(row + 1, 0, maximumDistance);
    setCell(row + 1, 1, row);
  }
  for (let column = 0; column <= secondLength; column += 1) {
    setCell(0, column + 1, maximumDistance);
    setCell(1, column + 1, column);
  }
  const lastRowForCharacter = new Map<string, number>();
  for (const character of secondCharacters) {
    lastRowForCharacter.set(character, 0);
  }
  for (const [firstIndex, firstCharacter] of firstCharacters.entries()) {
    const row = firstIndex + 1;
    let lastMatchingColumn = 0;
    for (const [secondIndex, secondCharacter] of secondCharacters.entries()) {
      const column = secondIndex + 1;
      const substitutionCost = firstCharacter === secondCharacter ? 0 : 1;
      if (substitutionCost === 0) {
        lastMatchingColumn = column;
      }
      // Every character of the second string was preseeded above.
      const otherRow = lastRowForCharacter.get(secondCharacter) ?? 0;
      const transposition =
        cellAt(otherRow, lastMatchingColumn) +
        (row - otherRow - 1) +
        1 +
        (column - lastMatchingColumn - 1);
      setCell(
        row + 1,
        column + 1,
        Math.min(
          cellAt(row, column) + substitutionCost,
          cellAt(row + 1, column) + 1,
          cellAt(row, column + 1) + 1,
          transposition,
        ),
      );
    }
    lastRowForCharacter.set(firstCharacter, row);
  }
  return cellAt(firstLength + 1, secondLength + 1);
}

/**
 * Suggests the candidates nearest to an input string, for "did you mean"
 * hints on unknown keys and invalid enum values.
 *
 * Candidates within `maxDistance` Damerau-Levenshtein edits of the input
 * are returned closest first, with ties broken by plain string order of
 * the candidate so the result is deterministic on every machine. The
 * comparison is case sensitive.
 *
 * @param input - The mistyped key or value.
 * @param candidates - Allowed keys or values to choose from.
 * @param maxDistance - Maximum edit count that still counts as a match.
 * @returns Matching candidates, closest first.
 */
export function suggest(input: string, candidates: readonly string[], maxDistance = 2): string[] {
  const scored = [...new Set(candidates)]
    .map((candidate) => ({
      candidate,
      distance: damerauLevenshtein(input, candidate),
    }))
    .filter((entry) => entry.distance <= maxDistance);
  scored.sort((left, right) => {
    if (left.distance !== right.distance) {
      return left.distance - right.distance;
    }
    return left.candidate < right.candidate ? -1 : 1;
  });
  return scored.map((entry) => entry.candidate);
}
