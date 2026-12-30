// Markdown parsing, sanitizing, and highlighting run here as ES modules so the
// preload can stay a pure IPC bridge in a sandboxed renderer (window.md). This
// file owns all tab/editor state; the main process is a stateless file service.

import { marked, Renderer } from '../node_modules/marked/lib/marked.esm.js';
import DOMPurify from '../node_modules/dompurify/dist/purify.es.mjs';
// highlight.js's own es/ entry points re-export a CommonJS build, which a
// browser can't load; the cdn-assets package ships the same common-language
// set as a single self-contained ES module.
import hljs from '../node_modules/@highlightjs/cdn-assets/es/highlight.min.js';

// Pure, DOM-free helpers live in pure.mjs so they can be unit-tested in Node.
import { assignLines, monotonicPoints, interpolate, syncedScrollTop, clampTocWidth, clampSplitFraction, comboToHtml, toEol, makeSlugger, normalizeEol, detectEol, samePath, stripBom, withBom, classifyImageSrc, smrDocUrl, classifyHref, resolveTheme, validLayout, suggestedName, cycleIndex, neighborAfterClose } from './pure.mjs';

// --- DOM handles -----------------------------------------------------------
const elContent = document.getElementById('content');
const elFilename = document.getElementById('filename');
const elToc = document.getElementById('toc');
const elTocList = document.getElementById('toc-list');
const elPreview = document.getElementById('preview-pane');
const elEditors = document.getElementById('editors');
const elTabs = document.getElementById('tabs');
const elDropOverlay = document.getElementById('drop-overlay');
const elDropMsg = elDropOverlay.querySelector('.drop-msg');
const btnTheme = document.getElementById('btn-theme');
const btnRemote = document.getElementById('btn-remote');
const btnToc = document.getElementById('btn-toc');
const btnNew = document.getElementById('btn-new');
const btnOpen = document.getElementById('btn-open');
const btnSave = document.getElementById('btn-save');
const btnLayout = document.getElementById('btn-layout');
const btnNewTab = document.getElementById('btn-newtab');
const btnHelp = document.getElementById('btn-help');
const linkLight = document.getElementById('hljs-light');
const linkDark = document.getElementById('hljs-dark');
const elBody = document.getElementById('body');
const elPanes = document.getElementById('panes');
const gutterToc = document.getElementById('gutter-toc');
const gutterSplit = document.getElementById('gutter-split');
const elHelp = document.getElementById('help-dialog');

// Platform-aware modifier label: ⌘ on macOS, Ctrl elsewhere.
const isMac = (window.md.platform || '') === 'darwin';
const MOD = isMac ? '⌘' : 'Ctrl';
// Tooltip form of a shortcut, matching what localizeShortcuts() does to the static
// titles in index.html: ⌘W on macOS, Ctrl+W elsewhere. Use it for any title built here.
const shortcutHint = (key) => (isMac ? `${MOD}${key}` : `${MOD}+${key}`);

// --- Tab state -------------------------------------------------------------
// Each tab keeps its own <textarea> in the DOM (hidden when inactive) so it owns
// a native undo stack, cursor, and scroll position. `saved` is the LF-normalized
// last-saved content; dirtiness is just (textarea value !== saved).
let tabs = [];
let activeId = null;
let nextId = 1;
let untitledCount = 0;
let lastDirtyCount = -1;

function getActiveTab() {
  return tabs.find((t) => t.id === activeId) || null;
}

// textarea.value is always LF (HTML spec), and we store `saved` as LF, so this
// comparison is EOL-agnostic and a freshly opened CRLF file is not "dirty".
function isDirty(tab) {
  return tab.el.value !== tab.saved;
}

// The text of a tab: its name, behind a bullet while it has unsaved edits.
function tabLabel(tab) {
  return (isDirty(tab) ? '• ' : '') + tab.name;
}

// --- Rendering -------------------------------------------------------------
const HEADINGS = 'h1, h2, h3, h4, h5, h6';

// Block elements carry the source lines they came from, for scroll sync. The attribute
// goes first in the tag, so one written in the document's own HTML can't override it.
// Raw HTML gets a start line only: a <div> may be closed by a much later token.
class LineRenderer extends Renderer {}
for (const kind of ['heading', 'paragraph', 'code', 'blockquote', 'list', 'listitem', 'table', 'hr', 'html']) {
  LineRenderer.prototype[kind] = function (token) {
    const html = Renderer.prototype[kind].call(this, token);
    if (token.line === undefined) return html; // inline html, or a token nested where lines aren't tracked
    const end = kind === 'html' ? '' : ` data-end-line="${token.endLine}"`;
    return html.replace(/^(\s*<[a-z][a-z0-9-]*)/i, `$1 data-line="${token.line}"${end}`);
  };
}

// Markdown → sanitized HTML string. Styles are dropped here (and blocked by the
// CSP) so a document can't restyle the app chrome; `input` stays allowed for
// GFM task-list checkboxes.
function parseMarkdown(md) {
  const tokens = assignLines(marked.lexer(md));
  const html = marked.parser(tokens, { ...marked.defaults, renderer: new LineRenderer() });
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target'],
    FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select'],
    FORBID_ATTR: ['style']
  });
}

// Syntax-highlight a code block → { value: html, language }.
function highlight(code, lang) {
  if (lang && hljs.getLanguage(lang)) {
    try {
      return { value: hljs.highlight(code, { language: lang }).value, language: lang };
    } catch (_) { /* fall through */ }
  }
  try {
    const r = hljs.highlightAuto(code);
    return { value: r.value, language: r.language || '' };
  } catch (_) {
    return { value: '', language: '' };
  }
}

// Re-highlighting every block on each keystroke is the bulk of a render, and
// most blocks don't change between renders, so memoize by language + source.
const HIGHLIGHT_CACHE_MAX = 500;
const highlightCache = new Map();
function highlightCached(code, lang) {
  const key = `${lang}\u0000${code}`;
  let res = highlightCache.get(key);
  if (!res) {
    if (highlightCache.size >= HIGHLIGHT_CACHE_MAX) highlightCache.clear();
    res = highlight(code, lang);
    highlightCache.set(key, res);
  }
  return res;
}

// Remote images are off until the user turns them on: fetching one tells its host
// that the document was opened. The setting is global, not per tab.
let remoteImages = localStorage.getItem('remoteImages') === '1';

// 1x1 transparent PNG standing in for a blocked remote image.
const BLOCKED_PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';

// Elements besides <img> that fetch an image from a URL attribute. DOMPurify keeps
// all of them, and the CSP allows https: images, so each is a way around the gate.
const IMAGE_FETCHERS = [
  ['[poster]', 'poster'],
  ['[background]', 'background'],
  ['input[src]', 'src'],
  ['image', 'href'], ['image', 'xlink:href'],
  ['feImage', 'href'], ['feImage', 'xlink:href']
];

