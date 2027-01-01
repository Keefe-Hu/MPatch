// Chromium handles background throttling of timers. Pause media and animations
// separately: freezing a visible guest on macOS can leave its video decoder suspended.
function managePreview(win) {
  let preview = null;
  let background = false;
  let timer;
  function update() {
    clearTimeout(timer);
    if (!preview || preview.isDestroyed()) return;
    if (!background) {
      preview.send('mpatch:background', false);
      return;
    }
    // Ignore brief focus transfers such as opening a menu.
    timer = setTimeout(() => {
      if (preview && !preview.isDestroyed()) preview.send('mpatch:background', true);
    }, 400);
  }
  for (const name of ['blur', 'minimize', 'hide']) {
    win.on(name, () => {
      background = true;
      update();
    });
  }
  for (const name of ['focus', 'restore', 'show']) {
    win.on(name, () => {
      background = false;
      update();
    });
  }
  win.once('closed', () => clearTimeout(timer));
  win.webContents.on('did-attach-webview', (_, guest) => {
    preview = guest;
    guest.on('dom-ready', () => {
      if (preview === guest) update();
    });
    guest.once('destroyed', () => {
      if (preview !== guest) return;
      preview = null;
      clearTimeout(timer);
    });
  });
}

module.exports = { managePreview };
