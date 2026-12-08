// Inserción de contenido en campos de texto de la página. Script clásico compartido por el
// content script (panel flotante) y por background.js (que lo inyecta con scripting).
(() => {
  if (globalThis.__ppInsert) return;

  function deepActive() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  function isEditable(el) {
    if (!el || /^(IFRAME|FRAME)$/.test(el.tagName)) return false;
    const isInput = el.tagName === 'TEXTAREA' ||
      (el.tagName === 'INPUT' && /^(text|search|url|tel|email|password|number|)$/i.test(el.getAttribute('type') || ''));
    return !!(isInput || el.isContentEditable);
  }

  /** Quita scripts, iframes, manejadores on* y URLs javascript: del HTML guardado. */
  function sanitize(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script,style,iframe,frame,object,embed,link,meta,base,form,input,button,textarea,select,noscript,template').forEach((n) => n.remove());
    for (const node of doc.body.querySelectorAll('*')) {
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase();
        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' ||
          ((name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action') && /^(javascript|vbscript|data:text)/.test(val))) {
          node.removeAttribute(attr.name);
        }
      }
    }
    return doc.body.innerHTML;
  }

  /** Inserta {text, html, image, plain} en el elemento. Devuelve true si se pudo. */
  function insertInto(el, payload) {
    if (!isEditable(el)) return false;
    const { text, image, plain } = payload;
    const isCE = el.isContentEditable;
    const isInput = !isCE;
    const html = payload.html && !plain ? sanitize(payload.html) : '';
    el.focus();

    // 1) Evento "paste" sintético: lo atienden editores como Gmail, Slack, Notion, GitHub…
    try {
      const dt = new DataTransfer();
      if (image) {
        const [meta, b64] = image.split(',');
        const mime = (meta.match(/:(.*?);/) || [])[1] || 'image/png';
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], 'imagen.' + (mime.split('/')[1] || 'png'), { type: mime }));
      } else {
        dt.setData('text/plain', text);
        if (html) dt.setData('text/html', html);
      }
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
      if (!el.dispatchEvent(ev)) return true; // La página lo gestionó.
    } catch { /* continúa con el método manual */ }

    // 2) Inserción manual.
    if (image) {
      if (!isCE) return false;
      const img = document.createElement('img');
      img.src = image;
      return document.execCommand('insertHTML', false, img.outerHTML);
    }
    if (isCE && html && document.execCommand('insertHTML', false, html)) return true;
    if (document.execCommand('insertText', false, text)) return true;
    if (isInput) {
      try {
        const s = el.selectionStart ?? el.value.length;
        const e = el.selectionEnd ?? s;
        el.setRangeText(text, s, e, 'end');
      } catch { el.value += text; }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
      return true;
    }
    return false;
  }

  globalThis.__ppInsert = {
    deepActive,
    isEditable,
    insertInto,
    probe: () => isEditable(deepActive()),
    insertActive: (payload) => insertInto(deepActive(), payload)
  };
})();