// Point the sanitized preview's images somewhere sensible. Relative srcs go through
// smr-doc:// (main only serves files beside the open document), and remote ones are
// swapped for a placeholder unless the user opted in. This runs after DOMPurify on
// purpose: smr-doc: is not on its allowlist and must stay off it. It also runs on a
// <template>'s content, which is inert, so no image starts loading under its original
// src before it is rewritten.
function rewriteImages(root, tab) {
  root.querySelectorAll('img[src]').forEach((img) => {
    const raw = img.getAttribute('src');
    const kind = classifyImageSrc(raw);
    if (kind === 'remote' && !remoteImages) {
      img.setAttribute('data-remote-src', raw);
      img.setAttribute('src', BLOCKED_PIXEL);
      img.classList.add('img-blocked');
      img.title = 'Remote image blocked (View > Load Remote Images)';
    } else if (kind === 'local' && tab.path) {
      img.setAttribute('src', smrDocUrl(tab.path, raw));
    }
  });
  if (remoteImages) return;
  // srcset outranks src and DOMPurify lets it through, so a remote URL in one would
  // load past the gate above.
  root.querySelectorAll('img[srcset], source[srcset]').forEach((el) => {
    el.setAttribute('data-remote-srcset', el.getAttribute('srcset'));
    el.removeAttribute('srcset');
    el.removeAttribute('sizes');
  });
  // These never resolved relative paths, so dropping the attribute loses nothing local.
  for (const [selector, attr] of IMAGE_FETCHERS) {
    root.querySelectorAll(selector).forEach((el) => {
      if (classifyImageSrc(el.getAttribute(attr)) !== 'data') el.removeAttribute(attr);
    });
  }
}

function renderPreview(tab) {
  if (!tab) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = parseMarkdown(tab.el.value);
  rewriteImages(tpl.content, tab);
  elContent.replaceChildren(tpl.content);
  assignHeadingIds();
  highlightCodeBlocks();
  buildToc();
  tab.previewStale = false;
  previewPoints = null;
  applyView(tab);
}

// Render the active tab's preview if anything on screen depends on it. Editor-only
// layout hides the pane but the contents list is still built from it; with that hidden
// too, just remember it is out of date for when either comes back.
const previewNeeded = () => currentLayout !== 'editor' || !document.body.classList.contains('toc-hidden');

function refreshPreview(tab) {
  if (!tab) return;
  if (previewNeeded()) renderPreview(tab);
  else tab.previewStale = true;
}

function assignHeadingIds() {
  const slugify = makeSlugger();
  elContent.querySelectorAll(HEADINGS).forEach((h) => {
    if (!h.id) h.id = slugify(h.textContent);
  });
}

function highlightCodeBlocks() {
  elContent.querySelectorAll('pre code').forEach((block) => {
    const langClass = [...block.classList].find((c) => c.startsWith('language-'));
    const lang = langClass ? langClass.slice('language-'.length) : '';
    const res = highlightCached(block.textContent, lang);
    if (res.value) {
      block.innerHTML = res.value;
      block.classList.add('hljs');
      if (res.language && !langClass) block.classList.add(`language-${res.language}`);
    }
  });
}

function buildToc() {
  elTocList.innerHTML = '';
  tocEntries = [];
  const headings = elContent.querySelectorAll(HEADINGS);
  if (headings.length === 0) {
    elTocList.innerHTML = '<li class="toc-empty">No headings</li>';
    return;
  }
  headings.forEach((h) => {
    const li = document.createElement('li');
    li.className = `toc-${h.tagName.toLowerCase()}`;
    const a = document.createElement('a');
    a.textContent = h.textContent;
    a.href = `#${h.id}`;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      goToHeading(h);
    });
    tocEntries.push({ h, a });
    li.appendChild(a);
    elTocList.appendChild(li);
  });
}

// Smooth scrolling is skipped for anyone who asked the OS for reduced motion. Checked
// on each call so a change to that setting applies without a reload.
const scrollBehavior = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

// Headings and their links in the contents list, in document order.
let tocEntries = [];
let tocActive = null; // the heading id last marked, so the list only moves when it changes

const TOC_EDGE_PX = 32; // a heading this close to the top of the view counts as reached

function goToHeading(h) {
  const tab = getActiveTab();
  if (currentLayout !== 'editor') {
    h.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  } else if (tab && h.dataset.line) {
    tab.view = { lead: 'editor', line: Number(h.dataset.line) };
    applyView(tab);
  }
}

// Index of the heading the view is in: the last one at or above the top edge, the first
// one before any is reached, and the last one once the pane is scrolled to its end.
function currentHeading(tab) {
  const pane = currentLayout === 'editor' ? tab.el : elPreview;
  const max = pane.scrollHeight - pane.clientHeight;
  if (max > 0 && pane.scrollTop >= max - 1) return tocEntries.length - 1;
  let reached;
  if (pane === elPreview) {
    const edge = elPreview.getBoundingClientRect().top + TOC_EDGE_PX;
    reached = ({ h }) => h.getBoundingClientRect().top <= edge;
  } else {
    const line = interpolate(getEditorPoints(tab), tab.el.scrollTop + TOC_EDGE_PX, 'y', 'line');
    reached = ({ h }) => Number(h.dataset.line) <= line;
  }
  return Math.max(0, tocEntries.findLastIndex(reached));
}

// Mark the current heading in the contents list and, when it has changed, scroll the
// list to show it. Otherwise the list is left where the user put it.
function updateToc(tab) {
  if (tocEntries.length === 0 || document.body.classList.contains('toc-hidden')) return;
  const { h, a } = tocEntries[currentHeading(tab)];
  if (!a.classList.contains('active')) {
    elTocList.querySelector('a.active')?.classList.remove('active');
    a.classList.add('active');
  }
  if (h.id === tocActive) return;
  tocActive = h.id;
  const list = elToc.getBoundingClientRect();
  const link = a.getBoundingClientRect();
  if (link.top < list.top || link.bottom > list.bottom) {
    elToc.scrollTop += link.top - list.top - (list.height - link.height) / 2;
  }
}

// In-document links (#fragment). Heading ids carry an "md-" prefix, so a plain
// hash navigation wouldn't find them; resolve the fragment inside the preview.
function scrollToFragment(fragment) {
  let frag = fragment;
  try { frag = decodeURIComponent(frag); } catch (_) { /* keep the raw fragment */ }
  if (!frag) return;
  const target = elContent.querySelector(`#${CSS.escape(`md-${frag}`)}`)
    || elContent.querySelector(`#${CSS.escape(frag)}`);
  if (target) goToHeading(target);
}

