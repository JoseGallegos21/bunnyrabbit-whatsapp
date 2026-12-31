// Guarda en el disco del servidor los archivos de WhatsApp (fotos, audios, videos,
// documentos, stickers) en cuanto llegan, para que se sigan viendo cuando Meta los
// borra (en coexistencia los conserva solo ~7-10 dias, comprobado el 30/dic/2026).
//
// - Carpeta: MEDIA_DIR (por defecto, junto a la app: /root/bunnyrabbit-whatsapp-media),
//   FUERA del repo para que ningun deploy la toque. Subcarpetas por mes: 2026-12/162147.jpg
// - Columna mensajes.media_local: ruta relativa del archivo guardado, o '-' si Meta ya
//   no lo tiene (no se reintenta), o NULL si aun no se ha bajado.
// - Cola con 2 descargas a la vez y una pausa corta entre cada una: el servidor tiene
//   poca RAM y el archivo se escribe directo a disco (nunca se carga completo en memoria).
// - Limite de espacio: si la carpeta pasa de MEDIA_MAX_GB o el disco queda con menos de
//   MEDIA_MIN_LIBRE_GB libres, se borran los archivos mas viejos primero.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/aac': 'aac', 'audio/amr': 'amr', 'application/pdf': 'pdf'
};
const extDe = mime => EXT[String(mime || '').split(';')[0].trim().toLowerCase()] || 'bin';
// Codigos de Meta que significan "vas muy rapido": se pausa la cola y se reintenta.
const LIMITE_META = new Set([4, 17, 32, 613, 80007, 130429]);
const GB = 1024 ** 3;

