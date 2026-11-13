const state = {
  project: null,
  mode: 'idle',
  target: null,
  changes: [],
  annotations: [],
  scrollPositions: new Map(),
  selectedAnnotationId: null,
  drawing: null,
  webviewReady: false,
  lastPreviewSize: '',
  prototypeState: null,
  interactionTrail: [],
  pendingProjectRestore: false
};

const $ = (id) => document.getElementById(id);
const view = $('prototypeView');
const stage = $('previewStage');
const layer = $('annotationLayer');
const intent = $('intent');
const operation = $('operation');
const modeHelp = $('modeHelp');
const operationLabels = { modify: '修改', insert: '插入', delete: '删除', optimize: '优化' };
const modeCopy = {
  idle: '交互预览已开启：可直接操作原型；选择工具后再定位或圈改。',
  select: '点击页面元素；点击已有圈选或涂抹，可单独删除。',
  circle: '拖动圈选一个区域；松开后输入你的修改需求。',
  brush: '涂抹需要弱化、删除或调整的区域；松开后补充需求。',
  insert: '点击你希望插入内容附近的位置，再描述要新增什么。'
};

// 日志先在内存攒批，1 秒一次 IPC；主进程再批量落盘。避免滚动时逐帧跨进程写文件。
const diagnosticBuffer = [];
let diagnosticTimer = null;
function logDiagnostic(message) {
  diagnosticBuffer.push(message);
  if (diagnosticBuffer.length > 400) {
    const dropped = diagnosticBuffer.length - 399;
    diagnosticBuffer.splice(0, dropped);
    diagnosticBuffer.unshift(`...dropped ${dropped} lines`);
  }
  if (diagnosticTimer) return;
  diagnosticTimer = setTimeout(() => {
    diagnosticTimer = null;
    window.lemon.logDiagnostics?.(diagnosticBuffer.splice(0)).catch(() => {});
  }, 1000);
}
async function flushDiagnostics() {
  if (diagnosticTimer) { clearTimeout(diagnosticTimer); diagnosticTimer = null; }
  const batch = diagnosticBuffer.splice(0);
  if (batch.length) await window.lemon.logDiagnostics?.(batch).catch(() => {});
}

let resizeFrame = 0;
function schedulePreviewResize() {
  if (resizeFrame) return;
  resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; resizePreview(); });
}

function resizePreview() {
  if (stage.classList.contains('hidden')) return;
  const bounds = stage.getBoundingClientRect();
  const width = Math.max(1, Math.round(bounds.width));
  const height = Math.max(1, Math.round(bounds.height));
  const signature = `${width}x${height}`;
  // 尺寸没变就绝不触碰 webview：每次写 width/height 都会触发原生控件重新布局。
  if (state.lastPreviewSize === signature) return;
  state.lastPreviewSize = signature;
  // Electron webview 是原生控件，除 CSS 外还必须写入像素级 width/height 属性，
  // 否则会回退到默认 300px 高度。
  view.style.width = `${width}px`;
  view.style.height = `${height}px`;
  view.setAttribute('width', String(width));
  view.setAttribute('height', String(height));
  logDiagnostic(`preview-resize stage=${signature}`);
}

function hasProject() { return Boolean(state.project); }
function escapeHtml(value) { return String(value || '').replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c])); }
function short(value, length = 85) { const text = String(value || '').replace(/\s+/g, ' ').trim(); return text.length > length ? `${text.slice(0, length - 1)}…` : text; }

function hasUnsavedWork() {
  return state.changes.length > 0 || state.annotations.length > 0;
}

// 「打开 HTML 原型」与「打开会话」都会覆盖同一份工作区状态，切换前统一确认。
async function confirmDiscard(action) {
  if (!hasUnsavedWork()) return true;
  return window.confirm(`当前有 ${state.changes.length} 条修改需求、${state.annotations.length} 处笔迹尚未保存。${action}会清空它们，是否继续？`);
}

function renderFileInfo() {
  const button = $('fileInfo');
  if (state.project?.filePath) {
    button.textContent = state.project.filePath;
    button.disabled = false;
    button.title = '点击在 Finder 中显示该原型文件';
  } else {
    button.textContent = '尚未打开原型';
    button.disabled = true;
    button.title = '打开 HTML 原型后可在此定位文件';
  }
}

