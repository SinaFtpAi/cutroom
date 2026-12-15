import { useState } from 'react';

import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import type { AppLanguage } from '../i18n/messages.js';
import { useActionCenter } from './ActionCenter.js';
import { ActionStatusCard } from './ActionStatusCard.js';
import { translateAction } from './messages.js';
import type { ActionMessageKey } from './messages.js';
import { buildAgentActionInput, initialAgentFieldValues } from './specs.js';
import type { AgentActionSpec, AgentFieldSpec } from './specs.js';

/**
 * Agent action button (task P12.09, factory section 4b): opens a short
 * form (or runs on one click when the action has no fields), dispatches
 * the agent action through the action center, and shows the running
 * action's plan, progress and result with undo in place beneath it.
 */

/**
 * Props of {@link AgentActionButton}.
 */
export interface AgentActionButtonProps {
  /** Which agent action this button runs. */
  spec: AgentActionSpec;
  /** The interface language. */
  language: AppLanguage;
  /** Fixed target ids the page supplies, such as editId or stationId. */
  fixedInput?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Renders one field control of the short form.
 *
 * @param props - Field spec, control id, value and change handler.
 * @returns The labelled control.
 */
function AgentFieldControl(props: {
  field: AgentFieldSpec;
  controlId: string;
  language: AppLanguage;
  value: string;
  onChange: (value: string) => void;
}) {
  const { field, controlId, language, value, onChange } = props;
  const label = translateAction(language, field.labelKey);
  if (field.kind === 'select') {
    return (
      <>
        <label htmlFor={controlId}>{label}</label>{' '}
        <select
          id={controlId}
          name={field.name}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        >
          {(field.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>
              {translateAction(language, option.labelKey)}
            </option>
          ))}
        </select>
      </>
    );
  }
  return (
    <>
      <label htmlFor={controlId}>{label}</label>{' '}
      <input
        id={controlId}
        name={field.name}
        type={field.kind === 'number' ? 'number' : 'text'}
        value={value}
        required={field.required === true}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
    </>
  );
}

/**
 * One agent action button with its short form and live action card.
 *
 * @param props - Action spec, language and fixed page ids.
 * @returns The button, form and action card.
 */
export function AgentActionButton(props: AgentActionButtonProps) {
  const { spec, language } = props;
  const fixedInput = props.fixedInput ?? {};
  const center = useActionCenter();
  const t = (key: ActionMessageKey): string => translateAction(language, key);
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>(() => initialAgentFieldValues(spec));
  const [submitting, setSubmitting] = useState(false);
  const [actionId, setActionId] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<ActionMessageKey | undefined>(undefined);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const tracked =
    actionId === undefined ? undefined : center.actions.find((action) => action.id === actionId);

  /**
   * Validates the form and dispatches the action; a refusal shows its
   * findings without leaving a half-tracked card.
   *
   * @param currentValues - Form values at submit time.
   */
  async function submit(currentValues: Readonly<Record<string, string>>): Promise<void> {
    const built = buildAgentActionInput(spec, currentValues, fixedInput);
    if (!built.ok) {
      setFormError(built.errorKey);
      return;
    }
    setFormError(undefined);
    setFindings([]);
    setSubmitting(true);
    try {
      const submission = await center.runAction(spec.action, built.input);
      setActionId(submission.actionId);
      setOpen(false);
    } catch (caught: unknown) {
      setFindings(
        displayFindingsForError(
          caught,
          language,
          'error.requestFailed.message',
          'error.requestFailed.hint',
        ),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div data-testid={`${spec.buttonTestId}-panel`}>
      <button
        type="button"
        data-testid={spec.buttonTestId}
        disabled={submitting}
        aria-expanded={spec.fields.length > 0 ? open : undefined}
        onClick={() => {
          if (submitting) {
            return;
          }
          if (spec.fields.length === 0) {
            void submit(values);
            return;
          }
          setOpen((previous) => !previous);
        }}
      >
        {t(spec.labelKey)}
      </button>
      {open && spec.fields.length > 0 ? (
        <form
          data-testid={`${spec.buttonTestId}-form`}
          onSubmit={(event) => {
            event.preventDefault();
            void submit(values);
          }}
        >
          {spec.fields.map((field) => {
            const controlId = `${spec.buttonTestId}-${field.name}`;
            return (
              <AgentFieldControl
                key={field.name}
                field={field}
                controlId={controlId}
                language={language}
                value={values[field.name] ?? ''}
                onChange={(nextValue) => {
                  setValues((previous) => ({ ...previous, [field.name]: nextValue }));
                }}
              />
            );
          })}
          {formError === undefined ? null : (
            <p role="alert" data-testid={`${spec.buttonTestId}-error`}>
              {t(formError)}
            </p>
          )}
          <button type="submit" disabled={submitting}>
            {t('actions.start')}
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setFormError(undefined);
            }}
          >
            {t('actions.cancel')}
          </button>
        </form>
      ) : null}
      {formError !== undefined && spec.fields.length === 0 ? (
        <p role="alert" data-testid={`${spec.buttonTestId}-error`}>
          {t(formError)}
        </p>
      ) : null}
      <FindingList findings={findings} />
      {actionId !== undefined && tracked !== undefined ? (
        <ActionStatusCard
          action={tracked}
          language={language}
          onConfirm={(pendingActionId) => center.confirmAction(pendingActionId)}
          onUndo={(versionId) => center.undoVersion(actionId, versionId)}
        />
      ) : null}
    </div>
  );
}
