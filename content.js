// Content script:
// 1) Detecta copias/cortes en las páginas (para registrar el origen y respetar sitios
//    excluidos e incógnito).
// 2) Expande fragmentos: al escribir un atajo (p. ej. ";firma") lo reemplaza por su texto.
//
// Por privacidad, este script NO lee el historial: solo recibe la lista de atajos y,
// cuando se escribe uno, el texto de ese fragmento.
(() => {
  if (window.__portapapelesPlus) return;
  window.__portapapelesPlus = true;
  const api = globalThis.browser?.runtime ? globalThis.browser : globalThis.chrome;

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
})();
