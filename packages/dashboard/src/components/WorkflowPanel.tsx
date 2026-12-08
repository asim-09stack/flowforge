import { useState } from 'react';

import type { WorkflowSummary } from '../types';

export interface WorkflowPanelProps {
  workflows: WorkflowSummary[];
  onSubmit(name: string, input: unknown): Promise<void>;
  busy: boolean;
}

/** Workflow catalogue with an inline JSON input editor for new runs. */
export function WorkflowPanel({ workflows, onSubmit, busy }: WorkflowPanelProps): JSX.Element {
  const [selected, setSelected] = useState<string | null>(null);
  const [inputText, setInputText] = useState('{}');
  const [inputError, setInputError] = useState<string | null>(null);

  const launch = async (name: string): Promise<void> => {
    let parsed: unknown = undefined;
    const trimmed = inputText.trim();
    if (trimmed.length > 0 && trimmed !== '{}') {
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        setInputError((error as Error).message);
        return;
      }
    }
    setInputError(null);
    await onSubmit(name, parsed);
  };

  return (
    <section className="panel" aria-label="Workflows">
      <header className="panel__header">
        <h2>Workflows</h2>
        <span className="panel__count">{workflows.length}</span>
      </header>

      <ul className="workflow-list">
        {workflows.map((workflow) => {
          const isOpen = selected === workflow.name;
          return (
            <li key={workflow.name} className={`workflow ${isOpen ? 'is-open' : ''}`}>
              <button
                type="button"
                className="workflow__summary"
                aria-expanded={isOpen}
                onClick={() => setSelected(isOpen ? null : workflow.name)}
              >
                <span className="workflow__name">{workflow.name}</span>
                <span className="workflow__meta">
                  {workflow.taskCount} tasks · {workflow.criticalPathLength} stages · max{' '}
                  {workflow.concurrency} parallel
                </span>
              </button>

              {isOpen ? (
                <div className="workflow__body">
                  {workflow.description ? (
                    <p className="workflow__desc">{workflow.description}</p>
                  ) : null}
                  <label className="field">
                    <span className="field__label">run input (JSON)</span>
                    <textarea
                      className="field__input"
                      rows={3}
                      spellCheck={false}
                      value={inputText}
                      onChange={(event) => setInputText(event.target.value)}
                    />
                  </label>
                  {inputError ? <p className="field__error">{inputError}</p> : null}
                  <button
                    type="button"
                    className="button button--primary"
                    disabled={busy}
                    onClick={() => void launch(workflow.name)}
                  >
                    {busy ? 'starting…' : 'Start run'}
                  </button>
                </div>
              ) : null}
            </li>
          );
        })}
        {workflows.length === 0 ? <li className="empty">No workflows registered.</li> : null}
      </ul>
    </section>
  );
}
