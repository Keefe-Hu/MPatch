const state = {
  project: null,
  mode: 'idle',
  webviewReady: false,
  lastPreviewSize: '',
  pendingProjectRestore: false,
  targets: [],
  changes: [],
  annotations: [],
  groups: [],
  textEdits: [],
  editing: null,
  selected: null,
  rects: new Map(),
  candidates: [],
  drawing: null,
  hidden: false,
  preview: null,
  busy: false,
  source: null,
  undo: [],
  redo: [],
  saved: '',
  page: '',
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
  select: '点选组件，Shift 多选。拖动笔迹可移位，拖动右下角可缩放。',
  circle: '拖动圈选一个区域；松开后输入你的修改需求。',
  brush: '涂抹需要弱化、删除或调整的区域；松开后补充需求。',
  insert: '点击你希望插入内容附近的位置，再描述要新增什么。',
  text: '点击纯文字直接编辑；回车或点空白处即写回原 HTML 文件，Esc 取消。写不进去会明确报错，不改动文件。',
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
  if (diagnosticTimer) {
    clearTimeout(diagnosticTimer);
    diagnosticTimer = null;
  }
  const batch = diagnosticBuffer.splice(0);
  if (batch.length) await window.lemon.logDiagnostics?.(batch).catch(() => {});
}

let resizeFrame = 0;
function schedulePreviewResize() {
  if (resizeFrame) return;
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    resizePreview();
  });
}