// 单一状态重置入口：两个「打开」路径都必须经过它，避免滚动/交互/选中状态串场。
function resetWorkspace() {
  state.target = null;
  state.changes = [];
  state.annotations = [];
  state.scrollPositions.clear();
  state.prototypeState = null;
  state.interactionTrail = [];
  state.webviewReady = false;
  state.lastPreviewSize = '';
  clearSelectedAnnotation();
  resetTarget();
  renderAnnotations();
  renderChanges();
}

// 单一原型加载入口：对话框、会话恢复、拖拽三条路径共用。
async function applyProject(project) {
  state.project = project;
  state.webviewReady = false;
  state.lastPreviewSize = '';
  renderFileInfo();
  $('refreshPrototype').disabled = false;
  $('emptyState').classList.add('hidden');
  stage.classList.remove('hidden');
  requestAnimationFrame(resizePreview);
  const preloadUrl = await window.lemon.getWebviewPreload();
  view.setAttribute('preload', preloadUrl);
  const nextUrl = project.fileUrl;
  // 同一地址不会触发 dom-ready；显式重载以保证标注层与滚动状态重新同步。
  if (view.getAttribute('src') === nextUrl) {
    try { view.reloadIgnoringCache(); } catch { view.src = nextUrl; }
  } else {
    view.src = nextUrl;
  }
}

function showEmptyState() {
  stage.classList.add('hidden');
  $('emptyState').classList.remove('hidden');
  $('refreshPrototype').disabled = true;
}

async function openHtmlProject(project, { preserveWork = false } = {}) {
  if (!preserveWork) {
    if (!await confirmDiscard('打开新原型')) return;
    resetWorkspace();
  }
  await applyProject(project);
  modeHelp.textContent = `已打开原型：${project.fileName}`;
}

async function openProject() {
  const project = await window.lemon.openHtml();
  if (!project) return;
  // 会话里的原型路径失效时，重新选文件只补路径，保留已恢复的修改清单。
  const preserveWork = state.pendingProjectRestore;
  state.pendingProjectRestore = false;
  await openHtmlProject(project, { preserveWork });
}

async function openFromPaths(paths) {
  const raw = paths.find(Boolean);
  if (!raw) { modeHelp.textContent = '无法读取拖入文件的路径。'; return; }
  const resolved = await window.lemon.resolvePath(raw);
  if (!resolved?.ok) { modeHelp.textContent = `无法打开文件：${resolved?.error || '未知错误'}`; return; }
  if (resolved.kind === 'session') await loadSession(resolved.filePath);
  else await openHtmlProject(resolved.project);
}

function resetTarget() {
  state.target = null;
  $('targetName').textContent = '尚未选择元素';
  $('targetStatus').classList.remove('selected');
  $('targetCard').innerHTML = '<p>在左侧选择工具后，在原型上点选或圈选位置。</p>';
}

function selectTarget(target, annotation) {
  if (!target) return;
  const receivedContexts = target.scrollContexts?.length
    ? target.scrollContexts
    : target.scrollContext ? [target.scrollContext] : [];
  if (annotation?.id && receivedContexts.length) {
    const savedAnnotation = state.annotations.find(item => item.id === annotation.id);
    if (savedAnnotation) {
      savedAnnotation.scrollContexts = receivedContexts.map(context => ({
        selector: context.selector,
        initialTop: context.top,
        initialLeft: context.left
      }));
      receivedContexts.forEach(context => state.scrollPositions.set(context.selector, context));
      updateAnnotationPositions();
    }
  }
  state.target = { ...target, annotation };
  $('targetName').textContent = target.text ? short(target.text, 28) : `${target.tag || '区域'} 元素`;
  $('targetStatus').classList.add('selected');
  $('targetCard').innerHTML = `<strong>${escapeHtml(target.text || `${target.tag || '页面'} 区域`)}</strong><code>${escapeHtml(target.selector || target.parentSelector || '视觉标注区域')}</code>`;
  if (state.mode === 'select') {
    setMode('idle');
    modeHelp.textContent = '已选择组件。你可以描述需求并加入修改清单，或继续操作原型。';
  }
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('.tool').forEach(button => button.classList.toggle('active', button.dataset.tool === mode));
  modeHelp.textContent = modeCopy[mode];
  // 标注 SVG 永远不接管预览空白区域；只有选择模式下已有笔迹可被点击。
  // 新建标注的指针输入由 webview 内部采集，从而不阻断原型的原生滚动。
  layer.classList.toggle('selecting', mode === 'select');
  layer.style.pointerEvents = 'none';
  if (state.webviewReady) {
    try { view.send('mpatch:set-mode', mode); }
    catch (error) { logDiagnostic(`set-mode-error ${error.message}`); }
  }
}

