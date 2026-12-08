# Portapapeles+ — contexto para Claude

Extensión de navegador (Chromium MV3 + Firefox MV2) que replica el portapapeles de Windows
(Win+V) con énfasis en privacidad y seguridad. Debe funcionar en Windows y Ubuntu.
**Toda la interfaz, comentarios y documentación van en español.**

## Arquitectura
- `background.js` (módulo): núcleo. Toda escritura del historial pasa por `serial()` para
  evitar carreras. Mensajes con `{target:'background', type}`; `isTrusted(sender)` limita a
  los content scripts a `page-copy`, `snippet-triggers` y `snippet-expand`.
- Lector del portapapeles: en Chrome `offscreen.html/js` (execCommand('paste') con intervalo
  adaptativo); en Firefox `offscreen.js` se carga en `platform/firefox/background.html` y se
  comunica con llamadas directas (`globalThis.__clipReader` / `__bgDispatch`).
- `lib/common.js` exporta `ext` (= `browser` en Firefox, `chrome` en Chrome); cada módulo
  hace `const chrome = ext;`. Los scripts clásicos usan `api` dentro de una IIFE.
- Bóveda (`lib/vault.js`): RSA-OAEP 3072 + AES-GCM por elemento; clave privada envuelta con
  PBKDF2(PIN). Clave descifrada solo en `storage.session` (o memoria en Firefox). Elementos
  cifrados guardan `enc` en vez de `text/html/source`; imágenes en `img:<id>`.
- Datos sensibles (`lib/sensitive.js`): nunca se sincronizan, exportan ni van al menú contextual.
- Panel flotante: `content.js` (marco principal) crea un iframe `popup.html?mode=overlay#<token>`
  en un shadow root cerrado. El token (un solo uso, 30 s) se pide con `overlay-token` y el
  iframe lo canjea con `overlay-hello`; `handle()` rechaza a popup.html en un marco
  (`sender.frameId` ≠ 0) no autorizado, para que una página no pueda incrustarlo.
  `mode=pip` es la ventana Document Picture-in-Picture (es otra pestaña; solo copia).
- Bibliotecas de terceros en `lib/vendor/` (verificadas con el hash sha512 de npm; ver THIRD_PARTY.md).

## Pruebas
No hay Node ni Python en el equipo Windows del autor. Se probó con Chrome headless
(`--dump-dom`, o un servidor local + páginas que importan los módulos y una API `browser`
simulada para `background.js`) y de punta a punta con Edge real (`--load-extension`, perfil
nuevo cada vez) controlado por DevTools Protocol. Chrome 137+ ya no admite `--load-extension`.
El modo headless usa un portapapeles falso: para probar la captura del sistema hace falta
un navegador con ventana.

## Empaquetado
`build.ps1` (Windows) / `build.sh` (Ubuntu) → `dist/` (ignorado por git).