function resizePreview() {
  if (stage.classList.contains('hidden')) return;
  const bounds = { width: stage.clientWidth, height: stage.clientHeight };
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

function escapeHtml(value) {
  return String(value || '').replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]
  );
}
function short(value, length = 85) {
  const text = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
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

const tell = (text) => (modeHelp.textContent = text);
const errorText = (err) =>
  String(err.message || err).replace(/^Error invoking remote method .*?: Error: /, '');
const send = (channel, data) => {
  if (state.webviewReady) view.send('mpatch:' + channel, data);
};
const currentFile = () => state.page.split(/[?#]/)[0] === state.project?.fileUrl;
const targetsOf = (c) => c.targets || [c.target];
const uuid = () => crypto.randomUUID();
function snapshot() {
  const { changes, annotations, groups, textEdits, targets, editing } = state;
  return structuredClone({
    changes,
    annotations,
    groups,
    textEdits,
    draft: { targets, editing, selected: state.selected, intent: intent.value, type: operation.value },
  });
}
function fingerprint() {
  const { changes, annotations, groups, textEdits, editing } = state;
  return JSON.stringify(
    [
      changes,
      annotations,
      groups,
      textEdits,
      intent.value,
      editing,
      intent.value ? operation.value : '',
      intent.value ? state.targets.map((t) => t.selector) : [],
    ],
    (key, v) => (key === 'snippet' || key === 'text' ? undefined : v)
  );
}
function dirty() {
  const changed = fingerprint() !== state.saved;
  $('saveSession').textContent = changed ? '保存会话 •' : '保存会话';
  return changed;
}
function restore(s) {
  const draft = s.draft || {};
  for (const k of ['changes', 'annotations', 'groups', 'textEdits']) state[k] = s[k] || [];
  state.targets = draft.targets || [];
  state.editing = draft.editing || null;
  state.selected = state.annotations.find((a) => a.id === draft.selected)?.id || null;
  state.candidates = [];
  intent.value = draft.intent || '';
  operation.value = draft.type || 'modify';
  for (const c of state.changes) {
    if (!c.markIds) c.markIds = c.target.annotation ? [c.target.annotation.id] : [];
    for (const t of targetsOf(c)) {
      const a = state.annotations.find((a) => a.id === t.annotation?.id);
      if (a && !a.anchor) {
        a.anchor = t.selector;
        a.base = t.rect;
      }
    }
  }
}
function checkpoint(before, record) {
  state.undo.push({ before, after: snapshot(), record });
  if (state.undo.length > 40) state.undo.shift();
  state.redo = [];
  render();
}
function change(fn) {
  if (state.busy || state.preview) return tell('请先完成当前写入或取消预览');
  const before = snapshot();
  fn();
  checkpoint(before);
}
function render() {
  $('undo').disabled = !state.undo.length || state.busy;
  $('redo').disabled = !state.redo.length || state.busy;
  $('cancelEdit').hidden = !state.editing;
  $('addChange').innerHTML = (state.editing ? '保存需求' : '加入修改清单') + ' <span>⌘ ↵</span>';
  renderTarget();
  renderChanges();
  renderTextEdits();
  renderMarks();
  renderGroups();
  dirty();
}
function setMode(mode) {
  if (state.busy) return;
  if (state.mode !== mode && state.drawing) {
    state.drawing = null;
    renderMarks();
  }
  if (
    state.redrawing &&
    mode !== 'idle' &&
    state.annotations.find((a) => a.id === state.redrawing)?.type !== mode
  )
    state.redrawing = null;
  if (state.preview && mode !== 'idle') return tell('请先应用或取消预览');
  if (mode === 'text' && !currentFile()) return tell('请直接打开当前 HTML 再改字');
  state.mode = mode;
  document
    .querySelectorAll('.tool[data-tool]')
    .forEach((b) => b.classList.toggle('active', b.dataset.tool === mode));
  layer.classList.toggle('selecting', mode === 'select');
  $('hover').hidden = true;
  send('set-mode', mode);
  tell(modeCopy[mode]);
}
// 切换文件、保存或退出前，先等待画布中尚未失焦的编辑结算。
const settlements = new Map();
let pendingWrite = Promise.resolve(true);
async function settled() {
  if (state.webviewReady && state.mode === 'text') {
    const id = uuid();
    const received = await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        settlements.delete(id);
        resolve(false);
      }, 3000);
      settlements.set(id, () => {
        clearTimeout(timeout);
        settlements.delete(id);
        resolve(true);
      });
      send('settle', id);
    });
    if (!received) {
      tell('画布尚未响应，请稍后重试');
      return false;
    }
  }
  const pending = pendingWrite;
  const success = await pending;
  if (pending === pendingWrite) pendingWrite = Promise.resolve(true);
  return success;
}
async function saveSession() {
  if (!(await settled())) return false;
  if (state.busy || state.preview) {
    tell('请先完成写入或取消预览');
    return false;
  }
  const key = fingerprint();
  try {
    const saved = await window.lemon.saveSession({
      version: 3,
      project: state.project,
      revision: state.source?.rev,
      ...snapshot(),
    });
    if (!saved) return false;
    state.saved = key;
    dirty();
    tell('已保存 ' + saved.split('/').pop());
    return true;
  } catch (e) {
    tell(errorText(e));
    return false;
  }
}
async function canLeave(action) {
  if (!(await settled())) return false;
  if (state.busy) {
    tell('正在写入，请稍后重试');
    return false;
  }
  if (state.preview && !confirm('放弃尚未写入的外观或批量预览？')) return false;
  if (state.preview) discardPreview();
  if (!dirty()) return true;
  const d = $('confirmDialog');
  if (d.open) return false;
  $('confirmTitle').textContent = action + '前保存会话？';
  $('confirmText').textContent = '会话包含需求、草稿、标注和组件组。已经写入 HTML 的内容将保留。';
  d.returnValue = 'cancel';
  d.showModal();
  await new Promise((resolve) => d.addEventListener('close', resolve, { once: true }));
  return d.returnValue === 'save' ? saveSession() : d.returnValue === 'discard';
}
window.lemon.onClose(async () => window.lemon.close(await canLeave('退出')));
async function openHtmlProject(project, session = null) {
  const reconnect = state.pendingProjectRestore && !session;
  if (state.busy || (!reconnect && !(await canLeave('打开文件')))) return;
  state.busy = true;
  try {
    const missing = session && (!project || session.projectMissing);
    const preload = await window.lemon.getWebviewPreload();
    const source = missing ? null : await window.lemon.activate(project.filePath);
    if (!reconnect) restore(session || {});
    Object.assign(state, {
      project: missing ? null : project,
      pendingProjectRestore: !!missing,
      webviewReady: false,
      source,
      page: '',
      undo: [],
      redo: [],
      lastPreviewSize: '',
      drawing: null,
      redrawing: null,
      pendingMark: null,
      hidden: false,
    });
    $('toggleMarks').textContent = '隐藏标注';
    for (const id of ['find', 'replacement', 'groupName']) $(id).value = '';
    state.rects.clear();
    state.saved = fingerprint();
    if (reconnect || (session?.revision && source && session.revision !== source.rev)) {
      state.saved = '';
      state.textEdits = [];
      state.targets = [];
      for (const c of state.changes) c.stale = true;
      if (reconnect) {
        for (const c of state.changes) for (const t of [c.target, ...targetsOf(c)]) t.url = project.fileUrl;
        for (const item of [...state.annotations, ...state.groups]) item.url = project.fileUrl;
      }
    }
    renderFileInfo();
    stage.classList.toggle('hidden', !!missing);
    $('emptyState').classList.toggle('hidden', !missing);
    $('refreshPrototype').disabled = !!missing;
    state.busy = false;
    setMode('idle');
    tab('requests');
    render();
    if (missing) {
      if (view.getAttribute('src')) await view.loadURL('about:blank');
      tell('原型文件缺失。重新选择或拖入 HTML 可保留此会话。');
      return;
    }
    view.setAttribute('preload', preload);
    requestAnimationFrame(resizePreview);
    if (view.getAttribute('src') === project.fileUrl && view.getURL() === project.fileUrl)
      view.reloadIgnoringCache();
    else view.src = project.fileUrl;
  } catch (e) {
    tell(errorText(e));
  } finally {
    state.busy = false;
  }
}
async function openProject() {
  const project = await window.lemon.openHtml();
  if (project) await openHtmlProject(project);
}
async function loadSession(path) {
  const session = await window.lemon.loadSession(path);
  if (!session) return;
  if (session.error) return tell(session.error);
  await openHtmlProject(session.project, session);
}
async function openFromPaths(paths) {
  const raw = paths.find(Boolean);
  if (!raw) {
    modeHelp.textContent = '无法读取拖入文件的路径。';
    return;
  }
  const resolved = await window.lemon.resolvePath(raw);
  if (!resolved?.ok) {
    modeHelp.textContent = `无法打开文件：${resolved?.error || '未知错误'}`;
    return;
  }
  if (resolved.kind === 'session') await loadSession(resolved.filePath);
  else await openHtmlProject(resolved.project);
}

