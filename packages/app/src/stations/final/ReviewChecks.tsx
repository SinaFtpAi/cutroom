import { formatNumber } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import {
  framePositionLabel,
  seekFrameForFinding,
  seekFrameForJudgeProblem,
  sortDraftFindings,
  sortJudgeProblems,
} from '../../station/frame.js';
import { finalQaStatus, formatLoudness } from './final.js';
import { translateFinal } from './messages.js';
import type { FinalMessageKey } from './messages.js';
import type { FinalJudgeReport, FinalQaReport } from './types.js';

/**
 * The checks block of the final station (task P10.09, F-116):
 * export QA, cue QA and the judge report. Every finding and judge
 * problem with a frame or range renders as a button that seeks the
 * full-resolution player to its first frame; a finding without a
 * frame stays plain text. Missing reports show an honest empty
 * state instead of an invented pass.
 */

/**
 * Props of {@link ReviewChecks}.
 */
export interface ReviewChecksProps {
  /** The interface language. */
  language: AppLanguage;
  /** Export QA report, when it has run. */
  exportQa?: FinalQaReport | undefined;
  /** Cue QA report, when it has run. */
  cueQa?: FinalQaReport | undefined;
  /** Judge report, when it has scored the draft. */
  judge?: FinalJudgeReport | undefined;
  /** Seeks the player to the first frame of a linked result. */
  onSeekFrame: (frame: number) => void;
}

/**
 * One QA report block: export QA or cue QA, with its status chip,
 * optional loudness reading, linked findings or empty state.
 *
 * @param props - Kind, report, language and seek callback.
 * @returns The report section.
 */
function QaReportSection(props: {
  kind: 'export' | 'cue';
  report: FinalQaReport | undefined;
  language: AppLanguage;
  onSeekFrame: (frame: number) => void;
}) {
  const { kind, language, onSeekFrame, report } = props;
  const t = (key: FinalMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateFinal(language, key, slots);
  const testId = kind === 'export' ? 'final-export-qa' : 'final-cue-qa';
  const title = t(kind === 'export' ? 'final.exportQa' : 'final.cueQa');
  if (report === undefined) {
    return (
      <section data-testid={testId} aria-label={title}>
        <h5>{title}</h5>
        <p data-testid={`${testId}-empty`}>
          {t(kind === 'export' ? 'final.exportQaEmpty' : 'final.cueQaEmpty')}
        </p>
      </section>
    );
  }
  const status = finalQaStatus(report);
  const findings = sortDraftFindings(report.findings ?? []);
  return (
    <section data-testid={testId} aria-label={title}>
      <h5>{title}</h5>
      <p>
        <span data-testid={`${testId}-status`} data-status={status}>
          {t(status === 'pass' ? 'final.qaPass' : 'final.qaFail')}
        </span>
        {report.loudnessLufs !== undefined ? (
          <>
            {' · '}
            <span dir="ltr" data-testid={`${testId}-loudness`}>
              {formatLoudness(report.loudnessLufs)}
            </span>
          </>
        ) : null}
      </p>
      {findings.length > 0 ? (
        <ul>
          {findings.map((finding, index) => {
            const seekFrame = seekFrameForFinding(finding);
            const positionLabel = framePositionLabel(finding, language);
            const content = (
              <>
                <strong>{finding.code}:</strong> {finding.message}
                {positionLabel === undefined ? '' : ` (${positionLabel})`}
              </>
            );
            return (
              <li key={`${finding.code}-${finding.message}-${String(index)}`}>
                {seekFrame === undefined ? (
                  <span data-testid={`${testId}-finding-${String(index)}`}>{content}</span>
                ) : (
                  <button
                    type="button"
                    data-testid={`${testId}-finding-${String(index)}`}
                    onClick={() => {
                      onSeekFrame(seekFrame);
                    }}
                  >
                    {content}
                  </button>
                )}
                {finding.hint !== undefined ? <span> {finding.hint}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * The checks block component: export QA, cue QA and judge results.
 *
 * @param props - Language, reports and seek callback.
 * @returns The three report sections.
 */
export function ReviewChecks(props: ReviewChecksProps) {
  const { exportQa, judge, language, onSeekFrame, cueQa } = props;
  const t = (key: FinalMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateFinal(language, key, slots);
  const problems = judge === undefined ? [] : sortJudgeProblems(judge.problems ?? []);
  return (
    <section data-testid="final-checks" aria-label={t('final.checksTitle')}>
      <h4>{t('final.checksTitle')}</h4>
      <QaReportSection
        kind="export"
        report={exportQa}
        language={language}
        onSeekFrame={onSeekFrame}
      />
      <QaReportSection kind="cue" report={cueQa} language={language} onSeekFrame={onSeekFrame} />
      <section data-testid="final-judge" aria-label={t('final.judge')}>
        <h5>{t('final.judge')}</h5>
        {judge === undefined ? (
          <p data-testid="final-judge-empty">{t('final.judgeEmpty')}</p>
        ) : (
          <>
            {judge.score !== undefined ? (
              <p data-testid="final-judge-score">
                {judge.maxScore === undefined
                  ? t('final.judgeScore', {
                      score: formatNumber(judge.score, language),
                    })
                  : t('final.judgeScoreMax', {
                      score: formatNumber(judge.score, language),
                      max: formatNumber(judge.maxScore, language),
                    })}
              </p>
            ) : null}
            {problems.length === 0 ? (
              <p data-testid="final-judge-clear">{t('final.judgeClear')}</p>
            ) : (
              <ul>
                {problems.map((problem, index) => {
                  const seekFrame = seekFrameForJudgeProblem(problem);
                  const positionLabel = framePositionLabel(problem, language);
                  const label = `${problem.message}${positionLabel === undefined ? '' : ` (${positionLabel})`}`;
                  return (
                    <li key={`${problem.message}-${String(index)}`}>
                      {seekFrame === undefined ? (
                        <span data-testid={`final-judge-problem-${String(index)}`}>{label}</span>
                      ) : (
                        <button
                          type="button"
                          data-testid={`final-judge-problem-${String(index)}`}
                          onClick={() => {
                            onSeekFrame(seekFrame);
                          }}
                        >
                          {label}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </section>
    </section>
  );
}