function selectAnnotation(id) {
  state.selectedAnnotationId = id;
  layer.querySelectorAll('[data-annotation-id]').forEach(node => node.classList.toggle('is-selected', node.dataset.annotationId === id));
  $('deleteSelectedAnnotation').disabled = !id;
  if (id) modeHelp.textContent = '已选中笔迹。可删除，或切换工具继续标注。';
}

function clearSelectedAnnotation() {
  state.selectedAnnotationId = null;
  $('deleteSelectedAnnotation').disabled = true;
  layer.querySelectorAll('.is-selected').forEach(node => node.classList.remove('is-selected'));
}

function createSvg(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([name, value]) => node.setAttribute(name, value));
  layer.appendChild(node);
  return node;
}

function annotationTransform(annotation) {
  const contexts = annotation.scrollContexts?.length
    ? annotation.scrollContexts
    : annotation.scrollContext ? [annotation.scrollContext] : [];
  if (!contexts.length) return '';
  const delta = contexts.reduce((sum, context) => {
    const position = state.scrollPositions.get(context.selector);
    if (!position) return sum;
    sum.x += context.initialLeft - position.left;
    sum.y += context.initialTop - position.top;
    return sum;
  }, { x: 0, y: 0 });
  const x = Math.round(delta.x);
  const y = Math.round(delta.y);
  return x || y ? `translate(${x} ${y})` : '';
}

let annotationFrame = 0;
function scheduleAnnotationUpdate() {
  if (annotationFrame || !state.annotations.length) return;
  annotationFrame = requestAnimationFrame(() => { annotationFrame = 0; updateAnnotationPositions(); });
}

function updateAnnotationPositions() {
  const byId = new Map(state.annotations.map(annotation => [annotation.id, annotation]));
  layer.querySelectorAll('[data-annotation-id]').forEach(node => {
    const annotation = byId.get(node.dataset.annotationId);
    if (!annotation) return;
    const transform = annotationTransform(annotation);
    if (transform) {
      if (node.getAttribute('transform') !== transform) node.setAttribute('transform', transform);
    } else if (node.hasAttribute('transform')) {
      node.removeAttribute('transform');
    }
  });
}

// 没有笔迹时，原型页完全不上报滚动，滚动期间零跨进程 IPC。
function syncScrollTracking() {
  if (!state.webviewReady) return;
  try { view.send('mpatch:scroll-tracking', state.annotations.length > 0); }
  catch (error) { logDiagnostic(`scroll-tracking-error ${error.message}`); }
}

function renderAnnotations() {
  layer.innerHTML = '';
  state.annotations.forEach(annotation => {
    annotation.id ||= crypto.randomUUID();
    if (annotation.type === 'circle') {
      createSvg('ellipse', {
        class: 'annotation-shape',
        'data-annotation-id': annotation.id,
        cx: annotation.x + annotation.width / 2,
        cy: annotation.y + annotation.height / 2,
        rx: annotation.width / 2,
        ry: annotation.height / 2,
        transform: annotationTransform(annotation)
      });
    }
    if (annotation.type === 'brush') createSvg('path', { class: 'annotation-path', 'data-annotation-id': annotation.id, d: annotation.path, transform: annotationTransform(annotation) });
    if (annotation.type === 'insert') createSvg('circle', { class: 'annotation-shape', 'data-annotation-id': annotation.id, cx: annotation.x, cy: annotation.y, r: 11, transform: annotationTransform(annotation) });
  });
  if (state.selectedAnnotationId) selectAnnotation(state.selectedAnnotationId);
  syncScrollTracking();
}

function pickAt(point, annotation) {
  if (!state.webviewReady) return;
  if (annotation) state.pendingAnnotation = annotation;
  try {
    view.send('mpatch:select-at', { x: Math.round(point.x), y: Math.round(point.y) });
  } catch (error) {
    logDiagnostic(`pick-target-error ${error.message}`);
    state.pendingAnnotation = null;
  }
}