async function refreshPrototype() {
  if (!(await settled())) return;
  if (!state.project || state.busy || state.preview) return tell('请先完成当前操作');
  try {
    const source = await window.lemon.activate(state.project.filePath, state.source.token);
    if (source.rev !== state.source.rev) {
      for (const c of state.changes) c.stale = true;
      state.textEdits = [];
      state.targets = [];
      state.rects.clear();
      state.undo = [];
      state.redo = [];
    }

    state.source = source;
    view.reloadIgnoringCache();
  } catch (e) {
    tell(errorText(e));
  }
}
function navigated(url) {
  if (!state.project) return;
  if (state.page && state.page !== url) {
    discardPreview();
    state.targets = [];
    state.selected = null;
    state.rects.clear();
    state.candidates = [];
    state.redrawing = null;
    state.pendingMark = null;
    state.editing = null;
    state.drawing = null;
    operation.value = 'modify';
  }
  state.page = url;
  setMode(currentFile() ? state.mode : 'idle');
  render();
  if (!currentFile()) tell('当前为跳转页面，已暂停源文件写入。请直接打开该 HTML 继续编辑。');
  else if (state.changes.some((c) => c.stale)) tell('原型已变化，请重新定位标为「待核对」的需求。');
}
view.addEventListener('dom-ready', () => {
  if (!state.project || view.getURL() === 'about:blank') return;
  state.webviewReady = true;
  resizePreview();
  navigated(view.getURL());
});
view.addEventListener('did-navigate-in-page', (e) => {
  if (e.isMainFrame) navigated(e.url);
});
view.addEventListener('did-start-navigation', (e) => {
  if (e.isMainFrame && !e.isInPlace) {
    state.webviewReady = false;
    state.rects.clear();
    discardPreview();
  }
});
view.addEventListener('did-fail-load', (e) => {
  if (e.isMainFrame && e.errorCode !== -3) tell('加载失败，请重新打开原型。');
});
new ResizeObserver(schedulePreviewResize).observe(stage);

