import React, { useContext, useState } from 'react';

import type { SeatIdentity, TaskConversationItem } from '../../shared/contracts.ts';
import { ATTRIBUTION_WORDS, clockTime, OUTCOME_WORDS, plural, RELEVANCE_WORDS, SIDE_QUESTION_WORDS } from '../format.ts';
import { Glyph } from '../icons.tsx';
import { targetLabel } from '../target-display.ts';
import {
  TOO_LARGE_FOR_MARKDOWN, renderSafeMarkdown, rendersAsMarkdown,
} from '../markdown.ts';
import { deliveryCaption, replyOpening, stepAnswers, threadWindow, type ThreadItem } from '../thread-model.ts';
import { Fold } from './fold.tsx';
import { Monogram } from './monogram.tsx';
import { TechnicalDetails, TechnicalDetailsOpen } from './technical-details.tsx';

type Item = ThreadItem;

const EMPTY_NOTE = 'The reply was empty.';

/** Whether a reply holds nothing to show: every finish is accepted, an empty one included, which says so. */
const emptyReply = (answer: string) => answer.trim() === '';
const EmptyReply = () => <p className="answer-note">{EMPTY_NOTE}</p>;

/** A file or folder an answer names. */
export interface ThreadFile { artifactId: string; name: string; path: string; count?: number }

export interface ThreadProps {
  items: readonly TaskConversationItem[];
  /** What each step was asked, by its assignment. */
  steps?: ReadonlyMap<string, string>;
  /** Names the product an instruction was queued for or sent to. */
  sessions?: ReadonlyArray<{ sessionId: string; identity: SeatIdentity }>;
  /** The planner, which asks the task's questions and writes its completion. */
  planner?: SeatIdentity | undefined;
  /** The entry each of the task's files shows as, by artifact: itself, or its project's folder with a count. */
  files?: ReadonlyMap<string, ThreadFile>;
  /** The planner's latest question waits for the owner's answer. */
  asking?: boolean;
  /** The product whose unknown outcome holds every instruction the planner has not used yet. */
  heldBy?: string | undefined;
  /** The owner's stop, in words: when and what it cancelled; absent while the task is not stopped. */
  stopLine?: string | undefined;
  /** Opens a file or folder an answer produced; without it they are named only. */
  onFile?(entry: ThreadFile): void;
  /** Checks a session again after an instruction nobody knows reached it; without it nothing is offered. */
  onCheck?(sessionId: string): void;
}

/**
 * The task's thread, under the stage: your messages on the right with where each went, each answer under the product
 * that gave it with its time and the files it produced, the planner's question in amber, and a stop as one system
 * line. It opens at your last instruction, the rest folded behind › n earlier messages. Each message's technical
 * details show only with Show technical details on.
 */
export function Thread(props: ThreadProps): React.JSX.Element {
  const items = stepAnswers(props.items);
  const { earlier, shown } = threadWindow(items);
  const lastQuestion = items.findLast(({ kind }) => kind === 'question');
  return <ol aria-label="Conversation" className="thread">
    {earlier.length > 0 && <li className="thread-earlier"><Fold label={plural(earlier.length, 'earlier message')}>
      <ol className="thread">{earlier.map((item) => <Message item={item} key={item.id} open={false} {...props} />)}</ol>
    </Fold></li>}
    {shown.map((item) => <Message item={item} key={item.id} open={item === lastQuestion && Boolean(props.asking)}
      {...props} />)}
    {props.stopLine && <li className="msg-system">{props.stopLine}</li>}
  </ol>;
}