// A relative link to another Markdown file opens it as a tab. Untitled tabs have no
// folder to resolve against, so there it does nothing.
async function openRelativeLink(href) {
  const tab = getActiveTab();
  if (!tab || !tab.path) return;
  try {
    const res = await window.md.openRelative(tab.path, href);
    if (res && res.path) openFile(res);
  } catch (err) {
    console.error('open link failed:', err);
  }
}

// Every click on a preview link is handled here; none is allowed to navigate the app.
elContent.addEventListener('click', (e) => {
  const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href').trim();
  switch (classifyHref(href)) {
    case 'anchor': scrollToFragment(href.slice(1)); break;
    case 'external': window.md.openExternal(href); break;
    case 'markdown': openRelativeLink(href); break;
    default: break;
  }
});

// Debounce live preview so fast typing doesn't re-parse on every keystroke.
let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = null;
  if (!previewNeeded()) {
    const tab = getActiveTab();
    if (tab) tab.previewStale = true;
    return;
  }
  renderTimer = setTimeout(() => {
    renderTimer = null;
    const tab = getActiveTab();
    if (!tab) return;
    // The edit may have added or removed lines above the viewport; the editor is where
    // the user is looking, so its position is the one to keep.
    if (canScroll(tab.el)) noteView(tab, 'editor');
    refreshPreview(tab);
  }, 150);
}

// --- Scroll position and sync ----------------------------------------------
// Each tab remembers its place as `view`: the source line at the top of the pane the
// user last scrolled (`lead`). Pixel offsets don't survive hiding a pane, resizing it,
// or images loading in, but a line does, so every one of those re-applies the view. In
// split view the other pane is then lined up with the lead by source line.
let previewPoints = null; // measured from the rendered preview; null when out of date
let editorPoints = null;  // { tab, value, width, points } for the last measured editor

// Hidden copy of the active editor's text, one <div> per source line. A textarea can't
// say where its soft-wrapped lines fall, so they are measured here instead.
const elMirror = document.createElement('div');
elMirror.className = 'editor editor-mirror';
elMirror.setAttribute('aria-hidden', 'true');
elEditors.appendChild(elMirror);

const canScroll = (el) => el.scrollHeight > el.clientHeight;

function getEditorPoints(tab) {
  const { value, clientWidth: width } = tab.el;
  const c = editorPoints;
  if (c && c.tab === tab && c.width === width && c.value === value) return c.points;
  elMirror.style.width = `${width}px`;
  const lines = value.split('\n').map((text) => {
    const div = document.createElement('div');
    div.textContent = `${text}\n`; // the newline gives an empty line its height
    return div;
  });
  elMirror.replaceChildren(...lines);
  const top = elMirror.getBoundingClientRect().top;
  const points = lines.map((div, line) => ({ line, y: div.getBoundingClientRect().top - top }));
  elMirror.replaceChildren();
  points.unshift({ line: -1, y: 0 });
  points.push({ line: lines.length, y: tab.el.scrollHeight });
  editorPoints = { tab, value, width, points: monotonicPoints(points) };
  return editorPoints.points;
}

function getPreviewPoints(tab) {
  if (previewPoints) return previewPoints;
  const top = elPreview.getBoundingClientRect().top - elPreview.scrollTop;
  const points = [{ line: -1, y: 0 }];
  const add = (line, y) => { if (Number.isFinite(line)) points.push({ line, y: y - top }); };
  elContent.querySelectorAll('[data-line]').forEach((el) => {
    const rect = el.getBoundingClientRect();
    if (rect.height === 0) return; // not laid out, e.g. inside a closed <details>
    const line = parseInt(el.dataset.line, 10);
    add(line, rect.top);
    add(parseInt(el.dataset.endLine, 10), rect.bottom);
    // Each table row is one source line, with the |---| line after the header.
    if (el.tagName === 'TABLE') {
      el.querySelectorAll('tr').forEach((tr, i) => {
        if (i > 0) add(line + i + 1, tr.getBoundingClientRect().top);
      });
    }
  });
  const end = tab.el.value.split('\n').length;
  previewPoints = monotonicPoints(points.filter((p) => p.line < end && p.y < elPreview.scrollHeight));
  previewPoints.push({ line: end, y: elPreview.scrollHeight });
  return previewPoints;
}

const paneEl = (tab, pane) => (pane === 'editor' ? tab.el : elPreview);
const panePoints = (tab, pane) => (pane === 'editor' ? getEditorPoints(tab) : getPreviewPoints(tab));
const paneVisible = (pane) => currentLayout === 'split' || currentLayout === pane;

// Scrolling from code fires the same event a user's scroll does. Where each pane was
// put is remembered so that event can be told apart and ignored.
const placedAt = new WeakMap();
function setScrollSilently(el, top) {
  el.scrollTop = top;
  placedAt.set(el, el.scrollTop); // read back: the browser clamps and rounds
}
const movedByUser = (el) => Math.abs(el.scrollTop - (placedAt.get(el) ?? 0)) >= 1;

function noteView(tab, pane) {
  tab.view = { lead: pane, line: interpolate(panePoints(tab, pane), paneEl(tab, pane).scrollTop, 'y', 'line') };
}

// Line the other pane up with `lead` in split view.
function alignOther(tab, lead) {
  if (currentLayout !== 'split') return;
  const other = lead === 'editor' ? 'preview' : 'editor';
  const top = syncedScrollTop(paneEl(tab, lead), paneEl(tab, other), panePoints(tab, lead), panePoints(tab, other));
  if (top === null) scrollPaneToLine(tab, other, tab.view.line);
  else setScrollSilently(paneEl(tab, other), top);
}

function scrollPaneToLine(tab, pane, line) {
  setScrollSilently(paneEl(tab, pane), interpolate(panePoints(tab, pane), line, 'line', 'y'));
}

// Put the visible panes back at the tab's remembered place.
function applyView(tab) {
  if (!tab || tab.id !== activeId) return;
  const lead = paneVisible(tab.view.lead) ? tab.view.lead : currentLayout;
  scrollPaneToLine(tab, lead, tab.view.line);
  alignOther(tab, lead);
  updateToc(tab);
}

function onPaneScroll(tab, pane) {
  if (!tab || tab.id !== activeId || !paneVisible(pane)) return;
  const el = paneEl(tab, pane);
  if (!movedByUser(el)) return;
  placedAt.set(el, el.scrollTop);
  noteView(tab, pane);
  alignOther(tab, pane);
  updateToc(tab);
}

// Record a scroll whose event has not been delivered yet, before the panes change.
function settleView(tab) {
  if (!tab) return;
  onPaneScroll(tab, 'editor');
  onPaneScroll(tab, 'preview');
}

// Images loading, a divider drag, and a window resize all move content under a fixed
// pixel offset. Put the same source line back at the top.
const paneResizes = new ResizeObserver(() => {
  previewPoints = null;
  applyView(getActiveTab());
});
[elContent, elPreview, elEditors].forEach((el) => paneResizes.observe(el));

