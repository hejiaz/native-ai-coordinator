// The worker re-injects this script into open provider pages at a start it cannot attribute, so a page whose script
// is already installed in this world keeps the one it has: one content listener per page.
if (globalThis.nativeAiContentScript !== true) {
  globalThis.nativeAiContentScript = true;
  const moduleUrl = (name) => chrome.runtime.getURL(name);
  const FRAME_WAIT_MS = 50;
  // A wait the page's change ends early lasts at least this long (or its whole length, if shorter): a page that redraws
  // all the time is still read no more often than this.
  const WAKE_FLOOR_MS = 50;

  void Promise.all([
    import(moduleUrl('content-operations.js')), import(moduleUrl('account-identify.js')),
    import(moduleUrl('page-reading.js')),
  ]).then(([
    { CONTENT_MESSAGE_TYPE, PAGE_PRESS_MESSAGE, PAGE_WAIT_MESSAGE, StageError, runContentOperation },
    { ACCOUNT_OPERATION, readAccountAnswer },
    { messageView, pollUntil },
  ]) => {
    let frameAnswers;
    // The worker times a wait (see PAGE_WAIT_MESSAGE); an unreachable worker leaves the page's own timer.
    const timed = (ms) => chrome.runtime.sendMessage({ type: PAGE_WAIT_MESSAGE, ms }).then(
      () => {},
      () => new Promise((resolve) => { setTimeout(resolve, ms); }),
    );
    // An editor's whole contents as a range.
    const contents = (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range;
    };
    // An editor that keeps its own text learns the selection a task after it moves (selectionchange) and takes typing
    // only over the selection it last saw, so the page is given that task, on the worker's timer, once it is selected.
    const select = async (range) => {
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      await environment.wait(0);
    };
    // Each press, hover and key goes to the page as the worker's trusted input to this tab alone (see
    // PAGE_PRESS_MESSAGE), which the page takes as a person's; one the worker refuses was not sent.
    const input = (sent) => chrome.runtime.sendMessage({ type: PAGE_PRESS_MESSAGE, input: sent }).then((answer) => {
      if (answer?.refused) throw new StageError('actionable', `input was not sent: ${answer.refused}`);
    });
    // What a press reached is Chrome's: its hit test as the press arrives, a message hop after the page measured the
    // point (page-press.js), in which the page can draw a popup there. The press's own events are read at the window as
    // they arrive, ahead of the page's handlers below it; a press whose first event's target does not reach its control
    // is stopped there, every event of it (focus too, as cancelling its pointerdown keeps focus where it was), so the
    // page takes nothing from it, and it answers what it reached. The worker's input has ended, and its events
    // have run, once its answer arrives. Two presses escape this reading: one into a frame drawn there (its events go
    // to the frame's own window, so none arrives here and the press answers that it reached its control), and one
    // read by a window capture listener the page added before this script, which sees it first.
    const DRAG_EVENTS = ['dragenter', 'dragover', 'drop'];
    const PRESS_EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    const reaching = async (reaches, send) => {
      if (!reaches) {
        await send();
        return {};
      }
      let arrived = false;
      let reached;
      const check = (event) => {
        if (!event.isTrusted) return;
        if (!arrived) {
          arrived = true;
          const [target] = event.composedPath();
          if (!reaches(target)) reached = target;
        }
        if (reached === undefined) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      for (const type of PRESS_EVENTS) globalThis.addEventListener(type, check, true);
      try {
        await send();
      } finally {
        for (const type of PRESS_EVENTS) globalThis.removeEventListener(type, check, true);
      }
      return reached === undefined ? {} : { reached };
    };
    const environment = {
      get href() { return globalThis.location.href; },
      get visibilityState() { return document.visibilityState; },
      get readyState() { return document.readyState; },
      // Whether the browser discarded this tab before this load (a discarded tab loads again when next shown).
      get wasDiscarded() { return document.wasDiscarded; },
      // When the document loaded: its time origin, which a sleep of the machine does not move.
      get loadedAtMs() { return performance.timeOrigin; },
      // The size the page is laid out at (a discarded background tab loaded again in place can lay out at 0x0).
      get innerWidth() { return globalThis.innerWidth; },
      get innerHeight() { return globalThis.innerHeight; },
      get documentElement() { return document.documentElement; },
      queryAll: (selector) => [...document.querySelectorAll(selector)],
      createEvent: (type) => new Event(type, { bubbles: true, composed: true }),
      // Replaces an editor's contents as typing does, through the page's own input handling, a task after they are
      // selected; false if it took none. A Lexical editor drops the line breaks of typed text, so its lines are typed
      // one by one, each break asked for as beforeinput would between them, a task apart; it is never pasted, as
      // kimi.ai takes a long paste as an attachment, not as text. An empty text clears by typing nothing. A
      // non-editable mention the editor holds (chatgpt.com's Deep research) is a setting, so only the text after it is
      // replaced: text before it is never deleted in front of it (see deleteContents).
      insertText: async (element, text) => {
        try {
          element.focus();
          const range = contents(element);
          const fixed = element.querySelectorAll('[contenteditable="false"]:not([contenteditable="false"] *)');
          if (fixed.length > 0) range.setStartAfter(fixed[fixed.length - 1]);
          await select(range);
          if (text === '' || element.getAttribute('data-lexical-editor') !== 'true') {
            return document.execCommand('insertText', false, text);
          }
          for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
            if (index > 0) {
              element.dispatchEvent(new InputEvent('beforeinput', {
                inputType: 'insertLineBreak', bubbles: true, cancelable: true, composed: true,
              }));
              await environment.wait(0);
            }
            if (line && !document.execCommand('insertText', false, line)) return false;
            await environment.wait(0);
          }
          return true;
        } catch {
          return false;
        }
      },
      // Deletes an editor's whole contents, its mentions with them, as selecting all and pressing Delete does, a task
      // after they are selected; false if the browser ran no deletion (an editor may still keep its text, as kimi.ai's
      // Lexical does). Removing everything is a pure deletion. Deleting only a multi-paragraph draft before
      // chatgpt.com's mention leaves an empty paragraph before the mention, which its editor (ProseMirror) reads as an
      // Enter key, so the page sends the draft.
      deleteContents: async (element) => {
        try {
          element.focus();
          await select(contents(element));
          return document.execCommand('delete');
        } catch {
          return false;
        }
      },
      // Where the page draws an element, and what it draws at a point of its viewport, read inside an open shadow root
      // as Chrome's input reaches it there: a press is made only at a point that reaches its control (page-press.js).
      rectOf: (element) => element.getBoundingClientRect(),
      elementFromPoint: (x, y) => {
        let hit = document.elementFromPoint(x, y);
        for (let depth = 0; hit?.shadowRoot && depth < 32; depth += 1) {
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        return hit;
      },
      // A frame drawn, or a short wait where none is (a page Chrome is not drawing runs no frame callback).
      nextFrame: () => Promise.race([
        new Promise((resolve) => { requestAnimationFrame(() => resolve()); }), environment.wait(FRAME_WAIT_MS),
      ]),
      // A submit's Send names its submit (`send`), which the worker presses only while it waits for its answer. A
      // press made for a control (`reaches`, page-press.js's rule for what reaches it) answers what it reached
      // instead, if anything (see reaching).
      press: ({ x, y }, { reaches, send } = {}) => reaching(reaches,
        () => input({ kind: 'press', x, y, ...(send === undefined ? {} : { send }) })),
      hover: ({ x, y }) => input({ kind: 'hover', x, y }),
      // Chrome's own drag of the submit `send`'s files (its request id) at a point, which the worker sends (see
      // pageInput). The drag's trusted events are read at the window as they arrive, and once the worker answers, they
      // have run: it answers those whose default the page prevented, in order; the page took the drop if it prevented
      // the drop's.
      drop: async ({ x, y }, { send }) => {
        const arrived = [];
        const read = (event) => { if (event.isTrusted) arrived.push(event); };
        for (const type of DRAG_EVENTS) globalThis.addEventListener(type, read, true);
        try {
          await input({ kind: 'drop', x, y, send });
        } finally {
          for (const type of DRAG_EVENTS) globalThis.removeEventListener(type, read, true);
        }
        return DRAG_EVENTS.filter((type) => arrived.some((event) => event.type === type && event.defaultPrevented));
      },
      key: (key) => input({ kind: 'key', key }),
      // What a report frame of another origin last answered of its report (`{ status, text }`), asked again now by the
      // contract's selectors: the frame answers a moment later (see report-frame.js), so the next reading knows it. An
      // answer counts only from the frame itself, at its own origin (chatgpt.com's Deep research card).
      frameReport: (frame, report) => {
        if (frameAnswers === undefined) {
          frameAnswers = new WeakMap();
          globalThis.addEventListener('message', (event) => {
            if (event.data?.type !== 'native-ai.report') return;
            frameAnswers.set(event.source,
              { origin: event.origin, status: String(event.data.status), text: String(event.data.text) });
          });
        }
        const origin = new URL(frame.src).origin;
        frame.contentWindow?.postMessage({ type: 'native-ai.report-request', status: report.status, text: report.text },
          origin);
        const answer = frame.contentWindow ? frameAnswers.get(frame.contentWindow) : undefined;
        return answer?.origin === origin ? { status: answer.status, text: answer.text } : undefined;
      },
      // One current frame response, correlated to this read alone: no remembered export state or coordinates. The
      // frame answers a moment later, waited for within the operation's deadline (see pollUntil).
      frameExportTarget: async (frame, press, phase, deadlineMs, expected) => {
        const origin = new URL(frame.src).origin, source = frame.contentWindow;
        const requestId = crypto.randomUUID();
        let answer;
        const receive = event => {
          if (event.source === source && event.origin === origin && event.data?.type === 'native-ai.report-export-target' &&
              event.data.requestId === requestId) answer = event.data;
        };
        globalThis.addEventListener('message', receive);
        try {
          source?.postMessage({ type: 'native-ai.report-export-target', requestId, phase, ...press }, origin);
          if (!await pollUntil(messageView(environment, deadlineMs), 50, 100, () => answer !== undefined))
            throw new Error('report export target frame did not answer');
          if (answer.error) throw new Error(answer.error);
          // A control the report has not drawn has no point, and the worker decides what that means.
          if (answer.missing === true) return null;
          // Chrome routes the native press by what the page last drew, which can trail the scroll that brought the
          // control into view, so the point to be pressed is read once a frame is drawn.
          if (expected) await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          if (!frame.isConnected || frame.contentWindow !== source || new URL(frame.src).origin !== origin)
            throw new Error('report export frame changed');
          // The frame's point in the chat page, by the rule the report frame maps its own frames by (frame-point.js).
          const point = globalThis.nativeAiFramePoint(frame, answer);
          if (expected && (Math.abs(expected.x - point.x) > 1 || Math.abs(expected.y - point.y) > 1))
            throw new Error('report export target moved before native press');
          return point;
        } finally { globalThis.removeEventListener('message', receive); }
      },
      // A wait ends once the document changes, so a step reads what the page draws as it is drawn (see pollUntil),
      // never sooner than WAKE_FLOOR_MS (or `ms`, if shorter); else after `ms`. Its observer is disconnected however
      // the wait ends.
      wait: (ms) => {
        if (ms <= WAKE_FLOOR_MS) return timed(ms);
        const startedAt = Date.now();
        return new Promise((resolve) => {
          let ended = false;
          const end = () => {
            if (ended) return;
            ended = true;
            observer.disconnect();
            resolve();
          };
          const observer = new MutationObserver(() => {
            observer.disconnect();
            const floorLeft = WAKE_FLOOR_MS - (Date.now() - startedAt);
            if (floorLeft > 0) void timed(floorLeft).then(end);
            else end();
          });
          observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
          void timed(ms).then(end);
        });
      },
    };

    // A script run in this extension's own world (never the page's) reads the page through this one environment.
    globalThis.nativeAiPageEnvironment = environment;

    chrome.runtime.onMessage.addListener((message, sender, respond) => {
      if (sender.id !== chrome.runtime.id || message?.type !== CONTENT_MESSAGE_TYPE) return false;
      // Only a tab the worker opened for an identify is sent its account read, which may open the page's menus. The
      // page's one environment keeps what the page remembers between messages; the deadline is this message's.
      const run = message.request?.operation === ACCOUNT_OPERATION ? readAccountAnswer : runContentOperation;
      void run(message.request, message.profile, environment, message.deadlineMs).then(respond);
      return true;
    });
  });
}
