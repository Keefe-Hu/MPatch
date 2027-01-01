// Chromium throttles background timers. Pause media and animations separately:
// freezing a guest on macOS can leave its video decoder suspended.
function managePreview(win) {
  const guests = new Map();
  let selected = null;
  let background = false;
  let timer;
  function update() {
    for (const [guest,last] of guests) {
      const paused = background || guest.id !== selected;
      if (last === paused || guest.isDestroyed()) continue;
      guest.send('mpatch:background', paused);
      guests.set(guest,paused);
    }
  }
  for (const name of ['blur','minimize','hide']) {
    win.on(name,()=>{
      clearTimeout(timer);
      timer=setTimeout(()=>{background=true; update()},400);
    });
  }
  for (const name of ['focus','restore','show']) {
    win.on(name,()=>{
      clearTimeout(timer);
      background=false;
      update();
    });
  }
  win.once('closed',()=>clearTimeout(timer));
  win.webContents.on('did-attach-webview',(_,guest)=>{
    guest.on('dom-ready',()=>{
      guests.set(guest,null);
      update();
    });
    guest.once('destroyed',()=>guests.delete(guest));
  });
  return {select(guestId){selected=guestId; update()}};
}
module.exports = { managePreview };
