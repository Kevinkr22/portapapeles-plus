# Portapapeles+

Extensión para navegadores Chromium (Chrome, Edge, Brave, Chromium, Opera) que lleva las
funciones del portapapeles de Windows (**Win+V**) al navegador, y funciona igual en
**Windows** y **Ubuntu**.

## Instalación (modo desarrollador)

1. Abre `chrome://extensions` (en Edge: `edge://extensions`).
2. Activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y elige esta carpeta (`portapapeles-plus`).
4. Abre el historial con **Alt+Shift+V** o con el ícono de la barra.
   El atajo se cambia en `chrome://extensions/shortcuts`.

En Ubuntu es igual: copia la carpeta (p. ej. a `~/portapapeles-plus`) y cárgala desde
Chrome/Chromium/Brave. Si instalaste Chromium con snap, la carpeta debe estar dentro de tu
carpeta personal.

## Funciones de Windows y su equivalente

| Portapapeles de Windows (Win+V) | Portapapeles+ |
|---|---|
| Historial de texto, HTML e imágenes | ✅ Historial de texto, texto con formato e imágenes, de **cualquier aplicación** del sistema |
| 25 elementos como máximo | ✅ 25 por defecto, configurable entre 5 y 1000 |
| Límite de 4 MB por elemento | ✅ Configurable (4 MB por defecto) |
| Anclar elementos (se conservan al limpiar y reiniciar) | ✅ 📌 Anclar/desanclar, filtro «solo anclados» |
| Eliminar un elemento / «Borrar todo» | ✅ 🗑 por elemento; «Borrar todo» conserva los anclados y vacía el portapapeles |
| Se borra al reiniciar el PC | ✅ Opcional: «Borrar al iniciar el navegador» |
| Pegar como texto (sin formato) | ✅ Botón **T** o **Shift+Enter** |
| Pegar al elegir un elemento | ✅ Pega en el campo activo de la página; si no se puede, lo deja copiado |
| Navegar con el teclado | ✅ ↑↓, Enter, Supr, P (anclar), 1–9 (pegado rápido) |
| Pestañas de Emoji, Kaomoji y Símbolos | ✅ Con categorías y «Recientes» |
| Acciones sugeridas (fechas, teléfonos) | ✅ Fechas → crear evento en Google Calendar; teléfonos → llamar / WhatsApp; correos; enlaces; colores hex |
| Sincronizar entre dispositivos | ✅ Elementos anclados (texto) mediante la cuenta del navegador |
| Activar / desactivar el historial | ✅ |
| Borrar datos del portapapeles | ✅ En Configuración |
| — | ➕ Búsqueda en el historial |
| — | ➕ Origen de cada copia (sitio web) |
| — | ➕ Menú contextual «Pegar desde Portapapeles+» |
| — | ➕ Sitios excluidos e ignorar incógnito |
| — | ➕ Exportar / importar copia de seguridad (JSON) |
| Pestaña de GIF | ❌ Requiere una clave de API de un servicio de GIF; no incluida |

## Cómo funciona

- **offscreen.js**: un documento oculto lee el portapapeles del sistema cada segundo
  (`execCommand('paste')`, permiso `clipboardRead`). Así se capturan copias hechas fuera del
  navegador mientras este esté abierto.
- **content.js**: detecta copias dentro de las páginas para guardar el sitio de origen y
  aplicar las exclusiones.
- **background.js**: guarda el historial (`chrome.storage.local`), quita duplicados, aplica
  límites, gestiona la sincronización (`chrome.storage.sync`), el menú contextual y el pegado.
- **popup.\***: el panel tipo Win+V. **options.\***: la configuración.

## Limitaciones

- Solo captura mientras el navegador está abierto (una extensión no puede ejecutarse sin él).
- No puede usar la tecla **Win+V** ni pegar en otras aplicaciones; pega dentro de páginas web.
  Fuera del navegador, elige el elemento (queda copiado) y pulsa Ctrl+V.
- No pega en páginas internas (`chrome://`, la tienda de extensiones, el visor de PDF).
- La sincronización usa la cuota de `storage.sync` (~100 KB), por eso solo sincroniza texto
  anclado de hasta 2000 caracteres.
- En Ubuntu se usa el portapapeles normal (Ctrl+C), no la selección primaria (clic central).
- Firefox no tiene la API de documentos offscreen; adaptarla requiere otra versión del lector.