function finishDrawing() {
  const drawing = state.drawing;
  state.drawing = null;
  if (!drawing) return;
  if (drawing.kind === 'brush' && drawing.points.length < 2) { drawing.node.remove(); return; }
  const annotation = drawing.kind === 'circle'
    ? { id: crypto.randomUUID(), type: 'circle', x: Math.round(drawing.start.x), y: Math.round(drawing.start.y), width: Math.round(Math.abs(drawing.end.x - drawing.start.x)), height: Math.round(Math.abs(drawing.end.y - drawing.start.y)) }
    : { id: crypto.randomUUID(), type: 'brush', path: drawing.node.getAttribute('d') };
  state.annotations.push(annotation);
  syncScrollTracking();
  drawing.node.dataset.annotationId = annotation.id;
  selectAnnotation(annotation.id);
  const center = drawing.kind === 'circle'
    ? { x: (drawing.start.x + drawing.end.x) / 2, y: (drawing.start.y + drawing.end.y) / 2 }
    : drawing.points[Math.floor(drawing.points.length / 2)];
  pickAt(center, annotation);
  setMode('idle');
  intent.focus();
}

function startAnnotation(kind, point) {
  if (!hasProject()) return;
  if (kind === 'insert') {
    const annotation = { id: crypto.randomUUID(), type: 'insert', x: Math.round(point.x), y: Math.round(point.y) };
    createSvg('circle', { class: 'annotation-shape', 'data-annotation-id': annotation.id, cx: point.x, cy: point.y, r: 14 });
    state.annotations.push(annotation);
    syncScrollTracking();
    pickAt(point, annotation);
    selectAnnotation(annotation.id);
    operation.value = 'insert';
    setMode('idle');
    intent.focus();
    return;
  }
  if (!['circle', 'brush'].includes(kind)) return;
  if (kind === 'circle') {
    const node = createSvg('ellipse', { class: 'annotation-shape', cx: point.x, cy: point.y, rx: 1, ry: 1 });
    state.drawing = { kind: 'circle', start: point, end: point, node };
  } else {
    const node = createSvg('path', { class: 'annotation-path', d: `M ${point.x} ${point.y}` });
    state.drawing = { kind: 'brush', points: [point], node };
  }
}

function moveAnnotation(point) {
  const drawing = state.drawing;
  if (!drawing) return;
  if (drawing.kind === 'circle') {
    drawing.end = point;
    drawing.node.setAttribute('cx', (drawing.start.x + point.x) / 2);
    drawing.node.setAttribute('cy', (drawing.start.y + point.y) / 2);
    drawing.node.setAttribute('rx', Math.abs(point.x - drawing.start.x) / 2);
    drawing.node.setAttribute('ry', Math.abs(point.y - drawing.start.y) / 2);
  } else {
    drawing.points.push(point);
    drawing.node.setAttribute('d', `${drawing.node.getAttribute('d')} L ${point.x} ${point.y}`);
  }
}

layer.addEventListener('pointerdown', event => {
  if (state.mode !== 'select') return;
  const annotationNode = event.target.closest?.('[data-annotation-id]');
  if (!annotationNode) return;
  event.preventDefault();
  event.stopPropagation();
  selectAnnotation(annotationNode.dataset.annotationId);
  setMode('idle');
});

view.addEventListener('dom-ready', () => {
  state.webviewReady = true;
  resizePreview();
  setMode(state.mode);
  renderAnnotations();
  view.executeJavaScript(`({
    viewport: { width: window.innerWidth, height: window.innerHeight },
    document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
    body: { width: document.body?.scrollWidth, height: document.body?.scrollHeight, background: getComputedStyle(document.body).backgroundColor }
  })`).then(metrics => logDiagnostic(`prototype-metrics ${JSON.stringify(metrics)}`)).catch(error => logDiagnostic(`prototype-metrics-error ${error.message}`));
});

function refreshPrototype() {
  if (!hasProject() || !state.webviewReady) return;
  state.webviewReady = false;
  state.pendingAnnotation = null;
  resetTarget();
  modeHelp.textContent = '正在重新加载原型中的 HTML、CSS、JS 和本地资源…';
  try {
    view.reloadIgnoringCache();
  } catch (error) {
    logDiagnostic(`refresh-error ${error.message}`);
    modeHelp.textContent = '刷新失败，请重新打开该 HTML 文件。';
  }
}

