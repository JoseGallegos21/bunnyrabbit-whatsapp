// Genera el proyecto Android (Trusted Web Activity) de BunnyRabbit desde el manifest de la app web.
// Uso: node generar.js   → crea ./twa con twa-manifest.json y el proyecto Gradle.
const path = require('path');
const fs = require('fs');
const { TwaManifest, TwaGenerator, ConsoleLog } = require('@bubblewrap/core');

(async () => {
  const dir = path.join(__dirname, 'twa');
  fs.mkdirSync(dir, { recursive: true });
  const m = await TwaManifest.fromWebManifest('https://bunnyrabbit.lat/manifest.webmanifest');
  m.packageId = 'lat.bunnyrabbit.app';
  m.name = 'BunnyRabbit';
  m.launcherName = 'BunnyRabbit';
  m.appVersionName = '1.0.0';
  m.appVersionCode = 1;
  m.startUrl = '/?app=1';
  m.enableNotifications = false;          // la app web no usa notificaciones push
  m.fallbackType = 'customtabs';
  m.signingKey = { path: 'C:\\Users\\AyoTh\\BunnyRabbit-Respaldos\\android\\bunnyrabbit-android.keystore', alias: 'bunnyrabbit' };
  m.generatorApp = 'bunnyrabbit-apk/generar.js';
  await m.saveToFile(path.join(dir, 'twa-manifest.json'));
  console.log('host:', m.host, '| start:', m.startUrl, '| tema:', String(m.themeColor), '| íconos:', m.iconUrl, m.maskableIconUrl);
  await new TwaGenerator().createTwaProject(dir, m, new ConsoleLog('generar'));
  console.log('Proyecto generado en', dir);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
