// parse5 提供浏览器树和源区间。只替换验证过的区间，不序列化整份 HTML。
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const digest = (html) => createHash('sha256').update(html).digest('hex');
const escape = (s) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\u00a0', '&nbsp;');
const attr = (node, name) => node.attrs.find((a) => a.name === name)?.value ?? null;
const elements = (node) => node.childNodes.filter((c) => c.tagName);
function check(ok, message = '页面结构或内容已变化，无法确认原位置。请刷新重选，动态内容可加入需求。') {
  if (!ok) throw new Error(message);
}

function locate(body, locator) {
  check(body && locator?.path?.length);
  let node = body;
  for (const step of locator.path) {
    const children = elements(node);
    node = children[step.childIndex];
    check(
      node?.tagName === step.tag && children.filter((c) => c.tagName === step.tag)[step.sameTagIndex] === node
    );
    if ('id' in step) check((attr(node, 'id') || '') === step.id);
    if ('count' in step) check(children.length === step.count);
  }
  check(
    node.tagName === locator.tag &&
      (attr(node, 'id') || '') === (locator.id || '') &&
      node.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
      node.sourceCodeLocation?.startTag
  );
  if ('className' in locator) check((attr(node, 'class') || '') === locator.className);
  return node;
}

function patch(html, edits) {
  check(Array.isArray(edits) && edits.length, '请先选择修改对象');
  const doc = require('parse5').parse(html, { sourceCodeLocationInfo: true });
  const body = elements(elements(doc).find((el) => el.tagName === 'html')).find(
    (el) => el.tagName === 'body'
  );
  const ranges = [],
    seen = new Set();
  for (const edit of edits) {
    const node = locate(body, edit.locator);
    const loc = node.sourceCodeLocation;
    const key = loc.startOffset + ':' + edit.name;
    check(!seen.has(key) && typeof edit.value === 'string' && !edit.value.includes('\0'));
    seen.add(key);
    if (edit.name === 'text') {
      const text = node.childNodes[0];
      check(
        !/^(script|style|textarea|noscript|iframe|xmp|title|option)$/.test(node.tagName) &&
          node.childNodes.length === 1 &&
          text?.nodeName === '#text' &&
          text.value === edit.old &&
          edit.value.trim()
      );
      const { startOffset, endOffset } = text.sourceCodeLocation;
      const raw = html.slice(startOffset, endOffset);
      const encoded = escape(edit.value);
      ranges.push({
        start: startOffset,
        end: endOffset,
        value: raw.includes('\r\n') ? encoded.replaceAll('\n', '\r\n') : encoded,
      });
    } else {
      check(edit.name === 'style' || (edit.name === 'src' && node.tagName === 'img'));
      check(attr(node, edit.name) === edit.old);
      const range = loc.attrs?.[edit.name];
      const insert = loc.startTag.startOffset + 1 + node.tagName.length;
      const value = edit.name + '="' + escape(edit.value).replaceAll('"', '&quot;') + '"';
      ranges.push(
        range
          ? { start: range.startOffset, end: range.endOffset, value }
          : { start: insert, end: insert, value: ' ' + value }
      );
    }
  }
  let last = html.length;
  for (const { start, end, value } of ranges.sort((a, b) => b.start - a.start || b.end - a.end)) {
    check(end <= last);
    html = html.slice(0, start) + value + html.slice(end);
    last = start;
  }
  return html;
}

async function read(file) {
  const bytes = await fs.readFile(file);
  const data = bytes.toString('utf8');
  check(Buffer.from(data).equals(bytes), '仅支持写入 UTF-8 原型');
  return data;
}

// 最后一次校验后原子替换。每次操作先留下独立副本，同时兼容旧版 .mpatch.bak。
async function persist(file, before, after, valid) {
  const stat = await fs.lstat(file);
  check(stat.isFile() && stat.nlink === 1, '请直接打开原始 HTML 文件，不能写入链接');
  const temp = file + '.' + randomUUID() + '.tmp';
  const backup = file + '.mpatch.bak';
  const id = Date.now() + '-' + randomUUID();
  const history = file + '.mpatch-backups';
  const backupPath = path.join(history, id + '.bak');
  await fs.mkdir(history, { recursive: true });
  check((await fs.lstat(history)).isDirectory());
  await fs.writeFile(backupPath, before, { flag: 'wx', mode: 0o600 });
  try {
    await fs.writeFile(temp, before, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, backup);
    await fs.writeFile(temp, after, { flag: 'wx', mode: stat.mode });
    check((await read(file)) === before && valid(), '文件或预览已变化，请刷新后重试');
    await fs.rename(temp, file);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
  const old = (await fs.readdir(history).catch(() => []))
    .filter((f) => /^\d{13}-[0-9a-f-]{36}\.bak$/.test(f))
    .sort()
    .slice(0, -10);
  await Promise.all(old.map((f) => fs.unlink(path.join(history, f)).catch(() => {})));
  return backupPath;
}

class SourceStore {
  async open(file, token) {
    check(!this.busy && path.isAbsolute(file) && /\.html?$/i.test(file), '请等待写入完成并选择 HTML 原型');
    const data = await read(file);
    check(!this.busy);
    const rev = digest(data);
    if (this.active?.token !== token || this.active?.file !== file || this.active.rev !== rev)
      this.active = { file, token: randomUUID(), rev, records: new Map() };
    return { token: this.active.token, rev: this.active.rev };
  }
  async write(req, visible = () => true) {
    const active = this.active;
    const valid = () =>
      this.active === active &&
      active?.token === req.token &&
      active.rev === req.rev &&
      fileURLToPath(req.url) === active.file &&
      visible();
    check(!this.busy && active && valid(), '当前页面与原型不一致，请直接打开目标 HTML 后再编辑');
    this.busy = true;
    try {
      const before = await read(active.file);
      check(digest(before) === active.rev, '原型已被外部修改，请刷新原型后重新选择');
      let after,
        id = req.record;
      if (id) {
        const record = active.records.get(id);
        check(record && (req.undo ? record.after : record.before) === before, '撤销记录已过期，请刷新');
        after = req.undo ? record.before : record.after;
      } else {
        after = patch(before, req.edits);
        id = randomUUID();
      }
      check(before !== after, '没有需要写入的变化');
      const backupPath = await persist(active.file, before, after, valid);
      if (!req.record) active.records.set(id, { before, after });
      if (active.records.size > 40) active.records.delete(active.records.keys().next().value);
      active.rev = digest(after);
      return { record: id, rev: active.rev, backupPath };
    } finally {
      this.busy = false;
    }
  }
}
module.exports = { SourceStore, patch };