// While a render is pending the text has changed since it was last measured, and
// measuring a long file on every keystroke that scrolls would stall typing. The render
// takes the editor's position itself.
function onScrollEvent(tab, pane) {
  if (!renderTimer) onPaneScroll(tab, pane);
}

elPreview.addEventListener('scroll', () => onScrollEvent(getActiveTab(), 'preview'), { passive: true });

// --- Tab creation / lifecycle ----------------------------------------------
function makeTab({ path = null, name, content = '' }) {
  const { text, bom } = stripBom(content);
  const norm = normalizeEol(text);
  const ta = document.createElement('textarea');
  ta.className = 'editor';
  ta.spellcheck = false;
  ta.value = norm;
  ta.setSelectionRange(0, 0); // setting value leaves the caret at the end of the text
  ta.style.display = 'none';

  const tab = {
    id: nextId++,
    path,
    name,
    saved: norm,
    bom,
    eol: detectEol(text),
    el: ta,
    view: { lead: 'editor', line: -1 }, // see "Scroll position and sync"; -1 is the very top
    tocScroll: 0,
    previewStale: true,
    conflict: false,
    missing: false // the file was deleted on disk; set by main's file:gone
  };

  ta.addEventListener('input', () => onEdit(tab));
  ta.addEventListener('keydown', (e) => handleEditorKeys(e, tab));
  ta.addEventListener('blur', () => { tabPassThrough = false; });
  ta.addEventListener('scroll', () => onScrollEvent(tab, 'editor'), { passive: true });
  elEditors.appendChild(ta);
  tabs.push(tab);
  return tab;
}

// Tab key inserts two spaces at the caret rather than moving focus. Shift+Tab is
// left alone, and Escape arms a one-shot escape hatch so the next Tab moves focus
// out of the editor (otherwise keyboard users would be trapped in it).
let tabPassThrough = false;
function handleEditorKeys(e, tab) {
  if (e.key === 'Escape') { tabPassThrough = true; return; }
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    if (tabPassThrough) { tabPassThrough = false; return; }
    e.preventDefault();
    const ta = tab.el;
    ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
    onEdit(tab);
    return;
  }
  // Any other real keypress disarms it; a bare modifier press doesn't count.
  if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) tabPassThrough = false;
}

function onEdit(tab) {
  if (tab.id === activeId) scheduleRender();
  updateTabLabel(tab);
  syncDirty();
}

function openFile(data) {
  if (!data || typeof data.content !== 'string' || !data.path) return null;
  const existing = tabs.find((t) => samePath(t.path, data.path, window.md.platform));
  if (existing) {
    switchTab(existing.id);
    return existing;
  }
  const tab = makeTab({ path: data.path, name: data.name, content: data.content });
  afterTabsChange();
  switchTab(tab.id);
  return tab;
}

function newTab() {
  untitledCount++;
  const tab = makeTab({ path: null, name: `Untitled-${untitledCount}`, content: '' });
  afterTabsChange();
  switchTab(tab.id);
  if (currentLayout === 'preview') setLayout('split');
  tab.el.focus();
}

async function closeTab(id) {
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  if (isDirty(tab)) {
    const choice = await window.md.confirmClose(tab.name);
    if (choice === 'cancel') return;
    if (choice === 'save') {
      const ok = await saveTab(tab);
      if (!ok) return; // save dialog cancelled or write failed → keep the tab open
    }
  }
  removeTab(tab);
}

// Take a tab out of this window without asking about unsaved edits.
function removeTab(tab) {
  const idx = tabs.indexOf(tab);
  if (idx < 0) return;
  const { id } = tab;
  const wasActive = activeId === id;
  tab.el.remove();
  tabs = tabs.filter((t) => t.id !== id);
  afterTabsChange();
  if (!wasActive) return;
  // Hand off to the neighbor now sitting at the closed slot (or the last tab).
  const next = tabs[neighborAfterClose(tabs.length, idx)];
  activeId = null;
  if (next) switchTab(next.id);
  else showEmpty();
}

// --- Moving a tab to another window ----------------------------------------
// The tab's whole state goes along, unsaved text included, except its undo history,
// which belongs to the textarea and can't be handed over.
// `how` is passed on to main and picks the destination (see tab:move there).
async function moveTab(tab, how) {
  if (tab.detaching) return;
  tab.detaching = true;
  if (tab.id === activeId) settleView(tab);
  tab.el.readOnly = true; // an edit made during the hand-over would be lost
  const { path, name, saved, bom, eol, conflict, missing, view } = tab;
  const { value: text, selectionStart, selectionEnd } = tab.el;
  let moved = false;
  try {
    moved = await window.md.moveTab({ path, name, saved, bom, eol, conflict, missing, view, text, selectionStart, selectionEnd }, how);
  } catch (err) {
    console.error('moving tab failed:', err);
  }
  tab.detaching = false;
  tab.el.readOnly = false;
  if (!moved) return;
  removeTab(tab);
  if (tabs.length === 0) window.md.forceQuit(); // its last tab has left; close the window
}

// Give the active tab a window of its own. A window's only tab already has one.
function detachActive() {
  if (tabs.length > 1) moveTab(getActiveTab(), {});
}

// Merge All Windows: hand everything to window `into`. A tab it refuses stays here.
async function mergeInto(into) {
  for (const tab of [...tabs]) {
    if (tabs.includes(tab)) await moveTab(tab, { into });
  }
  if (tabs.length === 0) window.md.forceQuit(); // covers a window that had no tabs to start with
}

// Whether a tab holds text that is nowhere on disk.
const hasOnlyCopy = (tab) => isDirty(tab) || tab.missing;

function adoptTab({ id, tab: data, activate }) {
  const { path, saved, bom, eol, conflict, missing, view } = data;
  let { name } = data;
  // One file never gets two tabs here. Keep whichever copy has unsaved text, and refuse
  // the move if both do and they differ, since one of them would be lost.
  const existing = path ? tabs.find((t) => samePath(t.path, path, window.md.platform)) : null;
  if (existing) {
    const incomingWork = data.text !== saved || missing;
    if (incomingWork && hasOnlyCopy(existing) && data.text !== existing.el.value) {
      switchTab(existing.id);
      window.md.tabAdopted(id, false);
      return;
    }
    if (!incomingWork || hasOnlyCopy(existing)) {
      if (activate) switchTab(existing.id);
      window.md.tabAdopted(id, true);
      return;
    }
  }
  // Untitled numbers are per window, so an arriving one may already be taken here.
  const untitled = path ? null : /^Untitled-(\d+)$/.exec(name);
  if (untitled) {
    untitledCount = Math.max(untitledCount, Number(untitled[1]));
    if (tabs.some((t) => t.name === name)) name = `Untitled-${++untitledCount}`;
  }
  const tab = makeTab({ path, name });
  Object.assign(tab, { saved, bom, eol, conflict, missing, view });
  tab.el.value = data.text;
  tab.el.setSelectionRange(data.selectionStart, data.selectionEnd);
  const show = activate || !getActiveTab() || existing?.id === activeId;
  if (existing) removeTab(existing);
  afterTabsChange();
  if (show) switchTab(tab.id);
  window.md.tabAdopted(id, true);
}

