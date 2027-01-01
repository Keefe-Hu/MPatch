function createInspector({root, state, $, tell, setMode, currentFile, choose, send, change, snapshot, write, syncEdits, checkpoint, errorText, dirty}) {
const categories = [
  [
    '文字',
    ['font-size', '字号'],
    ['font-weight', '字重', '400|500|600|700|800'],
    ['line-height', '行高'],
    ['letter-spacing', '字距'],
    ['color', '文字颜色'],
    ['text-align', '对齐', 'left|center|right|justify'],
  ],
  [
    '尺寸与间距',
    ['width', '宽度'],
    ['height', '高度'],
    ['margin', '外边距'],
    ['padding', '内边距'],
    ['gap', '间隙'],
    ['border-radius', '圆角'],
  ],
  [
    '背景与边框',
    ['background-color', '背景色'],
    ['opacity', '不透明度'],
    ['border-width', '边框宽度'],
    ['border-color', '边框颜色'],
    ['border-style', '边框样式', 'solid|dashed|dotted|none'],
  ],
  [
    '布局与显隐',
    ['display', '显示方式', 'block|inline|inline-block|flex|grid|none'],
    ['flex-direction', '排列方向', 'row|column|row-reverse|column-reverse'],
    ['align-items', '交叉轴', 'start|center|end|stretch'],
    ['justify-content', '主轴', 'start|center|end|space-between|space-around|space-evenly'],
  ],
];
const controls = new Map();
for (const [title, ...props] of categories) {
  const section = document.createElement('fieldset');
  section.innerHTML = '<legend>' + title + '</legend>';
  for (const [key, name, options] of props) {
    const label = document.createElement('label');
    label.textContent = name;
    const input = document.createElement(options ? 'select' : 'input');
    if (options) {
      input.add(new Option('保留原值', ''));
      options
        .split('|')
        .forEach((v) => input.add(new Option(v === 'none' && key === 'display' ? '隐藏' : v, v)));
    }
    input.dataset.prop = key;
    input.oninput = () => schedulePreview();
    label.append(input);
    controls.set(key, input);
    if (key.includes('color')) {
      const swatch = document.createElement('input');
      swatch.type = 'color';
      swatch.title = name;
      swatch.oninput = () => {
        input.value = swatch.value;
        schedulePreview();
      };
      label.append(swatch);
    }
    section.append(label);
  }
  $('properties').append(section);
}
let serial = 0,
  imagePath = '',
  previewTimer;
function tab(id) {
  if (state.busy) return;
  if (state.preview && id !== root.querySelector('.pane:not([hidden])').id) discardPreview();
  root.querySelectorAll('.pane').forEach((p) => (p.hidden = p.id !== id));
  root.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
  $('paint').classList.toggle('active', id === 'appearance');
  if (id !== 'requests' && state.mode !== 'select') setMode('idle');
}
root.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => tab(b.dataset.tab)));
$('paint').onclick = () => {
  tab('appearance');
  setMode('select');
};
function updateInspector() {
  if (state.preview) return;
  const t = state.targets[0];
  const enabled = !!t && currentFile() && state.webviewReady;
  for (const [key, input] of controls) {
    input.disabled = !enabled;
    input.value = '';
    const value = state.targets.every((el) => el.styles?.[key] === t?.styles?.[key])
      ? t?.styles?.[key]
      : '混合值';
    if (input.options) input.options[0].textContent = value || '保留原值';
    else input.placeholder = value || '—';
    input.title = value || '';
    if (input.nextElementSibling) {
      const swatch = input.nextElementSibling;
      swatch.disabled = !enabled;
      const rgb = value?.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      if (rgb)
        swatch.value =
          '#' +
          rgb
            .slice(1)
            .map((n) => Number(n).toString(16).padStart(2, '0'))
            .join('');
    }
  }
  $('scopeNote').textContent = t
    ? '选中 ' + state.targets.length + ' 个对象 · 输入数值默认 px，支持 CSS 单位。空白保留原值。'
    : '先选择元素，修改后可实时预览。';
  $('peers').disabled = !enabled || !t.group || t.peerCount < 2;
  $('peers').textContent = t?.peerCount > 1 ? '选择同类组件 · ' + t.peerCount + ' 个' : '没有可用的同类组件';
  $('peers').title = t?.group || '';
  $('image').disabled = !enabled || !state.targets.every((t) => t.tag === 'img');
  imagePath = '';
  $('imagePath').textContent = t?.src || '仅支持普通 img 图片，按相对路径引用。';
}
$('peers').onclick = () => choose([], null, false, state.targets[0].group);
$('image').onclick = async () => {
  const value = await window.lemon.chooseImage(state.source.token);
  if (value) {
    imagePath = value;
    $('imagePath').textContent = decodeURI(value);
    schedulePreview();
  }
};
function discardPreview() {
  clearTimeout(previewTimer);
  serial++;
  send('discard');
  state.preview = null;
  dirty();
  $('review').hidden = true;
  $('apply').disabled = true;
  updateInspector();
}
function schedulePreview(replace = false) {
  if (state.busy || !currentFile() || !state.webviewReady) return tell('请先打开要修改的 HTML 原型');
  const styles = {};
  if (!replace)
    for (const [key, input] of controls) {
      let value = input.value.trim();
      if (!value) continue;
      if (!['font-weight', 'opacity'].includes(key))
        value = value
          .split(/\s+/)
          .map((v) => (/^-?(\d*\.)?\d+$/.test(v) ? v + 'px' : v))
          .join(' ');
      styles[key] = value;
    }
  const find = replace ? $('find').value : '';
  if (replace && !find) {
    discardPreview();
    tell('请填写查找内容');
    return;
  }
  if (!find && !Object.keys(styles).length && !imagePath) {
    discardPreview();
    return;
  }
  const global = replace && $('findScope').value === 'all';
  if (!global && !state.targets.length) return tell('请先选择目标');
  setMode('idle');
  state.preview = { serial: ++serial };
  dirty();
  $('review').hidden = false;
  $('apply').disabled = true;
  $('reviewCount').textContent = '准备预览…';
  $('diff').replaceChildren();
  clearTimeout(previewTimer);
  const payload = {
    styles,
    targets: state.targets,
    image: imagePath,
    find,
    replacement: $('replacement').value,
    global,
    serial,
  };
  previewTimer = setTimeout(() => send('preview', payload), 100);
}
$('replace').onclick = () => schedulePreview(true);
for (const id of ['find', 'replacement', 'findScope'])
  $(id).oninput = () => {
    if (state.preview) discardPreview();
  };
