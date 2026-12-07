// A fixture provider page for the real-Chrome tests: provider markup, and the timing a real provider page showed. It
// draws its app late and its model picker later still, drops presses while it starts, opens a menu only on a primary
// press and lists its entries a moment later, keeps its editor's own text (a saved draft from load) and renders Send
// from it, mints its conversation by pushState, holds a print-drawn transcript while hidden, and answers each turn
// with the reply it is given, at once or streamed a paragraph at a time, showing a busy control in Send's place until
// it has. These pages prove timing and glue; the markup comes from the shipped contracts' own selectors.

/**
 * The page as HTML: `app` (the markup the page draws, with data-* hooks for this script) and `behaviour` (see
 * pageScript). Every hook is a data-* attribute no contract selector names.
 */
export function providerPage({ title = 'fixture', app, behaviour = {} }) {
  return `<!doctype html><html><head><title>${title}</title></head><body>` +
    `<template data-app-template>${app}</template><div data-app></div>` +
    `<script>(${pageScript})(${JSON.stringify(behaviour)});</script></body></html>`;
}

/* eslint-disable no-undef -- pageScript runs in the fixture page, not in Node. */
function pageScript(behaviour) {
  const config = {
    renderDelayMs: 0, pickerDelayMs: 0, ignorePressesMs: 0, menuDelayMs: 50, toggleDelayMs: 0, editor: 'field',
    editorDelayMs: 30, send: 'always',
    sendDisabledClass: null, draft: null, pasteAttachOver: null, sendOnlyWhenVisible: false, takesDrops: true, uploadMs: 0, uploadDisablesSend: false,
    paintGated: false,
    placeholder: null, minted: null, mintDelayMs: 800, replyDelayMs: 300, replyHtml: null, streamMs: 0, busyHtml: null,
    menus: {}, transcriptHtml: '', lateTranscriptHtml: '', lateTranscriptMs: 0, overlay: null, staleExpanded: false, opensTab: false, wrapApp: false,
    accountDelaysMs: null, withdrawMs: null, notice: null,
    ...behaviour,
  };
  const loadedAt = performance.now();
  // What the page received, for a test to read: presses, keys, writes its editor took, sends, and what its composer
  // holds. It is also kept on the document, where a reader outside the page's own world can see it.
  // `untrusted` counts the press, hover and key events a script dispatched, which a page can tell apart from a person's
  // input and ignore; `stray` names each press that reached something no test means to press (see PRESSABLE), and
  // `strayFocus` each such element a press moved focus to (not one the page focused itself, as showModal() does).
  // `width` is the page's width as it drew its app, `openMenus` the menus it shows open now, and `views` how often a
  // menu of two views was switched to its entries; `buttonPresses` counts the presses each menu button took, and
  // `pressesWhileOpen` those that reached a button whose menu was open.
  const log = { presses: 0, ignoredPresses: 0, keys: [], toggles: 0, sends: 0, sent: [], writes: 0, composer: '',
    attachments: 0, dropped: [], sentFiles: [], refusedUploading: 0, untrustedDrags: 0, untrusted: 0, stray: [], strayFocus: [], overlayClosed: 0, tabsOpened: 0, escapeKeyCodes: [], widths: [],
    openMenus: [], views: 0, buttonPresses: {}, pressesWhileOpen: 0, loads: 0, withdrawn: 0 };
  // Each load of a page of the origin, counted in its storage: the first load is 1.
  log.loads = Number(localStorage.getItem('fixtureLoads') ?? 0) + 1;
  localStorage.setItem('fixtureLoads', String(log.loads));
  window.fixtureLog = log;
  // Kept in the origin's storage too, for a page a tab closed (an identify's) to be read from another of its origin.
  const record = () => {
    document.documentElement.dataset.fixtureLog = JSON.stringify(log);
    localStorage.setItem('fixtureLog', JSON.stringify(log));
  };
  for (const event of ['pointerdown', 'keydown', 'input', 'click']) {
    addEventListener(event, () => setTimeout(record), true);
  }
  const PRESSABLE = '[data-menu-button], [data-menu] *, [data-send], [data-toggle], [data-editor], [data-editor] *, ' +
    '[data-overlay-close], [role="group"] button';
  for (const event of ['pointerdown', 'mousedown', 'click', 'keydown', 'mouseenter', 'pointerenter']) {
    addEventListener(event, (input) => { if (!input.isTrusted) log.untrusted += 1; }, true);
  }
  // Read where the page's own handlers are, below the window (a React root): a press stopped at the window as it
  // arrived (the content script's, see content-script.js) reaches none of them.
  document.addEventListener('pointerdown', (input) => {
    if (!input.target.closest?.(PRESSABLE)) log.stray.push(input.target.outerHTML.slice(0, 80));
  }, true);
  // A press moves focus in the task its pointerdown arrives in; the window's listener here was added before the
  // content script's, so it sees each press, a stopped one too.
  let pressing = false;
  addEventListener('pointerdown', (input) => {
    if (!input.isTrusted) return;
    pressing = true;
    setTimeout(() => { pressing = false; });
  }, true);
  document.addEventListener('focusin', (input) => {
    if (pressing && !input.target.closest?.(PRESSABLE)) log.strayFocus.push(input.target.outerHTML.slice(0, 80));
  }, true);
  // The key code each Escape reached the page with, which a native popover, a modal dialog and keyCode readers act on.
  addEventListener('keydown', (input) => { if (input.key === 'Escape') log.escapeKeyCodes.push(input.keyCode); }, true);
  // The editor's own text, its lines split by '\n'; a saved draft is there from load.
  let model = config.draft ?? '';
  // Where a rich editor's caret is in its own text, once a write placed it.
  let caret = null;
  // Turns sent and not yet answered in full, during which a page with a busy control shows it in Send's place.
  let replying = 0;
  // The keys the page has given the messages it drew (see keyed).
  let units = 0;
  const held = [];
  const $ = (selector) => document.querySelector(selector);

  // Each width the page was laid out at, in order.
  const laidOut = () => { if (log.widths.at(-1) !== innerWidth) log.widths.push(innerWidth); };
  addEventListener('resize', () => {
    laidOut();
    record();
  });

  function draw() {
    laidOut();
    record();
    const app = $('template[data-app-template]').content.cloneNode(true);
    if (config.wrapApp) {
      // A redesign that wraps the whole app in containers of new, hashed class names.
      const outer = document.createElement('div');
      outer.className = 'x9f3a-shell';
      const inner = document.createElement('section');
      inner.className = 'q72kd-layout';
      inner.append(app);
      outer.append(inner);
      $('[data-app]').replaceChildren(outer);
    } else $('[data-app]').replaceChildren(app);
    // A conversation the page opened at shows its earlier turns as drawn; a print-drawn one draws them when shown.
    const earlier = document.createElement('template');
    earlier.innerHTML = config.transcriptHtml;
    for (const turn of [...earlier.content.children]) show(turn);
    // Its newest turns a conversation may draw a while after its app and account (`lateTranscriptHtml`).
    if (config.lateTranscriptHtml) {
      setTimeout(() => {
        const late = document.createElement('template');
        late.innerHTML = config.lateTranscriptHtml;
        for (const turn of [...late.content.children]) show(turn);
      }, config.lateTranscriptMs);
    }
    wireMenus();
    wireToggles();
    wireEditor();
    renderEditor();
    // A popup drawn as the pointer first reaches a control (`onPointerAt`, a hover card or a promo tied to it) is
    // drawn after the page measured the press's point and before the press arrives.
    if (config.overlay?.onPointerAt) {
      const show = (event) => {
        if (!event.target.closest?.(config.overlay.onPointerAt)) return;
        removeEventListener('pointermove', show, true);
        drawOverlay();
      };
      addEventListener('pointermove', show, true);
    } else if (config.overlay) setTimeout(drawOverlay, config.overlay.delayMs ?? 0);
    if (config.editor === 'model') $('[data-editor]').focus();
    lateAccount();
    if (config.notice !== null) {
      // A live region the page keeps in its body, empty until it announces something, as Angular CDK's live announcer
      // is drawn on every kept gemini.google.com page.
      const announcer = document.createElement('div');
      announcer.className = 'cdk-live-announcer-element cdk-visually-hidden';
      announcer.setAttribute('aria-atomic', 'true');
      announcer.setAttribute('aria-live', 'polite');
      announcer.dataset.announcer = '';
      document.body.append(announcer);
    }
    if (config.pickerDelayMs) {
      const picker = $('[data-menu-button="model"]');
      const slot = document.createComment('model picker');
      picker.replaceWith(slot);
      setTimeout(() => slot.replaceWith(picker), config.pickerDelayMs);
    }
  }

  // The account (the app's [data-late-account] part, unwrapped as it is drawn) is drawn as long after the app as the
  // delay of this load (`accountDelaysMs`, the nth for the origin's nth load, the last for any later one), or never
  // where that delay is null.
  function lateAccount() {
    const holder = $('[data-late-account]');
    if (!holder) return;
    const account = [...holder.childNodes];
    const slot = document.createComment('account');
    holder.replaceWith(slot);
    const delays = config.accountDelaysMs;
    const delay = delays[Math.min(log.loads, delays.length) - 1];
    if (delay !== null) setTimeout(() => slot.replaceWith(...account), delay);
  }

  // A popup drawn over the whole page, as a promo, a toast, a cookie banner or a sign-in dialog is: every press lands on
  // it until its close control (data-overlay-close), if it has one, removes it, or Escape does, where `escapes`. One
  // that leaves on its own (`leavesAfterMs`) is drawn, in every page of the origin, until that long after it was first.
  // A <dialog> or a popover the page keeps in its DOM closed (`kept`) is appended and never opened.
  function drawOverlay() {
    const { leavesAfterMs } = config.overlay;
    let until;
    if (leavesAfterMs !== undefined) {
      until = Number(localStorage.getItem('fixtureOverlayUntil')) || Date.now() + leavesAfterMs;
      localStorage.setItem('fixtureOverlayUntil', String(until));
      if (Date.now() >= until) return;
    }
    const holder = document.createElement('div');
    holder.innerHTML = config.overlay.html;
    const overlay = holder.firstElementChild;
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.2)';
    
    // A page built on Radix (chatgpt.com, grok.com) hides every other part of itself from assistive technology while
    // its modal layer is open, as grok.com's menu does in the 2026-10-14 capture, and shows them again as it closes.
    const hidden = config.overlay.hidesOthers ? [...document.body.children] : [];
    for (const part of hidden) part.setAttribute('aria-hidden', 'true'), part.setAttribute('data-aria-hidden', 'true');
    const showOthers = () => {
      for (const part of hidden) part.removeAttribute('aria-hidden'), part.removeAttribute('data-aria-hidden');
    };
    const close = () => {
      if (!overlay.isConnected) return;
      log.overlayClosed += 1;
      overlay.remove();
      showOthers();
    };
    if (until !== undefined) setTimeout(() => { overlay.remove(); showOthers(); }, until - Date.now());
    overlay.querySelector('[data-overlay-close]')?.addEventListener('click', close);
    if (config.overlay.escapes) {
      addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); }, true);
    }
    document.body.append(overlay);
    if (config.overlay.kept) return;
    // A native popover is shown in the top layer, and Chrome itself hides it on Escape (a light-dismiss popover).
    if (overlay.hasAttribute('popover')) {
      Object.assign(overlay.style, { margin: '0', width: '100vw', height: '100vh', border: '0' });
      overlay.addEventListener('toggle', (event) => { if (event.newState === 'closed') log.overlayClosed += 1; });
      overlay.showPopover();
    }
    // A <dialog> is opened as the page opens a modal one, by showModal(): Chrome itself closes it on Escape.
    if (overlay.tagName === 'DIALOG') {
      Object.assign(overlay.style, { margin: '0', width: '100vw', height: '100vh', maxWidth: 'none', maxHeight: 'none' });
      overlay.addEventListener('close', () => { log.overlayClosed += 1; });
      overlay.showModal();
    }
  }

  // The menus open now, the last opened last. Escape closes the last, wherever focus is, as a page's dismissable layers
  // do.
  const opened = [];
  addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && opened.length > 0) closeMenu(opened.at(-1));
  });

  // Wires each menu button.
  function wireMenus() {
    for (const button of document.querySelectorAll('[data-menu-button]')) {
      // A stale expanded state reads open while no menu is drawn.
      button.setAttribute('aria-expanded', String(config.staleExpanded));
      const menu = config.menus[button.dataset.menuButton];
      showChosen(button, menu);
      button.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        if (performance.now() - loadedAt < config.ignorePressesMs) {
          log.ignoredPresses += 1;
          return;
        }
        log.presses += 1;
        const name = button.dataset.menuButton;
        log.buttonPresses[name] = (log.buttonPresses[name] ?? 0) + 1;
        // A press on the button of a menu it shows open shuts it on a real page.
        if (opened.includes(button)) log.pressesWhileOpen += 1;
        if (config.opensTab && log.tabsOpened === 0) {
          // A press that also opens a page of the provider's in a new tab, as a promo link does.
          log.tabsOpened += 1;
          window.open(`${location.origin}/promo`, '_blank');
        }
        button.setAttribute('aria-expanded', 'true');
        if (!opened.includes(button)) opened.push(button);
        setTimeout(() => listEntries(button, menu), config.menuDelayMs);
      });
      button.addEventListener('keydown', (event) => { log.keys.push(event.key); });
    }
  }

  // What a menu's button shows of its chosen entry (`menu.button`): its label by `attribute`, or the text of its `part`,
  // each its `template` with the entry's name for {name}, or that name without its version ("Neon" of "4 Neon") for
  // {short}.
  function showChosen(button, menu) {
    const shows = menu?.button;
    if (!shows || menu.checked === undefined) return;
    const text = shows.template.replaceAll('{name}', menu.checked)
      .replaceAll('{short}', menu.checked.replace(/^\d+(?:\.\d+)* /, ''));
    if (shows.attribute) button.setAttribute(shows.attribute, text);
    else button.querySelector(shows.part).textContent = text;
  }

  // A menu shows its `html`, or lists its `entries`, each drawn as its `entryHtml` (its {name}, {checked} and {index}
  // filled in) or as a menuitemradio of its name. A menu closed before it drew draws nothing. A menu of two `views`
  // first shows a view of its own, as chatgpt.com's model menu was seen to on 2026-11-23: a "Select model" view toggle
  // naming the chosen model, and Power; its entries are drawn beside it under aria-hidden, out of sight, until the
  // toggle is pressed.
  function listEntries(button, menu) {
    const list = $(`[data-menu="${button.dataset.menuButton}"]`);
    if (!menu || !opened.includes(button)) return;
    if (menu.html) {
      list.innerHTML = menu.html;
      recordMenus();
      return;
    }
    const entries = menu.entries.map((entry, index) => {
      const holder = document.createElement('template');
      holder.innerHTML = menu.entryHtml ? menu.entryHtml.replaceAll('{name}', entry.name)
        .replaceAll('{checked}', String(entry.name === menu.checked)).replaceAll('{index}', String(index))
        : `<div role="${entry.role ?? 'menuitemradio'}"><span></span>${entry.description ? '<small></small>' : ''}</div>`;
      const item = holder.content.firstElementChild;
      if (!menu.entryHtml) {
        if (entry.role !== 'menuitem') item.setAttribute('aria-checked', String(entry.name === menu.checked));
        item.querySelector('span').textContent = entry.name;
        if (entry.description) item.querySelector('small').textContent = entry.description;
      }
      for (const [name, value] of Object.entries(entry.attributes ?? {})) item.setAttribute(name, value);
      item.addEventListener('click', () => {
        // An entry the page does not take (`refused`) closes the menu and leaves the chosen one as it was.
        if (!entry.refused) {
          menu.checked = entry.name;
          showChosen(button, menu);
        }
        if (entry.shows) $(`[data-shows="${entry.shows}"]`).hidden = false;
        closeMenu(button);
      });
      return item;
    });
    if (!menu.views) list.replaceChildren(...entries);
    else {
      const summary = document.createElement('div');
      summary.innerHTML = '<div role="menuitem" aria-label="Select model" data-model-picker-view-toggle="true" ' +
        'tabindex="0"><div data-menu-row-content><span></span></div></div>' +
        '<div role="menuitem" aria-label="Power" tabindex="0">Power</div>';
      summary.querySelector('span').textContent = menu.checked;
      const choices = document.createElement('div');
      choices.setAttribute('aria-hidden', 'true');
      choices.style.visibility = 'hidden';
      choices.append(...entries);
      summary.querySelector('[data-model-picker-view-toggle]').addEventListener('click', () => {
        log.views += 1;
        summary.hidden = true;
        choices.setAttribute('aria-hidden', 'false');
        choices.style.visibility = '';
      });
      list.replaceChildren(summary, choices);
    }
    recordMenus();
  }

  // Closes a menu.
  function closeMenu(button) {
    if (opened.includes(button)) opened.splice(opened.indexOf(button), 1);
    button.setAttribute('aria-expanded', String(config.staleExpanded));
    const list = $(`[data-menu="${button.dataset.menuButton}"]`);
    list.replaceChildren();
    recordMenus();
  }

  function recordMenus() {
    log.openMenus = opened.map((open) => open.dataset.menuButton);
    record();
  }

  // A toggle re-renders a while after its press, as its page's state settles.
  function wireToggles() {
    for (const toggle of document.querySelectorAll('[data-toggle]')) {
      toggle.addEventListener('click', () => {
        log.toggles += 1;
        setTimeout(() => {
          toggle.setAttribute('aria-pressed', String(toggle.getAttribute('aria-pressed') !== 'true'));
        }, config.toggleDelayMs);
      });
    }
  }

  // The editor keeps its own text. A field takes any input event. A rich editor (`model`, as a Lexical one behaves)
  // focuses itself at load and knows the selection only as the page last reported it (selectionchange, a task after the
  // selection moves). It takes typing only where the typing replaced that selection, and draws its own text again over
  // anything else (text set on the element, a deletion, typing at a selection it never saw). Typed lines land as one
  // paragraph; a paste over that selection keeps them, and a line break asked for by beforeinput lands at its caret.
  // A paste longer than `pasteAttachOver` becomes an attachment beside the composer, the editor's text unchanged, as
  // kimi.ai is read to have taken a 5,460-character brief (see providers.js; unproven at any other length).
  function wireEditor() {
    const editor = $('[data-editor]');
    wireDrops(editor);
    if (config.editor === 'model') {
      wireModel(editor);
      return;
    }
    editor.addEventListener('input', () => {
      log.writes += 1;
      model = 'value' in editor ? editor.value : editor.textContent;
      setTimeout(renderEditor, config.editorDelayMs);
    });
    new MutationObserver(() => setTimeout(renderEditor, config.editorDelayMs))
      .observe(editor, { childList: true, characterData: true, subtree: true });
  }

  // Files dropped on the composer (`takesDrops`) are read and drawn by name beside it, as a provider's upload card is,
  // and go with the next turn sent. `takesDrops: 'layer'` is a page that takes a drop only on a layer it draws over
  // itself a frame after a person's drag enters it, preventing every drag event's default everywhere else: what
  // gemini.google.com, kimi.ai and claude.ai showed a script-made drop (2026-11-29, every default prevented, no file
  // shown). A drag a script made (`untrustedDrags`) is never taken: a page can tell it from a person's.
  // `uploadMs` is a page that uploads each dropped file for that long, its card spinning by a CSS animation meanwhile,
  // and whose Send refuses while one uploads, keeping the text (`refusedUploading`), as chat.z.ai's Open WebUI does
  // (seen 2026-12-01). `uploadSpins: false` draws no spinner while it uploads: nothing on the page but its refusal tells
  // that it still uploads. `cardAnimates` is a card that animates for as long as it is shown, upload or not (a
  // thumbnail's shimmer), whose page takes a Send at once (claude.ai refused no send on 2026-12-01; the app read its
  // card as still uploading). `uploadDisablesSend` is a page that disables Send while a file uploads, as chatgpt.com
  // did just after a turn's files were attached (2026-11-29).
  let attached = [];
  let uploading = 0;
  function takeFiles(files, editor) {
    for (const file of files) {
      const card = document.createElement('div');
      card.dataset.attachment = '';
      card.textContent = file.name;
      editor.before(card);
      if (config.uploadMs || config.cardAnimates) {
        if (!document.getElementById('fixture-spin')) {
          const style = document.createElement('style');
          style.id = 'fixture-spin';
          style.textContent = '@keyframes fixture-spin { to { transform: rotate(360deg); } }';
          document.head.append(style);
        }
        const spinner = document.createElement('span');
        spinner.style.cssText = 'display:inline-block;width:8px;height:8px;border:1px solid;' +
          'animation:fixture-spin .75s linear infinite';
        if (config.cardAnimates || config.uploadSpins !== false) card.prepend(spinner);
        if (config.uploadMs) {
          uploading += 1;
          renderSend();
          setTimeout(() => {
            if (!config.cardAnimates) spinner.remove();
            uploading -= 1;
            renderSend();
          }, config.uploadMs);
        }
      }
      attached.push(file.name);
      // Kept in the drop's order: the files' reads finish in any order.
      const at = log.dropped.push(undefined) - 1;
      void file.text().then((text) => {
        log.dropped[at] = { name: file.name, type: file.type, text };
        record();
      });
    }
  }
  function wireDrops(editor) {
    for (const type of ['dragenter', 'dragover', 'drop']) {
      addEventListener(type, (event) => {
        if (!event.isTrusted) log.untrustedDrags += 1;
        if (config.takesDrops === 'layer') event.preventDefault();
      }, true);
    }
    if (config.takesDrops === 'layer') {
      addEventListener('dragenter', (event) => {
        if (!event.isTrusted || document.querySelector('[data-drop-layer]')) return;
        requestAnimationFrame(() => {
          const layer = document.createElement('div');
          layer.dataset.dropLayer = '';
          layer.textContent = 'Drop files here';
          layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.05)';
          layer.addEventListener('drop', (drop) => {
            layer.remove();
            if (drop.isTrusted && drop.dataTransfer?.files.length) takeFiles(drop.dataTransfer.files, editor);
          });
          document.body.append(layer);
        });
      });
      return;
    }
    const composer = editor.closest('form') ?? editor.parentElement;
    for (const type of ['dragenter', 'dragover']) {
      composer.addEventListener(type, (event) => { if (config.takesDrops && event.isTrusted) event.preventDefault(); });
    }
    composer.addEventListener('drop', (event) => {
      if (!config.takesDrops || !event.isTrusted || !event.dataTransfer?.files.length) return;
      event.preventDefault();
      takeFiles(event.dataTransfer.files, editor);
    });
  }

  function wireModel(editor) {
    let seen = null;
    // The selection seen before this task's typing, until the editor takes the typing as the task ends.
    let typed = null;
    document.addEventListener('selectionchange', () => { seen = selectionIn(editor); });
    editor.addEventListener('input', (event) => {
      if (event.inputType !== 'insertText' || typed) return;
      typed = { at: seen };
      queueMicrotask(() => {
        take(editor, typed.at);
        typed = null;
        renderEditor();
      });
    });
    editor.addEventListener('paste', (event) => {
      event.preventDefault();
      const text = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
      if (config.pasteAttachOver !== null && text.length > config.pasteAttachOver) {
        log.attachments += 1;
        const card = document.createElement('div');
        card.dataset.attachment = '';
        card.textContent = `Pasted text, ${text.length} characters`;
        editor.before(card);
      } else if (seen) write(seen, text);
      renderEditor();
    });
    editor.addEventListener('beforeinput', (event) => {
      if (!['insertLineBreak', 'insertParagraph'].includes(event.inputType) || caret === null) return;
      event.preventDefault();
      model = `${model.slice(0, caret)}\n${model.slice(caret)}`;
      caret += 1;
      log.writes += 1;
      renderEditor();
    });
    new MutationObserver(() => { if (!typed) renderEditor(); })
      .observe(editor, { childList: true, characterData: true, subtree: true });
  }

  // The editor's text as the page shows it: a paragraph per line.
  function shownLines(editor) {
    return [...editor.children].map((paragraph) => paragraph.textContent).join('\n');
  }

  // Where a point lies in the editor's text as shown, line breaks counted; none outside the editor.
  function pointIn(editor, node, offset) {
    const paragraphs = [...editor.children];
    const before = (count) => paragraphs.slice(0, count).reduce((sum, paragraph) => sum + paragraph.textContent.length + 1, 0);
    if (node === editor) return offset === 0 ? 0 : before(offset) - 1;
    const line = paragraphs.findIndex((paragraph) => paragraph.contains(node));
    if (line < 0) return null;
    const upTo = document.createRange();
    upTo.setStart(paragraphs[line], 0);
    upTo.setEnd(node, offset);
    return before(line) + upTo.toString().length;
  }

  // Where the selection lies in the editor's text; none outside it.
  function selectionIn(editor) {
    const selection = document.getSelection();
    const range = selection.rangeCount ? selection.getRangeAt(0) : null;
    if (!range) return null;
    const start = pointIn(editor, range.startContainer, range.startOffset);
    const end = pointIn(editor, range.endContainer, range.endOffset);
    return start === null || end === null ? null : { start, end };
  }

  // Typing is taken where the page's text is the editor's own with only the selection `at` replaced.
  function take(editor, at) {
    const shown = shownLines(editor);
    if (!at || at.end > model.length) return;
    const kept = model.length - at.end;
    if (shown.length < at.start + kept || !shown.startsWith(model.slice(0, at.start)) ||
      !shown.endsWith(model.slice(at.end))) return;
    write(at, shown.slice(at.start, shown.length - kept));
  }

  // Writes `text` over the selection `at` (see selectionIn) of the editor's own text, its caret after it.
  function write(at, text) {
    log.writes += 1;
    model = model.slice(0, at.start) + text + model.slice(at.end);
    caret = at.start + text.length;
  }

  // Puts the selection at the editor's caret, as an editor that draws its own text keeps it where it wrote.
  function placeCaret(editor) {
    if (caret === null || document.activeElement !== editor) return;
    const line = model.slice(0, caret).split('\n').length - 1;
    const column = caret - (model.lastIndexOf('\n', caret - 1) + 1);
    const paragraph = editor.children[line];
    if (!paragraph) return;
    const range = document.createRange();
    if (paragraph.firstChild?.nodeType === Node.TEXT_NODE) range.setStart(paragraph.firstChild, column);
    else range.setStart(paragraph, 0);
    range.collapse(true);
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function renderEditor() {
    const editor = $('[data-editor]');
    if (!editor) return;
    log.composer = model;
    if (config.editor === 'model') {
      // A paragraph per line; an empty one holds a line break, so the caret has somewhere to be.
      const lines = model.split('\n').map((line) => {
        const paragraph = document.createElement('p');
        if (line) paragraph.textContent = line;
        else paragraph.append(document.createElement('br'));
        return paragraph.outerHTML;
      }).join('');
      if (editor.innerHTML !== lines) {
        editor.innerHTML = lines;
        placeCaret(editor);
      }
    } else if ('value' in editor ? editor.value !== model : editor.textContent !== model) {
      if ('value' in editor) editor.value = model;
      else editor.textContent = model;
    }
    renderSend();
  }

  // Send renders from the editor's own text: always, only once it holds text, or never; disabled by class where the
  // page marks it so.
  function renderSend() {
    const slot = $('[data-send-slot]');
    if (!slot) return;
    if (config.busyHtml && replying > 0) {
      if (!slot.querySelector('[data-busy]')) slot.innerHTML = `<span data-busy>${config.busyHtml}</span>`;
      return;
    }
    slot.querySelector('[data-busy]')?.remove();
    const visible = config.send === 'always' || (config.send === 'whenText' && model.trim() !== '');
    const count = slot.querySelectorAll('[data-send]').length;
    if (!visible) {
      slot.replaceChildren();
      return;
    }
    if (count === 0) slot.append(sendButton());
    for (const send of slot.querySelectorAll('[data-send]')) {
      if (config.sendDisabledClass) send.classList.toggle(config.sendDisabledClass, model.trim() === '');
      if (config.uploadDisablesSend) send.disabled = uploading > 0;
    }
  }

  function sendButton() {
    const send = $('template[data-send-template]').content.firstElementChild.cloneNode(true);
    send.setAttribute('data-send', '');
    send.addEventListener('click', (event) => {
      event.preventDefault();
      if (config.sendDisabledClass && send.classList.contains(config.sendDisabledClass)) return;
      if (config.sendOnlyWhenVisible && document.visibilityState !== 'visible') return;
      if (uploading > 0) {
        log.refusedUploading += 1;
        record();
        return;
      }
      sendTurn();
    });
    return send;
  }

  function sendTurn() {
    log.sends += 1;
    log.sent.push(model);
    log.sentFiles.push(attached);
    attached = [];
    for (const card of document.querySelectorAll('[data-attachment]')) card.remove();
    const turn = $('template[data-user-template]').content.firstElementChild.cloneNode(true);
    (turn.querySelector('[data-slot]') ?? turn).textContent = model;
    const text = model;
    model = '';
    renderEditor();
    show(turn);
    // A page that takes back a turn it drew (`withdrawMs` after it), its text back in the composer, and announces
    // `notice` in its live region.
    if (config.withdrawMs !== null) {
      setTimeout(() => {
        turn.remove();
        model = text;
        renderEditor();
        const announcer = $('[data-announcer]');
        if (announcer) announcer.textContent = config.notice;
        log.withdrawn += 1;
        record();
      }, config.withdrawMs);
    }
    if (config.minted && location.pathname !== new URL(config.minted).pathname) {
      if (config.placeholder) {
        history.pushState({}, '', config.placeholder);
        setTimeout(() => history.replaceState({}, '', config.minted), config.mintDelayMs);
      } else {
        history.pushState({}, '', config.minted);
      }
    }
    // Each turn is answered with the reply given for it: one for every turn, or the next of a list.
    const replyHtml = Array.isArray(config.replyHtml) ? config.replyHtml[log.sends - 1] : config.replyHtml;
    if (replyHtml) {
      replying += 1;
      renderSend();
      setTimeout(() => {
        const reply = document.createElement('template');
        reply.innerHTML = replyHtml;
        setTimeout(() => { replying -= 1; renderSend(); }, stream(reply.content.firstElementChild));
      }, config.replyDelayMs);
    }
  }

  // A reply streams where `streamMs` is set: drawn empty, then a paragraph at a time, `streamMs` apart. Answers how
  // long until its last paragraph shows. The terminal footer is drawn only after those paragraphs.
  function stream(reply) {
    const stateMarker = reply.querySelector('[data-fixture-terminal-state]');
    const stateAttribute = stateMarker?.getAttribute('data-fixture-terminal-state');
    const terminalState = stateMarker?.getAttribute(stateAttribute);
    if (stateMarker) stateMarker.removeAttribute(stateAttribute);
    const terminal = reply.querySelector('[data-fixture-terminal]');
    const terminalParent = terminal?.parentNode;
    terminal?.remove();
    const paragraphs = config.streamMs ? [...reply.querySelectorAll('p')].map((p) => [p, p.parentNode]) : [];
    for (const [paragraph] of paragraphs) paragraph.remove();
    show(reply);
    paragraphs.forEach(([paragraph, parent], index) => {
      setTimeout(() => parent.append(paragraph), config.streamMs * (index + 1));
    });
    const finishedAt = config.streamMs * paragraphs.length;
    if (stateMarker) setTimeout(() => stateMarker.setAttribute(stateAttribute, terminalState), finishedAt);
    if (terminal) setTimeout(() => terminalParent.append(terminal), finishedAt);
    return finishedAt;
  }

  // Each message the page draws carries its own key where its provider keys the unit it is drawn in: each `{unit}` in
  // an attribute of its markup becomes the next key.
  function keyed(element) {
    for (const node of [element, ...element.querySelectorAll('*')]) {
      for (const { name, value } of [...node.attributes]) {
        if (value.includes('{unit}')) node.setAttribute(name, value.replaceAll('{unit}', String(++units)));
      }
    }
    return element;
  }

  // A print-drawn transcript holds what it renders while hidden, and draws it when shown or about to print.
  function show(element) {
    held.push(keyed(element));
    if (!config.paintGated || document.visibilityState === 'visible') paint();
  }

  function paint() {
    const transcript = $('[data-transcript]');
    if (transcript) transcript.append(...held.splice(0));
  }

  addEventListener('beforeprint', paint);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') paint(); });
  if (config.renderDelayMs) setTimeout(draw, config.renderDelayMs);
  else draw();
}
