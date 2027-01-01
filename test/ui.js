// Electron smoke and regression tests on an isolated fixture, without user dialogs.
const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');

const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpatch-ui-'));
const file = (name) => path.join(dir, name);
const read = (name) => fs.readFileSync(file(name), 'utf8');
const write = (name, data) => fs.writeFileSync(file(name), data);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
app.setPath('userData', dir);
app.setPath('temp', dir);
app.dock?.hide();
let dispatchWindowEvent;
app.on('browser-window-created', (_, win) => {
  win.hide();
  // Headless test windows can lose focus at any step. Drive only lifecycle events explicitly.
  dispatchWindowEvent = win.emit.bind(win);
  const lifecycle = new Set(['focus', 'blur', 'minimize', 'restore', 'show', 'hide']);
  win.emit = (name, ...args) => (lifecycle.has(name) ? false : dispatchWindowEvent(name, ...args));
});
let failure = false;
app.on('web-contents-created', (_, wc) =>
  wc.on('console-message', ({ level, message: msg, lineNumber: line, sourceId: src }) => {
    if (level === 'error') {
      console.error(src, line, msg);
      failure = true;
    }
  })
);
dialog.showSaveDialog = async () => ({ filePath: file('session.mpatch.json') });
dialog.showOpenDialog = async () => ({ filePaths: [file('new image.svg')] });
require('../main');
const timer = setTimeout(() => app.exit(1), 35000);
app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  win.webContents.setBackgroundThrottling(false);
  const host = (expr) => win.webContents.executeJavaScript(expr);
  const guest = (expr) => host('view.executeJavaScript(' + JSON.stringify(expr) + ')');
  async function wait(expr) {
    for (let i = 0; i < 65; i++) {
      if (await host(expr)) return;
      await delay(60);
    }
    throw Error('Timeout ' + expr + ' · ' + (await host('modeHelp.textContent')));
  }
  async function ready() {
    await delay(140);
    await wait('state.webviewReady && !view.isLoading() && !state.busy');
  }
  async function select(sel, append = false) {
    await host('setMode("select")');
    await delay(50);
    await guest(
      `document.querySelector('${sel}').dispatchEvent(new MouseEvent("click",{bubbles:true,shiftKey:${append},cancelable:true}))`
    );
    await wait('state.mode==="idle"');
    await delay(50);
  }
  async function apply() {
    await wait('!$("apply").disabled');
    await host('$("apply").click()');
    await wait('!state.preview && !state.busy');
    await delay(100);
    console.log(await host('modeHelp.textContent'));
  }
  const A = 'A.html',
    B = 'B.html';
  const src =
    '<!doctype html><title>样例</title><body><script></script><section id="card"><button class="item" id="first">查看</button><button class="item" id="second">查看</button></section><a href="B.html">下一页</a><img id="photo" src="old.svg"></body>';
  try {
    write(A, src);
    write(B, src);
    for (const name of ['old.svg', 'new image.svg'])
      write(
        name,
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18" fill="lime"/></svg>'
      );
    await wait('typeof state!=="undefined" && state.saved');
    await host(`openFromPaths([${JSON.stringify(file(A))}])`);
    await ready();
    await select('#first');
    await host('intent.value="突出按钮";addChange()');
    assert.equal(await host('promptFor(true).includes("outline:")'), false);
    await host('setMode("text")');
    await delay(100);
    await guest('document.querySelector("#first").click()');
    await guest(
      'document.querySelector("#first").textContent="详情";document.querySelector("#first").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));true'
    );
    await wait('state.textEdits.length===1');
    assert.equal(read(A), src.replace('查看', '详情'));
    assert.match(await host('promptFor()'), /当前="详情"/);
    await host('showPrompt()');
    assert.match(await host('promptFor(true)'), /局部HTML=.*详情/);
    await host('$("promptDialog").close()');
    console.log('✓ repeated label / prompt');
    assert.equal(await guest('document.querySelector("#first").getAttribute("style")'), null);
    await host('refreshPrototype()');
    await ready();
    await host('historyStep(true)');
    await ready();
    assert.equal(read(A), src);
    await host('historyStep(false)');
    await ready();
    assert.equal(read(A), src.replace('查看', '详情'));
    await select('#first');
    await host('tab("appearance");$("peers").click()');
    await wait('state.targets.length===2');
    await select('#first');
    await select('#second', true);
    assert.equal(await host('state.targets.length'), 2);
    await host(
      'tab("components");$("groupName").value="操作";$("saveGroup").click();tab("appearance");controls.get("color").value="red";schedulePreview()'
    );
    await wait('state.preview?.edits?.length===2');
    assert.equal(await guest('document.querySelector("#first").style.color'), 'red');
    assert(!read(A).includes('red'));
    await host('discardPreview()');
    await delay(80);
    assert.equal(await guest('document.querySelector("#first").getAttribute("style")'), null);
    await host('controls.get("color").value="red";schedulePreview()');
    await apply();
    assert.equal(read(A).match(/color: red/g)?.length, 2);
    console.log('✓ undo / redo / group / multi style / cancel');
    await select('#photo');
    await host('$("image").click()');
    await apply();
    assert(read(A).includes('src="new%20image.svg"'));
    await host(
      'tab("components");$("find").value="查看";$("replacement").value="已替换";$("replace").click()'
    );
    await apply();
    assert(read(A).includes('>已替换</button>'));
    console.log('✓ image / batch replace');
    await host('tab("requests");setMode("circle")');
    await delay(70);
    const guestWC = require('electron').webContents.fromId(await host('view.getWebContentsId()'));
    const drag = async (wc, x, y, toX, toY) => {
      for (const p of [
        { type: 'mouseMove', x, y },
        { type: 'mouseDown', x, y, clickCount: 1 },
        { type: 'mouseMove', x: toX, y: toY, modifiers: ['leftButtonDown'] },
        { type: 'mouseUp', x: toX, y: toY, clickCount: 1 },
      ]) {
        wc.sendInputEvent({ button: 'left', ...p });
        await delay(65);
      }
    };
    await drag(guestWC, 130, 38, 4, 4);
    await wait('state.annotations.length===1');
    assert.equal(await host('state.annotations[0].x'), 4);
    await host('setMode("select")');
    await delay(80);
    const [left, top] = await host(
      '(()=>{const b=layer.getBoundingClientRect();return [Math.round(b.x),Math.round(b.y)]})()'
    );
    await drag(win.webContents, left + 55, top + 15, left + 75, top + 35);
    await wait('state.annotations[0].x>10');
    await host('historyStep(true)');
    assert.equal(await host('state.annotations[0].x'), 4);
    await host('document.querySelector("[data-viewport=mobile]").click()');
    await wait('view.clientWidth<=390');
    await host('document.querySelector("[data-viewport=desktop]").click()');
    await wait('view.clientWidth>390');
    await host('historyStep(true)');
    assert.equal(await host('state.annotations.length'), 0);
    console.log('✓ native pointer / drag / undo');
    await host(
      'tab("requests");drawInput({kind:"circle",phase:"start",point:{x:124,y:36}});drawInput({kind:"circle",phase:"end",point:{x:5,y:5}})'
    );
    await wait('state.annotations.length===1');
    assert.equal(await host('state.annotations[0].x'), 5);
    await host('intent.value="调整";addChange();rowAction(state.changes[1],"check")');
    assert(!(await host('promptFor().includes("需求=调整")')));
    await host('rowAction(state.changes[1],"edit");intent.value="重新调整";addChange()');
    assert(await host('promptFor().includes("标注范围")'));
    await host('saveSession()');
    assert.equal(await host('dirty()'), false);
    await host(`loadSession(${JSON.stringify(file('session.mpatch.json'))})`);
    await ready();
    assert.equal(await host('state.groups.length'), 1);
    await host('rowAction(state.changes[1],"delete")');
    assert.equal(await host('state.annotations.length'), 0);
    await host('historyStep(true)');
    assert.equal(await host('state.annotations.length'), 1);
    console.log('✓ reverse circle / edit / check / delete / session restore');
    if (process.env.MPATCH_CAPTURE) {
      win.showInactive();
      await delay(300);
      fs.writeFileSync(
        process.env.MPATCH_CAPTURE,
        (await win.webContents.capturePage()).resize({ width: 1100 }).toPNG()
      );
      await select('#first');
      await host('tab("appearance");controls.get("font-size").value="22";schedulePreview()');
      await delay(300);
      fs.writeFileSync(
        process.env.MPATCH_CAPTURE + '.png',
        (await win.webContents.capturePage()).resize({ width: 1100 }).toPNG()
      );
    }
    await host('discardPreview();setMode("idle")');
    await delay(80);
    const saved = JSON.parse(read('session.mpatch.json'));
    saved.project.filePath = file('missing.html');
    write('broken.mpatch.json', JSON.stringify(saved));
    await host(`loadSession(${JSON.stringify(file('broken.mpatch.json'))})`);
    await wait('state.pendingProjectRestore');
    await host(`openFromPaths([${JSON.stringify(file(A))}])`);
    await ready();
    assert.equal(await host('state.pendingProjectRestore'), false);
    assert.equal(await host('state.changes.length'), 2);
    assert.equal(await host('state.changes[0].stale'), true);
    console.log('✓ reconnect after moving HTML');
    await select('#first');
    await host('tab("appearance");controls.get("width").value="90";schedulePreview()');
    await wait('state.preview?.edits?.length===1');
    const external = read(A) + '<!-- external -->';
    write(A, external);
    await host('$("apply").click()');
    await wait('!state.preview && !state.busy');
    assert.equal(read(A), external);
    assert.match(await host('modeHelp.textContent'), /外部修改/);
    await delay(90);
    assert.equal(await guest('document.getElementById("first").style.width'), '');
    console.log('✓ reject stale preview / external edit');
    await host('setMode("idle")');
    await delay(80);
    await guest('document.querySelector("a").click()');
    await ready();
    assert.equal(await host('currentFile()'), false);
    await host('setMode("text")');
    assert.equal(await host('state.mode'), 'idle');
    assert.equal(read(B), src);
    // Capturing an animated canvas gives us a local media stream without a codec fixture.
    dispatchWindowEvent('focus');
    await guest(`window.moving = document.body.animate([{opacity:1},{opacity:0.99}],{duration:500,iterations:Infinity});
      window.stopped = document.body.animate([{opacity:1},{opacity:0.99}],{duration:500,iterations:Infinity});
      stopped.pause();
      window.movie = document.createElement('video');
      movie.muted = true;
      const source = document.createElement('canvas');
      window.movieSource = source;
      document.body.append(movie);
      movie.srcObject=source.captureStream(10);
      source.getContext('2d').fillRect(0,0,40,40);
      movie.play(); true`);
    dispatchWindowEvent('blur');
    dispatchWindowEvent('focus');
    await delay(550);
    assert.deepEqual(await guest('[moving.playState,stopped.playState,movie.paused]'), [
      'running',
      'paused',
      false,
    ]);
    dispatchWindowEvent('blur');
    await delay(800);
    assert.deepEqual(await guest('[moving.playState,stopped.playState,movie.paused]'), [
      'paused',
      'paused',
      true,
    ]);
    dispatchWindowEvent('focus');
    await delay(250);
    assert.deepEqual(await guest('[moving.playState,stopped.playState,movie.paused]'), [
      'running',
      'paused',
      false,
    ]);
    await guest('movie.pause()');
    dispatchWindowEvent('blur');
    await delay(550);
    dispatchWindowEvent('focus');
    await delay(150);
    assert.equal(await guest('movie.paused'), true);
    console.log('✓ background media and animation pause / resume / preserve manual pause');
    await host('intent.value="草稿";dirty()');
    dispatchWindowEvent('minimize');
    await delay(600);
    win.close();
    await wait('$("confirmDialog").open');
    await host('$("confirmDialog").close("cancel")');
    await delay(120);
    assert.equal(win.isDestroyed(), false);
    const closed = new Promise((resolve) => win.once('closed', resolve));
    win.close();
    await wait('$("confirmDialog").open');
    await host('$("confirmDialog").close("discard")');
    await closed;
    console.log('✓ cross-page guard / close protection');
  } catch (e) {
    console.error(e, await host('document.getElementById("modeHelp")?.textContent').catch(() => ''));
    failure = true;
  } finally {
    clearTimeout(timer);
    if (!win.isDestroyed()) win.destroy();
    await delay(300);
    app.once('quit', () => fs.rmSync(dir, { recursive: true, force: true }));
    setImmediate(() => app.exit(failure ? 1 : 0));
  }
});
