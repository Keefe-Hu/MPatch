const { ipcRenderer, webUtils, webFrame } = require('electron');

// Demo6 画板有独立的固定尺寸或宽高比，浏览器可跳过远离视口的内部绘制。
// 仅在预览层插入样式，不产生 DOM 节点，不改变源文件、计时器或播放控制。
webFrame.insertCSS(`
  .review-canvas .canvas-grid > .canvas-board[data-board-id] > .canvas-viewport[data-canvas-go] {
    content-visibility: auto;
  }
`);

// 在浏览器自动限制后台时钟的基础上，仅暂停正在播放的媒体与动画。
// 切回时跳过用户此前手动暂停、已换源或已卸载的对象。
const pausedMedia = new Map();
const pausedAnimations = new Set();
let background = false;
function pauseMedia(el) {
  if (el instanceof HTMLMediaElement && !el.paused && !el.ended) {
    pausedMedia.set(el, el.currentSrc || el.src);
    el.pause();
  }
}
function pauseAnimations() {
  for (const animation of document.getAnimations()) {
    if (animation.playState === 'running' && animation.timeline === document.timeline) {
      pausedAnimations.add(animation);
      animation.pause();
    }
  }
}
document.addEventListener(
  'play',
  (e) => {
    if (background) pauseMedia(e.target);
  },
  true
);
ipcRenderer.on('mpatch:background', (_, value) => {
  if (value === background) return;
  background = value;
  if (background) {
    for (const el of document.querySelectorAll('video, audio')) pauseMedia(el);
    pauseAnimations();
    document.addEventListener('animationstart', pauseAnimations);
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    return;
  }
  document.removeEventListener('animationstart', pauseAnimations);
  for (const [el, src] of pausedMedia) {
    if (el.isConnected && el.paused && !el.ended && (el.currentSrc || el.src) === src)
      el.play().catch(() => {});
  }
  pausedMedia.clear();
  for (const animation of pausedAnimations) {
    if (animation.playState === 'paused') animation.play();
  }
  pausedAnimations.clear();
  startTracking();
});

let mode = 'idle';

let activeAnnotationPointer = null;
let textEdit = null;
const interactionTrail = [];