async function write(data) {
  if (state.busy || !state.webviewReady || !currentFile()) throw Error('页面正在切换或写入，请稍后重试');
  state.busy = true;
  try {
    const result = await window.lemon.write({
      ...state.source,
      url: state.page,
      guestId: view.getWebContentsId(),
      ...data,
    });
    if (result.error) throw Error(result.error);
    state.source.rev = result.rev;
    return result;
  } finally {
    state.busy = false;
  }
}
async function historyStep(undo) {
  if (state.preview || state.busy) return tell('请先完成当前操作');
  const src = undo ? state.undo : state.redo,
    dest = undo ? state.redo : state.undo;
  const item = src.at(-1);
  if (!item) return;
  try {
    if (item.record) await write({ record: item.record, undo });
    src.pop();
    dest.push(item);
    restore(structuredClone(undo ? item.before : item.after));
    if (item.record) view.reloadIgnoringCache();
    render();
    tell((undo ? '已撤销' : '已重做') + (item.record ? '并写回 HTML' : ''));
  } catch (e) {
    tell(errorText(e));
  }
}
function syncEdits(edits, backupPath) {
  for (const e of edits) {
    const text = e.name === 'text';
    for (const t of [...state.targets, ...state.changes.flatMap((c) => [c.target, ...targetsOf(c)])]) {
      if (t.url && t.url !== state.page) continue;
      if (t.pageLocation) t.pageLocation.nearbyText = '';
      const ancestor = t.locator?.path?.every((step, i) => step.childIndex === e.locator.path[i]?.childIndex);
      if (ancestor && t.selector !== e.selector) {
        t.snippet = '';
        if (text) t.text = '';
      }
      if (t.selector === e.selector) t.snippet = '';
      if (e.selector === t.selector) {
        if (text) t.text = e.value.trim();
        if (e.name === 'src') t.src = e.value;
        if (e.name === 'style') t.inline = e.value;
      }
    }
    if (!text) continue;
    const key = JSON.stringify(e.locator.path);
    let row = state.textEdits.find((r) => r.key === key);
    if (!row) {
      row = {
        key,
        id: uuid(),
        selector: e.selector,
        locator: e.locator,
        oldText: e.old.trim(),
        rawOld: e.old,
      };
      state.textEdits.push(row);
    }
    Object.assign(row, { newText: e.value.trim(), rawNew: e.value, backupPath });
    if (row.rawOld === row.rawNew) state.textEdits = state.textEdits.filter((r) => r !== row);
  }
}
async function commitTextEdit(p, revert = false) {
  const before = snapshot();
  const edit = { name: 'text', old: p.oldText, value: p.newText, locator: p.locator, selector: p.selector };
  try {
    const result = await write({ edits: [edit], url: p.url });
    send('text-edit-result', { editId: p.editId, applied: true });
    syncEdits([edit], result.backupPath);
    checkpoint(before, result.record);
    if (revert) view.reloadIgnoringCache();
    tell('已写入 ' + state.project.fileName + ' · ' + short(p.newText, 40));
    return true;
  } catch (e) {
    send('text-edit-result', { editId: p.editId, applied: false });
    tell(errorText(e));
    return false;
  }
}
function renderTextEdits() {
  const head = $('textEditHead');
  const list = $('textEditList');
  $('textEditCount').textContent = state.textEdits.length;
  head.classList.toggle('hidden', !state.textEdits.length);
  list.classList.toggle('hidden', !state.textEdits.length);
  list.innerHTML = state.textEdits
    .map(
      (edit, index) => `
    <article class="edit-card"><b>${index + 1}. 已写入 HTML · ${escapeHtml(short(edit.selector, 28))}</b>
    <p><s>${escapeHtml(short(edit.oldText, 24))}</s> → ${escapeHtml(short(edit.newText, 24))}</p>
    <button data-revert-edit="${escapeHtml(edit.id)}" title="把该处文案还原并写回 HTML">↩</button></article>`
    )
    .join('');
}

$('textEditList').onclick = (e) => {
  const row = state.textEdits.find((r) => r.id === e.target.dataset.revertEdit);
  if (row && !state.preview && confirm('将该处还原为「' + row.oldText + '」并写回文件？'))
    commitTextEdit({ ...row, oldText: row.rawNew, newText: row.rawOld, url: state.page }, true);
};