new ResizeObserver(schedulePreviewResize).observe(stage);

view.addEventListener('ipc-message', event => {
  // 原生 webview 会吞掉落在预览区的拖拽事件，由 guest preload 转发。
  if (event.channel === 'external-drag-start') { showDropOverlay(true); return; }
  if (event.channel === 'external-drop') {
    showDropOverlay(false);
    const paths = event.args[0]?.paths || [];
    if (paths.length) openFromPaths(paths);
    return;
  }
  if (event.channel === 'annotation-input') {
    const input = event.args[0];
    if (!input?.point) return;
    if (input.phase === 'start' || input.phase === 'insert') startAnnotation(input.kind, input.point);
    if (input.phase === 'move') moveAnnotation(input.point);
    if (input.phase === 'end' || input.phase === 'cancel') finishDrawing();
    return;
  }
  if (event.channel === 'element-selected') {
    selectTarget(event.args[0], state.pendingAnnotation || null);
    state.pendingAnnotation = null;
    return;
  }
  if (event.channel === 'prototype-state') {
    const snapshot = event.args[0];
    state.prototypeState = snapshot || null;
    state.interactionTrail = snapshot?.interactionTrail || [];
    return;
  }
  if (event.channel === 'prototype-scroll') {
    const position = event.args[0];
    if (!position?.selector) return;
    state.scrollPositions.set(position.selector, position);
    scheduleAnnotationUpdate();
    return;
  }
  if (event.channel === 'inspector-error') logDiagnostic(`inspector-error ${JSON.stringify(event.args[0])}`);
});

function addChange() {
  const description = intent.value.trim();
  if (!state.target) { modeHelp.textContent = '请先在原型上选择一个元素或区域。'; return; }
  if (!description && operation.value !== 'delete') {
    modeHelp.textContent = '请先输入你的修改需求，再加入清单。';
    intent.focus();
    return;
  }
  const type = operation.value;
  state.changes.push({
    id: crypto.randomUUID(),
    type,
    target: state.target,
    intent: description || '删除或隐藏该元素，保持其他区域不变。',
    createdAt: new Date().toISOString()
  });
  intent.value = '';
  resetTarget();
  renderChanges();
  modeHelp.textContent = '已加入清单。继续标注，或生成精简 Prompt。';
}

function renderChanges() {
  $('changeCount').textContent = state.changes.length;
  $('clearChanges').disabled = !state.changes.length;
  const list = $('changeList');
  if (!state.changes.length) { list.innerHTML = '<p class="list-empty">还没有修改需求。</p>'; return; }
  list.innerHTML = state.changes.map((change, index) => `
    <article class="change-card"><b>${index + 1}. ${operationLabels[change.type]} · ${escapeHtml(short(change.target.text || change.target.selector || '标注区域', 34))}</b>
    <p>${escapeHtml(change.intent)}</p><button data-delete-change="${change.id}" title="删除这条需求">×</button></article>`).join('');
}

$('changeList').addEventListener('click', event => {
  const id = event.target.dataset.deleteChange;
  if (!id) return;
  state.changes = state.changes.filter(change => change.id !== id);
  renderChanges();
});

$('clearChanges').addEventListener('click', () => {
  if (!state.changes.length) return;
  state.changes = [];
  renderChanges();
  modeHelp.textContent = '已清空修改清单。';
});

function targetLine(target, expanded = false) {
  const selector = target.selector || target.parentSelector || '圈选区域';
  const current = target.text ? `当前=${JSON.stringify(short(target.text, 90))}` : '';
  const page = target.pageLocation;
  const semanticLocation = page ? [
    page.pageName && `页面实例=${JSON.stringify(page.pageName)}${page.pageId ? `(${page.pageId})` : ''}`,
    page.pageState && `状态=${page.pageState}`,
    page.componentName && `组件=${JSON.stringify(page.componentName)}${page.componentId ? `(${page.componentId})` : ''}`,
    page.elementName && `目标=${JSON.stringify(page.elementName)}${page.elementId ? `(${page.elementId})` : ''}`
  ].filter(Boolean).join('；') : '';
  const pageLocation = page ? [
    !semanticLocation && page.pageTitle && `页面=${JSON.stringify(page.pageTitle)}`,
    !semanticLocation && page.area && `区域=${JSON.stringify(short(page.area, 75))}`,
    !semanticLocation && page.nearbyText && `邻近=${JSON.stringify(short(page.nearbyText, 75))}`,
    !semanticLocation && page.siblingIndex && `同级第${page.siblingIndex}项`
  ].filter(Boolean).join('；') : '';
  const trail = target.stateContext?.interactionTrail?.length
    ? `到达路径=${target.stateContext.interactionTrail.map(item => short(item.action, 32)).join(' → ')}`
    : '';
  const urlState = !semanticLocation && target.stateContext?.hash ? `状态=${target.stateContext.hash}` : '';
  const location = target.annotation?.type === 'insert' ? `位置=${Math.round(target.annotation.x)},${Math.round(target.annotation.y)}` : '';
  const context = expanded && target.snippet ? `\n局部HTML=${target.snippet}` : '';
  return [semanticLocation, trail, urlState, pageLocation, `DOM=${selector}`, current, location].filter(Boolean).join('；') + context;
}

