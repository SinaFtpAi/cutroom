import { CutwrightError, finding, frameToSeconds, secondsToFrame, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { EDGE_LEAD_SECONDS, EDGE_OUT_GUARD_SECONDS } from '@cutwright/media';

import type {
  TightenGapRange,
  TightenPlan,
  TightenPlanInput,
  TightenSegmentInput,
  TightenedAction,
  TightenedGap,
  TightenedPiece,
  TightenedSegmentRow,
  TightenedShotRow,
  TightenedWord,
} from './tighten-types.js';

/**
 * Builds a registered error for one tighten failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
export function tightenFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Rounds a seconds value to microseconds so documents stay
 * byte-stable for identical inputs (constitution C3).
 *
 * @param seconds - Seconds to round.
 * @returns The rounded seconds.
 */
export function roundSeconds(seconds: number): number {
  return Number(seconds.toFixed(6));
}

/**
 * Converts seconds to a whole frame count at the timeline rate.
 *
 * @param seconds - Seconds to convert.
 * @param rate - Timeline frame rate.
 * @param rounding - How a fractional frame rounds.
 * @returns The frame count as a plain number.
 */
export function frameOfSeconds(
  seconds: number,
  rate: Rate,
  rounding: 'floor' | 'ceil' | 'nearest',
): number {
  return Number(secondsToFrame(seconds, rate, rounding));
}

/**
 * Validates one planner gap range from a direct caller.
 *
 * @param range - Range to check.
 * @param label - Range name for messages, such as `gapFrames`.
 * @throws {CutwrightError} `CR-E3003` for a non-integer, negative or
 *   inverted range.
 */
export function assertGapRange(range: TightenGapRange, label: string): void {
  if (
    !Number.isInteger(range.minFrames) ||
    !Number.isInteger(range.maxFrames) ||
    range.minFrames < 0 ||
    range.maxFrames < range.minFrames
  ) {
    throw tightenFailure(
      'CR-E3003',
      `Tighten ${label} range ${String(range.minFrames)} to ${String(range.maxFrames)} frames is invalid.`,
      `Set ${label} to a whole [min, max] frame pair with min at or below max.`,
      {
        field: label,
        minFrames: range.minFrames,
        maxFrames: range.maxFrames,
        reason: 'gap-range-invalid',
      },
    );
  }
}

/**
 * Resolves the tempo factor of one segment: its own factor wins,
 * then the setup default for setup segments, else 1.
 *
 * @param segment - Segment to resolve.
 * @param setupAtempo - Setup default factor from the params.
 * @returns The factor the segment's pieces run at.
 */
export function segmentTempo(segment: TightenSegmentInput, setupAtempo: number): number {
  return segment.atempo ?? (segment.setup === true ? setupAtempo : 1);
}

/**
 * Maps an input-frame offset inside one piece onto output frames:
 * identity at tempo 1, and a proportional (nearest) scale under
 * atempo, so speech boundaries land on deterministic frames.
 *
 * @param offsetFrames - Offset from the piece input start.
 * @param pieceInFrames - Piece input length in frames.
 * @param pieceOutFrames - Piece output length in frames.
 * @returns The output offset in frames.
 */
export function mapPieceOffset(
  offsetFrames: number,
  pieceInFrames: number,
  pieceOutFrames: number,
): number {
  if (pieceInFrames <= 0) {
    return 0;
  }
  return Math.round((offsetFrames * pieceOutFrames) / pieceInFrames);
}

/**
 * Plans the tightening of one assembled reel (task P4.04). Pure: no
 * file or process access, so the gap, membership and tempo rules are
 * pinned by unit tests. Each segment keeps only its measured speech
 * pieces, expanded into the real silence around them by the shares
 * of the chosen gap (the range minimum) on each side; a silence
 * top-up piece makes the realised gap exact whenever real silence
 * runs short (segment edges, tempo pieces, which carry no expansion
 * so their gaps stay exact). Words join the segment their shrunk
 * speech (the ASR interval intersected with measured speech) falls
 * in; a word whose ASR span sits over pure silence keeps its ASR
 * interval clamped to its midpoint segment, so no word inside a
 * segment is ever dropped.
 *
 * @param input - Segments, reel-mapped words, speech spans and ranges.
 * @returns The renderable actions, placed pieces, retimed words and rows.
 * @throws {CutwrightError} `CR-E3003` for an invalid range, segment
 *   span or tempo, overlapping segments, a segment without measured
 *   speech, or a realised gap the construction failed to keep in range.
 */
export function planTightenedReel(input: TightenPlanInput): TightenPlan {
  const { rate } = input;
  const gapRange = input.gapFrames;
  const chapterRange = input.chapterGapFrames ?? input.gapFrames;
  assertGapRange(gapRange, 'gapFrames');
  assertGapRange(chapterRange, 'chapterGapFrames');
  const setupAtempo = input.setupAtempo ?? 1;
  if (!Number.isFinite(setupAtempo) || setupAtempo <= 0) {
    throw tightenFailure(
      'CR-E3003',
      `Tighten setup tempo ${String(setupAtempo)} is not a positive factor.`,
      'Set setupAtempo to a positive tempo factor such as 1.25.',
      { field: 'setupAtempo', value: setupAtempo, reason: 'tempo-invalid' },
    );
  }
  const leadFrames = frameOfSeconds(input.edgeLeadSeconds ?? EDGE_LEAD_SECONDS, rate, 'nearest');
  const tailFrames = frameOfSeconds(
    input.edgeTailSeconds ?? EDGE_OUT_GUARD_SECONDS,
    rate,
    'nearest',
  );
  if (input.segments.length === 0) {
    throw tightenFailure(
      'CR-E3003',
      'Tighten has no segments to plan.',
      'Wire the measured timeline with at least one named segment, then run again.',
      { reason: 'segments-empty' },
    );
  }
  // Segment spans must be whole, ordered and non-overlapping: the
  // assembled reel is one straight timeline, so a surprise here is a
  // wiring bug the planner refuses instead of guessing around.
  let previousEndFrame = -1;
  for (const segment of input.segments) {
    if (
      !Number.isInteger(segment.reelStartFrame) ||
      !Number.isInteger(segment.reelEndFrame) ||
      segment.reelStartFrame < 0 ||
      segment.reelEndFrame <= segment.reelStartFrame ||
      segment.reelStartFrame < previousEndFrame
    ) {
      throw tightenFailure(
        'CR-E3003',
        `Segment "${segment.id}" has an invalid or overlapping reel span (frames ${String(segment.reelStartFrame)} to ${String(segment.reelEndFrame)}).`,
        'Pass segments in reel order with whole, non-overlapping frame spans.',
        {
          segment: segment.id,
          reelStartFrame: segment.reelStartFrame,
          reelEndFrame: segment.reelEndFrame,
          reason: 'segment-span-invalid',
        },
      );
    }
    previousEndFrame = segment.reelEndFrame;
    const tempo = segmentTempo(segment, setupAtempo);
    if (!Number.isFinite(tempo) || tempo <= 0) {
      throw tightenFailure(
        'CR-E3003',
        `Segment "${segment.id}" has an invalid tempo factor ${String(tempo)}.`,
        'Set the segment atempo to a positive tempo factor such as 1.25.',
        { segment: segment.id, value: tempo, reason: 'tempo-invalid' },
      );
    }
  }

  // Speech pieces per segment: the measured spans intersected with
  // the segment, frame-quantized outward (floor in, ceil out) so a
  // speech onset never falls outside its piece, then merged.
  interface SpeechPiece {
    segment: TightenSegmentInput;
    speechInFrame: number;
    speechOutFrame: number;
    tempo: number;
  }
  const speechPieces: SpeechPiece[] = [];
  for (const segment of input.segments) {
    const tempo = segmentTempo(segment, setupAtempo);
    const pieces: { start: number; end: number }[] = [];
    const segmentStartSeconds = frameToSeconds(toFrame(segment.reelStartFrame), rate);
    const segmentEndSeconds = frameToSeconds(toFrame(segment.reelEndFrame), rate);
    for (const span of input.speechSpans) {
      if (span.endSeconds <= segmentStartSeconds || span.startSeconds >= segmentEndSeconds) {
        continue;
      }
      const startFrame = Math.max(
        segment.reelStartFrame,
        frameOfSeconds(span.startSeconds, rate, 'floor'),
      );
      const endFrame = Math.min(
        segment.reelEndFrame,
        frameOfSeconds(span.endSeconds, rate, 'ceil'),
      );
      if (endFrame > startFrame) {
        pieces.push({ start: startFrame, end: endFrame });
      }
    }
    pieces.sort((first, second) => first.start - second.start);
    const merged: { start: number; end: number }[] = [];
    for (const piece of pieces) {
      const last = merged.at(-1);
      if (last !== undefined && piece.start <= last.end) {
        last.end = Math.max(last.end, piece.end);
      } else {
        merged.push({ ...piece });
      }
    }
    if (merged.length === 0) {
      throw tightenFailure(
        'CR-E3003',
        `Segment "${segment.id}" holds no measured speech on the assembled reel, so it cannot be tightened around any word.`,
        'Check the segment span against the measured silences, or trim the silent segment out of the edit.',
        { segment: segment.id, reason: 'segment-no-speech' },
      );
    }
    for (const piece of merged) {
      speechPieces.push({
        segment,
        speechInFrame: piece.start,
        speechOutFrame: piece.end,
        tempo,
      });
    }
  }

  // Chosen gaps: the range minimum at every join. The first segment
  // keeps the edge lead before its speech; the last keeps the edge
  // tail after it. Shares split each inter-piece gap in half (the
  // earlier piece keeps the smaller half) so the real silence around
  // speech is preserved whenever enough of it exists.
  const gapKinds: TightenedGap['kind'][] = [];
  const chosenGaps: number[] = [];
  const leftShares: number[] = [];
  const rightShares: number[] = [];
  for (let index = 0; index < speechPieces.length; index += 1) {
    const piece = speechPieces[index];
    if (piece === undefined) {
      continue;
    }
    if (index === 0) {
      leftShares.push(leadFrames);
      rightShares.push(0);
      continue;
    }
    const previous = speechPieces[index - 1];
    const isChapter =
      previous !== undefined &&
      previous.segment.id !== piece.segment.id &&
      piece.segment.chapterBreakBefore === true;
    const kind: TightenedGap['kind'] =
      previous?.segment.id === piece.segment.id ? 'internal' : isChapter ? 'chapter' : 'act';
    const chosen = isChapter ? chapterRange.minFrames : gapRange.minFrames;
    gapKinds.push(kind);
    chosenGaps.push(chosen);
    const previousRightShare = Math.floor(chosen / 2);
    rightShares[index - 1] = previousRightShare;
    leftShares.push(chosen - previousRightShare);
  }
  const lastIndex = speechPieces.length - 1;
  if (lastIndex >= 0) {
    rightShares[lastIndex] = tailFrames;
  }

  // Sequential placement: expand each non-tempo piece into its real
  // silence shares, then top up with generated silence so the gap
  // before its speech is exactly the chosen length. Tempo pieces
  // carry no expansion (their shares would scale unevenly), so their
  // gaps are pure top-up and stay exact.
  const actions: TightenedAction[] = [];
  const pieces: TightenedPiece[] = [];
  const gaps: TightenedGap[] = [];
  let cursorFrames = 0;
  let previousSpeechEndOut = 0;
  for (let index = 0; index < speechPieces.length; index += 1) {
    const piece = speechPieces[index];
    if (piece === undefined) {
      continue;
    }
    const previousPiece = index > 0 ? speechPieces[index - 1] : undefined;
    const nextPiece = speechPieces[index + 1];
    const leftShare = leftShares[index] ?? 0;
    const rightShare = rightShares[index] ?? 0;
    let inFrame = piece.speechInFrame;
    let outFrame = piece.speechOutFrame;
    if (piece.tempo === 1) {
      const leftFloor = previousPiece?.speechOutFrame ?? piece.segment.reelStartFrame;
      inFrame = Math.max(piece.segment.reelStartFrame, leftFloor, piece.speechInFrame - leftShare);
      const rightCeil = nextPiece?.speechInFrame ?? piece.segment.reelEndFrame;
      outFrame = Math.min(piece.segment.reelEndFrame, rightCeil, piece.speechOutFrame + rightShare);
    }
    const inFrames = outFrame - inFrame;
    const outFrames =
      piece.tempo === 1 ? inFrames : Math.max(1, Math.floor(inFrames / piece.tempo));
    const speechInOffset = piece.speechInFrame - inFrame;
    const speechOutOffset = piece.speechOutFrame - inFrame;
    const speechStartOutBeforeTopUp =
      cursorFrames + mapPieceOffset(speechInOffset, inFrames, outFrames);
    let topUpFrames = 0;
    if (index === 0) {
      // Head lead: whatever real silence the first expansion could
      // not keep (speech hard against the reel head) is topped up.
      const realisedLead = speechStartOutBeforeTopUp - cursorFrames;
      topUpFrames = Math.max(0, leadFrames - realisedLead);
    } else {
      const chosenGap = chosenGaps[index - 1] ?? gapRange.minFrames;
      const realisedGap = speechStartOutBeforeTopUp - previousSpeechEndOut;
      topUpFrames = chosenGap - realisedGap;
      if (topUpFrames < 0) {
        throw tightenFailure(
          'CR-E3003',
          `Tightened gap before segment "${piece.segment.id}" speech would exceed the chosen ${String(chosenGap)} frames.`,
          'Report this internal gap overflow with the segment spans so the shares can be rebalanced.',
          { segment: piece.segment.id, chosenGap, realisedGap, reason: 'gap-overflow' },
        );
      }
    }
    if (topUpFrames > 0) {
      actions.push({ kind: 'silence', segmentId: piece.segment.id, frames: topUpFrames });
      cursorFrames += topUpFrames;
    }
    const outStartFrame = cursorFrames;
    const speechOutStartFrame = outStartFrame + mapPieceOffset(speechInOffset, inFrames, outFrames);
    const speechOutEndFrame = outStartFrame + mapPieceOffset(speechOutOffset, inFrames, outFrames);
    if (index > 0 && previousPiece !== undefined) {
      const gap: TightenedGap = {
        fromSegmentId: previousPiece.segment.id,
        toSegmentId: piece.segment.id,
        frames: speechOutStartFrame - previousSpeechEndOut,
        kind: gapKinds[index - 1] ?? 'act',
      };
      const range = gap.kind === 'chapter' ? chapterRange : gapRange;
      if (gap.frames < range.minFrames || gap.frames > range.maxFrames) {
        throw tightenFailure(
          'CR-E3003',
          `Tightened ${gap.kind} gap of ${String(gap.frames)} frames before segment "${piece.segment.id}" falls outside its preset range ${String(range.minFrames)} to ${String(range.maxFrames)} frames.`,
          'Adjust the preset gap range or the segment spans so the realised gap can sit inside it.',
          { segment: piece.segment.id, gap, reason: 'gap-out-of-range' },
        );
      }
      gaps.push(gap);
    }
    actions.push({
      kind: 'audio',
      segmentId: piece.segment.id,
      inFrame,
      outFrame,
      outFrames,
      tempo: piece.tempo,
    });
    cursorFrames = outStartFrame + outFrames;
    previousSpeechEndOut = speechOutEndFrame;
    pieces.push({
      segmentId: piece.segment.id,
      inFrame,
      outFrame,
      speechInFrame: piece.speechInFrame,
      speechOutFrame: piece.speechOutFrame,
      outStartFrame,
      outEndFrame: outStartFrame + outFrames,
      speechOutStartFrame,
      speechOutEndFrame,
      tempo: piece.tempo,
    });
  }
  // Tail: a tempo piece kept no real tail silence, so the guard is
  // generated; a tempo-1 piece already carries its real share (a
  // short share at the reel end is topped up the same way).
  const lastPiece = pieces.at(-1);
  if (lastPiece !== undefined) {
    const realisedTail = lastPiece.outEndFrame - lastPiece.speechOutEndFrame;
    const tailTopUp = tailFrames - realisedTail;
    if (tailTopUp > 0) {
      actions.push({ kind: 'silence', segmentId: lastPiece.segmentId, frames: tailTopUp });
      cursorFrames += tailTopUp;
    }
  }
  const totalFrames = cursorFrames;

  // Frame mapping for points that fall outside every kept piece
  // (fallback words over removed silence, declared shots): piecewise
  // through the owning piece, clamped at the neighbouring speech
  // edges so the mapping never runs backwards.
  const mapOutputFrame = (frame: number, segmentId: string): number => {
    const segmentPieces = pieces.filter((piece) => piece.segmentId === segmentId);
    const first = segmentPieces[0];
    if (first === undefined) {
      return segmentPieces.length === 0 ? frame : 0;
    }
    for (const piece of segmentPieces) {
      if (frame >= piece.inFrame && frame < piece.outFrame) {
        return (
          piece.outStartFrame +
          mapPieceOffset(
            frame - piece.inFrame,
            piece.outFrame - piece.inFrame,
            piece.outEndFrame - piece.outStartFrame,
          )
        );
      }
    }
    if (frame < first.inFrame) {
      const mapped =
        first.outStartFrame +
        mapPieceOffset(
          frame - first.inFrame,
          first.outFrame - first.inFrame,
          first.outEndFrame - first.outStartFrame,
        );
      return Math.max(first.outStartFrame, Math.min(mapped, first.speechOutStartFrame));
    }
    for (let index = 1; index < segmentPieces.length; index += 1) {
      const piece = segmentPieces[index];
      const previous = segmentPieces[index - 1];
      if (piece === undefined || previous === undefined) {
        continue;
      }
      if (frame >= previous.outFrame && frame < piece.inFrame) {
        const mapped =
          previous.outStartFrame +
          mapPieceOffset(
            frame - previous.inFrame,
            previous.outFrame - previous.inFrame,
            previous.outEndFrame - previous.outStartFrame,
          );
        return Math.max(previous.speechOutEndFrame, Math.min(mapped, piece.speechOutStartFrame));
      }
    }
    const last = segmentPieces.at(-1);
    if (last !== undefined && frame >= last.outFrame) {
      const mapped =
        last.outStartFrame +
        mapPieceOffset(
          frame - last.inFrame,
          last.outFrame - last.inFrame,
          last.outEndFrame - last.outStartFrame,
        );
      // Clamp to the last piece end as the before-first branch clamps
      // to its speech start and the between-pieces branch clamps on
      // both sides: a fallback word over the trailing silence must
      // never extrapolate past the segment (and total) output end.
      return Math.min(last.outEndFrame, Math.max(mapped, last.speechOutEndFrame));
    }
    return first.speechOutStartFrame;
  };

  const segmentAtSeconds = (seconds: number): TightenSegmentInput | undefined => {
    for (const segment of input.segments) {
      const startSeconds = frameToSeconds(toFrame(segment.reelStartFrame), rate);
      const endSeconds = frameToSeconds(toFrame(segment.reelEndFrame), rate);
      if (seconds >= startSeconds && seconds < endSeconds) {
        return segment;
      }
    }
    return undefined;
  };

  // Words: membership by shrunk times. A word whose ASR span holds
  // measured speech joins the segment holding its first shrunk
  // frame; a word over pure silence falls back to its midpoint
  // segment with the ASR interval clamped inside it. Either way a
  // word inside a segment survives exactly once.
  interface PlacedWord extends TightenedWord {
    order: number;
  }
  const placedWords: PlacedWord[] = [];
  input.words.forEach((word, order) => {
    if (
      !Number.isFinite(word.startSeconds) ||
      !Number.isFinite(word.endSeconds) ||
      word.startSeconds < 0 ||
      word.endSeconds < word.startSeconds
    ) {
      throw tightenFailure(
        'CR-E3003',
        `Word "${word.text}" has invalid reel times ${String(word.startSeconds)} to ${String(word.endSeconds)} seconds.`,
        'Pass aligned words with a start at or after zero and an end at or after the start.',
        { word: word.text, reason: 'word-times-invalid' },
      );
    }
    const shrunk: { start: number; end: number }[] = [];
    for (const span of input.speechSpans) {
      const start = Math.max(word.startSeconds, span.startSeconds);
      const end = Math.min(word.endSeconds, span.endSeconds);
      if (end > start) {
        shrunk.push({ start, end });
      }
    }
    let host: TightenSegmentInput | undefined;
    let startSeconds: number;
    let endSeconds: number;
    if (shrunk.length > 0) {
      const firstShrunk = shrunk[0];
      startSeconds = firstShrunk?.start ?? word.startSeconds;
      endSeconds = shrunk.at(-1)?.end ?? word.endSeconds;
      host = segmentAtSeconds(startSeconds);
    } else {
      host = segmentAtSeconds((word.startSeconds + word.endSeconds) / 2);
      if (host !== undefined) {
        const segmentStartSeconds = frameToSeconds(toFrame(host.reelStartFrame), rate);
        const segmentEndSeconds = frameToSeconds(toFrame(host.reelEndFrame), rate);
        startSeconds = Math.max(word.startSeconds, segmentStartSeconds);
        endSeconds = Math.min(word.endSeconds, segmentEndSeconds);
      } else {
        startSeconds = word.startSeconds;
        endSeconds = word.endSeconds;
      }
    }
    if (host === undefined) {
      // Outside every segment span: the word was trimmed away with
      // its source material, so it is not part of the reel at all.
      return;
    }
    const startFrame = frameOfSeconds(startSeconds, rate, 'floor');
    const endFrame = Math.max(startFrame, frameOfSeconds(endSeconds, rate, 'ceil'));
    const outStartFrame = mapOutputFrame(startFrame, host.id);
    const outEndFrame = Math.max(outStartFrame, mapOutputFrame(endFrame, host.id));
    placedWords.push({
      text: word.text,
      startSeconds: roundSeconds(frameToSeconds(toFrame(outStartFrame), rate)),
      endSeconds: roundSeconds(frameToSeconds(toFrame(outEndFrame), rate)),
      seg: host.id,
      src: roundSeconds(word.srcSeconds),
      order,
    });
  });
  placedWords.sort((first, second) =>
    first.startSeconds === second.startSeconds
      ? first.order - second.order
      : first.startSeconds - second.startSeconds,
  );
  const wordsOut: TightenedWord[] = placedWords.map((word) => ({
    text: word.text,
    startSeconds: word.startSeconds,
    endSeconds: word.endSeconds,
    seg: word.seg,
    src: word.src,
  }));

  // Segment rows: spans tile the output from the first action of
  // each segment (its lead top-up included) to the next segment.
  const firstActionFrameBySegment = new Map<string, number>();
  {
    let actionCursor = 0;
    for (const action of actions) {
      if (!firstActionFrameBySegment.has(action.segmentId)) {
        firstActionFrameBySegment.set(action.segmentId, actionCursor);
      }
      actionCursor +=
        action.kind === 'silence'
          ? action.frames
          : action.tempo === 1
            ? action.outFrame - action.inFrame
            : Math.max(1, Math.floor((action.outFrame - action.inFrame) / action.tempo));
    }
  }
  const segmentRows: TightenedSegmentRow[] = input.segments.map((segment, segmentIndex) => {
    const nextSegment = input.segments[segmentIndex + 1];
    const f0 = firstActionFrameBySegment.get(segment.id) ?? 0;
    const f1 =
      nextSegment === undefined
        ? totalFrames
        : (firstActionFrameBySegment.get(nextSegment.id) ?? totalFrames);
    const segmentPieces = pieces.filter((piece) => piece.segmentId === segment.id);
    const lastSpeechEnd = segmentPieces.at(-1)?.speechOutEndFrame ?? f0;
    const nextFirstSpeech =
      nextSegment === undefined
        ? undefined
        : pieces.find((piece) => piece.segmentId === nextSegment.id)?.speechOutStartFrame;
    const gap =
      nextSegment === undefined || nextFirstSpeech === undefined
        ? null
        : nextFirstSpeech - lastSpeechEnd;
    const declaredShots = [...(segment.shots ?? [])].sort(
      (first, second) => first.startFrame - second.startFrame,
    );
    const mappedShots: TightenedShotRow[] = [];
    for (const shot of declaredShots) {
      const reelFrame = segment.reelStartFrame + (shot.startFrame - segment.srcStartFrame);
      if (reelFrame < segment.reelStartFrame || reelFrame > segment.reelEndFrame) {
        continue;
      }
      const shotF0 = Math.max(f0, Math.min(mapOutputFrame(reelFrame, segment.id), f1));
      mappedShots.push({
        f0: shotF0,
        f1,
        layout: shot.layout ?? null,
        zoom: shot.zoom ?? null,
      });
    }
    const tiledShots: TightenedShotRow[] = [];
    for (const [shotIndex, shot] of mappedShots.entries()) {
      const nextShot = mappedShots[shotIndex + 1];
      const row = { ...shot, f1: nextShot === undefined ? f1 : Math.max(shot.f0, nextShot.f0) };
      if (row.f1 > row.f0 || (tiledShots.length === 0 && row.f1 >= row.f0)) {
        if (tiledShots.length === 0 || row.f0 > (tiledShots.at(-1)?.f0 ?? -1)) {
          tiledShots.push(row);
        }
      }
    }
    if (tiledShots.length === 0) {
      tiledShots.push({ f0, f1, layout: null, zoom: null });
    } else {
      const firstShot = tiledShots[0];
      if (firstShot !== undefined && firstShot.f0 > f0) {
        tiledShots[0] = { ...firstShot, f0 };
      }
    }
    return {
      id: segment.id,
      f0,
      f1,
      src_in: roundSeconds(segment.srcInSeconds),
      src_out: roundSeconds(segment.srcOutSeconds),
      speech_frames: Math.max(0, lastSpeechEnd - f0),
      gap,
      gap_kind:
        nextSegment === undefined
          ? null
          : nextSegment.chapterBreakBefore === true
            ? 'chapter'
            : 'act',
      atempo: segmentTempo(segment, setupAtempo),
      setup: segment.setup === true,
      shots: tiledShots,
    };
  });

  return {
    actions,
    pieces,
    words: wordsOut,
    segments: segmentRows,
    gaps,
    frames: totalFrames,
    totalSeconds: roundSeconds(frameToSeconds(toFrame(totalFrames), rate)),
  };
}
