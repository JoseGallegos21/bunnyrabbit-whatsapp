// Prueba de punta a punta del parche v1.15.0 en el LABORATORIO (localhost:3001). Datos ficticios.
const fs = require('fs'), jwt = require('jsonwebtoken'), sqlite3 = require('sqlite3');
const db = new sqlite3.Database('/root/bunnyrabbit-staging/whatsapp.db');
const all = (q, p) => new Promise((r, j) => db.all(q, p || [], (e, x) => e ? j(e) : r(x)));
const sec = ((fs.readFileSync('/root/bunnyrabbit-staging/.env', 'utf8').match(/^JWT_SECRET=(.*)$/m) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
const NUM = '113038055214763', SUC = 'Caralinda San Rafael';
const tok = u => jwt.sign(u, sec, { expiresIn: '15m' });
const call = async (t, method, path, body) => {
  const r = await fetch('http://localhost:3001' + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let j; try { j = await r.json(); } catch (e) { j = { raw: r.status }; } return { status: r.status, ...j };
};
const ok = (c, m) => console.log((c ? '  ✓ ' : '  ✗ FALLA ') + m);
(async () => {
  const us = await all("SELECT id, nombre, rol, sucursal, numero_id FROM usuarios WHERE (numero_id=? OR sucursal=?) AND rol IN ('tecnica','recepcionista','supervisor')", [NUM, SUC]);
  console.log('usuarios:', us.map(u => u.id + ':' + u.rol + ':' + u.nombre).join(' | '));
  const rec = us.find(u => u.rol === 'recepcionista'), tec = us.find(u => u.rol === 'tecnica');
  const sup = (await all("SELECT id, nombre, rol, sucursal FROM usuarios WHERE rol='supervisor' LIMIT 1"))[0];
  const R = tok({ id: rec.id, rol: 'recepcionista', numero_id: NUM, sucursal: SUC, nombre: rec.nombre });
  const T = tok({ id: tec.id, rol: 'tecnica', numero_id: NUM, sucursal: SUC, nombre: tec.nombre });
  const S = tok({ id: sup ? sup.id : 999, rol: 'supervisor', sucursal: SUC, nombre: sup ? sup.nombre : 'Gerente Prueba' });
  const hoy = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);

  console.log('\n1) Recepcionista registra servicio de una técnica');
  const col = await call(R, 'GET', '/api/corte/colaboradores');
  ok(col.ok && col.colaboradores.length, 'lista de colaboradoras: ' + (col.colaboradores || []).map(c => c.nombre.split(' ')[0] + '(' + c.rol + ')').join(', '));
  const sv = await call(R, 'POST', '/api/servicios', { tecnica_id: tec.id, fecha: hoy, cliente: 'Clienta Demo Uno', tipo_servicio: 'Micropigmentación', servicio: 'Latin Brows', precio: 1800, pago_efectivo: 1000, pago_tarjeta: 800, pigmento: 'light chocolat / Chocolat', cartuchos: '1 Punta # 1 y 1 Punta # 3' });
  ok(sv.ok && sv.comision > 0, 'servicio creado #' + sv.id + ' comisión ' + sv.comision);
  const fut = await call(R, 'POST', '/api/servicios', { tecnica_id: tec.id, fecha: '2030-01-01', servicio: 'X', precio: 10, pago_efectivo: 10 });
  ok(fut.status === 400, 'fecha futura rechazada: ' + fut.error);
  const ajena = await call(R, 'POST', '/api/servicios', { tecnica_id: 1, servicio: 'X', precio: 10, pago_efectivo: 10 });
  ok(ajena.status === 403 || ajena.status === 400, 'técnica de otra sucursal rechazada: ' + ajena.error);

  console.log('\n2) Recepcionista anula con motivo');
  const an = await call(R, 'POST', '/api/servicios/' + sv.id + '/anular', { motivo: 'Prueba: se registró doble' });
  ok(an.ok && an.anulados === 1, 'anulado');

  console.log('\n3) Técnica palomea Vino con pigmento, luego corrige bajando el precio, luego No vino');
  const ev = 'test-v115-' + Date.now();
  const v1 = await call(T, 'POST', '/api/asistencias', { event_id: ev, fecha: hoy, cliente: 'Clienta Demo Dos', estado: 'asistio', tipo_servicio: 'Micropigmentación', servicio: 'Microshading', precio: 1550, pago_efectivo: 1550, pigmento: 'Taupe', cartuchos: '2 puntas #3' });
  ok(v1.ok && v1.servicio && v1.servicio.creado, 'Vino con cobro');
  const v2 = await call(T, 'POST', '/api/asistencias', { event_id: ev, fecha: hoy, cliente: 'Clienta Demo Dos', estado: 'asistio', tipo_servicio: 'Micropigmentación', servicio: 'Microshading', precio: 1550, pago_tarjeta: 1550, pigmento: 'Taupe', cartuchos: '2 puntas #3' });
  ok(v2.ok && v2.servicio && v2.servicio.actualizado, 'corrige: pasa de efectivo a tarjeta');
  const fila = (await all('SELECT pigmento, cartuchos FROM servicios WHERE event_id=?', [ev]))[0];
  ok(fila && fila.pigmento === 'Taupe' && fila.cartuchos === '2 puntas #3', 'pigmento y cartuchos guardados: ' + JSON.stringify(fila));
  const v3 = await call(T, 'POST', '/api/asistencias', { event_id: ev, fecha: hoy, cliente: 'Clienta Demo Dos', estado: 'no_asistio' });
  ok(v3.ok, 'No vino (anula el servicio)');

  console.log('\n4) Gasto y borrado; pago y borrado; cierre con faltante');
  const eg = await call(R, 'POST', '/api/corte/egresos', { concepto: 'Prueba garrafón', cantidad: 45, tipo: 'Efectivo', fecha: hoy });
  ok(eg.ok, 'gasto'); ok((await call(R, 'POST', '/api/corte/egresos/' + eg.id + '/borrar')).borrados === 1, 'gasto borrado');
  const dia = await call(R, 'GET', '/api/corte/dia?fecha=' + hoy);
  const ci = await call(R, 'POST', '/api/corte/cerrar', { fecha: hoy, efectivo_contado: Math.max(0, (dia.totales ? dia.totales.efectivo_neto : 0) - 100), notas: 'Prueba faltante' });
  ok(ci.ok && ci.diferencia < 0, 'cierre con faltante ' + ci.diferencia);

  console.log('\n5) Gerente: bitácora');
  const au = await call(S, 'GET', '/api/corte/auditoria?desde=' + hoy + '&hasta=' + hoy);
  ok(au.ok, 'auditoría cargada: ' + (au.filas || []).length + ' fila(s) · kpis ' + JSON.stringify(au.kpis) + ' · integridad ' + JSON.stringify(au.integridad));
  (au.filas || []).slice(0, 12).forEach(f => console.log('     [' + f.riesgo + '] ' + f.usuario_nombre.split(' ')[0] + ' · ' + f.entidad + '/' + f.accion + ' · ' + f.resumen));
  const recA = await call(R, 'GET', '/api/corte/auditoria');
  ok(recA.status === 403, 'la recepcionista NO puede ver la bitácora (' + recA.status + ')');

  console.log('\n6) Detección de alteraciones (en el lab, y se revierte)');
  const ult = (await all('SELECT id, resumen FROM corte_auditoria ORDER BY id DESC LIMIT 1'))[0];
  await new Promise(r => db.run('UPDATE corte_auditoria SET resumen=? WHERE id=?', ['alterado a mano', ult.id], r));
  const au2 = await call(S, 'GET', '/api/corte/auditoria?desde=' + hoy + '&hasta=' + hoy);
  ok(au2.integridad && !au2.integridad.integra, 'detecta la fila alterada: ' + JSON.stringify(au2.integridad));
  await new Promise(r => db.run('UPDATE corte_auditoria SET resumen=? WHERE id=?', [ult.resumen, ult.id], r));
  const au3 = await call(S, 'GET', '/api/corte/auditoria?desde=' + hoy + '&hasta=' + hoy);
  ok(au3.integridad && au3.integridad.integra, 'revertido: íntegra otra vez');

  console.log('\n7) Material de la semana 12-18 oct (datos reales importados)');
  const se = await call(R, 'GET', '/api/corte/semana?desde=2026-10-12&hasta=2026-10-18');
  ok(se.ok && se.material, 'pigmentos: ' + se.material.pigmentos.slice(0, 6).map(p => p.nombre + ' ' + p.n).join(', ') + ' · puntas: ' + se.material.puntas.map(p => p.nombre + ' ' + p.n).join(', ') + ' · sin dato ' + se.material.servicios_sin_dato);

  console.log('\n8) Comparar con el Excel real (solo lectura)');
  for (const [a, b] of [['2026-10-12', '2026-10-18'], ['2026-10-19', '2026-10-25'], ['2026-10-26', '2026-11-01']]) {
    const cp = await call(R, 'GET', `/api/corte/comparar?desde=${a}&hasta=${b}`);
    if (!cp.ok) { ok(false, a + ': ' + cp.error); continue; }
    console.log(`  ${a}: app ${cp.totales.app.servicios} serv $${cp.totales.app.total} | excel ${cp.totales.excel.servicios} serv $${cp.totales.excel.total} | iguales ${cp.coinciden} | dif ${cp.diferencias.length} | solo app ${cp.solo_app.length} | solo excel ${cp.solo_excel.length}`);
  }
  const ex = await call(R, 'GET', '/api/corte/excel-estado');
  ok(ex.ok && ex.escribe && ex.escribe.servicios === false, 'Excel: servicios no se escriben · ' + JSON.stringify(ex.escribe) + ' pendientes ' + ex.pendiente);
  process.exit(0);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