function promptFor(expanded = false) {
  if (!state.changes.length) return '';
  const file = state.project?.fileName || '当前 HTML 文件';
  const intro = `修改 \`${file}\`。全局：未标注区域不变；沿用现有设计语言；兼容桌面端和移动端；不引入新框架。`;
  const lines = [intro, ''];
  state.changes.forEach((change, index) => {
    const code = { modify: 'M', insert: 'I', delete: 'D', optimize: 'O' }[change.type];
    lines.push(`[${code}${index + 1}] ${targetLine(change.target, expanded)}`);
    lines.push(`需求=${change.intent}`);
    if (change.type === 'insert') lines.push('说明=在该元素附近选择合适的父容器与插入位置；样式自动沿用页面体系。');
    if (change.type === 'delete') lines.push('说明=只删除或隐藏该目标，不影响相邻功能。');
    lines.push('');
  });
  lines.push('自行决定必要的 HTML/CSS/JS 实现；完成后简述修改过的文件与内容。');
  return lines.join('\n');
}

function showPrompt() {
  if (!state.changes.length) { modeHelp.textContent = '先加入至少一条修改需求，才能生成 Prompt。'; return; }
  const prompt = promptFor(false);
  $('promptOutput').value = prompt;
  $('tokenEstimate').textContent = `约 ${Math.ceil(prompt.length / 2.2)} Tokens`;
  $('promptDialog').showModal();
}

async function copy(value, button) {
  await navigator.clipboard.writeText(value);
  const original = button.textContent;
  button.textContent = '已复制';
  setTimeout(() => { button.textContent = original; }, 1200);
}

async function showDiagnostics() {
  resizePreview();
  const stageBounds = stage.getBoundingClientRect();
  const data = {
    stage: { width: Math.round(stageBounds.width), height: Math.round(stageBounds.height) },
    webview: {
      clientWidth: view.clientWidth,
      clientHeight: view.clientHeight,
      cssWidth: view.style.width,
      cssHeight: view.style.height,
      attrWidth: view.getAttribute('width'),
      attrHeight: view.getAttribute('height')
    }
  };
  data.annotations = state.annotations.map(annotation => ({
    id: annotation.id,
    type: annotation.type,
    scrollContexts: annotation.scrollContexts || (annotation.scrollContext ? [annotation.scrollContext] : []),
    currentScroll: (annotation.scrollContexts || (annotation.scrollContext ? [annotation.scrollContext] : [])).map(context => state.scrollPositions.get(context.selector) || null)
  }));
  try {
    data.prototype = await view.executeJavaScript(`({
      viewport: { width: innerWidth, height: innerHeight },
      document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
      body: { width: document.body?.scrollWidth, height: document.body?.scrollHeight, background: getComputedStyle(document.body).backgroundColor }
    })`);
  } catch (error) { data.prototypeError = error.message; }
  logDiagnostic(`diagnostic-snapshot ${JSON.stringify(data)}`);
  await flushDiagnostics();
  $('diagnosticOutput').textContent = `${JSON.stringify(data, null, 2)}\n\n最近日志：\n${(await window.lemon.readDiagnostic()).slice(-3000)}`;
  $('diagnosticDialog').showModal();
}

async function saveSession() {
  const saved = await window.lemon.saveSession({ version: 1, project: state.project, changes: state.changes, annotations: state.annotations });
  if (saved) modeHelp.textContent = `会话已保存：${saved.split('/').pop()}`;
}

