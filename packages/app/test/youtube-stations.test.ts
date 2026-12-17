import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { FinalThumbnail, RoughCutChapters, formatChapterTimestamp } from '@cutwright/app';
import type { FinalThumbnailProps, RoughCutChapter, RoughCutChaptersProps } from '@cutwright/app';

/**
 * Tests for the YouTube station additions (task P14.01, feature
 * F-140): the rough-cut station lists the chapters on the timeline
 * and the final station shows the thumbnail. Both render in English
 * and Persian through the message catalogues, with an honest empty
 * state before the assets exist.
 */
describe('RoughCutChapters', () => {
  it('formats chapter timestamps for the description list', () => {
    expect(formatChapterTimestamp(0)).toBe('0:00');
    expect(formatChapterTimestamp(65)).toBe('1:05');
    expect(formatChapterTimestamp(600)).toBe('10:00');
    expect(formatChapterTimestamp(3600)).toBe('1:00:00');
    expect(formatChapterTimestamp(3661.9)).toBe('1:01:01');
    expect(formatChapterTimestamp(-5)).toBe('0:00');
  });

  it('lists chapters with timestamps in English', () => {
    const chapters: RoughCutChapter[] = [
      { title: 'Intro', atSeconds: 0 },
      { title: 'Middle', atSeconds: 60 },
    ];
    const props: RoughCutChaptersProps = { language: 'en', chapters };
    const markup = renderToStaticMarkup(createElement(RoughCutChapters, props));
    expect(markup).toContain('data-testid="rough-cut-chapters"');
    expect(markup).toContain('0:00');
    expect(markup).toContain('Intro');
    expect(markup).toContain('1:00');
    expect(markup).toContain('Middle');
  });

  it('lists chapters in Persian without English headings', () => {
    const markup = renderToStaticMarkup(
      createElement(RoughCutChapters, {
        language: 'fa',
        chapters: [{ title: 'شروع', atSeconds: 0 }],
      }),
    );
    expect(markup).toContain('شروع');
    expect(markup).not.toContain('Chapters');
  });

  it('shows an honest empty state when there are no chapters', () => {
    const markup = renderToStaticMarkup(
      createElement(RoughCutChapters, { language: 'en', chapters: [] }),
    );
    expect(markup).toContain('data-testid="rough-cut-chapters-empty"');
    expect(markup).not.toContain('<ol');
  });
});

describe('FinalThumbnail', () => {
  it('shows the thumbnail image at the final station', () => {
    const props: FinalThumbnailProps = { language: 'en', thumbnailUrl: '/media/thumb.png' };
    const markup = renderToStaticMarkup(createElement(FinalThumbnail, props));
    expect(markup).toContain('data-testid="final-thumbnail"');
    expect(markup).toContain('src="/media/thumb.png"');
    expect(markup).toContain('Video thumbnail');
  });

  it('shows the thumbnail in Persian with Persian alt text', () => {
    const markup = renderToStaticMarkup(
      createElement(FinalThumbnail, {
        language: 'fa',
        thumbnailUrl: '/media/thumb.png',
      }),
    );
    expect(markup).toContain('src="/media/thumb.png"');
    expect(markup).not.toContain('Video thumbnail');
  });

  it('shows an honest empty state when there is no thumbnail yet', () => {
    const markup = renderToStaticMarkup(
      createElement(FinalThumbnail, { language: 'en', thumbnailUrl: undefined }),
    );
    expect(markup).toContain('data-testid="final-thumbnail-empty"');
    expect(markup).not.toContain('<img');
  });
});