const DRAG_START_PX = 5;  // movement before a press on a tab counts as a drag
const TEAR_OFF_PX = 40;   // distance from the tab strip at which letting go tears it off

// Drag a tab clear of the strip to give it its own window, or onto another SMR window to
// move it there. Main works out which window is under the cursor. Pointer capture keeps the
// drag alive outside this window. The strip takes the capture, not the tab, because
// renderTabBar() replaces the tab elements.
function initTabDrag() {
  let drag = null; // { tab, id, x, y, ghost }

  const isOutside = (e) => e.clientX < 0 || e.clientX > window.innerWidth || e.clientY < 0 || e.clientY > window.innerHeight;
  const isTornOff = (e) => {
    const r = elTabs.getBoundingClientRect();
    return e.clientY > r.bottom + TEAR_OFF_PX || e.clientY < r.top - TEAR_OFF_PX
      || isOutside(e);
  };

  const end = () => {
    if (!drag) return;
    const { id, ghost } = drag;
    drag = null; // first: releasing the capture fires lostpointercapture, which lands here
    ghost?.remove();
    document.body.classList.remove('tab-dragging');
    if (elTabs.hasPointerCapture(id)) elTabs.releasePointerCapture(id);
    window.md.dragTab(false);
  };

  elTabs.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('.tab');
    if (e.button !== 0 || !el || e.target.closest('.tab-close')) return;
    const tab = tabs.find((t) => String(t.id) === el.dataset.id);
    if (tab) drag = { tab, id: e.pointerId, x: e.clientX, y: e.clientY, ghost: null };
  });
  // On the window, since a quick flick can leave the strip before the first move event.
  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.ghost) {
      if (!(e.buttons & 1)) { end(); return; } // released where we couldn't see it
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_START_PX) return;
      elTabs.setPointerCapture(e.pointerId);
      drag.ghost = document.createElement('div');
      drag.ghost.className = 'tab-ghost';
      document.body.append(drag.ghost);
      document.body.classList.add('tab-dragging');
    }
    window.md.dragTab(isOutside(e));
    const torn = isTornOff(e) && tabs.length > 1;
    drag.ghost.textContent = torn ? `${drag.tab.name} (new window)` : drag.tab.name;
    drag.ghost.classList.toggle('torn', torn);
    drag.ghost.style.left = `${e.clientX + 12}px`;
    drag.ghost.style.top = `${e.clientY + 12}px`;
  });
  window.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { tab, ghost } = drag;
    const tearOff = ghost && isTornOff(e);
    end();
    if (!ghost || !tabs.includes(tab)) return;
    // The capture sends this press's click to the strip instead of the tab, so a drag
    // that goes nowhere (a click with a slight wobble) selects the tab here.
    if (tearOff) moveTab(tab, { dropped: true, only: tabs.length === 1 });
    else switchTab(tab.id);
  });
  window.addEventListener('pointercancel', end);
  elTabs.addEventListener('lostpointercapture', end);
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !drag?.ghost) return;
    e.preventDefault();
    e.stopPropagation();
    end();
  }, true);
}

function switchTab(id) {
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  const from = getActiveTab();
  settleView(from);
  if (from) from.tocScroll = elToc.scrollTop;

  activeId = id;
  tabs.forEach((t) => { t.el.style.display = t.id === id ? 'block' : 'none'; });

  document.body.classList.remove('no-tabs');
  refreshPreview(tab);
  elToc.scrollTop = tab.tocScroll;
  tocActive = null; // another document: make sure its place shows in the list
  applyView(tab);
  updateActiveUi();
  renderTabBar();
  if (currentLayout !== 'preview') tab.el.focus({ preventScroll: true });
}

// Reconcile watched paths, the no-tabs class, the tab bar, and the dirty count
// after any change to the set of open tabs.
function afterTabsChange() {
  window.md.setWatched(tabs.filter((t) => t.path).map((t) => t.path));
  document.body.classList.toggle('no-tabs', tabs.length === 0);
  renderTabBar();
  syncDirty();
}

function showEmpty() {
  activeId = null;
  elFilename.textContent = 'No file open';
  document.title = 'SMR';
  elContent.innerHTML = '';
  elTocList.innerHTML = '';
  document.body.classList.add('no-tabs');
  renderTabBar();
  syncDirty();
}

// --- Tab bar + title UI ----------------------------------------------------
function renderTabBar() {
  // The rebuild below replaces every tab element, which would drop keyboard focus
  // from one that has it. Note which it was so focus can go back to its successor.
  const focusedId = elTabs.contains(document.activeElement)
    ? document.activeElement.closest('.tab')?.dataset.id
    : undefined;
  elTabs.innerHTML = '';
  // Roving tabindex: the tab strip is one Tab stop, on the active tab (or the first
  // one if none is active), and the arrow keys move within it.
  const stopId = tabs.some((t) => t.id === activeId) ? activeId : tabs[0]?.id;
  tabs.forEach((tab) => {
    const el = document.createElement('div');
    el.className = 'tab';
    el.dataset.id = String(tab.id);
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', String(tab.id === activeId));
    el.setAttribute('aria-label', tabAriaLabel(tab));
    el.tabIndex = tab.id === stopId ? 0 : -1;
    el.classList.toggle('active', tab.id === activeId);
    el.classList.toggle('conflict', tab.conflict);
    el.title = tabTooltip(tab);

    const name = document.createElement('span');
    name.className = 'tab-name';
    name.textContent = tabLabel(tab);
    el.appendChild(name);

    // Not a Tab stop of its own (it would break the roving tabindex); Ctrl+W closes
    // from the keyboard.
    const close = document.createElement('button');
    close.className = 'tab-close';
    close.tabIndex = -1;
    close.textContent = '×';
    close.title = `Close tab (${shortcutHint('W')})`;
    close.setAttribute('aria-label', `Close ${tab.name}`);
    close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(tab.id); });
    el.appendChild(close);

    el.addEventListener('click', () => switchTab(tab.id));
    el.addEventListener('keydown', (e) => onTabKeydown(e, tab));
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) { e.preventDefault(); closeTab(tab.id); }
    });
    elTabs.appendChild(el);
  });
  if (focusedId) elTabs.querySelector(`.tab[data-id="${focusedId}"]`)?.focus();
}

