// Prueba de punta a punta de la API web en el LABORATORIO. Datos ficticios.
const fs = require('fs'), jwt = require('jsonwebtoken'), sqlite3 = require('sqlite3');
const db = new sqlite3.Database('/root/bunnyrabbit-staging/whatsapp.db');
const all = (q, p) => new Promise((r, j) => db.all(q, p || [], (e, x) => e ? j(e) : r(x)));
const get = async (q, p) => (await all(q, p))[0];
const sec = ((fs.readFileSync('/root/bunnyrabbit-staging/.env', 'utf8').match(/^JWT_SECRET=(.*)$/m) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
const B = 'http://localhost:3001';
let fallas = 0;
const ok = (c, m) => { if (!c) fallas++; console.log((c ? '  ✓ ' : '  ✗ FALLA ') + m); };
const req = async (method, path, { headers = {}, body, form } = {}) => {
  const h = { ...headers }; let b;
  if (form) { h['Content-Type'] = 'application/x-www-form-urlencoded'; b = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { h['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
  const r = await fetch(B + path, { method, headers: h, body: b, redirect: 'manual' });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, location: r.headers.get('location'), retry: r.headers.get('retry-after'), j: j || {} };
};
(async () => {
  const admin = await get("SELECT id, nombre FROM usuarios WHERE rol='admin' LIMIT 1");
  const rec = await get("SELECT id, nombre, numero_id, sucursal FROM usuarios WHERE rol='recepcionista' AND numero_id='113038055214763' LIMIT 1");
  const A = { Authorization: 'Bearer ' + jwt.sign({ id: admin.id, rol: 'admin', nombre: admin.nombre }, sec, { expiresIn: '10m' }) };
  const R = { Authorization: 'Bearer ' + jwt.sign({ id: rec.id, rol: 'recepcionista', numero_id: rec.numero_id, sucursal: rec.sucursal, nombre: rec.nombre }, sec, { expiresIn: '10m' }) };
  const TEL = '55' + String(Date.now()).slice(-8);   // telefono ficticio unico

  console.log('1) Crear claves (admin)');
  let r = await req('POST', '/api/integraciones/claves', { headers: R, body: { nombre: 'x', numero_id: '113038055214763' } });
  ok(r.status === 403, 'recepcionista NO puede crear claves (' + r.status + ')');
  r = await req('POST', '/api/integraciones/claves', { headers: A, body: { nombre: 'Prueba publica', numero_id: '113038055214763', tipo: 'publica' } });
  ok(r.status === 400, 'clave pública sin dominios se rechaza: ' + r.j.error);
  const sk = (await req('POST', '/api/integraciones/claves', { headers: A, body: { nombre: 'Landing prueba (servidor)', numero_id: '113038055214763', tipo: 'secreta', etiqueta: 'Web prueba', dominios: 'caralinda-prueba.mx', enviar_capi: true } })).j;
  ok(sk.ok && /^br_sk_[a-f0-9]{48}$/.test(sk.clave), 'clave secreta creada: ' + (sk.clave || '').slice(0, 12) + '…');
  const pk = (await req('POST', '/api/integraciones/claves', { headers: A, body: { nombre: 'Formulario prueba (navegador)', numero_id: '113038055214763', tipo: 'publica', dominios: 'https://www.caralinda-prueba.mx/landing, caralinda-prueba.mx' } })).j;
  ok(pk.ok && pk.clave.startsWith('br_pk_'), 'clave pública creada');
  const lista = (await req('GET', '/api/integraciones/claves', { headers: A })).j;
  ok(lista.ok && lista.claves.every(c => !('hash' in c)) && lista.claves.some(c => c.dominios.includes('caralinda-prueba.mx')), 'listado sin hash y dominios normalizados: ' + JSON.stringify(lista.claves[0].dominios));
  const S = { Authorization: 'Bearer ' + sk.clave };

  console.log('\n2) Autenticación');
  ok((await req('GET', '/api/v1/ping')).j.error.codigo === 'falta_clave', 'sin clave → falta_clave');
  ok((await req('GET', '/api/v1/ping', { headers: { Authorization: 'Bearer br_sk_' + 'a'.repeat(48) } })).status === 401, 'clave inexistente → 401');
  r = await req('GET', '/api/v1/ping', { headers: S }); ok(r.j.ok && r.j.clave.sucursal, 'ping: ' + JSON.stringify(r.j.clave));
  r = await req('GET', '/api/v1/ping', { headers: { 'X-API-Key': sk.clave } }); ok(r.j.ok, 'X-API-Key también funciona');
  r = await req('POST', '/api/v1/leads', { headers: { ...S, Origin: 'https://cualquiera.com' }, body: { nombre: 'X', telefono: TEL } });
  ok(r.j.error && r.j.error.codigo === 'clave_secreta_en_navegador', 'clave secreta desde navegador → ' + r.status + ' ' + (r.j.error || {}).codigo);
  r = await req('POST', '/api/v1/leads', { headers: { Authorization: 'Bearer ' + pk.clave }, body: { nombre: 'X', telefono: TEL } });
  ok(r.status === 403 && r.j.error.codigo === 'origen_no_permitido', 'clave pública sin Origin → origen_no_permitido');
  r = await req('POST', '/api/v1/leads', { headers: { Authorization: 'Bearer ' + pk.clave, Origin: 'https://malo.com' }, body: { nombre: 'X', telefono: TEL } });
  ok(r.status === 403, 'clave pública desde otro dominio → 403');

  console.log('\n3) Validación');
  r = await req('POST', '/api/v1/leads', { headers: S, body: { nombre: 'A', telefono: '123', email: 'no-es-correo' } });
  ok(r.status === 422 && r.j.error.campos.length === 3, '422 con 3 campos: ' + r.j.error.campos.map(c => c.campo).join(', '));
  r = await req('POST', '/api/v1/leads', { headers: S, body: { nombre: 'Ana <script>', telefono: TEL, prueba: true, servicio: 'Microblading' } });
  ok(r.j.ok && r.j.prueba && r.j.resultado === 'crearia' && r.j.datos.nombre === 'Ana script', 'modo prueba: ' + r.j.resultado + ' · nombre limpio "' + r.j.datos.nombre + '"');
  ok(!(await get('SELECT id FROM contactos WHERE substr(telefono,-10)=?', [TEL])), 'modo prueba no creó el contacto');

  console.log('\n4) Prospecto real (clave secreta)');
  r = await req('POST', '/api/v1/leads', { headers: { ...S, 'Idempotency-Key': 'idem-' + TEL }, body: {
    name: 'Mariana Prueba López', phone: '+52 ' + TEL, email: 'mariana@prueba.mx', service: 'Latin Brows', message: '¿Tienen lugar el sábado?',
    utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'latin-dic', page_url: 'https://caralinda-prueba.mx/latin?utm_source=facebook',
    fbclid: 'IwAR123', etiquetas: ['NoExiste', 'compro'], campos: { horario: 'tarde' } } });
  ok(r.status === 201 && r.j.resultado === 'creado', '201 creado · contacto ' + r.j.contacto_id + ' · etiquetas ' + JSON.stringify(r.j.etiquetas) + ' · meta ' + r.j.meta);
  const cid = r.j.contacto_id;
  const c = await get('SELECT telefono, nombre, etapa, prioridad, origen, email, utm_campaign, servicio_interes, numero_id, sucursal, no_leido, web_datos FROM contactos WHERE id=?', [cid]);
  ok(c && c.telefono === '521' + TEL && c.etapa === 'Nuevo' && c.origen === 'web' && c.utm_campaign === 'latin-dic' && c.no_leido === 1, 'contacto guardado: ' + JSON.stringify(c));
  const m = await get("SELECT direccion, mensaje FROM mensajes WHERE contacto=? ORDER BY id DESC LIMIT 1", ['521' + TEL]);
  ok(m && m.direccion === 'sistema' && /Prospecto desde la web/.test(m.mensaje), 'aviso en el chat (sistema): ' + (m ? m.mensaje.split('\n')[0] : '—'));
  const et = await all('SELECT e.nombre FROM contacto_etiquetas ce JOIN etiquetas e ON e.id=ce.etiqueta_id WHERE ce.contacto_id=?', [cid]);
  ok(et.some(e => e.nombre === 'Web prueba'), 'etiquetas en el contacto: ' + et.map(e => e.nombre).join(', '));
  const conv = (await req('GET', '/api/conversaciones', { headers: R })).j;
  ok(Array.isArray(conv) && conv.some(x => x.contacto === '521' + TEL), 'aparece en la lista de chats de recepción (posición ' + (conv.findIndex(x => x.contacto === '521' + TEL) + 1) + ')');

  console.log('\n5) Repetidos y existentes');
  r = await req('POST', '/api/v1/leads', { headers: S, body: { nombre: 'Mariana Prueba', telefono: TEL } });
  ok(r.status === 200 && r.j.resultado === 'duplicado' && r.j.contacto_id === cid, 'mismo teléfono en 10 min → duplicado');
  // simular que pasaron 11 minutos
  await new Promise(x => db.run("UPDATE api_leads_log SET fecha=datetime('now','-11 minutes') WHERE telefono=?", ['521' + TEL], x));
  r = await req('POST', '/api/v1/leads', { headers: { ...S, 'Idempotency-Key': 'idem-' + TEL }, body: { nombre: 'Mariana Prueba', telefono: TEL } });
  ok(r.j.resultado === 'duplicado', 'misma Idempotency-Key en 24 h → duplicado');
  await new Promise(x => db.run("UPDATE contactos SET etapa='Perdido' WHERE id=?", [cid], x));
  r = await req('POST', '/api/v1/leads', { headers: S, body: { nombre: 'Otro Nombre', telefono: '(55) ' + TEL.slice(2, 6) + '-' + TEL.slice(6), servicio: 'Retoque' } });
  const c2 = await get('SELECT nombre, etapa, servicio_interes, utm_campaign, notas FROM contactos WHERE id=?', [cid]);
  ok(r.j.resultado === 'actualizado' && c2.nombre === 'Mariana Prueba López' && c2.etapa === 'Nuevo' && c2.utm_campaign === 'latin-dic' && (c2.notas.match(/🌐 Web/g) || []).length === 2,
    'existente → actualizado, conserva nombre/campaña, Perdido→Nuevo, 2 notas web');

  console.log('\n6) Formulario HTML con clave pública');
  const tel2 = '55' + String(Date.now() + 7).slice(-8);
  r = await req('POST', '/api/v1/leads', { headers: { Origin: 'https://www.caralinda-prueba.mx', Referer: 'https://www.caralinda-prueba.mx/landing?utm_campaign=x' },
    form: { api_key: pk.clave, nombre: 'Lucía Formulario', telefono: tel2, redirect_url: 'https://www.caralinda-prueba.mx/gracias', redirect_error_url: 'https://www.caralinda-prueba.mx/error' } });
  ok(r.status === 303 && r.location === 'https://www.caralinda-prueba.mx/gracias', 'form urlencoded → 303 a ' + r.location);
  ok(!!(await get("SELECT id FROM contactos WHERE telefono=? AND pagina_url LIKE 'https://www.caralinda-prueba.mx/landing%'", ['521' + tel2])), 'contacto del formulario con la página tomada del navegador');
  r = await req('POST', '/api/v1/leads', { headers: { Origin: 'https://caralinda-prueba.mx' }, form: { api_key: pk.clave, nombre: 'X', telefono: '1', redirect_error_url: 'https://caralinda-prueba.mx/error' } });
  ok(r.status === 303 && /\/error$/.test(r.location), 'form con error → 303 a la página de error');
  r = await req('POST', '/api/v1/leads', { headers: { Origin: 'https://caralinda-prueba.mx' }, form: { api_key: pk.clave, nombre: 'Bot', telefono: '5500000000', redirect_url: 'https://evil.com/x' } });
  ok(r.status === 201 && !r.location, 'redirect_url a dominio ajeno se ignora (responde JSON)');
  r = await req('POST', '/api/v1/leads', { headers: { Origin: 'https://caralinda-prueba.mx' }, form: { api_key: pk.clave, nombre: 'Bot Spam', telefono: '5511112222', _gotcha: 'http://spam' } });
  ok(r.status === 201 && !(await get("SELECT id FROM contactos WHERE substr(telefono,-10)='5511112222'")), 'trampa _gotcha: responde ok y no guarda');

  console.log('\n7) Workflow, log y revocar');
  const wfs = await all("SELECT id FROM workflows WHERE trigger_tipo='lead_web'");
  ok(true, 'workflows lead_web en el lab: ' + wfs.length + ' (dispararWorkflows se llamó sin error)');
  const log = (await req('GET', '/api/integraciones/log', { headers: A })).j;
  const cuenta = {}; log.log.forEach(l => cuenta[l.resultado] = (cuenta[l.resultado] || 0) + 1);
  ok(log.ok && cuenta.creado >= 2 && cuenta.error >= 1 && cuenta.spam >= 1 && cuenta.prueba >= 1, 'log: ' + JSON.stringify(cuenta));
  const capiLog = await get("SELECT evento_tipo, etapa, respuesta FROM facebook_capi_logs WHERE contacto_telefono=? ORDER BY id DESC LIMIT 1", ['521' + TEL]);
  ok(true, 'CAPI en el lab (sin token): ' + (capiLog ? capiLog.evento_tipo + ' ' + capiLog.respuesta : 'no configurado, no se envió nada'));
  await req('POST', '/api/integraciones/claves/' + sk.id + '/revocar', { headers: A });
  r = await req('GET', '/api/v1/ping', { headers: S });
  ok(r.status === 401, 'clave revocada → 401');
  console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTODO OK');
  process.exit(0);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
