// Cifrado del historial con PIN (Web Crypto, sin bibliotecas externas).
//
// Diseño:
// - Un par de claves RSA-OAEP 3072. La clave PÚBLICA se guarda en claro y permite cifrar
//   lo que se copia aunque el historial esté bloqueado.
// - La clave PRIVADA se guarda cifrada con AES-GCM 256, usando una clave derivada del PIN
//   con PBKDF2-SHA256 (600 000 iteraciones). Solo se descifra al desbloquear y se mantiene
//   en memoria de sesión (se pierde al cerrar el navegador).
// - Cada elemento se cifra con su propia clave AES-GCM 256, que a su vez se cifra con la
//   clave pública (cifrado híbrido).

const subtle = crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();
export const PBKDF2_ITERATIONS = 600000;

export function toB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const rand = (n) => crypto.getRandomValues(new Uint8Array(n));

export async function deriveKey(secret, saltBytes, iterations = PBKDF2_ITERATIONS, usages = ['encrypt', 'decrypt']) {
  const base = await subtle.importKey('raw', te.encode(secret.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    true,
    usages
  );
}

async function aesEncrypt(key, bytes) {
  const iv = rand(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return { iv: toB64(iv), ct: toB64(ct) };
}

async function aesDecrypt(key, { iv, ct }) {
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, key, fromB64(ct)));
}

// ---------- Bóveda ----------

/** Crea la bóveda. Devuelve { vault (para guardar), privateKey (pkcs8 en base64, para la sesión) }. */
export async function createVault(pin) {
  const pair = await subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt']
  );
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey));
  const spki = await subtle.exportKey('spki', pair.publicKey);
  const salt = rand(16);
  const kek = await deriveKey(pin, salt);
  const wrapped = await aesEncrypt(kek, pkcs8);
  return {
    vault: { v: 1, kdf: 'PBKDF2-SHA256', iterations: PBKDF2_ITERATIONS, salt: toB64(salt), wrapped, pub: toB64(spki), created: Date.now() },
    privateKey: toB64(pkcs8)
  };
}

/** Descifra la clave privada con el PIN. Lanza un error si el PIN no es correcto. */
export async function unlockVault(vault, pin) {
  const kek = await deriveKey(pin, fromB64(vault.salt), vault.iterations);
  try {
    return toB64(await aesDecrypt(kek, vault.wrapped));
  } catch {
    throw new Error('PIN incorrecto');
  }
}

export async function changeVaultPin(vault, oldPin, newPin) {
  const privateKey = await unlockVault(vault, oldPin);
  const salt = rand(16);
  const kek = await deriveKey(newPin, salt);
  const wrapped = await aesEncrypt(kek, fromB64(privateKey));
  return { ...vault, salt: toB64(salt), wrapped, iterations: PBKDF2_ITERATIONS };
}

// ---------- Cifrado de registros ----------
const keyCache = new Map();

async function publicKey(b64) {
  if (!keyCache.has('pub:' + b64)) {
    keyCache.set('pub:' + b64, await subtle.importKey('spki', fromB64(b64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']));
  }
  return keyCache.get('pub:' + b64);
}

async function privateKey(b64) {
  if (!keyCache.has('priv:' + b64)) {
    keyCache.clear(); // solo una clave privada a la vez
    keyCache.set('priv:' + b64, await subtle.importKey('pkcs8', fromB64(b64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']));
  }
  return keyCache.get('priv:' + b64);
}

export function forgetKeys() {
  keyCache.clear();
}

/** Cifra un valor serializable a JSON con la clave pública de la bóveda. */
export async function seal(value, pubB64) {
  const dek = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const raw = await subtle.exportKey('raw', dek);
  const k = await subtle.encrypt({ name: 'RSA-OAEP' }, await publicKey(pubB64), raw);
  const body = await aesEncrypt(dek, te.encode(JSON.stringify(value)));
  return { k: toB64(k), ...body };
}

/** Descifra un valor sellado con la clave privada (pkcs8 base64). */
export async function open(sealed, privB64) {
  const raw = await subtle.decrypt({ name: 'RSA-OAEP' }, await privateKey(privB64), fromB64(sealed.k));
  const dek = await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return JSON.parse(td.decode(await aesDecrypt(dek, sealed)));
}

// ---------- Cifrado simétrico con contraseña (copias de seguridad, sincronización) ----------

export async function encryptWithPassword(value, password) {
  const salt = rand(16);
  const key = await deriveKey(password, salt);
  const body = await aesEncrypt(key, te.encode(JSON.stringify(value)));
  return { kdf: 'PBKDF2-SHA256', iterations: PBKDF2_ITERATIONS, salt: toB64(salt), ...body };
}

export async function decryptWithPassword(box, password) {
  const key = await deriveKey(password, fromB64(box.salt), box.iterations);
  try {
    return JSON.parse(td.decode(await aesDecrypt(key, box)));
  } catch {
    throw new Error('Contraseña incorrecta o archivo dañado');
  }
}

/** Clave AES en bruto (base64) para cifrar la sincronización; se deriva del PIN y una sal común. */
export async function deriveRawKey(secret, saltB64) {
  const key = await deriveKey(secret, fromB64(saltB64));
  return toB64(await subtle.exportKey('raw', key));
}

export async function encryptRaw(value, rawB64) {
  const key = await subtle.importKey('raw', fromB64(rawB64), 'AES-GCM', false, ['encrypt']);
  return aesEncrypt(key, te.encode(JSON.stringify(value)));
}

export async function decryptRaw(box, rawB64) {
  const key = await subtle.importKey('raw', fromB64(rawB64), 'AES-GCM', false, ['decrypt']);
  return JSON.parse(td.decode(await aesDecrypt(key, box)));
}

export function randomSaltB64() {
  return toB64(rand(16));
}
