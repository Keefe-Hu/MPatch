function isFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}
document.addEventListener(
  'dragenter',
  (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    prototypeTabs.active.showDropOverlay(true);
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
    prototypeTabs.active.showDropOverlay(false);
  },
  true
);
document.addEventListener(
  'drop',
  async (event) => {
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    event.preventDefault();
    prototypeTabs.active.showDropOverlay(false);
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
      prototypeTabs.active.modeHelp.textContent = '无法读取拖入文件的路径，请改用「打开 HTML 原型」。';
      return;
    }
    await prototypeTabs.openFromPaths(paths);
  },
  true
);
document.addEventListener('dragend', () => prototypeTabs.active.showDropOverlay(false), true);

const prototypeTabs=(()=>{
 const bar=document.getElementById('fileTabs');
 const items=[];
 let active;
 // Serialize dialog, navigation and close requests, including shortcuts from a guest.
 let tail=Promise.resolve();
 function enqueue(fn){
   tail=tail.then(fn).catch(e=>{active.tell(e.message);return false});
   return tail;
 }
 const hub={
   items,
   get active(){return active},
   ready(id,guestId){if(id===active.id)window.lemon.select(id,guestId)},
   mark(id,changed){
     items.find(t=>t.id===id)?.button.classList.toggle('unsaved',changed);
   },
   openProject:()=>enqueue(async()=>openFiles(await window.lemon.openHtml())),
   openFromPaths:paths=>enqueue(()=>openFiles(paths)),
   loadSession:path=>enqueue(()=>loadSession(path)),
   select:id=>enqueue(()=>switchTo(items.find(t=>t.id===id))),
   close:id=>enqueue(()=>closeTab(items.find(t=>t.id===id)))
 };
 function create(){
   const host=document.createElement('div');
   host.hidden=true;
   document.getElementById('editors').append(host);
   const root=host.attachShadow({mode:'open'});
   root.append(document.getElementById('editorTemplate').content.cloneNode(true));
   const editor=createEditor(root,hub,crypto.randomUUID());
   const button=document.createElement('div');
   button.className='prototype-tab';
   button.innerHTML='<button role="tab" class="tab-name"></button><button class="tab-close" title="关闭标签">×</button>';
   button.firstChild.onclick=()=>hub.select(editor.id);
   button.lastChild.onclick=()=>hub.close(editor.id);
   button.onauxclick=e=>{if(e.button===1)hub.close(editor.id)};
   editor.button=button;
   items.push(editor);
   bar.append(button);
   return editor;
 }
 function labels(){
   const paths=items.map(t=>t.state.project?.filePath||t.sessionPath||'新标签页');
   items.forEach((t,i)=>{
     const parts=paths[i].split(/[\\/]/);
     let depth=2;
     const suffix=(p)=>p.split(/[\\/]/).slice(-depth).join('/');
     while(depth<parts.length && paths.some((p,j)=>j!==i && suffix(p)===suffix(paths[i])))depth++;
     const name=suffix(paths[i]);
     t.button.title=paths[i];
     t.button.firstChild.textContent=name;
     t.button.firstChild.setAttribute('aria-selected',String(t===active));
     t.button.lastChild.setAttribute('aria-label','关闭 '+name);
     t.button.lastChild.hidden=items.length===1 && !t.state.project && !t.state.pendingProjectRestore;
   });
   active.button.scrollIntoView({block:'nearest',inline:'nearest'});
 }
 function show(t){
   if(active && active!==t){
     active.showDropOverlay(false);
     active.root.host.hidden=true;
   }
   active=t;
   t.root.host.hidden=false;
   window.lemon.select(t.id,t.state.webviewReady?t.view.getWebContentsId():null);
   t.resizePreview();
   labels();
 }
 async function switchTo(t){
   if(!t)return false;
   if(active===t)return true;
   if(!(await active.settled()) || active.state.busy)return false;
   show(t);
   return true;
 }
 async function remove(t){
   await window.lemon.release(t.id);
   const index=items.indexOf(t);
   items.splice(index,1);
   t.button.remove();
   t.dispose();
   if(t===active)show(items[index] || items[index-1] || create());
   else labels();
 }
 async function closeTab(t){
   if(!t)return;
   const previous=active;
   if(!await switchTo(t) || !await t.canLeave('关闭标签'))return;
   if(previous!==t)show(previous);
   await remove(t);
 }
 async function open(project,session=null){
   const key=project && !session?.projectMissing ? await window.lemon.key(project.filePath):null;
   const existing=key && items.find(t=>t.key===key);
   const reconnect=!session && active.state.pendingProjectRestore;
   let target=active;
   if(existing){
     if(!await switchTo(existing))return;
     if(reconnect){
       if(!await existing.canLeave('重新关联原型') || !await switchTo(target))return;
     }else{
       if(!session)return;
       target=existing;
     }
   }else if(!reconnect && (active.state.project || active.state.pendingProjectRestore || active.dirty())){
     if(!await active.settled() || active.state.busy)return;
     target=create();
     show(target);
   }
   if(await target.openHtmlProject(project,session)){
     target.key=key;
     target.sessionPath=session?.filePath;
     if(reconnect && existing)await remove(existing);
     labels();
   }
 }
 async function loadSession(path){
   const session=await window.lemon.loadSession(path);
   if(!session)return;
   if(session.error)return active.tell(session.error);
   await open(session.project,session);
 }
 async function openFiles(paths){
   const errors=[];
   for(const path of paths){
     try{
       const result=await window.lemon.resolvePath(path);
       if(!result.ok)errors.push(result.error);
       else if(result.kind==='session')await loadSession(result.filePath);
       else await open(result.project);
     }catch(e){errors.push(e.message)}
   }
   if(errors.length)active.tell(errors.join(' · '));
 }
 show(create());
 document.getElementById('newTab').onclick=hub.openProject;
 document.addEventListener('keydown',e=>active.keydown(e));
 window.lemon.onShortcut(action=>{
   if(active.root.querySelector('dialog[open]'))return;
   if(action==='open')return hub.openProject();
   if(action==='close'){
     if(active.button.lastChild.hidden)return window.close();
     return hub.close(active.id);
   }
   const step=action==='next'?1:-1;
   hub.select(items[(items.indexOf(active)+step+items.length)%items.length].id);
 });
 let closing=false;
 window.lemon.onClose(()=>{
   if(closing)return;
   closing=true;
   enqueue(async()=>{
     let allowed=false;
     try{
       for(const t of [active,...items.filter(t=>t!==active)]){
         if(t!==active && !t.dirty() && !t.state.preview && !t.state.busy)continue;
         if(!await switchTo(t) || !await t.canLeave('退出'))return;
       }
       allowed=true;
     }finally{
       closing=false;
       window.lemon.close(allowed);
     }
   });
 });
 return hub;
})();
