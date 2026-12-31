// Prueba el aviso "Descargar app" (pwa.js nuevo) contra bunnyrabbit.lat, sustituyendo solo /pwa.js.
import puppeteer from 'puppeteer-core';
import fs from 'fs';
const NUEVO = fs.readFileSync(new URL('../../public/pwa.js', import.meta.url), 'utf8');
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || (process.platform==='win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : process.platform==='darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true });
let fallas = 0; const ok = (c, m) => { if (!c) fallas++; console.log((c ? '✓ ' : '✗ FALLA ') + m); };
async function pagina(ua, url, referer) {
  const ctx = await b.createBrowserContext(); const p = await ctx.newPage();
  await p.setUserAgent(ua); await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await p.setRequestInterception(true);
  const pedidas = [];
  p.on('request', r => { pedidas.push(r.url()); if (r.url().endsWith('/pwa.js')) return r.respond({ status: 200, contentType: 'application/javascript', body: NUEVO });
    if (r.url().endsWith('.apk')) return r.respond({ status: 200, contentType: 'application/vnd.android.package-archive', body: 'x' }); r.continue(); });
  await p.goto(url, { waitUntil: 'networkidle2', referer });
  await sleep(2200);
  return { p, pedidas };
}
try {
  let { p, pedidas } = await pagina(ANDROID, 'https://bunnyrabbit.lat/');
  const t = await p.evaluate(() => { const d = document.getElementById('pwaAviso'); return d && [document.getElementById('pwaTitulo').textContent, document.getElementById('pwaInstalar') && document.getElementById('pwaInstalar').textContent]; });
  ok(t && t[1] === 'Descargar app', 'Android en Chrome: aviso con botón ' + JSON.stringify(t));
  await p.screenshot({ path: (await import('os')).tmpdir() + '/aviso_1.png' });
  await p.click('#pwaInstalar'); await sleep(800);
  ok(pedidas.some(u => u.endsWith('/descargas/BunnyRabbit.apk')), 'al tocarlo se pide /descargas/BunnyRabbit.apk');
  const t2 = await p.evaluate(() => document.getElementById('pwaTitulo').textContent + ' | ' + document.getElementById('pwaTexto').textContent);
  ok(/Descargando/.test(t2), 'cambia a los pasos siguientes: ' + t2.slice(0, 90) + '…');
  await p.screenshot({ path: (await import('os')).tmpdir() + '/aviso_2.png' });
  ({ p } = await pagina(ANDROID, 'https://bunnyrabbit.lat/?app=1', 'android-app://lat.bunnyrabbit.app/'));
  ok(!(await p.$('#pwaAviso')), 'dentro de la app (APK, ?app=1): no sale el aviso');
  ({ p } = await pagina('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 'https://bunnyrabbit.lat/'));
  ok(!(await p.$('#pwaAviso')), 'computadora: no sale el aviso');
  ({ p } = await pagina('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'https://bunnyrabbit.lat/'));
  const ti = await p.evaluate(() => document.getElementById('pwaTitulo') && document.getElementById('pwaTitulo').textContent);
  ok(ti === 'Instala la app BunnyRabbit' && !(await p.$('#pwaInstalar')), 'iPhone: sigue con las instrucciones de Safari');
  console.log(fallas ? fallas + ' FALLA(S)' : 'TODO OK');
} finally { await b.close(); }