function cssEscape(value) {
  return window.CSS && CSS.escape ? CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

function pageLocationFor(element) {
  const area = element.closest(
    '[aria-label], [data-component], section, article, main, header, nav, aside, [role]'
  );
  const pageRoot = element.closest('[data-mpatch-page-id]');
  const componentRoot = element.closest('[data-mpatch-component-id]');
  const semanticElement = element.closest('[data-mpatch-element-id]');
  const directHeading = area && [...area.children].find((child) => /^(H1|H2|H3)$/.test(child.tagName));
  const areaLabel =
    area?.getAttribute('aria-label') ||
    area?.dataset.component ||
    directHeading?.innerText ||
    selectorFor(area);
  const parent = element.parentElement;
  const siblingIndex = parent ? [...parent.children].indexOf(element) + 1 : 1;
  return {
    pageTitle: document.title.replace(/\s+/g, ' ').trim().slice(0, 80),
    pageId: pageRoot?.dataset.mpatchPageId || '',
    pageName: pageRoot?.dataset.mpatchPageName || '',
    pageType: pageRoot?.dataset.mpatchPageType || '',
    pageState: pageRoot?.dataset.mpatchState || '',
    componentId: componentRoot?.dataset.mpatchComponentId || '',
    componentName: componentRoot?.dataset.mpatchComponentName || '',
    elementId: semanticElement?.dataset.mpatchElementId || '',
    elementName: semanticElement?.dataset.mpatchElementName || '',
    area: (areaLabel || '页面主体').replace(/\s+/g, ' ').trim().slice(0, 100),
    nearbyText: (parent?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 100),
    siblingIndex,
  };
}

function annotationPoint(event) {
  return { x: Math.round(event.clientX), y: Math.round(event.clientY) };
}

// 画笔事件在原型 webview 内采集；不要监听或阻止 wheel，让 macOS 触摸板始终走浏览器
// 原生滚动链（含嵌套横向轨道、惯性和双轴滚动）。pointermove 按帧合并，避免高刷屏逐事件刷 IPC。
let pendingMove = null;
let moveFrame = 0;
function flushMove() {
  moveFrame = 0;
  if (!pendingMove) return;
  const input = pendingMove;
  pendingMove = null;
  ipcRenderer.sendToHost('annotation-input', { phase: 'move', kind: input.kind, point: input.point });
}

document.addEventListener(
  'pointerdown',
  (event) => {
    if (!['circle', 'brush', 'insert'].includes(mode) || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    pendingMove = null;
    const point = annotationPoint(event);
    if (mode === 'insert') {
      ipcRenderer.sendToHost('annotation-input', { phase: 'insert', kind: 'insert', point });
      return;
    }
    activeAnnotationPointer = { id: event.pointerId, kind: mode };
    event.target?.setPointerCapture?.(event.pointerId);
    ipcRenderer.sendToHost('annotation-input', { phase: 'start', kind: mode, point });
  },
  true
);

document.addEventListener(
  'pointermove',
  (event) => {
    if (!activeAnnotationPointer || event.pointerId !== activeAnnotationPointer.id) return;
    event.preventDefault();
    event.stopPropagation();
    pendingMove = { kind: activeAnnotationPointer.kind, point: annotationPoint(event) };
    if (!moveFrame) moveFrame = requestAnimationFrame(flushMove);
  },
  true
);

['pointerup', 'pointercancel'].forEach((eventName) => {
  document.addEventListener(
    eventName,
    (event) => {
      if (!activeAnnotationPointer || event.pointerId !== activeAnnotationPointer.id) return;
      event.preventDefault();
      event.stopPropagation();
      if (moveFrame) {
        cancelAnimationFrame(moveFrame);
        flushMove();
      }
      const kind = activeAnnotationPointer.kind;
      activeAnnotationPointer = null;
      ipcRenderer.sendToHost('annotation-input', {
        phase: eventName === 'pointerup' ? 'end' : 'cancel',
        kind,
        point: annotationPoint(event),
      });
    },
    true
  );
});

// —— 画布直改文字 ——
// 只接受「没有子 Element、且只有一个非空文本节点」的叶子，编辑后用 textContent 还原为
// 单文本节点结构，绝不改 innerHTML，避免图标、span、事件绑定被 contenteditable 破坏。
const TEXT_EDIT_SKIP_TAGS = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'SCRIPT',
  'STYLE',
  'SVG',
  'CANVAS',
  'IFRAME',
  'OPTION',
]);

function singleTextNode(element) {
  if (!(element instanceof HTMLElement) || element.children.length || element.childNodes.length !== 1)
    return null;
  if (TEXT_EDIT_SKIP_TAGS.has(element.tagName)) return null;
  const nodes = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE);
  if (nodes.length !== 1 || !nodes[0].nodeValue.trim()) return null;
  return nodes[0];
}

function findTextLeaf(start) {
  const element = start instanceof Element ? start : start?.parentElement;
  if (!element) return null;
  const own = singleTextNode(element);
  if (own) return { element, node: own };
  return null;
}
// 从 body 起记录每层的「标签 + 同级序号」，供主进程在源文件里定位同一个元素。
// 文本重复时靠它区分「两个 .row > span 都写着立即购买」中的具体一处。
function elementPath(element) {
  const path = [];
  let current = element;
  while (current && current.nodeType === 1 && current !== document.body) {
    const parent = current.parentElement;
    const siblings = parent ? [...parent.children] : [];
    path.unshift({
      tag: current.tagName.toLowerCase(),
      id: current.id,
      count: siblings.length,
      childIndex: siblings.indexOf(current),
      sameTagIndex: siblings.filter((sibling) => sibling.tagName === current.tagName).indexOf(current),
    });
    current = parent;
  }
  return path;
}

