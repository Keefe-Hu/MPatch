/* Launch the packaged app, not the repository's Electron binary. Use an isolated profile and fixtures. */
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function until(fn, timeout=18000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(180);
  }
  throw Error('Packaged app timed out');
}
async function main() {
  const bundle = process.argv[2];
  if (!bundle) throw Error('Usage: node scripts/smoke-packaged.cjs /path/to/MPatch.app');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mpatch-packaged-'));
  const files = ['main', 'feature'].map(name => path.join(dir, name, 'index.html'));
  const port = await availablePort();
  let child, socket, output = '';
  try {
    for (let i=0;i<files.length;i++) {
      await fs.mkdir(path.dirname(files[i]), {recursive:true});
      await fs.writeFile(files[i], `<!doctype html><title>Fixture ${i}</title><h1>MPatch fixture ${i}</h1>`);
    }
    child = spawn(path.join(bundle, 'Contents/MacOS/MPatch'), [
      '--user-data-dir='+path.join(dir,'profile'), '--remote-debugging-address=127.0.0.1', '--remote-debugging-port='+port
    ], {env:{...process.env,TMPDIR:dir},stdio:['ignore','pipe','pipe']});
    child.stdout.on('data', s=>output+=s); child.stderr.on('data', s=>output+=s);
    const host = await until(async()=>{
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      return targets.find(x=>x.type==='page' && x.url.includes('/app/index.html'));
    });
    socket = new WebSocket(host.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
    let sequence=0;
    const calls=new Map();
    socket.addEventListener('message', e=>{const m=JSON.parse(e.data);const fn=calls.get(m.id);if(fn){calls.delete(m.id);fn(m);}});
    async function evaluate(expression) {
      const id=++sequence;
      const response=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{calls.delete(id);reject(Error('DevTools evaluation timeout'));},10000);
        calls.set(id,value=>{clearTimeout(timer);resolve(value);});
        socket.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
      });
      if(response.error || response.result?.exceptionDetails) throw Error(JSON.stringify(response.error ?? response.result.exceptionDetails));
      return response.result?.result?.value;
    }
    await until(()=>evaluate('typeof prototypeTabs !== "undefined" && !!prototypeTabs.active'));
    await evaluate(`prototypeTabs.openFromPaths(${JSON.stringify(files)})`);
    await until(()=>evaluate('prototypeTabs.items.length===2 && prototypeTabs.items.every(t=>t.state.webviewReady)'));
    const titles = await evaluate('Promise.all(prototypeTabs.items.map(t=>t.view.executeJavaScript("document.title")))');
    assert.deepEqual(titles,['Fixture 0','Fixture 1']);
    await evaluate('prototypeTabs.select(prototypeTabs.items[0].id)');
    assert.equal(await evaluate('prototypeTabs.active.view.executeJavaScript("document.title")'),'Fixture 0');
    console.log('Packaged MPatch: standalone launch, two HTML tabs and switching passed');
  } catch(e) { console.error(output.slice(-4000)); throw e; }
  finally {
    if(socket) socket.close();
    if(child && child.exitCode===null) {
      // Stop only this test process, with an isolated user data directory.
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve=>child.once('exit',resolve)),sleep(2500)]);
      if(child.exitCode===null) child.kill('SIGKILL');
    }
    await fs.rm(dir,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
