// Prueba media_local.js con un WhatsApp simulado (no usa la base ni la red). Uso: node tools/test_media_local.js
const fs = require('fs'), path = require('path'), os = require('os');
const crear = require('../media_local.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brmedia-'));
const filas = {
  1: { id: 1, media_id: 'M1', media_mime: 'image/jpeg', media_local: null, timestamp: '2026-11-02 10:00:00', token: 'T' },
  2: { id: 2, media_id: 'M2', media_mime: 'image/jpeg', media_local: null, timestamp: '2026-12-01 10:00:00', token: 'T' },
  3: { id: 3, media_id: 'BORRADO', media_mime: 'image/jpeg', media_local: null, timestamp: '2026-12-02 10:00:00', token: 'T' },
  4: { id: 4, media_id: 'TOKEN', media_mime: 'image/jpeg', media_local: null, timestamp: '2026-12-03 10:00:00', token: 'T' },
  5: { id: 5, media_id: 'GRANDE', media_mime: 'video/mp4', media_local: null, timestamp: '2026-12-04 10:00:00', token: 'T' },
  6: { id: 6, media_id: 'LENTO', media_mime: 'image/jpeg', media_local: null, timestamp: '2026-12-05 10:00:00', token: 'T' },
  7: { id: 7, media_id: 'M7', media_mime: 'audio/ogg; codecs=opus', media_local: null, timestamp: '2026-12-06 10:00:00', token: 'T' },
};
const db = {
  get(sql, p, cb) { cb(null, filas[p[0]] ? { ...filas[p[0]] } : undefined); },
  all(sql, p, cb) { cb(null, Object.values(filas).filter(f => f.media_id && f.media_local == null).map(f => ({ id: f.id }))); },
  run(sql, p, cb) {
    if (/media_local='-'/.test(sql)) filas[p[0]].media_local = '-';
    else if (/SET media_local=\?, media_mime/.test(sql)) filas[p[2]].media_local = p[0];
    else if (/SET media_local=NULL WHERE media_local=\?/.test(sql)) for (const f of Object.values(filas)) if (f.media_local === p[0]) f.media_local = null;
    cb && cb.call({ changes: 1 }, null);
  }
};
let lentoVeces = 0;
const fakeFetch = async (url) => {
  const j = o => ({ ok: true, json: async () => o });
  if (url.endsWith('BORRADO')) return j({ error: { code: 100, message: 'does not exist' } });
  if (url.endsWith('TOKEN')) return j({ error: { code: 190, message: 'token vencido' } });
  if (url.endsWith('GRANDE')) return j({ url: 'https://x/g', mime_type: 'video/mp4', file_size: 99 * 1024 * 1024 });
  if (url.endsWith('LENTO') && ++lentoVeces === 1) return j({ error: { code: 130429, message: 'rate' } });
  if (url.startsWith('https://graph')) return j({ url: 'https://lookaside/' + url.split('/').pop(), mime_type: url.endsWith('M7') ? 'audio/ogg; codecs=opus' : 'image/jpeg' });
  const datos = Buffer.alloc(2000, 7);
  return { ok: true, status: 200, body: new Blob([datos]).stream() };
};
const res = []; const ok = (n, c) => res.push((c ? 'OK    ' : 'FALLA ') + n);
(async () => {
  const ml = crear({ db, dir, minLibreGB: 0, fetch: fakeFetch, pausaMs: 0, log: { log() {}, warn() {} } });
  const r1 = await ml.descargar(filas[1], 'T');
  ok('descarga y guarda en carpeta del mes', r1.archivo && fs.existsSync(path.join(dir, '2026-11', '1.jpg')) && filas[1].media_local === '2026-11/1.jpg');
  ok('archivoDe encuentra el archivo', ml.archivoDe(filas[1]) === path.join(dir, '2026-11', '1.jpg'));
  ok('archivoDe rechaza rutas raras (../)', ml.archivoDe({ media_local: '../../etc/passwd' }) === null);
  const r3 = await ml.descargar(filas[3], 'T');
  ok('Meta ya lo borro -> marca "-" y no reintenta', r3.noDisponible && filas[3].media_local === '-');
  const r4 = await ml.descargar(filas[4], 'T');
  ok('token vencido -> error, NO se marca como borrado', r4.error && filas[4].media_local === null);
  const r5 = await ml.descargar(filas[5], 'T');
  ok('archivo de 99 MB -> no se guarda', r5.grande && filas[5].media_local === null);
  // cola: 6 (pide bajar ritmo la 1a vez) y 7 (audio)
  const ml2 = crear({ db, dir, minLibreGB: 0, fetch: fakeFetch, pausaMs: 0, log: { log() {}, warn() {} } });
  ml2.encolar(7); ml2.encolar(7);
  ok('encolar no duplica', ml2._cola.length <= 1);
  await new Promise(r => setTimeout(r, 300));
  ok('cola guarda el audio como .ogg', filas[7].media_local === '2026-12/7.ogg');
  ml2.encolar(6);
  await new Promise(r => setTimeout(r, 300));
  const est = await ml2.estado();
  ok('si Meta pide bajar el ritmo, la cola se pausa y lo deja pendiente', est.pausado && filas[6].media_local === null && est.en_cola === 1);
  // limpieza: limite diminuto -> borra lo mas viejo primero
  await ml.descargar(filas[2], 'T');
  const ml3 = crear({ db, dir, minLibreGB: 0, fetch: fakeFetch, maxGB: 4500 / 1024 ** 3, log: { log() {}, warn() {} } });
  const l = await ml3.limpiar();
  ok('limpieza borra los mas viejos (nov primero) y deja el limite: borrados=' + l.borrados, !fs.existsSync(path.join(dir, '2026-11', '1.jpg')) && filas[1].media_local === null && fs.existsSync(path.join(dir, '2026-12', '7.ogg')));
  const n = await ml3.rellenar(30);
  ok('rellenar encola lo pendiente: ' + n, n >= 3);
  console.log(res.join('\n'));
  console.log(res.filter(x => x.startsWith('OK')).length + '/' + res.length);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})();