function textEditContext(element, point) {
  return {
    editId: ++textEditSeq,
    selector: selectorFor(element),
    tag: element.tagName.toLowerCase(),
    text: (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180),
    locator: {
      tag: element.tagName.toLowerCase(),
      id: element.id || '',
      className: element.getAttribute('class') || '',
      classes: [...element.classList].filter((c) => !/^lemon-/.test(c)).slice(0, 3),
      path: elementPath(element),
    },
    pageLocation: pageLocationFor(element),
    stateContext: {
      url: `${location.pathname}${location.search}${location.hash}`,
      hash: location.hash,
      interactionTrail: interactionTrail.slice(-5),
    },
    url: location.href,
    point,
  };
}

// 提交后先留在内存：主进程写回失败时，把画布上的文字还原，避免预览与文件不一致。
let textEditSeq = 0;
const pendingText = new Map();
ipcRenderer.on('mpatch:text-edit-result', (_event, result) => {
  const item = pendingText.get(result.editId);
  if (!item) return;
  pendingText.delete(result.editId);
  if (!result.applied && item.element?.isConnected) item.element.textContent = item.original;
});

function onTextEditKeydown(event) {
  if (!textEdit) return;
  event.stopPropagation();
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    endTextEdit(false);
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    endTextEdit(true);
  }
}

function onTextEditBlur() {
  if (textEdit) endTextEdit(true);
}

function beginTextEdit(start, point) {
  endTextEdit(true);
  const found = findTextLeaf(start);
  if (!found) {
    ipcRenderer.sendToHost('text-edit-blocked', { reason: 'no-leaf', point });
    return;
  }
  if (pendingText.size) return;
  const { element, node } = found;
  const original = node.nodeValue;
  const saved = {
    style: element.getAttribute('style'),
    editing: element.getAttribute('data-mpatch-editing'),
    editable: element.getAttribute('contenteditable'),
    spellcheck: element.getAttribute('spellcheck'),
  };
  const context = textEditContext(element, point);
  element.setAttribute('contenteditable', 'plaintext-only');
  element.setAttribute('spellcheck', 'false');
  element.style.outline = '2px solid #d7ff56';
  element.style.outlineOffset = '2px';
  element.style.backgroundColor = 'rgba(215,255,86,.14)';
  element.dataset.mpatchEditing = '1';
  node.nodeValue = original.trim();
  element.focus();
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  element.addEventListener('keydown', onTextEditKeydown, true);
  element.addEventListener('blur', onTextEditBlur, true);
  textEdit = { element, original, saved, context };
}

