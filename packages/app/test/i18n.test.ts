import { describe, expect, it } from 'vitest';

import {
  APP_LANGUAGES,
  catalogues,
  findMissingKeys,
  formatDate,
  formatNumber,
  languageDirection,
  languageLocale,
  resolveLanguage,
  translate,
} from '../src/i18n/messages.js';

/**
 * Message catalogue and language rules for the app shell (task P10.01):
 * every string goes through the `en` and `fa` catalogues, a key missing
 * in either fails CI here, and direction, digits and dates follow the
 * user's language.
 */
describe('message catalogues', () => {
  it('ships English and Persian', () => {
    expect(APP_LANGUAGES).toEqual(['en', 'fa']);
  });

  it('has no key missing in either catalogue', () => {
    expect(findMissingKeys(catalogues.en, catalogues.fa)).toEqual([]);
    expect(findMissingKeys(catalogues.fa, catalogues.en)).toEqual([]);
  });

  it('reports a deliberately missing key on both sides', () => {
    expect(findMissingKeys({ only: 'x' }, {})).toEqual(['only']);
    expect(findMissingKeys({}, { only: 'x' })).toEqual(['only']);
  });

  it('translates a key in both languages, with no dash characters', () => {
    const english = translate('en', 'inbox.emptyTitle');
    const persian = translate('fa', 'inbox.emptyTitle');
    expect(english).toBe('Your inbox is empty.');
    expect(persian).not.toBe(english);
    expect(english).not.toMatch(/[—–]/u);
    expect(persian).not.toMatch(/[—–]/u);
  });

  it('gives every failure kind a distinct message and hint in both languages', () => {
    const pairs = [
      ['auth.failed.message', 'auth.failed.hint'],
      ['error.network.message', 'error.network.hint'],
      ['error.unreadable.message', 'error.unreadable.hint'],
      ['error.malformed.message', 'error.malformed.hint'],
      ['error.noResult.message', 'error.noResult.hint'],
      ['error.invalidTheme.message', 'error.invalidTheme.hint'],
      ['error.requestFailed.message', 'error.requestFailed.hint'],
    ] as const;
    for (const [messageKey, hintKey] of pairs) {
      expect(translate('en', messageKey), messageKey).not.toBe(translate('en', hintKey));
      expect(translate('fa', messageKey), messageKey).not.toBe(translate('fa', hintKey));
      expect(translate('fa', messageKey), messageKey).not.toBe(translate('en', messageKey));
      expect(translate('fa', hintKey), hintKey).not.toBe(translate('en', hintKey));
    }
  });

  it('covers every shell string in Persian', () => {
    const requiredKeys = [
      'app.title',
      'auth.signInTitle',
      'auth.email',
      'auth.password',
      'auth.submit',
      'auth.signOut',
      'inbox.emptyTitle',
      'inbox.emptyBody',
      'inbox.title',
      'auth.failed.message',
      'auth.failed.hint',
      'auth.signOutFailedTitle',
      'inbox.failedTitle',
      'instance.failedTitle',
      'error.network.message',
      'error.network.hint',
      'error.unreadable.message',
      'error.unreadable.hint',
      'error.malformed.message',
      'error.malformed.hint',
      'error.noResult.message',
      'error.noResult.hint',
      'error.invalidTheme.message',
      'error.invalidTheme.hint',
      'error.requestFailed.message',
      'error.requestFailed.hint',
      'connection.connected',
      'connection.reconnecting',
      'connection.offline',
      'common.loading',
      'common.retry',
      'language.en',
      'language.fa',
    ] as const;
    for (const key of requiredKeys) {
      expect(translate('fa', key), `fa catalogue has ${key}`).not.toBe(key);
      expect(translate('en', key), `en catalogue has ${key}`).not.toBe(key);
    }
  });
});

