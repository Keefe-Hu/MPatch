const test = require('node:test');
const assert = require('node:assert/strict');
const { patch, SourceStore } = require('../source');
const { validate } = require('../session');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const step = (tag, index = 0, id = '', sameTagIndex = 0) => ({ tag, id, childIndex: index, sameTagIndex });
const locator = { tag: 'button', id: 'first', path: [step('button', 1, 'first')] };
const edit = { name: 'text', locator, old: '查看', value: '详情' };
const html =
  '<body><script>const a="查看"</script><button id="first">查看</button><button id="second">查看</button></body>';
test('重复文本保留脚本与第二个按钮，优先验证身份', () => {
  assert.equal(patch(html, [edit]), html.replace('first">查看', 'first">详情'));
  assert.throws(() => patch(html, [{ ...edit, locator: { ...locator, id: 'second' } }]));
  assert.throws(() => patch(html.replace('first', 'changed'), [edit]));
});
test('解码实体、处理浏览器隐式表格节点、保留源文件格式', () => {
  const src = '<table>\r\n<tr><td>A &amp; B</td></tr></table>';
  const node = { tag: 'td', path: ['table', 'tbody', 'tr', 'td'].map((x) => step(x)) };
  assert.equal(
    patch(src, [{ name: 'text', locator: node, old: 'A & B', value: '<C>' }]),
    src.replace('A &amp; B', '&lt;C&gt;')
  );
});
test('同一元素可同时修改图片和样式，任一属性冲突则整批失败', () => {
  const src = '<img alt="a > b" src="a.png"/>';
  const locator = { tag: 'img', path: [step('img')] };
  const edits = [
    { name: 'style', old: null, value: 'width: 20px;', locator },
    { name: 'src', old: 'a.png', value: 'b.png', locator },
  ];
  assert.equal(patch(src, edits), '<img style="width: 20px;" alt="a > b" src="b.png"/>');
  assert.throws(() => patch(src.replace('a.png', 'changed.png'), edits));
});
test('无效会话不会覆盖工作区，兼容旧版并从路径重建 URL', () => {
  assert.throws(() => validate({ version: 2, changes: [{ id: '1' }] }));
  assert.throws(() => validate({ version: 2, annotations: [{ type: 'circle', id: '1' }] }));
  const legacy = {
    version: 2,
    changes: [],
    project: { filePath: '/tmp/index.html', fileUrl: 'file:///tmp/not.html' },
  };
  assert.equal(validate(legacy).project.fileUrl, 'file:///tmp/index.html');
});
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mpatch-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const file = path.join(dir, 'test.html');
  await fs.writeFile(file, html);
  const store = new SourceStore();
  const req = { ...(await store.open(file)), url: pathToFileURL(file).href, edits: [edit] };
  return { file, store, req, read: () => fs.readFile(file, 'utf8') };
}
test('拦截跨页、项目切换前排队的操作和外部改动', async (t) => {
  const { file, store, req, read } = await fixture(t);
  await assert.rejects(store.write({ ...req, url: 'file:///tmp/another.html' }));
  const session = await store.open(file);
  await assert.rejects(store.write(req));
  await fs.writeFile(file, 'new');
  await assert.rejects(store.write({ ...req, ...session }), /外部修改/);
  assert.equal(await read(), 'new');
});
test('写入前再次检查可见文档和源文件，失败保留原文', async (t) => {
  const { store, req, read } = await fixture(t);
  let n = 0;
  await assert.rejects(store.write(req, () => ++n === 1));
  assert.equal(await read(), html);
});
test('按批次撤销、重做和独立备份', async (t) => {
  const { file, store, req, read } = await fixture(t);
  const r = await store.write(req);
  assert.equal(await fs.readFile(r.backupPath, 'utf8'), html);
  const next = await read();
  assert.notEqual(next, html);
  const undo = await store.write({ ...req, ...r, undo: true });
  assert.equal(await read(), html);
  await store.write({ ...req, ...undo, undo: false });
  assert.equal(await read(), next);
  assert.equal((await fs.readdir(file + '.mpatch-backups')).length, 3);
});
