const { pathToFileURL } = require('url');
const path = require('path');
const string = (value) => typeof value === 'string';
const list = (a, fn) => Array.isArray(a) && a.every(fn);
const optional = (v, fn) => v == null || fn(v);
function mark(a) {
  return (
    a &&
    string(a.id) &&
    optional(a.scrollContexts, (v) => list(v, (s) => s && string(s.selector))) &&
    (a.type === 'brush'
      ? string(a.path)
      : ['insert', 'circle'].includes(a.type) &&
        [a.x, a.y, ...(a.type === 'circle' ? [a.width, a.height] : [])].every(Number.isFinite))
  );
}
function target(t) {
  return (
    t &&
    string(t.selector) &&
    optional(t.annotation, mark) &&
    optional(t.children, (v) => list(v, (x) => x && string(x.selector) && string(x.label))) &&
    optional(t.url, string) &&
    optional(t.text, string) &&
    optional(t.styles, (v) => Object.values(v).every(string)) &&
    optional(t.stateContext?.interactionTrail, (v) => list(v, (x) => x && string(x.action))) &&
    optional(t.breadcrumbs, (v) => list(v, (x) => x && string(x.selector) && string(x.label)))
  );
}
function validate(data) {
  const valid =
    data &&
    [undefined, 1, 2, 3].includes(data.version) &&
    [data.changes, data.annotations, data.textEdits].some(Array.isArray) &&
    list(data.annotations ?? [], mark) &&
    list(
      data.changes ?? [],
      (c) =>
        c &&
        string(c.id) &&
        target(c.target) &&
        optional(c.targets, (t) => list(t, target) && t.length) &&
        optional(c.markIds, (v) => list(v, string)) &&
        string(c.intent) &&
        ['modify', 'insert', 'delete', 'optimize'].includes(c.type)
    ) &&
    list(data.textEdits ?? [], (e) => e && string(e.id) && string(e.rawOld) && string(e.rawNew)) &&
    list(data.groups ?? [], (g) => g && string(g.name) && list(g.selectors, string)) &&
    optional(
      data.draft,
      (d) =>
        string(d.intent) &&
        list(d.targets, target) &&
        optional(d.type, (v) => ['modify', 'delete', 'optimize', 'insert'].includes(v))
    );
  if (!valid) throw Error('无效的 MPatch 会话，当前工作区已保留');
  const file = data.project?.filePath;
  if (file && (!string(file) || !path.isAbsolute(file) || !/\.html?$/i.test(file)))
    throw Error('无效的原型路径');
  data.project = file
    ? { filePath: file, fileName: path.basename(file), fileUrl: pathToFileURL(file).href }
    : null;
  delete data.projectMissing;
  return data;
}
module.exports = { validate };
