// Utilidades compartidas entre background, popup y opciones.

// En Firefox, `browser.*` devuelve promesas; en Chrome se usa `chrome.*`.
export const ext = globalThis.browser?.runtime ? globalThis.browser : globalThis.chrome;
const chrome = ext;

export const IS_FIREFOX = typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent);

export const DEFAULT_SETTINGS = {
  // --- Privacidad y seguridad ---
  sensitiveMode: 'expire',    // 'expire' = guardar oculto y borrar a los N s | 'ignore' = no guardar | 'keep' = guardar oculto
  sensitiveSeconds: 60,
  clearClipboardAfterSensitive: true, // vaciar también el portapapeles del sistema tras ese tiempo
  cleanTrackingLinks: true,   // quitar utm_*, fbclid, gclid… de los enlaces copiados
  retentionHours: 0,          // borrar no anclados más antiguos que esto (0 = nunca)
  pausedUntil: 0,             // 0 = activo, -1 = en pausa indefinida, >0 = pausa hasta esa hora
  autoLockMinutes: 15,        // con PIN: bloquear tras N minutos sin uso
  // --- Funciones ---
  snippetsEnabled: true,      // expansión de fragmentos (;atajo)
  translateTarget: 'es',      // idioma destino de "Traducir" (IA local del navegador)
  // --- Historial ---
  enabled: true,              // Historial activado (equivale a "Historial del portapapeles: Activado")
  captureMode: 'system',      // 'system' = todo lo que se copie en el equipo; 'browser' = solo dentro del navegador
  pollInterval: 1000,         // ms entre lecturas del portapapeles del sistema
  maxItems: 25,               // Windows guarda 25 elementos no anclados
  captureImages: true,
  maxImageMB: 4,              // Windows: máx. 4 MB por elemento
  openMode: 'overlay',        // 'overlay' (panel flotante en la página) o 'popup' (ventana emergente)
  autoPaste: true,            // Al elegir un elemento, pegarlo en el campo activo de la página
  suggestedActions: true,     // Acciones sugeridas (fechas, teléfonos, correos, enlaces)
  contextMenu: true,          // Menú contextual "Pegar desde Portapapeles+"
  sync: false,                // Sincronizar elementos anclados (texto) con la cuenta del navegador
  clearOnStartup: false,      // Borrar los no anclados al iniciar el navegador (comportamiento de Windows)
  ignoreIncognito: true,      // No guardar lo copiado en ventanas de incógnito
  excludedSites: []           // Dominios cuyas copias no se guardan
};

export function isPaused(s) {
  return s.pausedUntil === -1 || (s.pausedUntil > 0 && s.pausedUntil > Date.now());
}

export function isExcludedHost(s, url) {
  const host = hostOf(url);
  return !!host && s.excludedSites.some((d) => d && (host === d || host.endsWith('.' + d)));
}

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

/** Normaliza texto para detectar duplicados (espacios / saltos de línea). */
export function normalizeForHash(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

/** FNV-1a de 32 bits + longitud, en base 36. Suficiente para deduplicar. */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + str.length.toString(36);
}

export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

export function timeAgo(ts) {
  const rtf = new Intl.RelativeTimeFormat('es', { numeric: 'auto' });
  const s = Math.round((ts - Date.now()) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return 'ahora';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(s / 86400), 'day');
  return new Date(ts).toLocaleDateString('es');
}

// ---------- Acciones sugeridas ----------

const MONTHS = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8,
  septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
  ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, oct: 10, nov: 11, dic: 12
};

const pad = (n) => String(n).padStart(2, '0');

function findDate(text) {
  let m;
  let d, mo, y;
  if ((m = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) {
    [y, mo, d] = [+m[1], +m[2], +m[3]];
  } else if ((m = text.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\b/))) {
    [d, mo, y] = [+m[1], +m[2], +m[3]];
    if (y < 100) y += 2000;
  } else if ((m = text.match(/\b(\d{1,2})\s+de\s+([a-záéíóú]+)(?:\s+(?:de|del)\s+(\d{4}))?/i))) {
    mo = MONTHS[m[2].toLowerCase()];
    d = +m[1];
    y = m[3] ? +m[3] : new Date().getFullYear();
  } else {
    return null;
  }
  if (!mo || mo > 12 || d < 1 || d > 31) return null;
  const date = new Date(y, mo - 1, d);
  if (date.getMonth() !== mo - 1) return null;
  const t = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\s*(a\.?\s?m\.?|p\.?\s?m\.?)?/i);
  let time = null;
  if (t) {
    let hh = +t[1];
    if (t[3] && /p/i.test(t[3]) && hh < 12) hh += 12;
    if (t[3] && /a/i.test(t[3]) && hh === 12) hh = 0;
    time = { hh, mm: +t[2] };
  }
  return { date, time };
}

function calendarUrl(found, title) {
  const { date, time } = found;
  const ymd = (dt) => `${dt.getFullYear()}${pad(dt.getMonth() + 1)}${pad(dt.getDate())}`;
  let dates;
  if (time) {
    const start = new Date(date); start.setHours(time.hh, time.mm);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const f = (dt) => `${ymd(dt)}T${pad(dt.getHours())}${pad(dt.getMinutes())}00`;
    dates = `${f(start)}/${f(end)}`;
  } else {
    const next = new Date(date); next.setDate(next.getDate() + 1);
    dates = `${ymd(date)}/${ymd(next)}`;
  }
  const p = new URLSearchParams({ action: 'TEMPLATE', text: title, dates });
  return `https://calendar.google.com/calendar/render?${p}`;
}

/** Devuelve [{label, url}] según lo que se detecte en el texto (como las "acciones sugeridas" de Windows 11). */
export function detectActions(text) {
  if (!text) return [];
  const t = text.trim();
  if (!t || t.length > 1000) return [];
  const actions = [];

  const url = t.match(/\b(?:https?:\/\/|www\.)[^\s<>"']+/i);
  if (url) {
    const href = url[0].startsWith('www.') ? 'https://' + url[0] : url[0];
    actions.push({ label: '🔗 Abrir enlace', url: href });
  }

  const email = t.match(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i);
  if (email) actions.push({ label: '✉️ Enviar correo', url: 'mailto:' + email[0] });

  const phone = t.match(/(?:^|[\s:(])(\+?\d[\d\s().-]{6,18}\d)(?=$|[\s,;.)])/);
  if (phone && !findDate(phone[1])) {
    const digits = phone[1].replace(/[^\d+]/g, '');
    const count = digits.replace(/\D/g, '').length;
    // Para no confundir cualquier número con un teléfono: debe tener prefijo +,
    // separadores (espacios, guiones, paréntesis) o ser un celular de 10 dígitos que empieza por 0.
    const phoneLike = /^\+/.test(phone[1]) || /[\s().-]/.test(phone[1]) || /^0\d{9}$/.test(digits);
    if (phoneLike && count >= 7 && count <= 15) {
      actions.push({ label: '📞 Llamar', url: 'tel:' + digits });
      actions.push({ label: '💬 WhatsApp', url: 'https://wa.me/' + digits.replace(/\D/g, '') });
    }
  }

  const found = findDate(t);
  if (found) {
    const title = t.length <= 80 ? t : 'Evento';
    actions.push({ label: '📅 Crear evento', url: calendarUrl(found, title) });
  }

  const hex = t.match(/^#(?:[0-9a-f]{3}){1,2}$/i);
  if (hex) actions.push({ label: '🎨 Color ' + hex[0], color: hex[0] });

  return actions;
}
