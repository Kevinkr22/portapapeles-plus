// Transformaciones de texto y limpieza de enlaces. Todo se procesa localmente.

const TRACKING_PARAMS = [
  /^utm_/i, /^fbclid$/i, /^gclid$/i, /^gclsrc$/i, /^dclid$/i, /^gbraid$/i, /^wbraid$/i, /^msclkid$/i,
  /^mc_(eid|cid)$/i, /^igshid$/i, /^igsh$/i, /^yclid$/i, /^twclid$/i, /^ttclid$/i, /^li_fat_id$/i,
  /^_hsenc$/i, /^_hsmi$/i, /^__hs/i, /^hsCtaTracking$/i, /^mkt_tok$/i, /^vero_(id|conv)$/i, /^oly_(anon|enc)_id$/i,
  /^ref_src$/i, /^ref_url$/i, /^s_cid$/i, /^spm$/i, /^scm$/i, /^_ga$/i, /^_gl$/i, /^ga_/i, /^pk_/i, /^mtm_/i,
  /^rb_clickid$/i, /^epik$/i, /^srsltid$/i, /^si$/i, /^feature$/i, /^pp$/i
];

// "si", "feature" y "pp" solo se eliminan en sitios donde se sabe que son de rastreo.
const HOST_ONLY = { si: /(youtube\.com|youtu\.be|spotify\.com)$/, feature: /(youtube\.com|youtu\.be)$/, pp: /(youtube\.com|youtu\.be)$/ };

/** Quita parámetros de rastreo de una URL. Devuelve la misma URL si no hay nada que quitar. */
export function cleanUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return raw; }
  if (!/^https?:$/.test(url.protocol)) return raw;
  let changed = false;
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (HOST_ONLY[lower] && !HOST_ONLY[lower].test(url.hostname)) continue;
    if (TRACKING_PARAMS.some((re) => re.test(key))) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (!changed) return raw;
  let out = url.toString();
  if (!url.search && out.endsWith('?')) out = out.slice(0, -1);
  return out;
}

/** Si el texto es un único enlace con rastreo, devuelve la versión limpia; si no, null. */
export function cleanTextIfUrl(text) {
  const t = (text || '').trim();
  if (!/^https?:\/\/\S+$/i.test(t)) return null;
  const c = cleanUrl(t);
  return c !== t ? c : null;
}

const capitalize = (w) => (w ? w[0].toLocaleUpperCase('es') + w.slice(1).toLocaleLowerCase('es') : w);
const SMALL = new Set(['a', 'de', 'del', 'el', 'la', 'las', 'los', 'y', 'o', 'en', 'con', 'por', 'para', 'un', 'una', 'of', 'the', 'and', 'or', 'in', 'on', 'to']);

function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function b64decode(text) {
  const clean = text.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const bin = atob(clean + '==='.slice((clean.length + 3) % 4));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export const TRANSFORMS = [
  { id: 'upper', label: 'MAYÚSCULAS', fn: (t) => t.toLocaleUpperCase('es') },
  { id: 'lower', label: 'minúsculas', fn: (t) => t.toLocaleLowerCase('es') },
  {
    id: 'title', label: 'Tipo Título',
    fn: (t) => t.toLocaleLowerCase('es').replace(/[\p{L}\p{N}]+/gu, (w, i) => (i > 0 && SMALL.has(w) ? w : capitalize(w)))
  },
  {
    id: 'sentence', label: 'Tipo oración',
    fn: (t) => t.toLocaleLowerCase('es').replace(/(^\s*|[.!?]\s+)([¡¿"«(]*)(\p{L})/gu, (m, p, q, l) => p + q + l.toLocaleUpperCase('es'))
  },
  { id: 'oneline', label: 'Quitar saltos de línea', fn: (t) => t.replace(/\s*\r?\n\s*/g, ' ').trim() },
  { id: 'spaces', label: 'Quitar espacios de más', fn: (t) => t.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim() },
  { id: 'accents', label: 'Quitar acentos', fn: (t) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC') },
  { id: 'sortlines', label: 'Ordenar líneas', fn: (t) => t.split(/\r?\n/).sort((a, b) => a.localeCompare(b, 'es')).join('\n') },
  { id: 'uniqlines', label: 'Quitar líneas repetidas', fn: (t) => [...new Set(t.split(/\r?\n/))].join('\n') },
  {
    id: 'cleanurl', label: 'Limpiar rastreo de enlaces',
    fn: (t) => t.replace(/https?:\/\/[^\s<>"']+/g, (u) => cleanUrl(u))
  },
  { id: 'jsonpretty', label: 'Formatear JSON', fn: (t) => JSON.stringify(JSON.parse(t), null, 2) },
  { id: 'jsonmin', label: 'Compactar JSON', fn: (t) => JSON.stringify(JSON.parse(t)) },
  { id: 'b64enc', label: 'Codificar Base64', fn: b64encode },
  { id: 'b64dec', label: 'Decodificar Base64', fn: b64decode },
  { id: 'urlenc', label: 'Codificar URL', fn: (t) => encodeURIComponent(t) },
  { id: 'urldec', label: 'Decodificar URL', fn: (t) => decodeURIComponent(t) }
];

export function textStats(t) {
  const words = (t.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || []).length;
  const lines = t ? t.split(/\r?\n/).length : 0;
  return { chars: [...t].length, charsNoSpaces: [...t.replace(/\s/g, '')].length, words, lines };
}
