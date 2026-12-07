/**
 * Where a page this extension drives sits, what keeps it drawing, and the width it lays out at. Every provider tab sits
 * behind this extension's own page (window.html), the active tab of the one window that holds only that page and this
 * extension's tabs; no tab is ever made active. The window opens unfocused over the primary display's work area, and is
 * then the account-holder's: reuse never moves, resizes, restores or focuses it, so they may minimize, move, narrow or
 * cover it. Its width never reaches a driven page, which lays out at the work area's width whatever the window's (the
 * contracts describe pages drawn that wide; a narrower window would show a provider's narrow layout). Chrome hides a
 * tab that is not its window's active tab, and every tab of a covered or minimized window, so a driven tab is given
 * focus emulation, which Chrome counts as a visible capturer: its page reads visible, draws and keeps its timers
 * whatever its tab or window state. The page checks its own visibility before work. The dispatcher places one tab at
 * a time, recording each before the next, so tabs opened together never each open a window of their own.
 */
export async function openPlacedTab(chromeApi, url, ownedTabIds) {
  const { id: windowId } = await ownWindow(chromeApi, new Set(ownedTabIds)) ?? await newWindow(chromeApi);
  return chromeApi.tabs.create({ url, active: false, windowId });
}

/** Places an owned tab in the window of this extension's tabs (see openPlacedTab), moving it there from elsewhere. */
export async function placeTab(chromeApi, tabId, ownedTabIds) {
  const window = await ownWindow(chromeApi, new Set(ownedTabIds));
  if (window?.tabs.some(({ id }) => id === tabId)) return;
  const { id: windowId } = window ?? await newWindow(chromeApi);
  await chromeApi.tabs.move(tabId, { windowId, index: -1 });
}

/**
 * Gives a tab focus emulation (see above) and lays its page out at the primary display's work-area width, its height
 * the window's own (height 0), the emulation this extension gives a page through the debugger. Whether the extension
 * is attached to the tab is Chrome's record alone: a command it refuses because the extension is not attached
 * attaches, and is sent again. Detaching ends both.
 */
export async function emulateFocus(chromeApi, tabId) {
  const { width } = await workArea(chromeApi);
  const emulate = async () => {
    await chromeApi.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    await chromeApi.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride',
      { width, height: 0, deviceScaleFactor: 0, mobile: false });
  };
  try {
    await emulate();
  } catch (error) {
    if (!notAttached(error)) throw error;
    await chromeApi.debugger.attach({ tabId }, '1.3');
    await emulate();
  }
}

/**
 * Ends a tab's emulation (see emulateFocus) by detaching from it; a tab the extension is not attached to has none to
 * end.
 */
export async function endFocusEmulation(chromeApi, tabId) {
  try {
    await chromeApi.debugger.detach({ tabId });
  } catch (error) {
    if (!notAttached(error)) throw error;
  }
}

/** Chrome's refusal of a debugger call to a tab the extension is not attached to. */
const notAttached = (error) => /is not attached to the tab/.test(String(error?.message));

/** The static page of this extension's window, known by its URL alone. */
const WINDOW_PAGE = 'window.html';

/** The primary display's work area: where a new window opens, and the width every driven page lays out at. */
async function workArea(chromeApi) {
  return (await chromeApi.system.display.getInfo()).find(({ isPrimary }) => isPrimary).workArea;
}

async function newWindow(chromeApi) {
  const { left, top, width, height } = await workArea(chromeApi);
  return chromeApi.windows.create({
    url: chromeApi.runtime.getURL(WINDOW_PAGE), left, top, width, height,
    focused: false, state: 'normal', type: 'normal',
  });
}

/**
 * The window that holds this extension's page, as the account-holder left it. Until a page commits, Chrome names it by
 * its pending URL alone, as it does a new window's page. A provider's page may open a tab of its own beside the
 * extension's tabs (a help page, a promo): that tab is never adopted or driven, and leaves the window the extension's.
 * A window without the extension's page is the extension's only while it holds nothing but the extension's tabs; one
 * holding any other tab is the account-holder's.
 */
async function ownWindow(chromeApi, owned) {
  const page = chromeApi.runtime.getURL(WINDOW_PAGE);
  const isPage = ({ url, pendingUrl }) => (pendingUrl ?? url) === page;
  return (await normalWindows(chromeApi)).find(({ tabs = [] }) => tabs.length > 0 &&
    (tabs.some(isPage) || tabs.every((tab) => owned.has(tab.id))));
}

async function normalWindows(chromeApi) {
  return (await chromeApi.windows.getAll({ windowTypes: ['normal'], populate: true }))
    .filter((window) => !window.incognito);
}

/** A primary-button press at a point: its button going down, then up. */
const PRESS = Object.freeze(['mousePressed', 'mouseReleased']);
/**
 * The keys a page's input may send (those a menu is opened, moved in, chosen from and closed with), each with its
 * virtual key code: a key event without it reaches the page as keyCode 0, which Chrome's own popovers and dialogs, and
 * a page's keyCode readers, ignore.
 */
const KEYS = new Map([['Enter', 13], ['Escape', 27], ['ArrowLeft', 37], ['ArrowUp', 38], ['ArrowRight', 39],
  ['ArrowDown', 40]]);

