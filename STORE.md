# Publicación en tiendas

Guía y textos listos para publicar Portapapeles+. El código ya cumple los requisitos de
Manifest V3: no carga código remoto y todas las bibliotecas van incluidas.

## Pasos
1. Ejecuta `build.ps1` (Windows) o `bash build.sh` (Ubuntu) y usa los `.zip` de `dist/`.
2. **Chrome Web Store**: cuenta de desarrollador (pago único de 5 USD) en
   https://chrome.google.com/webstore/devconsole → «Nuevo elemento» → sube
   `portapapeles-plus-chrome-<versión>.zip`.
3. **Microsoft Edge Add-ons** (gratis): https://partner.microsoft.com/dashboard/microsoftedge
   → sube el mismo zip de Chrome.
4. **Firefox** (gratis): https://addons.mozilla.org/developers/ → sube
   `portapapeles-plus-firefox-<versión>.zip`. Para Firefox se pide además el código fuente
   (este repositorio) porque incluye archivos minificados de terceros.
5. Necesitarás capturas de pantalla de 1280×800 y una URL pública con la política de
   privacidad (puede ser el archivo `PRIVACY.md` publicado en GitHub Pages o en un repositorio público).

## Ficha (español)
**Nombre:** Portapapeles+

**Descripción breve (132 caracteres máx.):**
Historial del portapapeles estilo Win+V, privado y cifrado: anclar, buscar, fragmentos, OCR, QR y emojis. Sin enviar datos.

**Descripción:**
Portapapeles+ guarda todo lo que copias —texto, formato e imágenes, también desde otras
aplicaciones— y te permite volver a pegarlo con Alt+Shift+V, como el portapapeles de Windows.

Privacidad primero:
• Nada sale de tu equipo: sin servidores, sin analíticas, sin publicidad.
• Bloqueo con PIN y cifrado AES-256 del historial.
• Detecta tarjetas, contraseñas, claves de API y códigos, los oculta y los borra solos.
• Limpia el rastreo de los enlaces (utm, fbclid…).
• Pausa, sitios excluidos y modo incógnito ignorado.

Productividad:
• Anclar, carpetas, búsqueda y pegado múltiple.
• Fragmentos: escribe ;firma y se convierte en tu firma.
• Transformar texto: mayúsculas, quitar formato, JSON, Base64 y más.
• Extraer texto de imágenes (OCR) y crear códigos QR, sin conexión.
• Traducir y resumir con la IA local del navegador.
• Emojis, kaomojis y símbolos.

**Categoría:** Productividad

## Justificación de permisos (formulario de Chrome Web Store)
- **clipboardRead**: leer el portapapeles para construir el historial, que es la función principal.
- **clipboardWrite**: volver a copiar el elemento que el usuario elige y vaciar el portapapeles tras copiar datos sensibles.
- **offscreen**: Manifest V3 solo permite leer el portapapeles del sistema desde un documento offscreen.
- **storage / unlimitedStorage**: guardar el historial localmente, incluidas imágenes de hasta 4 MB.
- **scripting / activeTab / acceso a sitios**: pegar el elemento elegido en el campo activo de la página, registrar el origen de lo copiado y expandir los fragmentos de texto que el usuario define.
- **contextMenus**: ofrecer «Pegar desde Portapapeles+» al hacer clic derecho.
- **alarms**: borrar datos sensibles a tiempo, bloqueo automático por inactividad y borrado programado.
- **Código remoto**: no se usa. **wasm-unsafe-eval**: necesario para el motor de OCR (WebAssembly incluido en el paquete).

**Uso de datos:** la extensión no recopila ni transmite datos de usuario.
