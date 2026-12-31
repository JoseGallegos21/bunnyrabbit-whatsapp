# App Android de BunnyRabbit (APK)

Es una **Trusted Web Activity (TWA)**: un contenedor de Android que abre `https://bunnyrabbit.lat/?app=1`
a pantalla completa con Chrome. **Todo el contenido es la web**, así que los cambios de `public/` llegan
solos a la app sin publicar un APK nuevo. Solo hay que generar otro APK si cambia el contenedor
(nombre, ícono, colores, paquete, versión de Android).

- Paquete: `lat.bunnyrabbit.app` · versión 1.0.0 (versionCode 1) · Android 7+ (minSdk 24, targetSdk 36).
- Se descarga en `https://bunnyrabbit.lat/descargar/` (archivo `public/descargas/BunnyRabbit.apk`).
- `public/.well-known/assetlinks.json` (servido por una ruta propia en `index.js`) lleva la huella del
  certificado; sin él, Android muestra la barra del navegador arriba.
- El aviso «Descargar app» de los teléfonos Android está en `public/pwa.js`.

## La llave de firma (NO está en git)

- Archivo: `bunnyrabbit-android.keystore` (PKCS12, alias `bunnyrabbit`), guardado en la PC de
  administración en `C:\Users\AyoTh\BunnyRabbit-Respaldos\android\`, con su `LEEME-llave-android.txt`
  (ahí está la contraseña). Fuera de OneDrive a propósito.
- Huella SHA-256 del certificado: `93:4A:CB:D2:22:47:45:B5:C2:50:6E:10:FC:83:02:B6:4F:EF:2D:6E:4B:C8:71:F4:FF:12:C3:C4:FB:AB:A0:5B`
- **Si se pierde la llave, ya no se puede actualizar el APK instalado** (habría que desinstalar y poner
  uno nuevo con otra huella en `assetlinks.json`). Debe estar también en un gestor de contraseñas.

## Cómo generar un APK nuevo

Requisitos (en la PC de administración ya están en `C:\Users\AyoTh\.bubblewrap\`): JDK 17 y Android SDK
(build-tools 35, platform 36).

1. `npm install` en esta carpeta.
2. Si cambió algo del contenedor, editar `generar.js` (subir `appVersionName` y `appVersionCode`) y
   correr `node generar.js` (regenera `twa/` a partir de `https://bunnyrabbit.lat/manifest.webmanifest`).
3. Crear `twa/local.properties` con `sdk.dir=<ruta del Android SDK>` (no se sube a git).
4. Compilar sin firmar: `cd twa && gradlew assembleRelease` →
   `twa/app/build/outputs/apk/release/app-release-unsigned.apk`.
5. Alinear y firmar (la contraseña va en un archivo `.pw` local, nunca en git ni en la línea de comandos):
   ```
   zipalign -p -f 4 app-release-unsigned.apk alineado.apk
   apksigner sign --ks <ruta>\bunnyrabbit-android.keystore --ks-key-alias bunnyrabbit --ks-pass file:<ruta>\.pw --out BunnyRabbit.apk alineado.apk
   apksigner verify --print-certs BunnyRabbit.apk
   ```
   (No pasar `--key-pass file:` con el mismo archivo: apksigner lee la 2.ª línea y falla.)
6. Copiar `BunnyRabbit.apk` a `public/descargas/`, actualizar la huella SHA-256 del archivo en
   `public/descargar/index.html`, commit y `./deploy.sh main`.

## Pruebas (Chrome con puppeteer-core contra la página real, con la API simulada)

`npm install` aquí primero. Si Chrome está en otra ruta: variable `CHROME_PATH`.

- `pruebas/probar_aviso.mjs` — el aviso «Descargar app» en Android / iPhone / PC / dentro de la app.
- `pruebas/probar_media.mjs [carpeta con index.html] [carpeta de capturas]` (por defecto `public/` y la carpeta temporal) — la vista de chat en un
  Android simulado: fotos, mensajes sin contenido, archivo expirado (404) y reintento.

- Del servidor: `node tools/test_media_local.js` (en la raíz del repo) prueba el guardado de archivos de WhatsApp.