function endTextEdit(commit) {
  if (!textEdit) return;
  const { element, original, saved, context } = textEdit;
  textEdit = null;
  element.removeEventListener('keydown', onTextEditKeydown, true);
  element.removeEventListener('blur', onTextEditBlur, true);
  if (!element.isConnected) {
    send('notice', '原型已刷新该元素，文案未写入');
    return;
  }
  const edited = commit
    ? (element.innerText || element.textContent || '')
        .replace(/\r?\n/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim()
    : '';
  const restore = (value) => {
    restoreAttr(element, 'contenteditable', saved.editable);
    restoreAttr(element, 'data-mpatch-editing', saved.editing);
    restoreAttr(element, 'style', saved.style);
    if (saved.spellcheck === null) element.removeAttribute('spellcheck');
    else element.setAttribute('spellcheck', saved.spellcheck);
    // contenteditable 期间可能插入换行/多余节点；统一还原为单个文本节点。
    element.textContent = value;
  };
  if (!commit || !edited || edited === original.trim()) {
    restore(original);
    ipcRenderer.sendToHost('text-edit-cancelled', context);
    return;
  }
  // 保留源码里的前导/尾随空白，只替换文案主体，HTML 缩进与换行不变。
  const leading = original.match(/^\s*/)[0];
  const trailing = original.match(/\s*$/)[0];
  const finalText = leading + edited + trailing;
  restore(finalText);
  pendingText.set(context.editId, { element, original });
  ipcRenderer.sendToHost('text-edited', {
    ...context,
    oldText: original,
    newText: finalText,
    displayOld: original.trim(),
    displayNew: edited,
  });
}

document.addEventListener(
  'click',
  (event) => {
    if (mode === 'text') {
      // 编辑中阻止原型点击和跳转。
      if (textEdit && textEdit.element.contains(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      beginTextEdit(event.target, { x: event.clientX, y: event.clientY });
      return;
    }
    if (['circle', 'brush', 'insert'].includes(mode) || preview.length) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (mode !== 'select' && !(mode === 'idle' && event.shiftKey)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.target === document.body || !document.body.contains(event.target)) return;
    emitSelection([event.target], { append: event.shiftKey });
  },
  true
);

// 预览状态下的业务点击不被拦截。只记录最近的到达路径，供后续标注冻结为状态上下文。
document.addEventListener(
  'click',
  (event) => {
    if (mode !== 'idle') return;
    const element = event.target instanceof Element ? event.target : null;
    if (!element) return;
    window.setTimeout(() => {
      const text = (
        element.getAttribute('aria-label') ||
        element.innerText ||
        element.textContent ||
        element.tagName
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48);
      interactionTrail.push({ action: text || '页面交互', selector: selectorFor(element) });
      if (interactionTrail.length > 5) interactionTrail.shift();
      ipcRenderer.sendToHost('prototype-state', {
        pageLocation: pageLocationFor(element),
        url: `${location.pathname}${location.search}${location.hash}`,
        interactionTrail: interactionTrail.slice(),
      });
    }, 0);
  },
  false
);

// 原生 webview 会吞掉落在预览区的拖拽事件，转发给宿主统一处理（避免原型页被拖入文件导航）。
function guestFilePath(file) {
  try {
    if (webUtils?.getPathForFile) return webUtils.getPathForFile(file);
  } catch {}
  return file.path || '';
}
function isGuestFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}
document.addEventListener(
  'dragenter',
  (event) => {
    if (!isGuestFileDrag(event)) return;
    event.preventDefault();
    ipcRenderer.sendToHost('external-drag-start');
  },
  true
);
document.addEventListener(
  'dragover',
  (event) => {
    if (!isGuestFileDrag(event)) return;
    event.preventDefault();
  },
  true
);
document.addEventListener(
  'drop',
  (event) => {
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    event.preventDefault();
    ipcRenderer.sendToHost('external-drop', { paths: files.map(guestFilePath).filter(Boolean) });
  },
  true
);

const send = (key, data) => ipcRenderer.sendToHost(key, data);
const receive = (key, fn) =>
  ipcRenderer.on('mpatch:' + key, (_, payload) => {
    try {
      fn(payload);
    } catch (e) {
      send('notice', e.message);
    }
  });
const box = (el) => {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x, y, width, height };
};
function selectorFor(el) {
  const parts = [];
  while (el && el.nodeType === 1) {
    const tag = el.localName;
    if (el.id && document.querySelectorAll('#' + cssEscape(el.id)).length === 1) {
      parts.unshift('#' + cssEscape(el.id));
      break;
    }
    if (el === document.body || el === document.documentElement) {
      parts.unshift(tag);
      break;
    }
    const peers = [...el.parentElement.children].filter((s) => s.localName === tag);
    parts.unshift(tag + (peers.length > 1 ? ':nth-of-type(' + (peers.indexOf(el) + 1) + ')' : ''));
    el = el.parentElement;
  }
  return parts.join(' > ');
}
function label(el) {
  return (
    el.dataset.mpatchComponentName ||
    el.getAttribute('aria-label') ||
    (el.id ? '#' + el.id : el.classList.length ? '.' + el.classList[0] : el.localName)
  );
}
const resolves = (selector) => {
  const nodes = document.querySelectorAll(selector);
  if (nodes.length !== 1) throw Error('找不到唯一目标，请回到原页面后重新选择');
  return nodes[0];
};
const nameOf = (el) => ({ selector: selectorFor(el), label: label(el) });
const inspectProps = [
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
  'color',
  'background-color',
  'width',
  'height',
  'padding',
  'margin',
  'gap',
  'border-width',
  'border-color',
  'border-style',
  'border-radius',
  'display',
  'flex-direction',
  'align-items',
  'justify-content',
  'opacity',
  'text-align',
];
function describe(el) {
  const t = textEditContext(el);
  const css = getComputedStyle(el);
  const breadcrumbs = [];
  for (let item = el; item && item !== document.body; item = item.parentElement)
    breadcrumbs.unshift(nameOf(item));
  const group = el.dataset.mpatchComponentId
    ? '[data-mpatch-component-id="' + cssEscape(el.dataset.mpatchComponentId) + '"]'
    : el.classList.length
      ? el.localName + [...el.classList].map((c) => '.' + cssEscape(c)).join('')
      : '';
  const peers = group ? document.querySelectorAll(group) : [];
  return {
    ...t,
    rect: box(el),
    snippet: el.outerHTML.slice(0, 500),
    label: label(el),
    breadcrumbs,
    children: [...el.children]
      .filter((c) => c.getClientRects().length)
      .slice(0, 40)
      .map(nameOf),
    group,
    peerCount: peers.length,
    src: el.getAttribute('src'),
    inline: el.getAttribute('style'),
    styles: Object.fromEntries(inspectProps.map((p) => [p, css.getPropertyValue(p)])),
  };
}
function emitSelection(nodes, opts = {}) {
  if (!nodes.length || nodes.some((el) => !document.body.contains(el) || el === document.body))
    throw Error('请在页面内选择具体组件');
  if (nodes.length > 200) throw Error('一次最多选取 200 个对象，请缩小范围');
  send('selection', { ...opts, targets: nodes.map(describe) });
}
function region(r) {
  const set = new Set();
  for (let i = 1; i <= 5; i++)
    for (let j = 1; j <= 5; j++) {
      let el = document.elementFromPoint(r.x + (r.width * i) / 6, r.y + (r.height * j) / 6);
      for (; el && el !== document.body; el = el.parentElement) set.add(el);
    }
  const score = (el) => {
    const b = box(el);
    const area = ['x', 'y'].reduce((n, k, i) => {
      const size = i ? 'height' : 'width';
      return n * Math.max(0, Math.min(b[k] + b[size], r[k] + r[size]) - Math.max(b[k], r[k]));
    }, 1);
    return area / (b.width * b.height + r.width * r.height - area || 1);
  };
  return [...set].filter((el) => document.body.contains(el)).sort((a, b) => score(b) - score(a));
}
receive('pick', ({ area, point, id }) => {
  const candidates = area ? region(area) : [];
  const el = candidates[0] || document.elementFromPoint(point.x, point.y);
  if (!el) throw Error('未找到目标，请重试');
  emitSelection([el], { id, candidates: candidates.slice(0, 5).map(nameOf) });
});
receive('resolve', ({ selectors, focus = false, group, action }) => {
  const nodes = group ? [...document.querySelectorAll(group)] : selectors.map(resolves);
  if (focus) nodes[0]?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  emitSelection(nodes, { action });
});
receive('set-mode', (next) => {
  mode = next;
  hovered = null;
  activeAnnotationPointer = null;
  if (next !== 'text' && textEdit) endTextEdit(true);
  send('hover', null);
});
let hovered;
document.addEventListener(
  'pointermove',
  (event) => {
    if (mode !== 'select' || hovered === event.target) return;
    hovered = event.target;
    send('hover', { ...box(hovered), label: label(hovered) });
  },
  true
);
document.addEventListener('mouseleave', () => {
  hovered = null;
  send('hover', null);
});
document.addEventListener(
  'keydown',
  (event) => {
    if (textEdit || event.isComposing || event.target.closest?.('input,textarea,[contenteditable]')) return;
    if (event.key === 'Escape' || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z')) {
      event.preventDefault();
      event.stopPropagation();
      send('shortcut', event.key === 'Escape' ? 'escape' : event.shiftKey ? 'redo' : 'undo');
    }
  },
  true
);

// 锚点使用每帧的实际矩形，处理嵌套滚动、固定元素和响应式布局。
const trackedNodes = new Map();
let anchors = [],
  frame = 0,
  previous = '';
function track() {
  if (background || frame || !anchors.length) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const rects = anchors.map((selector) => {
      try {
        let el = trackedNodes.get(selector);
        if (!el?.isConnected) {
          el = resolves(selector);
          trackedNodes.set(selector, el);
        }
        return el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }) ? box(el) : null;
      } catch {
        return null;
      }
    });
    const key = JSON.stringify(rects);
    if (previous !== key) {
      previous = key;
      send('positions', { selectors: anchors, rects });
    }
  });
}
const observer = new MutationObserver((records) => {
  if (
    records.some(
      (record) =>
        record.type === 'childList' || record.attributeName === 'id' || record.attributeName === 'class'
    )
  )
    trackedNodes.clear();
  track();
});
receive('track', (selectors) => {
  if (anchors.length === selectors.length && selectors.every((s, i) => s === anchors[i])) return;
  anchors = selectors;
  startTracking();
});
function startTracking() {
  observer.disconnect();
  trackedNodes.clear();
  previous = '';
  if (background || !anchors.length) {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    return;
  }
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  track();
}
document.addEventListener('scroll', track, true);
window.addEventListener('resize', track);
document.addEventListener('transitionend', track, true);
window.addEventListener('load', track, true);