function review(p) {
  if (!state.preview || p.serial !== serial) return;
  state.preview = p;
  const edits = p.edits || [];
  $('apply').disabled = !edits.length;
  $('reviewCount').textContent =
    p.error ||
    (!edits.length ? '没有可应用的变化' : '预览 · ' + new Set(edits.map((e) => e.selector)).size + ' 个对象');
  $('diff').replaceChildren();
  for (const e of edits) {
    const div = document.createElement('div');
    div.textContent = e.selector + ' · ' + (e.old || '未设置') + ' → ' + e.value;
    $('diff').append(div);
  }
}
$('discard').onclick = discardPreview;
$('apply').onclick = async () => {
  const p = state.preview;
  if (!p?.edits?.length || state.busy) return;
  const before = snapshot();
  $('apply').disabled = true;
  const controlsToLock = ['review', 'appearance', 'components', 'targetCard'].map($);
  controlsToLock.forEach((node) => (node.inert = true));
  try {
    const result = await write({ edits: p.edits, url: p.url });
    send('applied');
    state.preview = null;
    serial++;
    $('review').hidden = true;
    syncEdits(p.edits, result.backupPath);
    checkpoint(before, result.record);
    if (state.targets.length)
      choose(
        state.targets.map((t) => t.selector),
        'refresh'
      );
    tell('已写入 ' + state.project.fileName + '，共 ' + p.edits.length + ' 项，可撤销。');
  } catch (e) {
    discardPreview();
    tell(errorText(e));
  } finally {
    controlsToLock.forEach((node) => (node.inert = false));
  }
};
$('saveGroup').onclick = () => {
  const name = $('groupName').value.trim();
  if (!name || !state.targets.length) return tell('请选择至少一个对象并填写组名');
  if (state.groups.some((g) => g.name === name) && !confirm('更新已有同名组件组？')) return;
  change(() => {
    state.groups = state.groups.filter((g) => g.name !== name);
    state.groups.push({ name, selectors: state.targets.map((t) => t.selector), url: state.page });
    $('groupName').value = '';
  });
};
function renderGroups() {
  const root = $('groups');
  root.replaceChildren();
  for (const g of state.groups) {
    const row = document.createElement('div');
    row.className = 'line';
    const btn = document.createElement('button');
    btn.textContent = g.name + ' · ' + g.selectors.length;
    btn.onclick = () => {
      if (g.url && g.url !== state.page) return tell('请回到保存组件组时的页面');
      tab('appearance');
      choose(g.selectors, null, true);
    };
    const rename = document.createElement('button');
    rename.textContent = '重命名';
    rename.onclick = () => {
      const name = $('groupName').value.trim();
      if (!name || state.groups.some((x) => x.name === name)) return tell('请先在上方输入不同的新名称');
      change(() => {
        g.name = name;
        $('groupName').value = '';
      });
    };
    const del = document.createElement('button');
    del.textContent = '移除';
    del.onclick = () => change(() => (state.groups = state.groups.filter((x) => x !== g)));
    row.append(btn, rename, del);
    root.append(row);
  }
}

return {controls, tab, updateInspector, renderGroups, discardPreview, schedulePreview, review, disposeInspector:()=>clearTimeout(previewTimer)};
}
