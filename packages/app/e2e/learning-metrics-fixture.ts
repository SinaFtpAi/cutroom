/**
 * Seeded metrics report for the dashboard journey (task P13.09): the
 * rich `GET /api/metrics` result with two edits, their per-account agent
 * usage, one weekly bucket, engine health, judge agreement and totals.
 */

/**
 * Builds the seeded metrics report body.
 *
 * @returns The report result object.
 */
export function metricsReport(): Record<string, unknown> {
  return {
    generatedAt: '2026-12-15T12:00:00.000Z',
    edits: [
      {
        editId: 'edit-1',
        projectId: 'p-1',
        formatId: 'f-1',
        createdAt: '2026-12-07T08:00:00.000Z',
        approverActiveSeconds: 120,
        approverActiveMinutes: 2,
        uploadToFinalSeconds: 3600,
        finalApprovedAt: '2026-12-07T09:30:00.000Z',
        agentUsage: {
          runs: 2,
          tokensIn: 20,
          tokensOut: 4,
          seconds: 8,
          byAccount: [{ account: 'main', runs: 2, tokensIn: 20, tokensOut: 4, seconds: 8 }],
        },
      },
      {
        editId: 'edit-2',
        projectId: 'p-1',
        formatId: 'f-1',
        createdAt: '2026-12-08T08:00:00.000Z',
        approverActiveSeconds: 240,
        approverActiveMinutes: 4,
        uploadToFinalSeconds: 3600,
        finalApprovedAt: '2026-12-08T09:30:00.000Z',
        agentUsage: {
          runs: 1,
          tokensIn: 5,
          tokensOut: 1,
          seconds: 3,
          byAccount: [{ account: 'main', runs: 1, tokensIn: 5, tokensOut: 1, seconds: 3 }],
        },
      },
    ],
    buckets: [
      {
        weekStart: '2026-12-07',
        projectId: 'p-1',
        formatId: 'f-1',
        approverActiveSeconds: 240,
        approverActiveMinutes: 4,
        stations: [
          {
            station: 'captions',
            approvals: 2,
            firstPassApprovals: 1,
            firstPassApprovalRate: 0.5,
            revisionRounds: 1,
            averageRevisionRounds: 0.5,
          },
        ],
        editsCompleted: 2,
        averageUploadToFinalSeconds: 600,
        engineHealth: {
          openIssues: 2,
          regressions: 1,
          runs: 20,
          failedRuns: 1,
          failedRunsPer100Runs: 5,
        },
        judgeAgreement: { total: 5, agreed: 4, disagreed: 1, rate: 0.8 },
        agentUsage: {
          runs: 12,
          tokensIn: 100,
          tokensOut: 20,
          seconds: 30,
          byAccount: [{ account: 'main', runs: 12, tokensIn: 100, tokensOut: 20, seconds: 30 }],
        },
      },
    ],
    engineHealth: {
      openIssues: 2,
      regressions: 1,
      runs: 20,
      failedRuns: 1,
      failedRunsPer100Runs: 5,
    },
    judgeAgreement: { total: 5, agreed: 4, disagreed: 1, rate: 0.8 },
    agentUsage: {
      runs: 12,
      tokensIn: 100,
      tokensOut: 20,
      seconds: 30,
      byAccount: [{ account: 'main', runs: 12, tokensIn: 100, tokensOut: 20, seconds: 30 }],
    },
  };
}
