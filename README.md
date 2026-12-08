# Portapapeles+

Extensión de navegador que lleva las funciones del portapapeles de Windows (**Win+V**) a
Chrome, Edge, Brave y Firefox, en **Windows** y **Ubuntu**, con énfasis en la privacidad:
nada sale de tu equipo y el historial puede guardarse cifrado con un PIN.

## Instalación

### Chrome, Edge, Brave (Windows y Ubuntu)
1. Abre `chrome://extensions` (en Edge: `edge://extensions`).
2. Activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y elige esta carpeta (o `dist/chrome` tras empaquetar).
4. Abre el historial con **Alt+Shift+V** (se cambia en `chrome://extensions/shortcuts`).

En Ubuntu con Chromium instalado desde snap, la carpeta debe estar dentro de tu carpeta personal.

### Firefox (experimental)
1. Empaqueta (ver abajo) y abre `about:debugging#/runtime/this-firefox`.
2. **Cargar complemento temporal…** → elige `dist/firefox/manifest.json`.

Los complementos temporales se quitan al cerrar Firefox. Para instalarlo de forma permanente
hay que firmarlo en addons.mozilla.org (ver `STORE.md`).

### Empaquetar
```
Windows:  powershell -ExecutionPolicy Bypass -File build.ps1
Ubuntu:   bash build.sh
```
Genera `dist/chrome/`, `dist/firefox/` y un `.zip` de cada uno, listos para las tiendas.

## Funciones

### Las del portapapeles de Windows
| Windows (Win+V) | Portapapeles+ |
|---|---|
| Panel flotante junto al cursor | ✅ Sin bordes dentro de la página: se mueve desde el borde superior, cambia de tamaño desde la esquina y recuerda su tamaño. Con ⧉ pasa a una **ventana siempre visible** (Chrome/Edge 116+) |
| Historial de texto, HTML e imágenes (25 elementos, 4 MB) | ✅ De **cualquier aplicación** del sistema; límites configurables |
| Anclar elementos | ✅ 📌, más **carpetas** para organizarlos |
| Eliminar / «Borrar todo» | ✅ «Borrar todo» conserva los anclados y vacía el portapapeles |
| Se borra al reiniciar | ✅ Opcional, más **borrado automático** tras 1 h / 1 día / 1 semana / 30 días |
| Pegar como texto | ✅ Menú ⋯ o **Shift+Enter** |
| Navegar con el teclado | ✅ ↑↓, Enter, Supr, P (anclar), 1–9 |
| Emoji, kaomoji y símbolos | ✅ Con «Recientes» |
| Acciones sugeridas | ✅ Fechas → evento; teléfonos → llamar / WhatsApp; correos; enlaces; colores |
| Sincronizar entre dispositivos | ✅ Anclados de texto, **cifrados** si usas PIN |
| Pestaña de GIF | ❌ Requeriría un servicio externo |

### Privacidad y seguridad
- **Bloqueo con PIN y cifrado**: historial y fragmentos cifrados con AES-256-GCM; la clave
  se protege con tu PIN (PBKDF2-SHA256, 600 000 iteraciones). Lo que copias con el historial
  bloqueado se guarda cifrado igualmente. Bloqueo automático por inactividad y espera
  progresiva tras 5 intentos fallidos.
- **Datos sensibles**: detecta tarjetas (Luhn), IBAN, cédula/RUC de Ecuador, códigos de
  verificación, claves de API (AWS, GitHub, OpenAI, Google, Stripe, Slack…), tokens JWT,
  claves privadas y posibles contraseñas. Se muestran ocultos, se borran a los 60 s (o no se
  guardan, según prefieras), **vacían el portapapeles del sistema** pasado ese tiempo, y nunca
  se sincronizan, exportan ni aparecen en el menú contextual.
- **Limpieza de enlaces**: quita `utm_*`, `fbclid`, `gclid` y otros parámetros de rastreo.
- **Pausa** (⏸): deja de guardar durante 15 min, 1 h, 4 h o hasta reanudar.
- **Sitios excluidos** e **incógnito ignorado**.
- **Copias de seguridad cifradas** con contraseña.
- **Aislamiento**: las páginas web no pueden leer el historial; solo reciben la lista de
  atajos de fragmentos. El HTML guardado se sanea antes de pegarlo.
- **Sin red**: ni servidores ni analíticas. OCR, QR e IA funcionan en el equipo. Ver `PRIVACY.md`.

### Productividad
- **Fragmentos de texto** (📝): escribe `;firma` en cualquier campo y se reemplaza por su
  texto. Variables `{fecha}`, `{hora}`, `{portapapeles}`, `{cursor}`.
- **Transformar**: MAYÚSCULAS, minúsculas, Tipo Título/oración, quitar saltos/espacios/acentos,
  ordenar o quitar líneas repetidas, limpiar enlaces, JSON, Base64, URL y estadísticas.
- **Código QR** del texto copiado, para pasarlo al celular.
- **OCR**: extrae el texto de imágenes copiadas (español e inglés), sin conexión.
- **Traducir y resumir** con la IA integrada del navegador (Chrome 138+ en equipos compatibles).
- **Pegado múltiple** (☑): elige varios elementos y pégalos juntos con el separador que quieras.
- **Editar** un elemento antes de pegarlo.
- **Búsqueda**, filtros (anclados, carpetas, imágenes, sensibles) y origen de cada copia.

## Cómo funciona
| Archivo | Función |
|---|---|
| `background.js` | Núcleo: historial, cifrado, datos sensibles, fragmentos, menú contextual, sincronización, pegado |
| `offscreen.js` | Lee el portapapeles del sistema (intervalo adaptativo) y lo escribe/vacía |
| `content.js` | En las páginas: origen de las copias, expansión de fragmentos y panel flotante |
| `lib/insert.js` | Inserta el elemento elegido en el campo activo de la página |
| `popup.*` | Panel tipo Win+V · `options.*`: configuración |
| `lib/vault.js` | Cifrado (Web Crypto) · `lib/sensitive.js`: detección · `lib/transforms.js`: transformaciones |
| `lib/vendor/` | QR y OCR (ver `lib/vendor/THIRD_PARTY.md`) |
| `platform/firefox/` | Manifiesto y página de fondo de Firefox |

## Limitaciones
- Solo captura con el navegador abierto, y no puede usar la tecla Win+V ni pegar en otras
  aplicaciones (fuera del navegador: elige el elemento y pulsa Ctrl+V).
- No pega en páginas internas (`chrome://`, tiendas, visor de PDF); allí se abre la ventana emergente.
- La ventana siempre visible (⧉) solo copia: pulsa Ctrl+V en la página.
- Las aplicaciones de Windows que marcan su contenido como «no guardar en el historial»
  (p. ej. algunos gestores de contraseñas) no pueden distinguirse desde el navegador; para eso
  está la detección de datos sensibles y la pausa.
- En Ubuntu se usa el portapapeles normal (Ctrl+C), no la selección primaria.
- La versión de Firefox no se ha probado todavía en Firefox real.
