import React from 'react';

import type { TaskSummary } from '../../shared/contracts.ts';
import { taskWord, type StateClause, type StateLineModel } from '../state-line-model.ts';

type Link = NonNullable<StateClause['action']>;

/** What each link focuses on this page, in order of preference. */
const TARGETS: Readonly<Record<Link, readonly string[]>> = {
  approval: ['[data-approval-primary]', '[data-approval]'],
  question: ['[data-composer]'],
  outcome: ['[data-outcome-primary]'],
  discussion: ['[data-discussion]'],
};

/**
 * Focuses what a link names on this page: the decision for Review, the box that replies to the planner for Answer,
 * Check again for an unknown outcome, and the band of a discussion stopped at its round limit.
 */
export function focusOnPage(action: Link): void {
  const target = TARGETS[action].map((selector) => document.querySelector<HTMLElement>(selector)).find(Boolean);
  target?.scrollIntoView({ block: 'center' });
  target?.focus();
}

/**
 * A task's phase word and each clause. A clause moves to a new line whole, breaking only before its separator, and
 * wraps inside only when it alone is longer than the line; its link stays with its last word. A link follows to what
 * it names on this page, unless the surface shows that somewhere else; the phone, whose roster sits right under the
 * line, draws none (`links={false}`).
 */
export function StateLine({ line, links = true, onFollow = focusOnPage }: {
  line: StateLineModel;
  links?: boolean;
  onFollow?(action: Link): void;
}): React.JSX.Element {
  return <p className="state-line">
    <span className="state-phase">{line.phase}</span>
    {line.clauses.map((clause, index) => {
      const last = clause.text.lastIndexOf(' ') + 1;
      return <span className={`state-clause tone-${clause.tone}`} key={index}>
        <span aria-hidden="true" className="state-separator">·</span>
        {clause.tone === 'attention' && <span aria-hidden="true" className="state-dot" />}
        {clause.action && links ? <>{clause.text.slice(0, last)}<span className="state-tail">{clause.text.slice(last)}
          <button className="state-link" onClick={() => onFollow(clause.action!)} type="button">
            {clause.action === 'question' ? 'Answer ›' : 'Review ›'}</button></span></> : clause.text}
      </span>;
    })}
  </p>;
}

/** A task list row's one word, or nothing while the task simply works. */
export function TaskWord({ summary }: { summary: TaskSummary }): React.JSX.Element | null {
  const word = taskWord(summary);
  return word ? <span className={`state-word tone-${word.tone}`}>{word.text}</span> : null;
}