function choose(selectors, action, focus = false, group) {
  if (state.preview) return tell('请先取消预览或写入 HTML');
  send('resolve', { selectors, action, focus, group });
}
function showSelection({ targets, append, id, candidates, action }) {
  if (state.preview || state.busy || targets[0].url !== state.page) return;
  if (action === 'refresh') {
    state.targets = targets;
    renderTarget();
    renderMarks();
    return;
  }
  const previous = state.targets;
  if (append) {
    const bySelector = new Map(previous.map((t) => [t.selector, t]));
    for (const t of targets)
      bySelector.has(t.selector) ? bySelector.delete(t.selector) : bySelector.set(t.selector, t);
    targets = [...bySelector.values()];
  }
  if (id) return finishMark(id, targets[0], candidates);
  if (!action && !state.editing && !intent.value.trim()) operation.value = 'modify';
  state.targets = targets;
  state.candidates = [];
  if (action?.locate) {
    state.hidden = false;
    $('toggleMarks').textContent = '隐藏标注';
    const c = state.changes.find((c) => c.id === action.locate);
    if (c) {
      state.selected = c.markIds[0];
      if (c.stale) {
        c.targets = targets;
        c.target = targets[0];
        c.stale = false;
      }
    }
  } else if (action === 'retarget' && state.selected && targets[0]) {
    const mark = state.annotations.find((a) => a.id === state.selected);
    if (mark && mark.anchor !== targets[0].selector) {
      const before = snapshot();
      before.draft.targets = previous;
      retarget(state.selected, targets[0]);
      checkpoint(before);
    }
  } else state.selected = null;
  setMode('idle');
  render();
  tell('已选择 ' + targets.length + ' 个对象，按住 Shift 可增减选择。');
}
function renderTarget() {
  const targets = state.targets,
    t = targets[0];
  $('targetName').textContent =
    targets.length > 1
      ? '已选 ' + targets.length + ' 个对象'
      : t
        ? short(t.text || t.label || t.selector, 26)
        : '尚未选择元素';
  $('targetStatus').classList.toggle('selected', !!t);
  const card = $('targetCard');
  card.replaceChildren();
  if (!t) card.textContent = '使用「选择」点选组件，按住 Shift 可多选。';
  else {
    const options = (items, placeholder, action) => {
      if (!items?.length) return;
      const sel = document.createElement('select');
      sel.add(new Option(placeholder, ''));
      for (const item of items)
        sel.add(new Option(item.label + ' · ' + short(item.selector, 60), item.selector));
      sel.onchange = () => {
        if (sel.value) choose([sel.value], action);
      };
      card.append(sel);
    };
    const buttons = targets.length > 1 ? targets : t.breadcrumbs || [];
    for (const item of buttons) {
      const b = document.createElement('button');
      b.textContent = short(item.label || item.selector, 22);
      b.title = item.selector;
      b.onclick = () => choose([item.selector], 'retarget', true);
      card.append(b);
    }
    if (targets.length === 1) {
      const code = document.createElement('code');
      code.textContent = t.selector;
      card.append(code);
      options(state.candidates, '其他圈选候选', 'retarget');
      options(t.children, '选择子元素', 'retarget');
    }
  }
  updateInspector();
}
function clearDraft() {
  state.editing = null;
  state.targets = [];
  state.selected = null;
  state.candidates = [];
  operation.value = 'modify';
  intent.value = '';
}
function addChange() {
  const targets = state.targets;
  if (!targets.length) return tell('请先选择目标');
  if (targets.some((t) => t.url && t.url !== state.page)) return tell('请先返回目标所在页面');
  const type = operation.value;
  if (!intent.value.trim() && type !== 'delete') return tell('请填写修改需求');
  change(() => {
    const existing = state.changes.find((c) => c.id === state.editing);
    const markIds = existing?.markIds || [];
    const mark = state.annotations.find((a) => a.id === state.selected);
    if (mark && !owner(mark.id) && !markIds.includes(mark.id)) markIds.push(mark.id);
    const row = {
      id: existing?.id || uuid(),
      type,
      target: targets[0],
      targets,
      markIds,
      checked: true,
      intent: intent.value.trim() || '删除或隐藏该元素，保持其他区域不变。',
      stale: false,
    };
    if (existing) {
      for (const id of existing.markIds) {
        const a = state.annotations.find((a) => a.id === id);
        if (a && !targets.some((t) => t.selector === a.anchor)) {
          a.anchor = targets[0].selector;
          a.base = targets[0].rect;
        }
      }
      Object.assign(existing, row);
    } else state.changes.push(row);
    clearDraft();
  });
}
const checked = () => state.changes.filter((c) => c.checked !== false);
function removeRows(rows) {
  const ids = new Set(rows.flatMap((c) => c.markIds));
  state.changes = state.changes.filter((c) => !rows.includes(c));
  state.annotations = state.annotations.filter((a) => !ids.has(a.id));
  if (rows.some((c) => c.id === state.editing) || ids.has(state.selected)) clearDraft();
}
function rowAction(c, action) {
  if (action === 'locate') {
    if (c.target.url && c.target.url !== state.page) return tell('请先回到该需求所在页面');
    return choose(
      targetsOf(c).map((t) => t.selector),
      { locate: c.id },
      true
    );
  }
  if (action === 'edit') {
    if (c.target.url && c.target.url !== state.page) return tell('请先回到该需求所在页面');
    if (intent.value && !confirm('覆盖当前草稿？')) return;
    state.targets = structuredClone(targetsOf(c));
    state.editing = c.id;
    state.selected = c.markIds[0];
    intent.value = c.intent;
    operation.value = c.type;
    render();
    intent.focus();
    return;
  }
  change(() => {
    if (action === 'delete') removeRows([c]);
    if (action === 'check') c.checked = c.checked === false;
    if (action === 'status') {
      c.status = ((c.status || 0) + 1) % 3;
      c.checked = c.status === 0;
    }
  });
}
function renderChanges() {
  const rows = state.changes;
  $('changeCount').textContent = checked().length + '/' + rows.length;
  $('clearChanges').disabled = !rows.length;
  $('merge').disabled = checked().length < 2;
  $('deleteChecked').disabled = !checked().length;
  $('checkAll').textContent = rows.length && checked().length === rows.length ? '全不选' : '全选';
  const root = $('changeList');
  root.innerHTML = rows.length ? '' : '<p class="list-empty">还没有修改需求。</p>';
  let last = '';
  rows.forEach((c, i) => {
    const page =
      c.target.pageLocation?.pageName ||
      c.target.pageLocation?.pageTitle ||
      state.project?.fileName ||
      '当前页面';
    if (last !== page) {
      const label = document.createElement('small');
      label.textContent = page;
      root.append(label);
      last = page;
    }
    const card = document.createElement('article');
    card.className =
      'change-card' +
      (state.editing === c.id ? ' editing' : '') +
      (state.selected && c.markIds.includes(state.selected) ? ' linked' : '');
    if (card.classList.contains('linked'))
      requestAnimationFrame(() => card.scrollIntoView({ block: 'nearest' }));
    card.draggable = true;
    card.innerHTML = `<b><input type="checkbox" data-act="check" ${c.checked === false ? '' : 'checked'}> ${i + 1}. ${operationLabels[c.type]} · ${escapeHtml(short(c.target.text || c.target.selector, 21))} ${targetsOf(c).length > 1 ? ' ×' + targetsOf(c).length : ''}</b>
      <p>${escapeHtml(c.intent)}</p><div><button data-act="locate">${c.stale ? '待核对 · 定位' : '定位'}</button><button data-act="edit">编辑</button><button data-act="status">${['待修改', '已完成', '暂缓'][c.status || 0]}</button><button data-act="delete">删除</button></div>`;
    card.onclick = (e) => rowAction(c, e.target.dataset.act || 'locate');
    card.ondragstart = (e) => e.dataTransfer.setData('text/mpatch', c.id);
    card.ondragover = (e) => e.preventDefault();
    card.ondrop = (e) => {
      e.preventDefault();
      const source = rows.findIndex((r) => r.id === e.dataTransfer.getData('text/mpatch'));
      if (source >= 0 && source !== i) change(() => rows.splice(i, 0, rows.splice(source, 1)[0]));
    };
    root.append(card);
  });
}
$('checkAll').onclick = () =>
  change(() => {
    const value = checked().length !== state.changes.length;
    state.changes.forEach((c) => (c.checked = value));
  });