async function loadSession(filePath) {
  const session = await window.lemon.loadSession(filePath);
  if (!session) return;
  if (session.error) { modeHelp.textContent = `打开会话失败：${session.error}`; return; }
  if (!await confirmDiscard('打开会话')) return;
  resetWorkspace();
  state.changes = Array.isArray(session.changes) ? session.changes : [];
  state.annotations = Array.isArray(session.annotations) ? session.annotations : [];
  renderChanges();
  renderAnnotations();
  if (session.project?.fileUrl && !session.projectMissing) {
    await applyProject(session.project);
    modeHelp.textContent = `已恢复会话：${state.changes.length} 条需求、${state.annotations.length} 处笔迹。`;
  } else {
    state.project = null;
    state.pendingProjectRestore = true;
    renderFileInfo();
    showEmptyState();
    const reason = session.projectMissing
      ? `原型文件不存在：${session.project.filePath}`
      : '会话里没有记录原型文件';
    modeHelp.textContent = `会话已恢复（${state.changes.length} 条需求），但${reason}。请重新打开 HTML 原型，清单会保留。`;
  }
}

document.querySelectorAll('.tool').forEach(button => button.addEventListener('click', () => setMode(button.dataset.tool)));
document.querySelectorAll('.viewport').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.viewport').forEach(item => item.classList.toggle('active', item === button));
  stage.classList.toggle('mobile', button.dataset.viewport === 'mobile');
}));
$('openProject').addEventListener('click', openProject);
$('openProjectEmpty').addEventListener('click', openProject);
$('refreshPrototype').addEventListener('click', refreshPrototype);
$('addChange').addEventListener('click', addChange);
$('generatePrompt').addEventListener('click', showPrompt);
$('deleteSelectedAnnotation').addEventListener('click', () => {
  if (!state.selectedAnnotationId) return;
  state.annotations = state.annotations.filter(annotation => annotation.id !== state.selectedAnnotationId);
  clearSelectedAnnotation();
  renderAnnotations();
  modeHelp.textContent = '已删除所选笔迹。';
});
$('clearAnnotations').addEventListener('click', () => { state.annotations = []; clearSelectedAnnotation(); renderAnnotations(); modeHelp.textContent = '已清除当前页面上的全部笔迹。'; });
$('saveSession').addEventListener('click', saveSession);
$('loadSession').addEventListener('click', () => loadSession());
$('closeDialog').addEventListener('click', () => $('promptDialog').close());
$('showDiagnostics').addEventListener('click', showDiagnostics);
$('closeDiagnostic').addEventListener('click', () => $('diagnosticDialog').close());
$('copyDiagnostic').addEventListener('click', event => copy($('diagnosticOutput').textContent, event.currentTarget));
$('copyPrompt').addEventListener('click', event => copy(promptFor(false), event.currentTarget));
$('copyEnhanced').addEventListener('click', event => copy(promptFor(true), event.currentTarget));
document.addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') addChange(); });

// —— 文件管理器交互：拖拽打开 + 顶栏路径定位 ——
function showDropOverlay(show) {
  const overlay = $('dropOverlay');
  overlay.classList.toggle('hidden', !show);
  overlay.setAttribute('aria-hidden', show ? 'false' : 'true');
}
function isFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}
document.addEventListener('dragenter', (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  showDropOverlay(true);
}, true);
document.addEventListener('dragover', (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}, true);
document.addEventListener('dragleave', (event) => {
  if (event.relatedTarget) return;
  showDropOverlay(false);
}, true);
document.addEventListener('drop', async (event) => {
  const files = Array.from(event.dataTransfer?.files || []);
  if (!files.length) return;
  event.preventDefault();
  showDropOverlay(false);
  const paths = files.map(file => {
    try { return window.lemon.pathForFile(file); } catch { return ''; }
  }).filter(Boolean);
  if (!paths.length) { modeHelp.textContent = '无法读取拖入文件的路径，请改用「打开 HTML 原型」。'; return; }
  await openFromPaths(paths);
}, true);
document.addEventListener('dragend', () => showDropOverlay(false), true);
$('fileInfo').addEventListener('click', async () => {
  if (!state.project?.filePath) return;
  const ok = await window.lemon.showInFolder(state.project.filePath);
  if (!ok) modeHelp.textContent = '无法在 Finder 中定位该文件。';
});
renderFileInfo();