describe('P10.02 page strings', () => {
  it('covers the inbox, project, edit and upload strings in both languages, with no dashes', () => {
    const requiredKeys = [
      'nav.inbox',
      'nav.projects',
      'nav.newEdit',
      'common.minute',
      'common.minutes',
      'common.hour',
      'common.hours',
      'inbox.reviewEstimate',
      'inbox.waiting',
      'inbox.deadline',
      'inbox.openEdit',
      'projects.title',
      'projects.emptyTitle',
      'projects.newTitle',
      'projects.name',
      'projects.priority',
      'projects.create',
      'projects.membersTitle',
      'projects.editsTitle',
      'projects.deadline',
      'projects.noDeadline',
      'projects.overdue',
      'projects.editTitle',
      'projects.save',
      'projects.ownerOnlyHint',
      'projects.addMemberTitle',
      'projects.memberUserId',
      'projects.memberRole',
      'projects.addMember',
      'projects.yourRole',
      'projects.priorityUrgent',
      'projects.priorityHigh',
      'projects.priorityNormal',
      'projects.priorityLow',
      'projects.roleOwner',
      'projects.roleApprover',
      'projects.roleOperator',
      'projects.roleViewer',
      'projects.nameRequired',
      'projects.memberRequired',
      'projects.loadFailedTitle',
      'edits.newTitle',
      'edits.fieldTitle',
      'edits.project',
      'edits.format',
      'edits.deadline',
      'edits.create',
      'edits.stationsTitle',
      'edits.queuePosition',
      'edits.eta',
      'edits.uploadButton',
      'edits.loadFailedTitle',
      'edits.titleRequired',
      'edits.projectRequired',
      'edits.formatRequired',
      'edits.stateIntake',
      'edits.stateInLine',
      'edits.stateDone',
      'edits.stateArchived',
      'edits.kindReel',
      'edits.kindStory',
      'edits.kindYoutube',
      'station.nameScript',
      'station.nameTakes',
      'station.nameRoughCut',
      'station.nameLook',
      'station.nameCaptions',
      'station.nameGraphicsSound',
      'station.nameFinal',
      'station.stateQueued',
      'station.stateDrafting',
      'station.stateRendering',
      'station.stateChecking',
      'station.stateAwaitingApproval',
      'station.stateApproved',
      'station.stateChangesRequested',
      'station.stateRevising',
      'upload.title',
      'upload.chooseFile',
      'upload.start',
      'upload.pause',
      'upload.resume',
      'upload.uploading',
      'upload.paused',
      'upload.done',
      'upload.openEdit',
      'upload.interruptedHint',
    ] as const;
    for (const key of requiredKeys) {
      expect(translate('fa', key), `fa catalogue has ${key}`).not.toBe(key);
      expect(translate('en', key), `en catalogue has ${key}`).not.toBe(key);
      expect(translate('fa', key), `fa ${key}`).not.toMatch(/[—–]/u);
      expect(translate('en', key), `en ${key}`).not.toMatch(/[—–]/u);
    }
  });
});

describe('language direction, locale, digits and dates', () => {
  it('is left-to-right for English and right-to-left for Persian', () => {
    expect(languageDirection('en')).toBe('ltr');
    expect(languageDirection('fa')).toBe('rtl');
  });

  it('maps each language to its locale', () => {
    expect(languageLocale('en')).toBe('en-US');
    expect(languageLocale('fa')).toBe('fa-IR');
  });

  it('formats numbers with Persian digits in Persian', () => {
    expect(formatNumber(1400, 'fa')).toContain('۱۴۰۰');
    expect(formatNumber(1400, 'en')).toContain('1,400');
  });

  it('formats a date in the language', () => {
    const date = new Date('2026-12-14T00:00:00.000Z');
    expect(formatDate(date, 'en')).not.toBe(formatDate(date, 'fa'));
    // Persian uses Persian digits (and the Persian calendar).
    expect(formatDate(date, 'fa')).toMatch(/[۰-۹]/u);
  });
});

describe('resolveLanguage', () => {
  it('prefers a valid user choice over the instance default', () => {
    expect(resolveLanguage('fa', 'en')).toBe('fa');
    expect(resolveLanguage('en', 'fa')).toBe('en');
  });

  it('falls back to the instance default, then English', () => {
    expect(resolveLanguage(undefined, 'fa')).toBe('fa');
    expect(resolveLanguage('de', 'fa')).toBe('fa');
    expect(resolveLanguage(undefined, undefined)).toBe('en');
    expect(resolveLanguage('de', 'de')).toBe('en');
  });
});