$('deleteChecked').onclick = () => change(() => removeRows(checked()));
$('clearChanges').onclick = () => change(() => removeRows(state.changes));
$('merge').onclick = () => {
  const rows = checked(),
    first = rows[0];
  if (
    !rows.every(
      (c) =>
        c.type === first.type &&
        c.target.url === first.target.url &&
        JSON.stringify(targetsOf(c).map((t) => t.selector)) ===
          JSON.stringify(targetsOf(first).map((t) => t.selector))
    )
  )
    return tell('请选择相同对象、相同操作类型的需求进行合并');
  change(() => {
    first.intent = rows.map((c) => c.intent).join('；');
    first.markIds = rows.flatMap((c) => c.markIds);
    state.changes = state.changes.filter((c) => c === first || !rows.includes(c));
    clearDraft();
  });
};
$('cancelEdit').onclick = () => {
  clearDraft();
  render();
};
intent.oninput = dirty;
operation.onchange = dirty;
function targetLine(target, expanded = false) {
  const selector = target.selector || target.parentSelector || '圈选区域';
  const current = target.text ? `当前=${JSON.stringify(short(target.text, 90))}` : '';
  const page = target.pageLocation;
  const semanticLocation = page
    ? [
        page.pageName && `页面实例=${JSON.stringify(page.pageName)}${page.pageId ? `(${page.pageId})` : ''}`,
        page.pageState && `状态=${page.pageState}`,
        page.componentName &&
          `组件=${JSON.stringify(page.componentName)}${page.componentId ? `(${page.componentId})` : ''}`,
        page.elementName &&
          `目标=${JSON.stringify(page.elementName)}${page.elementId ? `(${page.elementId})` : ''}`,
      ]
        .filter(Boolean)
        .join('；')
    : '';
  const pageLocation = page
    ? [
        !semanticLocation && page.pageTitle && `页面=${JSON.stringify(page.pageTitle)}`,
        !semanticLocation && page.area && `区域=${JSON.stringify(short(page.area, 75))}`,
        !semanticLocation && page.nearbyText && `邻近=${JSON.stringify(short(page.nearbyText, 75))}`,
        !semanticLocation && page.siblingIndex && `同级第${page.siblingIndex}项`,
      ]
        .filter(Boolean)
        .join('；')
    : '';
  const trail = target.stateContext?.interactionTrail?.length
    ? `到达路径=${target.stateContext.interactionTrail.map((item) => short(item.action, 32)).join(' → ')}`
    : '';
  const urlState = !semanticLocation && target.stateContext?.hash ? `状态=${target.stateContext.hash}` : '';
  const location = target.annotation ? '标注范围=' + JSON.stringify(boundsOf(target.annotation)) : '';
  const context = expanded && target.snippet ? `\n局部HTML=${target.snippet}` : '';
  let filename = '';
  if (target.url && target.url !== state.project?.fileUrl)
    try {
      filename = '文件=' + decodeURIComponent(new URL(target.url).pathname.split('/').pop());
    } catch {}
  return (
    [filename, semanticLocation, trail, urlState, pageLocation, `DOM=${selector}`, current, location]
      .filter(Boolean)
      .join('；') + context
  );
}

