import { expect, test } from '@playwright/test';

import { installFakeApi, openHarness } from './learning-fixtures.js';

/**
 * Owner action journeys for the learning pages (task P13.09): picking a
 * near-duplicate primary issue and recording a duplicate verdict, then
 * approving and asking for a change on a proposal, and the flag button
 * showing server findings when a flag is refused.
 */

test('an owner picks a near-duplicate primary and records a duplicate verdict', async ({
  page,
}) => {
  const backend = await installFakeApi(page, { nearDuplicateTarget: true });
  await openHarness(page, 'page=issues&role=owner');
  await expect(page.getByTestId('issue-row')).toHaveCount(2);
  const row = page.locator('[data-issue-id="iss-1"]');
  await expect(row.getByTestId('issue-id')).toHaveText('iss-1');
  await expect(row.getByTestId('issue-near-duplicate-id')).toHaveText('iss-2');
  await expect(row.getByTestId('issue-near-duplicate-title')).toHaveText(
    'Matte missed in daylight',
  );
  await row.getByTestId('issue-near-duplicate-select').click();
  await expect(row.getByTestId('issue-duplicate-iss-1')).toHaveValue('iss-2');
  await expect(row.getByTestId('issue-verdict-select-iss-1')).toHaveValue('duplicate');
  await row.getByTestId('issue-verdict-submit-iss-1').click();
  await expect(row.getByTestId('issue-state')).toHaveText('Duplicate');
  expect(backend.issueVerdicts).toEqual([{ verdict: 'duplicate', duplicateOf: 'iss-2' }]);
  await expect(row).toContainText('CR-E9601');
  await expect(row).toContainText('14 events');
  await expect(row.getByTestId('issue-still')).toHaveCount(1);
  await expect(row.getByTestId('issue-event')).toHaveCount(1);
  await expect(row.getByTestId('issue-near-duplicate-id')).toHaveText('iss-2');
  await expect(row.getByTestId('issue-seen')).toContainText('First seen');
  await expect(row.getByTestId('issue-edit-link')).toHaveText('edit-1');
});

test('an owner approves a proposal and keeps its replay numbers and evidence', async ({ page }) => {
  const backend = await installFakeApi(page);
  await openHarness(page, 'page=proposals&role=owner');
  await expect(page.getByTestId('proposal-replay')).toBeVisible();
  await page.getByTestId('proposal-approve-p-1').click();
  await expect(page.getByTestId('proposal-status-p-1')).toHaveText(
    'Proposal approved. A new format version is written.',
  );
  await expect(page.getByTestId('proposal-state')).toHaveText('Approved');
  await expect(page.getByTestId('proposal-version-p-1')).toContainText('Format version fv-2');
  await expect(page.getByTestId('proposal-replay')).toBeVisible();
  await expect(page.getByTestId('proposal-evidence-id')).toHaveCount(3);
  await expect(page.getByTestId('proposal-change')).toContainText('Highlight numbers in red');
  expect(backend.proposalDecisions).toEqual([{ decision: 'approved' }]);
});

test('an owner asks for a change on a proposal with a reason', async ({ page }) => {
  const backend = await installFakeApi(page);
  await openHarness(page, 'page=proposals&role=owner');
  await page.getByTestId('proposal-note-p-1').fill('Tighten the rule.');
  await page.getByTestId('proposal-ask-p-1').click();
  await expect(page.getByTestId('proposal-status-p-1')).toHaveText(
    'The learning agent will revise this proposal.',
  );
  await expect(page.getByTestId('proposal-state')).toHaveText('Changes requested');
  await expect(page.getByTestId('proposal-decided-note-p-1')).toHaveText('Tighten the rule.');
  await expect(page.getByTestId('proposal-replay')).toBeVisible();
  expect(backend.proposalDecisions).toEqual([{ decision: 'changes', note: 'Tighten the rule.' }]);
});

test('an owner rejects a draft proposal and the rejected card hides the blocker box', async ({
  page,
}) => {
  const backend = await installFakeApi(page, { draftProposal: true });
  await openHarness(page, 'page=proposals&role=owner');
  await expect(page.getByTestId('proposal-not-decidable')).toBeVisible();
  await expect(page.getByTestId('proposal-approve-p-1')).toBeDisabled();
  await page.getByTestId('proposal-note-p-1').fill('Not for this series.');
  await page.getByTestId('proposal-reject-p-1').click();
  await expect(page.getByTestId('proposal-status-p-1')).toHaveText('Proposal rejected.');
  await expect(page.getByTestId('proposal-state')).toHaveText('Rejected');
  await expect(page.getByTestId('proposal-not-decidable')).toHaveCount(0);
  await expect(page.getByTestId('proposal-decision-form-p-1')).toHaveCount(0);
  await expect(page.getByTestId('proposal-decided-note-p-1')).toHaveText('Not for this series.');
  expect(backend.proposalDecisions).toEqual([
    { decision: 'rejected', note: 'Not for this series.' },
  ]);
});

test('the flag button renders the finding a refusal returns', async ({ page }) => {
  await installFakeApi(page, {
    flagFailure: {
      code: 'CR-E9502',
      message: 'Only an owner may flag this frame.',
      hint: 'Ask an owner to flag it.',
    },
  });
  await openHarness(page, 'page=flag&role=operator');
  await page.getByTestId('flag-problem-open').click();
  await page.getByTestId('flag-problem-text').fill('Forbidden flag.');
  await page.getByTestId('flag-problem-submit').click();
  const findings = page.getByTestId('findings');
  await expect(findings).toContainText('CR-E9502');
  await expect(findings).toContainText('Only an owner may flag this frame.');
  await expect(findings).toContainText('Ask an owner to flag it.');
  await expect(page.getByTestId('flag-problem-saved')).toHaveCount(0);
});