function crearMediaLocal(opts) {
  const db = opts.db;
  const dir = path.resolve(opts.dir);
  const maxBytes = (opts.maxGB != null ? opts.maxGB : 3.5) * GB;
  const minLibre = (opts.minLibreGB != null ? opts.minLibreGB : 1.5) * GB;
  const maxArchivo = (opts.maxArchivoMB != null ? opts.maxArchivoMB : 25) * 1024 * 1024;
  const pausaMs = opts.pausaMs != null ? opts.pausaMs : 400;
  const concurrencia = opts.concurrencia || 2;
  const graph = opts.graph || 'https://graph.facebook.com/v19.0/';
  const log = opts.log || console;
  const fetchFn = opts.fetch || fetch;

  const cola = [];
  const enCola = new Set();
  let activos = 0, pausadoHasta = 0, totalBytes = null;
  const stats = { guardados: 0, noDisponibles: 0, errores: 0, grandes: 0 };

  const get = (sql, p) => new Promise((ok, mal) => db.get(sql, p || [], (e, r) => e ? mal(e) : ok(r)));
  const all = (sql, p) => new Promise((ok, mal) => db.all(sql, p || [], (e, r) => e ? mal(e) : ok(r)));
  const run = (sql, p) => new Promise((ok, mal) => db.run(sql, p || [], function (e) { e ? mal(e) : ok(this); }));
  const esperar = ms => new Promise(r => setTimeout(r, ms));

  async function libreEnDisco() {
    try { const s = await fsp.statfs(dir); return s.bavail * s.bsize; } catch (e) { return Infinity; }
  }

  // Ruta absoluta del archivo guardado de un mensaje, o null si no hay.
  function archivoDe(row) {
    if (!row || !row.media_local || row.media_local === '-') return null;
    const abs = path.join(dir, row.media_local);
    if (!abs.startsWith(dir + path.sep)) return null;
    return fs.existsSync(abs) ? abs : null;
  }

  // Pide a Meta el archivo de un mensaje y lo guarda. Devuelve
  // { archivo, mime } | { noDisponible: true } | { grande: true } | { limite: true } | { error }
  async function descargar(row, token) {
    if (!row || !row.media_id || !token) return { error: 'sin media_id o token' };
    let meta;
    try {
      const r = await fetchFn(graph + row.media_id, { headers: { Authorization: 'Bearer ' + token } });
      meta = await r.json();
    } catch (e) { return { error: e.message }; }
    if (!meta || !meta.url) {
      const code = meta && meta.error && meta.error.code;
      if (LIMITE_META.has(code)) return { limite: true };
      // Solo "el objeto ya no existe" (code 100) es definitivo; token vencido, caidas de
      // Meta, etc. se reintentan en el siguiente relleno diario.
      if (code !== 100) return { error: 'Meta: ' + ((meta && meta.error && meta.error.message) || 'sin url').slice(0, 120) };
      await run("UPDATE mensajes SET media_local='-' WHERE id=?", [row.id]).catch(() => {});
      stats.noDisponibles++;
      return { noDisponible: true };
    }
    if (meta.file_size && meta.file_size > maxArchivo) { stats.grandes++; return { grande: true }; }
    const mime = meta.mime_type || row.media_mime || 'application/octet-stream';
    if ((await libreEnDisco()) < minLibre) await limpiar();
    if ((await libreEnDisco()) < minLibre / 2) return { error: 'disco casi lleno' };

    const mes = String(row.timestamp || new Date().toISOString()).slice(0, 7).replace(/[^0-9-]/g, '') || 'sin-fecha';
    const rel = mes + '/' + row.id + '.' + extDe(mime);
    const abs = path.join(dir, rel);
    const tmp = abs + '.parcial';
    try {
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      const bin = await fetchFn(meta.url, { headers: { Authorization: 'Bearer ' + token } });
      if (!bin.ok || !bin.body) return { error: 'HTTP ' + bin.status };
      await pipeline(Readable.fromWeb(bin.body), fs.createWriteStream(tmp));
      const { size } = await fsp.stat(tmp);
      if (size > maxArchivo) { await fsp.unlink(tmp); stats.grandes++; return { grande: true }; }
      await fsp.rename(tmp, abs);
      await run('UPDATE mensajes SET media_local=?, media_mime=COALESCE(media_mime, ?) WHERE id=?', [rel, mime, row.id]);
      if (totalBytes != null) totalBytes += size;
      stats.guardados++;
      if (totalBytes != null && totalBytes > maxBytes) limpiar().catch(() => {});
      return { archivo: abs, mime };
    } catch (e) {
      fsp.unlink(tmp).catch(() => {});
      stats.errores++;
      return { error: e.message };
    }
  }

  async function procesarUno(id) {
    const row = await get(
      'SELECT m.id, m.media_id, m.media_mime, m.media_local, m.timestamp, n.token FROM mensajes m LEFT JOIN numeros n ON n.phone_number_id = m.numero_id WHERE m.id=?', [id]);
    if (!row || !row.media_id || row.media_local) return;
    if (!row.token) return;
    const r = await descargar(row, row.token);
    if (r.limite) {
      pausadoHasta = Date.now() + 15 * 60 * 1000;
      log.warn('[MEDIA] Meta pidio bajar el ritmo; la cola se pausa 15 min');
      cola.unshift(id); enCola.add(id);
    } else if (r.error) {
      log.warn('[MEDIA] no se pudo guardar el mensaje ' + id + ': ' + r.error);
    }
  }

  async function trabajar() {
    if (activos >= concurrencia) return;
    activos++;
    try {
      while (cola.length) {
        if (Date.now() < pausadoHasta) { await esperar(Math.min(60000, pausadoHasta - Date.now())); continue; }
        const id = cola.shift(); enCola.delete(id);
        try { await procesarUno(id); } catch (e) { log.warn('[MEDIA] ' + e.message); }
        await esperar(pausaMs);
      }
    } finally { activos--; }
  }

  // Agrega un mensaje (por id) a la cola de descarga.
  function encolar(id) {
    id = Number(id);
    if (!id || enCola.has(id)) return;
    enCola.add(id); cola.push(id);
    for (let i = activos; i < concurrencia; i++) trabajar();
  }

  // Encola lo que llego en los ultimos `dias` y aun no se guarda (los mas viejos
  // primero, porque son los que Meta borra antes).
  async function rellenar(dias) {
    const filas = await all(
      "SELECT id FROM mensajes WHERE media_id IS NOT NULL AND media_local IS NULL AND timestamp > datetime('now', ?) ORDER BY id ASC",
      ['-' + (dias || 30) + ' days']);
    filas.forEach(f => encolar(f.id));
    return filas.length;
  }

  async function listarArchivos() {
    const lista = [];
    let meses = [];
    try { meses = (await fsp.readdir(dir, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name).sort(); } catch (e) { return lista; }
    for (const mes of meses) {
      for (const f of (await fsp.readdir(path.join(dir, mes))).filter(f => !f.endsWith('.parcial'))) {
        const st = await fsp.stat(path.join(dir, mes, f)).catch(() => null);
        if (st) lista.push({ rel: mes + '/' + f, id: parseInt(f, 10) || 0, size: st.size });
      }
    }
    return lista.sort((a, b) => (a.rel.slice(0, 7) === b.rel.slice(0, 7) ? a.id - b.id : (a.rel < b.rel ? -1 : 1)));
  }

  // Borra los archivos mas viejos mientras la carpeta pase del limite o el disco
  // tenga poco espacio libre.
  let limpiando = false;
  async function limpiar() {
    if (limpiando) return { borrados: 0 };
    limpiando = true;
    let borrados = 0;
    try {
      const lista = await listarArchivos();
      totalBytes = lista.reduce((s, f) => s + f.size, 0);
      while (lista.length && (totalBytes > maxBytes || (await libreEnDisco()) < minLibre)) {
        const f = lista.shift();
        await fsp.unlink(path.join(dir, f.rel)).catch(() => {});
        await run('UPDATE mensajes SET media_local=NULL WHERE media_local=?', [f.rel]).catch(() => {});
        totalBytes -= f.size; borrados++;
      }
      if (borrados) log.log('[MEDIA] limpieza: ' + borrados + ' archivos viejos borrados para liberar espacio');
    } finally { limpiando = false; }
    return { borrados };
  }

  async function estado() {
    if (totalBytes == null) await limpiar();
    const libre = await libreEnDisco();
    return {
      carpeta: dir, en_cola: cola.length, descargando: activos,
      pausado: Date.now() < pausadoHasta, usado_mb: Math.round((totalBytes || 0) / 1048576),
      limite_mb: Math.round(maxBytes / 1048576), libre_disco_mb: libre === Infinity ? null : Math.round(libre / 1048576),
      desde_arranque: { ...stats }
    };
  }

  return { encolar, rellenar, descargar, archivoDe, limpiar, estado, dir, _cola: cola };
}

module.exports = crearMediaLocal;
module.exports.extDe = extDe;