// Prompt 只服务于「修改清单」里的圈改需求；画布直改的文案已经落在 HTML 里，不出现在这里。
function promptFor(expanded = false) {
  if (!checked().length) return '';
  const files = [
    ...new Set(
      checked()
        .flatMap(targetsOf)
        .map((t) => {
          try {
            return decodeURIComponent(new URL(t.url).pathname.split('/').pop());
          } catch {
            return state.project?.fileName;
          }
        })
    ),
  ];
  const file = files.join('、') || '当前 HTML 文件';
  const intro = `修改 \`${file}\`。全局：未标注区域不变；沿用现有设计语言；兼容桌面端和移动端；不引入新框架。`;
  const lines = [intro, ''];
  checked().forEach((change, index) => {
    const code = { modify: 'M', insert: 'I', delete: 'D', optimize: 'O' }[change.type];
    lines.push(
      `[${code}${index + 1}] ${targetsOf(change)
        .map((t) =>
          targetLine(
            {
              ...t,
              annotation: state.annotations.find(
                (a) => change.markIds.includes(a.id) && a.anchor === t.selector
              ),
            },
            expanded
          )
        )
        .join('\n')}`
    );
    lines.push(`需求=${change.intent}`);
    if (change.type === 'insert')
      lines.push('说明=在该元素附近选择合适的父容器与插入位置；样式自动沿用页面体系。');
    if (change.type === 'delete') lines.push('说明=只删除或隐藏该目标，不影响相邻功能。');
    lines.push('');
  });
  lines.push('自行决定必要的 HTML/CSS/JS 实现；完成后简述修改过的文件与内容。');
  return lines.join('\n');
}

function refreshSnippets(selectors) {
  return selectors.map((selector) => {
    const list = document.querySelectorAll(selector);
    if (list.length !== 1 || list[0].closest('[data-mpatch-editing]')) return null;
    const el = list[0];
    return {
      snippet: el.outerHTML.slice(0, 500),
      text: (el.innerText || el.textContent || '').trim().slice(0, 180),
    };
  });
}
async function showPrompt() {
  if (!(await settled())) return;
  if (state.preview) return tell('请先取消预览或写入 HTML');
  if (checked().some((c) => c.stale)) return tell('请先定位核对过期需求，或取消勾选');
  if (!checked().length) {
    modeHelp.textContent = '先加入至少一条修改需求，才能生成 Prompt。';
    return;
  }
  // 已直改的元素按当前画布重取局部上下文，不输出工具装饰。
  const missing = checked()
    .flatMap(targetsOf)
    .filter((t) => !t.snippet && t.url === state.page);
  if (missing.length && state.webviewReady) {
    const latest = await view
      .executeJavaScript(`(${refreshSnippets.toString()})(${JSON.stringify(missing.map((t) => t.selector))})`)
      .catch(() => []);
    missing.forEach((t, i) => {
      if (latest[i]) Object.assign(t, latest[i]);
    });
  }
  const prompt = promptFor(false);
  $('promptOutput').value = prompt;
  $('tokenEstimate').textContent = `约 ${Math.ceil(prompt.length / 2.2)} Tokens`;
  $('promptDialog').showModal();
}

async function copy(value, button) {
  await navigator.clipboard.writeText(value);
  const original = button.textContent;
  button.textContent = '已复制';
  setTimeout(() => {
    button.textContent = original;
  }, 1200);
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
      attrHeight: view.getAttribute('height'),
    },
  };
  data.annotations = state.annotations.map((annotation) => ({
    id: annotation.id,
    type: annotation.type,
    scrollContexts: annotation.scrollContexts || (annotation.scrollContext ? [annotation.scrollContext] : []),
    currentScroll: (
      annotation.scrollContexts || (annotation.scrollContext ? [annotation.scrollContext] : [])
    ).map((context) => state.rects.get(context.selector) || null),
  }));
  try {
    data.prototype = await view.executeJavaScript(`({
      viewport: { width: innerWidth, height: innerHeight },
      document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
      body: { width: document.body?.scrollWidth, height: document.body?.scrollHeight, background: getComputedStyle(document.body).backgroundColor }
    })`);
  } catch (error) {
    data.prototypeError = error.message;
  }
  logDiagnostic(`diagnostic-snapshot ${JSON.stringify(data)}`);
  await flushDiagnostics();
  $('diagnosticOutput').textContent =
    `${JSON.stringify(data, null, 2)}\n\n最近日志：\n${(await window.lemon.readDiagnostic()).slice(-3000)}`;
  $('diagnosticDialog').showModal();
}