// Enter/Space activate the tab. Left/Right move to the neighbouring tab (wrapping)
// and activate it, keeping focus on the tab strip rather than jumping into the editor.
function onTabKeydown(e, tab) {
  if (e.target !== e.currentTarget) return; // keys on the close button are its own
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    switchTab(tab.id);
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const step = e.key === 'ArrowRight' ? 1 : -1;
    const next = tabs[cycleIndex(tabs.length, tabs.indexOf(tab), step)];
    switchTab(next.id);
    // switchTab hands focus to the editor; take it back for the tab that was chosen.
    elTabs.querySelector(`.tab[data-id="${next.id}"]`)?.focus();
  }
}

// Accessible name for a tab: the close button inside it would otherwise be read as
// part of the name, and the unsaved bullet as "bullet".
function tabAriaLabel(tab) {
  return isDirty(tab) ? `${tab.name}, unsaved changes` : tab.name;
}

// Hover text for a tab: where it lives, plus what is wrong with it on disk.
function tabTooltip(tab) {
  const where = tab.path || tab.name;
  if (tab.missing) return `${where} — deleted on disk`;
  return tab.conflict ? `${where} — changed on disk` : where;
}

function updateTabLabel(tab) {
  const el = elTabs.querySelector(`.tab[data-id="${tab.id}"]`);
  if (el) {
    el.classList.toggle('conflict', tab.conflict);
    el.title = tabTooltip(tab);
    el.setAttribute('aria-label', tabAriaLabel(tab));
    const name = el.querySelector('.tab-name');
    if (name) name.textContent = tabLabel(tab);
  }
  if (tab.id === activeId) updateActiveUi();
}

function updateActiveUi() {
  const tab = getActiveTab();
  if (!tab) return;
  elFilename.textContent = tab.path || tab.name;
  document.title = `${tabLabel(tab)} — SMR`;
}

function cycleTab(dir) {
  if (tabs.length < 2) return;
  const i = tabs.findIndex((t) => t.id === activeId);
  switchTab(tabs[cycleIndex(tabs.length, i, dir)].id);
}

// --- Saving ----------------------------------------------------------------
async function saveTab(tab) {
  if (!tab.path) return saveTabAs(tab);
  const text = tab.el.value;
  const res = await window.md.save(tab.path, toEol(withBom(text, tab.bom), tab.eol));
  if (res && res.ok) {
    const wasMissing = tab.missing;
    tab.saved = text;
    tab.conflict = false;
    tab.missing = false;
    // The save recreated the file; main dropped its watcher when it went missing
    // and setWatched only starts watchers for paths it is not already watching.
    if (wasMissing) afterTabsChange();
    updateTabLabel(tab);
    syncDirty();
    return true;
  }
  return false;
}

async function saveTabAs(tab) {
  const text = tab.el.value;
  const suggested = tab.path || suggestedName(tab.name);
  const res = await window.md.saveDialog(toEol(withBom(text, tab.bom), tab.eol), suggested);
  if (res && res.path) {
    tab.path = res.path;
    tab.name = res.name;
    tab.saved = text;
    tab.conflict = false;
    tab.missing = false;
    const activeDropped = dropDuplicateTabs(tab);
    afterTabsChange(); // path changed → update watchers
    if (activeDropped) switchTab(tab.id);
    else if (tab.id === activeId) refreshPreview(tab); // relative images now have a folder to resolve against
    updateTabLabel(tab);
    syncDirty();
    return true;
  }
  return false;
}

// Save As onto a path another tab already has open would leave two tabs on one
// file. The file now holds `keep`'s text and the OS dialog already confirmed the
// overwrite, so the other tabs are redundant: drop them. Returns true if the
// active tab was among them, so the caller can re-select `keep`.
function dropDuplicateTabs(keep) {
  const dupes = tabs.filter((t) => t !== keep && samePath(t.path, keep.path, window.md.platform));
  if (dupes.length === 0) return false;
  const activeDropped = dupes.some((t) => t.id === activeId);
  dupes.forEach((t) => t.el.remove());
  tabs = tabs.filter((t) => !dupes.includes(t));
  return activeDropped;
}

function saveActive() {
  const tab = getActiveTab();
  if (tab) saveTab(tab);
}

function saveActiveAs() {
  const tab = getActiveTab();
  if (tab) saveTabAs(tab);
}

async function reloadActive() {
  const tab = getActiveTab();
  if (!tab || !tab.path) return;
  if (isDirty(tab) && !(await window.md.confirmReload(tab.name))) return;
  const res = await window.md.read(tab.path);
  if (res && typeof res.content === 'string') applyExternal(tab, res.content);
}

// Replace a tab's content from disk (reload, or a clean external change).
// Resetting textarea.value clears that tab's undo stack, which is acceptable
// when the file is being reloaded wholesale from disk.
function applyExternal(tab, rawContent) {
  const { text, bom } = stripBom(rawContent);
  const norm = normalizeEol(text);
  tab.eol = detectEol(text);
  tab.bom = bom;
  tab.saved = norm;
  tab.conflict = false;
  if (tab.missing) { // a manual reload found the file again; re-arm its watcher
    tab.missing = false;
    afterTabsChange();
  }
  // Setting value moves the caret to the end and may move the scroll; put both back.
  if (tab.id === activeId) settleView(tab);
  const { selectionStart, selectionEnd } = tab.el;
  tab.el.value = norm;
  tab.el.setSelectionRange(selectionStart, selectionEnd);
  if (tab.id === activeId) {
    refreshPreview(tab);
    applyView(tab);
  }
  updateTabLabel(tab);
  syncDirty();
}

function onFileChanged(payload) {
  const tab = tabs.find((t) => samePath(t.path, payload.path, window.md.platform));
  if (!tab) return;
  const norm = normalizeEol(stripBom(payload.content).text);
  if (norm === tab.saved) return; // our own save, or a no-op write
  if (isDirty(tab)) {
    // External change collides with local edits — flag it, don't clobber.
    tab.conflict = true;
    updateTabLabel(tab);
  } else {
    applyExternal(tab, payload.content);
  }
}

// Main reports a watched file is gone (and has dropped its watcher). Keep the tab
// and its text so the user can save it back.
function onFileGone(payload) {
  const tab = tabs.find((t) => samePath(t.path, payload.path, window.md.platform));
  if (!tab) return;
  tab.missing = true;
  updateTabLabel(tab);
}

function syncDirty() {
  const n = tabs.filter(isDirty).length;
  if (n !== lastDirtyCount) {
    lastDirtyCount = n;
    window.md.notifyDirty(n);
  }
}

// Main intercepted a window close because tabs are unsaved. Offer one Save All /
// Don't Save / Cancel choice, reuse the per-tab save path, then let main proceed.
let quitPrompt = false; // a quit can arrive while this window's own close is still asking
async function handleQuitRequested() {
  if (quitPrompt) return;
  quitPrompt = true;
  try {
    await settleUnsaved();
  } finally {
    quitPrompt = false;
  }
}

