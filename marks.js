function createMarks({state, $, layer, send, setMode, tell, uuid, intent, operation, targetsOf, choose, change, snapshot, checkpoint, removeRows}) {
const owner = (id) => state.changes.find((c) => c.markIds.includes(id));
const markColors = { modify: '#648517', insert: '#2869df', delete: '#df495a', optimize: '#9958cd' };
function svg(tag, attrs, parent = layer) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
  parent.append(node);
  return node;
}
function points(a) {
  return (
    a.points ||
    (a.path.match(/-?\d+(?:\.\d+)?/g) || []).reduce((all, v, i, nums) => {
      if (i % 2) all.push({ x: Number(nums[i - 1]), y: Number(v) });
      return all;
    }, [])
  );
}
function boundsOf(a) {
  if (a.type === 'brush') {
    const pts = points(a),
      xs = pts.map((p) => p.x),
      ys = pts.map((p) => p.y);
    const x = Math.min(...xs),
      y = Math.min(...ys);
    return { x, y, width: Math.max(1, Math.max(...xs) - x), height: Math.max(1, Math.max(...ys) - y) };
  }
  const { x, y, width = 0, height = 0 } = a;
  return { x, y, width, height };
}
function shape(a, g) {
  const b = boundsOf(a);
  if (a.type === 'brush') svg('path', { d: a.path, class: 'annotation-path' }, g);
  else if (a.type === 'circle')
    svg(
      'ellipse',
      {
        cx: b.x + b.width / 2,
        cy: b.y + b.height / 2,
        rx: b.width / 2,
        ry: b.height / 2,
        class: 'annotation-shape',
      },
      g
    );
  else svg('circle', { cx: b.x, cy: b.y, r: 10, class: 'annotation-shape' }, g);
}
function anchorTransform(a) {
  const r = state.rects.get(a.anchor),
    b = a.base;
  if (!r || !b?.width || !b.height) return { x: 0, y: 0, sx: 1, sy: 1 };
  const sx = r.width / b.width,
    sy = r.height / b.height;
  return { x: r.x - b.x * sx, y: r.y - b.y * sy, sx, sy };
}
function renderMarks(track = true) {
  const visible = state.annotations.filter((a) => !a.url || a.url === state.page);
  const selections = state.targets.filter((t) => !t.url || t.url === state.page);
  if (track)
    send('track', [
      ...new Set([...visible.map((a) => a.anchor), ...selections.map((t) => t.selector)].filter(Boolean)),
    ]);
  $('deleteSelectedAnnotation').disabled = !state.selected;
  $('redraw').disabled = !state.selected;
  $('clearAnnotations').disabled = !visible.length;
  if (state.drawing || drag) return;
  layer.replaceChildren();
  if (!state.hidden)
    for (const a of visible) {
      if (state.rects.get(a.anchor) === null) continue;
      const c = owner(a.id),
        b = boundsOf(a),
        { x, y, sx, sy } = anchorTransform(a);
      const color = markColors[c?.type] || '#568100';
      const g = svg('g', { 'data-id': a.id, transform: `translate(${x} ${y}) scale(${sx} ${sy})`, color });
      shape(a, g);
      if (c) {
        const tx = b.x + (a.type === 'insert' ? 0 : 10),
          ty = b.y;
        svg('circle', { cx: tx, cy: ty, r: 11, fill: color }, g);
        svg(
          'text',
          { x: tx, y: ty + 4, 'text-anchor': 'middle', fill: 'white', 'font-size': 11 },
          g
        ).textContent = state.changes.indexOf(c) + 1;
      }
      if (a.id === state.selected && a.type !== 'insert') {
        svg(
          'rect',
          { ...b, stroke: color, fill: 'none', 'stroke-dasharray': '4 3', 'pointer-events': 'none' },
          g
        );
        svg(
          'rect',
          {
            x: b.x + b.width - 5,
            y: b.y + b.height - 5,
            width: 10,
            height: 10,
            fill: color,
            class: 'handle',
          },
          g
        );
      }
    }
  for (const t of selections) {
    const r = state.rects.has(t.selector) ? state.rects.get(t.selector) : t.rect;
    if (r)
      svg('rect', {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        fill: 'none',
        stroke: '#65a600',
        'stroke-width': 2,
        'pointer-events': 'none',
      });
  }
}
function trace(points) {
  return points.map((p, i) => (i ? 'L' : 'M') + p.x + ' ' + p.y).join(' ');
}
function draftMark(d) {
  const p = d.start,
    q = d.end;
  if (d.kind === 'insert') return { type: 'insert', ...p };
  if (d.kind === 'brush') return { type: 'brush', path: trace(d.points) };
  return {
    type: 'circle',
    x: Math.min(p.x, q.x),
    y: Math.min(p.y, q.y),
    width: Math.abs(q.x - p.x),
    height: Math.abs(q.y - p.y),
  };
}
function drawInput({ phase, kind, point }) {
  if (state.busy || state.preview) return;
  if (phase === 'cancel') {
    state.drawing = null;
    renderMarks();
    return;
  }
  if (phase === 'start' || phase === 'insert') {
    state.hidden = false;
    $('toggleMarks').textContent = '隐藏标注';
    state.drawing = { kind, start: point, end: point, points: [point], g: svg('g', { color: '#71971e' }) };
    if (phase === 'start') return;
  }
  const d = state.drawing;
  if (!d) return;
  d.end = point;
  d.points.push(point);
  d.g.replaceChildren();
  const mark = draftMark(d);
  shape(mark, d.g);
  if (phase === 'move') return;
  state.drawing = null;
  const b = boundsOf(mark);
  if (kind !== 'insert' && Math.max(b.width, b.height) < 4) {
    renderMarks();
    return;
  }
  const id = state.redrawing || uuid();
  state.pendingMark = { ...mark, id, url: state.page };
  send('pick', {
    id,
    area: kind === 'insert' ? null : b,
    point: { x: b.x + b.width / 2, y: b.y + b.height / 2 },
  });
  setMode('idle');
}
function finishMark(id, t, candidates) {
  const a = state.pendingMark;
  if (!a || id !== a.id) return;
  state.pendingMark = null;
  change(() => {
    a.anchor = state.annotations.find((m) => m.id === id)?.anchor || t.selector;
    a.base = t.rect;
    state.rects.set(t.selector, t.rect);
    state.annotations = state.annotations.filter((m) => m.id !== id);
    state.annotations.push(a);
    state.targets = [t];
    state.candidates = candidates;
    state.selected = id;
    if (state.redrawing) retarget(id, t);
    state.redrawing = null;
    if (a.type === 'insert') operation.value = 'insert';
    else if (!state.editing && !intent.value.trim()) operation.value = 'modify';
  });
  intent.focus();
  tell('可切换候选目标，或输入需求加入清单。');
}
function retarget(id, t) {
  const a = state.annotations.find((m) => m.id === id);
  if (!a) return;
  const c = owner(id);
  if (c) {
    c.targets = targetsOf(c).map((old) => (old.selector === a.anchor ? t : old));
    if (c.targets.length === 1) c.targets = [t];
    c.target = c.targets[0];
  }
  a.anchor = t.selector;
  a.base = t.rect;
}
let drag = null;
layer.addEventListener('pointerdown', (e) => {
  const id = e.target.closest('[data-id]')?.dataset.id;
  if (!id || state.mode !== 'select' || state.busy) return;
  const a = state.annotations.find((a) => a.id === id);
  drag = {
    a,
    before: snapshot(),
    initial: structuredClone(a),
    x: e.clientX,
    y: e.clientY,
    resize: e.target.classList.contains('handle'),
    transform: anchorTransform(a),
    node: e.target.closest('[data-id]'),
  };
  layer.setPointerCapture(e.pointerId);
});
layer.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const { a, initial: i, transform, resize } = drag;
  const dx = (e.clientX - drag.x) / transform.sx,
    dy = (e.clientY - drag.y) / transform.sy;
  const b = boundsOf(i);
  const map = (p) =>
    resize
      ? {
          x: b.x + (p.x - b.x) * Math.max(0.1, 1 + dx / b.width),
          y: b.y + (p.y - b.y) * Math.max(0.1, 1 + dy / b.height),
        }
      : { x: p.x + dx, y: p.y + dy };
  if (a.type === 'brush') a.path = trace(points(i).map(map));
  else if (resize) {
    a.width = Math.max(4, b.width + dx);
    a.height = Math.max(4, b.height + dy);
  } else Object.assign(a, map(i));
  drag.node.replaceChildren();
  shape(a, drag.node);
});
function endDrag(cancel) {
  if (!drag) return;
  const { before, a, initial } = drag;
  drag = null;
  if (cancel) {
    Object.assign(a, initial);
    renderMarks();
    return;
  }
  state.selected = a.id;
  if (JSON.stringify(a) !== JSON.stringify(initial)) checkpoint(before);
  else renderMarks();
  if (a.anchor) choose([a.anchor], 'retarget');
}
layer.onpointerup = () => endDrag(false);
layer.onpointercancel = () => endDrag(true);
function removeMarks(ids) {
  const rows = state.changes.filter((c) => c.markIds.some((id) => ids.includes(id)));
  if (rows.length && !confirm('同时移除关联的 ' + rows.length + ' 条需求？取消将保留需求和笔迹。')) return;
  change(() => {
    removeRows(rows);
    state.annotations = state.annotations.filter((a) => !ids.includes(a.id));
    state.selected = null;
    state.targets = [];
  });
}
$('deleteSelectedAnnotation').onclick = () => removeMarks([state.selected]);
$('clearAnnotations').onclick = () =>
  removeMarks(state.annotations.filter((a) => !a.url || a.url === state.page).map((a) => a.id));
$('toggleMarks').onclick = () => {
  state.hidden = !state.hidden;
  $('toggleMarks').textContent = state.hidden ? '显示标注' : '隐藏标注';
  renderMarks();
};
$('redraw').onclick = () => {
  const a = state.annotations.find((a) => a.id === state.selected);
  if (a) {
    state.redrawing = a.id;
    setMode(a.type);
  }
};

return {owner, renderMarks, boundsOf, finishMark, retarget, drawInput};
}
