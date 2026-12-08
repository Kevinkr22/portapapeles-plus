// Content script:
// 1) Detecta copias/cortes en las páginas (para registrar el origen y respetar sitios
//    excluidos e incógnito).
// 2) Expande fragmentos: al escribir un atajo (p. ej. ";firma") lo reemplaza por su texto.
// 3) Muestra el panel flotante (historial dentro de la página, sin ventana emergente).
//
// Por privacidad, este script NO lee el historial: solo recibe la lista de atajos y,
// cuando se escribe uno, el texto de ese fragmento.
(() => {
  const api = globalThis.browser?.runtime ? globalThis.browser : globalThis.chrome;
  // Evita duplicados, salvo que la copia anterior quedara huérfana (extensión recargada).
  if (window.__portapapelesPlus?.alive()) return;
  window.__portapapelesPlus = { alive: () => { try { return !!api.runtime.id; } catch { return false; } } };

  const send = (msg) => {
    try {
      return api.runtime.sendMessage({ target: 'background', ...msg }).catch(() => null);
    } catch {
      return Promise.resolve(null); // extensión recargada
    }
  };

  function deepActive() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  const isPassword = (el) => el && el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password';
  const isTextInput = (el) => el && (el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && /^(text|search|url|tel|email|)$/i.test(el.getAttribute('type') || '')));

  // ---------- 1) Copias ----------
  function selectionData() {
    const el = deepActive();
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      if (isPassword(el)) return null; // nunca se registran contraseñas
      try {
        return { text: el.value.substring(el.selectionStart, el.selectionEnd), html: '' };
      } catch {
        return null;
      }
    }
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const div = document.createElement('div');
    for (let i = 0; i < sel.rangeCount; i++) div.appendChild(sel.getRangeAt(i).cloneContents());
    return { text: sel.toString(), html: div.innerHTML };
  }

  function onCopy(e) {
    // Fase de burbuja sobre window: si la página fijó sus propios datos, se usan esos.
    let data = null;
    try {
      const custom = e.clipboardData && e.clipboardData.getData('text/plain');
      if (custom) data = { text: custom, html: e.clipboardData.getData('text/html') || '' };
    } catch { /* sin acceso */ }
    if (!data) data = selectionData();
    if (!data || !data.text || !data.text.trim()) return;
    send({ type: 'page-copy', text: data.text, html: data.html, source: { url: location.href, title: document.title } });
  }

  window.addEventListener('copy', onCopy);
  window.addEventListener('cut', onCopy);

  // ---------- 2) Fragmentos ----------
  let triggers = [];
  let lastFetch = 0;

  async function refreshTriggers() {
    if (Date.now() - lastFetch < 3000) return;
    lastFetch = Date.now();
    const res = await send({ type: 'snippet-triggers' });
    triggers = (res?.triggers || []).slice().sort((a, b) => b.length - a.length);
  }

  document.addEventListener('focusin', () => { refreshTriggers(); }, true);

  /** Texto inmediatamente anterior al cursor (y cómo reemplazarlo). */
  function caretContext(el) {
    if (isTextInput(el)) {
      if (el.selectionStart !== el.selectionEnd) return null;
      const pos = el.selectionStart;
      return { kind: 'input', before: el.value.slice(Math.max(0, pos - 40), pos), pos };
    }
    if (el && el.isContentEditable) {
      const sel = el.getRootNode().getSelection ? el.getRootNode().getSelection() : window.getSelection();
      if (!sel || !sel.rangeCount || !sel.isCollapsed) return null;
      const node = sel.anchorNode;
      if (!node || node.nodeType !== Node.TEXT_NODE) return null;
      return { kind: 'ce', before: node.data.slice(Math.max(0, sel.anchorOffset - 40), sel.anchorOffset), node, offset: sel.anchorOffset, sel };
    }
    return null;
  }

  function replaceTrigger(el, ctx, trigger, text, cursorFromEnd) {
    if (ctx.kind === 'input') {
      el.focus();
      el.setSelectionRange(ctx.pos - trigger.length, ctx.pos);
      if (!document.execCommand('insertText', false, text)) {
        el.setRangeText(text, ctx.pos - trigger.length, ctx.pos, 'end');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      if (cursorFromEnd) {
        const p = el.selectionStart - cursorFromEnd;
        el.setSelectionRange(p, p);
      }
      return;
    }
    const range = document.createRange();
    range.setStart(ctx.node, ctx.offset - trigger.length);
    range.setEnd(ctx.node, ctx.offset);
    ctx.sel.removeAllRanges();
    ctx.sel.addRange(range);
    document.execCommand('insertText', false, text);
    for (let i = 0; i < cursorFromEnd; i++) ctx.sel.modify('move', 'backward', 'character');
  }

  document.addEventListener('input', async (e) => {
    if (!triggers.length || !e.isTrusted) return;
    if (e.inputType && !/^insert(Text|CompositionText)?$/.test(e.inputType)) return;
    const el = deepActive();
    if (!el || isPassword(el)) return;
    const ctx = caretContext(el);
    if (!ctx) return;
    const trigger = triggers.find((t) => ctx.before.endsWith(t));
    if (!trigger) return;

    const res = await send({ type: 'snippet-expand', trigger });
    if (!res || typeof res.text !== 'string') return;
    // Comprueba que el usuario no siguió escribiendo mientras tanto.
    const now = caretContext(el);
    if (!now || !now.before.endsWith(trigger)) return;
    replaceTrigger(el, now, trigger, res.text, res.cursorFromEnd || 0);
  }, true);

  // ---------- 3) Panel flotante (solo en el marco principal) ----------
  // El historial se muestra en un iframe de la extensión (popup.html): la página no puede
  // leer su contenido. El marco va dentro de un shadow root cerrado para aislarlo del CSS.
  if (window !== window.top) return;

  const GEOM_KEY = 'overlayGeom';
  const MIN_W = 300, MIN_H = 320, GRIP = 12;
  let host = null, frame = null, shield = null;
  let saved = null; // { el, range } del campo donde estaba el usuario
  let geom = null;

  const dark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;

  function saveFocus() {
    const el = deepActive();
    let range = null;
    try {
      const sel = window.getSelection();
      if (el && el.isContentEditable && sel && sel.rangeCount) range = sel.getRangeAt(0).cloneRange();
    } catch { /* sin selección */ }
    saved = { el, range };
  }

  function restoreFocus() {
    if (!saved?.el || !saved.el.isConnected) return;
    try {
      saved.el.focus({ preventScroll: true });
      if (saved.range) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(saved.range);
      }
    } catch { /* el elemento ya no acepta foco */ }
  }

  /** Rectángulo del cursor o del campo activo, para abrir el panel junto a él. */
  function anchorRect() {
    const el = saved?.el;
    if (!el || el === document.body || el === document.documentElement) return null;
    if (saved.range) {
      const r = saved.range.getClientRects()[0] || saved.range.getBoundingClientRect();
      if (r && (r.width || r.height)) return r;
    }
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return null;
    if ((el.tagName === 'TEXTAREA' || el.isContentEditable) && r.height > 160) { // campo grande: junto a su parte superior
      return { left: r.left + 8, right: r.left + 8, top: r.top, bottom: Math.min(r.bottom, r.top + 28) };
    }
    return r;
  }

  function clampGeom(g) {
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    g.w = Math.max(MIN_W, Math.min(g.w, vw - 16));
    g.h = Math.max(MIN_H, Math.min(g.h, vh - 16));
    g.x = Math.max(8, Math.min(g.x, vw - g.w - 8));
    g.y = Math.max(8, Math.min(g.y, vh - g.h - 8));
    return g;
  }

  async function initialGeom() {
    const stored = (await api.storage.local.get(GEOM_KEY).catch(() => ({})))[GEOM_KEY] || {};
    const g = { w: stored.w || 380, h: stored.h || 540, x: 0, y: 0 };
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    const a = anchorRect();
    if (a) {
      g.x = a.left;
      g.y = a.bottom + 6;
      if (g.y + g.h > vh - 8 && a.top - g.h - 6 >= 8) g.y = a.top - g.h - 6; // arriba si no cabe abajo
    } else if (stored.x != null) {
      g.x = stored.x * vw; g.y = stored.y * vh; // posición relativa guardada
    } else {
      g.x = vw - g.w - 24; g.y = vh - g.h - 24; // esquina inferior derecha, como Win+V
    }
    return clampGeom(g);
  }

  function persistGeom() {
    const vw = document.documentElement.clientWidth || window.innerWidth;
    api.storage.local.set({ [GEOM_KEY]: { w: geom.w, h: geom.h, x: geom.x / vw, y: geom.y / window.innerHeight } }).catch(() => {});
  }

  function applyGeom() {
    // Estilos en línea con !important: la página no puede moverlo ni ocultarlo con su CSS.
    host.style.cssText = 'all: initial !important; position: fixed !important; z-index: 2147483647 !important;' +
      'display: block !important; margin: 0 !important; transform: none !important;' +
      `left: ${geom.x}px !important; top: ${geom.y}px !important; width: ${geom.w}px !important; height: ${geom.h}px !important;`;
  }

  const CSS = `

    .panel { position: absolute; inset: 0; border-radius: 12px; overflow: hidden;
      background: var(--bg); box-shadow: 0 12px 40px rgba(0,0,0,.28), 0 2px 8px rgba(0,0,0,.18);
      outline: 1px solid var(--edge); display: flex; flex-direction: column;
      animation: pp-in .14s ease-out; }
    .panel.light { --bg: #f3f3f3; --edge: rgba(0,0,0,.12); --pill: rgba(0,0,0,.28); }
    .panel.dark { --bg: #202020; --edge: rgba(255,255,255,.10); --pill: rgba(255,255,255,.35); }
    @keyframes pp-in { from { opacity: 0; transform: translateY(6px) scale(.98); } }
    .grip { flex: 0 0 ${GRIP}px; cursor: grab; display: flex; align-items: center; justify-content: center; touch-action: none; }
    .grip::after { content: ""; width: 36px; height: 4px; border-radius: 2px; background: var(--pill);
      opacity: 0; transition: opacity .15s; }
    .panel:hover .grip::after, .grip.active::after { opacity: 1; }
    .grip.active { cursor: grabbing; }
    iframe { flex: 1; width: 100%; border: 0; display: block; background: transparent; color-scheme: normal; }
    .resize { position: absolute; right: 0; bottom: 0; width: 16px; height: 16px; cursor: nwse-resize; touch-action: none; }
    .resize::after { content: ""; position: absolute; right: 4px; bottom: 4px; width: 6px; height: 6px;
      border-right: 2px solid var(--pill); border-bottom: 2px solid var(--pill); opacity: 0; transition: opacity .15s; }
    .panel:hover .resize::after { opacity: 1; }
    .shield { position: fixed; inset: 0; }
  `;

  /** Arrastre con captura del puntero; el iframe deja de recibir eventos mientras tanto. */
  function dragHandle(handle, onMove) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const start = { x: e.clientX, y: e.clientY, g: { ...geom } };
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('active');
      frame.style.pointerEvents = 'none';
      const move = (ev) => { onMove(ev.clientX - start.x, ev.clientY - start.y, start.g); applyGeom(); };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.classList.remove('active');
        frame.style.pointerEvents = '';
        persistGeom();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up, { once: true });
      handle.addEventListener('pointercancel', up, { once: true });
    });
  }

  async function openOverlay() {
    saveFocus();
    const res = await send({ type: 'overlay-token' });
    if (!res?.token) return false;
    geom = await initialGeom();

    host = document.createElement('portapapeles-plus');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    const panel = document.createElement('div');
    panel.className = 'panel ' + (dark() ? 'dark' : 'light');
    const grip = document.createElement('div');
    grip.className = 'grip';
    grip.title = 'Arrastra para mover';
    frame = document.createElement('iframe');
    frame.setAttribute('allow', 'clipboard-read; clipboard-write');
    frame.src = api.runtime.getURL('popup.html') + '?mode=overlay#' + res.token;
    const resize = document.createElement('div');
    resize.className = 'resize';
    resize.title = 'Cambiar tamaño';
    panel.append(grip, frame, resize);
    root.append(style, panel);

    dragHandle(grip, (dx, dy, g) => { geom.x = g.x + dx; geom.y = g.y + dy; clampGeom(geom); });
    dragHandle(resize, (dx, dy, g) => { geom.w = g.w + dx; geom.h = g.h + dy; clampGeom(geom); });

    applyGeom();
    document.documentElement.append(host);
    frame.addEventListener('load', () => frame.focus(), { once: true });
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return true;
  }

  function closeOverlay({ restore = true } = {}) {
    if (!host) return;
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    host.remove();
    host = frame = shield = null;
    if (restore) restoreFocus();
  }

  function onOutside(e) { if (host && !e.composedPath().includes(host)) closeOverlay({ restore: false }); }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeOverlay(); } }
  function onResize() { if (host) { clampGeom(geom); applyGeom(); } }

  function insertSaved(payload) {
    restoreFocus();
    const el = saved?.el;
    // Foco dentro de un iframe de la página: el fondo prueba en todos los marcos.
    if (el && /^(IFRAME|FRAME)$/.test(el.tagName)) return { ok: false, retry: true };
    return { ok: !!globalThis.__ppInsert?.insertInto(el, payload) };
  }

  /** Ventana "siempre visible" con Document Picture-in-Picture (Chrome/Edge 116+). */
  async function openPip() {
    if (!('documentPictureInPicture' in window)) return { ok: false };
    const res = await send({ type: 'overlay-token', pip: true });
    if (!res?.token) return { ok: false };
    const w = geom?.w || 380, h = geom?.h || 540;
    const pip = await window.documentPictureInPicture.requestWindow({ width: w, height: h });
    const d = pip.document;
    const style = d.createElement('style');
    style.textContent = 'html,body{margin:0;height:100%;overflow:hidden;background:' + (dark() ? '#202020' : '#f3f3f3') +
      '}iframe{border:0;width:100%;height:100%;display:block}';
    const f = d.createElement('iframe');
    f.setAttribute('allow', 'clipboard-read; clipboard-write');
    f.src = api.runtime.getURL('popup.html') + '?mode=pip#' + res.token;
    d.title = 'Portapapeles+';
    d.head.append(style);
    d.body.append(f);
    closeOverlay();
    return { ok: true };
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type !== 'pp-overlay' || sender.id !== api.runtime.id) return;
    (async () => {
      switch (msg.action) {
        case 'toggle':
          if (host) { closeOverlay(); return { ok: true }; }
          return { ok: await openOverlay() };
        case 'close': closeOverlay(); return { ok: true };
        case 'insert': {
          if (!host) return { ok: false };
          const r = insertSaved(msg.payload || {});
          if (!msg.keepOpen) closeOverlay({ restore: false });
          return r;
        }
        case 'pip': return openPip().catch(() => ({ ok: false }));
        default: return { ok: false };
      }
    })().then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  });
})();
