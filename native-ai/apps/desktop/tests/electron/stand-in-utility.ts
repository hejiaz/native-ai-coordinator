// The coordinator utility under the stand-in Electron: it answers quit_impact as a coordinator with nothing running
// answers it, and ignores every other message.
process.on('message', (message: { id?: unknown; kind?: unknown; value?: { read?: unknown } }) => {
  if (message.kind !== 'read' || message.value?.read !== 'quit_impact') return;
  process.send?.({ id: message.id, ok: true, value: { revision: 0, localJobIds: [], unobservedSessionIds: [] } });
});