view.addEventListener('ipc-message', (e) => {
  const p = e.args[0];
  switch (e.channel) {
    case 'external-drag-start':
      showDropOverlay(true);
      break;
    case 'external-drop':
      showDropOverlay(false);
      openFromPaths(p.paths);
      break;
    case 'hover':
      $('hover').hidden = !p || state.mode !== 'select';
      if (p) {
        Object.assign($('hover').style, {
          left: p.x + 'px',
          top: p.y + 'px',
          width: p.width + 'px',
          height: p.height + 'px',
        });
        $('hover').dataset.label = p.label + ' · ' + Math.round(p.width) + ' × ' + Math.round(p.height);
      }
      break;
    case 'selection':
      showSelection(p);
      break;
    case 'positions':
      p.selectors.forEach((s, i) => state.rects.set(s, p.rects[i]));
      renderMarks(false);
      break;
    case 'annotation-input':
      drawInput(p);
      break;
    case 'settled':
      settlements.get(p)?.();
      break;
    case 'text-edited':
      pendingWrite = commitTextEdit(p);
      break;
    case 'text-edit-blocked':
      tell('请选择单独一段静态纯文字');
      break;
    case 'previewed':
      review(p);
      break;
    case 'notice':
      state.pendingMark = null;
      state.redrawing = null;
      renderMarks();
      tell(p);
      break;
    case 'shortcut':
      shortcut(p);
      break;
  }
});
function shortcut(action) {
  if (action === 'escape') {
    if (state.preview) return discardPreview();
    state.redrawing = null;
    state.drawing = null;
    state.selected = null;
    state.targets = [];
    setMode('idle');
    render();
  } else historyStep(action === 'undo');
}
document.addEventListener('keydown', (e) => {
  if (e.isComposing || document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') shortcut('escape');
  if (!(e.metaKey || e.ctrlKey)) return;
  if (e.key === 'Enter' && e.target === intent) {
    e.preventDefault();
    addChange();
  }
  if (e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveSession();
  }
  if (e.key.toLowerCase() === 'z' && !e.target.matches('input,textarea')) {
    e.preventDefault();
    shortcut(e.shiftKey ? 'redo' : 'undo');
  }
});
$('undo').onclick = () => historyStep(true);
$('redo').onclick = () => historyStep(false);
document.querySelectorAll('.tool[data-tool]').forEach((button) =>
  button.addEventListener('click', () => {
    if (button.dataset.tool !== 'idle' && button.dataset.tool !== 'text') tab('requests');
    setMode(button.dataset.tool);
  })
);
document.querySelectorAll('.viewport').forEach((button) =>
  button.addEventListener('click', () => {
    document
      .querySelectorAll('.viewport')
      .forEach((item) => item.classList.toggle('active', item === button));
    stage.classList.toggle('mobile', button.dataset.viewport === 'mobile');
  })
);
$('openProject').addEventListener('click', openProject);
$('openProjectEmpty').addEventListener('click', openProject);
// 不要直接把 event 传给 refreshPrototype：它的首个参数现在是提示文案。
$('refreshPrototype').addEventListener('click', () => refreshPrototype());
$('addChange').addEventListener('click', addChange);
$('generatePrompt').addEventListener('click', showPrompt);
$('saveSession').addEventListener('click', saveSession);
$('loadSession').addEventListener('click', () => loadSession());
$('closeDialog').addEventListener('click', () => $('promptDialog').close());
$('showDiagnostics').addEventListener('click', showDiagnostics);
$('closeDiagnostic').addEventListener('click', () => $('diagnosticDialog').close());
$('copyDiagnostic').addEventListener('click', (event) =>
  copy($('diagnosticOutput').textContent, event.currentTarget)
);
$('copyPrompt').addEventListener('click', (event) => copy(promptFor(false), event.currentTarget));
$('copyEnhanced').addEventListener('click', (event) => copy(promptFor(true), event.currentTarget));
// —— 文件管理器交互：拖拽打开 + 顶栏路径定位 ——
function showDropOverlay(show) {
  const overlay = $('dropOverlay');
  overlay.classList.toggle('hidden', !show);
  overlay.setAttribute('aria-hidden', show ? 'false' : 'true');
}
function isFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}
document.addEventListener(
  'dragenter',
  (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    showDropOverlay(true);
  },
  true
);
document.addEventListener(
  'dragover',
  (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  },
  true
);
document.addEventListener(
  'dragleave',
  (event) => {
    if (event.relatedTarget) return;
    showDropOverlay(false);
  },
  true
);
document.addEventListener(
  'drop',
  async (event) => {
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    event.preventDefault();
    showDropOverlay(false);
    const paths = files
      .map((file) => {
        try {
          return window.lemon.pathForFile(file);
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    if (!paths.length) {
      modeHelp.textContent = '无法读取拖入文件的路径，请改用「打开 HTML 原型」。';
      return;
    }
    await openFromPaths(paths);
  },
  true
);
document.addEventListener('dragend', () => showDropOverlay(false), true);
$('fileInfo').addEventListener('click', async () => {
  if (!state.project?.filePath) return;
  const ok = await window.lemon.showInFolder(state.project.filePath);
  if (!ok) modeHelp.textContent = '无法在 Finder 中定位该文件。';
});
renderFileInfo();
