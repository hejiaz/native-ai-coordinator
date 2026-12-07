/** Keeps the local draft when the send is rejected; controller state already carries the error. */
export async function sendDraft(send: () => Promise<void>, clear: (value: string) => void): Promise<void> {
  try {
    await send();
    clear('');
  } catch {
    // The controller exposes the delivery error; retaining the draft permits a corrected retry.
  }
}
