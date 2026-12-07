// ChatGPT's Deep research card draws its report in a frame of another origin, which the chat page's script cannot
// read: the card's iframe is a host page on *.web-sandbox.oaiusercontent.com, and the report is drawn in an about:blank
// frame of its own inside it. Chrome runs this script in the host page but not in that about:blank frame, which shares
// the host's origin, so the host reads it. The chat page asks with its contract's selectors (see frameReport in
// content-script.js); the host answers with the report's first line and its text as the Markdown the frame draws
// (reply-markdown.js), to the chat page alone. Asked to export for an export target, it names only the current
// control's geometry; the checked worker performs native input and names the resulting browser download (see
// dispatcher.js).
if (globalThis.nativeAiReportFrame !== true) {
  globalThis.nativeAiReportFrame = true;
  const PAGE_ORIGIN = 'https://chatgpt.com';

  globalThis.addEventListener('message', (event) => {
    const asked = event.data;
    if (asked?.type !== 'native-ai.report-request' && asked?.type !== 'native-ai.report-export-target') return;
    if (event.origin !== PAGE_ORIGIN || event.source !== globalThis.top) return;
    if (asked.type === 'native-ai.report-export-target') {
      let value;
      try { value = exportTarget(asked); } catch (error) { value = { error: error.message }; }
      globalThis.top.postMessage({ type: 'native-ai.report-export-target', requestId: asked.requestId, ...value }, PAGE_ORIGIN);
      return;
    }
    const status = find(asked.status);
    if (!status) return;
    globalThis.top.postMessage({
      type: 'native-ai.report',
      status: String(status.element.textContent ?? ''),
      text: globalThis.nativeAiReplyMarkdown(status.document.querySelector(asked.text)),
    }, PAGE_ORIGIN);
  });

  /** The first element the selector matches in this page or a frame of its own origin, with its document. */
  function find(selector) {
    const pending = [globalThis];
    while (pending.length > 0) {
      const frame = pending.shift();
      try {
        const element = frame.document.querySelector(selector);
        if (element) return { element, document: frame.document };
        for (let index = 0; index < frame.frames.length; index += 1) pending.push(frame.frames[index]);
      } catch {
        // An invalid selector, or a frame of another origin, whose document cannot be read.
      }
    }
    return undefined;
  }

  // The DOM owns the named target and geometry; only the checked tab's worker performs native input.
  function exportTarget(asked) {
    const pending = [globalThis], matches = [];
    while (pending.length) {
      const frame = pending.shift();
      try {
        for (const element of frame.document.querySelectorAll(asked.phase === 'menu' ? asked.menu : asked.item)) {
          if (asked.phase === 'item' && String(element.textContent ?? '').trim() !== asked.name) continue;
          const rect = element.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) matches.push(element);
        }
        for (let index = 0; index < frame.frames.length; index++) pending.push(frame.frames[index]);
      } catch { /* Another origin is not this report's document. */ }
    }
    if (matches.length > 1) throw new Error(`report export ${asked.phase} target is ambiguous`);
    // A control not drawn yet is no refusal, and the answer says so: the worker reads a PDF item again while the menu
    // has not drawn it.
    if (matches.length === 0) return { missing: true };
    const element = matches[0];
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') throw new Error('report export target is disabled');
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    let point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const hit = element.ownerDocument.elementFromPoint(point.x, point.y);
    if (!hit || !(element === hit || element.contains(hit))) throw new Error('report export target is covered or outside its viewport');
    // Each frame between the control and this page maps the point by the rule the chat page maps the last frame by.
    for (let frame = element.ownerDocument.defaultView; frame.document !== globalThis.document; frame = frame.parent) {
      point = globalThis.nativeAiFramePoint(frame.frameElement, point);
    }
    return point;
  }

}
