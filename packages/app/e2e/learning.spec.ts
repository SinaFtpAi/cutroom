import { expect, test } from '@playwright/test';

import { STILL_SHA, installFakeApi, openHarness } from './learning-fixtures.js';

/**
 * Issues, proposals and dashboard base journeys (task P13.09): a seeded
 * fake server answers the frozen routes, then an owner records an issue
 * verdict, flags a player frame, rejects a proposal with a reason, and
 * reads the dashboard cards and weekly groups. A non-owner reads the
 * proposal card without a decision form. The API is intercepted at the
 * network layer because the P13 server routes still answer the narrow
 * row shapes (open question in the task report).
 */

test('an owner records an issue verdict and flags a player frame against seeded data', async ({
  page,
}) => {
  const backend = await installFakeApi(page);
  await openHarness(page, 'page=issues&role=owner');
  await expect(page.getByTestId('issue-row')).toHaveCount(1);
  await expect(page.getByTestId('issue-id')).toHaveText('iss-1');
  await expect(page.getByTestId('issue-state')).toHaveText('Regressed');
  await expect(page.getByTestId('issue-near-duplicate')).toContainText('86%');
  await page.getByTestId('issue-verdict-select-iss-1').selectOption('fix');
  await page.getByTestId('issue-note-iss-1').fill('Matte fix is in.');
  await page.getByTestId('issue-verdict-submit-iss-1').click();
  await expect(page.getByTestId('issue-saved-iss-1')).toHaveText('Verdict recorded.');
  await expect(page.getByTestId('issue-state')).toHaveText('Fix');
  expect(backend.issueVerdicts).toEqual([{ verdict: 'fix', note: 'Matte fix is in.' }]);

  await openHarness(page, 'page=flag&role=owner');
  await page.getByTestId('flag-problem-open').click();
  await page.getByTestId('flag-problem-kind').selectOption('missing');
  await page.getByTestId('flag-problem-text').fill('The card is missing.');
  await page.getByTestId('flag-problem-submit').click();
  await expect(page.getByTestId('flag-problem-saved')).toHaveText(
    'Flag saved. The issue loop has it.',
  );
  expect(backend.flagBodies).toEqual([
    {
      source: 'person',
      kind: 'missing',
      text: 'The card is missing.',
      edit: 'edit-1',
      frame: 120,
      data: { page: 'captions', stillMedia: STILL_SHA },
    },
  ]);
});

test('an owner rejects a proposal with a reason while a non-owner reads it read-only', async ({
  page,
}) => {
  const backend = await installFakeApi(page);
  await openHarness(page, 'page=proposals&role=approver');
  await expect(page.getByTestId('proposal-card')).toHaveCount(1);
  await expect(page.getByTestId('proposals-owner-hint')).toBeVisible();
  await expect(page.getByTestId('proposal-decision-form-p-1')).toHaveCount(0);

  await openHarness(page, 'page=proposals&role=owner');
  await expect(page.getByTestId('proposal-replay')).toBeVisible();
  await page.getByTestId('proposal-note-p-1').fill('Not this series.');
  await page.getByTestId('proposal-reject-p-1').click();
  await expect(page.getByTestId('proposal-status-p-1')).toHaveText('Proposal rejected.');
  expect(backend.proposalDecisions).toEqual([{ decision: 'rejected', note: 'Not this series.' }]);
});

test('the dashboard shows the seeded cards, weekly group, stations and per-reel accounts', async ({
  page,
}) => {
  await installFakeApi(page);
  await openHarness(page, 'page=dashboard&role=owner');
  await expect(page.getByTestId('metric-card')).toHaveCount(10);
  await expect(
    page.getByTestId('metric-card').filter({ hasText: 'Approver minutes per edit' }),
  ).toContainText('3 min');
  await expect(page.getByTestId('metric-group')).toContainText('Launch series / Demo reel');
  await expect(page.getByTestId('metric-bucket')).toHaveAttribute('data-week', '2026-12-07');
  await expect(page.getByTestId('metric-station')).toContainText('Captions');
  await expect(page.getByTestId('metric-agent-account')).toHaveText('main: 12 runs, 120 tokens');
  await expect(page.getByTestId('metric-edit-agent-account')).toHaveCount(2);
  await expect(page.getByTestId('metric-edit-agent-account').first()).toHaveText(
    'main: 2 runs, 24 tokens',
  );
  await expect(page.getByTestId('metric-bucket-agent-account')).toHaveText(
    'main: 12 runs, 120 tokens',
  );
});