/** The one way this extension moves or presses the mouse on a tab: a debugger mouse event at a point of its page. */
function mouse(chromeApi, tabId, type, { x, y }) {
  return chromeApi.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent',
    { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
}

/** A started press always releases, whatever its press answered. */
async function press(chromeApi, tabId, point) {
  try { await mouse(chromeApi, tabId, PRESS[0], point); } finally { await mouse(chromeApi, tabId, PRESS[1], point); }
}

/**
 * A drag's steps are this far apart: a page draws its drop layer after the drag enters (a frame later), and Chrome sends
 * the drag's later events to whatever the page draws under the point by then, as it does for a person's drag.
 */
const DRAG_STEP_MS = 100;
/** The drag moves over the page this many times between entering and dropping. */
const DRAG_OVERS = 2;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Drops files from disk at a point of a tab as Chrome's own file drag does (Input.dispatchDragEvent): it enters, moves
 * over the page, then drops, offering only a copy. Chrome reads each file from its path and names it by the path's last
 * part. A drag that does not reach its drop is cancelled, so the page is left with no drag in progress.
 */
async function dropFiles(chromeApi, tabId, { x, y }, files) {
  const drag = (type) => chromeApi.debugger.sendCommand({ tabId }, 'Input.dispatchDragEvent',
    { type, x, y, data: { items: [], files: [...files], dragOperationsMask: 1 } });
  let dropped = false;
  try {
    await drag('dragEnter');
    for (let over = 0; over < DRAG_OVERS; over += 1) {
      await wait(DRAG_STEP_MS);
      await drag('dragOver');
    }
    await wait(DRAG_STEP_MS);
    dropped = true;
    await drag('drop');
  } finally {
    if (!dropped) await drag('dragCancel').catch(() => {});
  }
}

/** Only the checked completed report collect calls this; no arbitrary debugger command is accepted. */
export async function pressReportExportControl(chromeApi, tabId, point) {
  await press(chromeApi, tabId, point);
}

/**
 * The worker's record of whether it sent a submit's Send press, the one owner of that fact, and of the files that
 * submit attaches (the paths the app wrote, as its request names them), the only files a drop on its tab carries. Each operation takes a
 * record (`begin`); a submit's opens as the worker delivers the submit to its tab (`open`), naming the request, and so
 * does an observation's, with no files (it presses Send again for a turn its page still holds unsent; its record of the
 * press is read by no one, as a reading cannot say whether its turn went, see failedClosed), and
 * every record closes as the worker answers its operation, whatever answers (`close`). A press its page names as that
 * submit's Send is sent only while its record is open, and the worker records it, then sends it (`press`), so the
 * worker's own answer says whether the turn may have been sent (`pressed`), and a Send asked for once it answered is
 * refused.
 */
export function createSendWindows() {
  const open = new Map();
  return {
    // A record opens once and closes for good: one closed (its operation answered) before it opened never opens, and
    // one opened again keeps the press it recorded.
    begin() {
      let window;
      let closed = false;
      return {
        open(tabId, requestId, files = []) {
          if (closed || window) return;
          window = { tabId, requestId, files: Object.freeze([...files]), pressed: false };
          open.set(tabId, window);
        },
        get pressed() { return window?.pressed === true; },
        close() {
          closed = true;
          if (window && open.get(window.tabId) === window) open.delete(window.tabId);
        },
      };
    },
    /** The files the open submit `requestId` on `tabId` attaches, the paths the app wrote; none for any other. */
    files(tabId, requestId) {
      const window = open.get(tabId);
      return window?.requestId === requestId ? window.files : [];
    },
    press(tabId, requestId) {
      const window = open.get(tabId);
      if (window?.requestId !== requestId) return false;
      window.pressed = true;
      return true;
    },
  };
}

/**
 * The input a page's content script asks the worker to send its own tab (see PAGE_PRESS_MESSAGE): a press or a hover at
 * a point of the page, a drop of its submit's files there, or one listed key. Only this extension's script in the top frame of a tab the extension owns is
 * answered, and the input is sent to that tab alone, as trusted input: Chrome delivers it to whatever the page draws
 * there, as a person's input. A press the page names as a submit's or an observation's Send (`send`, its request id)
 * is sent only while `sendWindows` holds that request open (see createSendWindows), and so is a drop: it carries a
 * submit's own files,
 * the ones the app wrote, never files a page names. Anything else is refused, sending nothing. No tab is
 * focused or made active.
 */
export async function pageInput(chromeApi, isOwned, message, sender, sendWindows) {
  const tabId = sender?.tab?.id;
  if (sender?.id !== chromeApi.runtime.id || sender.frameId !== 0 || !Number.isSafeInteger(tabId)) {
    return { refused: 'input comes only from this extension\'s script in a tab\'s top frame' };
  }
  if (!await isOwned(tabId)) return { refused: 'input goes only to a tab this extension owns' };
  const { kind, x, y, key, send } = message?.input ?? {};
  if (kind === 'key') {
    if (!KEYS.has(key)) return { refused: 'that key is not one a page\'s input may send' };
    const keyCode = KEYS.get(key);
    for (const type of ['keyDown', 'keyUp']) {
      await chromeApi.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent',
        { type, key, code: key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
    }
    return {};
  }
  if (!['press', 'hover', 'drop'].includes(kind)) return { refused: 'input is a press, a hover, a drop or a key' };
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return { refused: 'input names no point of the page' };
  }
  if (kind === 'drop') {
    const files = message.input.files === undefined ? sendWindows?.files(tabId, send) ?? [] : [];
    if (files.length === 0) {
      return { refused: 'a drop carries only the files of the submit the worker waits on, and names none itself' };
    }
    await dropFiles(chromeApi, tabId, { x, y }, files);
    return {};
  }
  // Checked and recorded at once, with nothing awaited before the input is sent.
  if (send !== undefined && (kind !== 'press' || sendWindows?.press(tabId, send) !== true)) {
    return { refused: 'a Send is pressed only while the worker waits for its submit\'s or observation\'s answer' };
  }
  await mouse(chromeApi, tabId, 'mouseMoved', { x, y });
  if (kind === 'press') await press(chromeApi, tabId, { x, y });
  return {};
}