async function settleUnsaved() {
  const dirty = tabs.filter(isDirty);
  if (dirty.length === 0) { window.md.forceQuit(); return; }
  const choice = await window.md.confirmQuit(dirty.length);
  if (choice === 'cancel') { window.md.cancelQuit(); return; }
  if (choice === 'save') {
    for (const tab of dirty) {
      if (!tabs.includes(tab)) continue; // dropped as a duplicate by an earlier Save As
      switchTab(tab.id); // surface the tab a Save As dialog would target
      const ok = await saveTab(tab);
      if (!ok) { window.md.cancelQuit(); return; } // a save was cancelled or failed → abort the quit
    }
  }
  window.md.forceQuit();
}

// --- Theme -----------------------------------------------------------------
// `persist` is false for a startup theme that came from the OS, so the app keeps
// following the system until the user picks one.
function applyTheme(theme, persist = true) {
  document.documentElement.setAttribute('data-theme', theme);
  const dark = theme === 'dark';
  linkLight.disabled = dark;
  linkDark.disabled = !dark;
  btnTheme.textContent = dark ? '☀️' : '🌙';
  if (persist) window.md.setSetting('theme', theme);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  applyTheme(current === 'dark' ? 'light' : 'dark');
}

// --- Remote images -------------------------------------------------------
function applyRemoteImages(on) {
  remoteImages = on;
  btnRemote.setAttribute('aria-pressed', String(on));
  localStorage.setItem('remoteImages', on ? '1' : '0');
}

function toggleRemoteImages() {
  applyRemoteImages(!remoteImages);
  refreshPreview(getActiveTab());
}

// --- TOC visibility --------------------------------------------------------
function toggleToc() {
  document.body.classList.toggle('toc-hidden');
  localStorage.setItem('tocHidden', document.body.classList.contains('toc-hidden') ? '1' : '0');
  const tab = getActiveTab();
  if (!tab) return;
  if (tab.previewStale && previewNeeded()) renderPreview(tab);
  tocActive = null;
  updateToc(tab);
}

// --- Preview width ---------------------------------------------------------
// Preview-only layout caps the line length (styles.css); full width lifts the cap.
function applyFullWidth(on) {
  document.body.classList.toggle('full-width', on);
  localStorage.setItem('fullWidth', on ? '1' : '0');
}

function toggleFullWidth() {
  applyFullWidth(!document.body.classList.contains('full-width'));
}

// --- Layout ----------------------------------------------------------------
const LAYOUTS = ['split', 'preview', 'editor'];
let currentLayout = 'split';

function setLayout(mode) {
  const tab = getActiveTab();
  settleView(tab);

  currentLayout = mode;
  document.body.classList.remove('layout-split', 'layout-preview', 'layout-editor');
  document.body.classList.add(`layout-${mode}`);
  localStorage.setItem('layout', mode);

  // The preview is showing again: catch it up if edits landed while it was hidden.
  if (tab && tab.previewStale && mode !== 'editor') renderPreview(tab);
  previewPoints = null; // the pane changed width
  applyView(tab);
  if (tab && mode !== 'preview') tab.el.focus({ preventScroll: true });
}

function cycleLayout() {
  const i = LAYOUTS.indexOf(currentLayout);
  setLayout(LAYOUTS[(i + 1) % LAYOUTS.length]);
}

// --- Resizable panes -------------------------------------------------------
// Each gutter drives one CSS variable. Pointer capture keeps move/up events on
// the gutter even while the cursor is over a textarea, and the values persist.
function initGutter(gutter, onDrag) {
  gutter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { gutter.setPointerCapture(e.pointerId); } catch (_) { /* capture is best-effort */ }
    gutter.classList.add('dragging');
    document.body.classList.add('resizing');

    const move = (ev) => onDrag(ev.clientX);
    const end = () => {
      gutter.classList.remove('dragging');
      document.body.classList.remove('resizing');
      gutter.removeEventListener('pointermove', move);
      gutter.removeEventListener('pointerup', end);
      gutter.removeEventListener('pointercancel', end);
    };
    gutter.addEventListener('pointermove', move);
    gutter.addEventListener('pointerup', end);
    gutter.addEventListener('pointercancel', end);
  });
}

const tocMaxWidth = () => window.innerWidth * 0.6;

function setTocWidth(px) {
  const w = clampTocWidth(px, tocMaxWidth());
  document.documentElement.style.setProperty('--toc-width', `${w}px`);
  localStorage.setItem('tocWidth', String(w));
  syncGutterAria();
}

function setSplitPos(fraction) {
  const pct = `${(clampSplitFraction(fraction) * 100).toFixed(2)}%`;
  document.documentElement.style.setProperty('--split-pos', pct);
  localStorage.setItem('splitPos', pct);
  syncGutterAria();
}

// The pane sizes live in two CSS variables, set by a drag, a restore, or the arrow
// keys below. Reading them back keeps one source of truth and covers the defaults
// from styles.css when nothing has been set yet.
const currentTocWidth = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--toc-width'));
const currentSplitFraction = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--split-pos')) / 100;

// A focusable separator needs its value for a screen reader: the contents width in
// px, and the editor's share of the split in percent. The bounds are the clamps.
function syncGutterAria() {
  gutterToc.setAttribute('aria-valuemin', String(clampTocWidth(0, Infinity)));
  gutterToc.setAttribute('aria-valuemax', String(Math.round(tocMaxWidth())));
  gutterToc.setAttribute('aria-valuenow', String(Math.round(currentTocWidth())));
  gutterSplit.setAttribute('aria-valuemin', String(Math.round(clampSplitFraction(0) * 100)));
  gutterSplit.setAttribute('aria-valuemax', String(Math.round(clampSplitFraction(1) * 100)));
  gutterSplit.setAttribute('aria-valuenow', String(Math.round(currentSplitFraction() * 100)));
}
window.addEventListener('resize', syncGutterAria);

// Left/Right nudge the divider the way a drag would: toward the arrow's side.
function initGutterKeys(gutter, nudge) {
  gutter.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    nudge(e.key === 'ArrowRight' ? 1 : -1);
  });
}

initGutter(gutterToc, (clientX) => {
  setTocWidth(clientX - elBody.getBoundingClientRect().left);
});
initGutter(gutterSplit, (clientX) => {
  const rect = elPanes.getBoundingClientRect();
  if (rect.width > 0) setSplitPos((clientX - rect.left) / rect.width);
});
initGutterKeys(gutterToc, (dir) => setTocWidth(currentTocWidth() + dir * 16));
initGutterKeys(gutterSplit, (dir) => setSplitPos(currentSplitFraction() + dir * 0.02));

