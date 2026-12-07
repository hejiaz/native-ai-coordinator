import { BrowserWindow, dialog } from 'electron';

import type { QuitImpact } from './electron-lifecycle.ts';
import { quitConfirmationWords } from './quit-words.ts';

export async function confirmDesktopQuit(
  impact: QuitImpact | undefined,
  window: BrowserWindow | null,
): Promise<boolean> {
  const { message, detail } = quitConfirmationWords(impact);
  const options = {
    type: 'warning' as const,
    buttons: ['Cancel', 'Quit'], defaultId: 0, cancelId: 0, noLink: true,
    title: 'Quit Native AI Coordinator', message, detail,
  };
  const result = window && !window.isDestroyed()
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options);
  return result.response === 1;
}