/** One message; a question to a session and its answer are two. */
function Message({ item, open, sessions = [], planner, files, steps, heldBy, onFile, onCheck }: ThreadProps & {
  item: Item; open: boolean;
}): React.JSX.Element {
  const details = useContext(TechnicalDetailsOpen);
  const product = (sessionIds: readonly string[]) => {
    const names = sessionIds.flatMap((id) =>
      sessions.find(({ sessionId }) => sessionId === id)?.identity.displayName ?? []);
    return names.length > 0 ? [...new Set(names)].join(' and ') : undefined;
  };
  const technical = (rows: Array<[string, string]>) => details && <TechnicalDetails rows={rows} />;
  // A step's project is one folder chip, however many of its files the answer names.
  const chips = (artifactIds: readonly string[]) => artifactIds.length > 0 && <div className="attachments">
    {[...new Map(artifactIds.map((artifactId) => {
      const entry = files?.get(artifactId) ?? { artifactId, name: 'File', path: '' };
      return [entry.artifactId, entry] as const;
    })).values()].map((entry) => {
      const content = <><Glyph name={entry.count === undefined ? 'file' : 'folder'} small />{entry.name}
        {entry.count !== undefined && <span className="file-word">{entry.count} files</span>}</>;
      return onFile ? <button className="file-chip" key={entry.artifactId} onClick={() => onFile(entry)}
        type="button">{content}</button> : <span className="file-chip" key={entry.artifactId}>{content}</span>;
    })}
  </div>;
  const time = <time dateTime={item.timestamp}>{clockTime(item.timestamp)}</time>;
  switch (item.kind) {
    case 'user_instruction': {
      const caption = deliveryCaption(item, product(item.sessionIds), heldBy);
      return <li className="msg-you">
        <p className="bubble">{item.text}</p>
        <small className={`caption delivery tone-${caption.tone}`}>{clockTime(item.timestamp)} · {caption.text}
          {caption.check && onCheck && <button className="link-button" onClick={() => onCheck(caption.check!)}
            type="button">Check</button>}</small>
        {technical([['Instruction version', String(item.revision)], ['Delivery', item.delivery]])}
      </li>;
    }
    case 'native_outcome': {
      // The step's id only finds what it was asked; the thread never shows it.
      const { assignmentId: step } = item;
      const asked = steps?.get(step);
      const went = OUTCOME_WORDS[item.reportedStatus] ?? item.reportedStatus;
      return <Answer by={item.producer} fallback={ATTRIBUTION_WORDS[item.attribution]}
        note={RELEVANCE_WORDS[item.relevance]} time={time}>
        <p className="answer-step">{asked && <span className="answer-asked">{asked}</span>}
          <span className={`answer-went tone-${item.reportedStatus === 'completed' ? 'neutral' : 'attention'}`}>
            {went}</span></p>
        {item.reply && !emptyReply(item.reply.answer)
          ? <Reply answer={item.reply.answer} />
          : <p>{item.conciseFinding}</p>}
        {chips(item.artifactIds)}
        {technical([['Reported status', item.reportedStatus], ['Attribution', item.attribution],
          ['Relevance', item.relevance], ['Instruction version', String(item.instructionRevision)],
          ...item.failureClassification ? [['Failure class', item.failureClassification] as [string, string]] : []])}
      </Answer>;
    }
    case 'direct_answer':
      return <Answer by={item.producer} fallback="The planner" role="Planner" time={time}>
        <p>{item.answer}</p>
        {technical([['Attribution', item.attribution]])}
      </Answer>;
    case 'native_reply':
      return <Answer by={item.producer} fallback={ATTRIBUTION_WORDS[item.attribution]} time={time}>
        <Reply answer={item.answer} />
      </Answer>;
    case 'question':
      return <li className={`msg-question${open ? ' asking' : ''}`}>
        <Gutter identity={planner} />
        <div>
          <Author fallback="The planner" identity={planner} role="Planner" time={time} />
          <div className="question-body"><p>{item.question}</p></div>
        </div>
      </li>;
    case 'side_question': {
      const asked = item.producer ? targetLabel(item.producer) : 'the session';
      const state = item.state === 'answered' ? undefined : SIDE_QUESTION_WORDS[item.state];
      return <>
        <li className="msg-you">
          <p className="bubble">{item.question}</p>
          <small className={`caption tone-${item.state === 'unknown' ? 'attention' : 'neutral'}`}>
            {clockTime(item.timestamp)} · Asked {asked}{state ? ` · ${state}` : ''}</small>
          {item.detail && <small className="caption">{item.detail}</small>}
        </li>
        {item.answer !== undefined && <Answer by={item.producer} fallback="Answer" time={time}>
          {emptyReply(item.answer) ? <EmptyReply /> : <p>{item.answer}</p>}
        </Answer>}
      </>;
    }
    case 'completion':
      return <Answer by={planner} fallback="The planner" role="Finished the task" time={time}>
        {item.files.length > 0 && <><p className="answer-label">Result</p>{chips(item.files)}</>}
        {item.summary && <p><strong>The planner's summary:</strong> {item.summary}</p>}
        {item.replies.length > 0 && <ul className="answer-replies">{item.replies.map((reply) =>
          <li key={reply.outcomeId}>{reply.producer ? targetLabel(reply.producer) : 'A session'}: {reply.finding}</li>)}</ul>}
        {item.limitations.length > 0 && <ul className="answer-limitations">{item.limitations.map((limitation, index) =>
          <li key={index}>{limitation}</li>)}</ul>}
        {item.files.length > 0 && item.artifactIds.length > 0 && <p className="answer-label">Working files</p>}
        {chips(item.artifactIds)}
      </Answer>;
  }
}

/**
 * A step's reply as its product wrote it, rendered as safe Markdown: its opening, then the rest behind Show the whole
 * reply; a whole past the Markdown render bound is shown as plain text.
 */
function Reply({ answer }: { answer: string }): React.JSX.Element {
  const [whole, setWhole] = useState(false);
  if (emptyReply(answer)) return <EmptyReply />;
  const { opening, rest } = replyOpening(answer);
  const shown = whole || !rest ? answer : opening;
  return <>
    {rendersAsMarkdown(shown)
      ? <div className="answer-reply markdown-preview"
        dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(shown) }} />
      : <div className="answer-reply"><p className="muted">{TOO_LARGE_FOR_MARKDOWN}</p><pre>{shown}</pre></div>}
    {rest && <button aria-expanded={whole} className="link-button" onClick={() => setWhole(!whole)} type="button">
      {whole ? 'Show less' : 'Show the whole reply'}</button>}
  </>;
}

/** An answer: its product's monogram in the gutter, its author line, then what it said. */
function Answer({ by, fallback, role, note, time, children }: {
  by: SeatIdentity | undefined; fallback: string; role?: string; note?: string | null; time: React.ReactNode;
  children: React.ReactNode;
}): React.JSX.Element {
  return <li className="msg-team">
    <Gutter identity={by} />
    <div><Author fallback={fallback} identity={by} note={note} role={role} time={time} />{children}</div>
  </li>;
}

function Gutter({ identity }: { identity: SeatIdentity | undefined }): React.JSX.Element {
  return identity ? <Monogram product={identity.displayName} providerId={identity.providerId} />
    : <span aria-hidden="true" className="monogram-gap" />;
}

function Author({ identity, fallback, role, note, time }: {
  identity: SeatIdentity | undefined; fallback: string; role?: string | undefined; note?: string | null | undefined;
  time: React.ReactNode;
}): React.JSX.Element {
  return <p className="author"><span className="author-name">{identity ? targetLabel(identity) : fallback}</span>
    {role && <span>{role}</span>}{time}{note && <span className="author-note">{note}</span>}</p>;
}
