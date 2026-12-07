// How a report export's point crosses one frame: from the viewport of a frame's document to the viewport of the
// document that embeds it. The report's control sits in frames of another origin than the chat page, so each side maps
// the hops it can read: the report frame script its own frames' (report-frame.js), the chat page's content script the
// last one, into the chat page (content-script.js). Both run this one rule, declared before each of them in the
// manifest, so neither keeps a copy of its own. A classic script: it only names the rule on the world's global.
globalThis.nativeAiFramePoint = (embedding, point) => {
  if (!embedding?.offsetWidth || !embedding.offsetHeight ||
      !embedding.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
    throw new Error('report export frame is invisible or unreadable');
  // A transform that rotates, skews or mirrors the frame cannot be mapped by its bounds alone.
  const view = embedding.ownerDocument.defaultView;
  for (let ancestor = embedding; ancestor; ancestor = ancestor.parentElement ?? ancestor.getRootNode().host) {
    const transform = new view.DOMMatrixReadOnly(view.getComputedStyle(ancestor).transform);
    if (!transform.is2D || transform.b !== 0 || transform.c !== 0 || transform.a <= 0 || transform.d <= 0)
      throw new Error('report export frame transform cannot be mapped safely');
  }
  const bounds = embedding.getBoundingClientRect();
  const mapped = { x: bounds.left + (embedding.clientLeft + point.x) * bounds.width / embedding.offsetWidth,
    y: bounds.top + (embedding.clientTop + point.y) * bounds.height / embedding.offsetHeight };
  // The point must land on the frame itself in the embedding document: nothing drawn over it there takes the press.
  if (!Number.isFinite(mapped.x) || !Number.isFinite(mapped.y) ||
      view.document.elementFromPoint(mapped.x, mapped.y) !== embedding)
    throw new Error('report export frame is covered or outside its viewport');
  return mapped;
};
