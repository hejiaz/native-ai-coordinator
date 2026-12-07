import React, { useState } from 'react';

import type { ViewProps } from '../renderer/controller.ts';
import type { Mounted } from './dom.ts';
import { importView } from './tsx-views.ts';

type Subject = { kind: string } | undefined;

const { TaskView } = await importView<{ TaskView: (props: ViewProps & {
  subject: Subject; onSubject(subject: Subject): void;
}) => React.JSX.Element | null }>('../renderer/views/task/task-view.tsx');

/** The task screen as the shell draws it, holding the one side panel's subject beside it. */
export function TaskScreen(props: ViewProps): React.JSX.Element {
  const [subject, setSubject] = useState<Subject>();
  return React.createElement(TaskView, { ...props, subject, onSubject: setSubject });
}

/** Opens the task's Details: the map, its file shelf, the Plan chip, and the foot with Live and Replay. */
export async function openDetails(page: Mounted): Promise<void> {
  await page.click(page.find('button.stage-details', 'Details')!);
}
