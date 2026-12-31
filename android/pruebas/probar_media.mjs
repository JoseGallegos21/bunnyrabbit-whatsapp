// Prueba la vista de chat (index.html modificado) en un Android simulado, con la API simulada.
import puppeteer from 'puppeteer-core';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
// Por defecto prueba public/index.html del repo y deja las capturas en la carpeta temporal.
const SRC = process.argv[2] || fileURLToPath(new URL('../../public', import.meta.url)), OUT = process.argv[3] || os.tmpdir();
const html = fs.readFileSync(SRC + '/index.html', 'utf8');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAQ0lEQVR42u3PMQ0AAAgDILV/5xnDygNJIDNVFRERERERERERERERERERERERERERERERERERERERERERERERER8WkBfS0BQZ5C3GAAAAAASUVORK5CYII=', 'base64');
const TEL = '5215500000001';
let intentos903 = 0;
const msgs = [
  { id: 906, contacto: TEL, mensaje: 'Reaccionó ❤️ a un mensaje', direccion: 'entrante', timestamp: '2026-12-30 18:06:00' },
  { id: 905, contacto: TEL, mensaje: '📷 Foto', media_tipo: 'image', direccion: 'entrante', timestamp: '2026-12-30 18:05:00' },
  { id: 904, contacto: TEL, mensaje: '📷 Foto', media_tipo: 'image', direccion: 'entrante', timestamp: '2026-12-30 18:04:00' },
  { id: 903, contacto: TEL, mensaje: 'Mira mi ceja', media_tipo: 'image', direccion: 'saliente', origen: 'celular', timestamp: '2026-12-30 18:03:00' },
  { id: 902, contacto: TEL, mensaje: '[media]', direccion: 'entrante', timestamp: '2026-12-30 18:02:00' },
  { id: 901, contacto: TEL, mensaje: 'Hola, buenas tardes', direccion: 'entrante', timestamp: '2026-12-30 18:01:00' },
];
const b = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || (process.platform==='win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : process.platform==='darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true });
const res = [];
const ok = (n, c) => { res.push((c ? 'OK   ' : 'FALLA ') + n); };
try {
  const p = await b.newPage();
  await p.setUserAgent('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36');
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await p.evaluateOnNewDocument(() => {
    localStorage.setItem('token', 'prueba');
    localStorage.setItem('user', JSON.stringify({ id: 1, nombre: 'Recepción Prueba', rol: 'recepcionista', numero_id: 'N1' }));
    localStorage.setItem('pwaAvisoOcultoHasta', String(Date.now() + 864e5));
  });
  await p.setRequestInterception(true);
  p.on('request', r => {
    const u = new URL(r.url());
    if (u.hostname !== 'bunnyrabbit.lat') return r.continue();
    if (u.pathname === '/' ) return r.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    const json = (d, s = 200) => r.respond({ status: s, contentType: 'application/json', body: JSON.stringify(d) });
    if (u.pathname.startsWith('/api/media/')) {
      const id = u.pathname.split('/').pop();
      if (id === '904') return r.respond({ status: 404, body: '' });
      if (id === '903' && ++intentos903 === 1) return r.respond({ status: 502, body: '' });
      return r.respond({ status: 200, contentType: 'image/png', body: PNG });
    }
    if (u.pathname === '/api/conversaciones') return json([{ contacto: TEL, mensaje: '[media]', timestamp: '2026-12-30 18:06:00', direccion: 'entrante', no_leidos: 0, nombre: 'Cliente Prueba', etapa: 'Nuevo' }]);
    if (u.pathname === '/api/mensajes' && u.searchParams.get('contacto')) return json(msgs);
    if (u.pathname === '/api/contactos/' + TEL) return json({ telefono: TEL, nombre: 'Cliente Prueba', etapa: 'Nuevo' });
    if (u.pathname.startsWith('/api/')) return json([]);
    return r.continue();
  });
  const errores = []; p.on('pageerror', e => errores.push(e.message));
  await p.goto('https://bunnyrabbit.lat/?app=1', { waitUntil: 'networkidle0' });
  await new Promise(r => setTimeout(r, 1200));
  const lista = await p.evaluate(() => document.body.innerText.includes('📎 Archivo'));
  ok('lista de chats muestra "📎 Archivo" en vez de [media]', lista);
  await p.evaluate(t => abrirChat(t), TEL);
  await new Promise(r => setTimeout(r, 2500));
  const est = await p.evaluate(() => {
    const t = document.body.innerText;
    return {
      imgs: document.querySelectorAll('.media-wrap img').length,
      literal: /\[media\]/.test(t),
      noComparte: t.includes('WhatsApp no comparte con el CRM'),
      expiro: t.includes('WhatsApp solo lo guarda 30 días'),
      reintentar: t.includes('Toca para reintentar'),
      reaccion: t.includes('Reaccionó ❤️'),
    };
  });
  ok('fotos con archivo se ven (1 esperada, otra expirada y otra con error): ' + est.imgs, est.imgs === 1);
  ok('ya no aparece el texto [media]', !est.literal);
  ok('mensaje sin archivo explica que se revise en el celular', est.noComparte);
  ok('foto vieja (404) dice que expiró a los 30 días', est.expiro);
  ok('error temporal ofrece reintentar', est.reintentar);
  ok('reacción se ve como texto', est.reaccion);
  await p.screenshot({ path: OUT + '/chat_antes_reintento.png' });
  // tocar "reintentar"
  await p.evaluate(() => { [...document.querySelectorAll('.media-wrap div')].find(d => d.textContent.includes('Toca para reintentar')).click(); });
  await new Promise(r => setTimeout(r, 1500));
  const imgs2 = await p.evaluate(() => document.querySelectorAll('.media-wrap img').length);
  ok('al reintentar, la foto carga (2 fotos): ' + imgs2, imgs2 === 2);
  ok('sin errores de JavaScript' + (errores.length ? ': ' + errores.join(' | ') : ''), errores.length === 0);
  await p.screenshot({ path: OUT + '/chat_despues.png' });
} finally { await b.close(); }
console.log(res.join('\n'));