// --- Help dialog -----------------------------------------------------------
// One row per shortcut; MOD is substituted with ⌘ or Ctrl and each key token
// is wrapped in a <kbd> chip.
const SHORTCUTS = [
  ['New file', 'MOD+N'],
  ['New window', 'MOD+Shift+N'],
  ['Open file', 'MOD+O'],
  ['Open in new window', 'MOD+Shift+O'],
  ['Save', 'MOD+S'],
  ['Save As', 'MOD+Shift+S'],
  ['Reload from disk', 'MOD+R'],
  ['Close tab', 'MOD+W'],
  ['Next / previous tab', 'MOD+PgDn / MOD+PgUp'],
  ['Cycle layout', 'MOD+E'],
  ['Toggle full-width preview', 'MOD+Shift+E'],
  ['Toggle dark mode', 'MOD+D'],
  ['Toggle contents', 'MOD+T'],
  ['Help', 'MOD+/']
];

function buildHelp() {
  const body = document.getElementById('help-shortcuts-body');
  if (body) {
    body.innerHTML = SHORTCUTS
      .map(([label, combo]) => `<tr><td>${label}</td><td>${comboToHtml(combo, MOD)}</td></tr>`)
      .join('');
  }
  const gh = document.getElementById('help-github');
  if (gh) {
    gh.addEventListener('click', (e) => {
      e.preventDefault();
      window.md.openExternal(window.md.settings.repoUrl);
    });
  }
  document.getElementById('help-close')?.addEventListener('click', hideHelp);
  // The dialog has no padding or background of its own, so a click whose target is
  // the dialog rather than the card inside it landed on the backdrop. It has to start
  // there too, or selecting text in the card and overshooting the edge would close it.
  let pressedOnBackdrop = false;
  elHelp.addEventListener('pointerdown', (e) => { pressedOnBackdrop = e.target === elHelp; });
  elHelp.addEventListener('click', (e) => {
    if (e.target === elHelp && pressedOnBackdrop) hideHelp();
  });
}

// Esc is handled by the dialog itself, and focus returns to whatever had it before.
function showHelp() { if (!elHelp.open) elHelp.showModal(); }
function hideHelp() { elHelp.close(); }
function toggleHelp() { if (elHelp.open) hideHelp(); else showHelp(); }

// Rewrite Windows-style hints for macOS: ⌘ in tooltips and empty-state kbds.
function localizeShortcuts() {
  if (!isMac) return;
  document.querySelectorAll('[title]').forEach((el) => {
    if (el.title.includes('Ctrl+')) el.title = el.title.replaceAll('Ctrl+', '⌘');
  });
  document.querySelectorAll('#empty-state kbd').forEach((k) => {
    if (k.textContent === 'Ctrl') k.textContent = '⌘';
  });
}

// --- Open via dialog -------------------------------------------------------
async function openViaDialog() {
  const res = await window.md.openDialog();
  if (res && Array.isArray(res.files)) res.files.forEach(openFile);
}

// --- Drag and drop ---------------------------------------------------------
// Only file drags are ours. Anything else (e.g. selected text dragged inside the
// editor) must reach the browser untouched so native text drag-and-drop works.
function isFileDrag(e) {
  return Array.from(e.dataTransfer?.types || []).includes('Files');
}

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth++;
  elDropOverlay.classList.add('visible');
});
window.addEventListener('dragover', (e) => {
  if (isFileDrag(e)) e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) elDropOverlay.classList.remove('visible');
});
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  elDropOverlay.classList.remove('visible');
  for (const file of [...e.dataTransfer.files]) {
    const p = window.md.getPathForFile(file);
    if (!p) continue;
    try {
      const res = await window.md.openPath(p);
      if (res && res.path) openFile(res);
    } catch (err) {
      console.error('open failed:', err);
    }
  }
});

// --- Wire up IPC + controls ------------------------------------------------
window.md.onOpenTabs((list) => { (list || []).forEach(openFile); });
window.md.onAdoptTab(adoptTab);
window.md.onMergeInto(mergeInto);
window.md.onDropHint((on) => {
  elDropMsg.textContent = on ? 'Drop to move the tab here' : 'Drop to open';
  elDropOverlay.classList.toggle('visible', on);
});
window.md.onSettingsChanged((changed) => { if (changed.theme) applyTheme(changed.theme, false); });
window.md.onFileChanged(onFileChanged);
window.md.onFileGone(onFileGone);
window.md.onQuitRequested(handleQuitRequested);
window.md.onMenuAction((action) => {
  switch (action) {
    case 'new': newTab(); break;
    case 'open': openViaDialog(); break;
    case 'save': saveActive(); break;
    case 'save-as': saveActiveAs(); break;
    case 'reload': reloadActive(); break;
    case 'close-tab': if (activeId) closeTab(activeId); break;
    case 'detach-tab': detachActive(); break;
    case 'next-tab': cycleTab(1); break;
    case 'prev-tab': cycleTab(-1); break;
    case 'toggle-theme': toggleTheme(); break;
    case 'toggle-toc': toggleToc(); break;
    case 'toggle-layout': cycleLayout(); break;
    case 'toggle-full-width': toggleFullWidth(); break;
    case 'toggle-remote-images': toggleRemoteImages(); break;
    case 'help': toggleHelp(); break;
  }
});

initTabDrag();
btnTheme.addEventListener('click', toggleTheme);
btnRemote.addEventListener('click', toggleRemoteImages);
btnToc.addEventListener('click', toggleToc);
btnNew.addEventListener('click', newTab);
btnOpen.addEventListener('click', openViaDialog);
btnSave.addEventListener('click', saveActive);
btnLayout.addEventListener('click', cycleLayout);
btnNewTab.addEventListener('click', newTab);
btnHelp.addEventListener('click', toggleHelp);

// --- Initial state ---------------------------------------------------------
// The old localStorage theme is read only to migrate it into the settings file.
const settings = window.md.settings || {};
const initialTheme = resolveTheme(settings.theme, localStorage.getItem('theme'), settings.systemDark);
applyTheme(initialTheme.theme, initialTheme.migrate);
applyRemoteImages(remoteImages);
if (localStorage.getItem('tocHidden') === '1') document.body.classList.add('toc-hidden');
applyFullWidth(localStorage.getItem('fullWidth') === '1');
setLayout(validLayout(localStorage.getItem('layout'), LAYOUTS, 'split'));

// Restore persisted pane sizes (clamped in case the window is now narrower).
const savedTocW = parseFloat(localStorage.getItem('tocWidth'));
if (Number.isFinite(savedTocW)) setTocWidth(savedTocW);
const savedSplit = parseFloat(localStorage.getItem('splitPos'));
if (Number.isFinite(savedSplit)) setSplitPos(savedSplit / 100);
syncGutterAria(); // covers the defaults when nothing was restored

buildHelp();
localizeShortcuts();
showEmpty();
