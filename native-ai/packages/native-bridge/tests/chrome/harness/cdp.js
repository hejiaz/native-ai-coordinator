// A small DevTools-protocol client over Chrome's --remote-debugging-pipe: NUL-delimited JSON on two of Chrome's file
// descriptors, the 4th written and the 5th read.

/** A client on `input` (Chrome's writes) and `output` (Chrome's reads); `events` sees every message with no id. */
export function createCdp(input, output) {
  let buffered = '';
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\0'); end >= 0; end = buffered.indexOf('\0')) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      const waiting = message.id === undefined ? undefined : pending.get(message.id);
      if (waiting) {
        pending.delete(message.id);
        if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message}`));
        else waiting.resolve(message.result);
      } else {
        for (const listener of listeners) listener(message);
      }
    }
  });
  input.on('close', () => {
    for (const { method, reject } of pending.values()) reject(new Error(`${method}: Chrome closed its pipe`));
    pending.clear();
  });
  return {
    /** Sends one command; a target that goes away mid-command never answers it, so it fails after `timeoutMs`. */
    send(method, params = {}, sessionId, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method}: no answer within ${timeoutMs} ms`));
        }, timeoutMs);
        const settle = (finish) => (value) => { clearTimeout(timer); finish(value); };
        pending.set(id, { method, resolve: settle(resolve), reject: settle(reject) });
        output.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
      });
    },
    /** Calls `listener` with each event until the returned function is called. */
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
