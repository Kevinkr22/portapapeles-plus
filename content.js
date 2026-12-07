// Content script: detecta copias/cortes dentro de las páginas para registrar
// el origen (URL y título), respetar sitios excluidos e incógnito, y capturar
// copias cuando el modo es "solo navegador".
(() => {
  if (window.__portapapelesPlus) return;
  window.__portapapelesPlus = true;

  function selectionData() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      if ((el.getAttribute('type') || '').toLowerCase() === 'password') return null;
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
    // Se escucha en fase de burbuja sobre window: los manejadores de la página ya
    // se ejecutaron, así que si fijaron sus propios datos, se usan esos.
    {
      let data = null;
      try {
        const custom = e.clipboardData && e.clipboardData.getData('text/plain');
        if (custom) data = { text: custom, html: e.clipboardData.getData('text/html') || '' };
      } catch { /* sin acceso */ }
      if (!data) data = selectionData();
      if (!data || !data.text || !data.text.trim()) return;
      try {
        chrome.runtime.sendMessage({
          target: 'background',
          type: 'page-copy',
          text: data.text,
          html: data.html,
          source: { url: location.href, title: document.title }
        }).catch(() => {});
      } catch { /* extensión recargada */ }
    }
  }

  window.addEventListener('copy', onCopy);
  window.addEventListener('cut', onCopy);
})();
