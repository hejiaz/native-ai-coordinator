// What a fixture provider page draws, as the page itself sees it: Chrome runs a page's animation frames only while it
// draws the page, and decides in the browser whether the page reads visible.
import { pageOf } from './providers.js';

/* eslint-disable no-undef -- drawing runs in the fixture page, not in Node. */
/**
 * In the fixture page: a count of animation frames; at each press of Send, what the page read of its visibility and
 * how many frames it had drawn by then; and every second a sample of its visibility, the frames drawn since the last
 * sample and over how long, and its viewport height, kept beside its viewport height at load. A hidden page's own
 * timers wake once a minute after the harness's grace (see chrome.js), so the second is a worker's, whose timer Chrome
 * does not throttle with the page.
 */
function drawing() {
  let frames = 0;
  const draw = () => { frames += 1; requestAnimationFrame(draw); };
  requestAnimationFrame(draw);
  const samples = [];
  let last = { at: performance.now(), frames: 0 };
  const clock = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 1000);'])));
  clock.onmessage = () => {
    const at = performance.now();
    samples.push({
      t: Date.now(), ms: at - last.at, visibility: document.visibilityState, frames: frames - last.frames,
      height: innerHeight,
    });
    last = { at, frames };
  };
  window.drawing = { frames: () => frames, atSend: [], samples, heightAtLoad: innerHeight };
  addEventListener('click', ({ target }) => {
    if (target.closest?.('[data-send]')) window.drawing.atSend.push({ visibility: document.visibilityState, frames });
  }, true);
}
/* eslint-enable no-undef */

/** Provider `providerId`'s fixture page (see pageOf, with `options`), recording what it draws (see drawing). */
export function drawingPage(providerId, options) {
  return pageOf(providerId, options).replace('</body>', `<script>(${drawing})();</script></body>`);
}

/** The value of `func`, a function's source, run in the main world of tab `tabId`'s page by the bridge's extension. */
export function inTabPage({ browser, extensionId }, tabId, func) {
  return browser.inWorker(extensionId, `chrome.scripting.executeScript({ target: { tabId: ${tabId} }, world: 'MAIN',
    func: ${func} }).then(([reading]) => reading.result)`);
}
