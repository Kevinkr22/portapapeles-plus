// Detección local de datos sensibles. Nada sale del equipo: todo son expresiones
// regulares y sumas de verificación.

function luhn(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Cédula de identidad de Ecuador (10 dígitos, módulo 10). */
function isCedulaEC(s) {
  if (!/^\d{10}$/.test(s)) return false;
  const prov = +s.slice(0, 2);
  if (!((prov >= 1 && prov <= 24) || prov === 30)) return false;
  if (+s[2] >= 6) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let v = +s[i] * (i % 2 === 0 ? 2 : 1);
    if (v > 9) v -= 9;
    sum += v;
  }
  return (10 - (sum % 10)) % 10 === +s[9];
}

function isIban(s) {
  const iban = s.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const re = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of re) {
    const v = ch >= 'A' ? (ch.charCodeAt(0) - 55).toString() : ch;
    for (const d of v) rem = (rem * 10 + (+d)) % 97;
  }
  return rem === 1;
}

function looksLikePassword(t) {
  if (t.length < 8 || t.length > 64 || /\s/.test(t)) return false;
  if (/^(https?:|www\.|mailto:|file:|[a-z]:\\|\/)/i.test(t)) return false;
  if (/^[\w.+-]+@[\w-]+\.[\w.]+$/.test(t)) return false;          // correo
  if (/^#?[0-9a-f]{6,8}$/i.test(t)) return false;                  // color / hash corto
  if (/^[\d.,:/-]+$/.test(t)) return false;                         // números, fechas
  if (/^[a-z]+([A-Z][a-z]*)+$/.test(t)) return false;               // camelCase de código
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(t)).length;
  return classes >= 3;
}

const TOKEN_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'key', 'Clave privada'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'token', 'Clave de AWS'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/, 'token', 'Token de GitHub'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'token', 'Clave de API'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/, 'token', 'Clave de API'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'token', 'Token de Slack'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'token', 'Clave de Google'],
  [/\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/, 'token', 'Clave de Stripe'],
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/, 'token', 'Token JWT'],
  [/(?:password|passwd|pwd|contraseña|clave)\s*[:=]\s*\S{4,}/i, 'password', 'Contraseña']
];

/**
 * Devuelve {kind, label} si el texto parece contener un dato sensible, o null.
 * kind: card | iban | id | otp | token | key | password
 */
export function detectSensitive(text) {
  if (!text) return null;
  const t = text.trim();
  if (!t || t.length > 20000) return null;

  for (const [re, kind, label] of TOKEN_PATTERNS) if (re.test(t)) return { kind, label };

  const cardRe = /(?:^|[^\d])((?:\d[ -]?){12,18}\d)(?!\d)/g;
  let m;
  while ((m = cardRe.exec(t))) {
    const digits = m[1].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && /^[2-6]/.test(digits) && luhn(digits)) {
      return { kind: 'card', label: 'Tarjeta de crédito' };
    }
  }

  const ibanMatch = t.match(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,8}(?:\s?[A-Z0-9]{1,4})?\b/);
  if (ibanMatch && isIban(ibanMatch[0])) return { kind: 'iban', label: 'Cuenta bancaria (IBAN)' };

  if (isCedulaEC(t)) return { kind: 'id', label: 'Cédula de identidad' };
  if (/^\d{13}$/.test(t) && t.endsWith('001') && isCedulaEC(t.slice(0, 10))) return { kind: 'id', label: 'RUC' };
  if (/^\d{6,8}$/.test(t) && !/^(\d)\1+$/.test(t)) return { kind: 'otp', label: 'Código de verificación' };
  if (looksLikePassword(t)) return { kind: 'password', label: 'Posible contraseña' };
  return null;
}

/** Versión enmascarada para mostrar sin revelar el contenido. */
export function maskSensitive(text, kind) {
  const t = (text || '').trim();
  if (kind === 'card') {
    const d = t.replace(/\D/g, '');
    return '•••• •••• •••• ' + d.slice(-4);
  }
  if (kind === 'iban') return t.slice(0, 4) + ' •••• •••• ' + t.replace(/\s/g, '').slice(-4);
  if (kind === 'id') return '••••••' + t.slice(-4);
  if (t.length <= 4) return '••••';
  return t.slice(0, 2) + '•'.repeat(Math.min(12, t.length - 2));
}