const restoreAttr = (el, key, v) => (v === null ? el.removeAttribute(key) : el.setAttribute(key, v));
let preview = [];
function resetPreview() {
  for (const { el, edit } of preview) {
    if (edit.name === 'text') {
      if (el.textContent === edit.value) el.textContent = edit.old;
    } else if (el.getAttribute(edit.name) === edit.value) restoreAttr(el, edit.name, edit.old);
  }
  preview = [];
}
receive('settle', (id) => {
  if (textEdit) endTextEdit(true);
  send('settled', id);
});
receive('discard', resetPreview);
receive('applied', () => {
  preview = [];
});
receive('preview', ({ serial, targets, styles, image, find, replacement, global }) => {
  resetPreview();
  try {
    const nodes = global
      ? [...document.body.querySelectorAll('*')].filter(
          (el) =>
            singleTextNode(el) &&
            el.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
            el.textContent.includes(find)
        )
      : targets.map((t) => resolves(t.selector));
    const batch = [];
    if (nodes.length > 500) throw Error('超过 500 处，请缩小范围');
    nodes.forEach((el, i) => {
      const t = textEditContext(el);
      if (!global && JSON.stringify(t.locator) !== JSON.stringify(targets[i].locator))
        throw Error('对象已变化，请重新选择');
      const queue = (name, old, value) => {
        if (old !== value)
          batch.push({ el, edit: { name, old, value, locator: t.locator, selector: t.selector } });
      };
      if (find) {
        if (!singleTextNode(el) || !el.textContent.includes(find)) return;
        const value = el.textContent.replaceAll(find, () => replacement);
        if (!value.trim()) throw Error('不能将整段文字替换为空');
        queue('text', el.textContent, value);
        return;
      }
      if (Object.keys(styles).length) {
        const tmp = document.createElement('div');
        restoreAttr(tmp, 'style', el.getAttribute('style'));
        for (const [key, value] of Object.entries(styles)) {
          if (!inspectProps.includes(key) || !CSS.supports(key, value) || /url\s*\(/i.test(value))
            throw Error('请检查 ' + key + ' 的值');
          tmp.style.setProperty(key, value, el.style.getPropertyPriority(key));
        }
        queue('style', el.getAttribute('style'), tmp.getAttribute('style'));
      }
      if (image) {
        if (
          el.tagName !== 'IMG' ||
          el.hasAttribute('srcset') ||
          el.closest('picture') ||
          document.querySelector('base[href]')
        )
          throw Error('仅支持没有 srcset、picture 和 base 的普通图片');
        queue('src', el.getAttribute('src'), image);
      }
    });
    preview = batch;
    for (const { el, edit } of batch) {
      if (edit.name === 'text') el.textContent = edit.value;
      else el.setAttribute(edit.name, edit.value);
    }
    send('previewed', { serial, url: location.href, edits: batch.map((row) => row.edit) });
  } catch (e) {
    resetPreview();
    send('previewed', { serial, error: e.message });
  }
});
