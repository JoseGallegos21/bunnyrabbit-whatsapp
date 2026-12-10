const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
require('dotenv').config();


const multer = require('multer');
const path = require('path');

const app = express();
app.use(cors());
// Guardar el cuerpo crudo: la firma de Meta se calcula sobre los bytes exactos
// recibidos, no sobre el JSON reserializado.
// limit alto: los webhooks de sincronizacion de coexistencia (history) traen
// muchos mensajes y superan el limite por defecto de Express (100kb) -> se
// rechazaban con 413 y no llegaba el historial.
app.use(express.json({ limit: '25mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

// Los bots que escanean la URL publica mandan JSON malformado o peticiones sin
// cuerpo. Sin esto, body-parser lanza y deja un stack trace en los logs por cada
// basura. Se responde 400 limpio y no se ensucia el log.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON inválido' });
  }
  next(err);
});
// Que req.body sea SIEMPRE un objeto: asi un POST vacio no rompe los handlers
// que hacen const { x } = req.body.
app.use((req, res, next) => { if (req.body == null) req.body = {}; next(); });
app.use(require('express').static('public'));

// Extension anclada (antes /jpeg|jpg.../ dejaba pasar .gifx, .pngx, etc.)
const EXT_IMG = /^\.(jpe?g|png|gif|webp)$/;
// Nombre unico: Date.now solo colisiona si suben 2 en el mismo ms; agregamos aleatorio
const nombreArchivo = (prefijo, file) => prefijo + Date.now() + '_' + Math.floor(Math.random() * 1e6) + path.extname(file.originalname).toLowerCase();
const multerStorage = multer.diskStorage({
  destination: function(req, file, cb){ cb(null, './public/uploads/'); },
  filename: function(req, file, cb){ cb(null, nombreArchivo('img_', file)); }
});
const upload = multer({
  storage: multerStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: function(req, file, cb){
    cb(null, EXT_IMG.test(path.extname(file.originalname).toLowerCase()));
  }
});


// Acuerdos 2025 (HRD): tabulador de bonos semanales para encargados [venta_min, venta_max, bono] y grupo de cada sucursal.
const TAB_BONOS_2025 = {
  1: [[30000,35000,1000],[35000,40000,1250],[40000,45000,2000],[45000,50000,2250],[50000,55000,3000],[55000,60000,3250],[60000,65000,4000],[65000,70000,4250],[70000,75000,5000]],
  2: [[25000,30000,1000],[30000,35000,1250],[35000,40000,2000],[40000,45000,2250],[45000,50000,3000],[50000,55000,3250],[55000,60000,4000],[60000,65000,4250],[65000,70000,5000]]
};
const GRUPOS_SUCURSAL_2025 = {
  1: ['Caralinda Insurgentes', 'Caralinda Roma', 'Caralinda Satélite', 'Caralinda La Joya', 'Caralinda San Rafael', 'Caralinda Valle',
      'HV Polanco', 'HV Sinaloa', 'HV Av. Toluca', 'Renuevat Satélite', 'Renuevat Roma', 'Simoné Real Coyoacán'],
  2: ['Caralinda Cafetales', 'Caralinda Mario Colín', 'Caralinda Lindavista', 'Caralinda Coyoacán', 'Simoné La Virgen', 'Simoné Xola']
};
const db = new sqlite3.Database('./whatsapp.db');

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS usuarios (id INTEGER PRIMARY KEY, nombre TEXT, email TEXT UNIQUE, password TEXT, numero_id TEXT, sucursal TEXT, rol TEXT DEFAULT 'recepcionista', telefono TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS mensajes (id INTEGER PRIMARY KEY, numero_id TEXT, contacto TEXT, mensaje TEXT, direccion TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, leido INTEGER DEFAULT 0, origen TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS numeros (id INTEGER PRIMARY KEY, nombre TEXT, sucursal TEXT, phone_number_id TEXT UNIQUE, token TEXT, waba_id TEXT, pixel_id TEXT, capi_token TEXT, capi_version TEXT DEFAULT 'v21.0', capi_test_code TEXT, capi_activo INTEGER DEFAULT 0, capi_triggers TEXT DEFAULT '[]')`);
  db.run(`CREATE TABLE IF NOT EXISTS contactos (id INTEGER PRIMARY KEY, telefono TEXT UNIQUE, nombre TEXT, notas TEXT, etapa TEXT DEFAULT 'Nuevo', prioridad TEXT DEFAULT 'Media', sucursal TEXT, numero_id TEXT, origen TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS etiquetas (id INTEGER PRIMARY KEY, nombre TEXT UNIQUE, color TEXT DEFAULT '#075e54', usuario_id INTEGER)`);
  db.run(`CREATE TABLE IF NOT EXISTS contacto_etiquetas (contacto_id INTEGER, etiqueta_id INTEGER, PRIMARY KEY (contacto_id, etiqueta_id))`);

  // Tablas adicionales que usa la app (antes no se creaban al arrancar)
  db.run(`CREATE TABLE IF NOT EXISTS plantillas (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT, categoria TEXT DEFAULT 'General', contenido TEXT, phone_number_id TEXT, estado_meta TEXT DEFAULT 'pendiente', meta_template_id TEXT, idioma TEXT DEFAULT 'es', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS difusiones (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT, mensaje TEXT, filtro_etapa TEXT, total INTEGER DEFAULT 0, enviados INTEGER DEFAULT 0, estado TEXT DEFAULT 'pendiente', phone_number_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  // Remarketing con aprobacion: la recepcionista crea una solicitud y el
  // supervisor la aprueba antes de enviar (con contenido, costo y # de contactos).
  db.run(`CREATE TABLE IF NOT EXISTS remarketing_solicitudes (id INTEGER PRIMARY KEY AUTOINCREMENT, solicitante_id INTEGER, solicitante_nombre TEXT, sucursal TEXT, numero_id TEXT, plantilla_id INTEGER, plantilla_nombre TEXT, plantilla_contenido TEXT, categoria TEXT, telefonos TEXT, total_contactos INTEGER, costo_usd REAL DEFAULT 0, costo_mxn REAL, estado TEXT DEFAULT 'pendiente', aprobador_id INTEGER, aprobador_nombre TEXT, motivo TEXT, difusion_id INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, resolved_at DATETIME)`);
  db.run(`CREATE TABLE IF NOT EXISTS citas (id INTEGER PRIMARY KEY AUTOINCREMENT, contacto_id INTEGER, tecnica_id INTEGER, recepcionista_id INTEGER, numero_id TEXT, sucursal TEXT, fecha TEXT, hora_inicio TEXT, hora_fin TEXT, servicio TEXT, notas TEXT, estado TEXT DEFAULT 'pendiente', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS sucursales (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT, direccion TEXT, phone_number_id TEXT, logo_url TEXT, activo INTEGER DEFAULT 1)`);
  db.run(`CREATE TABLE IF NOT EXISTS biblioteca_imagenes (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT, url TEXT, subido_por INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS respuestas_rapidas (id INTEGER PRIMARY KEY AUTOINCREMENT, usuario_id INTEGER, titulo TEXT, contenido TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS facebook_capi_config (id INTEGER PRIMARY KEY AUTOINCREMENT, pixel_id TEXT, access_token TEXT, test_event_code TEXT, api_version TEXT DEFAULT 'v21.0', triggers TEXT DEFAULT '[]', activo INTEGER DEFAULT 1, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS facebook_capi_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, contacto_nombre TEXT, contacto_telefono TEXT, evento_tipo TEXT, etapa TEXT, event_id TEXT, status_code INTEGER, respuesta TEXT, numero_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS google_calendar_config (id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT UNIQUE, calendar_id TEXT, access_token TEXT, refresh_token TEXT, activo INTEGER DEFAULT 1)`);
  // CPL: hoja de Google (una por sucursal) con las compras/citas que se cruzan al CRM.
  db.run(`CREATE TABLE IF NOT EXISTS cpl_config (id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT UNIQUE, sheet_id TEXT, pestana TEXT DEFAULT 'CL C. Rafa', activo INTEGER DEFAULT 1, ultima_sync DATETIME)`);
  // Asistencia por cita (palomeo Vino/No vino). Base del sistema de cortes del
  // recepcionista. event_id = id del evento de Google (o 'cita:<id>' para citas
  // nativas). monto/metodo_pago quedan listos para la fase de corte de caja.
  db.run(`CREATE TABLE IF NOT EXISTS asistencias (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE, sucursal TEXT, fecha TEXT, cliente TEXT, servicio TEXT, hora TEXT, estado TEXT, monto REAL, metodo_pago TEXT, tecnica_id INTEGER, marcado_por INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  // Confirmacion por dia de la tecnica: si esta enterada y va a acudir, o si no
  // puede (lo que genera una alerta para el gerente). Una fila por tecnica y dia.
  db.run(`CREATE TABLE IF NOT EXISTS confirmaciones_dia (id INTEGER PRIMARY KEY AUTOINCREMENT, usuario_id INTEGER, usuario_nombre TEXT, sucursal TEXT, fecha TEXT, estado TEXT, motivo TEXT, visto_gerente INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(usuario_id, fecha))`);

  // ===== SISTEMA DE CORTES (caja + nomina) =====
  // servicios: el registro de cada servicio realizado (reemplaza el Google Form).
  // Guarda el desglose de como pago la clienta y calcula la comision de la tecnica.
  db.run(`CREATE TABLE IF NOT EXISTS servicios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sucursal TEXT, numero_id TEXT, fecha DATETIME DEFAULT CURRENT_TIMESTAMP,
    tecnica_id INTEGER, tecnica_nombre TEXT,
    cliente TEXT, contacto_id INTEGER, telefono TEXT,
    tipo_servicio TEXT, servicio TEXT, precio REAL DEFAULT 0,
    pago_efectivo REAL DEFAULT 0, pago_tarjeta REAL DEFAULT 0, pago_transfer REAL DEFAULT 0, pago_anticipo REAL DEFAULT 0,
    af_tarjeta REAL DEFAULT 0, af_transfer REAL DEFAULT 0,
    propina_tarjeta REAL DEFAULT 0, propina_transfer REAL DEFAULT 0,
    pigmento TEXT, cartuchos TEXT, observaciones TEXT,
    comision REAL DEFAULT 0, comision_tasa REAL DEFAULT 0,
    anulado INTEGER DEFAULT 0, creado_por INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  // egresos: gastos para el corte de caja (efectivo/transferencia).
  db.run(`CREATE TABLE IF NOT EXISTS corte_egresos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT, numero_id TEXT, fecha DATETIME DEFAULT CURRENT_TIMESTAMP,
    concepto TEXT, cantidad REAL DEFAULT 0, tipo TEXT DEFAULT 'Efectivo',
    creado_por INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  // tasas de comision por tipo de servicio (sucursal NULL = aplica a todas).
  db.run(`CREATE TABLE IF NOT EXISTS corte_tasas (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT, tipo_servicio TEXT, tasa REAL DEFAULT 0, UNIQUE(sucursal, tipo_servicio))`);
  // tabla de bonos: venta semanal de la sucursal -> bono, por grupo.
  db.run(`CREATE TABLE IF NOT EXISTS corte_bonos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, grupo INTEGER DEFAULT 1, venta_min REAL, venta_max REAL, bono REAL)`);
  // a que grupo de bonos pertenece cada sucursal.
  db.run(`CREATE TABLE IF NOT EXISTS corte_sucursal_grupo (sucursal TEXT PRIMARY KEY, grupo INTEGER DEFAULT 1)`);
  // v1.19: historial de cambios de grupo (el gerente cambia una sucursal de grupo "desde la semana X"; las semanas anteriores no cambian).
  db.run(`CREATE TABLE IF NOT EXISTS corte_grupo_cambios (id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT, grupo_antes INTEGER, grupo INTEGER,
    desde TEXT, usuario_id INTEGER, usuario_nombre TEXT, creado TEXT DEFAULT CURRENT_TIMESTAMP)`);
  // ajustes de nomina por colaborador y periodo (retardos, multas, propinas, bonos, pre-pago, sueldo).
  db.run(`CREATE TABLE IF NOT EXISTS corte_ajustes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT, colaborador_id INTEGER, colaborador_nombre TEXT,
    periodo_inicio TEXT, periodo_fin TEXT,
    retardos REAL DEFAULT 0, multas REAL DEFAULT 0, propinas REAL DEFAULT 0,
    bono_semanal REAL DEFAULT 0, bono_mensual REAL DEFAULT 0, pre_pago REAL DEFAULT 0, sueldo REAL DEFAULT 0,
    notas TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(colaborador_id, periodo_inicio, periodo_fin))`);
  // cierre del corte de caja por dia y numero (lo hace la recepcionista).
  db.run(`CREATE TABLE IF NOT EXISTS corte_cierres (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT, numero_id TEXT, fecha TEXT,
    total_vendido REAL DEFAULT 0, efectivo_esperado REAL DEFAULT 0, efectivo_contado REAL DEFAULT 0, diferencia REAL DEFAULT 0,
    tarjeta REAL DEFAULT 0, transferencias REAL DEFAULT 0, egresos REAL DEFAULT 0, notas TEXT,
    cerrado_por INTEGER, cerrado_por_nombre TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(numero_id, fecha))`);
  // pagos hechos a colaboradores (comision, sueldo, bono...) -> "Pagado" / "Pendiente" de la nomina.
  db.run(`CREATE TABLE IF NOT EXISTS corte_pagos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sucursal TEXT, numero_id TEXT, fecha TEXT, colaborador_id INTEGER, colaborador_nombre TEXT,
    cantidad REAL DEFAULT 0, tipo TEXT, metodo TEXT DEFAULT 'Efectivo', notas TEXT, creado_por INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  // gastos fijos del periodo (como la hoja "Egresos Fijos"): materia prima, impulso, renta, corporativo.
  db.run(`CREATE TABLE IF NOT EXISTS corte_fijos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, numero_id TEXT, periodo_inicio TEXT, periodo_fin TEXT,
    materia_prima REAL DEFAULT 0, impulso REAL DEFAULT 0, renta REAL DEFAULT 0, corporativo REAL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(numero_id, periodo_inicio, periodo_fin))`);
  // hoja de Excel (Google Sheets) del corte por numero/sucursal: la app escribe ahi servicios, egresos y pagos.
  db.run(`CREATE TABLE IF NOT EXISTS corte_sheet_config (
    numero_id TEXT PRIMARY KEY, sucursal TEXT, sheet_id TEXT, activo INTEGER DEFAULT 1, ultima_sync DATETIME, ultimo_error TEXT)`);
  // Bitacora de cambios del sistema de cortes (para el gerente). Solo se inserta: no hay endpoint
  // para editar ni borrar. Cada fila guarda el hash de la anterior (cadena): si alguien altera o
  // borra una fila directo en la base, la verificacion lo detecta.
  db.run(`CREATE TABLE IF NOT EXISTS corte_auditoria (
    id INTEGER PRIMARY KEY AUTOINCREMENT, fecha TEXT, usuario_id INTEGER, usuario_nombre TEXT, rol TEXT,
    sucursal TEXT, numero_id TEXT, accion TEXT, entidad TEXT, entidad_id INTEGER, resumen TEXT,
    antes TEXT, despues TEXT, riesgo INTEGER DEFAULT 0, ip TEXT, hash_prev TEXT, hash TEXT)`);
  db.run('CREATE INDEX IF NOT EXISTS idx_corte_aud_suc ON corte_auditoria(sucursal, fecha)');
  setTimeout(seedCorteDefaults, 1500);

  // Tarifas de Meta por pais y categoria (USD por mensaje entregado).
  // Editables: Meta actualiza su tarifario y dejarlas fijas seria garantizar numeros viejos.
  db.run(`CREATE TABLE IF NOT EXISTS tarifas_meta (id INTEGER PRIMARY KEY AUTOINCREMENT, pais TEXT, categoria TEXT, precio_usd REAL, actualizado DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(pais, categoria))`);
  db.run(`CREATE TABLE IF NOT EXISTS configuracion (clave TEXT PRIMARY KEY, valor TEXT)`);

  // ===== WORKFLOWS =====
  // activo=0 por defecto: un workflow recien creado NO envia nada hasta que se
  // activa a proposito. Mandan mensajes reales y cuestan dinero.
  db.run(`CREATE TABLE IF NOT EXISTS workflows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT,
    activo INTEGER DEFAULT 0,
    trigger_tipo TEXT,
    trigger_config TEXT DEFAULT '{}',
    pasos TEXT DEFAULT '[]',
    sucursal TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  // Una inscripcion = un contacto recorriendo un workflow. proximo_en dice cuando
  // toca avanzarlo; el programador solo mira las que ya vencieron.
  db.run(`CREATE TABLE IF NOT EXISTS workflow_inscripciones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workflow_id INTEGER,
    contacto_id INTEGER,
    telefono TEXT,
    paso_actual INTEGER DEFAULT 0,
    estado TEXT DEFAULT 'activo',
    proximo_en DATETIME DEFAULT CURRENT_TIMESTAMP,
    motivo_salida TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_insc_pendientes ON workflow_inscripciones (estado, proximo_en)`);
  db.run(`CREATE TABLE IF NOT EXISTS workflow_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inscripcion_id INTEGER,
    workflow_id INTEGER,
    telefono TEXT,
    paso INTEGER,
    accion TEXT,
    resultado TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  // Semillas. Solo MARKETING trae precio: es el unico que pude verificar contra el
  // tarifario de Meta. Los demas quedan sin precio a proposito, para que se
  // configuren desde el panel en vez de inventar una cifra que salga mal en los reportes.
  db.run(`INSERT OR IGNORE INTO tarifas_meta (pais, categoria, precio_usd) VALUES ('MX','MARKETING',0.0305)`);
  db.run(`INSERT OR IGNORE INTO tarifas_meta (pais, categoria, precio_usd) VALUES ('MX','UTILITY',NULL)`);
  db.run(`INSERT OR IGNORE INTO tarifas_meta (pais, categoria, precio_usd) VALUES ('MX','AUTHENTICATION',NULL)`);
  db.run(`INSERT OR IGNORE INTO configuracion (clave, valor) VALUES ('tipo_cambio_usd_mxn','')`);

  // Auto-reparar columnas faltantes en bases creadas con esquemas antiguos (idempotente)
  const ensureColumns = (tabla, columnas) => {
    db.all(`PRAGMA table_info(${tabla})`, [], (err, cols) => {
      if (err || !cols) return;
      const existentes = cols.map(c => c.name);
      columnas.forEach(([col, tipo]) => {
        if (!existentes.includes(col)) {
          db.run(`ALTER TABLE ${tabla} ADD COLUMN ${col} ${tipo}`, [], () => {});
        }
      });
    });
  };
  ensureColumns('usuarios', [['telefono', 'TEXT'], ['foto_url', 'TEXT'], ['ultimo_visto', 'DATETIME']]);
  // nombre_asistente: para agendar a nombre de otra persona (ej. acompañante) desde el mismo chat.
  ensureColumns('citas', [['nombre_asistente', 'TEXT']]);
  ensureColumns('plantillas', [
    ['idioma', "TEXT DEFAULT 'es'"],
    ['botones', 'TEXT'],  // JSON con los textos de los botones de respuesta rapida
    ['header_type', 'TEXT'],   // TEXT | IMAGE (formato del encabezado en Meta)
    ['header_image', 'TEXT']   // URL publica de la imagen del encabezado (para reenviarla en cada envio)
  ]);
  ensureColumns('mensajes', [
    ['origen', 'TEXT'],
    ['tipo', 'TEXT'],            // texto | plantilla
    ['categoria', 'TEXT'],       // MARKETING | UTILITY | AUTHENTICATION
    ['facturable', 'INTEGER DEFAULT 0'],
    ['costo_usd', 'REAL DEFAULT 0'],
    ['media_id', 'TEXT'],        // id del archivo en Meta (para descargarlo bajo demanda)
    ['media_tipo', 'TEXT'],      // image | video | audio | document | sticker
    ['media_mime', 'TEXT']       // tipo MIME reportado por Meta
  ]);
  ensureColumns('difusiones', [
    ['plantilla_id', 'INTEGER'],
    ['categoria', 'TEXT'],
    ['fallidos', 'INTEGER DEFAULT 0'],
    ['costo_usd', 'REAL DEFAULT 0'],
    ['errores', 'TEXT']          // JSON con los errores agrupados, para que sean visibles
  ]);
  ensureColumns('contactos', [
    ['origen', 'TEXT'],
    ['anuncio_url', 'TEXT'],      // link del anuncio de origen (referral.source_url)
    ['anuncio_titulo', 'TEXT'],   // titular/texto del anuncio (referral.headline/body)
    ['anuncio_tipo', 'TEXT'],     // ad | post
    ['anuncio_imagen', 'TEXT'],   // imagen/thumbnail del anuncio (referral.image_url/thumbnail_url)
    ['anuncio_cuerpo', 'TEXT'],   // cuerpo/descripcion del anuncio (referral.body)
    ['etapa_desde', 'DATETIME'],  // cuando entro a la etapa actual (para enfriar leads sin avance)
    ['fijado', 'INTEGER DEFAULT 0'],     // chat fijado arriba
    ['favorito', 'INTEGER DEFAULT 0'],   // chat marcado como favorito
    ['archivado', 'INTEGER DEFAULT 0'],  // chat archivado (fuera de la lista principal)
    ['no_leido', 'INTEGER DEFAULT 0'],   // marcado manualmente como no leido
    ['compro', 'INTEGER DEFAULT 0'],     // 1 = aparece como COMPRÓ en el CPL (hoja)
    ['fecha_compra', 'DATETIME'],        // fecha de compra (del CPL) para remarketing por bloques
    ['servicio_compra', 'TEXT'],         // servicio comprado (del CPL)
    ['monto_compra', 'REAL'],            // monto de la compra (del CPL)
    // Prospectos que llegan por la API web (/api/v1/leads). Los UTM son del PRIMER contacto web.
    ['email', 'TEXT'],
    ['utm_source', 'TEXT'], ['utm_medium', 'TEXT'], ['utm_campaign', 'TEXT'], ['utm_content', 'TEXT'], ['utm_term', 'TEXT'],
    ['pagina_url', 'TEXT'],              // pagina donde se lleno el formulario
    ['servicio_interes', 'TEXT'],        // servicio que pidio en el formulario
    ['web_datos', 'TEXT'],               // JSON: fbc, fbp, gclid y campos extra del formulario
    ['ultimo_web_at', 'DATETIME']        // ultima vez que llego por la web
  ]);
  // ruta = posicion del contacto en el arbol del workflow (soporta ramas anidadas)
  ensureColumns('workflow_inscripciones', [
    ['ruta', 'TEXT'],
    ['mensaje_wamid', 'TEXT']   // id del mensaje que se espera, para detectar "no entregado"
  ]);
  ensureColumns('etiquetas', [['usuario_id', 'INTEGER']]);
  // Corte/nomina: sueldo base del colaborador y como se le paga.
  ensureColumns('usuarios', [
    ['sueldo_base', 'REAL DEFAULT 0'],          // sueldo fijo por periodo (ej. recepcionista)
    ['tipo_pago', "TEXT DEFAULT 'comision'"]     // comision | sueldo | mixto
  ]);
  // servicios creados desde el palomeo de la tecnica quedan ligados a la cita (event_id)
  ensureColumns('servicios', [['event_id', 'TEXT']]);
  // Sincronizacion con el Excel del corte: estado por registro (pendiente | enviando | ok | error | omitido)
  const colsSync = [['sheet_estado', "TEXT DEFAULT 'pendiente'"], ['sheet_range', 'TEXT'], ['sheet_error', 'TEXT']];
  ensureColumns('servicios', colsSync);
  ensureColumns('corte_egresos', [['anulado', 'INTEGER DEFAULT 0'], ...colsSync]);
  ensureColumns('corte_pagos', [['anulado', 'INTEGER DEFAULT 0'], ...colsSync]);
  ensureColumns('usuarios', [['nombre_corte', 'TEXT']]);
  ensureColumns('corte_ajustes', [['bono_auto', 'INTEGER DEFAULT 0']]);   // 1 = el bono semanal sigue la tabla de bonos (no se fijo a mano)   // nombre del colaborador tal como aparece en el Excel del corte
  // Que pestañas del Excel escribe la app. Todo apagado: servicios, gastos y pagos se quedan solo en
  // BunnyRabbit y se comparan contra el Excel (que se sigue llenando a mano) al final de la semana.
  // sheet_lectura_id = hoja para comparar (si es NULL se usa sheet_id).
  ensureColumns('corte_sheet_config', [['escribir_servicios', 'INTEGER DEFAULT 0'], ['escribir_egresos', 'INTEGER DEFAULT 0'],
    ['escribir_pagos', 'INTEGER DEFAULT 0'], ['sheet_lectura_id', 'TEXT']]);
  ensureColumns('numeros', [
    ['waba_id', 'TEXT'],
    ['pixel_id', 'TEXT'], ['capi_token', 'TEXT'], ['capi_version', "TEXT DEFAULT 'v21.0'"],
    ['capi_test_code', 'TEXT'], ['capi_activo', 'INTEGER DEFAULT 0'], ['capi_triggers', "TEXT DEFAULT '[]'"],
    // Coexistencia (el numero sigue en la app del celular Y en la plataforma)
    ['es_coexistencia', 'INTEGER DEFAULT 0'],   // 1 = conectado por Embedded Signup en modo coexistencia
    ['sync_estado', 'TEXT'],                    // pendiente | sincronizando | listo | error
    ['sync_progreso', 'INTEGER DEFAULT 0']      // 0-100, avance de la sincronizacion de historial
  ]);
  // Remarketing: soportar tambien enviar un WORKFLOW (no solo una plantilla)
  ensureColumns('remarketing_solicitudes', [
    ['tipo', "TEXT DEFAULT 'plantilla'"],   // plantilla | workflow
    ['workflow_id', 'INTEGER'],
    ['workflow_nombre', 'TEXT']
  ]);
  // Al reiniciar, una difusion que quedo 'enviando' ya no se reanuda (el envio
  // corre en segundo plano y se corta con el reinicio). La marcamos 'interrumpida'
  // para que no aparezca eternamente "en progreso".
  db.run("UPDATE difusiones SET estado='interrumpida' WHERE estado='enviando'");
});

// ==================== SISTEMA DE CORTES (helpers) ====================
// Siembra las tasas de comision y la tabla de bonos (de la hoja "Sistema Cara
// San Rafael 2.0") solo si estan vacias. Todo editable luego desde Admin.
function seedCorteDefaults() {
  db.get('SELECT COUNT(*) n FROM corte_tasas', (e, r) => {
    if (!e && r && r.n === 0) {
      [['Micropigmentación', 0.255], ['Pestañas', 0.2975]].forEach(t =>
        db.run('INSERT OR IGNORE INTO corte_tasas (sucursal, tipo_servicio, tasa) VALUES (NULL,?,?)', t));
      console.log('[CORTE] tasas de comision sembradas');
    }
  });
  // La tabla de bonos se siembra abajo con TAB_BONOS_2025 (solo lo que falte). Antes habia aqui una siembra
  // "si esta vacia" que, en una base nueva, corria despues y duplicaba los 18 niveles.
  db.run("INSERT OR IGNORE INTO corte_sucursal_grupo (sucursal, grupo) VALUES ('Caralinda San Rafael', 1)");
  // v1.18: tabulador completo de "Bonos Semanales para Encargados" y grupo de cada sucursal (Acuerdos 2025, vigente desde 3 feb 2025).
  // Solo agrega lo que falte (no pisa montos ni grupos que alguien ya haya cambiado).
  [1, 2].forEach(g => TAB_BONOS_2025[g].forEach(([min, max, bono]) =>
    db.run('INSERT INTO corte_bonos (grupo, venta_min, venta_max, bono) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM corte_bonos WHERE grupo=? AND venta_min=?)', [g, min, max, bono, g, min])));
  Object.entries(GRUPOS_SUCURSAL_2025).forEach(([g, lista]) => lista.forEach(suc =>
    db.run('INSERT OR IGNORE INTO corte_sucursal_grupo (sucursal, grupo) VALUES (?, ?)', [suc, Number(g)])));
  // Productos que no pagan comision (como en el Excel: la pomada sale con $0)
  db.run("INSERT INTO corte_tasas (sucursal, tipo_servicio, tasa) SELECT NULL, 'servicio:pomada', 0 WHERE NOT EXISTS (SELECT 1 FROM corte_tasas WHERE tipo_servicio='servicio:pomada')");
  // v1.22: ventas extra del cobro (pomadas y otros productos) van como tipo "Producto", sin comision
  db.run("INSERT INTO corte_tasas (sucursal, tipo_servicio, tasa) SELECT NULL, 'Producto', 0 WHERE NOT EXISTS (SELECT 1 FROM corte_tasas WHERE tipo_servicio='Producto' AND sucursal IS NULL)");
  // Remocion en San Rafael: 50% para la tecnica (pedido 1-dic-2026). Aplica a "Remoción", "Remoción láser", etc.
  db.run("INSERT OR IGNORE INTO corte_tasas (sucursal, tipo_servicio, tasa) VALUES ('Caralinda San Rafael', 'servicio:remocion', 0.5)");
}

function _normServicio(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim(); }
// Tasa de comision: primero una regla para ese servicio en especifico ("servicio:pomada"),
// si no, la del tipo de servicio; prefiere la de la sucursal sobre la global.
// Comision de un servicio: precio x tasa redondeado a centavos (el Excel guarda cada comision ya redondeada,
// p. ej. 1565 x 25.5% = 399.075 -> 399.08). El 1e-9 evita que 399.0749999 por punto flotante baje a 399.07.
function comisionServicio(precio, tasa) { return Math.round((nz(precio) * nz(tasa) + 1e-9) * 100) / 100; }
// Una regla "servicio:remocion" tambien aplica a los servicios que EMPIEZAN asi ("Remoción láser", "Remoción de ceja").
function tasaComision(tipoServicio, sucursal, servicio) {
  const ns = servicio ? _normServicio(servicio) : '';
  return new Promise(resolve => {
    db.all('SELECT tipo_servicio, tasa, sucursal FROM corte_tasas WHERE (sucursal=? OR sucursal IS NULL)', [sucursal || null], (e, rows) => {
      rows = rows || [];
      const deSuc = (a, b) => (a.sucursal ? 0 : 1) - (b.sucursal ? 0 : 1);
      const reglaServ = r => String(r.tipo_servicio || '').startsWith('servicio:') ? String(r.tipo_servicio).slice(9) : null;
      const exacta = rows.filter(r => ns && reglaServ(r) === ns).sort(deSuc);
      const prefijo = rows.filter(r => { const k = reglaServ(r); return ns && k && ns.startsWith(k + ' '); })
        .sort((a, b) => (b.tipo_servicio.length - a.tipo_servicio.length) || deSuc(a, b));
      const tipo = rows.filter(r => r.tipo_servicio === (tipoServicio || '')).sort(deSuc);
      const r = exacta[0] || prefijo[0] || tipo[0];
      resolve(r ? Number(r.tasa) : 0);
    });
  });
}
// Nombre normalizado para reconocer a una colaboradora aunque este en otra sucursal o venga del Excel
// ("Belem Ramírez A" = "belem ramirez a").
// Nombre de sucursal comparable: sin acentos/mayúsculas, "CL" = Caralinda, "Avenida" = "Av", sin "Studio"/"del"/"de".
function _normSucursal(s) {
  return _normNombre(s).replace(/^cl /, 'caralinda ').replace(/\bavenida\b/g, 'av').replace(/\b(studio|del|de|la sucursal)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function _normNombre(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(); }
// Bono semanal de la sucursal segun su venta (pestaña "Bonos" del Excel: grupo de la sucursal + rango de venta).
// Grupo de bonos de la sucursal; con `semana` (lunes AAAA-MM-DD) devuelve el que tenia ESA semana (respeta el historial de cambios).
async function grupoDeSucursal(sucursal, semana) {
  const g1 = (sql, p) => new Promise(r => db.get(sql, p, (e, x) => r(x || null)));
  const ns = _normSucursal(sucursal);
  let gr = await g1('SELECT grupo FROM corte_sucursal_grupo WHERE sucursal=?', [sucursal]);
  if (!gr) {   // el nombre en la app puede variar ("CL Valle", "Caralinda Studio Valle"…): se compara normalizado
    const todas = await new Promise(r => db.all('SELECT sucursal, grupo FROM corte_sucursal_grupo', [], (e, x) => r(x || [])));
    gr = todas.find(x => _normSucursal(x.sucursal) === ns) || null;
  }
  let grupo = gr ? gr.grupo : 1;   // sin grupo asignado: grupo 1 (como hasta ahora)
  if (semana) {   // si hubo un cambio que empieza DESPUES de esa semana, esa semana usaba el grupo de antes del primero de ellos
    const cambios = await new Promise(r => db.all('SELECT sucursal, grupo_antes, desde FROM corte_grupo_cambios WHERE date(desde) > date(?) ORDER BY date(desde), id', [semana], (e, x) => r(x || [])));
    const prim = cambios.find(c => _normSucursal(c.sucursal) === ns);
    if (prim) grupo = prim.grupo_antes || 1;
  }
  return grupo;
}
async function bonoDeSucursal(sucursal, venta, semana) {
  const g1 = (sql, p) => new Promise(r => db.get(sql, p, (e, x) => r(x || null)));
  const grupo = await grupoDeSucursal(sucursal, semana);
  const br = await g1('SELECT bono FROM corte_bonos WHERE grupo=? AND venta_min<=? ORDER BY venta_min DESC LIMIT 1', [grupo, venta]);
  const sig = await g1('SELECT venta_min, bono FROM corte_bonos WHERE grupo=? AND venta_min>? ORDER BY venta_min LIMIT 1', [grupo, venta]);
  return { grupo, bono: br ? nz(br.bono) : 0, siguiente: sig ? { venta_min: nz(sig.venta_min), bono: nz(sig.bono), faltan: Math.round((nz(sig.venta_min) - nz(venta)) * 100) / 100 } : null };
}
// Efectivo que queda en caja en el periodo: efectivo cobrado - gastos en efectivo - pagos en efectivo.
async function efectivoEnCaja(numero_id, desde, hasta) {
  const g1 = (sql, p) => new Promise(r => db.get(sql, p, (e, x) => r(x || {})));
  const a = await g1('SELECT COALESCE(SUM(pago_efectivo),0) v FROM servicios WHERE anulado=0 AND numero_id=? AND date(fecha) BETWEEN date(?) AND date(?)', [numero_id, desde, hasta]);
  const b = await g1("SELECT COALESCE(SUM(cantidad),0) v FROM corte_egresos WHERE numero_id=? AND COALESCE(anulado,0)=0 AND COALESCE(tipo,'Efectivo')='Efectivo' AND date(fecha) BETWEEN date(?) AND date(?)", [numero_id, desde, hasta]);
  const c = await g1("SELECT COALESCE(SUM(cantidad),0) v FROM corte_pagos WHERE numero_id=? AND COALESCE(anulado,0)=0 AND COALESCE(tipo,'Pagado')='Pagado' AND COALESCE(metodo,'Efectivo')='Efectivo' AND date(fecha) BETWEEN date(?) AND date(?)", [numero_id, desde, hasta]);
  return Math.round((nz(a.v) - nz(b.v) - nz(c.v)) * 100) / 100;
}
// Lunes a domingo de la semana de una fecha (AAAA-MM-DD)
function semanaDe(fecha) {
  const d = new Date(String(fecha).slice(0, 10) + 'T12:00:00Z');
  const l = new Date(d); l.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  const dom = new Date(l); dom.setUTCDate(l.getUTCDate() + 6);
  return { desde: l.toISOString().slice(0, 10), hasta: dom.toISOString().slice(0, 10) };
}

// ==================== COSTOS DE META ====================
// Modelo por mensaje desde el 1-jul-2025:
//   MARKETING          -> siempre se cobra
//   UTILITY / AUTH     -> gratis dentro de la ventana de servicio, se cobran fuera
//   texto y servicio   -> gratis (fuera de ventana Meta ni siquiera los permite)
// Documentacion: developers.facebook.com/documentation/business-messaging/whatsapp/pricing

function paisDeTelefono(tel) {
  const t = String(tel || '').replace(/\D/g, '');
  if (t.startsWith('52')) return 'MX';
  if (t.startsWith('1')) return 'US';
  return 'OTRO';
}

// Ventana de servicio: 24h desde el ultimo mensaje que envio el cliente
function ventanaAbierta(contacto) {
  return new Promise((resolve) => {
    db.get(`SELECT MAX(timestamp) t FROM mensajes WHERE contacto=? AND direccion='entrante'`, [contacto], (e, r) => {
      if (!r || !r.t) return resolve(false);
      const ultimo = new Date(String(r.t).replace(' ', 'T') + 'Z').getTime(); // SQLite guarda UTC
      resolve(!isNaN(ultimo) && (Date.now() - ultimo) < 24 * 3600 * 1000);
    });
  });
}

function tarifa(pais, categoria) {
  return new Promise((resolve) => {
    db.get('SELECT precio_usd FROM tarifas_meta WHERE pais=? AND categoria=?', [pais, categoria], (e, r) => {
      resolve(r && r.precio_usd != null ? r.precio_usd : null);
    });
  });
}

// Calcula si un envio se cobra y cuanto. Devuelve tarifa_configurada=false cuando
// no hay precio cargado, para no reportar 0 y hacer creer que fue gratis.
async function calcularCosto(telefono, categoria) {
  const cat = String(categoria || '').toUpperCase();
  const pais = paisDeTelefono(telefono);
  let facturable = false;
  if (cat === 'MARKETING') facturable = true;
  else if (cat === 'UTILITY' || cat === 'AUTHENTICATION') facturable = !(await ventanaAbierta(telefono));

  if (!facturable) return { facturable: 0, costo_usd: 0, pais, categoria: cat || null, tarifa_configurada: true };
  const precio = await tarifa(pais, cat);
  return {
    facturable: 1,
    costo_usd: precio != null ? precio : 0,
    pais,
    categoria: cat,
    tarifa_configurada: precio != null
  };
}

function configGet(clave) {
  return new Promise((resolve) => {
    db.get('SELECT valor FROM configuracion WHERE clave=?', [clave], (e, r) => resolve(r ? r.valor : null));
  });
}

// Arma los componentes de la plantilla rellenando sus variables {{1}}, {{2}}...
// Convencion: {{1}} = primer nombre del contacto. Las demas se rellenan con el
// nombre completo como valor por defecto seguro, porque Meta RECHAZA el envio si
// una variable va vacia. contacto = { nombre, telefono }.
function construirComponentesPlantilla(plantilla, contacto) {
  const comps = [];
  // Encabezado de imagen: Meta EXIGE reenviar la imagen en cada envio (no reutiliza
  // la muestra de la plantilla). Sin esto el mensaje sale sin foto o falla.
  if (plantilla && plantilla.header_type === 'IMAGE' && plantilla.header_image) {
    comps.push({ type: 'header', parameters: [{ type: 'image', image: { link: urlPublica(plantilla.header_image) } }] });
  }
  const texto = (plantilla && plantilla.contenido) || '';
  let max = 0;
  const re = /\{\{\s*(\d+)\s*\}\}/g;
  let m;
  while ((m = re.exec(texto)) !== null) max = Math.max(max, parseInt(m[1], 10));
  if (max > 0) {
    const nombre = (contacto && contacto.nombre) ? String(contacto.nombre).trim() : '';
    const primerNombre = nombre ? nombre.split(/\s+/)[0] : 'Hola';
    const parametros = [];
    for (let i = 1; i <= max; i++) {
      // {{1}} = primer nombre; el resto = nombre completo o un valor no vacio
      const valor = i === 1 ? primerNombre : (nombre || primerNombre);
      parametros.push({ type: 'text', text: valor });
    }
    comps.push({ type: 'body', parameters: parametros });
  }
  return comps;
}
// Convierte una ruta local /uploads/x en URL publica https absoluta (Meta exige
// que la imagen del encabezado sea un link accesible). Si ya es http(s), la deja igual.
function urlPublica(u) {
  const s = String(u || '');
  if (/^https?:\/\//i.test(s)) return s;
  const base = (process.env.PUBLIC_BASE_URL || 'https://bunnyrabbit.lat').replace(/\/+$/, '');
  return base + (s.startsWith('/') ? s : '/' + s);
}
// Lee los componentes que Meta devuelve y saca el encabezado: si es IMAGE, la URL
// publica viene en example.header_handle[0] (link scontent.whatsapp.net, reutilizable
// al enviar). Devuelve { header_type, header_image }.
function headerDeMeta(components) {
  const h = (components || []).find(c => c.type === 'HEADER');
  if (!h) return { header_type: null, header_image: null };
  if (h.format === 'IMAGE') {
    const hh = h.example && h.example.header_handle;
    const url = Array.isArray(hh) ? hh[0] : (typeof hh === 'string' ? hh : null);
    return { header_type: 'IMAGE', header_image: url || null };
  }
  if (h.format === 'TEXT') return { header_type: 'TEXT', header_image: null };
  return { header_type: h.format || null, header_image: null };
}

// Resuelve el número desde el que se envía.
// - recepcionista/técnica: siempre el suyo
// - admin/supervisor: el que indiquen, o el suyo, o el único configurado si solo hay uno
function resolverNumeroEnvio(req, numeroIdBody) {
  return new Promise((resolve) => {
    const mando = req.user.rol === 'supervisor' || req.user.rol === 'admin';
    const nid = mando ? (numeroIdBody || req.user.numero_id) : req.user.numero_id;
    if (nid) {
      db.get('SELECT * FROM numeros WHERE phone_number_id=?', [nid], (e, row) => resolve(row || null));
    } else if (mando) {
      db.all('SELECT * FROM numeros WHERE token IS NOT NULL AND token!=""', [], (e, rows) => {
        resolve(rows && rows.length === 1 ? rows[0] : null);
      });
    } else resolve(null);
  });
}

// Última vez que se vio a cada usuario (para el estado en línea del panel admin).
// Se actualiza aquí, pasivamente, en CADA petición autenticada — los demás roles NO
// cambian en nada. Con freno de 30s por usuario para no escribir de más en SQLite.
const _ultimoVistoCache = {};
function _tocarUltimoVisto(id) {
  if (!id) return;
  const ahora = Date.now();
  if (_ultimoVistoCache[id] && ahora - _ultimoVistoCache[id] < 30000) return;
  _ultimoVistoCache[id] = ahora;
  db.run('UPDATE usuarios SET ultimo_visto=CURRENT_TIMESTAMP WHERE id=?', [id], () => {});
}
const auth = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No autorizado' });
  try { req.user = jwt.verify(token, process.env.JWT_SECRET); _tocarUltimoVisto(req.user.id); next(); } catch { res.status(401).json({ error: 'Token inválido' }); }
};

app.post('/api/upload', auth, upload.single('imagen'), (req, res) => {
  if(!req.file) return res.status(400).json({ error: 'No se subio ningun archivo' });
  const url = 'https://bunnyrabbit.lat/uploads/' + req.file.filename;
  res.json({ ok: true, url: url });
});


// ===== BIBLIOTECA DE IMÁGENES =====
const uploadBiblioteca = multer({
  storage: multer.diskStorage({
    destination: function(req, file, cb){ cb(null, './public/uploads/'); },
    filename: function(req, file, cb){ cb(null, nombreArchivo('bib_', file)); }
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: function(req, file, cb){
    cb(null, EXT_IMG.test(path.extname(file.originalname).toLowerCase()));
  }
});

app.post('/api/biblioteca', auth, uploadBiblioteca.single('imagen'), (req, res) => {
  if(!req.file) return res.status(400).json({ error: 'No se subio imagen' });
  const url = 'https://bunnyrabbit.lat/uploads/' + req.file.filename;
  const nombre = req.body.nombre || req.file.originalname;
  db.run('INSERT INTO biblioteca_imagenes (nombre, url, subido_por) VALUES (?, ?, ?)',
    [nombre, url, req.user.id], function(err) {
      if(err) return res.status(500).json({ error: err.message });
      res.json({ ok: true, id: this.lastID, url: url });
    });
});

app.get('/api/biblioteca', auth, (req, res) => {
  db.all('SELECT b.*, u.nombre as subido_por_nombre FROM biblioteca_imagenes b LEFT JOIN usuarios u ON b.subido_por=u.id ORDER BY b.created_at DESC', [], (err, rows) => {
    res.json(rows || []);
  });
});

app.delete('/api/biblioteca/:id', auth, (req, res) => {
  db.run('DELETE FROM biblioteca_imagenes WHERE id=?', [req.params.id], (err) => {
    res.json({ ok: !err });
  });
});


// ===== CONTACTOS =====
app.get('/api/contactos', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id || null : req.user.numero_id;
  const cond = [], params = [];
  if (numero_id) { cond.push('numero_id=?'); params.push(numero_id); }
  if (req.query.incluir_formulario !== '1') cond.push("(origen IS NULL OR origen != 'formulario_ads')");
  const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
  db.all(`SELECT * FROM contactos ${where} ORDER BY nombre, telefono`, params, (err, rows) => res.json(rows || []));
});

app.put('/api/contactos/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), async (req, res) => {
  const { nombre, etapa, prioridad, notas } = req.body;
  db.get('SELECT etapa, telefono, numero_id, nombre as nombre_actual FROM contactos WHERE id=?', [req.params.id], (err, contactoAnterior) => {
    db.run('UPDATE contactos SET nombre=?, etapa=?, prioridad=?, notas=?, etapa_desde=CASE WHEN etapa!=? THEN CURRENT_TIMESTAMP ELSE etapa_desde END WHERE id=?',
      [nombre, etapa||'Nuevo', prioridad||'Media', notas||'', etapa||'Nuevo', req.params.id],
      async (err2) => {
        if (!err2 && contactoAnterior && etapa && etapa !== contactoAnterior.etapa) {
          // Disparador de workflows: cambio de etapa
          dispararWorkflows('etapa_cambio', { contacto_id: req.params.id, etapa });
          try {
            // Buscar triggers del numero del contacto
            const numeroId = contactoAnterior.numero_id;
            const numRow = await new Promise((resolve) => {
              db.get('SELECT capi_triggers, capi_activo, pixel_id FROM numeros WHERE phone_number_id=?', [numeroId], (e, row) => resolve(row));
            });
            let matched = false;
            if (numRow && numRow.capi_activo && numRow.pixel_id) {
              const triggers = JSON.parse(numRow.capi_triggers || '[]');
              const match = triggers.find(t => t.etapa === etapa && t.activo);
              if (match) {
                await sendCapiEvent(match.evento, {
                  nombre: nombre || contactoAnterior.nombre_actual,
                  telefono: contactoAnterior.telefono,
                  etapa: etapa,
                  numero_id: numeroId
                });
                matched = true;
              }
            }
            // Fallback a config global si no hay config por numero
            if (!matched) {
              const config = await new Promise((resolve, reject) => {
                db.get('SELECT triggers, activo FROM facebook_capi_config WHERE activo=1 LIMIT 1', [], (e, row) => {
                  if (e || !row) reject('sin config'); else resolve(row);
                });
              });
              const triggers = JSON.parse(config.triggers || '[]');
              const match = triggers.find(t => t.etapa === etapa && t.activo);
              if (match) {
                await sendCapiEvent(match.evento, {
                  nombre: nombre || contactoAnterior.nombre_actual,
                  telefono: contactoAnterior.telefono,
                  etapa: etapa,
                  numero_id: numeroId
                });
              }
            }
          } catch(e2) {}
        }
        res.json({ ok: !err2, error: err2?.message });
      });
  });
});

app.delete('/api/contactos/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), (req, res) => {
  db.run('DELETE FROM contactos WHERE id=?', [req.params.id], (err) => res.json({ ok: !err }));
});

// ===== IMPORTAR CSV =====
const uploadCSV = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5*1024*1024 } });

// Parser CSV robusto: respeta comillas, comas dentro de comillas y "" escapadas.
function parseCSV(text) {
  text = String(text || '').replace(/^﻿/, '');
  const rows = []; let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
// Ultimos 10 digitos = numero local (MX). Cruza aunque el formato varie (+52, 1, espacios).
function tel10(raw) { const d = String(raw || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null; }

// Importa contactos desde un CSV de Google Contactos (Contactos -> Exportar -> Google CSV)
// o uno simple (telefono, nombre). Cruza por los ultimos 10 digitos: si el numero ya
// existe le pone el nombre real; si no, lo crea (origen 'google'). No duplica.
app.post('/api/contactos/importar', auth, requireRole('admin', 'supervisor', 'recepcionista'), uploadCSV.single('csv'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se subio archivo' });
  const numero_id = req.user.numero_id || null;
  const sucursal = req.user.sucursal || null;
  const rows = parseCSV(req.file.buffer.toString('utf-8')).filter(r => r.some(c => (c || '').trim()));
  if (rows.length < 2) return res.json({ ok: true, actualizados: 0, nuevos: 0, sin_telefono: 0, total: 0 });
  const H = rows[0].map(h => (h || '').trim().toLowerCase());
  const phoneCols = [];
  H.forEach((h, i) => { if (/^phone\s*\d*\s*-\s*value$/.test(h) || ['telefono', 'teléfono', 'phone', 'celular', 'movil', 'móvil', 'whatsapp'].includes(h)) phoneCols.push(i); });
  const idxNombre = H.indexOf('nombre'), idxName = H.indexOf('name');
  const idxFirst = H.findIndex(h => h === 'first name' || h === 'given name');
  const idxMiddle = H.findIndex(h => h === 'middle name' || h === 'additional name');
  const idxLast = H.findIndex(h => h === 'last name' || h === 'family name');
  const nombreDe = (cols) => {
    if (idxNombre >= 0 && (cols[idxNombre] || '').trim()) return cols[idxNombre].trim();
    if (idxName >= 0 && (cols[idxName] || '').trim()) return cols[idxName].trim();
    return [idxFirst, idxMiddle, idxLast].filter(x => x >= 0).map(x => (cols[x] || '').trim()).filter(Boolean).join(' ').trim();
  };
  const simple = phoneCols.length === 0; // sin columnas reconocidas -> col0=telefono, col1=nombre
  const mapa = await new Promise(resolve => db.all('SELECT telefono FROM contactos', [], (e, rr) => {
    const m = {}; (rr || []).forEach(x => { const k = tel10(x.telefono); if (k && !(k in m)) m[k] = x.telefono; }); resolve(m);
  }));
  const run = (sql, p) => new Promise(r => db.run(sql, p, () => r()));
  let actualizados = 0, nuevos = 0, sinTel = 0, filas = 0;
  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i]; filas++;
    const nombre = simple ? (cols[1] || '').trim() : nombreDe(cols);
    const telsRaw = simple ? [cols[0]] : phoneCols.map(ci => cols[ci]).filter(Boolean).flatMap(v => String(v).split(/\s*:::\s*/));
    let algun = false;
    for (const raw of telsRaw) {
      const k = tel10(raw); if (!k) continue; algun = true;
      if (mapa[k]) { if (nombre) { await run("UPDATE contactos SET nombre=? WHERE telefono=?", [nombre, mapa[k]]); actualizados++; } }
      else { const tel = '521' + k; await run("INSERT OR IGNORE INTO contactos (telefono, nombre, numero_id, sucursal, origen, etapa, prioridad) VALUES (?,?,?,?,'google','Nuevo','Media')", [tel, nombre || null, numero_id, sucursal]); mapa[k] = tel; nuevos++; }
    }
    if (!algun) sinTel++;
  }
  res.json({ ok: true, actualizados, nuevos, sin_telefono: sinTel, total: filas });
});


// ===== ETIQUETAS POR USUARIO =====
app.get('/api/etiquetas', auth, (req, res) => {
  db.all('SELECT * FROM etiquetas WHERE usuario_id=? OR usuario_id IS NULL ORDER BY nombre', [req.user.id], (err, rows) => {
    res.json(rows || []);
  });
});

app.post('/api/etiquetas', auth, (req, res) => {
  const { nombre, color } = req.body;
  db.run('INSERT INTO etiquetas (nombre, color, usuario_id) VALUES (?,?,?)',
    [nombre, color||'#075e54', req.user.id], function(err) {
      if(err) return res.status(500).json({ error: err.message });
      res.json({ ok: true, id: this.lastID });
    });
});

app.delete('/api/etiquetas/:id', auth, (req, res) => {
  db.run('DELETE FROM etiquetas WHERE id=? AND usuario_id=?', [req.params.id, req.user.id], (err) => {
    res.json({ ok: !err });
  });
});

app.post('/api/contactos/:id/etiquetas', auth, (req, res) => {
  const { etiqueta_id } = req.body;
  db.run('INSERT OR IGNORE INTO contacto_etiquetas (contacto_id, etiqueta_id) VALUES (?,?)',
    [req.params.id, etiqueta_id], function (err) {
      res.json({ ok: !err });
      // Disparador de workflows: etiqueta añadida
      if (!err && this.changes > 0) {
        db.get('SELECT nombre FROM etiquetas WHERE id=?', [etiqueta_id], (e, et) => {
          if (et) dispararWorkflows('etiqueta_agregada', { contacto_id: req.params.id, etiqueta: et.nombre });
        });
      }
    });
});

app.delete('/api/contactos/:id/etiquetas/:eid', auth, (req, res) => {
  db.run('DELETE FROM contacto_etiquetas WHERE contacto_id=? AND etiqueta_id=?',
    [req.params.id, req.params.eid], (err) => res.json({ ok: !err }));
});

app.get('/api/contactos/:id/etiquetas', auth, (req, res) => {
  db.all(`SELECT e.* FROM etiquetas e 
          JOIN contacto_etiquetas ce ON e.id=ce.etiqueta_id 
          WHERE ce.contacto_id=?`, [req.params.id], (err, rows) => {
    res.json(rows || []);
  });
});


app.delete('/api/mensajes/:tel', auth, (req, res) => {
  db.run('DELETE FROM mensajes WHERE contacto=? AND numero_id=?',
    [req.params.tel, req.user.numero_id || req.query.numero_id],
    (err) => res.json({ ok: !err }));
});


// ===== RESPUESTAS RAPIDAS =====
app.get('/api/respuestas', auth, (req, res) => {
  db.all('SELECT * FROM respuestas_rapidas WHERE usuario_id=? ORDER BY titulo', [req.user.id], (err, rows) => {
    res.json(rows || []);
  });
});

app.post('/api/respuestas', auth, (req, res) => {
  const { titulo, contenido } = req.body;
  if(!titulo||!contenido) return res.status(400).json({ error: 'Titulo y contenido requeridos' });
  db.run('INSERT INTO respuestas_rapidas (usuario_id, titulo, contenido) VALUES (?,?,?)',
    [req.user.id, titulo, contenido], function(err) {
      if(err) return res.status(500).json({ error: err.message });
      res.json({ ok: true, id: this.lastID });
    });
});

app.put('/api/respuestas/:id', auth, (req, res) => {
  const { titulo, contenido } = req.body;
  db.run('UPDATE respuestas_rapidas SET titulo=?, contenido=? WHERE id=? AND usuario_id=?',
    [titulo, contenido, req.params.id, req.user.id], (err) => res.json({ ok: !err }));
});

app.delete('/api/respuestas/:id', auth, (req, res) => {
  db.run('DELETE FROM respuestas_rapidas WHERE id=? AND usuario_id=?',
    [req.params.id, req.user.id], (err) => res.json({ ok: !err }));
});

// Rate limiting del login: evita que prueben contrasenas sin limite.
// En memoria (no hace falta dependencia extra). Se cuenta por IP: tras 5 fallos
// en 15 min se bloquea 15 min. Un login correcto reinicia el contador.
const LOGIN_MAX = 5, LOGIN_VENTANA_MS = 15 * 60 * 1000;
const loginIntentos = new Map(); // ip -> { fallos, hasta }
function ipDe(req) { return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'desconocida'; }
// Limpieza periodica para que el Map no crezca sin fin
setInterval(() => { const ahora = Date.now(); for (const [ip, v] of loginIntentos) if (v.hasta < ahora) loginIntentos.delete(ip); }, 60 * 60 * 1000);

// Enfriar leads: contactos que se quedaron en 'Nuevo' (nunca avanzaron) por 2 dias y
// sin mensaje entrante reciente pasan a 'Perdido' (segmento para remarketing). No toca
// a los que ya avanzaron (Seguimiento/Propuesta/Cerrado). Corre cada 3h + una al arrancar.
function enfriarLeadsPerdidos() {
  db.run(`UPDATE contactos SET etapa='Perdido', etapa_desde=CURRENT_TIMESTAMP
    WHERE etapa='Nuevo'
      AND (origen IS NULL OR origen='formulario_ads')
      AND COALESCE(etapa_desde, created_at) <= datetime('now','-2 days')
      AND telefono NOT IN (SELECT DISTINCT contacto FROM mensajes WHERE direccion='entrante' AND timestamp >= datetime('now','-2 days'))`,
    function (err) {
      if (err) console.error('[PERDIDO]', err.message);
      else if (this.changes) console.log('[PERDIDO] ' + this.changes + ' leads enfriados a Perdido');
    });
}
setInterval(enfriarLeadsPerdidos, 3 * 60 * 60 * 1000);
setTimeout(enfriarLeadsPerdidos, 30 * 1000);

app.post('/api/login', (req, res) => {
  const ip = ipDe(req);
  const reg = loginIntentos.get(ip);
  if (reg && reg.bloqueadoHasta && reg.bloqueadoHasta > Date.now()) {
    const min = Math.ceil((reg.bloqueadoHasta - Date.now()) / 60000);
    return res.status(429).json({ error: `Demasiados intentos. Espera ${min} min.` });
  }
  const { email, password } = req.body;
  db.get('SELECT * FROM usuarios WHERE email = ?', [email], async (err, user) => {
    if (!user || !(await bcrypt.compare(password || '', user.password))) {
      // Contar el fallo
      const r = loginIntentos.get(ip) || { fallos: 0 };
      r.fallos++;
      if (r.fallos >= LOGIN_MAX) { r.bloqueadoHasta = Date.now() + LOGIN_VENTANA_MS; r.fallos = 0; }
      loginIntentos.set(ip, r);
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }
    loginIntentos.delete(ip); // login correcto: borron y cuenta nueva
    const token = jwt.sign({ id: user.id, rol: user.rol, numero_id: user.numero_id, sucursal: user.sucursal, nombre: user.nombre }, process.env.JWT_SECRET, { expiresIn: '24h' });
    res.json({ token, usuario: { id: user.id, nombre: user.nombre, rol: user.rol, sucursal: user.sucursal, numero_id: user.numero_id } });
  });
});

app.get('/api/mensajes', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id : req.user.numero_id;
  const cond = [], params = [];
  if (numero_id) { cond.push('numero_id = ?'); params.push(numero_id); }
  // Con ?contacto=<tel> se pide el historial COMPLETO de esa conversación (hasta
  // 1000 mensajes). Sin él, se devuelve la lista reciente para la barra lateral.
  if (req.query.contacto) { cond.push('contacto = ?'); params.push(req.query.contacto); }
  // Los leads autogenerados por anuncios se ocultan salvo que se pidan con ?incluir_formulario=1
  if (req.query.incluir_formulario !== '1') cond.push("(origen IS NULL OR origen != 'formulario_ads')");
  const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
  const limit = req.query.contacto ? 1000 : (numero_id ? 100 : 200);
  db.all(`SELECT * FROM mensajes ${where} ORDER BY timestamp DESC LIMIT ${limit}`, params, (err, rows) => res.json(rows || []));
});

// Lista de CONVERSACIONES para la barra lateral: una fila por contacto con su
// último mensaje, no leídos, nombre y etapa. Ordenadas por reciente. Así se ven
// todas las conversaciones, no solo las que caben en los últimos 100 mensajes.
app.get('/api/conversaciones', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id : req.user.numero_id;
  const cond = [], params = [];
  if (numero_id) { cond.push('numero_id = ?'); params.push(numero_id); }
  cond.push("(origen IS NULL OR origen != 'formulario_ads')");
  const where = 'WHERE ' + cond.join(' AND ');
  const lim = Math.min(parseInt(req.query.limit, 10) || 400, 1000);
  const arch = req.query.archivados === '1' ? 1 : 0;
  db.all(`
    SELECT sub.contacto, sub.mensaje, sub.timestamp, sub.direccion, sub.media_tipo, sub.msg_id, sub.no_leidos,
           c.nombre, c.etapa, COALESCE(c.fijado,0) fijado, COALESCE(c.favorito,0) favorito,
           COALESCE(c.archivado,0) archivado, COALESCE(c.no_leido,0) no_leido
    FROM (
      SELECT contacto, mensaje, timestamp, direccion, media_tipo, id AS msg_id,
             ROW_NUMBER() OVER (PARTITION BY contacto ORDER BY timestamp DESC) rn,
             SUM(CASE WHEN leido=0 AND direccion='entrante' THEN 1 ELSE 0 END) OVER (PARTITION BY contacto) no_leidos
      FROM mensajes ${where}
    ) sub
    LEFT JOIN contactos c ON c.telefono = sub.contacto
    WHERE sub.rn = 1 AND COALESCE(c.archivado,0) = ${arch}
    ORDER BY fijado DESC, sub.timestamp DESC
    LIMIT ${lim}`, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

// Flags del chat (estilo WhatsApp): fijado, favorito, archivado, no_leido.
app.post('/api/chat-flag', auth, (req, res) => {
  const { telefono, campo, valor } = req.body;
  const permitidos = ['fijado', 'favorito', 'archivado', 'no_leido'];
  if (!telefono || !permitidos.includes(campo)) return res.status(400).json({ error: 'Parametros invalidos' });
  const numero_id = (req.user.rol === 'tecnica' || req.user.rol === 'recepcionista') ? req.user.numero_id : (req.body.numero_id || null);
  db.run(`INSERT INTO contactos (telefono, numero_id, etapa, prioridad) VALUES (?,?, 'Nuevo','Media') ON CONFLICT(telefono) DO NOTHING`, [telefono, numero_id]);
  db.run(`UPDATE contactos SET ${campo}=? WHERE telefono=?`, [valor ? 1 : 0, telefono],
    (err) => err ? res.status(500).json({ error: err.message }) : res.json({ ok: true, campo, valor: valor ? 1 : 0 }));
});

// Cambio rapido de etapa del lead (desde el menu del chat). Solo toca la etapa,
// sin pisar nombre/notas/prioridad como haria el guardado completo del perfil.
app.post('/api/contactos/etapa', auth, requireRole('admin', 'supervisor', 'recepcionista'), (req, res) => {
  const { telefono, etapa } = req.body;
  const permitidas = ['Nuevo', 'Seguimiento', 'Propuesta', 'Cerrado', 'Perdido'];
  if (!telefono || !permitidas.includes(etapa)) return res.status(400).json({ error: 'Parametros invalidos' });
  const numero_id = req.user.rol === 'recepcionista' ? req.user.numero_id : (req.body.numero_id || null);
  db.run(`INSERT INTO contactos (telefono, numero_id, etapa, prioridad) VALUES (?,?,?, 'Media') ON CONFLICT(telefono) DO UPDATE SET etapa=excluded.etapa`,
    [telefono, numero_id, etapa],
    (err) => err ? res.status(500).json({ error: err.message }) : res.json({ ok: true, etapa }));
});

// Descarga bajo demanda el archivo multimedia de un mensaje. Pide a Meta la URL
// temporal con el token del número y hace de proxy (el navegador nunca ve el
// token). Solo funciona mientras el archivo siga en los servidores de Meta;
// para media viejo cuyo id ya expiró, responde 404 y el chat lo muestra como no
// disponible.
app.get('/api/media/:id', auth, (req, res) => {
  db.get('SELECT numero_id, media_id, media_mime FROM mensajes WHERE id=?', [req.params.id], (e, row) => {
    if (e || !row || !row.media_id) return res.sendStatus(404);
    if ((req.user.rol === 'recepcionista' || req.user.rol === 'tecnica') && row.numero_id !== req.user.numero_id) return res.sendStatus(403);
    db.get('SELECT token FROM numeros WHERE phone_number_id=?', [row.numero_id], async (e2, num) => {
      const tk = num && num.token;
      if (!tk) return res.sendStatus(502);
      try {
        const metaResp = await fetch('https://graph.facebook.com/v19.0/' + row.media_id, { headers: { Authorization: 'Bearer ' + tk } });
        const mj = await metaResp.json();
        if (!mj || !mj.url) return res.sendStatus(404);
        const bin = await fetch(mj.url, { headers: { Authorization: 'Bearer ' + tk } });
        if (!bin.ok) return res.sendStatus(502);
        res.set('Content-Type', mj.mime_type || row.media_mime || 'application/octet-stream');
        res.set('Cache-Control', 'private, max-age=86400');
        res.send(Buffer.from(await bin.arrayBuffer()));
      } catch (err) { console.error('[MEDIA]', err.message); res.sendStatus(502); }
    });
  });
});

// Historial de mensajes de un contacto (lo usa el panel de supervisor al abrir un chat)
app.get('/api/mensajes/:telefono', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id : req.user.numero_id;
  const cond = ['contacto = ?'], params = [req.params.telefono];
  if (numero_id) { cond.push('numero_id = ?'); params.push(numero_id); }
  db.all(`SELECT * FROM mensajes WHERE ${cond.join(' AND ')} ORDER BY timestamp ASC LIMIT 500`, params, (err, rows) => res.json(rows || []));
});

app.get('/api/numeros', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  db.all('SELECT id, nombre, sucursal, phone_number_id, es_coexistencia, sync_estado FROM numeros', [], (err, rows) => res.json(rows || []));
});

// Perfil del usuario en sesión (para el panel de perfil del propio usuario).
app.get('/api/mi-perfil', auth, (req, res) => {
  db.get('SELECT id, nombre, email, rol, sucursal, numero_id, telefono, foto_url FROM usuarios WHERE id=?',
    [req.user.id], (e, row) => row ? res.json(row) : res.status(404).json({ error: 'No encontrado' }));
});

// El usuario sube/actualiza su propia foto de perfil.
app.post('/api/mi-perfil/foto', auth, upload.single('foto'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se subió ninguna imagen' });
  const url = 'https://bunnyrabbit.lat/uploads/' + req.file.filename;
  db.run('UPDATE usuarios SET foto_url=? WHERE id=?', [url, req.user.id],
    err => err ? res.status(500).json({ error: err.message }) : res.json({ ok: true, url }));
});

app.get('/api/metricas', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id || null : req.user.numero_id;
  const cond = [], params = [];
  if (numero_id) { cond.push('numero_id = ?'); params.push(numero_id); }
  // Rango de fechas opcional (contabilidad por periodo). Se compara por día local.
  if (req.query.fecha_inicio) { cond.push('date(timestamp) >= date(?)'); params.push(req.query.fecha_inicio); }
  if (req.query.fecha_fin) { cond.push('date(timestamp) <= date(?)'); params.push(req.query.fecha_fin); }
  const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
  db.get(`SELECT COUNT(*) as total, SUM(CASE WHEN direccion='entrante' THEN 1 ELSE 0 END) as entrantes, SUM(CASE WHEN direccion='saliente' THEN 1 ELSE 0 END) as salientes, SUM(CASE WHEN leido=0 AND direccion='entrante' THEN 1 ELSE 0 END) as no_leidos FROM mensajes ${where}`, params, (err, row) => res.json(row || {}));
});

// Métricas contadas por CONVERSACIÓN (clientes distintos), no por mensaje. Útil
// para contabilidad: cuántas conversaciones hubo en el periodo, cuántas nuevas,
// a cuántas se respondió y cuántas quedan sin leer. Acepta fecha_inicio/fecha_fin.
app.get('/api/metricas/conversaciones', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id || null : req.user.numero_id;
  // Base: numero + excluir leads de anuncios + rango de fechas.
  const cond = ["(origen IS NULL OR origen != 'formulario_ads')"], params = [];
  if (numero_id) { cond.unshift('numero_id = ?'); params.push(numero_id); }
  if (req.query.fecha_inicio) { cond.push('date(timestamp) >= date(?)'); params.push(req.query.fecha_inicio); }
  if (req.query.fecha_fin) { cond.push('date(timestamp) <= date(?)'); params.push(req.query.fecha_fin); }
  const where = 'WHERE ' + cond.join(' AND ');
  // Conversaciones = clientes DISTINTOS que ESCRIBIERON (entrante) en el periodo,
  // no envíos salientes/difusiones. Sin leer = con entrantes sin leer.
  db.get(`SELECT
      COUNT(DISTINCT CASE WHEN direccion='entrante' THEN contacto END) as conversaciones,
      COUNT(DISTINCT CASE WHEN leido=0 AND direccion='entrante' THEN contacto END) as sin_leer
    FROM mensajes ${where}`, params, (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    // Respondidas = clientes que escribieron Y a quienes se les respondió (two-way) en el periodo.
    db.get(`SELECT COUNT(*) as respondidas FROM (
        SELECT contacto FROM mensajes ${where} GROUP BY contacto
        HAVING SUM(CASE WHEN direccion='entrante' THEN 1 ELSE 0 END) > 0
           AND SUM(CASE WHEN direccion='saliente' THEN 1 ELSE 0 END) > 0)`, params, (e2, r2) => {
      // Nuevas: clientes cuyo PRIMER mensaje ENTRANTE cae en el periodo.
      const nCond = ["(origen IS NULL OR origen != 'formulario_ads')", "direccion='entrante'"], nParams = [];
      if (numero_id) { nCond.unshift('numero_id = ?'); nParams.push(numero_id); }
      const dCond = [], dParams = [];
      if (req.query.fecha_inicio) { dCond.push('date(mn) >= date(?)'); dParams.push(req.query.fecha_inicio); }
      if (req.query.fecha_fin) { dCond.push('date(mn) <= date(?)'); dParams.push(req.query.fecha_fin); }
      const dWhere = dCond.length ? 'WHERE ' + dCond.join(' AND ') : '';
      db.get(`SELECT COUNT(*) as nuevas FROM (SELECT contacto, MIN(timestamp) mn FROM mensajes WHERE ${nCond.join(' AND ')} GROUP BY contacto) ${dWhere}`,
        nParams.concat(dParams), (e3, r3) => res.json(Object.assign({ conversaciones: 0, respondidas: 0, sin_leer: 0, nuevas: 0 }, row || {}, r2 || {}, r3 || {})));
    });
  });
});

// Metricas del panel de supervisor: citas de hoy + actividad por recepcionista.
// Un supervisor solo ve su sucursal; un admin ve todo.
app.get('/api/metricas/supervisor', auth, requireRole('admin', 'supervisor'), (req, res) => {
  const esSuper = req.user.rol === 'supervisor';
  const sucursal = esSuper ? req.user.sucursal : null;
  const sucCond = sucursal ? ' AND sucursal = ?' : '';
  const sucParam = sucursal ? [sucursal] : [];
  db.get(`SELECT COUNT(*) total_citas_hoy,
                 SUM(CASE WHEN estado='pendiente' THEN 1 ELSE 0 END) pendientes,
                 SUM(CASE WHEN estado='completada' THEN 1 ELSE 0 END) completadas,
                 SUM(CASE WHEN estado='cancelada' THEN 1 ELSE 0 END) canceladas
          FROM citas WHERE fecha = date('now','localtime')${sucCond}`, sucParam, (e1, citasHoy) => {
    const uCond = esSuper ? "WHERE rol='recepcionista' AND sucursal=?" : "WHERE rol='recepcionista'";
    const uParam = esSuper ? [sucursal] : [];
    db.all(`SELECT id, nombre, sucursal, numero_id FROM usuarios ${uCond}`, uParam, (e2, recs) => {
      recs = recs || [];
      if (!recs.length) return res.json({ citasHoy: citasHoy || {}, recepcionistas: [] });
      const out = [];
      recs.forEach(r => {
        db.get(`SELECT SUM(CASE WHEN date(timestamp)=date('now','localtime') THEN 1 ELSE 0 END) mensajes_hoy,
                       SUM(CASE WHEN timestamp >= datetime('now','-7 days') THEN 1 ELSE 0 END) mensajes_semana
                FROM mensajes WHERE numero_id=? AND (origen IS NULL OR origen != 'formulario_ads')`, [r.numero_id], (e3, ms) => {
          db.get("SELECT COUNT(*) total_contactos FROM contactos WHERE numero_id=? AND (origen IS NULL OR origen != 'formulario_ads')", [r.numero_id], (e4, cs) => {
            out.push({ nombre: r.nombre, sucursal: r.sucursal,
                       mensajes_hoy: ms?.mensajes_hoy || 0, mensajes_semana: ms?.mensajes_semana || 0,
                       total_contactos: cs?.total_contactos || 0 });
            if (out.length === recs.length) res.json({ citasHoy: citasHoy || {}, recepcionistas: out });
          });
        });
      });
    });
  });
});

app.post('/api/enviar', auth, async (req, res) => {
  const { telefono, mensaje, numero_id } = req.body;
  const num = await resolverNumeroEnvio(req, numero_id);
  if (!num) return res.status(404).json({ error: 'No hay un número de WhatsApp configurado para enviar. Asigna uno en el panel de administración.' });
  if (!num.token) return res.status(400).json({ error: 'El número ' + num.phone_number_id + ' no tiene token de WhatsApp configurado.' });
  const nid = num.phone_number_id;
  // Formato interno para imágenes: "[imagen:URL]" -> mensaje de imagen real (type:image).
  // Preferimos SUBIR la imagen a Meta y mandarla por media id (más confiable, sobre todo
  // en coexistencia) y caemos a "link" solo si la subida falla.
  const imgMatch = /^\s*\[imagen:([^\]]+)\]([\s\S]*)$/.exec(String(mensaje || ''));
  try {
    let payload;
    if (imgMatch) {
      const url = imgMatch[1].trim();
      const caption = (imgMatch[2] || '').trim();
      let imageObj = { link: url };
      const fname = url.split('/uploads/')[1];
      const localPath = fname ? require('path').join('./public/uploads', fname.split('?')[0]) : null;
      if (localPath && require('fs').existsSync(localPath)) {
        try {
          const mediaId = await subirMediaMensajeMeta(nid, num.token, localPath);
          imageObj = { id: mediaId };
        } catch (up) {
          console.error('[ENVIAR] subir media a Meta falló, uso link:', JSON.stringify(up.response?.data || up.message));
        }
      }
      if (caption) imageObj.caption = caption;
      payload = { messaging_product: 'whatsapp', to: telefono, type: 'image', image: imageObj };
    } else {
      payload = { messaging_product: 'whatsapp', to: telefono, type: 'text', text: { body: mensaje } };
    }
    const rMeta = await axios.post(`https://graph.facebook.com/v18.0/${nid}/messages`, payload, { headers: { Authorization: `Bearer ${num.token}` } });
    if (imgMatch) console.log('[ENVIAR imagen] Meta ok:', JSON.stringify(rMeta.data), 'via', payload.image.id ? 'id' : 'link');
    db.run('INSERT INTO mensajes (numero_id, contacto, mensaje, direccion) VALUES (?, ?, ?, ?)', [nid, telefono, mensaje, 'saliente']);
    res.json({ ok: true });
  } catch (e) { console.error('Error enviar:', JSON.stringify(e.response?.data || e.message)); res.status(500).json({ error: e.response?.data?.error?.message || e.message }); }
});

// Sube un archivo local a Meta (endpoint /media del número) y devuelve el media id,
// para enviarlo luego por id en un mensaje. Es lo recomendado para media saliente.
async function subirMediaMensajeMeta(nid, token, localPath) {
  const fs = require('fs'), path = require('path'), FormData = require('form-data');
  const ext = path.extname(localPath).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : (ext === '.gif' ? 'image/gif' : 'image/jpeg');
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', mime);
  fd.append('file', fs.createReadStream(localPath), { contentType: mime, filename: path.basename(localPath) });
  const V = process.env.META_GRAPH_VERSION || 'v18.0';
  const r = await axios.post(`https://graph.facebook.com/${V}/${nid}/media`, fd, {
    headers: { Authorization: 'Bearer ' + token, ...fd.getHeaders() },
    maxBodyLength: Infinity, maxContentLength: Infinity
  });
  return r.data.id;
}


app.get('/api/contactos/:telefono', auth, (req, res) => {
  db.get('SELECT * FROM contactos WHERE telefono = ?', [req.params.telefono], (err, contacto) => {
    if (!contacto) return res.json({ telefono: req.params.telefono, nombre: null, notas: null, etapa: 'Nuevo', prioridad: 'Media', etiquetas: [] });
    db.all('SELECT e.* FROM etiquetas e JOIN contacto_etiquetas ce ON e.id = ce.etiqueta_id WHERE ce.contacto_id = ?', [contacto.id], (err, etiquetas) => {
      res.json({ ...contacto, etiquetas: etiquetas || [] });
    });
  });
});

// Ruta bajo /tel/ para NO chocar con PUT /api/contactos/:id (Express matcheaba
// siempre :id y esta quedaba muerta: el upsert por telefono + etiquetas nunca corria).
app.put('/api/contactos/tel/:telefono', auth, requireRole('admin', 'supervisor', 'recepcionista'), (req, res) => {
  const { nombre, notas, etapa, prioridad, etiquetas } = req.body;
  const numero_id = req.user.numero_id || req.body.numero_id;
  db.run(`INSERT INTO contactos (telefono, nombre, notas, etapa, prioridad, numero_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(telefono) DO UPDATE SET nombre=excluded.nombre, notas=excluded.notas, etapa=excluded.etapa, prioridad=excluded.prioridad`,
    [req.params.telefono, nombre, notas, etapa, prioridad, numero_id], function(err) {
      if (err) return res.status(500).json({ error: err.message });
      db.get('SELECT id FROM contactos WHERE telefono = ?', [req.params.telefono], (err, c) => {
        if (!c) return res.json({ ok: true });
        db.run('DELETE FROM contacto_etiquetas WHERE contacto_id = ?', [c.id], () => {
          if (etiquetas && etiquetas.length > 0) {
            const stmt = db.prepare('INSERT OR IGNORE INTO contacto_etiquetas (contacto_id, etiqueta_id) VALUES (?, ?)');
            etiquetas.forEach(eid => stmt.run(c.id, eid));
            stmt.finalize();
          }
          res.json({ ok: true });
        });
      });
    });
});




app.put('/api/leer/:contacto', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id : req.user.numero_id;
  // Solo los mensajes de ESTE numero: si dos sucursales comparten el telefono de
  // un cliente, marcar leido en una ya no afecta a la otra.
  const cond = ['contacto = ?', "direccion = 'entrante'"], params = [req.params.contacto];
  if (numero_id) { cond.push('numero_id = ?'); params.push(numero_id); }
  db.run(`UPDATE mensajes SET leido = 1 WHERE ${cond.join(' AND ')}`, params, () => {
    db.run("UPDATE contactos SET no_leido=0 WHERE telefono=?", [req.params.contacto]);
    res.json({ ok: true });
  });
});

// Marcar leído en bloque: sin `telefonos` marca TODOS los del número (botón "Leer todos");
// con `telefonos` marca solo esa lista (selección múltiple de chats).
app.post('/api/leer-todos', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? (req.body.numero_id || null) : req.user.numero_id;
  const telefonos = Array.isArray(req.body.telefonos) ? req.body.telefonos.filter(Boolean) : null;
  const cond = ["direccion = 'entrante'", 'leido = 0'], params = [];
  if (numero_id) { cond.push('numero_id = ?'); params.push(numero_id); }
  if (telefonos && telefonos.length) { cond.push(`contacto IN (${telefonos.map(() => '?').join(',')})`); telefonos.forEach(t => params.push(t)); }
  db.run(`UPDATE mensajes SET leido = 1 WHERE ${cond.join(' AND ')}`, params, function (err) {
    if (err) return res.status(500).json({ error: err.message });
    if (telefonos && telefonos.length) db.run(`UPDATE contactos SET no_leido=0 WHERE telefono IN (${telefonos.map(() => '?').join(',')})`, telefonos);
    else db.run('UPDATE contactos SET no_leido=0');
    res.json({ ok: true, actualizados: this.changes });
  });
});

app.get('/webhook', (req, res) => {
  if (req.query['hub.verify_token'] === process.env.WEBHOOK_VERIFY_TOKEN) return res.send(req.query['hub.challenge']);
  res.status(403).send('Token inválido');
});

// Detecta mensajes autogenerados por anuncios con formulario (Meta los redacta por el lead).
// Señal principal: `referral` (Meta lo incluye cuando el chat nace de un anuncio).
// Respaldo: el texto de plantilla que Meta usa al enviarlos.
function origenDelMensaje(msg, texto) {
  if (msg.referral) return 'formulario_ads';
  if (/Complet[eé] el formulario|I filled out your form/i.test(texto || '')) return 'formulario_ads';
  return null;
}

// Comprueba que el webhook lo manda Meta de verdad: HMAC-SHA256 del cuerpo
// con el App Secret de la app de Meta. Sin esto cualquiera que conozca la URL
// puede inyectar mensajes y contactos falsos.
//
// Si META_APP_SECRET no esta configurado, deja pasar y avisa en el log: activarlo
// a ciegas dejaria de recibir leads en cuanto se despliegue. Con el secreto
// puesto, rechaza todo lo que no venga firmado por Meta.
let _avisoFirmaDado = false;
function verificarFirmaMeta(req, res, next) {
  const secreto = process.env.META_APP_SECRET;
  if (!secreto) {
    if (!_avisoFirmaDado) {
      console.warn('[SEGURIDAD] META_APP_SECRET sin configurar: el webhook acepta peticiones de cualquiera. Configuralo en .env');
      _avisoFirmaDado = true;
    }
    return next();
  }
  const firma = req.get('X-Hub-Signature-256') || '';
  if (!firma.startsWith('sha256=') || !req.rawBody) {
    console.warn('[SEGURIDAD] webhook sin firma valida, rechazado');
    return res.sendStatus(403);
  }
  const esperado = 'sha256=' + require('crypto').createHmac('sha256', secreto).update(req.rawBody).digest('hex');
  const a = Buffer.from(firma), b = Buffer.from(esperado);
  // timingSafeEqual evita filtrar la firma por el tiempo de comparacion
  if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) {
    console.warn('[SEGURIDAD] webhook con firma invalida, rechazado');
    return res.sendStatus(403);
  }
  next();
}

// Extrae el texto de un mensaje entrante, incluidos los botones de respuesta rapida.
// Los botones de plantilla llegan como type 'button'; los interactivos como 'interactive'.
function textoDeMensaje(msg) {
  if (!msg) return { texto: '[media]', esBoton: false };
  if (msg.type === 'button' && msg.button) return { texto: msg.button.text || msg.button.payload || '', esBoton: true };
  if (msg.type === 'interactive' && msg.interactive) {
    const i = msg.interactive;
    const t = (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title) || '';
    return { texto: t, esBoton: true };
  }
  return { texto: msg.text?.body || '[media]', esBoton: false };
}

// Extrae el archivo multimedia de un mensaje entrante (imagen, video, audio,
// documento, sticker). Devuelve el id de Meta y el tipo para poder descargarlo
// bajo demanda; null si el mensaje no trae media.
function mediaDeMensaje(msg) {
  if (!msg) return null;
  const tipos = ['image', 'video', 'audio', 'voice', 'document', 'sticker'];
  const t = msg.type;
  if (tipos.indexOf(t) === -1) return null;
  const obj = msg[t];
  if (!obj || !obj.id) return null;
  return {
    media_id: obj.id,
    media_tipo: t === 'voice' ? 'audio' : t,
    media_mime: obj.mime_type || null,
    caption: obj.caption || obj.filename || null
  };
}
function etiquetaMedia(tipo) {
  return ({ image: '📷 Foto', video: '🎥 Video', audio: '🎙️ Audio', document: '📄 Documento', sticker: '🌟 Sticker' })[tipo] || '[media]';
}

// ==================== COEXISTENCIA: webhooks de sincronizacion ====================
// Cuando un numero se conecta en modo coexistencia, Meta manda 3 tipos de eventos
// ademas de los normales. Los procesamos de forma tolerante (siempre 200, nunca
// rompen el flujo existente) y registramos el payload crudo la primera vez para
// poder afinar el parseo contra datos reales.
let _coexLogueado = { history: 0, smb_app_state_sync: 0, smb_message_echoes: 0 };
function coexLogPrimeraVez(field, value) {
  if (_coexLogueado[field] != null && _coexLogueado[field] < 2) {
    _coexLogueado[field]++;
    try { console.log('[COEX] payload ' + field + ':', JSON.stringify(value).slice(0, 1500)); } catch (e) {}
  }
}

// Mensajes que la recepcionista escribe DESDE la app WhatsApp Business del celular.
// Llegan como "echoes"; los guardamos como salientes para que aparezcan en el CRM.
async function coexProcesarEchoes(value) {
  try {
    const numero_id = value?.metadata?.phone_number_id;
    const echoes = value?.message_echoes || value?.messages || [];
    for (const m of echoes) {
      const telefono = m.to || m.recipient_id || m.from;
      if (!telefono) continue;
      const { texto } = textoDeMensaje(m);
      const mediaEco = mediaDeMensaje(m);
      const textoEco = mediaEco ? (mediaEco.caption || etiquetaMedia(mediaEco.media_tipo)) : texto;
      // Usar la fecha REAL del mensaje (m.timestamp en segundos). Antes se omitía y
      // tomaba CURRENT_TIMESTAMP -> ecos de mensajes viejos contaban como de hoy e
      // inflaban las métricas del día.
      let tsEco = null;
      if (m.timestamp) { const d = new Date(Number(m.timestamp) * 1000); if (!isNaN(d)) tsEco = d.toISOString().slice(0, 19).replace('T', ' '); }
      db.run('INSERT INTO mensajes (numero_id, contacto, mensaje, direccion, timestamp, origen, media_id, media_tipo, media_mime) VALUES (?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP),?,?,?,?)',
        [numero_id, telefono, textoEco, 'saliente', tsEco, 'celular', mediaEco?.media_id || null, mediaEco?.media_tipo || null, mediaEco?.media_mime || null]);
      db.run("INSERT INTO contactos (telefono, numero_id, etapa, prioridad, origen) VALUES (?,?,'Nuevo','Media','celular') ON CONFLICT(telefono) DO NOTHING", [telefono, numero_id]);
    }
  } catch (e) { console.error('[COEX] echoes:', e.message); }
}

// Altas/cambios de contactos sincronizados desde la libreta del celular.
async function coexProcesarStateSync(value) {
  try {
    const numero_id = value?.metadata?.phone_number_id;
    const items = value?.state_sync || value?.contacts || [];
    for (const it of items) {
      const c = it.contact || it;
      const telefono = c.phone_number || c.wa_id || c.phone || (c.profile && c.profile.phone);
      const nombre = c.full_name || c.name || (c.profile && c.profile.name) || null;
      if (!telefono) continue;
      db.run("INSERT INTO contactos (telefono, nombre, numero_id, etapa, prioridad, origen) VALUES (?,?,?,'Nuevo','Media','celular') ON CONFLICT(telefono) DO UPDATE SET nombre=COALESCE(excluded.nombre, contactos.nombre)",
        [telefono, nombre, numero_id]);
    }
  } catch (e) { console.error('[COEX] state_sync:', e.message); }
}

// Historial (hasta 180 dias) que Meta envia por fases. Guardamos los mensajes y
// registramos el progreso en la tabla numeros para poder mostrarlo en el panel.
async function coexProcesarHistorial(value) {
  try {
    // LOG CRUDO TEMPORAL para afinar el parseo contra el payload real de Meta.
    console.log('[COEX] RAW history:', JSON.stringify(value).slice(0, 1500));
    const numero_id = value?.metadata?.phone_number_id;
    let guardados = 0;
    let prog = value?.metadata?.progress ?? value?.progress ?? null;
    const guarda = (telefono, m, deMi) => {
      if (!telefono) return;
      const { texto } = textoDeMensaje(m);
      const media = mediaDeMensaje(m);
      const textoFinal = media ? (media.caption || etiquetaMedia(media.media_tipo)) : texto;
      let ts = null;
      if (m.timestamp) { const d = new Date(Number(m.timestamp) * 1000); if (!isNaN(d)) ts = d.toISOString().slice(0, 19).replace('T', ' '); }
      db.run('INSERT INTO mensajes (numero_id, contacto, mensaje, direccion, timestamp, origen, media_id, media_tipo, media_mime) VALUES (?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP),?,?,?,?)',
        [numero_id, telefono, textoFinal, deMi ? 'saliente' : 'entrante', ts, 'historial', media?.media_id || null, media?.media_tipo || null, media?.media_mime || null]);
      db.run(`INSERT INTO contactos (telefono, numero_id, etapa, prioridad, origen) VALUES (?, ?, 'Nuevo', 'Media', 'historial') ON CONFLICT(telefono) DO NOTHING`, [telefono, numero_id]);
      guardados++;
    };
    // Forma A (documentada): value.history = chunks -> threads -> messages
    for (const chunk of (Array.isArray(value?.history) ? value.history : [])) {
      if (chunk?.metadata?.progress != null) prog = chunk.metadata.progress;
      const threads = chunk?.threads || (chunk?.messages ? [chunk] : []);
      for (const th of threads) {
        const cliente = th.id || th.thread_id || th.wa_id;
        for (const m of (th.messages || [])) {
          const deMi = (m.history_context && m.history_context.from_me) || m.from === numero_id;
          guarda(cliente || (deMi ? (m.to || m.recipient_id) : m.from), m, deMi);
        }
      }
    }
    // Forma B (la que manda Meta aqui): messages/message_echoes directo en value
    for (const m of (value.messages || [])) guarda(m.from, m, false);          // entrantes pasados
    for (const m of (value.message_echoes || [])) guarda(m.to || m.recipient_id, m, true); // salientes pasados
    if (numero_id && prog != null) {
      db.run("UPDATE numeros SET sync_progreso=?, sync_estado=CASE WHEN ?>=100 THEN 'listo' ELSE 'sincronizando' END WHERE phone_number_id=?", [Number(prog), Number(prog), numero_id]);
    }
    console.log('[COEX] historial: guardados ' + guardados + ' mensajes, progreso ' + prog);
  } catch (e) { console.error('[COEX] history:', e.message); }
}

app.post('/webhook', verificarFirmaMeta, (req, res) => {
  // Meta envia en lote: varias entry, varios changes y varios messages en un
  // solo POST. Iteramos TODO (antes solo se procesaba el primero y se perdian
  // los demas). Envuelto en try/catch: siempre respondemos 200 para que Meta no
  // reintente, aunque un payload venga malformado.
  try {
    for (const e of (req.body?.entry || [])) {
      for (const cambio of (e.changes || [])) {
        const field = cambio?.field;
        const value = cambio?.value;
        if (!value) continue;
        const numero_id = value.metadata?.phone_number_id;
        // HISTORIAL de coexistencia: llega bajo field 'history' con messages y/o
        // message_echoes de conversaciones PASADAS. Se procesa SOLO como historial
        // y se corta aqui para no mezclarlo con el trafico en vivo (evita que el
        // handler de echoes lo re-guarde como 'celular').
        if (field === 'history' || value.history) { coexLogPrimeraVez('history', value); coexProcesarHistorial(value); continue; }
        // Nombre de perfil de WhatsApp de quien escribe (Meta lo manda en value.contacts).
        const perfiles = {};
        for (const c of (value.contacts || [])) { if (c && c.wa_id) perfiles[c.wa_id] = (c.profile && c.profile.name) || null; }
        // Mensajes entrantes (puede venir mas de uno)
        for (const msg of (value.messages || [])) {
          const telefono = msg.from;
          const { texto } = textoDeMensaje(msg);
          const media = mediaDeMensaje(msg);
          const textoFinal = media ? (media.caption || etiquetaMedia(media.media_tipo)) : texto;
          const origen = origenDelMensaje(msg, texto);
          db.run('INSERT INTO mensajes (numero_id, contacto, mensaje, direccion, origen, media_id, media_tipo, media_mime) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [numero_id, telefono, textoFinal, 'entrante', origen, media?.media_id || null, media?.media_tipo || null, media?.media_mime || null]);
          db.run(`INSERT INTO contactos (telefono, numero_id, etapa, prioridad, origen, etapa_desde) VALUES (?, ?, 'Nuevo', 'Media', ?, CURRENT_TIMESTAMP) ON CONFLICT(telefono) DO NOTHING`, [telefono, numero_id, origen]);
          // Reactivar: si un contacto "Perdido" vuelve a escribir, regresa a Nuevo
          db.run("UPDATE contactos SET etapa='Nuevo', etapa_desde=CURRENT_TIMESTAMP WHERE telefono=? AND etapa='Perdido'", [telefono]);
          // Guardar el nombre de perfil solo si el contacto aun no tiene nombre (no pisa uno manual).
          if (perfiles[telefono]) db.run("UPDATE contactos SET nombre=? WHERE telefono=? AND (nombre IS NULL OR nombre='')", [perfiles[telefono], telefono]);
          // Anuncio de origen: si el chat nace de un anuncio (Click-to-WhatsApp), Meta
          // manda `referral` con el link y el titular. Lo guardamos como primer contacto
          // publicitario (no lo pisamos si ya tenia uno).
          const ref = msg.referral;
          if (ref) console.log('[ADS] referral:', JSON.stringify(ref).slice(0, 700)); // TEMP: confirmar campos reales (imagen)
          if (ref && (ref.source_url || ref.source_id)) {
            const adImg = ref.image_url || ref.thumbnail_url || ref.media_url || null;
            db.run("UPDATE contactos SET anuncio_url=?, anuncio_titulo=?, anuncio_cuerpo=?, anuncio_imagen=?, anuncio_tipo=? WHERE telefono=? AND (anuncio_url IS NULL OR anuncio_url='')",
              [ref.source_url || null, ref.headline || ref.body || null, ref.body || null, adImg, ref.source_type || null, telefono]);
          }
          // Si un workflow esta esperando la respuesta de este contacto, enrutar por el boton
          wfRutearRespuesta(telefono, texto).catch(err => console.error('[WF] rutear respuesta:', err.message));
        }
        // Estados de entrega: si un mensaje que se esperaba FALLO, enrutar a "no entregado"
        for (const st of (value.statuses || [])) {
          if (st.status === 'failed') {
            console.error('[STATUS failed]', st.id, 'para', st.recipient_id, JSON.stringify(st.errors || st));
            wfRutearUndelivered(st.id).catch(err => console.error('[WF] rutear undelivered:', err.message));
          }
        }
        // Coexistencia (trafico en vivo): mensajes del celular y contactos
        if (field === 'smb_message_echoes' || value.message_echoes) { coexLogPrimeraVez('smb_message_echoes', value); coexProcesarEchoes(value); }
        if (field === 'smb_app_state_sync' || value.state_sync)    { coexLogPrimeraVez('smb_app_state_sync', value); coexProcesarStateSync(value); }
      }
    }
  } catch (err) {
    console.error('[WEBHOOK] error procesando payload:', err.message);
  }
  res.sendStatus(200);
});

// Datos publicos (App ID + config) que el panel necesita para abrir el Embedded
// Signup de Meta. El App Secret NUNCA sale de aqui; solo se usa en el backend.
app.get('/api/meta/embedded-config', auth, (req, res) => {
  if (req.user.rol !== 'admin' && req.user.rol !== 'supervisor') return res.status(403).json({ error: 'Sin acceso' });
  res.json({
    app_id: process.env.META_APP_ID || '',
    config_id: process.env.META_ES_CONFIG_ID || '',
    graph_version: process.env.META_GRAPH_VERSION || 'v21.0',
    configurado: !!(process.env.META_APP_ID && process.env.META_APP_SECRET && process.env.META_ES_CONFIG_ID)
  });
});

// Dispara la sincronizacion de contactos desde la app del celular. El historial
// llega solo si el negocio acepto compartirlo durante el onboarding. Debe correr
// dentro de las primeras 24h tras conectar (regla de Meta).
async function dispararSyncCoexistencia(phone_number_id, token, V) {
  try {
    const r = await axios.post(`https://graph.facebook.com/${V}/${phone_number_id}/smb_app_data`,
      { messaging_product: 'whatsapp', sync_type: 'smb_app_state_sync' },
      { headers: { Authorization: 'Bearer ' + token } });
    console.log('[COEX] sync solicitado para ' + phone_number_id + ': ' + JSON.stringify(r.data));
    db.run("UPDATE numeros SET sync_estado='sincronizando' WHERE phone_number_id=?", [phone_number_id]);
  } catch (e) {
    const msg = e.response?.data?.error?.message || e.message;
    console.error('[COEX] no se pudo disparar sync:', msg);
    db.run("UPDATE numeros SET sync_estado='error' WHERE phone_number_id=?", [phone_number_id]);
  }
}

// Onboarding de coexistencia (Embedded Signup): recibe el 'code' que devuelve
// Meta, lo cambia por el token del numero, suscribe NUESTRA app a los webhooks
// del WABA, guarda el numero en modo coexistencia y arranca la sincronizacion.
app.post('/api/numeros/coexistencia', auth, async (req, res) => {
  if (req.user.rol !== 'admin' && req.user.rol !== 'supervisor') return res.status(403).json({ error: 'Sin acceso' });
  const { code, phone_number_id, waba_id, nombre, sucursal } = req.body;
  const APP_ID = process.env.META_APP_ID, APP_SECRET = process.env.META_APP_SECRET;
  const V = process.env.META_GRAPH_VERSION || 'v21.0';
  if (!APP_ID || !APP_SECRET) return res.status(400).json({ error: 'Falta configurar META_APP_ID y META_APP_SECRET en el .env del servidor' });
  if (!code || !phone_number_id || !waba_id) return res.status(400).json({ error: 'Faltan datos del Embedded Signup (code, phone_number_id, waba_id)' });
  try {
    // 1) code -> token del negocio
    const tk = await axios.get(`https://graph.facebook.com/${V}/oauth/access_token`,
      { params: { client_id: APP_ID, client_secret: APP_SECRET, code } });
    const token = tk.data && tk.data.access_token;
    if (!token) return res.status(502).json({ error: 'Meta no devolvio un token de acceso' });
    // 2) suscribir nuestra app a los webhooks del WABA
    await axios.post(`https://graph.facebook.com/${V}/${waba_id}/subscribed_apps`, {}, { headers: { Authorization: 'Bearer ' + token } });
    // 3) guardar el numero en modo coexistencia (sin pisar datos CAPI si ya existia)
    await new Promise((resolve, reject) => {
      db.run(`INSERT INTO numeros (nombre, sucursal, phone_number_id, token, waba_id, es_coexistencia, sync_estado, sync_progreso)
              VALUES (?,?,?,?,?,1,'pendiente',0)
              ON CONFLICT(phone_number_id) DO UPDATE SET token=excluded.token, waba_id=excluded.waba_id, es_coexistencia=1, sync_estado='pendiente'`,
        [nombre || sucursal || phone_number_id, sucursal || nombre || phone_number_id, phone_number_id, token, waba_id],
        (e) => e ? reject(e) : resolve());
    });
    // 4) disparar la sincronizacion (no bloquea la respuesta al panel)
    dispararSyncCoexistencia(phone_number_id, token, V);
    res.json({ ok: true, phone_number_id, waba_id });
  } catch (e) {
    const msg = e.response?.data?.error?.message || e.message;
    console.error('[COEX] onboarding:', msg);
    res.status(500).json({ error: 'Error al conectar: ' + msg });
  }
});

const ROLES_VALIDOS = ['admin', 'supervisor', 'recepcionista', 'tecnica'];

app.post('/api/usuarios', auth, async (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const { nombre, email, password, numero_id, sucursal, rol, telefono } = req.body;
  const rolPedido = rol || 'recepcionista';
  // El rol venia del body sin validar: un supervisor podia crearse una cuenta
  // de admin y quedarse con el sistema entero.
  if (!ROLES_VALIDOS.includes(rolPedido)) return res.status(400).json({ error: 'Rol inválido' });
  if (req.user.rol === 'supervisor' && (rolPedido === 'admin' || rolPedido === 'supervisor')) {
    return res.status(403).json({ error: 'Un supervisor solo puede crear recepcionistas o técnicas' });
  }
  if (!nombre || !email || !password) return res.status(400).json({ error: 'Faltan campos requeridos' });
  const hash = await bcrypt.hash(password, 10);
  db.run('INSERT INTO usuarios (nombre, email, password, numero_id, sucursal, rol, telefono) VALUES (?, ?, ?, ?, ?, ?, ?)', [nombre, email, hash, numero_id, sucursal, rolPedido, telefono || null], function(err) {
    if (err) return res.status(400).json({ error: 'Email ya existe' });
    res.json({ id: this.lastID });
  });
});


app.get('/api/usuarios', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const query = req.user.rol === 'supervisor' ? "SELECT id, nombre, email, sucursal, numero_id, rol, ultimo_visto FROM usuarios WHERE rol != 'admin' AND sucursal = ?" : "SELECT id, nombre, email, sucursal, numero_id, rol, ultimo_visto FROM usuarios";
  const params = req.user.rol === 'supervisor' ? [req.user.sucursal] : [];
  db.all(query, params, (err, rows) => res.json(rows || []));
});

app.put('/api/usuarios/:id', auth, async (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const { nombre, sucursal, numero_id, rol, password } = req.body;
  // Mismas guardas que crear: no aceptar roles invalidos ni dejar que un
  // supervisor se ascienda a admin/supervisor (escalada de privilegios).
  if (rol && !ROLES_VALIDOS.includes(rol)) return res.status(400).json({ error: 'Rol inválido' });
  if (req.user.rol === 'supervisor' && (rol === 'admin' || rol === 'supervisor')) {
    return res.status(403).json({ error: 'Un supervisor solo puede asignar recepcionista o técnica' });
  }
  // Verificar el usuario destino: un supervisor no puede editar admins/supervisores
  // ni usuarios de otra sucursal.
  db.get('SELECT rol, sucursal FROM usuarios WHERE id=?', [req.params.id], async (eDest, destino) => {
    if (eDest || !destino) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (req.user.rol === 'supervisor') {
      if (destino.rol === 'admin' || destino.rol === 'supervisor') return res.status(403).json({ error: 'No puedes editar admins ni supervisores' });
      if (destino.sucursal !== req.user.sucursal) return res.status(403).json({ error: 'Solo puedes editar usuarios de tu sucursal' });
    }
    const done = (err) => res.json({ ok: !err, error: err?.message });
    if (password) {
      const hash = await bcrypt.hash(password, 10);
      db.run('UPDATE usuarios SET nombre=?, sucursal=?, numero_id=?, rol=?, password=? WHERE id=?', [nombre, sucursal, numero_id, rol, hash, req.params.id], done);
    } else {
      db.run('UPDATE usuarios SET nombre=?, sucursal=?, numero_id=?, rol=? WHERE id=?', [nombre, sucursal, numero_id, rol, req.params.id], done);
    }
  });
});

app.delete('/api/usuarios/:id', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  if (String(req.user.id) === String(req.params.id)) return res.status(400).json({ error: 'No puedes borrar tu propio usuario' });
  db.get('SELECT rol FROM usuarios WHERE id=?', [req.params.id], (e, destino) => {
    if (!destino) return res.status(404).json({ error: 'Usuario no encontrado' });
    // Un supervisor no puede eliminar admins ni a otros supervisores
    if (req.user.rol === 'supervisor' && (destino.rol === 'admin' || destino.rol === 'supervisor')) {
      return res.status(403).json({ error: 'Un supervisor no puede eliminar admins ni supervisores' });
    }
    db.run('DELETE FROM usuarios WHERE id=?', [req.params.id], (err) => res.json({ ok: !err }));
  });
});

app.get('/api/plantillas', auth, (req, res) => {
  if (req.user.rol === 'supervisor' || req.user.rol === 'admin') {
    db.all('SELECT * FROM plantillas ORDER BY categoria, nombre', [], (err, rows) => res.json(rows || []));
  } else {
    db.all('SELECT * FROM plantillas WHERE phone_number_id=? OR phone_number_id IS NULL ORDER BY categoria, nombre', [req.user.numero_id], (err, rows) => res.json(rows || []));
  }
});

// Crea una plantilla local y la envia a Meta (edge message_templates de la WABA del
// numero). Devuelve {estado, id, sucursal, error?}. Si el numero no tiene WABA/token
// (ej. plantilla Global), queda como 'pendiente' sin enviarse.
// Arma el arreglo `components` que Meta espera: encabezado (texto), cuerpo (con
// ejemplos si hay variables {{n}}), pie y botones de respuesta rapida.
// Sube una imagen (URL local /uploads/…) a Meta por Resumable Upload y devuelve el
// "header_handle" que exige una plantilla con encabezado de imagen (no acepta URLs).
async function subirImagenHeaderMeta(headerImageUrl) {
  const fs = require('fs'), path = require('path');
  const APP_ID = process.env.META_APP_ID, APP_SECRET = process.env.META_APP_SECRET;
  if (!APP_ID || !APP_SECRET) throw new Error('Falta META_APP_ID/META_APP_SECRET para subir la imagen del encabezado');
  const fname = String(headerImageUrl).split('/uploads/')[1];
  if (!fname) throw new Error('URL de imagen de encabezado inválida');
  const filePath = path.join('./public/uploads', fname.split('?')[0]);
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
  const appToken = APP_ID + '|' + APP_SECRET;
  const V = process.env.META_GRAPH_VERSION || 'v21.0';
  const ax = require('axios');
  const s = await ax.post(`https://graph.facebook.com/${V}/${APP_ID}/uploads?file_length=${buf.length}&file_type=${encodeURIComponent(mime)}&access_token=${encodeURIComponent(appToken)}`);
  const sessionId = s.data && s.data.id;
  if (!sessionId) throw new Error('Meta no devolvió sesión de subida');
  const u = await ax.post(`https://graph.facebook.com/${V}/${sessionId}`, buf, {
    headers: { Authorization: 'OAuth ' + appToken, file_offset: '0', 'Content-Type': mime }, maxBodyLength: Infinity });
  const handle = u.data && u.data.h;
  if (!handle) throw new Error('Meta no devolvió el handle de la imagen');
  return handle;
}
async function construirComponentesMeta(contenido, ex) {
  ex = ex || {};
  const comps = [];
  if (ex.header_type === 'TEXT' && ex.header_text) comps.push({ type: 'HEADER', format: 'TEXT', text: String(ex.header_text).slice(0, 60) });
  else if (ex.header_type === 'IMAGE' && ex.header_image) {
    const handle = await subirImagenHeaderMeta(ex.header_image);
    comps.push({ type: 'HEADER', format: 'IMAGE', example: { header_handle: [handle] } });
  }
  const body = { type: 'BODY', text: contenido };
  const vars = contenido.match(/\{\{(\d+)\}\}/g) || [];
  if (vars.length && Array.isArray(ex.muestras) && ex.muestras.length) body.example = { body_text: [ex.muestras.map(m => m || 'ejemplo')] };
  comps.push(body);
  if (ex.footer) comps.push({ type: 'FOOTER', text: String(ex.footer).slice(0, 60) });
  const btns = (ex.botones || []).filter(b => b && b.text).map(b => ({ type: 'QUICK_REPLY', text: String(b.text).slice(0, 25) })).slice(0, 3);
  if (btns.length) comps.push({ type: 'BUTTONS', buttons: btns });
  return comps;
}

async function crearPlantillaEnNumero(nombre, categoria, contenido, numId, extras) {
  extras = extras || {};
  const botonesJson = JSON.stringify((extras.botones || []).map(b => b && b.text).filter(Boolean));
  const idioma = extras.idioma || 'es';
  const hType = extras.header_type === 'IMAGE' ? 'IMAGE' : (extras.header_type === 'TEXT' ? 'TEXT' : null);
  const hImg = (hType === 'IMAGE' && extras.header_image) ? urlPublica(extras.header_image) : null;
  const plantillaId = await new Promise((resolve, reject) => db.run(
    'INSERT INTO plantillas (nombre, categoria, contenido, phone_number_id, estado_meta, botones, idioma, header_type, header_image) VALUES (?,?,?,?,?,?,?,?,?)',
    [nombre, categoria || 'General', contenido, numId, 'pendiente', botonesJson, idioma, hType, hImg], function (e) { e ? reject(e) : resolve(this.lastID); }));
  const numRow = await new Promise(r => db.get('SELECT * FROM numeros WHERE phone_number_id=?', [numId], (e, row) => r(row)));
  if (!numRow || !numRow.token || !numRow.waba_id) return { estado: 'sin_waba', id: plantillaId, sucursal: (numRow && numRow.sucursal) || numId };
  try {
    const catMeta = ['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(String(categoria || '').toUpperCase())
      ? String(categoria).toUpperCase() : 'UTILITY';
    const componentes = await construirComponentesMeta(contenido, extras);
    const metaRes = await require('axios').post(
      `https://graph.facebook.com/v18.0/${numRow.waba_id}/message_templates`,
      { name: nombre.toLowerCase().replace(/\s+/g, '_'), category: catMeta, language: idioma, components: componentes },
      { headers: { Authorization: 'Bearer ' + numRow.token } });
    await new Promise(r => db.run('UPDATE plantillas SET meta_template_id=?, estado_meta=? WHERE id=?', [metaRes.data?.id || null, 'enviada', plantillaId], () => r()));
    return { estado: 'enviada', id: plantillaId, sucursal: numRow.sucursal || numId };
  } catch (e) {
    await new Promise(r => db.run('UPDATE plantillas SET estado_meta=? WHERE id=?', ['error_envio', plantillaId], () => r()));
    return { estado: 'error_envio', id: plantillaId, sucursal: numRow.sucursal || numId, error: e.response?.data?.error?.message || e.message };
  }
}

app.post('/api/plantillas', auth, requireRole('admin', 'supervisor', 'recepcionista'), async (req, res) => {
  const { nombre, categoria, contenido, phone_number_id, header_type, header_text, header_image, footer, botones, muestras, idioma } = req.body;
  if (!nombre || !contenido) return res.json({ ok: false, error: 'Nombre y contenido son obligatorios' });
  const extras = { header_type, header_text, header_image, footer, botones, muestras, idioma };
  // Lista explicita de numeros (multi-seleccion de sucursales en coexistencia)
  const lista = Array.isArray(req.body.numeros) ? req.body.numeros.filter(Boolean) : null;
  if (lista && lista.length) {
    const resultados = [];
    for (const pn of lista) resultados.push(await crearPlantillaEnNumero(nombre, categoria, contenido, pn, extras));
    return res.json({ ok: true, todas: true, total: lista.length, enviadas: resultados.filter(r => r.estado === 'enviada').length, fallidas: resultados.filter(r => r.estado === 'error_envio').length, resultados });
  }
  // "TODAS" = replicar a cada sucursal en coexistencia (una plantilla por WABA)
  if (phone_number_id === 'TODAS') {
    const nums = await new Promise(r => db.all("SELECT phone_number_id, sucursal FROM numeros WHERE es_coexistencia=1 AND waba_id IS NOT NULL AND waba_id!='' AND token IS NOT NULL AND token!=''", [], (e, rr) => r(rr || [])));
    if (!nums.length) return res.json({ ok: false, error: 'No hay sucursales en coexistencia con WABA y token.' });
    const resultados = [];
    for (const n of nums) resultados.push(await crearPlantillaEnNumero(nombre, categoria, contenido, n.phone_number_id, extras));
    return res.json({ ok: true, todas: true, total: nums.length, enviadas: resultados.filter(r => r.estado === 'enviada').length, fallidas: resultados.filter(r => r.estado === 'error_envio').length, resultados });
  }
  const r = await crearPlantillaEnNumero(nombre, categoria, contenido, phone_number_id || req.user.numero_id, extras);
  res.json({ ok: true, id: r.id, estado: r.estado });
});

// Cobertura de una plantilla por nombre: sucursales en coexistencia y cuales ya la tienen.
app.get('/api/plantillas/cobertura', auth, requireRole('admin', 'supervisor'), (req, res) => {
  const nombre = String(req.query.nombre || '').toLowerCase().replace(/\s+/g, '_');
  db.all("SELECT phone_number_id, sucursal FROM numeros WHERE es_coexistencia=1 AND waba_id IS NOT NULL AND waba_id!='' AND token IS NOT NULL AND token!='' ORDER BY sucursal", [], (e, nums) => {
    if (e) return res.status(500).json({ error: e.message });
    db.all("SELECT DISTINCT phone_number_id FROM plantillas WHERE nombre=?", [nombre], (e2, pl) => {
      const tienen = new Set((pl || []).map(p => p.phone_number_id));
      res.json((nums || []).map(n => ({ phone_number_id: n.phone_number_id, sucursal: n.sucursal, tiene: tienen.has(n.phone_number_id) })));
    });
  });
});

app.put('/api/plantillas/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), (req, res) => {
  const { nombre, categoria, contenido } = req.body;
  db.run('UPDATE plantillas SET nombre=?, categoria=?, contenido=? WHERE id=?', [nombre, categoria, contenido, req.params.id], (err) => res.json({ ok: !err }));
});

app.delete('/api/plantillas/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), (req, res) => {
  db.run('DELETE FROM plantillas WHERE id=?', [req.params.id], (err) => res.json({ ok: !err }));
});

// ===== SINCRONIZAR ESTADO DE PLANTILLAS CON META =====
// Mapea los estados de Meta a los que usa el frontend
const META_STATUS_MAP = {
  APPROVED: 'aprobada', PENDING: 'pendiente', REJECTED: 'rechazada',
  PAUSED: 'pausada', DISABLED: 'deshabilitada', IN_APPEAL: 'en_apelacion',
  PENDING_DELETION: 'pendiente_baja', DELETED: 'eliminada', LIMIT_EXCEEDED: 'limite_excedido'
};

// Auto-sincroniza el estado de las plantillas con Meta (pendiente -> aprobada, etc.)
// sin depender del boton. Corre cada 30 min + una vez al arrancar.
async function autoSyncPlantillasMeta() {
  try {
    const wabas = await new Promise(r => db.all(`SELECT phone_number_id, waba_id, token FROM numeros WHERE waba_id IS NOT NULL AND waba_id!='' AND token IS NOT NULL AND token!=''`, [], (e, rows) => r(rows || [])));
    let cambios = 0;
    for (const n of wabas) {
      try {
        const resp = await axios.get(`https://graph.facebook.com/v18.0/${n.waba_id}/message_templates?fields=id,name,status,category,language,components&limit=200`, { headers: { Authorization: 'Bearer ' + n.token } });
        for (const t of (resp.data.data || [])) {
          const estado = META_STATUS_MAP[t.status] || String(t.status || '').toLowerCase() || 'pendiente';
          const body = (t.components || []).find(c => c.type === 'BODY');
          const contenido = (body && body.text) ? body.text : '';
          const compBtns = (t.components || []).find(c => c.type === 'BUTTONS');
          const botonesJson = JSON.stringify(compBtns && Array.isArray(compBtns.buttons) ? compBtns.buttons.filter(x => x.type === 'QUICK_REPLY').map(x => x.text) : []);
          const hdr = headerDeMeta(t.components);
          let fila = await new Promise(r => db.get('SELECT id FROM plantillas WHERE meta_template_id=?', [t.id], (e, row) => r(row)));
          if (!fila) fila = await new Promise(r => db.get('SELECT id FROM plantillas WHERE nombre=? AND phone_number_id=? AND (meta_template_id IS NULL OR meta_template_id="")', [t.name, n.phone_number_id], (e, row) => r(row)));
          if (fila) { await new Promise(r => db.run(`UPDATE plantillas SET meta_template_id=?, estado_meta=?, contenido=CASE WHEN contenido IS NULL OR contenido='' THEN ? ELSE contenido END, idioma=?, botones=?, header_type=?, header_image=COALESCE(?, header_image), phone_number_id=COALESCE(phone_number_id,?) WHERE id=?`, [t.id, estado, contenido, t.language || 'es', botonesJson, hdr.header_type, hdr.header_image, n.phone_number_id, fila.id], () => r())); cambios++; }
          else { await new Promise(r => db.run('INSERT INTO plantillas (nombre, categoria, contenido, phone_number_id, estado_meta, meta_template_id, idioma, botones, header_type, header_image) VALUES (?,?,?,?,?,?,?,?,?,?)', [t.name, t.category || 'General', contenido, n.phone_number_id, estado, t.id, t.language || 'es', botonesJson, hdr.header_type, hdr.header_image], () => r())); cambios++; }
        }
      } catch (e) { /* seguir con la siguiente WABA */ }
    }
    if (cambios) console.log('[PLANTILLAS] auto-sync: ' + cambios + ' actualizadas/importadas');
  } catch (e) { console.error('[PLANTILLAS] auto-sync:', e.message); }
}
setInterval(autoSyncPlantillasMeta, 30 * 60 * 1000);
setTimeout(autoSyncPlantillasMeta, 60 * 1000);

app.post('/api/plantillas/sync', auth, async (req, res) => {
  try {
    let importadas = 0, actualizadas = 0, errores = 0, sin_meta_id = 0;
    const avisos = [];
    const vistas = new Set(); // ids locales ya sincronizados desde el WABA

    // --- FASE 1: importar/actualizar desde el Administrador comercial (WABA) ---
    const wabas = await new Promise((resolve, reject) => {
      db.all(`SELECT phone_number_id, waba_id, token, nombre FROM numeros
              WHERE waba_id IS NOT NULL AND waba_id!='' AND token IS NOT NULL AND token!=''`,
        [], (e, rows) => e ? reject(e) : resolve(rows || []));
    });

    for (const n of wabas) {
      let next = `https://graph.facebook.com/v18.0/${n.waba_id}/message_templates?fields=id,name,status,category,language,components&limit=200`;
      try {
        while (next) {
          const r = await axios.get(next, { headers: { Authorization: 'Bearer ' + n.token } });
          for (const t of (r.data.data || [])) {
            const estado = META_STATUS_MAP[t.status] || String(t.status || '').toLowerCase() || 'pendiente';
            const body = (t.components || []).find(c => c.type === 'BODY');
            const contenido = (body && body.text) ? body.text : '';
            const categoria = t.category || 'General';
            // Botones de respuesta rapida (QUICK_REPLY): son los que el cliente toca
            // y con los que la Etapa C ramificara el flujo.
            const compBtns = (t.components || []).find(c => c.type === 'BUTTONS');
            const botones = compBtns && Array.isArray(compBtns.buttons)
              ? compBtns.buttons.filter(x => x.type === 'QUICK_REPLY').map(x => x.text)
              : [];
            const botonesJson = JSON.stringify(botones);
            const hdr = headerDeMeta(t.components);

            // Enlazar por meta_template_id; si no, adoptar una local con el mismo nombre aún sin enlazar
            let fila = await new Promise(resolve =>
              db.get('SELECT id FROM plantillas WHERE meta_template_id=?', [t.id], (e, row) => resolve(row)));
            if (!fila) {
              fila = await new Promise(resolve =>
                db.get('SELECT id FROM plantillas WHERE nombre=? AND (meta_template_id IS NULL OR meta_template_id="")',
                  [t.name], (e, row) => resolve(row)));
            }

            if (fila) {
              await new Promise(resolve => db.run(
                `UPDATE plantillas SET meta_template_id=?, estado_meta=?, categoria=?, contenido=?, idioma=?, botones=?,
                 header_type=?, header_image=COALESCE(?, header_image),
                 phone_number_id=COALESCE(phone_number_id,?) WHERE id=?`,
                [t.id, estado, categoria, contenido, t.language || 'es', botonesJson, hdr.header_type, hdr.header_image, n.phone_number_id, fila.id], () => resolve()));
              vistas.add(fila.id);
              actualizadas++;
            } else {
              const nuevo = await new Promise(resolve => db.run(
                'INSERT INTO plantillas (nombre, categoria, contenido, phone_number_id, estado_meta, meta_template_id, idioma, botones, header_type, header_image) VALUES (?,?,?,?,?,?,?,?,?,?)',
                [t.name, categoria, contenido, n.phone_number_id, estado, t.id, t.language || 'es', botonesJson, hdr.header_type, hdr.header_image], function () { resolve(this.lastID); }));
              vistas.add(nuevo);
              importadas++;
            }
          }
          next = (r.data.paging && r.data.paging.next) ? r.data.paging.next : null;
        }
      } catch (e) {
        errores++;
        avisos.push((n.nombre || n.waba_id) + ': ' + (e.response?.data?.error?.message || e.message));
      }
    }

    // --- FASE 2: refrescar por ID las locales que no vinieron de un WABA ---
    const restantes = await new Promise((resolve, reject) => {
      db.all(`SELECT id, meta_template_id, phone_number_id FROM plantillas`, [], (e, rows) => e ? reject(e) : resolve(rows || []));
    });
    for (const p of restantes) {
      if (vistas.has(p.id)) continue;
      if (!p.meta_template_id) { sin_meta_id++; continue; }
      const num = await new Promise((resolve) => {
        if (p.phone_number_id) {
          db.get('SELECT token FROM numeros WHERE phone_number_id=? AND token IS NOT NULL AND token!=""', [p.phone_number_id], (e, r) => resolve(r));
        } else {
          db.get('SELECT token FROM numeros WHERE token IS NOT NULL AND token!="" LIMIT 1', [], (e, r) => resolve(r));
        }
      });
      if (!num || !num.token) continue;
      try {
        const r = await axios.get(`https://graph.facebook.com/v18.0/${p.meta_template_id}`, {
          params: { fields: 'name,status,category' },
          headers: { Authorization: 'Bearer ' + num.token }
        });
        const estado = META_STATUS_MAP[r.data.status] || String(r.data.status || '').toLowerCase() || 'pendiente';
        await new Promise((resolve) => db.run('UPDATE plantillas SET estado_meta=? WHERE id=?', [estado, p.id], () => resolve()));
        actualizadas++;
      } catch (e) { errores++; }
    }

    if (!wabas.length) avisos.push('Ningún número tiene WABA ID + token configurado — no se pudo leer tu Administrador comercial.');
    res.json({ ok: true, importadas, actualizadas, sin_meta_id, errores, wabas: wabas.length, avisos });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Envia una difusion en segundo plano: manda la PLANTILLA (unica forma que Meta
// permite fuera de la ventana de 24h), registra el costo de cada envio y guarda
// los errores agrupados para que se vean, en vez de tragarselos.
async function ejecutarDifusion(difId, num, plantilla, contactos) {
  const nombrePlantilla = plantilla.nombre.toLowerCase().replace(/\s+/g, '_');
  const idioma = plantilla.idioma || 'es';
  let enviados = 0, fallidos = 0, costo = 0;
  const errores = {}; // mensaje de error -> cuantas veces

  for (const c of contactos) {
    try {
      await require('axios').post(
        'https://graph.facebook.com/v18.0/' + num.phone_number_id + '/messages',
        { messaging_product: 'whatsapp', to: c.telefono, type: 'template',
          template: { name: nombrePlantilla, language: { code: idioma },
            components: construirComponentesPlantilla(plantilla, { nombre: c.nombre, telefono: c.telefono }) } },
        { headers: { Authorization: 'Bearer ' + num.token } });
      const costoMsg = await calcularCosto(c.telefono, plantilla.categoria);
      db.run('INSERT INTO mensajes (numero_id, contacto, mensaje, direccion, tipo, categoria, facturable, costo_usd) VALUES (?,?,?,?,?,?,?,?)',
        [num.phone_number_id, c.telefono, '[Difusión: ' + plantilla.nombre + ']', 'saliente', 'plantilla', costoMsg.categoria, costoMsg.facturable, costoMsg.costo_usd]);
      enviados++; costo += costoMsg.costo_usd;
    } catch (e) {
      fallidos++;
      const msg = e.response?.data?.error?.message || e.message || 'Error desconocido';
      errores[msg] = (errores[msg] || 0) + 1;
    }
    // Progreso cada 10 envios, para poder seguirlo en vivo
    if ((enviados + fallidos) % 10 === 0) {
      db.run('UPDATE difusiones SET enviados=?, fallidos=?, costo_usd=? WHERE id=?', [enviados, fallidos, Number(costo.toFixed(4)), difId]);
    }
    await new Promise(r => setTimeout(r, 250)); // ritmo para no saturar la API de Meta
  }

  const listaErrores = Object.entries(errores).map(([mensaje, veces]) => ({ mensaje, veces }));
  db.run('UPDATE difusiones SET enviados=?, fallidos=?, costo_usd=?, estado=?, errores=? WHERE id=?',
    [enviados, fallidos, Number(costo.toFixed(4)), 'completado', JSON.stringify(listaErrores), difId]);
  console.log(`[DIFUSION ${difId}] ${enviados} enviados, ${fallidos} fallidos, $${costo.toFixed(4)} USD`);
}

app.post('/api/difusion', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const { nombre, filtro_etapa, numero_id, plantilla_id } = req.body;
  // El remarketing solo funciona con plantillas: el texto libre lo rechaza Meta
  // fuera de la ventana de 24h. Por eso ahora la plantilla es obligatoria.
  if (!plantilla_id) return res.status(400).json({ error: 'Selecciona una plantilla. La difusión por texto no llega a contactos fuera de la ventana de 24h.' });
  try {
    const plantilla = await new Promise(r => db.get('SELECT * FROM plantillas WHERE id=?', [plantilla_id], (e, x) => r(x)));
    if (!plantilla) return res.status(404).json({ error: 'Plantilla no encontrada' });
    if (plantilla.estado_meta !== 'aprobada') {
      return res.status(400).json({ error: `La plantilla "${plantilla.nombre}" no está aprobada por Meta (estado: ${plantilla.estado_meta}). Meta rechazará el envío.` });
    }
    const num = await resolverNumeroEnvio(req, numero_id);
    if (!num) return res.status(404).json({ error: 'No hay un número de WhatsApp configurado para enviar.' });
    if (!num.token) return res.status(400).json({ error: 'El número no tiene token de WhatsApp configurado.' });

    // Solo contactos de ESTE numero: antes mandaba (con costo real) a los contactos
    // de TODAS las sucursales sin importar desde que numero se lanzara.
    let query = 'SELECT telefono, MAX(nombre) nombre FROM contactos WHERE numero_id = ?';
    const params = [num.phone_number_id];
    if (filtro_etapa) { query += ' AND etapa=?'; params.push(filtro_etapa); }
    query += ' GROUP BY telefono';
    const contactos = await new Promise(r => db.all(query, params, (e, x) => r(x || [])));
    if (!contactos.length) return res.status(400).json({ error: 'No hay contactos que cumplan el filtro' });

    const difId = await new Promise((resolve, reject) => db.run(
      'INSERT INTO difusiones (nombre, mensaje, filtro_etapa, total, estado, phone_number_id, plantilla_id, categoria) VALUES (?,?,?,?,?,?,?,?)',
      [nombre || plantilla.nombre, '[Plantilla: ' + plantilla.nombre + ']', filtro_etapa || null, contactos.length, 'enviando', num.phone_number_id, plantilla_id, plantilla.categoria],
      function (e) { e ? reject(e) : resolve(this.lastID); }));

    // Responder ya; el envio corre en segundo plano y el frontend consulta el progreso
    res.json({ ok: true, difusion_id: difId, total: contactos.length });
    ejecutarDifusion(difId, num, plantilla, contactos).catch(e => {
      console.error('[DIFUSION ' + difId + '] error fatal:', e.message);
      db.run('UPDATE difusiones SET estado=?, errores=? WHERE id=?', ['error', JSON.stringify([{ mensaje: e.message, veces: 1 }]), difId]);
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Progreso de una difusion (para seguirla en vivo)
app.get('/api/difusion/:id', auth, (req, res) => {
  db.get('SELECT * FROM difusiones WHERE id=?', [req.params.id], (e, d) => {
    if (!d) return res.status(404).json({ error: 'No encontrada' });
    let errores = [];
    try { errores = JSON.parse(d.errores || '[]'); } catch (x) {}
    res.json({ ...d, errores });
  });
});

app.get('/api/difusiones', auth, (req, res) => {
  if (req.user.rol === 'supervisor') {
    db.all(`SELECT d.*, u.nombre as enviado_por FROM difusiones d 
            LEFT JOIN usuarios u ON d.phone_number_id = u.numero_id 
            ORDER BY d.created_at DESC LIMIT 50`, [], (err, rows) => res.json(rows || []));
  } else {
    db.all('SELECT * FROM difusiones WHERE phone_number_id=? ORDER BY created_at DESC LIMIT 20', [req.user.numero_id], (err, rows) => res.json(rows || []));
  }
});

// ==================== REMARKETING CON APROBACIÓN ====================
// La recepcionista arma una solicitud (plantilla + contactos). Se guarda como
// 'pendiente' y NO se envia hasta que su supervisor la apruebe. El supervisor ve
// contenido, costo estimado y # de contactos antes de aprobar.
function _getPlantilla(id) { return new Promise(r => db.get('SELECT * FROM plantillas WHERE id=?', [id], (e, x) => r(x))); }

// Busca la plantilla de envio de un workflow (para estimar costo y mostrar el
// mensaje al gerente). Recorre los pasos buscando un enviar_esperar/enviar_plantilla.
function _wfPlantillaDeEnvio(wf) {
  let pasos = []; try { pasos = JSON.parse(wf.pasos || '[]'); } catch (e) {}
  const buscar = (arr) => {
    for (const p of (arr || [])) {
      const pid = p.config && p.config.plantilla_id;
      if ((p.tipo === 'enviar_esperar' || p.tipo === 'enviar_plantilla') && pid) return pid;
      if (p.tipo === 'ramas' && p.config && Array.isArray(p.config.ramas)) {
        for (const rama of p.config.ramas) { const f = buscar(rama.pasos); if (f) return f; }
      }
    }
    return null;
  };
  return buscar(pasos);
}

// Inscribe un contacto en un workflow (mismo mecanismo que dispararWorkflows, directo).
async function wfInscribirContacto(wf, contacto) {
  const ya = await wfGet(`SELECT id FROM workflow_inscripciones WHERE workflow_id=? AND contacto_id=? AND (estado='activo' OR created_at > datetime('now','-24 hours')) LIMIT 1`, [wf.id, contacto.id]);
  if (ya) return false;
  const r = await wfRun('INSERT INTO workflow_inscripciones (workflow_id, contacto_id, telefono) VALUES (?,?,?)', [wf.id, contacto.id, contacto.telefono]);
  const insc = await wfGet('SELECT * FROM workflow_inscripciones WHERE id=?', [r.lastID]);
  await wfAvanzar(insc);
  return true;
}

// Mapa telefono -> [etiqueta_id], para filtrar contactos por etiqueta en el panel
app.get('/api/contactos-etiquetas', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? req.query.numero_id : req.user.numero_id;
  const cond = numero_id ? 'WHERE c.numero_id = ?' : '';
  const params = numero_id ? [numero_id] : [];
  db.all(`SELECT c.telefono, ce.etiqueta_id FROM contactos c JOIN contacto_etiquetas ce ON ce.contacto_id=c.id ${cond}`, params, (e, rows) => {
    const map = {};
    (rows || []).forEach(x => { (map[x.telefono] = map[x.telefono] || []).push(x.etiqueta_id); });
    res.json(map);
  });
});

// Workflows activos disponibles para remarketing (accesible a la recepcionista)
app.get('/api/remarketing/workflows', auth, requireRole('recepcionista', 'supervisor', 'admin'), async (req, res) => {
  const suc = req.user.rol === 'admin' ? null : req.user.sucursal;
  const wfs = await wfAll('SELECT id, nombre, sucursal FROM workflows WHERE activo=1');
  res.json((wfs || []).filter(w => !w.sucursal || !suc || w.sucursal === suc).map(w => ({ id: w.id, nombre: w.nombre })));
});

// Crear solicitud: puede ser una PLANTILLA o un WORKFLOW
app.post('/api/remarketing/solicitud', auth, requireRole('recepcionista', 'supervisor', 'admin'), async (req, res) => {
  const { tipo, plantilla_id, workflow_id, telefonos } = req.body;
  const esWorkflow = tipo === 'workflow';
  if (!esWorkflow && !plantilla_id) return res.status(400).json({ error: 'Selecciona una plantilla.' });
  if (esWorkflow && !workflow_id) return res.status(400).json({ error: 'Selecciona un workflow.' });
  if (!Array.isArray(telefonos) || !telefonos.length) return res.status(400).json({ error: 'Selecciona al menos un contacto.' });
  try {
    const num = await resolverNumeroEnvio(req, req.body.numero_id);
    const numero_id = num ? num.phone_number_id : req.user.numero_id;
    // Solo se aceptan contactos REALES del numero (evita mandar a numeros sueltos)
    const ph = telefonos.map(() => '?').join(',');
    const validos = await new Promise(r => db.all(
      `SELECT DISTINCT telefono FROM contactos WHERE telefono IN (${ph})` + (numero_id ? ' AND numero_id=?' : ''),
      numero_id ? [...telefonos, numero_id] : telefonos, (e, rows) => r((rows || []).map(x => x.telefono))));
    if (!validos.length) return res.status(400).json({ error: 'Ningún contacto válido seleccionado.' });

    let categoria = 'MARKETING', plNombre = null, plContenido = null, wfNombre = null;
    if (esWorkflow) {
      const workflow = await wfGet('SELECT * FROM workflows WHERE id=?', [workflow_id]);
      if (!workflow) return res.status(404).json({ error: 'Workflow no encontrado.' });
      wfNombre = workflow.nombre;
      const plId = _wfPlantillaDeEnvio(workflow);
      const plEnvio = plId ? await _getPlantilla(plId) : null;
      categoria = (plEnvio && plEnvio.categoria) || 'MARKETING';
      plNombre = plEnvio ? plEnvio.nombre : null;        // para mostrarle al gerente qué manda el workflow
      plContenido = plEnvio ? plEnvio.contenido : null;
    } else {
      const plantilla = await _getPlantilla(plantilla_id);
      if (!plantilla) return res.status(404).json({ error: 'Plantilla no encontrada.' });
      categoria = plantilla.categoria; plNombre = plantilla.nombre; plContenido = plantilla.contenido;
    }
    let costo = 0;
    for (const t of validos) { const c = await calcularCosto(t, categoria); costo += c.costo_usd; }
    const tc = parseFloat(await configGet('tipo_cambio_usd_mxn'));
    const costo_mxn = tc ? Number((costo * tc).toFixed(2)) : null;
    const id = await new Promise((resolve, reject) => db.run(
      `INSERT INTO remarketing_solicitudes (solicitante_id, solicitante_nombre, sucursal, numero_id, tipo, plantilla_id, plantilla_nombre, plantilla_contenido, workflow_id, workflow_nombre, categoria, telefonos, total_contactos, costo_usd, costo_mxn, estado)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pendiente')`,
      [req.user.id, req.user.nombre || '', req.user.sucursal || null, numero_id, esWorkflow ? 'workflow' : 'plantilla', esWorkflow ? null : plantilla_id, plNombre, plContenido, esWorkflow ? workflow_id : null, wfNombre, categoria, JSON.stringify(validos), validos.length, Number(costo.toFixed(4)), costo_mxn],
      function (e) { e ? reject(e) : resolve(this.lastID); }));
    res.json({ ok: true, id, total_contactos: validos.length, costo_usd: Number(costo.toFixed(4)), costo_mxn });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Lista para el gerente (pendientes primero), acotada a su sucursal
app.get('/api/remarketing/solicitudes', auth, requireRole('supervisor', 'admin'), (req, res) => {
  const esSuper = req.user.rol === 'supervisor';
  const cond = esSuper ? 'WHERE sucursal = ?' : '';
  const params = esSuper ? [req.user.sucursal] : [];
  db.all(`SELECT * FROM remarketing_solicitudes ${cond} ORDER BY (estado='pendiente') DESC, created_at DESC LIMIT 50`, params, (e, rows) => res.json(rows || []));
});

// Las propias solicitudes de la recepcionista (para ver el estado)
app.get('/api/remarketing/mis-solicitudes', auth, (req, res) => {
  db.all('SELECT id, tipo, plantilla_nombre, workflow_nombre, total_contactos, costo_usd, costo_mxn, estado, motivo, created_at, resolved_at FROM remarketing_solicitudes WHERE solicitante_id=? ORDER BY created_at DESC LIMIT 30', [req.user.id], (e, rows) => res.json(rows || []));
});

// Aprobar -> envia la plantilla a esos contactos (envio simple, en 2do plano)
app.post('/api/remarketing/solicitud/:id/aprobar', auth, requireRole('supervisor', 'admin'), async (req, res) => {
  try {
    const sol = await new Promise(r => db.get('SELECT * FROM remarketing_solicitudes WHERE id=?', [req.params.id], (e, x) => r(x)));
    if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada.' });
    if (req.user.rol === 'supervisor' && sol.sucursal !== req.user.sucursal) return res.status(403).json({ error: 'No es de tu sucursal.' });
    if (sol.estado !== 'pendiente') return res.status(400).json({ error: 'La solicitud ya fue ' + sol.estado + '.' });
    let telefonos = []; try { telefonos = JSON.parse(sol.telefonos || '[]'); } catch (e) {}

    // WORKFLOW: inscribir a los contactos (dispara el envio + ramas del workflow)
    if (sol.tipo === 'workflow') {
      const wf = await wfGet('SELECT * FROM workflows WHERE id=?', [sol.workflow_id]);
      if (!wf) return res.status(404).json({ error: 'El workflow ya no existe.' });
      if (!wf.activo) return res.status(400).json({ error: 'El workflow está apagado. Actívalo (admin → Automatizaciones) antes de aprobar.' });
      db.run("UPDATE remarketing_solicitudes SET estado='aprobada', aprobador_id=?, aprobador_nombre=?, resolved_at=CURRENT_TIMESTAMP WHERE id=?", [req.user.id, req.user.nombre || '', sol.id]);
      res.json({ ok: true, tipo: 'workflow', total: telefonos.length });
      (async () => {
        for (const tel of telefonos) {
          const c = await wfGet('SELECT id, telefono FROM contactos WHERE telefono=?', [tel]);
          if (c) { try { await wfInscribirContacto(wf, c); } catch (e) { console.error('[REMARKETING wf] inscribir ' + tel + ':', e.message); } }
        }
        console.log('[REMARKETING ' + sol.id + '] inscritos ' + telefonos.length + ' en workflow ' + wf.nombre);
      })();
      return;
    }

    // PLANTILLA: envio simple
    const plantilla = await _getPlantilla(sol.plantilla_id);
    if (!plantilla) return res.status(404).json({ error: 'La plantilla ya no existe.' });
    if (plantilla.estado_meta !== 'aprobada') return res.status(400).json({ error: `La plantilla "${plantilla.nombre}" no está aprobada por Meta (${plantilla.estado_meta}). Meta rechazará el envío.` });
    const num = await new Promise(r => db.get('SELECT * FROM numeros WHERE phone_number_id=?', [sol.numero_id], (e, x) => r(x)));
    if (!num || !num.token) return res.status(400).json({ error: 'El número no tiene token de WhatsApp configurado.' });
    const contactos = await new Promise(r => {
      if (!telefonos.length) return r([]);
      const ph = telefonos.map(() => '?').join(',');
      db.all(`SELECT telefono, MAX(nombre) nombre FROM contactos WHERE telefono IN (${ph}) GROUP BY telefono`, telefonos, (e, rows) => {
        const map = {}; (rows || []).forEach(x => map[x.telefono] = x.nombre);
        r(telefonos.map(t => ({ telefono: t, nombre: map[t] || null })));
      });
    });
    const difId = await new Promise((resolve, reject) => db.run(
      'INSERT INTO difusiones (nombre, mensaje, total, estado, phone_number_id, plantilla_id, categoria) VALUES (?,?,?,?,?,?,?)',
      ['Remarketing aprobado: ' + sol.plantilla_nombre, '[Plantilla: ' + sol.plantilla_nombre + ']', contactos.length, 'enviando', sol.numero_id, sol.plantilla_id, plantilla.categoria],
      function (e) { e ? reject(e) : resolve(this.lastID); }));
    db.run("UPDATE remarketing_solicitudes SET estado='aprobada', aprobador_id=?, aprobador_nombre=?, difusion_id=?, resolved_at=CURRENT_TIMESTAMP WHERE id=?", [req.user.id, req.user.nombre || '', difId, sol.id]);
    res.json({ ok: true, difusion_id: difId, total: contactos.length });
    ejecutarDifusion(difId, num, plantilla, contactos).catch(e => {
      console.error('[REMARKETING ' + sol.id + '] error:', e.message);
      db.run("UPDATE difusiones SET estado='error' WHERE id=?", [difId]);
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Rechazar (con motivo opcional)
app.post('/api/remarketing/solicitud/:id/rechazar', auth, requireRole('supervisor', 'admin'), (req, res) => {
  const { motivo } = req.body;
  db.get('SELECT * FROM remarketing_solicitudes WHERE id=?', [req.params.id], (e, sol) => {
    if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada.' });
    if (req.user.rol === 'supervisor' && sol.sucursal !== req.user.sucursal) return res.status(403).json({ error: 'No es de tu sucursal.' });
    if (sol.estado !== 'pendiente') return res.status(400).json({ error: 'La solicitud ya fue ' + sol.estado + '.' });
    db.run("UPDATE remarketing_solicitudes SET estado='rechazada', aprobador_id=?, aprobador_nombre=?, motivo=?, resolved_at=CURRENT_TIMESTAMP WHERE id=?", [req.user.id, req.user.nombre || '', motivo || null, sol.id], (er) => res.json({ ok: !er }));
  });
});

app.get('/api/reportes', auth, (req, res) => {
  const dias = parseInt(req.query.dias) || 7;
  // Una recepcionista solo ve su numero; supervisor/admin pueden ver todo o filtrar.
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? (req.query.numero_id || null) : req.user.numero_id;
  let where = 'WHERE timestamp >= datetime("now", "-" || ? || " days")';
  const params = ['entrante', 'saliente', dias];
  if (numero_id) { where += ' AND numero_id = ?'; params.push(numero_id); }
  db.all(`SELECT date(timestamp) as dia, numero_id, COUNT(*) as total, SUM(CASE WHEN direccion=? THEN 1 ELSE 0 END) as entrantes, SUM(CASE WHEN direccion=? THEN 1 ELSE 0 END) as salientes FROM mensajes ${where} GROUP BY dia, numero_id ORDER BY dia DESC`, params, (err, rows) => res.json(rows || []));
});

app.get('/api/reportes/etapas', auth, (req, res) => {
  const numero_id = (req.user.rol === 'supervisor' || req.user.rol === 'admin') ? (req.query.numero_id || null) : req.user.numero_id;
  const where = numero_id ? 'WHERE numero_id = ?' : '';
  const params = numero_id ? [numero_id] : [];
  db.all(`SELECT etapa, COUNT(*) as total FROM contactos ${where} GROUP BY etapa`, params, (err, rows) => res.json(rows || []));
});

// ==================== REPORTES FINANCIEROS ====================

// Tarifas y tipo de cambio
app.get('/api/tarifas', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const tarifas = await new Promise(r => db.all('SELECT pais, categoria, precio_usd, actualizado FROM tarifas_meta ORDER BY pais, categoria', [], (e, x) => r(x || [])));
  res.json({
    tarifas,
    tipo_cambio_usd_mxn: await configGet('tipo_cambio_usd_mxn'),
    sin_configurar: tarifas.filter(t => t.precio_usd == null).map(t => t.pais + '/' + t.categoria)
  });
});

app.put('/api/tarifas', auth, requireRole('admin'), async (req, res) => {
  const { tarifas, tipo_cambio_usd_mxn } = req.body;
  try {
    for (const t of (tarifas || [])) {
      await new Promise((resolve, reject) => db.run(
        `INSERT INTO tarifas_meta (pais, categoria, precio_usd, actualizado) VALUES (?,?,?,CURRENT_TIMESTAMP)
         ON CONFLICT(pais, categoria) DO UPDATE SET precio_usd=excluded.precio_usd, actualizado=CURRENT_TIMESTAMP`,
        [t.pais, String(t.categoria).toUpperCase(), t.precio_usd === '' || t.precio_usd == null ? null : Number(t.precio_usd)],
        e => e ? reject(e) : resolve()));
    }
    if (tipo_cambio_usd_mxn !== undefined) {
      await new Promise(resolve => db.run(
        `INSERT INTO configuracion (clave, valor) VALUES ('tipo_cambio_usd_mxn', ?)
         ON CONFLICT(clave) DO UPDATE SET valor=excluded.valor`, [String(tipo_cambio_usd_mxn)], () => resolve()));
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Estimador: cuanto costaria una difusion ANTES de lanzarla
app.post('/api/difusion/estimar', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const { filtro_etapa, plantilla_id } = req.body;
  try {
    const plantilla = plantilla_id
      ? await new Promise(r => db.get('SELECT nombre, categoria, estado_meta FROM plantillas WHERE id=?', [plantilla_id], (e, x) => r(x)))
      : null;

    // Mismo alcance que el envio real: contactos del numero desde el que se lanzaria.
    const num = await resolverNumeroEnvio(req, req.body.numero_id);
    let q = 'SELECT DISTINCT telefono FROM contactos WHERE numero_id = ?';
    const p = [num ? num.phone_number_id : '__sin_numero__'];
    if (filtro_etapa) { q += ' AND etapa=?'; p.push(filtro_etapa); }
    const contactos = await new Promise(r => db.all(q, p, (e, x) => r(x || [])));

    const categoria = plantilla ? String(plantilla.categoria || '').toUpperCase() : 'MARKETING';
    let facturables = 0, total_usd = 0, sin_tarifa = 0;
    const porPais = {};
    for (const c of contactos) {
      const costo = await calcularCosto(c.telefono, categoria);
      porPais[costo.pais] = (porPais[costo.pais] || 0) + 1;
      if (costo.facturable) { facturables++; total_usd += costo.costo_usd; }
      if (costo.facturable && !costo.tarifa_configurada) sin_tarifa++;
    }

    const tc = parseFloat(await configGet('tipo_cambio_usd_mxn'));
    const avisos = [];
    if (plantilla && plantilla.estado_meta !== 'aprobada') avisos.push(`La plantilla "${plantilla.nombre}" no esta aprobada por Meta (${plantilla.estado_meta}); Meta rechazara el envio.`);
    if (sin_tarifa) avisos.push(`${sin_tarifa} envio(s) sin tarifa configurada: el costo real sera mayor que el estimado.`);
    if (!plantilla) avisos.push('Sin plantilla: la difusion manda texto y Meta solo lo permite dentro de la ventana de 24h.');

    res.json({
      ok: true,
      total_contactos: contactos.length,
      facturables,
      gratis: contactos.length - facturables,
      categoria,
      costo_usd: Number(total_usd.toFixed(4)),
      costo_mxn: tc ? Number((total_usd * tc).toFixed(2)) : null,
      tipo_cambio: tc || null,
      por_pais: porPais,
      avisos
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Gasto historico por numero / sucursal
app.get('/api/reportes/gasto', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const dias = parseInt(req.query.dias) || 30;
  try {
    const filas = await new Promise(r => db.all(
      `SELECT m.numero_id,
              COALESCE(s.nombre, n.sucursal, 'Sin sucursal') sucursal,
              COALESCE(m.categoria,'-') categoria,
              COUNT(*) enviados,
              SUM(m.facturable) facturables,
              ROUND(SUM(m.costo_usd), 4) costo_usd
       FROM mensajes m
       LEFT JOIN numeros n ON n.phone_number_id = m.numero_id
       LEFT JOIN sucursales s ON s.phone_number_id = m.numero_id
       WHERE m.direccion='saliente' AND m.timestamp >= datetime('now', '-' || ? || ' days')
       GROUP BY m.numero_id, categoria
       ORDER BY costo_usd DESC`, [dias], (e, x) => r(x || [])));

    const tc = parseFloat(await configGet('tipo_cambio_usd_mxn'));
    const total_usd = filas.reduce((a, f) => a + (f.costo_usd || 0), 0);
    res.json({
      ok: true,
      dias,
      filas: filas.map(f => ({ ...f, costo_mxn: tc ? Number((f.costo_usd * tc).toFixed(2)) : null })),
      total_usd: Number(total_usd.toFixed(4)),
      total_mxn: tc ? Number((total_usd * tc).toFixed(2)) : null,
      tipo_cambio: tc || null
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ==================== SISTEMA DE CORTES (endpoints) ====================
function nz(v) { const n = Number(v); return isNaN(n) ? 0 : n; }

// ----- Bitacora del corte (auditoria para el gerente) -----
// riesgo: 0 = normal, 1 = revisar, 2 = alto (anulaciones, borrados, faltantes de caja, bajas de precio).
// Las escrituras van en fila (una tras otra) para que cada hash encadene con el anterior.
const _AUD_CAMPOS = ['fecha', 'usuario_id', 'usuario_nombre', 'rol', 'sucursal', 'numero_id', 'accion', 'entidad', 'entidad_id', 'resumen', 'antes', 'despues', 'riesgo', 'ip', 'hash_prev'];
function _audHash(f) { return require('crypto').createHash('sha256').update(_AUD_CAMPOS.map(k => f[k] == null ? '' : String(f[k])).join('|')).digest('hex'); }
let _audCola = Promise.resolve();
function auditarCorte(req, d) {
  _audCola = _audCola.then(async () => {
    try {
      const prev = await new Promise(r => db.get('SELECT hash FROM corte_auditoria ORDER BY id DESC LIMIT 1', [], (e, x) => r(x)));
      const f = {
        fecha: ahoraMX(), usuario_id: req.user.id || null, usuario_nombre: req.user.nombre || null, rol: req.user.rol || null,
        sucursal: d.sucursal || req.user.sucursal || null, numero_id: d.numero_id || req.user.numero_id || null,
        accion: d.accion, entidad: d.entidad, entidad_id: d.entidad_id || null, resumen: d.resumen || null,
        antes: d.antes ? JSON.stringify(d.antes) : null, despues: d.despues ? JSON.stringify(d.despues) : null,
        riesgo: d.riesgo || 0, ip: String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim() || null,
        hash_prev: (prev && prev.hash) || ''
      };
      f.hash = _audHash(f);
      const cols = Object.keys(f);
      await new Promise(r => db.run(`INSERT INTO corte_auditoria (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, cols.map(c => f[c]), e => { if (e) console.error('[AUDITORIA]', e.message); r(); }));
    } catch (e) { console.error('[AUDITORIA]', e.message); }
  });
  return _audCola;
}
const _audM = v => '$' + nz(v).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const _audPrim = n => String(n || '—').split(/\s+/).slice(0, 2).join(' ');
// Foto de un servicio con lo que importa para detectar cambios
function _svFoto(s) {
  if (!s) return null;
  return { fecha: s.fecha, tecnica: s.tecnica_nombre, cliente: s.cliente, tipo: s.tipo_servicio, servicio: s.servicio, precio: nz(s.precio),
    efectivo: nz(s.pago_efectivo), tarjeta: nz(s.pago_tarjeta), transferencia: nz(s.pago_transfer), anticipo: nz(s.pago_anticipo),
    propina_tarjeta: nz(s.propina_tarjeta), propina_transfer: nz(s.propina_transfer), pigmento: s.pigmento || null, cartuchos: s.cartuchos || null,
    anulado: !!s.anulado };
}
function _svPagoTxt(s) {
  const p = [['Efectivo', s.pago_efectivo], ['Tarjeta', s.pago_tarjeta], ['Transferencia', s.pago_transfer], ['Anticipo', s.pago_anticipo]].filter(x => nz(x[1]) > 0);
  return p.length ? p.map(x => x[0] + ' ' + _audM(x[1])).join(' + ') : 'sin pago';
}
// Cambio de un servicio ya registrado: riesgo alto si baja el precio o se mueve dinero de efectivo a otro metodo
function _svRiesgoEdicion(a, b) {
  if (nz(b.precio) < nz(a.precio) - 0.009) return 2;
  if (nz(b.pago_efectivo) < nz(a.pago_efectivo) - 0.009) return 2;
  return 1;
}

// Registrar un servicio realizado (fuente del corte). La comision se calcula sola.
app.post('/api/servicios', auth, requireRole('tecnica', 'recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const b = req.body || {};
    let tecnica_id, tecnica_nombre;
    if (req.user.rol === 'tecnica') { tecnica_id = req.user.id; tecnica_nombre = req.user.nombre; }
    else {
      tecnica_id = b.tecnica_id || null; tecnica_nombre = b.tecnica_nombre || null;
      if (tecnica_id && !tecnica_nombre) { const u = await new Promise(r => db.get('SELECT nombre FROM usuarios WHERE id=?', [tecnica_id], (e, x) => r(x))); tecnica_nombre = u && u.nombre; }
    }
    const numero_id = (req.user.rol === 'tecnica' || req.user.rol === 'recepcionista') ? req.user.numero_id : (b.numero_id || req.user.numero_id || null);
    let sucursal = (req.user.rol === 'tecnica' || req.user.rol === 'recepcionista') ? (req.user.sucursal || null) : (b.sucursal || req.user.sucursal || null);
    if (!sucursal && numero_id) { const n = await new Promise(r => db.get('SELECT sucursal FROM numeros WHERE phone_number_id=?', [numero_id], (e, x) => r(x))); sucursal = n && n.sucursal; }
    if (!b.servicio && !b.tipo_servicio) return res.status(400).json({ error: 'Falta el servicio' });
    if (req.user.rol === 'recepcionista') {
      // La recepcionista captura a nombre de una colaboradora de SU sucursal y no a futuro
      if (!tecnica_id) return res.status(400).json({ error: 'Elige la técnica que hizo el servicio' });
      const u = await colaboradorDelNumero(tecnica_id, numero_id, sucursal);
      if (!u) return res.status(403).json({ error: 'Esa técnica no es de tu sucursal' });
      tecnica_nombre = u.nombre;
      if (b.fecha && String(b.fecha).slice(0, 10) > hoyMX()) return res.status(400).json({ error: 'No se pueden registrar servicios con fecha futura' });
    }
    if (nz(b.precio) <= 0) return res.status(400).json({ error: 'Pon el precio cobrado' });
    const precio = nz(b.precio);
    const tasa = await tasaComision(b.tipo_servicio, sucursal, b.servicio);
    const comision = comisionServicio(precio, tasa);   // redondeada a centavos por servicio, como la columna Comisiones del Excel
    const campos = {
      sucursal, numero_id, tecnica_id, tecnica_nombre,
      cliente: b.cliente || null, contacto_id: b.contacto_id || null, telefono: b.telefono || null,
      tipo_servicio: b.tipo_servicio || null, servicio: b.servicio || null, precio,
      pago_efectivo: nz(b.pago_efectivo), pago_tarjeta: nz(b.pago_tarjeta), pago_transfer: nz(b.pago_transfer), pago_anticipo: nz(b.pago_anticipo),
      af_tarjeta: nz(b.af_tarjeta), af_transfer: nz(b.af_transfer),
      propina_tarjeta: nz(b.propina_tarjeta), propina_transfer: nz(b.propina_transfer),
      pigmento: b.pigmento || null, cartuchos: b.cartuchos || null, observaciones: b.observaciones || null,
      comision, comision_tasa: tasa, creado_por: req.user.id
    };
    campos.fecha = b.fecha ? (String(b.fecha).length === 10 ? b.fecha + ' ' + ahoraMX().slice(11) : b.fecha) : ahoraMX();
    const cols = Object.keys(campos);
    const sql = `INSERT INTO servicios (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
    const vals = cols.map(c => campos[c]);
    const id = await new Promise((resolve, reject) => db.run(sql, vals, function (e) { e ? reject(e) : resolve(this.lastID); }));
    res.json({ ok: true, id, comision, tasa });
    const pasado = campos.fecha.slice(0, 10) < hoyMX();
    auditarCorte(req, { sucursal, numero_id, accion: 'crear', entidad: 'servicio', entidad_id: id, riesgo: pasado ? 1 : 0, despues: _svFoto(campos),
      resumen: `Registró servicio de ${_audPrim(tecnica_nombre)}: ${campos.servicio || campos.tipo_servicio} ${_audM(precio)} (${_svPagoTxt(campos)})` +
        (campos.cliente ? ` · clienta ${campos.cliente}` : '') + (pasado ? ` · con fecha pasada ${campos.fecha.slice(0, 10)}` : '') });
    programarSyncCorte();
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Listar servicios (scope por rol: tecnica=los suyos, recepcionista=su numero, admin/supervisor=filtros)
app.get('/api/servicios', auth, (req, res) => {
  const { desde, hasta, tecnica_id, numero_id } = req.query;
  const w = ['anulado=0']; const p = [];
  if (req.user.rol === 'tecnica') { w.push('tecnica_id=?'); p.push(req.user.id); }
  else if (req.user.rol === 'recepcionista') { w.push('numero_id=?'); p.push(req.user.numero_id); }
  else { if (numero_id) { w.push('numero_id=?'); p.push(numero_id); } if (tecnica_id) { w.push('tecnica_id=?'); p.push(tecnica_id); } }
  if (desde) { w.push('date(fecha)>=date(?)'); p.push(desde); }
  if (hasta) { w.push('date(fecha)<=date(?)'); p.push(hasta); }
  db.all(`SELECT * FROM servicios WHERE ${w.join(' AND ')} ORDER BY fecha DESC LIMIT 1000`, p, (e, rows) =>
    e ? res.status(500).json({ error: e.message }) : res.json({ ok: true, servicios: rows || [] }));
});

// Anular un servicio (la tecnica solo puede anular los suyos)
app.post('/api/servicios/:id/anular', auth, requireRole('tecnica', 'recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const s = await new Promise(r => db.get('SELECT * FROM servicios WHERE id=?', [req.params.id], (e, x) => r(x)));
    if (!s || s.anulado) return res.json({ ok: true, anulados: 0 });
    if (req.user.rol === 'tecnica' && s.tecnica_id !== req.user.id) return res.status(403).json({ error: 'Ese servicio no es tuyo' });
    if (req.user.rol === 'recepcionista' && s.numero_id !== req.user.numero_id) return res.status(403).json({ error: 'Ese servicio no es de tu sucursal' });
    const motivo = String((req.body && req.body.motivo) || '').trim().slice(0, 200);
    await new Promise((resolve, reject) => db.run("UPDATE servicios SET anulado=1, sheet_estado='pendiente', updated_at=CURRENT_TIMESTAMP WHERE id=?", [s.id], e => e ? reject(e) : resolve()));
    res.json({ ok: true, anulados: 1 });
    auditarCorte(req, { sucursal: s.sucursal, numero_id: s.numero_id, accion: 'anular', entidad: 'servicio', entidad_id: s.id, riesgo: 2, antes: _svFoto(s),
      resumen: `Anuló servicio de ${_audPrim(s.tecnica_nombre)}: ${s.servicio || s.tipo_servicio || ''} ${_audM(s.precio)} del ${String(s.fecha).slice(0, 10)}` + (motivo ? ` · motivo: ${motivo}` : ' · sin motivo') });
    programarSyncCorte();
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Mi corte (tecnica): sus servicios del periodo + comisiones, propinas, sueldo, bonos y subtotal a cobrar.
app.get('/api/corte/mi-corte', auth, requireRole('tecnica', 'recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const tid = (req.user.rol === 'tecnica') ? req.user.id : (req.query.tecnica_id || req.user.id);
    const { desde, hasta } = req.query;
    const w = ['anulado=0', 'tecnica_id=?']; const p = [tid];
    if (desde) { w.push('date(fecha)>=date(?)'); p.push(desde); }
    if (hasta) { w.push('date(fecha)<=date(?)'); p.push(hasta); }
    const servicios = await new Promise(r => db.all(`SELECT * FROM servicios WHERE ${w.join(' AND ')} ORDER BY fecha`, p, (e, x) => r(x || [])));
    const vendido = servicios.reduce((a, s) => a + nz(s.precio), 0);
    const comisiones = servicios.reduce((a, s) => a + nz(s.comision), 0);
    const propinas = servicios.reduce((a, s) => a + nz(s.propina_tarjeta) + nz(s.propina_transfer), 0);
    const u = await new Promise(r => db.get('SELECT nombre, nombre_corte, sueldo_base, tipo_pago, rol, numero_id, sucursal FROM usuarios WHERE id=?', [tid], (e, x) => r(x || {})));
    const aj = await new Promise(r => db.get('SELECT * FROM corte_ajustes WHERE colaborador_id=? AND periodo_inicio=? AND periodo_fin=?', [tid, desde || '', hasta || ''], (e, x) => r(x || null)));
    const sueldo = aj ? nz(aj.sueldo) : nz(u.sueldo_base);
    // Comisiones externas (tipo Comisión) que le registraron en CUALQUIER sucursal, por id o por su nombre
    const nombres = [u.nombre, u.nombre_corte].map(_normNombre).filter(Boolean);
    const wp = ["COALESCE(anulado,0)=0", "tipo IN ('Comisión','Bono semanal','Bono mensual')"]; const pp = [];
    if (desde) { wp.push('date(fecha)>=date(?)'); pp.push(desde); }
    if (hasta) { wp.push('date(fecha)<=date(?)'); pp.push(hasta); }
    const extras = (await new Promise(r => db.all(`SELECT * FROM corte_pagos WHERE ${wp.join(' AND ')} ORDER BY fecha`, pp, (e, x) => r(x || []))))
      .filter(p => p.colaborador_id ? p.colaborador_id === Number(tid) : nombres.includes(_normNombre(p.colaborador_nombre)));
    const sumT = t => Math.round(extras.filter(p => p.tipo === t).reduce((a, p) => a + nz(p.cantidad), 0) * 100) / 100;
    const comision_extra = sumT('Comisión'), bono_ext_semanal = sumT('Bono semanal'), bono_ext_mensual = sumT('Bono mensual');
    // bono semanal: el de la tabla (recepcionista) salvo que se haya fijado a mano en Ajustar
    let bonoTabla = 0;
    if (u.rol === 'recepcionista' && desde && hasta && (u.numero_id || u.sucursal)) {
      const tot = await new Promise(r => db.get('SELECT COALESCE(SUM(precio),0) v FROM servicios WHERE anulado=0 AND numero_id=? AND date(fecha) BETWEEN date(?) AND date(?)', [u.numero_id, desde, hasta], (e, x) => r(x || {})));
      bonoTabla = (await bonoDeSucursal(u.sucursal, nz(tot.v), semanaDe(desde).desde)).bono;
    }
    const bono_semanal = (!aj || aj.bono_auto) ? bonoTabla : nz(aj.bono_semanal), bono_mensual = aj ? nz(aj.bono_mensual) : 0;
    const retardos = aj ? nz(aj.retardos) : 0, multas = aj ? nz(aj.multas) : 0, pre_pago = aj ? nz(aj.pre_pago) : 0, propinasAj = aj ? nz(aj.propinas) : 0;
    const totalPropinas = propinas + propinasAj;
    const comisionesTot = comisiones + comision_extra;
    const subtotal = comisionesTot + sueldo + totalPropinas + bono_semanal + bono_mensual + bono_ext_semanal + bono_ext_mensual - retardos - multas - pre_pago;
    res.json({ ok: true, colaborador: u.nombre, desde, hasta, num_servicios: servicios.length, vendido, comisiones: comisionesTot, comisiones_servicios: comisiones, comision_extra,
      comisiones_externas: extras.map(p => ({ fecha: p.fecha, sucursal: p.sucursal, cantidad: p.cantidad, tipo: p.tipo })), bono_ext_semanal, bono_ext_mensual,
      propinas: totalPropinas, sueldo, bono_semanal, bono_mensual, retardos, multas, pre_pago, subtotal, servicios });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Egresos (gastos) para el corte de caja
app.post('/api/corte/egresos', auth, requireRole('recepcionista', 'admin', 'supervisor'), (req, res) => {
  const b = req.body || {};
  const numero_id = (req.user.rol === 'recepcionista') ? req.user.numero_id : (b.numero_id || req.user.numero_id || null);
  const fechaEg = b.fecha ? (String(b.fecha).length === 10 ? b.fecha + ' ' + ahoraMX().slice(11) : b.fecha) : ahoraMX();
  const sucEg = b.sucursal || req.user.sucursal || null;
  db.run('INSERT INTO corte_egresos (sucursal,numero_id,concepto,cantidad,tipo,creado_por,fecha) VALUES (?,?,?,?,?,?,?)',
    [sucEg, numero_id, b.concepto || null, nz(b.cantidad), b.tipo || 'Efectivo', req.user.id, fechaEg],
    function (e) {
      if (e) return res.status(500).json({ error: e.message });
      res.json({ ok: true, id: this.lastID });
      auditarCorte(req, { sucursal: sucEg, numero_id, accion: 'crear', entidad: 'egreso', entidad_id: this.lastID, riesgo: fechaEg.slice(0, 10) < hoyMX() ? 1 : 0,
        despues: { fecha: fechaEg, concepto: b.concepto || null, cantidad: nz(b.cantidad), tipo: b.tipo || 'Efectivo' },
        resumen: `Registró gasto: ${b.concepto || '—'} ${_audM(b.cantidad)} (${b.tipo || 'Efectivo'})` + (fechaEg.slice(0, 10) < hoyMX() ? ` · con fecha pasada ${fechaEg.slice(0, 10)}` : '') });
      programarSyncCorte();
    });
});
app.get('/api/corte/egresos', auth, requireRole('recepcionista', 'admin', 'supervisor'), (req, res) => {
  const w = ['COALESCE(anulado,0)=0']; const p = [];
  if (req.user.rol === 'recepcionista') { w.push('numero_id=?'); p.push(req.user.numero_id); }
  else if (req.query.numero_id) { w.push('numero_id=?'); p.push(req.query.numero_id); }
  if (req.query.desde) { w.push('date(fecha)>=date(?)'); p.push(req.query.desde); }
  if (req.query.hasta) { w.push('date(fecha)<=date(?)'); p.push(req.query.hasta); }
  db.all('SELECT * FROM corte_egresos' + (w.length ? ' WHERE ' + w.join(' AND ') : '') + ' ORDER BY fecha DESC LIMIT 500', p,
    (e, rows) => e ? res.status(500).json({ error: e.message }) : res.json({ ok: true, egresos: rows || [] }));
});
app.post('/api/corte/egresos/:id/borrar', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  const soloSuyo = req.user.rol === 'recepcionista';
  const ant = await new Promise(r => db.get('SELECT * FROM corte_egresos WHERE id=? AND COALESCE(anulado,0)=0' + (soloSuyo ? ' AND numero_id=?' : ''), soloSuyo ? [req.params.id, req.user.numero_id] : [req.params.id], (e, x) => r(x)));
  if (!ant) return res.json({ ok: true, borrados: 0 });
  db.run("UPDATE corte_egresos SET anulado=1, sheet_estado='pendiente' WHERE id=?", [ant.id],
    function (e) {
      if (e) return res.status(500).json({ error: e.message });
      res.json({ ok: true, borrados: this.changes });
      auditarCorte(req, { sucursal: ant.sucursal, numero_id: ant.numero_id, accion: 'borrar', entidad: 'egreso', entidad_id: ant.id, riesgo: 2,
        antes: { fecha: ant.fecha, concepto: ant.concepto, cantidad: nz(ant.cantidad), tipo: ant.tipo },
        resumen: `Borró gasto: ${ant.concepto || '—'} ${_audM(ant.cantidad)} del ${String(ant.fecha).slice(0, 10)}` });
      programarSyncCorte();
    });
});

// Fecha/hora local de Mexico (UTC-6, sin horario de verano desde 2022) 'YYYY-MM-DD HH:MM:SS'.
// CURRENT_TIMESTAMP de SQLite es UTC: en la noche ya seria "manana" y el corte del dia se desfasaria.
function ahoraMX() { return new Date(Date.now() - 6 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19); }
function hoyMX() { return ahoraMX().slice(0, 10); }

// Numero (y sucursal) sobre el que opera el corte: recepcionista = el suyo; admin/supervisor = ?numero_id
async function numeroCorte(req) {
  const numero_id = req.user.rol === 'recepcionista' ? req.user.numero_id : (req.query.numero_id || (req.body && req.body.numero_id) || req.user.numero_id || null);
  const n = numero_id ? await new Promise(r => db.get('SELECT sucursal FROM numeros WHERE phone_number_id=?', [numero_id], (e, x) => r(x))) : null;
  return { numero_id, sucursal: (n && n.sucursal) || req.user.sucursal || null };
}

// Corte de caja de un dia: servicios palomeados por las tecnicas + egresos.
async function calcularCorteDia(numero_id, fecha) {
  const servicios = await new Promise(r => db.all('SELECT * FROM servicios WHERE anulado=0 AND numero_id=? AND date(fecha)=date(?) ORDER BY fecha', [numero_id, fecha], (e, x) => r(x || [])));
  const egresos = await new Promise(r => db.all('SELECT * FROM corte_egresos WHERE numero_id=? AND COALESCE(anulado,0)=0 AND date(fecha)=date(?) ORDER BY fecha', [numero_id, fecha], (e, x) => r(x || [])));
  const r2 = n => Math.round(n * 100) / 100;
  const sum = (arr, f) => r2(arr.reduce((a, x) => a + nz(f(x)), 0));
  const t = {
    total_vendido: sum(servicios, s => s.precio),
    servicio_efectivo: sum(servicios, s => s.pago_efectivo),
    servicio_tarjeta: sum(servicios, s => s.pago_tarjeta),
    servicio_transfer: sum(servicios, s => s.pago_transfer),
    anticipos_aplicados: sum(servicios, s => s.pago_anticipo),
    af_tarjeta: sum(servicios, s => s.af_tarjeta),
    af_transfer: sum(servicios, s => s.af_transfer),
    propina_tarjeta: sum(servicios, s => s.propina_tarjeta),
    propina_transfer: sum(servicios, s => s.propina_transfer),
    egresos_efectivo: sum(egresos.filter(e => (e.tipo || 'Efectivo') === 'Efectivo'), e => e.cantidad),
    egresos_transfer: sum(egresos.filter(e => e.tipo === 'Transferencia'), e => e.cantidad),
    comisiones: sum(servicios, s => s.comision)
  };
  t.egresos_total = r2(t.egresos_efectivo + t.egresos_transfer);
  t.efectivo_neto = r2(t.servicio_efectivo - t.egresos_efectivo);                    // lo que debe haber en caja
  t.tarjeta_neto = r2(t.servicio_tarjeta + t.propina_tarjeta + t.af_tarjeta);         // lo que marca la terminal
  t.transfer_neto = r2(t.servicio_transfer + t.propina_transfer + t.af_transfer - t.egresos_transfer);
  const porT = {};
  servicios.forEach(s => {
    const k = s.tecnica_id || 0;
    porT[k] = porT[k] || { tecnica_id: s.tecnica_id, tecnica: s.tecnica_nombre || 'Sin técnica', servicios: 0, vendido: 0, comision: 0, propinas: 0 };
    porT[k].servicios++; porT[k].vendido = r2(porT[k].vendido + nz(s.precio)); porT[k].comision = r2(porT[k].comision + nz(s.comision));
    porT[k].propinas = r2(porT[k].propinas + nz(s.propina_tarjeta) + nz(s.propina_transfer));
  });
  return { servicios, egresos, totales: t, por_tecnica: Object.values(porT) };
}

app.get('/api/corte/dia', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const { numero_id, sucursal } = await numeroCorte(req);
    if (!numero_id) return res.status(400).json({ error: 'Selecciona un número/sucursal' });
    const fecha = req.query.fecha || hoyMX();
    const c = await calcularCorteDia(numero_id, fecha);
    const cierre = await new Promise(r => db.get('SELECT * FROM corte_cierres WHERE numero_id=? AND fecha=?', [numero_id, fecha], (e, x) => r(x || null)));
    res.json({ ok: true, fecha, numero_id, sucursal, ...c, cierre });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Cerrar el corte del dia: la recepcionista cuenta el efectivo fisico y se guarda la diferencia.
// Se puede volver a cerrar (sobrescribe) si hubo correcciones despues.
app.post('/api/corte/cerrar', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const { numero_id, sucursal } = await numeroCorte(req);
    if (!numero_id) return res.status(400).json({ error: 'Selecciona un número/sucursal' });
    const fecha = req.body.fecha || hoyMX();
    const { totales: t } = await calcularCorteDia(numero_id, fecha);
    const contado = nz(req.body.efectivo_contado);
    const diferencia = Math.round((contado - t.efectivo_neto) * 100) / 100;
    const previo = await new Promise(r => db.get('SELECT * FROM corte_cierres WHERE numero_id=? AND fecha=?', [numero_id, fecha], (e, x) => r(x || null)));
    const fotoCierre = x => x && { efectivo_esperado: nz(x.efectivo_esperado), efectivo_contado: nz(x.efectivo_contado), diferencia: nz(x.diferencia), total_vendido: nz(x.total_vendido), notas: x.notas || null };
    auditarCorte(req, { sucursal, numero_id, accion: previo ? 'recerrar' : 'cerrar', entidad: 'cierre', entidad_id: previo ? previo.id : null,
      riesgo: diferencia < -0.009 ? 2 : (previo ? 1 : 0), antes: fotoCierre(previo),
      despues: { efectivo_esperado: t.efectivo_neto, efectivo_contado: contado, diferencia, total_vendido: t.total_vendido, notas: req.body.notas || null },
      resumen: `${previo ? 'Volvió a cerrar' : 'Cerró'} la caja del ${fecha}: esperado ${_audM(t.efectivo_neto)}, contó ${_audM(contado)}` +
        (Math.abs(diferencia) >= 0.01 ? ` · ${diferencia < 0 ? 'FALTANTE' : 'sobrante'} ${_audM(Math.abs(diferencia))}` : ' · cuadra') +
        (previo ? ` (antes había contado ${_audM(previo.efectivo_contado)})` : '') });
    db.run(`INSERT INTO corte_cierres (sucursal, numero_id, fecha, total_vendido, efectivo_esperado, efectivo_contado, diferencia, tarjeta, transferencias, egresos, notas, cerrado_por, cerrado_por_nombre)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(numero_id, fecha) DO UPDATE SET total_vendido=excluded.total_vendido, efectivo_esperado=excluded.efectivo_esperado,
              efectivo_contado=excluded.efectivo_contado, diferencia=excluded.diferencia, tarjeta=excluded.tarjeta, transferencias=excluded.transferencias,
              egresos=excluded.egresos, notas=excluded.notas, cerrado_por=excluded.cerrado_por, cerrado_por_nombre=excluded.cerrado_por_nombre, updated_at=CURRENT_TIMESTAMP`,
      [sucursal, numero_id, fecha, t.total_vendido, t.efectivo_neto, contado, diferencia, t.tarjeta_neto, t.transfer_neto, t.egresos_total, req.body.notas || null, req.user.id, req.user.nombre || null],
      e => e ? res.status(500).json({ error: e.message }) : res.json({ ok: true, fecha, efectivo_esperado: t.efectivo_neto, efectivo_contado: contado, diferencia }));
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ==================== CORTE SEMANAL (como "CORTE POR FECHA" de la hoja) ====================
// Totales del periodo, nomina por colaborador (comisiones + sueldo + propinas + bonos
// - retardos - multas - pre-pago, con pagado/pendiente), gastos fijos, comision bancaria,
// utilidad y efectivo/tarjeta por dia.
const DIAS_ES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
app.get('/api/corte/semana', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const { numero_id, sucursal } = await numeroCorte(req);
    if (!numero_id) return res.status(400).json({ error: 'Selecciona un número/sucursal' });
    const { desde, hasta } = req.query;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde || '') || !/^\d{4}-\d{2}-\d{2}$/.test(hasta || '')) return res.status(400).json({ error: 'Fechas inválidas' });
    const q = (sql, p) => new Promise(r => db.all(sql, p, (e, x) => r(x || [])));
    const g = (sql, p) => new Promise(r => db.get(sql, p, (e, x) => r(x || null)));
    const r2 = n => Math.round(n * 100) / 100;
    const sum = (arr, f) => r2(arr.reduce((a, x) => a + nz(f(x)), 0));
    const rango = [numero_id, desde, hasta];
    const servicios = await q('SELECT * FROM servicios WHERE anulado=0 AND numero_id=? AND date(fecha) BETWEEN date(?) AND date(?) ORDER BY fecha', rango);
    const egresos = await q('SELECT * FROM corte_egresos WHERE numero_id=? AND COALESCE(anulado,0)=0 AND date(fecha) BETWEEN date(?) AND date(?) ORDER BY fecha', rango);
    // Como el Excel (pestaña Cortes): en "Comisiones Externas" solo 'Pagado' es dinero entregado; 'Comisión' es una
    // comisión extra que se SUMA a las comisiones del colaborador (columna Comisiones = servicios + 'Comisión').
    // 'Bono semanal' / 'Bono mensual' (v1.17): bono extra que se SUMA a los bonos del colaborador; tampoco es dinero entregado.
    const movs = await q("SELECT * FROM corte_pagos WHERE numero_id=? AND COALESCE(anulado,0)=0 AND COALESCE(tipo,'Pagado') IN ('Pagado','Comisión','Bono semanal','Bono mensual') AND date(fecha) BETWEEN date(?) AND date(?) ORDER BY fecha", rango);
    const pagos = movs.filter(p => (p.tipo || 'Pagado') === 'Pagado');
    const comisionesExtra = movs.filter(p => p.tipo === 'Comisión');
    const bonosExtSem = movs.filter(p => p.tipo === 'Bono semanal'), bonosExtMes = movs.filter(p => p.tipo === 'Bono mensual');
    const fijos = (await g('SELECT * FROM corte_fijos WHERE numero_id=? AND periodo_inicio=? AND periodo_fin=?', rango)) || { materia_prima: 0, impulso: 0, renta: 0, corporativo: 0 };
    const tbRaw = parseFloat(await configGet('corte_tasa_banco'));
    const tasa_banco = isNaN(tbRaw) ? 0.025 : tbRaw;

    const t = {
      total_semana: sum(servicios, s => s.precio),
      efectivo: sum(servicios, s => s.pago_efectivo),
      tarjeta: sum(servicios, s => s.pago_tarjeta),
      anticipos: sum(servicios, s => s.pago_anticipo),
      transferencias: sum(servicios, s => s.pago_transfer),
      af_tarjeta: sum(servicios, s => s.af_tarjeta),
      af_transfer: sum(servicios, s => s.af_transfer),
      propina_tarjeta: sum(servicios, s => s.propina_tarjeta),
      propina_transfer: sum(servicios, s => s.propina_transfer),
      comisiones_servicios: sum(servicios, s => s.comision),
      gastos: sum(egresos, e => e.cantidad),
      gastos_efectivo: sum(egresos.filter(e => (e.tipo || 'Efectivo') === 'Efectivo'), e => e.cantidad)
    };

    // Bono de la sucursal segun la venta del periodo (pestaña "Bonos" del Excel). Se le suma SOLO a la(s) recepcionista(s)
    // de la sucursal, como la fila "Bono Semanal" de Comisiones Externas. Si alguien lo fija a mano en "Ajustar", manda eso.
    const { grupo, bono: bono_sucursal, siguiente: bono_siguiente } = await bonoDeSucursal(sucursal, t.total_semana, semanaDe(desde).desde);

    // Colaboradores: usuarios de la sucursal (tecnicas y recepcionistas) + quien tenga servicios en el periodo
    // + quien tenga comisiones externas / pagos aqui aunque sea de OTRA sucursal (se reconoce por nombre).
    const usuarios = await q("SELECT id, nombre, nombre_corte, rol, sueldo_base, sucursal FROM usuarios WHERE (numero_id=? OR sucursal=?) AND rol IN ('tecnica','recepcionista')", [numero_id, sucursal]);
    const cols = new Map(usuarios.map(u => [u.id, u]));
    const porNombre = new Map();   // nombre normalizado -> clave en cols
    const indexar = (k, u) => [u.nombre, u.nombre_corte].forEach(x => { const nn = _normNombre(x); if (nn && !porNombre.has(nn)) porNombre.set(nn, k); });
    cols.forEach((u, k) => indexar(k, u));
    servicios.forEach(s => {
      if (s.tecnica_id && !cols.has(s.tecnica_id)) { const u = { id: s.tecnica_id, nombre: s.tecnica_nombre, rol: 'tecnica', sueldo_base: 0, de_fuera: true }; cols.set(s.tecnica_id, u); indexar(s.tecnica_id, u); }
      // colaborador sin usuario en la app (p. ej. importado del Excel): se muestra por nombre, solo lectura
      const nn = _normNombre(s.tecnica_nombre);
      if (!s.tecnica_id && nn && !cols.has('n:' + nn)) { const u = { id: null, nombre: String(s.tecnica_nombre).trim(), rol: 'tecnica', sueldo_base: 0, sin_usuario: true, nn }; cols.set('n:' + nn, u); if (!porNombre.has(nn)) porNombre.set(nn, 'n:' + nn); }
    });
    // Dueña de cada movimiento: por id; si no trae id (Excel / nombre libre), por nombre en esta sucursal y luego en TODAS.
    const todos = await q("SELECT id, nombre, nombre_corte, rol, sucursal FROM usuarios WHERE rol IN ('tecnica','recepcionista','supervisor')", []);
    const dueno = new Map();
    for (const p of movs) {
      let k = null;
      if (p.colaborador_id) {
        if (cols.has(p.colaborador_id)) k = p.colaborador_id;
        else { const u = todos.find(x => x.id === p.colaborador_id); if (u) { k = u.id; cols.set(k, { id: u.id, nombre: u.nombre, nombre_corte: u.nombre_corte, rol: u.rol, sueldo_base: 0, otra_sucursal: u.sucursal || 'otra sucursal' }); indexar(k, cols.get(k)); } }
      }
      if (k === null) {
        const nn = _normNombre(p.colaborador_nombre);
        if (porNombre.has(nn)) k = porNombre.get(nn);
        else {
          const u = todos.find(x => _normNombre(x.nombre) === nn || (x.nombre_corte && _normNombre(x.nombre_corte) === nn));
          if (u) { k = cols.has(u.id) ? u.id : (cols.set(u.id, { id: u.id, nombre: u.nombre, nombre_corte: u.nombre_corte, rol: u.rol, sueldo_base: 0, otra_sucursal: u.sucursal || 'otra sucursal' }), indexar(u.id, cols.get(u.id)), u.id); }
          else if (nn) { k = 'n:' + nn; if (!cols.has(k)) cols.set(k, { id: null, nombre: String(p.colaborador_nombre).trim(), rol: 'tecnica', sueldo_base: 0, sin_usuario: true, nn }); porNombre.set(nn, k); }
        }
      }
      dueno.set(p.id, k);
    }
    // ajustes de ESTA sucursal (una colaboradora de otra sucursal no arrastra aqui su sueldo ni sus ajustes de alla)
    const ajustes = await q('SELECT * FROM corte_ajustes WHERE periodo_inicio=? AND periodo_fin=? AND (sucursal=? OR sucursal IS NULL)', [desde, hasta, sucursal]);
    const ajMap = new Map(ajustes.map(a => [a.colaborador_id, a]));

    const nomina = [...cols.entries()].map(([clave, u]) => {
      const sv = u.sin_usuario ? servicios.filter(s => !s.tecnica_id && _normNombre(s.tecnica_nombre) === u.nn) : servicios.filter(s => s.tecnica_id === u.id);
      const aj = u.sin_usuario || u.otra_sucursal ? null : ajMap.get(u.id);
      const deEsta = p => dueno.get(p.id) === clave;
      const comExtra = sum(comisionesExtra.filter(deEsta), p => p.cantidad);
      const bonoExtS = sum(bonosExtSem.filter(deEsta), p => p.cantidad), bonoExtM = sum(bonosExtMes.filter(deEsta), p => p.cantidad);
      const bonoAuto = (u.rol === 'recepcionista' && !u.otra_sucursal && !u.sin_usuario && !u.de_fuera) ? bono_sucursal : 0;
      const bonoSigueTabla = !aj || !!aj.bono_auto;
      const n = {
        colaborador_id: u.id, nombre: u.nombre, rol: u.rol, servicios: sv.length, vendido: sum(sv, s => s.precio),
        comisiones: r2(sum(sv, s => s.comision) + comExtra), comisiones_servicios: sum(sv, s => s.comision), comision_extra: comExtra,
        propinas_servicios: sum(sv, s => nz(s.propina_tarjeta) + nz(s.propina_transfer)),
        sueldo: aj ? nz(aj.sueldo) : nz(u.sueldo_base),
        retardos: aj ? nz(aj.retardos) : 0, multas: aj ? nz(aj.multas) : 0,
        propinas_extra: aj ? nz(aj.propinas) : 0,
        bono_semanal: bonoSigueTabla ? bonoAuto : nz(aj.bono_semanal), bono_semanal_auto: bonoAuto, bono_es_auto: bonoSigueTabla && bonoAuto > 0,
        bono_mensual: aj ? nz(aj.bono_mensual) : 0, pre_pago: aj ? nz(aj.pre_pago) : 0,
        bono_ext_semanal: bonoExtS, bono_ext_mensual: bonoExtM,   // registrados en "Comisión externa / bono" (aparte de Ajustar)
        guardado: !!aj, notas: aj ? aj.notas : null
      };
      n.propinas = r2(n.propinas_servicios + n.propinas_extra);
      n.subtotal = r2(n.comisiones + n.sueldo + n.propinas + n.bono_semanal + n.bono_mensual + n.bono_ext_semanal + n.bono_ext_mensual - n.retardos - n.multas - n.pre_pago);
      n.sin_usuario = !!u.sin_usuario;
      n.otra_sucursal = u.otra_sucursal || null;
      n.pagado = sum(pagos.filter(deEsta), p => p.cantidad);
      // comisiones / bonos externos de esta persona (para editarlos o borrarlos desde la nómina)
      n.externos = movs.filter(p => (p.tipo || 'Pagado') !== 'Pagado' && deEsta(p)).map(p => ({ id: p.id, fecha: p.fecha, tipo: p.tipo, cantidad: nz(p.cantidad) }));
      n.pendiente = r2(n.subtotal - n.pagado);
      return n;
    }).filter(n => !n.otra_sucursal || n.subtotal || n.pagado || n.comision_extra)
      .sort((a, b) => (b.subtotal - a.subtotal) || String(a.nombre).localeCompare(String(b.nombre)));

    t.comision_extra = sum(comisionesExtra, p => p.cantidad);
    t.comisiones = r2(t.comisiones_servicios + t.comision_extra);   // "Total Comisiones" del Excel: servicios + 'Comisión' de Comisiones Externas
    t.sueldos = sum(nomina, n => n.sueldo);
    t.bono_ext = sum(nomina, n => n.bono_ext_semanal + n.bono_ext_mensual);
    t.bonos = sum(nomina, n => n.bono_semanal + n.bono_mensual + n.bono_ext_semanal + n.bono_ext_mensual);
    t.total_nomina = sum(nomina, n => n.subtotal);
    t.pagado = sum(nomina, n => n.pagado);
    t.pendiente = r2(t.total_nomina - t.pagado);
    t.fijos = r2(nz(fijos.materia_prima) + nz(fijos.impulso) + nz(fijos.renta) + nz(fijos.corporativo));
    const bancoExacto = (t.tarjeta + t.af_tarjeta + t.propina_tarjeta) * tasa_banco;
    t.comision_banco = r2(bancoExacto);   // igual que el Excel: todo lo cobrado con tarjeta (servicios + anticipos a futuro + propinas)
    t.propinas_nomina = sum(nomina, n => n.propinas);
    // Como el Excel (Utilidad = Total − Sueldos − Gastos − Bonos − Comisiones − Propinas tarjeta − Propinas transfer − fijos − BBVA):
    // solo se restan las propinas cobradas en los servicios. La "propina extra" de un ajuste entra en la nómina pero NO en la
    // utilidad (en el Excel la columna Propinas de Comisiones Externas tampoco se resta). La comisión bancaria va sin redondear.
    t.propinas_servicios = r2(t.propina_tarjeta + t.propina_transfer);
    t.utilidad = r2(t.total_semana - t.comisiones - t.sueldos - t.bonos - t.propinas_servicios - t.gastos - t.fijos - bancoExacto);
    t.pagos_efectivo = sum(pagos.filter(p => (p.metodo || 'Efectivo') === 'Efectivo'), p => p.cantidad);
    t.sobrante_efectivo = r2(t.efectivo - t.gastos_efectivo - t.pagos_efectivo);

    // Efectivo / tarjeta / transferencia por dia del periodo
    const por_dia = [];
    const d0 = new Date(desde + 'T12:00:00Z'), d1 = new Date(hasta + 'T12:00:00Z');
    for (let d = new Date(d0), i = 0; d <= d1 && i < 62; d.setUTCDate(d.getUTCDate() + 1), i++) {
      const f = d.toISOString().slice(0, 10);
      const sd = servicios.filter(s => String(s.fecha).slice(0, 10) === f);
      por_dia.push({ fecha: f, dia: DIAS_ES[d.getUTCDay()], efectivo: sum(sd, s => s.pago_efectivo), tarjeta: sum(sd, s => s.pago_tarjeta), transferencias: sum(sd, s => s.pago_transfer), vendido: sum(sd, s => s.precio) });
    }
    res.json({ ok: true, desde, hasta, numero_id, sucursal, grupo, bono_sucursal, bono_siguiente, tasa_banco, totales: t, fijos, nomina, por_dia, servicios, egresos, pagos: movs, material: resumenMaterial(servicios) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Material usado en el periodo (para medir consumo): servicios por pigmento y puntas por numero.
// Pigmento "light chocolat / Chocolat" o "Light chocolat, Ochre" cuenta una vez para cada pigmento. Cartuchos: "2 puntas #3" = 2 de la #3,
// "1 Punta # 1 y 1 Punta # 3" = una de cada. "NO APLICA" o vacio no cuenta.
function _cuentaPuntas(txt) {
  const r = {}; const re = /(\d+)\s*puntas?\s*#\s*(\d+)/gi; let m;
  while ((m = re.exec(String(txt || '')))) r['#' + m[2]] = (r['#' + m[2]] || 0) + Number(m[1]);
  return r;
}
function _esNoAplica(v) { return !v || /^\s*no\s*aplica\s*$/i.test(String(v)) || /^\s*0\s*$/.test(String(v)); }
function resumenMaterial(servicios) {
  const pig = {}, puntas = {}, porT = {}; let conPig = 0, sinDato = 0;
  servicios.forEach(s => {
    const t = s.tecnica_nombre || 'Sin técnica';
    const pt = porT[t] = porT[t] || { tecnica: t, servicios: 0, pigmentos: {}, puntas: {} };
    pt.servicios++;
    if (!s.pigmento && !s.cartuchos) sinDato++;
    if (!_esNoAplica(s.pigmento)) {
      conPig++;
      // el Form junta varios con coma ("Light chocolat, Ochre") y algunas opciones traen "/" ("Negro / Orange")
      String(s.pigmento).split(/[,\/]/).map(x => x.trim()).filter(x => x && !_esNoAplica(x)).forEach(p => {
        const k = p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
        pig[k] = (pig[k] || 0) + 1; pt.pigmentos[k] = (pt.pigmentos[k] || 0) + 1;
      });
    }
    if (!_esNoAplica(s.cartuchos)) Object.entries(_cuentaPuntas(s.cartuchos)).forEach(([k, n]) => { puntas[k] = (puntas[k] || 0) + n; pt.puntas[k] = (pt.puntas[k] || 0) + n; });
  });
  const orden = o => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([nombre, n]) => ({ nombre, n }));
  return { pigmentos: orden(pig), puntas: orden(puntas).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { numeric: true })), servicios_con_pigmento: conPig, servicios_sin_dato: sinDato,
    por_tecnica: Object.values(porT).map(x => ({ tecnica: x.tecnica, servicios: x.servicios, pigmentos: orden(x.pigmentos), puntas: orden(x.puntas) })) };
}

// El colaborador debe ser de la sucursal/numero sobre el que opera quien edita.
async function colaboradorDelNumero(colabId, numero_id, sucursal) {
  const u = await new Promise(r => db.get("SELECT id, nombre FROM usuarios WHERE id=? AND (numero_id=? OR sucursal=?)", [colabId, numero_id, sucursal], (e, x) => r(x)));
  if (u) return u;
  const s = await new Promise(r => db.get('SELECT tecnica_id id, tecnica_nombre nombre FROM servicios WHERE tecnica_id=? AND numero_id=? LIMIT 1', [colabId, numero_id], (e, x) => r(x)));
  return s || null;
}

// Guardar ajustes de nomina de un colaborador para el periodo (sueldo, retardos, multas, propinas extra, bonos, pre-pago)
app.post('/api/corte/ajustes', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const b = req.body || {};
    const { numero_id, sucursal } = await numeroCorte(req);
    const u = await colaboradorDelNumero(b.colaborador_id, numero_id, sucursal);
    if (!u) return res.status(403).json({ error: 'Ese colaborador no es de tu sucursal' });
    const campos = ['sueldo', 'retardos', 'multas', 'propinas', 'bono_semanal', 'bono_mensual', 'pre_pago'];
    const prev = await new Promise(r => db.get('SELECT * FROM corte_ajustes WHERE colaborador_id=? AND periodo_inicio=? AND periodo_fin=?', [u.id, b.desde, b.hasta], (e, x) => r(x || null)));
    const antes = {}, despues = {}; const cambios = [];
    campos.forEach(k => { const a = prev ? nz(prev[k]) : 0, d = nz(b[k]); antes[k] = a; despues[k] = d; if (Math.abs(a - d) >= 0.01) cambios.push(`${k.replace('_', ' ')} ${_audM(a)} → ${_audM(d)}`); });
    // Revisar: suben sueldo, bonos o propinas, o bajan los descuentos (retardos, multas, pre-pago)
    const sube = ['sueldo', 'propinas', 'bono_semanal', 'bono_mensual'].some(k => despues[k] > antes[k] + 0.009) || ['retardos', 'multas', 'pre_pago'].some(k => despues[k] < antes[k] - 0.009);
    if (cambios.length) auditarCorte(req, { sucursal, numero_id, accion: prev ? 'editar' : 'crear', entidad: 'ajuste', entidad_id: u.id, riesgo: sube ? 1 : 0, antes: prev ? antes : null, despues,
      resumen: `Ajustó la nómina de ${_audPrim(u.nombre)} (${b.desde} a ${b.hasta}): ${cambios.join(', ')}` });
    db.run(`INSERT INTO corte_ajustes (sucursal, colaborador_id, colaborador_nombre, periodo_inicio, periodo_fin, sueldo, retardos, multas, propinas, bono_semanal, bono_mensual, pre_pago, notas, bono_auto)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(colaborador_id, periodo_inicio, periodo_fin) DO UPDATE SET sueldo=excluded.sueldo, retardos=excluded.retardos, multas=excluded.multas,
              propinas=excluded.propinas, bono_semanal=excluded.bono_semanal, bono_mensual=excluded.bono_mensual, pre_pago=excluded.pre_pago,
              notas=excluded.notas, bono_auto=excluded.bono_auto, updated_at=CURRENT_TIMESTAMP`,
      [sucursal, u.id, u.nombre, b.desde, b.hasta, nz(b.sueldo), nz(b.retardos), nz(b.multas), nz(b.propinas), nz(b.bono_semanal), nz(b.bono_mensual), nz(b.pre_pago), b.notas || null, b.bono_auto ? 1 : 0],
      e => e ? res.status(500).json({ error: e.message }) : res.json({ ok: true }));
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Gastos fijos del periodo + tasa de comision bancaria
app.post('/api/corte/fijos', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const b = req.body || {};
    const { numero_id, sucursal } = await numeroCorte(req);
    if (!numero_id) return res.status(400).json({ error: 'Selecciona un número/sucursal' });
    if (b.tasa_banco !== undefined && b.tasa_banco !== null && b.tasa_banco !== '') {
      const tb = Math.max(0, Math.min(0.2, nz(b.tasa_banco)));
      const tbPrevRaw = parseFloat(await configGet('corte_tasa_banco'));
      const tbPrev = isNaN(tbPrevRaw) ? 0.025 : tbPrevRaw;
      if (Math.abs(tb - tbPrev) > 0.00001) auditarCorte(req, { sucursal, numero_id, accion: 'editar', entidad: 'tasa_banco', riesgo: 1, antes: { tasa: tbPrev }, despues: { tasa: tb },
        resumen: `Cambió la comisión bancaria de ${Math.round(tbPrev * 1000) / 10}% a ${Math.round(tb * 1000) / 10}%` });
      db.run('INSERT OR REPLACE INTO configuracion (clave, valor) VALUES (?,?)', ['corte_tasa_banco', String(tb)]);
    }
    const prevF = await new Promise(r => db.get('SELECT * FROM corte_fijos WHERE numero_id=? AND periodo_inicio=? AND periodo_fin=?', [numero_id, b.desde, b.hasta], (e, x) => r(x || null)));
    const camposF = ['materia_prima', 'impulso', 'renta', 'corporativo'];
    const cambiosF = camposF.filter(k => Math.abs((prevF ? nz(prevF[k]) : 0) - nz(b[k])) >= 0.01);
    if (cambiosF.length) auditarCorte(req, { sucursal, numero_id, accion: prevF ? 'editar' : 'crear', entidad: 'gastos_fijos', riesgo: 1,
      antes: prevF ? Object.fromEntries(camposF.map(k => [k, nz(prevF[k])])) : null, despues: Object.fromEntries(camposF.map(k => [k, nz(b[k])])),
      resumen: `Cambió gastos fijos (${b.desde} a ${b.hasta}): ` + cambiosF.map(k => `${k.replace('_', ' ')} ${_audM(prevF ? prevF[k] : 0)} → ${_audM(b[k])}`).join(', ') });
    db.run(`INSERT INTO corte_fijos (numero_id, periodo_inicio, periodo_fin, materia_prima, impulso, renta, corporativo) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(numero_id, periodo_inicio, periodo_fin) DO UPDATE SET materia_prima=excluded.materia_prima, impulso=excluded.impulso,
              renta=excluded.renta, corporativo=excluded.corporativo, updated_at=CURRENT_TIMESTAMP`,
      [numero_id, b.desde, b.hasta, nz(b.materia_prima), nz(b.impulso), nz(b.renta), nz(b.corporativo)],
      e => e ? res.status(500).json({ error: e.message }) : res.json({ ok: true }));
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Colaboradora de un movimiento de "Pagos": por id (de esta u otra sucursal) o por nombre (app o Excel); si no existe, por nombre.
async function colaboradoraDePago(b, numero_id, sucursal) {
  let u = b.colaborador_id ? await colaboradorDelNumero(b.colaborador_id, numero_id, sucursal) : null;
  let otra = null;
  if (!u && b.colaborador_id) {
    const x = await new Promise(r => db.get("SELECT id, nombre, sucursal FROM usuarios WHERE id=? AND rol IN ('tecnica','recepcionista','supervisor')", [b.colaborador_id], (e, y) => r(y)));
    if (x) { u = { id: x.id, nombre: x.nombre }; if (x.sucursal && x.sucursal !== sucursal) otra = x.sucursal; }
  }
  if (!u && !b.colaborador_id && b.colaborador_nombre) {
    const nn = _normNombre(b.colaborador_nombre);
    const us = await new Promise(r => db.all("SELECT id, nombre, nombre_corte, sucursal FROM usuarios WHERE rol IN ('tecnica','recepcionista','supervisor')", [], (e, y) => r(y || [])));
    const x = us.find(v => _normNombre(v.nombre) === nn || (v.nombre_corte && _normNombre(v.nombre_corte) === nn));
    if (x) { u = { id: x.id, nombre: x.nombre }; if (x.sucursal && x.sucursal !== sucursal) otra = x.sucursal; }
    else if (nn.length >= 3) {   // v1.19: sin usuario SOLO si ya existe como colaboradora en los servicios (Excel); nada de nombres libres
      const sv = await new Promise(r => db.all("SELECT DISTINCT TRIM(tecnica_nombre) n FROM servicios WHERE tecnica_id IS NULL AND anulado=0 AND TRIM(COALESCE(tecnica_nombre,''))<>''", [], (e, y) => r(y || [])));
      const k = sv.find(v => _normNombre(v.n) === nn);
      if (k) u = { id: null, nombre: k.n };
    }
  }
  return { u, otra };
}
function _tipoPago(t) {
  const s = String(t || '');
  return /^comisi/i.test(s) ? 'Comisión' : /^bono\s*sem/i.test(s) ? 'Bono semanal' : /^bono\s*men/i.test(s) ? 'Bono mensual' : 'Pagado';
}

// Registrar / borrar pagos a colaboradores
app.post('/api/corte/pagos', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const b = req.body || {};
    const { numero_id, sucursal } = await numeroCorte(req);
    if (!numero_id) return res.status(400).json({ error: 'Selecciona un número/sucursal' });
    // "Comisiones Externas" del Excel: 'Pagado' = dinero entregado; 'Comisión' = comisión extra que se suma a la nómina.
    // v1.17: también 'Bono semanal' y 'Bono mensual' (se suman a los bonos de su nómina; no son dinero entregado).
    const tRaw = String(b.tipo || '');
    const tipo = /^comisi/i.test(tRaw) ? 'Comisión' : /^bono\s*sem/i.test(tRaw) ? 'Bono semanal' : /^bono\s*men/i.test(tRaw) ? 'Bono mensual' : 'Pagado';
    if (tipo === 'Bono semanal') return res.status(400).json({ ok: false, error: 'El bono semanal ya se calcula solo con el tabulador de bonos (venta de la semana y grupo de la sucursal). Para algo extra usa Bono mensual o Comisión.' });   // v1.18.3: el bono semanal es automático
    const metodo = tipo === 'Pagado' ? (b.metodo === 'Transferencia' ? 'Transferencia' : 'Efectivo') : '—';
    // La colaboradora puede ser de ESTA o de OTRA sucursal: se reconoce por id o por nombre (nombre en la app o nombre del Excel).
    const { u, otra } = await colaboradoraDePago(b, numero_id, sucursal);
    if (!u) return res.status(400).json({ error: 'Elige a la persona de la lista: tiene que estar registrada en la app' });
    const cantidad = Math.round(nz(b.cantidad) * 100) / 100;
    if (cantidad <= 0) return res.status(400).json({ error: 'Cantidad inválida' });
    const fecha = b.fecha ? (String(b.fecha).length === 10 ? b.fecha + ' ' + ahoraMX().slice(11) : b.fecha) : ahoraMX();
    // Candado: no se puede pagar en efectivo mas de lo que queda en caja en la semana.
    if (tipo === 'Pagado' && metodo === 'Efectivo') {
      const okR = /^\d{4}-\d{2}-\d{2}$/.test(b.desde || '') && /^\d{4}-\d{2}-\d{2}$/.test(b.hasta || '') && b.desde <= b.hasta;
      const per = okR ? { desde: b.desde, hasta: b.hasta } : semanaDe(fecha);
      const caja = await efectivoEnCaja(numero_id, per.desde, per.hasta);
      if (cantidad > caja + 0.005) return res.status(400).json({ ok: false, sin_efectivo: true, efectivo_disponible: Math.max(0, caja),
        error: caja > 0.005 ? `No alcanza el efectivo: en caja quedan ${_audM(caja)} esta semana. Paga esa cantidad o el resto por transferencia.` : 'Ya no hay efectivo en caja esta semana: no puedes pagar en efectivo. Paga por transferencia.' });
    }
    db.run('INSERT INTO corte_pagos (sucursal, numero_id, fecha, colaborador_id, colaborador_nombre, cantidad, tipo, metodo, notas, creado_por) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [sucursal, numero_id, fecha, u.id, u.nombre, cantidad, tipo, metodo, (b.notas || (otra ? 'De ' + otra : null)), req.user.id],
      function (e) {
        if (e) return res.status(500).json({ error: e.message });
        res.json({ ok: true, id: this.lastID });
        auditarCorte(req, { sucursal, numero_id, accion: 'crear', entidad: 'pago', entidad_id: this.lastID, riesgo: tipo !== 'Pagado' ? 1 : 0,
          despues: { fecha, colaborador: u.nombre, cantidad, tipo, metodo, otra_sucursal: otra },
          resumen: (tipo === 'Comisión' ? `Registró comisión externa de ${_audM(cantidad)} a ` : tipo !== 'Pagado' ? `Registró ${tipo.toLowerCase()} de ${_audM(cantidad)} a ` : `Pagó ${_audM(cantidad)} a `) + _audPrim(u.nombre) + (otra ? ` (de ${otra})` : '') + (tipo === 'Pagado' ? ` (${metodo})` : '') });
        programarSyncCorte();
      });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Editar un movimiento de "Pagos" (comisión, bono o pago): colaboradora, tipo, cantidad y método. Queda en la bitácora.
app.post('/api/corte/pagos/:id/editar', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const b = req.body || {};
    const soloSuyo = req.user.rol === 'recepcionista';
    const ant = await new Promise(r => db.get('SELECT * FROM corte_pagos WHERE id=? AND COALESCE(anulado,0)=0' + (soloSuyo ? ' AND numero_id=?' : ''), soloSuyo ? [req.params.id, req.user.numero_id] : [req.params.id], (e, x) => r(x)));
    if (!ant) return res.status(404).json({ error: 'Ese movimiento ya no existe' });
    const tipo = b.tipo ? _tipoPago(b.tipo) : (ant.tipo || 'Pagado');
    if (tipo === 'Bono semanal' && ant.tipo !== 'Bono semanal') return res.status(400).json({ ok: false, error: 'El bono semanal ya se calcula solo con el tabulador de bonos (venta de la semana y grupo de la sucursal). Para algo extra usa Bono mensual o Comisión.' });
    const metodo = tipo === 'Pagado' ? ((b.metodo || ant.metodo) === 'Transferencia' ? 'Transferencia' : 'Efectivo') : '—';
    const cantidad = b.cantidad !== undefined ? Math.round(nz(b.cantidad) * 100) / 100 : nz(ant.cantidad);
    if (cantidad <= 0) return res.status(400).json({ error: 'Cantidad inválida' });
    let colId = ant.colaborador_id, colNom = ant.colaborador_nombre, otra = null;
    const cambiaNombre = b.colaborador_id ? Number(b.colaborador_id) !== Number(ant.colaborador_id) : (b.colaborador_nombre && _normNombre(b.colaborador_nombre) !== _normNombre(ant.colaborador_nombre));
    if (cambiaNombre) {
      const r = await colaboradoraDePago(b, ant.numero_id, ant.sucursal);
      if (!r.u) return res.status(400).json({ error: 'Elige a la persona de la lista: tiene que estar registrada en la app' });
      colId = r.u.id; colNom = r.u.nombre; otra = r.otra;
    }
    // Candado de efectivo: si queda como pago en efectivo, no puede pasar de lo que hay en caja (sin contar este mismo pago)
    if (tipo === 'Pagado' && metodo === 'Efectivo') {
      const per = semanaDe(ant.fecha);
      const libera = (ant.tipo || 'Pagado') === 'Pagado' && (ant.metodo || 'Efectivo') === 'Efectivo' ? nz(ant.cantidad) : 0;
      const caja = (await efectivoEnCaja(ant.numero_id, per.desde, per.hasta)) + libera;
      if (cantidad > caja + 0.005) return res.status(400).json({ ok: false, sin_efectivo: true, efectivo_disponible: Math.max(0, caja),
        error: caja > 0.005 ? `No alcanza el efectivo: en caja quedan ${_audM(caja)} esta semana.` : 'Ya no hay efectivo en caja esta semana: déjalo como transferencia.' });
    }
    const notas = cambiaNombre ? (otra ? 'De ' + otra : null) : ant.notas;
    db.run("UPDATE corte_pagos SET colaborador_id=?, colaborador_nombre=?, cantidad=?, tipo=?, metodo=?, notas=?, sheet_estado='pendiente' WHERE id=?",
      [colId, colNom, cantidad, tipo, metodo, notas, ant.id], function (e) {
        if (e) return res.status(500).json({ error: e.message });
        res.json({ ok: true, id: ant.id });
        const cambios = [];
        if (cambiaNombre) cambios.push(`colaboradora ${_audPrim(ant.colaborador_nombre)} → ${_audPrim(colNom)}`);
        if ((ant.tipo || 'Pagado') !== tipo) cambios.push(`tipo ${ant.tipo || 'Pagado'} → ${tipo}`);
        if (Math.abs(nz(ant.cantidad) - cantidad) > 0.005) cambios.push(`${_audM(ant.cantidad)} → ${_audM(cantidad)}`);
        if (tipo === 'Pagado' && (ant.metodo || 'Efectivo') !== metodo) cambios.push(`${ant.metodo || 'Efectivo'} → ${metodo}`);
        auditarCorte(req, { sucursal: ant.sucursal, numero_id: ant.numero_id, accion: 'editar', entidad: 'pago', entidad_id: ant.id, riesgo: 2,
          antes: { colaborador: ant.colaborador_nombre, cantidad: nz(ant.cantidad), tipo: ant.tipo, metodo: ant.metodo },
          despues: { colaborador: colNom, cantidad, tipo, metodo },
          resumen: `Editó ${(ant.tipo || 'Pagado').toLowerCase()} de ${_audPrim(ant.colaborador_nombre)} del ${String(ant.fecha).slice(0, 10)}: ` + (cambios.join(', ') || 'sin cambios') });
        programarSyncCorte();
      });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/corte/pagos/:id/borrar', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  const soloSuyo = req.user.rol === 'recepcionista';
  const ant = await new Promise(r => db.get('SELECT * FROM corte_pagos WHERE id=? AND COALESCE(anulado,0)=0' + (soloSuyo ? ' AND numero_id=?' : ''), soloSuyo ? [req.params.id, req.user.numero_id] : [req.params.id], (e, x) => r(x)));
  if (!ant) return res.json({ ok: true, borrados: 0 });
  db.run("UPDATE corte_pagos SET anulado=1, sheet_estado='pendiente' WHERE id=?", [ant.id],
    function (e) {
      if (e) return res.status(500).json({ error: e.message });
      res.json({ ok: true, borrados: this.changes });
      auditarCorte(req, { sucursal: ant.sucursal, numero_id: ant.numero_id, accion: 'borrar', entidad: 'pago', entidad_id: ant.id, riesgo: 2,
        antes: { fecha: ant.fecha, colaborador: ant.colaborador_nombre, cantidad: nz(ant.cantidad), tipo: ant.tipo, metodo: ant.metodo },
        resumen: `Borró el pago de ${_audM(ant.cantidad)} a ${_audPrim(ant.colaborador_nombre)} del ${String(ant.fecha).slice(0, 10)}` });
      programarSyncCorte();
    });
});

// Colaboradoras de la sucursal (para que la recepcionista capture un servicio a nombre de una tecnica)
app.get('/api/corte/colaboradores', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  const { numero_id, sucursal } = await numeroCorte(req);
  if (req.query.todas) {
    const rows = await _dbAll("SELECT id, nombre, nombre_corte, rol, sucursal FROM usuarios WHERE rol IN ('tecnica','recepcionista','supervisor') ORDER BY (sucursal=?) DESC, sucursal, nombre", [sucursal || '']);
    // Personas sin usuario que ya aparecen como colaboradoras en los servicios (Excel), para sugerirlas.
    // v1.19: ya NO se toman los nombres escritos a mano en pagos (así se colaban "vanesa arelici" y similares).
    const sinU = await _dbAll("SELECT TRIM(tecnica_nombre) nombre, sucursal, MAX(fecha) ultima FROM servicios WHERE tecnica_id IS NULL AND anulado=0 AND TRIM(COALESCE(tecnica_nombre,''))<>'' GROUP BY TRIM(tecnica_nombre) COLLATE NOCASE ORDER BY ultima DESC", []);
    const yaEstan = new Set(); rows.forEach(u => [u.nombre, u.nombre_corte].forEach(x => x && yaEstan.add(_normNombre(x))));
    const conocidos = []; const vistos = new Set();
    sinU.forEach(x => { const nn = _normNombre(x.nombre); if (nn.length >= 3 && !yaEstan.has(nn) && !vistos.has(nn)) { vistos.add(nn); conocidos.push({ id: null, nombre: x.nombre, sucursal: x.sucursal, sin_usuario: true }); } });
    return res.json({ ok: true, sucursal, colaboradores: rows, conocidos });
  }
  db.all("SELECT id, nombre, rol FROM usuarios WHERE (numero_id=? OR sucursal=?) AND rol IN ('tecnica','recepcionista') ORDER BY CASE rol WHEN 'tecnica' THEN 0 ELSE 1 END, nombre",
    [numero_id, sucursal], (e, rows) => e ? res.status(500).json({ error: e.message }) : res.json({ ok: true, colaboradores: rows || [] }));
});

// ----- Grupos de bonos por sucursal (v1.19): el gerente (supervisor) o admin cambia una sucursal de grupo -----
app.get('/api/corte/grupos', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  try {
    const asignadas = await _dbAll('SELECT sucursal, grupo FROM corte_sucursal_grupo ORDER BY sucursal');
    const app_ = await _dbAll("SELECT DISTINCT nombre FROM sucursales WHERE activo=1 AND nombre IS NOT NULL AND nombre!=''");
    const vistas = new Set(asignadas.map(x => _normSucursal(x.sucursal)));
    const lista = asignadas.map(x => ({ sucursal: x.sucursal, grupo: x.grupo, asignada: true }));
    app_.forEach(s => { if (!vistas.has(_normSucursal(s.nombre))) { vistas.add(_normSucursal(s.nombre)); lista.push({ sucursal: s.nombre, grupo: 1, asignada: false }); } });
    lista.sort((a, b) => (a.grupo - b.grupo) || a.sucursal.localeCompare(b.sucursal));
    const niveles = await _dbAll('SELECT grupo, venta_min, venta_max, bono FROM corte_bonos ORDER BY grupo, venta_min');
    const tabulador = {}; niveles.forEach(n => (tabulador[n.grupo] = tabulador[n.grupo] || []).push({ venta_min: n.venta_min, venta_max: n.venta_max, bono: n.bono }));
    const cambios = await _dbAll('SELECT * FROM corte_grupo_cambios ORDER BY id DESC LIMIT 30');
    res.json({ ok: true, sucursales: lista, tabulador, cambios, semana_actual: semanaDe(ahoraMX()).desde });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/corte/grupos', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  try {
    const b = req.body || {};
    const sucursal = String(b.sucursal || '').trim(), grupo = Number(b.grupo);
    if (!sucursal) return res.status(400).json({ ok: false, error: 'Falta la sucursal' });
    const existe = await _dbAll('SELECT 1 FROM corte_bonos WHERE grupo=? LIMIT 1', [grupo]);
    if (!existe.length) return res.status(400).json({ ok: false, error: 'Ese grupo no tiene tabulador de bonos' });
    const hoySem = semanaDe(ahoraMX()).desde;
    const desde = /^\d{4}-\d{2}-\d{2}$/.test(String(b.desde || '')) ? semanaDe(b.desde).desde : hoySem;   // siempre desde un lunes
    const ns = _normSucursal(sucursal);
    const fila = (await _dbAll('SELECT sucursal, grupo FROM corte_sucursal_grupo')).find(x => _normSucursal(x.sucursal) === ns);
    const antes = fila ? fila.grupo : 1;
    const clave = fila ? fila.sucursal : sucursal;
    if (antes === grupo) return res.json({ ok: true, sin_cambio: true });
    await new Promise((ok, ko) => db.run('INSERT INTO corte_sucursal_grupo (sucursal, grupo) VALUES (?, ?) ON CONFLICT(sucursal) DO UPDATE SET grupo=excluded.grupo', [clave, grupo], e => e ? ko(e) : ok()));
    await new Promise((ok, ko) => db.run('INSERT INTO corte_grupo_cambios (sucursal, grupo_antes, grupo, desde, usuario_id, usuario_nombre, creado) VALUES (?,?,?,?,?,?,?)',
      [clave, antes, grupo, desde, req.user.id || null, req.user.nombre || null, ahoraMX()], e => e ? ko(e) : ok()));
    auditarCorte(req, { sucursal: clave, accion: 'editar', entidad: 'grupo_bonos', riesgo: desde < hoySem ? 2 : 1, antes: { grupo: antes }, despues: { grupo, desde },
      resumen: `Cambió ${clave} del Grupo ${antes} al Grupo ${grupo} de bonos desde la semana del ${desde}` + (desde < hoySem ? ' (cambia semanas pasadas)' : '') });
    res.json({ ok: true, sucursal: clave, grupo_antes: antes, grupo, desde });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ----- Bitacora de cambios del corte (gerente/supervisor y admin) -----
// v1.21: gerentes/supervisores y admin pueden elegir cualquier sucursal (antes el supervisor solo veia la suya).
function _audSucursalPermitida(req) {
  return req.query.sucursal || null;
}

// v1.21 · Panel de gerentes: cajas del periodo por sucursal (dias con venta, cierres, faltantes) para el
// resumen de todas las sucursales. Los totales de venta/nomina/utilidad salen de /api/corte/semana.
app.get('/api/corte/resumen-cajas', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  try {
    const { desde, hasta } = req.query;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde || '') || !/^\d{4}-\d{2}-\d{2}$/.test(hasta || '')) return res.status(400).json({ error: 'Fechas inválidas' });
    const dias = await _dbAll(`SELECT numero_id, COUNT(DISTINCT date(fecha)) dias_venta,
        COUNT(DISTINCT CASE WHEN NOT EXISTS (SELECT 1 FROM corte_cierres c WHERE c.numero_id=s.numero_id AND c.fecha=date(s.fecha)) THEN date(s.fecha) END) sin_cerrar
      FROM servicios s WHERE anulado=0 AND date(fecha) BETWEEN date(?) AND date(?) GROUP BY numero_id`, [desde, hasta]);
    const cierres = await _dbAll(`SELECT numero_id, COUNT(*) cierres, SUM(CASE WHEN diferencia < -0.009 THEN 1 ELSE 0 END) faltantes,
        ROUND(SUM(CASE WHEN diferencia < -0.009 THEN -diferencia ELSE 0 END), 2) monto_faltante
      FROM corte_cierres WHERE fecha BETWEEN ? AND ? GROUP BY numero_id`, [desde, hasta]);
    const por = {};
    dias.forEach(d => { por[d.numero_id] = { numero_id: d.numero_id, dias_venta: d.dias_venta, sin_cerrar: d.sin_cerrar, cierres: 0, faltantes: 0, monto_faltante: 0 }; });
    cierres.forEach(c => { por[c.numero_id] = Object.assign(por[c.numero_id] || { numero_id: c.numero_id, dias_venta: 0, sin_cerrar: 0 }, { cierres: c.cierres, faltantes: c.faltantes || 0, monto_faltante: c.monto_faltante || 0 }); });
    res.json({ ok: true, desde, hasta, cajas: Object.values(por) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Recorre la cadena completa: cada fila debe tener el hash de su contenido y apuntar al hash de la anterior.
async function verificarCadenaAuditoria() {
  const rows = await _dbAll('SELECT * FROM corte_auditoria ORDER BY id');
  let prev = '';
  for (let i = 0; i < rows.length; i++) {
    const f = rows[i];
    if ((f.hash_prev || '') !== prev) return { integra: false, total: rows.length, fila_id: f.id, motivo: i && rows[i - 1].id !== f.id - 1 ? 'faltan filas antes de esta (se borraron)' : 'la cadena no coincide con la fila anterior' };
    if (_audHash(f) !== f.hash) return { integra: false, total: rows.length, fila_id: f.id, motivo: 'el contenido de esta fila fue modificado' };
    prev = f.hash;
  }
  return { integra: true, total: rows.length };
}
app.get('/api/corte/auditoria', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  try {
    const suc = _audSucursalPermitida(req);
    const { desde, hasta, usuario_id, entidad, riesgo } = req.query;
    const w = ['1=1'], p = [];
    if (suc) { w.push('sucursal=?'); p.push(suc); }
    if (desde) { w.push('date(fecha)>=date(?)'); p.push(desde); }
    if (hasta) { w.push('date(fecha)<=date(?)'); p.push(hasta); }
    if (usuario_id) { w.push('usuario_id=?'); p.push(usuario_id); }
    if (entidad) { w.push('entidad=?'); p.push(entidad); }
    if (riesgo) { w.push('riesgo>=?'); p.push(Number(riesgo)); }
    const where = w.join(' AND ');
    const filas = await _dbAll(`SELECT id, fecha, usuario_id, usuario_nombre, rol, sucursal, accion, entidad, entidad_id, resumen, antes, despues, riesgo, ip FROM corte_auditoria WHERE ${where} ORDER BY id DESC LIMIT 1000`, p);
    const porUsuario = await _dbAll(`SELECT usuario_id, MAX(usuario_nombre) usuario_nombre, MAX(rol) rol, COUNT(*) cambios,
        SUM(CASE WHEN riesgo>=2 THEN 1 ELSE 0 END) alto, SUM(CASE WHEN riesgo=1 THEN 1 ELSE 0 END) revisar,
        SUM(CASE WHEN accion IN ('anular','borrar') THEN 1 ELSE 0 END) anulaciones, MAX(fecha) ultimo
      FROM corte_auditoria WHERE ${where} GROUP BY usuario_id ORDER BY alto DESC, cambios DESC`, p);
    const k = (await _dbAll(`SELECT COUNT(*) total, SUM(CASE WHEN riesgo>=2 THEN 1 ELSE 0 END) alto, SUM(CASE WHEN riesgo=1 THEN 1 ELSE 0 END) revisar,
        SUM(CASE WHEN accion IN ('anular','borrar') THEN 1 ELSE 0 END) anulaciones,
        SUM(CASE WHEN entidad='cierre' AND resumen LIKE '%FALTANTE%' THEN 1 ELSE 0 END) faltantes FROM corte_auditoria WHERE ${where}`, p))[0] || {};
    const usuarios = await _dbAll(`SELECT DISTINCT usuario_id, usuario_nombre FROM corte_auditoria ${suc ? 'WHERE sucursal=?' : ''} ORDER BY usuario_nombre`, suc ? [suc] : []);
    res.json({ ok: true, sucursal: suc, fija: false, kpis: k, por_usuario: porUsuario, usuarios, filas,
      integridad: await verificarCadenaAuditoria() });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// app.listen moved to end

// ==================== FACEBOOK CONVERSIONS API ====================
const crypto = require('crypto');

function hashData(value) {
  if (!value) return null;
  return crypto.createHash('sha256').update(value.trim().toLowerCase()).digest('hex');
}

async function sendCapiEvent(eventName, contacto) {
  try {
    // Buscar config por numero_id del contacto primero, luego config global
    const config = await new Promise((resolve, reject) => {
      if (contacto.numero_id) {
        db.get('SELECT pixel_id, capi_token as access_token, capi_version as api_version, capi_test_code as test_event_code FROM numeros WHERE phone_number_id=? AND capi_activo=1 AND pixel_id IS NOT NULL', [contacto.numero_id], (err, row) => {
          if (row) resolve({ ...row, source: 'numero' });
          else {
            db.get('SELECT * FROM facebook_capi_config WHERE activo=1 LIMIT 1', [], (err2, row2) => {
              if (err2 || !row2) reject('Sin config CAPI para este numero');
              else resolve({ ...row2, source: 'global' });
            });
          }
        });
      } else {
        db.get('SELECT * FROM facebook_capi_config WHERE activo=1 LIMIT 1', [], (err, row) => {
          if (err || !row) reject('Sin config');
          else resolve({ ...row, source: 'global' });
        });
      }
    });

    const eventId = 'ev_' + Math.random().toString(36).substring(2, 9);
    const payload = {
      data: [{
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: eventId,
        action_source: 'website',
        user_data: {
          ph: [hashData(contacto.telefono)],
          fn: [hashData(contacto.nombre ? contacto.nombre.split(' ')[0] : null)],
          ln: [hashData(contacto.nombre && contacto.nombre.split(' ')[1] ? contacto.nombre.split(' ')[1] : null)]
        }
      }]
    };

    if (config.test_event_code) {
      payload.test_event_code = config.test_event_code;
    }

    const url = `https://graph.facebook.com/${config.api_version || 'v21.0'}/${config.pixel_id}/events?access_token=${config.access_token}`;
    const response = await require('axios').post(url, payload);

    db.run('INSERT INTO facebook_capi_logs (contacto_nombre, contacto_telefono, evento_tipo, etapa, event_id, status_code, respuesta, numero_id) VALUES (?,?,?,?,?,?,?,?)',
      [contacto.nombre, contacto.telefono, eventName, contacto.etapa, eventId, 200, JSON.stringify(response.data), contacto.numero_id || null]);

    return { ok: true, event_id: eventId, source: config.source };
  } catch(e) {
    const msg = e.response?.data?.error?.message || e.message || 'Error desconocido';
    db.run('INSERT INTO facebook_capi_logs (contacto_nombre, contacto_telefono, evento_tipo, etapa, event_id, status_code, respuesta, numero_id) VALUES (?,?,?,?,?,?,?,?)',
      [contacto.nombre, contacto.telefono, 'error', contacto.etapa, null, e.response?.status || 0, msg, contacto.numero_id || null]);
    return { ok: false, error: msg };
  }
}

// Guardar configuración CAPI
app.post('/api/facebook/config', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const { pixel_id, access_token, test_event_code, api_version, triggers } = req.body;
  db.get('SELECT id FROM facebook_capi_config LIMIT 1', [], (err, row) => {
    if (row) {
      db.run('UPDATE facebook_capi_config SET pixel_id=?, access_token=?, test_event_code=?, api_version=?, triggers=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',
        [pixel_id, access_token, test_event_code || null, api_version || 'v21.0', JSON.stringify(triggers || []), row.id],
        (e) => res.json({ ok: !e }));
    } else {
      db.run('INSERT INTO facebook_capi_config (pixel_id, access_token, test_event_code, api_version, triggers) VALUES (?,?,?,?,?)',
        [pixel_id, access_token, test_event_code || null, api_version || 'v21.0', JSON.stringify(triggers || [])],
        (e) => res.json({ ok: !e }));
    }
  });
});

// Obtener configuración CAPI
app.get('/api/facebook/config', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  db.get('SELECT * FROM facebook_capi_config LIMIT 1', [], (err, row) => {
    if (!row) return res.json({ configured: false });
    res.json({ configured: true, pixel_id: row.pixel_id, test_event_code: row.test_event_code, api_version: row.api_version, triggers: JSON.parse(row.triggers || '[]'), has_token: !!row.access_token });
  });
});

// Probar conexión CAPI
app.post('/api/facebook/test', auth, async (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const result = await sendCapiEvent('Lead', { nombre: 'Test BunnyRabbit', telefono: '5200000000000', etapa: 'test' });
  res.json(result);
});

// Logs CAPI
app.get('/api/facebook/logs', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const numero_id = req.query.numero_id || null;
  let query = `SELECT l.*, n.sucursal, n.nombre as num_nombre
    FROM facebook_capi_logs l
    LEFT JOIN numeros n ON l.numero_id = n.phone_number_id
    WHERE 1=1`;
  const params = [];
  if (numero_id) { query += ' AND l.numero_id=?'; params.push(numero_id); }
  query += ' ORDER BY l.created_at DESC LIMIT 100';
  db.all(query, params, (err, rows) => res.json(rows || []));
});

// Stats CAPI
app.get('/api/facebook/stats', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  db.get('SELECT COUNT(*) as total, SUM(CASE WHEN status_code=200 THEN 1 ELSE 0 END) as exitosos, SUM(CASE WHEN status_code!=200 THEN 1 ELSE 0 END) as fallidos FROM facebook_capi_logs', [], (err, row) => res.json(row || { total: 0, exitosos: 0, fallidos: 0 }));
});


// ===== CAPI POR NUMERO =====
app.get('/api/numeros/capi', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  db.all('SELECT id, nombre, sucursal, phone_number_id, pixel_id, capi_version, capi_test_code, capi_activo, capi_triggers FROM numeros ORDER BY sucursal', [], (err, rows) => {
    res.json(rows || []);
  });
});

app.put('/api/numeros/:id/capi', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const { pixel_id, capi_token, capi_version, capi_test_code, capi_activo, sucursal, capi_triggers } = req.body;
  const triggersJson = JSON.stringify(capi_triggers || []);
  const query = capi_token
    ? 'UPDATE numeros SET pixel_id=?, capi_token=?, capi_version=?, capi_test_code=?, capi_activo=?, sucursal=?, capi_triggers=? WHERE id=?'
    : 'UPDATE numeros SET pixel_id=?, capi_version=?, capi_test_code=?, capi_activo=?, sucursal=?, capi_triggers=? WHERE id=?';
  const params = capi_token
    ? [pixel_id, capi_token, capi_version || 'v21.0', capi_test_code || null, capi_activo ? 1 : 0, sucursal || null, triggersJson, req.params.id]
    : [pixel_id, capi_version || 'v21.0', capi_test_code || null, capi_activo ? 1 : 0, sucursal || null, triggersJson, req.params.id];
  db.run(query, params, (err) => res.json({ ok: !err, error: err?.message }));
});

app.post('/api/numeros/:id/capi/test', auth, async (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  db.get('SELECT * FROM numeros WHERE id=?', [req.params.id], async (err, num) => {
    if (!num) return res.status(404).json({ error: 'Numero no encontrado' });
    if (!num.pixel_id || !num.capi_token) return res.status(400).json({ error: 'Configura Pixel ID y token primero' });
    // Usar test_event_code del numero para que aparezca en Meta Events Manager
    const eventId = 'ev_test_' + Math.random().toString(36).substring(2, 9);
    try {
      const crypto = require('crypto');
      const payload = {
        data: [{
          event_name: 'Lead',
          event_time: Math.floor(Date.now() / 1000),
          event_id: eventId,
          action_source: 'website',
          user_data: {
            ph: [crypto.createHash('sha256').update('525512345678').digest('hex')],
            fn: [crypto.createHash('sha256').update('test').digest('hex')],
            ln: [crypto.createHash('sha256').update('bunnyrabbit').digest('hex')],
            ct: [crypto.createHash('sha256').update('mexico').digest('hex')],
            country: [crypto.createHash('sha256').update('mx').digest('hex')]
          }
        }]
      };
      if (num.capi_test_code) payload.test_event_code = num.capi_test_code;
      const url = `https://graph.facebook.com/${num.capi_version||'v21.0'}/${num.pixel_id}/events?access_token=${num.capi_token}`;
      const response = await require('axios').post(url, payload);
      db.run('INSERT INTO facebook_capi_logs (contacto_nombre, contacto_telefono, evento_tipo, etapa, event_id, status_code, respuesta, numero_id) VALUES (?,?,?,?,?,?,?,?)',
        ['Test BunnyRabbit', '5200000000000', 'Lead', 'test', eventId, 200, JSON.stringify(response.data), num.phone_number_id]);
      res.json({ ok: true, event_id: eventId, test_code: num.capi_test_code||null, message: num.capi_test_code ? 'Evento enviado con test_event_code — revisa Meta Events Manager' : 'Evento enviado — agrega un Test Event Code para verlo en Meta' });
    } catch(e) {
      const msg = e.response?.data?.error?.message || e.message;
      res.json({ ok: false, error: msg });
    }
  });
});

// ===== AGREGAR NUMERO NUEVO =====
app.post('/api/numeros/nuevo', auth, (req, res) => {
  if (req.user.rol !== 'supervisor' && req.user.rol !== 'admin') return res.status(403).json({ error: 'Sin acceso' });
  const { nombre, sucursal, phone_number_id, waba_id, pixel_id, capi_version, token: waToken, capi_token, capi_activo } = req.body;
  if (!nombre || !phone_number_id) return res.status(400).json({ error: 'Nombre y Phone Number ID son obligatorios' });
  db.run(
    'INSERT INTO numeros (nombre, sucursal, phone_number_id, token, waba_id, pixel_id, capi_token, capi_version, capi_activo, capi_triggers) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [nombre, sucursal||nombre, phone_number_id, waToken||null, waba_id||null, pixel_id||null, capi_token||null, capi_version||'v21.0', capi_activo?1:0, '[]'],
    function(err) {
      if (err) return res.status(400).json({ ok: false, error: err.message });
      res.json({ ok: true, id: this.lastID });
    }
  );
});

// ===== ENVIAR PLANTILLA DESDE CHAT =====
app.post('/api/enviar-plantilla', auth, async (req, res) => {
  const { telefono, plantilla_id, numero_id } = req.body;
  if (!telefono || !plantilla_id) return res.status(400).json({ error: 'Faltan datos' });
  db.get('SELECT * FROM plantillas WHERE id=?', [plantilla_id], async (err, plantilla) => {
    if (!plantilla) return res.status(404).json({ error: 'Plantilla no encontrada' });
    const num = await resolverNumeroEnvio(req, numero_id);
    if (!num) return res.status(404).json({ error: 'No hay un número de WhatsApp configurado para enviar. Asigna uno en el panel de administración.' });
    if (!num.token) return res.status(400).json({ error: 'El número ' + num.phone_number_id + ' no tiene token de WhatsApp configurado.' });
    try {
      const contactoRow = await new Promise(r => db.get('SELECT nombre FROM contactos WHERE telefono=?', [telefono], (e, x) => r(x)));
      await require('axios').post(
        'https://graph.facebook.com/v18.0/' + num.phone_number_id + '/messages',
        {
          messaging_product: 'whatsapp',
          to: telefono,
          type: 'template',
          template: {
            name: plantilla.nombre.toLowerCase().replace(/\s+/g, '_'),
            // Cada plantilla tiene su propio idioma en Meta (es, en_US...); usar el fijo hacía fallar el envío
            language: { code: plantilla.idioma || 'es' },
            components: construirComponentesPlantilla(plantilla, { nombre: contactoRow && contactoRow.nombre, telefono })
          }
        },
        { headers: { Authorization: 'Bearer ' + num.token } }
      );
      // Registrar el coste: es lo unico que Meta factura de verdad
      const c = await calcularCosto(telefono, plantilla.categoria);
      db.run('INSERT INTO mensajes (numero_id, contacto, mensaje, direccion, tipo, categoria, facturable, costo_usd) VALUES (?,?,?,?,?,?,?,?)',
        [num.phone_number_id, telefono, '[Plantilla: ' + plantilla.nombre + ']', 'saliente', 'plantilla', c.categoria, c.facturable, c.costo_usd]);
      res.json({ ok: true, costo_usd: c.costo_usd, facturable: !!c.facturable });
    } catch(e) {
      const msg = e.response?.data?.error?.message || e.message;
      res.json({ ok: false, error: msg });
    }
  });
});


// ============================================
// MIDDLEWARE DE ROLES
// ============================================
// Declarada como funcion (no como const) a proposito: asi se eleva y puede usarse
// en rutas definidas mas arriba en el archivo. Con `const` fallaba al arrancar con
// "Cannot access 'requireRole' before initialization".
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autorizado' });
    if (!roles.includes(req.user.rol)) return res.status(403).json({ error: 'Sin permiso para esta acción' });
    next();
  };
}

// ============================================
// ENDPOINTS DE USUARIOS / ROLES
// ============================================

// Obtener todos los usuarios (admin/supervisor)

// Crear usuario nuevo (solo admin)

// Actualizar usuario (solo admin)

// Eliminar usuario (solo admin)

// ============================================
// ENDPOINTS DE CITAS
// ============================================

// Obtener citas (filtradas por rol)
app.get('/api/citas', auth, (req, res) => {
  const { fecha_inicio, fecha_fin } = req.query;
  const hoy = fecha_inicio || new Date().toISOString().split('T')[0];
  const fin = fecha_fin || hoy;

  let query, params;

  if (req.user.rol === 'admin') {
    query = `SELECT c.*, u.nombre as tecnica_nombre, u2.nombre as recepcionista_nombre, ct.nombre as contacto_nombre, ct.telefono
             FROM citas c
             LEFT JOIN usuarios u ON c.tecnica_id = u.id
             LEFT JOIN usuarios u2 ON c.recepcionista_id = u2.id
             LEFT JOIN contactos ct ON c.contacto_id = ct.id
             WHERE c.fecha BETWEEN ? AND ? ORDER BY c.fecha, c.hora_inicio`;
    params = [hoy, fin];
  } else if (req.user.rol === 'supervisor') {
    query = `SELECT c.*, u.nombre as tecnica_nombre, u2.nombre as recepcionista_nombre, ct.nombre as contacto_nombre, ct.telefono
             FROM citas c
             LEFT JOIN usuarios u ON c.tecnica_id = u.id
             LEFT JOIN usuarios u2 ON c.recepcionista_id = u2.id
             LEFT JOIN contactos ct ON c.contacto_id = ct.id
             WHERE c.sucursal = ? AND c.fecha BETWEEN ? AND ? ORDER BY c.fecha, c.hora_inicio`;
    params = [req.user.sucursal, hoy, fin];
  } else if (req.user.rol === 'tecnica') {
    query = `SELECT c.*, u.nombre as tecnica_nombre, ct.nombre as contacto_nombre, ct.telefono
             FROM citas c
             LEFT JOIN usuarios u ON c.tecnica_id = u.id
             LEFT JOIN contactos ct ON c.contacto_id = ct.id
             WHERE c.tecnica_id = ? AND c.fecha BETWEEN ? AND ? ORDER BY c.fecha, c.hora_inicio`;
    params = [req.user.id, hoy, fin];
  } else {
    // recepcionista — ve citas de su sucursal
    query = `SELECT c.*, u.nombre as tecnica_nombre, ct.nombre as contacto_nombre, ct.telefono
             FROM citas c
             LEFT JOIN usuarios u ON c.tecnica_id = u.id
             LEFT JOIN contactos ct ON c.contacto_id = ct.id
             WHERE c.sucursal = ? AND c.fecha BETWEEN ? AND ? ORDER BY c.fecha, c.hora_inicio`;
    params = [req.user.sucursal, hoy, fin];
  }

  db.all(query, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

// Crear cita
app.post('/api/citas', auth, requireRole('admin', 'supervisor', 'recepcionista'), async (req, res) => {
  const { contacto_id, tecnica_id, fecha, hora_inicio, hora_fin, servicio, notas, numero_id, nombre_asistente } = req.body;
  if (!fecha || !hora_inicio) return res.status(400).json({ error: 'Fecha y hora son requeridas' });
  // Si no la mandan, deducir la sucursal del numero de WhatsApp del chat
  const sucursal = req.body.sucursal || await resolverSucursal(numero_id, req.user.sucursal);
  db.run(
    `INSERT INTO citas (contacto_id, tecnica_id, recepcionista_id, numero_id, sucursal, fecha, hora_inicio, hora_fin, servicio, notas, nombre_asistente, estado)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'pendiente')`,
    [contacto_id || null, tecnica_id || null, req.user.id, numero_id || null, sucursal, fecha, hora_inicio, hora_fin || null, servicio || null, notas || null, (nombre_asistente || '').trim() || null],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      const citaId = this.lastID;
      // Avisar por WhatsApp a la tecnica (no bloquea la respuesta ni la tumba si falla)
      if (tecnica_id) {
        notificarTecnicaCitaNueva(citaId).catch(e => console.error('[NOTIF] cita', citaId, e.message));
      }
      res.json({ ok: true, id: citaId, sucursal });
    }
  );
});

// Resuelve a que sucursal pertenece un numero de WhatsApp.
// La sucursal la define el numero al que escribio el cliente, no quien atiende.
function resolverSucursal(numero_id, fallback) {
  return new Promise((resolve) => {
    if (!numero_id) return resolve(fallback || null);
    db.get('SELECT nombre FROM sucursales WHERE phone_number_id=? AND activo=1', [numero_id], (e, suc) => {
      if (suc && suc.nombre) return resolve(suc.nombre);
      db.get('SELECT sucursal FROM numeros WHERE phone_number_id=?', [numero_id], (e2, num) => {
        resolve((num && num.sucursal) || fallback || null);
      });
    });
  });
}

// Contexto para agendar desde un chat: sucursal del chat y tecnicas de esa sucursal
app.get('/api/agenda/contexto', auth, async (req, res) => {
  const telefono = req.query.telefono;
  if (!telefono) return res.status(400).json({ error: 'Falta el telefono' });
  try {
    const contacto = await new Promise((resolve) =>
      db.get('SELECT id, nombre, numero_id FROM contactos WHERE telefono=?', [telefono], (e, row) => resolve(row)));
    const numero_id = (contacto && contacto.numero_id) || req.user.numero_id || null;
    const sucursal = await resolverSucursal(numero_id, req.user.sucursal);
    const tecnicas = await new Promise((resolve) =>
      db.all(`SELECT id, nombre FROM usuarios WHERE rol='tecnica' AND sucursal=? ORDER BY nombre`,
        [sucursal], (e, rows) => resolve(rows || [])));
    res.json({
      contacto_id: contacto ? contacto.id : null,
      contacto_nombre: contacto ? contacto.nombre : null,
      numero_id,
      sucursal,
      tecnicas
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Actualizar cita
app.put('/api/citas/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), (req, res) => {
  const { contacto_id, tecnica_id, fecha, hora_inicio, hora_fin, servicio, notas, estado, nombre_asistente } = req.body;
  db.run(
    `UPDATE citas SET contacto_id=?, tecnica_id=?, fecha=?, hora_inicio=?, hora_fin=?, servicio=?, notas=?, nombre_asistente=?, estado=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
    [contacto_id || null, tecnica_id || null, fecha, hora_inicio, hora_fin || null, servicio || null, notas || null, (nombre_asistente || '').trim() || null, estado || 'pendiente', req.params.id],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
      // Disparador de workflows: cita completada (base del seguimiento de retoque)
      if (estado === 'completada' && contacto_id) {
        dispararWorkflows('cita_completada', { contacto_id, servicio: servicio || null });
      }
    }
  );
});

// Cancelar / eliminar cita
app.delete('/api/citas/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), (req, res) => {
  db.run(`UPDATE citas SET estado='cancelada', updated_at=CURRENT_TIMESTAMP WHERE id=?`, [req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ ok: true });
  });
});

// ============================================
// MÉTRICAS PARA SUPERVISOR / ADMIN
// ============================================

// ============================================
// GOOGLE CALENDAR — Lectura de eventos
// ============================================
app.get('/api/google-calendar/eventos', auth, (req, res) => {
  const sucursal = req.user.rol === 'tecnica' || req.user.rol === 'recepcionista'
    ? req.user.sucursal
    : req.query.sucursal;

  if (!sucursal) return res.status(400).json({ error: 'Sucursal requerida' });

  db.get(`SELECT * FROM google_calendar_config WHERE sucursal = ? AND activo = 1`, [sucursal], async (err, config) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!config) return res.json({ eventos: [], configurado: false });

    const { fecha_inicio, fecha_fin } = req.query;
    // Interpretamos fecha_inicio/fecha_fin como DIAS LOCALES de Mexico (-06:00), que
    // es la zona de los calendarios. Asi cubrimos el dia completo y no cortamos los
    // eventos de la tarde/noche del ultimo dia (que en UTC caerian fuera del rango).
    const timeMin = fecha_inicio ? new Date(fecha_inicio + 'T00:00:00-06:00').toISOString() : new Date().toISOString();
    const timeMax = fecha_fin
      ? new Date(fecha_fin + 'T23:59:59-06:00').toISOString()
      : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const pedir = async (accessToken) => {
      const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(config.calendar_id)}/events?timeMin=${timeMin}&timeMax=${timeMax}&singleEvents=true&orderBy=startTime`;
      const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
      return { status: response.status, data: await response.json() };
    };
    try {
      // 1) Preferimos la CUENTA DE SERVICIO (lee cualquier calendario compartido con
      //    ella, sin tokens por sucursal ni refresh). 2) Si no esta configurada, caemos
      //    al metodo viejo (OAuth con refresh) por compatibilidad.
      const saToken = await googleServiceToken();
      let r;
      if (saToken) {
        r = await pedir(saToken);
      } else if (config.access_token) {
        r = await pedir(config.access_token);
        const expirado = r.status === 401 || (r.data && r.data.error && r.data.error.code === 401);
        if (expirado && config.refresh_token) {
          const nuevo = await refrescarTokenGoogle(config.refresh_token);
          if (nuevo) { db.run('UPDATE google_calendar_config SET access_token=? WHERE id=?', [nuevo, config.id]); r = await pedir(nuevo); }
        }
      } else {
        return res.json({ eventos: [], configurado: true, error: 'Falta la cuenta de servicio de Google en el servidor (GOOGLE_SA_EMAIL / GOOGLE_SA_PRIVATE_KEY).' });
      }
      if (r.data && r.data.error) return res.json({ eventos: [], error: r.data.error.message, configurado: true });
      res.json({ eventos: r.data.items || [], configurado: true });
    } catch(e) {
      res.status(500).json({ error: e.message });
    }
  });
});

// Token de la CUENTA DE SERVICIO de Google (JWT firmado -> access token, cacheado
// ~55min). Requiere GOOGLE_SA_EMAIL y GOOGLE_SA_PRIVATE_KEY en el .env. Lee
// calendarios compartidos con esa cuenta de servicio (solo lectura).
// Credenciales de la cuenta de servicio: desde un archivo JSON (mas facil) o desde
// dos variables de entorno. El archivo es lo recomendado: es el JSON que descargas
// de Google tal cual, sin pelearte con los saltos de linea de la llave.
function _gcalSACreds() {
  if (process.env.GOOGLE_SA_KEY_FILE) {
    try { const j = JSON.parse(require('fs').readFileSync(process.env.GOOGLE_SA_KEY_FILE, 'utf8')); return { email: j.client_email, key: j.private_key }; }
    catch (e) { console.error('[GCAL] no se pudo leer GOOGLE_SA_KEY_FILE:', e.message); return {}; }
  }
  return { email: process.env.GOOGLE_SA_EMAIL, key: process.env.GOOGLE_SA_PRIVATE_KEY };
}
let _gcalSA = { token: null, exp: 0 };
async function googleServiceToken() {
  if (_gcalSA.token && Date.now() < _gcalSA.exp) return _gcalSA.token;
  const cr = _gcalSACreds();
  const email = cr.email;
  let key = cr.key;
  if (!email || !key) { if (!_gcalSA.aviso) { console.warn('[GCAL] falta la cuenta de servicio (GOOGLE_SA_KEY_FILE o GOOGLE_SA_EMAIL/PRIVATE_KEY)'); _gcalSA.aviso = true; } return null; }
  key = key.replace(/\\n/g, '\n'); // por si vienen escapados en el .env
  try {
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign(
      { iss: email, scope: 'https://www.googleapis.com/auth/calendar.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 },
      key, { algorithm: 'RS256' });
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
    });
    const d = await resp.json();
    if (!d.access_token) { console.error('[GCAL] service token:', JSON.stringify(d).slice(0, 200)); return null; }
    _gcalSA = { token: d.access_token, exp: Date.now() + ((d.expires_in || 3600) - 60) * 1000 };
    return d.access_token;
  } catch (e) { console.error('[GCAL] error firmando/obteniendo service token:', e.message); return null; }
}
// Token de ESCRITURA (scope calendar.events). Solo funciona si el calendario esta
// compartido con la cuenta de servicio con permiso "Hacer cambios en los eventos".
let _gcalSARW = { token: null, exp: 0 };
async function googleServiceTokenRW() {
  if (_gcalSARW.token && Date.now() < _gcalSARW.exp) return _gcalSARW.token;
  const cr = _gcalSACreds();
  if (!cr.email || !cr.key) return null;
  const key = cr.key.replace(/\\n/g, '\n');
  try {
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign({ iss: cr.email, scope: 'https://www.googleapis.com/auth/calendar.events', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, key, { algorithm: 'RS256' });
    const d = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) }).then(r => r.json());
    if (!d.access_token) { console.error('[GCAL] RW token:', JSON.stringify(d).slice(0, 200)); return null; }
    _gcalSARW = { token: d.access_token, exp: Date.now() + ((d.expires_in || 3600) - 60) * 1000 };
    return d.access_token;
  } catch (e) { console.error('[GCAL] error token RW:', e.message); return null; }
}
// Resuelve el calendar_id de la sucursal del usuario (o la pasada por admin/supervisor).
function _gcalConfigDeUsuario(req) {
  const sucursal = (req.user.rol === 'admin' || req.user.rol === 'supervisor') ? (req.body.sucursal || req.query.sucursal || req.user.sucursal) : req.user.sucursal;
  return new Promise(resolve => db.get('SELECT * FROM google_calendar_config WHERE sucursal=? AND activo=1', [sucursal], (e, r) => resolve(r)));
}
// Editar/mover un evento de Google Calendar (PATCH). Requiere permiso de escritura.
app.put('/api/google-calendar/evento/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), async (req, res) => {
  try {
    const config = await _gcalConfigDeUsuario(req);
    if (!config || !config.calendar_id) return res.status(404).json({ error: 'Tu sucursal no tiene calendario configurado.' });
    const token = await googleServiceTokenRW();
    if (!token) return res.status(500).json({ error: 'Falta la cuenta de servicio de Google en el servidor.' });
    const { fecha, hora_inicio, hora_fin, titulo } = req.body;
    const body = {};
    if (titulo != null) body.summary = titulo;
    if (fecha && hora_inicio) {
      const fin = hora_fin || (function () { const [h, m] = hora_inicio.split(':').map(Number); const t = (h * 60 + m + 60); return String(Math.floor(t / 60) % 24).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); })();
      body.start = { dateTime: fecha + 'T' + (hora_inicio.length === 5 ? hora_inicio + ':00' : hora_inicio) + '-06:00', timeZone: 'America/Mexico_City' };
      body.end = { dateTime: fecha + 'T' + (fin.length === 5 ? fin + ':00' : fin) + '-06:00', timeZone: 'America/Mexico_City' };
    }
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(config.calendar_id)}/events/${encodeURIComponent(req.params.id)}`;
    const r = await fetch(url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (d.error) {
      const forbidden = r.status === 403 || (d.error && d.error.code === 403);
      return res.status(forbidden ? 403 : 500).json({ error: forbidden ? 'La cuenta de servicio no tiene permiso de EDICIÓN en este calendario. En Google Calendar comparte el calendario con ' + (_gcalSACreds().email || 'la cuenta de servicio') + ' con permiso "Hacer cambios en los eventos".' : d.error.message });
    }
    res.json({ ok: true, id: d.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Eliminar un evento de Google Calendar
app.delete('/api/google-calendar/evento/:id', auth, requireRole('admin', 'supervisor', 'recepcionista'), async (req, res) => {
  try {
    const config = await _gcalConfigDeUsuario(req);
    if (!config || !config.calendar_id) return res.status(404).json({ error: 'Tu sucursal no tiene calendario configurado.' });
    const token = await googleServiceTokenRW();
    if (!token) return res.status(500).json({ error: 'Falta la cuenta de servicio de Google en el servidor.' });
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(config.calendar_id)}/events/${encodeURIComponent(req.params.id)}`;
    const r = await fetch(url, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
    if (r.status === 204 || r.status === 200) return res.json({ ok: true });
    if (r.status === 403) return res.status(403).json({ error: 'La cuenta de servicio no tiene permiso de EDICIÓN en este calendario.' });
    const d = await r.json().catch(() => ({}));
    res.status(500).json({ error: (d.error && d.error.message) || 'No se pudo eliminar' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== CPL: cruce de la hoja de compras (Google Sheets) con los contactos =====
let _sheetsSA = { token: null, exp: 0 };
async function googleSheetsToken() {
  if (_sheetsSA.token && Date.now() < _sheetsSA.exp) return _sheetsSA.token;
  const cr = _gcalSACreds();
  if (!cr.email || !cr.key) return null;
  const key = cr.key.replace(/\\n/g, '\n');
  try {
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign({ iss: cr.email, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, key, { algorithm: 'RS256' });
    const d = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) }).then(r => r.json());
    if (!d.access_token) { console.error('[CPL] sheets token:', JSON.stringify(d).slice(0, 200)); return null; }
    _sheetsSA = { token: d.access_token, exp: Date.now() + ((d.expires_in || 3600) - 60) * 1000 };
    return d.access_token;
  } catch (e) { console.error('[CPL] error token sheets:', e.message); return null; }
}

// ==================== CORTE -> EXCEL (Google Sheets) ====================
// Cada servicio palomeado, egreso y pago a colaboradores se escribe en la hoja del corte
// de la sucursal ("Respuestas de formulario 1", "Egresos", "Comisiones Externas") con el
// mismo formato que usaba el Google Form, asi las formulas del Excel siguen funcionando.
// Cada fila lleva una marca BR-S<id> / BR-E<id> / BR-P<id> en una columna sin uso (S o E)
// para encontrarla aunque se muevan filas: corregir o anular actualiza la misma fila
// (anular la deja en ceros con la leyenda ANULADO). Si Google falla, queda pendiente y
// se reintenta cada 5 minutos.
let _sheetsRW = { token: null, exp: 0 };
async function googleSheetsRWToken() {
  if (_sheetsRW.token && Date.now() < _sheetsRW.exp) return _sheetsRW.token;
  const cr = _gcalSACreds();
  if (!cr.email || !cr.key) return null;
  try {
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign({ iss: cr.email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, cr.key.replace(/\\n/g, '\n'), { algorithm: 'RS256' });
    const d = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) }).then(r => r.json());
    if (!d.access_token) { console.error('[CORTE→EXCEL] token:', JSON.stringify(d).slice(0, 200)); return null; }
    _sheetsRW = { token: d.access_token, exp: Date.now() + ((d.expires_in || 3600) - 60) * 1000 };
    return d.access_token;
  } catch (e) { console.error('[CORTE→EXCEL] error token:', e.message); return null; }
}
// 'YYYY-MM-DD HH:MM:SS' -> '16/10/2026 13:05:00' (o solo la fecha). pad = dia/mes con cero.
function _fechaHoja(f, conHora, pad) {
  const [d, t] = String(f || '').split(' ');
  const [y, m, dd] = (d || '').split('-');
  if (!y || !m || !dd) return '';
  const fecha = pad ? `${dd}/${m}/${y}` : `${+dd}/${+m}/${y}`;
  return conHora ? `${fecha} ${(t || '00:00:00').slice(0, 8)}` : fecha;
}
// Texto seguro para USER_ENTERED: que un nombre como "=algo" no se vuelva formula.
// Monto como '$1350.5' para que Sheets (es_MX) lo guarde como numero con formato de moneda, igual que las filas existentes.
function _monedaHoja(v) { return '$' + (Math.round(nz(v) * 100) / 100); }
function _txtHoja(v) { const s = String(v == null ? '' : v); return /^[=+\-@]/.test(s) ? "'" + s : s; }
async function _sheetsReq(token, method, url, body) {
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
  return j;
}
const _dbAll = (sql, p) => new Promise(r => db.all(sql, p || [], (e, x) => r(x || [])));
const _dbRun = (sql, p) => new Promise(r => db.run(sql, p || [], () => r()));

// Lee la hoja: ultima fila ocupada (cualquier celda no vacia) y en que fila esta cada marca BR-.
async function _leerHojaCorte(token, sheetId, hoja, ultimaCol, marcaCol) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent("'" + hoja + "'!A1:" + ultimaCol)}?valueRenderOption=UNFORMATTED_VALUE`;
  const rows = (await _sheetsReq(token, 'GET', url)).values || [];
  const mi = marcaCol.charCodeAt(0) - 65;
  let ultima = 1; const marcas = {};
  rows.forEach((row, i) => {
    if (row.some(c => String(c == null ? '' : c).trim() !== '')) ultima = i + 1;
    const mk = row[mi]; if (mk && /^BR-[SEP]\d+$/.test(String(mk))) marcas[String(mk)] = i + 1;
  });
  return { ultima, marcas };
}

const CORTE_HOJAS = {
  // flag: columna de corte_sheet_config que enciende/apaga esa pestaña. Las tres van apagadas por
  // defecto: todo se queda en BunnyRabbit y se compara con el Excel al final de la semana.
  servicios: {
    flag: 'escribir_servicios',
    tabla: 'servicios', hoja: 'Respuestas de formulario 1', ultimaCol: 'S', pref: 'BR-S',
    sql: `SELECT s.*, u.nombre_corte FROM servicios s LEFT JOIN usuarios u ON u.id=s.tecnica_id
          WHERE s.numero_id=? AND COALESCE(s.sheet_estado,'pendiente') IN ('pendiente','error') ORDER BY s.id LIMIT 200`,
    fila: s => {
      const an = !!s.anulado, z = v => an ? 0 : nz(v);
      return [_fechaHoja(s.fecha, true), _txtHoja(s.telefono), _txtHoja(s.tipo_servicio), _txtHoja(s.cliente), _txtHoja(s.pigmento), _txtHoja(s.cartuchos),
        _txtHoja(s.nombre_corte || s.tecnica_nombre), _txtHoja((an ? 'ANULADO - ' : '') + (s.servicio || '')),
        z(s.precio), z(s.pago_anticipo), z(s.pago_transfer), z(s.pago_tarjeta), z(s.pago_efectivo), z(s.af_transfer), z(s.af_tarjeta),
        z(s.propina_tarjeta), z(s.propina_transfer), _txtHoja(an ? 'Anulado en BunnyRabbit' : s.observaciones), 'BR-S' + s.id];
    }
  },
  egresos: {
    flag: 'escribir_egresos',
    tabla: 'corte_egresos', hoja: 'Egresos', ultimaCol: 'E', pref: 'BR-E',
    sql: `SELECT * FROM corte_egresos WHERE numero_id=? AND COALESCE(sheet_estado,'pendiente') IN ('pendiente','error') ORDER BY id LIMIT 200`,
    fila: e => [_fechaHoja(e.fecha, false, true), _txtHoja((e.anulado ? 'ANULADO - ' : '') + (e.concepto || '')), _monedaHoja(e.anulado ? 0 : e.cantidad), _txtHoja(e.tipo || 'Efectivo'), 'BR-E' + e.id]
  },
  pagos: {
    flag: 'escribir_pagos',
    tabla: 'corte_pagos', hoja: 'Comisiones Externas', ultimaCol: 'E', pref: 'BR-P',
    sql: `SELECT p.*, u.nombre_corte FROM corte_pagos p LEFT JOIN usuarios u ON u.id=p.colaborador_id
          WHERE p.numero_id=? AND COALESCE(p.sheet_estado,'pendiente') IN ('pendiente','error') ORDER BY p.id LIMIT 200`,
    fila: p => [_fechaHoja(p.fecha, false), _txtHoja(p.nombre_corte || p.colaborador_nombre), _monedaHoja(p.anulado ? 0 : p.cantidad), _txtHoja((p.anulado ? 'ANULADO - ' : '') + (p.tipo || '')), 'BR-P' + p.id]
  }
};

async function _syncHojaCorte(token, cfg, D) {
  const pend = await _dbAll(D.sql, [cfg.numero_id]);
  if (!pend.length) return 0;
  const ids = pend.map(x => x.id);
  // 'enviando': si alguien corrige el registro mientras se escribe, vuelve a 'pendiente' y no se pierde el cambio
  await _dbRun(`UPDATE ${D.tabla} SET sheet_estado='enviando' WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  try {
    const { ultima, marcas } = await _leerHojaCorte(token, cfg.sheet_id, D.hoja, D.ultimaCol, D.ultimaCol);
    let siguiente = ultima + 1;
    const data = [], resultado = [];
    for (const it of pend) {
      const enHoja = marcas[D.pref + it.id];
      if (it.anulado && !enHoja) { resultado.push([it.id, null, 'omitido']); continue; }   // anulado que nunca llego al Excel
      const fila = enHoja || siguiente++;
      data.push({ range: `'${D.hoja}'!A${fila}:${D.ultimaCol}${fila}`, values: [D.fila(it)] });
      resultado.push([it.id, `${D.hoja}!A${fila}`, 'ok']);
    }
    if (data.length) await _sheetsReq(token, 'POST', `https://sheets.googleapis.com/v4/spreadsheets/${cfg.sheet_id}/values:batchUpdate`, { valueInputOption: 'USER_ENTERED', data });
    for (const [id, rango, est] of resultado)
      await _dbRun(`UPDATE ${D.tabla} SET sheet_estado=?, sheet_range=COALESCE(?, sheet_range), sheet_error=NULL WHERE id=? AND sheet_estado='enviando'`, [est, rango, id]);
    return data.length;
  } catch (e) {
    await _dbRun(`UPDATE ${D.tabla} SET sheet_estado='error', sheet_error=? WHERE id IN (${ids.map(() => '?').join(',')}) AND sheet_estado='enviando'`, [e.message.slice(0, 300), ...ids]);
    throw e;
  }
}

let _syncCorteCorriendo = false, _syncCorteTimer = null;
function programarSyncCorte(ms) {
  clearTimeout(_syncCorteTimer);
  _syncCorteTimer = setTimeout(() => sincronizarCorteExcel().catch(e => console.error('[CORTE→EXCEL]', e.message)), ms || 3000);
}
async function sincronizarCorteExcel() {
  if (_syncCorteCorriendo) { programarSyncCorte(5000); return; }
  _syncCorteCorriendo = true;
  try {
    const cfgs = await _dbAll("SELECT * FROM corte_sheet_config WHERE activo=1 AND sheet_id IS NOT NULL AND sheet_id!=''");
    if (!cfgs.length) return;
    const token = await googleSheetsRWToken();
    if (!token) return;
    for (const cfg of cfgs) {
      // Cada pestaña por separado: si una falla (p. ej. rango protegido) las demas se siguen escribiendo
      let n = 0; const errores = [];
      for (const D of Object.values(CORTE_HOJAS)) {
        if (!cfg[D.flag]) continue;   // pestaña apagada: esos registros se quedan solo en BunnyRabbit
        try { n += await _syncHojaCorte(token, cfg, D); }
        catch (e) { errores.push(`${D.hoja}: ${e.message}`); console.error('[CORTE→EXCEL]', cfg.sucursal || cfg.numero_id, D.hoja, e.message); }
      }
      await _dbRun('UPDATE corte_sheet_config SET ultima_sync=CURRENT_TIMESTAMP, ultimo_error=? WHERE numero_id=?', [errores.length ? errores.join(' | ').slice(0, 300) : null, cfg.numero_id]);
      if (n) console.log(`[CORTE→EXCEL] ${cfg.sucursal || cfg.numero_id}: ${n} fila(s) escritas`);
    }
  } finally { _syncCorteCorriendo = false; }
}
setInterval(() => sincronizarCorteExcel().catch(e => console.error('[CORTE→EXCEL]', e.message)), 5 * 60 * 1000);
setTimeout(() => programarSyncCorte(1000), 20000);

// Estado de la sincronizacion con el Excel (para mostrarlo en el corte)
app.get('/api/corte/excel-estado', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const { numero_id } = await numeroCorte(req);
    const cfg = await new Promise(r => db.get('SELECT numero_id, sucursal, activo, ultima_sync, ultimo_error, escribir_servicios, escribir_egresos, escribir_pagos, (sheet_id IS NOT NULL AND sheet_id!=\'\') configurada FROM corte_sheet_config WHERE numero_id=?', [numero_id], (e, x) => r(x || null)));
    const cuenta = async (tabla) => (await _dbAll(`SELECT COALESCE(sheet_estado,'pendiente') est, COUNT(*) n FROM ${tabla} WHERE numero_id=? GROUP BY est`, [numero_id]));
    // 'enviados' (no 'ok'): al esparcirse en la respuesta, un contador llamado ok pisaria el ok:true
    const est = { pendiente: 0, error: 0, enviados: 0 };
    // solo cuentan las pestañas que la app escribe
    for (const D of Object.values(CORTE_HOJAS)) {
      if (!cfg || !cfg[D.flag]) continue;
      (await cuenta(D.tabla)).forEach(r => { const k = r.est === 'enviando' ? 'pendiente' : (r.est === 'ok' ? 'enviados' : r.est); if (est[k] !== undefined) est[k] += r.n; });
    }
    res.json({ ok: true, configurada: !!(cfg && cfg.configurada && cfg.activo), ultima_sync: cfg && cfg.ultima_sync, ultimo_error: cfg && cfg.ultimo_error,
      escribe: { servicios: !!(cfg && cfg.escribir_servicios), egresos: !!(cfg && cfg.escribir_egresos), pagos: !!(cfg && cfg.escribir_pagos) }, ...est });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Configurar la hoja del corte de un numero (admin/supervisor). Acepta el link o el ID de la hoja.
app.post('/api/corte/excel-config', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const b = req.body || {};
  const m = String(b.sheet || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  const sheetId = m ? m[1] : String(b.sheet || '').trim();
  if (!b.numero_id || !/^[a-zA-Z0-9_-]{20,}$/.test(sheetId)) return res.status(400).json({ error: 'Falta el número o la hoja no es válida' });
  const n = await new Promise(r => db.get('SELECT sucursal FROM numeros WHERE phone_number_id=?', [b.numero_id], (e, x) => r(x)));
  db.run(`INSERT INTO corte_sheet_config (numero_id, sucursal, sheet_id, activo) VALUES (?,?,?,?)
          ON CONFLICT(numero_id) DO UPDATE SET sheet_id=excluded.sheet_id, sucursal=excluded.sucursal, activo=excluded.activo`,
    [b.numero_id, n && n.sucursal, sheetId, b.activo === false ? 0 : 1],
    e => {
      if (e) return res.status(500).json({ error: e.message });
      res.json({ ok: true, sheet_id: sheetId }); programarSyncCorte(1000);
      auditarCorte(req, { sucursal: n && n.sucursal, numero_id: b.numero_id, accion: 'editar', entidad: 'excel', riesgo: 1, despues: { sheet_id: sheetId, activo: b.activo !== false },
        resumen: `Conectó el Excel del corte a la hoja ${sheetId.slice(0, 10)}…` + (b.activo === false ? ' (apagado)' : '') });
    });
});

// ----- Comparar la semana: BunnyRabbit contra el Excel (Google Form "Respuestas de formulario 1") -----
// Solo lectura. Las filas que escribio la app (marca BR-S) no cuentan: se compara lo que capturaron
// las tecnicas en el Form contra lo que se registro en BunnyRabbit.
function _hojaFecha(v) {
  if (typeof v === 'number') return new Date(Date.UTC(1899, 11, 30) + Math.round(v * 86400000)).toISOString().replace('T', ' ').slice(0, 19);
  const m = String(v || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const p = x => String(x || 0).padStart(2, '0');
  return `${m[3]}-${p(m[2])}-${p(m[1])} ${p(m[4])}:${p(m[5])}:${p(m[6])}`;
}
const _normCmp = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
app.get('/api/corte/comparar', auth, requireRole('recepcionista', 'admin', 'supervisor'), async (req, res) => {
  try {
    const { numero_id } = await numeroCorte(req);
    const { desde, hasta } = req.query;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde || '') || !/^\d{4}-\d{2}-\d{2}$/.test(hasta || '')) return res.status(400).json({ error: 'Fechas inválidas' });
    const cfg = await new Promise(r => db.get('SELECT * FROM corte_sheet_config WHERE numero_id=?', [numero_id], (e, x) => r(x || null)));
    const sheetId = cfg && (cfg.sheet_lectura_id || cfg.sheet_id);
    if (!sheetId) return res.status(400).json({ error: 'Esta sucursal no tiene Excel del corte conectado' });
    const token = await googleSheetsToken();
    if (!token) return res.status(500).json({ error: 'No se pudo conectar con Google' });
    const rangos = ["'Respuestas de formulario 1'!A2:S", "'Egresos'!A2:E", "'Comisiones Externas'!A2:E"];
    const lote = await _sheetsReq(token, 'GET', `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchGet?` + rangos.map(r => 'ranges=' + encodeURIComponent(r)).join('&') + '&valueRenderOption=UNFORMATTED_VALUE');
    const [rows, rowsEg, rowsPag] = (lote.valueRanges || []).map(v => v.values || []);
    const usuarios = await _dbAll('SELECT id, nombre, nombre_corte FROM usuarios WHERE nombre_corte IS NOT NULL');
    const porCorte = {}; usuarios.forEach(u => { porCorte[_normCmp(u.nombre_corte)] = u; });
    const excel = [];
    rows.forEach((r, i) => {
      const f = _hojaFecha(r[0]);
      if (!f || f.slice(0, 10) < desde || f.slice(0, 10) > hasta) return;
      if (/^BR-S\d+$/.test(String(r[18] || ''))) return;            // fila escrita por la app
      if (/^ANULADO/i.test(String(r[7] || ''))) return;
      const col = String(r[6] || '').trim(), u = porCorte[_normCmp(col)];
      excel.push({ fila: i + 2, fecha: f, colaborador: u ? u.nombre : col, colaborador_id: u ? u.id : null, cliente: String(r[3] || '').trim(), servicio: String(r[7] || '').trim(),
        precio: nz(r[8]), pago_anticipo: nz(r[9]), pago_transfer: nz(r[10]), pago_tarjeta: nz(r[11]), pago_efectivo: nz(r[12]), propinas: nz(r[15]) + nz(r[16]) });
    });
    const app_ = (await _dbAll('SELECT * FROM servicios WHERE anulado=0 AND numero_id=? AND date(fecha) BETWEEN date(?) AND date(?) ORDER BY fecha', [numero_id, desde, hasta]))
      .map(s => ({ id: s.id, fecha: s.fecha, colaborador: s.tecnica_nombre, colaborador_id: s.tecnica_id, cliente: s.cliente || '', servicio: s.servicio || s.tipo_servicio || '',
        precio: nz(s.precio), pago_anticipo: nz(s.pago_anticipo), pago_transfer: nz(s.pago_transfer), pago_tarjeta: nz(s.pago_tarjeta), pago_efectivo: nz(s.pago_efectivo),
        propinas: nz(s.propina_tarjeta) + nz(s.propina_transfer) }));
    const mismaPersona = (a, b) => (a.colaborador_id && b.colaborador_id) ? a.colaborador_id === b.colaborador_id : _normCmp(a.colaborador).split(' ')[0] === _normCmp(b.colaborador).split(' ')[0];
    const primer = s => _normCmp(s).split(' ')[0] || '';
    const usados = new Set(), coinciden = [], diferencias = [];
    const pagosIguales = (a, b) => ['pago_efectivo', 'pago_tarjeta', 'pago_transfer', 'pago_anticipo', 'propinas'].every(k => Math.abs(a[k] - b[k]) < 0.01);
    // 1) mismo dia + misma colaboradora + mismo precio (preferir la misma clienta)
    excel.forEach(x => {
      const cands = app_.filter(a => !usados.has(a.id) && a.fecha.slice(0, 10) === x.fecha.slice(0, 10) && mismaPersona(a, x) && Math.abs(a.precio - x.precio) < 0.01);
      const a = cands.find(c => primer(c.cliente) && primer(c.cliente) === primer(x.cliente)) || cands[0];
      if (!a) return;
      usados.add(a.id); x.par = a;
      if (pagosIguales(a, x)) coinciden.push({ app: a, excel: x }); else diferencias.push({ tipo: 'forma de pago distinta', app: a, excel: x });
    });
    // 2) mismo dia + colaboradora + clienta pero distinto precio
    excel.filter(x => !x.par).forEach(x => {
      const a = app_.find(c => !usados.has(c.id) && c.fecha.slice(0, 10) === x.fecha.slice(0, 10) && mismaPersona(c, x) && primer(c.cliente) && primer(c.cliente) === primer(x.cliente));
      if (!a) return;
      usados.add(a.id); x.par = a; diferencias.push({ tipo: 'precio distinto', app: a, excel: x });
    });
    const tot = arr => ({ servicios: arr.length, total: arr.reduce((s, x) => s + x.precio, 0), efectivo: arr.reduce((s, x) => s + x.pago_efectivo, 0), tarjeta: arr.reduce((s, x) => s + x.pago_tarjeta, 0),
      transferencias: arr.reduce((s, x) => s + x.pago_transfer, 0), anticipos: arr.reduce((s, x) => s + x.pago_anticipo, 0), propinas: arr.reduce((s, x) => s + x.propinas, 0) });
    const porCol = {};
    const add = (lado, x) => { const k = _normCmp(x.colaborador).split(' ').slice(0, 2).join(' ') || '—'; const c = porCol[k] = porCol[k] || { nombre: x.colaborador, app_n: 0, app_total: 0, excel_n: 0, excel_total: 0 }; c[lado + '_n']++; c[lado + '_total'] += x.precio; };
    app_.forEach(x => add('app', x)); excel.forEach(x => add('excel', x));

    // Gastos (pestaña Egresos) y pagos a colaboradores (Comisiones Externas, tipo Pagado/Comisión).
    // Se emparejan por monto (y colaboradora en pagos), preferentemente el mismo dia; si no, cualquier dia del periodo.
    const enRango = f => f && f.slice(0, 10) >= desde && f.slice(0, 10) <= hasta;
    const exEg = rowsEg.map((r, i) => ({ fila: i + 2, fecha: _hojaFecha(r[0]), concepto: String(r[1] || '').trim(), cantidad: nz(r[2]), tipo: String(r[3] || '').trim() || 'Efectivo', marca: String(r[4] || '') }))
      .filter(x => enRango(x.fecha) && x.cantidad && !/^BR-E\d+$/.test(x.marca) && !/^ANULADO/i.test(x.concepto));
    const exPag = rowsPag.map((r, i) => { const nom = String(r[1] || '').trim(), u = porCorte[_normCmp(nom)];
      return { fila: i + 2, fecha: _hojaFecha(r[0]), colaborador: u ? u.nombre : nom, colaborador_id: u ? u.id : null, cantidad: nz(r[2]), tipo: String(r[3] || '').trim(), marca: String(r[4] || '') }; })
      .filter(x => enRango(x.fecha) && x.cantidad && /^(pagado|comisi[oó]n)$/i.test(x.tipo) && !/^BR-P\d+$/.test(x.marca));
    const apEg = (await _dbAll('SELECT id, fecha, concepto, cantidad, tipo FROM corte_egresos WHERE numero_id=? AND COALESCE(anulado,0)=0 AND date(fecha) BETWEEN date(?) AND date(?) ORDER BY fecha', [numero_id, desde, hasta]))
      .map(e => ({ ...e, cantidad: nz(e.cantidad) }));
    const apPag = (await _dbAll("SELECT id, fecha, colaborador_id, colaborador_nombre colaborador, cantidad, metodo FROM corte_pagos WHERE numero_id=? AND COALESCE(anulado,0)=0 AND COALESCE(tipo,'Pagado') IN ('Pagado','Comisión') AND date(fecha) BETWEEN date(?) AND date(?) ORDER BY fecha", [numero_id, desde, hasta]))
      .map(p => ({ ...p, cantidad: nz(p.cantidad) }));
    function emparejar(exArr, apArr, misma) {
      const us = new Set(), par = new Set();
      for (const mismoDia of [true, false]) exArr.forEach((x, i) => {
        if (par.has(i)) return;
        const a = apArr.find(c => !us.has(c.id) && Math.abs(c.cantidad - x.cantidad) < 0.01 && misma(c, x) && (!mismoDia || String(c.fecha).slice(0, 10) === x.fecha.slice(0, 10)));
        if (a) { us.add(a.id); par.add(i); }
      });
      const suma = arr => Math.round(arr.reduce((s, x) => s + x.cantidad, 0) * 100) / 100;
      return { app_n: apArr.length, app_total: suma(apArr), excel_n: exArr.length, excel_total: suma(exArr), coinciden: par.size,
        solo_app: apArr.filter(a => !us.has(a.id)), solo_excel: exArr.filter((x, i) => !par.has(i)).map(({ marca, ...r }) => r) };
    }
    const gastos = emparejar(exEg, apEg, () => true);
    const pagosCmp = emparejar(exPag, apPag, mismaPersona);

    res.json({ ok: true, desde, hasta, hoja: sheetId === (cfg && cfg.sheet_id) ? 'corte' : 'lectura', gastos, pagos: pagosCmp,
      totales: { app: tot(app_), excel: tot(excel) }, por_colaborador: Object.values(porCol),
      coinciden: coinciden.length, diferencias: diferencias.map(d => { const { par, ...x } = d.excel; return { tipo: d.tipo, app: d.app, excel: x }; }), solo_app: app_.filter(a => !usados.has(a.id)), solo_excel: excel.filter(x => !x.par).map(x => { const { par, ...r } = x; return r; }) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
function _cplFecha(s) {
  const m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const p = n => String(n).padStart(2, '0');
  return `${m[3]}-${p(m[2])}-${p(m[1])} ${p(m[4] || 0)}:${p(m[5] || 0)}:${p(m[6] || 0)}`;
}
function _cplMonto(s) { const n = parseFloat(String(s || '').replace(/[^0-9.]/g, '')); return isNaN(n) ? null : n; }

// Lee las hojas CPL (una por sucursal), cruza por telefono (ultimos 10 digitos): marca
// compro=1, guarda fecha_compra/servicio/monto, crea los que falten y les pone la
// etiqueta "Compró". Solo procesa filas con estado COMPRÓ.
async function sincronizarCPL(soloSucursal) {
  const token = await googleSheetsToken();
  if (!token) return { error: 'Falta la cuenta de servicio de Google en el servidor' };
  const cond = soloSucursal ? ' AND sucursal=?' : '';
  const cfgs = await new Promise(r => db.all(`SELECT sucursal, sheet_id, pestana FROM cpl_config WHERE activo=1 AND sheet_id IS NOT NULL AND sheet_id!=''${cond}`, soloSucursal ? [soloSucursal] : [], (e, rr) => r(rr || [])));
  if (!cfgs.length) return { error: 'No hay hojas CPL configuradas' };
  const etiquetaId = await new Promise(r => db.get("SELECT id FROM etiquetas WHERE nombre='Compró' LIMIT 1", [], (e, row) => row ? r(row.id) : db.run("INSERT INTO etiquetas (nombre, color, usuario_id) VALUES ('Compró','#2e7d32',NULL)", function () { r(this.lastID); })));
  const mapa = await new Promise(r => db.all("SELECT id, telefono FROM contactos", [], (e, rr) => { const m = {}; (rr || []).forEach(x => { const k = tel10(x.telefono); if (k && !(k in m)) m[k] = x; }); r(m); }));
  const run = (sql, p) => new Promise(res => db.run(sql, p, function () { res(this); }));
  let actualizados = 0, nuevos = 0, filas = 0, errores = [];
  for (const cfg of cfgs) {
    const rango = encodeURIComponent((cfg.pestana || 'CL C. Rafa') + '!A1:N10000');
    let vals;
    try { vals = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${cfg.sheet_id}/values/${rango}`, { headers: { Authorization: 'Bearer ' + token } }).then(r => r.json()); }
    catch (e) { errores.push(cfg.sucursal + ': ' + e.message); continue; }
    if (vals.error) { errores.push(cfg.sucursal + ': ' + vals.error.message); continue; }
    const rows = vals.values || [];
    const head = (rows[0] || []).map(h => String(h || '').trim().toLowerCase());
    const idx = (nombres) => { for (const n of nombres) { const i = head.indexOf(n); if (i >= 0) return i; } return -1; };
    const cTel = idx(['telefono', 'teléfono', 'celular']), cNom = idx(['nombre']), cApe = idx(['apellido']);
    const cServ = idx(['servicio']), cFecha = idx(['fecha_compra', 'fecha']), cMonto = idx(['monto']), cEstado = idx(['estado']);
    if (cTel < 0) { errores.push(cfg.sucursal + ': sin columna telefono'); continue; }
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i]; if (!row) continue;
      if (cEstado >= 0) { const est = String(row[cEstado] || '').trim().toUpperCase(); if (est && est.indexOf('COMPR') < 0) continue; }
      const k = tel10(row[cTel]); if (!k) continue;
      filas++;
      const nombre = [cNom >= 0 ? row[cNom] : '', cApe >= 0 ? row[cApe] : ''].map(x => String(x || '').trim()).filter(Boolean).join(' ').trim() || null;
      const fecha = cFecha >= 0 ? _cplFecha(row[cFecha]) : null;
      const servicio = cServ >= 0 ? (String(row[cServ] || '').trim() || null) : null;
      const monto = cMonto >= 0 ? _cplMonto(row[cMonto]) : null;
      let c = mapa[k];
      if (!c) {
        const tel = '521' + k;
        await run("INSERT OR IGNORE INTO contactos (telefono, nombre, sucursal, origen, etapa, prioridad, compro, fecha_compra, servicio_compra, monto_compra) VALUES (?,?,?, 'cpl', 'Cerrado','Media', 1, ?, ?, ?)", [tel, nombre, cfg.sucursal, fecha, servicio, monto]);
        const nid = await new Promise(r => db.get("SELECT id FROM contactos WHERE telefono=?", [tel], (e, row) => r(row && row.id)));
        c = { id: nid, telefono: tel }; mapa[k] = c; nuevos++;
      } else {
        await run("UPDATE contactos SET compro=1, fecha_compra=COALESCE(?,fecha_compra), servicio_compra=COALESCE(?,servicio_compra), monto_compra=COALESCE(?,monto_compra), nombre=COALESCE(NULLIF(nombre,''),?) WHERE id=?", [fecha, servicio, monto, nombre, c.id]);
        actualizados++;
      }
      if (etiquetaId && c.id) await run("INSERT OR IGNORE INTO contacto_etiquetas (contacto_id, etiqueta_id) VALUES (?,?)", [c.id, etiquetaId]);
    }
    await run("UPDATE cpl_config SET ultima_sync=CURRENT_TIMESTAMP WHERE sucursal=?", [cfg.sucursal]);
  }
  console.log(`[CPL] sync: ${actualizados} actualizados, ${nuevos} nuevos (de ${filas} compras)` + (errores.length ? ' | errores: ' + errores.join('; ') : ''));
  let meta = null;
  try { meta = await enviarComprasCPLaMeta(); } catch (e) { console.error('[CPL→META] error:', e.message); }
  return { ok: true, actualizados, nuevos, total: filas, errores, meta };
}

// Cada venta de la hoja CPL se manda sola a Meta como Purchase (compra en sucursal),
// sin depender de que la técnica palomee "Vino". Meta acepta compras en sucursal
// (action_source=physical_store) de hasta 62 días atrás. event_id fijo por contacto y
// fecha (cpl_<id>_<AAAAMMDD>) para no mandar dos veces la misma venta; también se salta
// si ya salió un Purchase de ese teléfono (palomeo) a ±4 días de la compra.
async function enviarComprasCPLaMeta() {
  const q = (s, p = []) => new Promise(r => db.all(s, p, (e, x) => r(x || [])));
  const h = v => v ? crypto.createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex') : null;
  const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-zñ ]/g, '').trim();
  const nums = await q("SELECT phone_number_id, sucursal, pixel_id, capi_token, capi_version, capi_test_code FROM numeros WHERE capi_activo=1 AND pixel_id IS NOT NULL AND capi_token IS NOT NULL");
  if (!nums.length) return { enviados: 0 };
  const compras = await q(`SELECT id, telefono, nombre, numero_id, sucursal, fecha_compra, servicio_compra, monto_compra FROM contactos
     WHERE compro=1 AND monto_compra > 0 AND fecha_compra >= datetime('now','-62 days')`);
  const logs = await q("SELECT contacto_telefono tel, event_id, created_at FROM facebook_capi_logs WHERE evento_tipo='Purchase'");
  const ids = new Set(logs.map(l => l.event_id));
  const ahora = Math.floor(Date.now() / 1000), limite = ahora - 62 * 86400 + 3600;
  const porPixel = {};
  for (const c of compras) {
    const t = Math.floor(new Date(String(c.fecha_compra).replace(' ', 'T') + '-06:00').getTime() / 1000); // hoja en hora CDMX
    if (!t || t < limite || t > ahora + 3600) continue;
    const eventId = 'cpl_' + c.id + '_' + String(c.fecha_compra).slice(0, 10).replace(/-/g, '');
    if (ids.has(eventId)) continue;
    const t10 = tel10(c.telefono);
    if (logs.some(l => tel10(l.tel) === t10 && Math.abs(new Date(String(l.created_at).replace(' ', 'T') + 'Z') / 1000 - t) < 4 * 86400)) continue;
    const num = nums.find(n => n.phone_number_id === c.numero_id) || nums.find(n => c.sucursal && n.sucursal === c.sucursal);
    if (!num) continue;
    const d = String(c.telefono).replace(/\D/g, '');
    const partes = norm(c.nombre).split(/\s+/).filter(Boolean);
    const user_data = { ph: [...new Set([d, '52' + t10, '521' + t10])].map(h), country: [h('mx')] };
    if (partes[0]) user_data.fn = [h(partes[0])];
    if (partes[1]) user_data.ln = [h(partes[partes.length > 2 ? partes.length - 2 : 1])];
    (porPixel[num.pixel_id] = porPixel[num.pixel_id] || { num, lista: [] }).lista.push({ c, ev: {
      event_name: 'Purchase', event_time: t, event_id: eventId, action_source: 'physical_store', user_data,
      custom_data: { value: Number(c.monto_compra), currency: 'MXN', content_name: c.servicio_compra || undefined, content_type: 'product' } } });
  }
  let enviados = 0, errores = 0;
  for (const { num, lista } of Object.values(porPixel)) {
    const url = `https://graph.facebook.com/${num.capi_version || 'v21.0'}/${num.pixel_id}/events`;
    for (let i = 0; i < lista.length; i += 50) {
      const lote = lista.slice(i, i + 50);
      const body = { data: lote.map(x => x.ev), access_token: num.capi_token };
      if (num.capi_test_code) body.test_event_code = num.capi_test_code;
      try {
        const r = await require('axios').post(url, body);
        for (const x of lote) db.run('INSERT INTO facebook_capi_logs (contacto_nombre, contacto_telefono, evento_tipo, etapa, event_id, status_code, respuesta, numero_id) VALUES (?,?,?,?,?,?,?,?)',
          [x.c.nombre, x.c.telefono, 'Purchase', 'Compra hoja CPL ' + String(x.c.fecha_compra).slice(0, 10), x.ev.event_id, 200, JSON.stringify(r.data), num.phone_number_id]);
        enviados += lote.length;
      } catch (e) {
        const msg = e.response?.data?.error?.message || e.message;
        db.run('INSERT INTO facebook_capi_logs (contacto_nombre, contacto_telefono, evento_tipo, etapa, event_id, status_code, respuesta, numero_id) VALUES (?,?,?,?,?,?,?,?)',
          ['(lote de ' + lote.length + ' compras CPL)', null, 'error', 'Compra hoja CPL', null, e.response?.status || 0, msg, num.phone_number_id]);
        errores += lote.length;
      }
    }
  }
  console.log(`[CPL→META] ${enviados} compras mandadas a Meta` + (errores ? `, ${errores} con error` : ''));
  return { enviados, errores };
}
setInterval(() => sincronizarCPL().catch(() => {}), 6 * 60 * 60 * 1000);
setTimeout(() => sincronizarCPL().catch(() => {}), 2 * 60 * 1000); // también al arrancar

// CPL: config (sucursal -> hoja) y sync manual
app.get('/api/cpl/config', auth, requireRole('admin', 'supervisor'), (req, res) => {
  db.all('SELECT sucursal, sheet_id, pestana, activo, ultima_sync FROM cpl_config ORDER BY sucursal', [], (e, rows) => res.json(rows || []));
});
app.post('/api/cpl/config', auth, requireRole('admin'), (req, res) => {
  const { sucursal, sheet_id, pestana } = req.body;
  if (!sucursal || !sheet_id) return res.status(400).json({ error: 'Sucursal e ID/URL de la hoja son obligatorios' });
  const m = String(sheet_id).match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  const sid = m ? m[1] : String(sheet_id).trim();
  db.run(`INSERT INTO cpl_config (sucursal, sheet_id, pestana, activo) VALUES (?,?,?,1)
     ON CONFLICT(sucursal) DO UPDATE SET sheet_id=excluded.sheet_id, pestana=COALESCE(NULLIF(excluded.pestana,''), pestana), activo=1`,
    [sucursal, sid, pestana || 'CL C. Rafa'], (err) => err ? res.status(500).json({ error: err.message }) : res.json({ ok: true, sheet_id: sid }));
});
app.post('/api/cpl/sync', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const r = await sincronizarCPL(req.body.sucursal || null);
  res.json(r);
});

// (Legado) Refresca un access token OAuth con su refresh_token. Solo se usa si
// una sucursal quedo configurada con el metodo viejo y no hay cuenta de servicio.
async function refrescarTokenGoogle(refreshToken) {
  const id = process.env.GOOGLE_CLIENT_ID, secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!id || !secret) return null;
  try {
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refreshToken, grant_type: 'refresh_token' })
    });
    const d = await resp.json();
    return d.access_token || null;
  } catch (e) { console.error('[GCAL] error al refrescar:', e.message); return null; }
}

// Correo de la cuenta de servicio (con el que hay que compartir los calendarios)
app.get('/api/google-calendar/service-account', auth, requireRole('admin', 'supervisor'), (req, res) => {
  const cr = _gcalSACreds();
  res.json({ email: cr.email || null, configurado: !!(cr.email && cr.key) });
});

// Lista de configuraciones (para la pantalla de admin)
app.get('/api/google-calendar/config', auth, requireRole('admin', 'supervisor'), (req, res) => {
  db.all('SELECT sucursal, calendar_id, activo FROM google_calendar_config ORDER BY sucursal', [], (e, rows) => res.json(rows || []));
});

// Guardar/actualizar el calendario de una sucursal. Con cuenta de servicio solo
// hace falta el ID del calendario (los tokens son opcionales, solo para el metodo viejo).
app.post('/api/google-calendar/config', auth, requireRole('admin'), (req, res) => {
  const { sucursal, calendar_id, access_token, refresh_token, activo } = req.body;
  if (!sucursal || !calendar_id) return res.status(400).json({ error: 'Sucursal y ID de calendario son obligatorios' });
  db.run(
    `INSERT INTO google_calendar_config (sucursal, calendar_id, access_token, refresh_token, activo)
     VALUES (?,?,?,?,?)
     ON CONFLICT(sucursal) DO UPDATE SET calendar_id=excluded.calendar_id, activo=excluded.activo`,
    [sucursal, calendar_id, access_token || null, refresh_token || null, activo === 0 ? 0 : 1],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    }
  );
});

// ── ASISTENCIAS (palomeo Vino / No vino) ───────────────────────────────────
// Base del sistema de cortes del recepcionista. La tecnica marca en "Mis citas
// de hoy" si la clienta asistio. Como los eventos de Google son de solo lectura,
// el estado se guarda aqui, ligado al id del evento (event_id).
app.get('/api/asistencias', auth, (req, res) => {
  const sucursal = (req.user.rol === 'tecnica' || req.user.rol === 'recepcionista')
    ? req.user.sucursal : req.query.sucursal;
  if (!sucursal) return res.status(400).json({ error: 'Sucursal requerida' });
  const cond = ['sucursal = ?']; const params = [sucursal];
  if (req.query.fecha) { cond.push('fecha = ?'); params.push(req.query.fecha); }
  db.all(`SELECT event_id, fecha, cliente, servicio, hora, estado, monto, metodo_pago, tecnica_id FROM asistencias WHERE ${cond.join(' AND ')}`,
    params, (e, rows) => e ? res.status(500).json({ error: e.message }) : res.json(rows || []));
});

// Normaliza un nombre para cruzar la cita de Google (que trae "Nombre-Bel SUCURSAL",
// emojis, etc.) contra los nombres de los contactos: toma la parte antes del "-", quita
// acentos, emojis y simbolos, y colapsa espacios.
function normNombre(s) {
  return String(s || '').normalize('NFC')
    .split('-')[0]
    .replace(/[áàäâã]/gi, 'a').replace(/[éèëê]/gi, 'e').replace(/[íìïî]/gi, 'i')
    .replace(/[óòöôõ]/gi, 'o').replace(/[úùüû]/gi, 'u').replace(/ñ/gi, 'n')
    .replace(/[^A-Za-z\s]/g, ' ')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

// Al marcar "Vino" (asistio) desde el rol TECNICA: cruza el nombre de la cita con los
// contactos; si hay UNA sola coincidencia dispara Purchase a Meta y mueve la etapa a
// Cerrado (para que la recepcionista lo vea). Con 0 o varias coincidencias no dispara.
async function procesarVinoCapi(asis, rol) {
  try {
    if (rol !== 'tecnica' || !asis.cliente) return;
    const clave = normNombre(asis.cliente);
    if (clave.length < 3) return;
    const contactos = await new Promise(r => db.all(
      "SELECT id, telefono, nombre, numero_id, sucursal FROM contactos WHERE nombre IS NOT NULL AND nombre != ''",
      [], (e, rr) => r(rr || [])));
    let matches = contactos.filter(c => normNombre(c.nombre) === clave);
    if (matches.length > 1 && asis.sucursal) {
      const porSuc = matches.filter(c => c.sucursal === asis.sucursal);
      if (porSuc.length) matches = porSuc;
    }
    if (matches.length !== 1) { console.log('[VINO] "' + asis.cliente + '" -> ' + matches.length + ' coincidencias; no se dispara Purchase'); return; }
    const c = matches[0];
    db.run("UPDATE contactos SET etapa='Cerrado', etapa_desde=CURRENT_TIMESTAMP WHERE id=?", [c.id]);
    await sendCapiEvent('Purchase', { nombre: c.nombre, telefono: c.telefono, etapa: 'Cerrado', numero_id: c.numero_id });
    console.log('[VINO] Purchase + Cerrado para ' + (c.nombre || c.telefono));
  } catch (e) { console.error('[VINO]', e.message || e); }
}

// Crea o actualiza el servicio (del corte) ligado a una cita cuando la tecnica
// palomea "Vino" y captura el cobro. La comision se calcula sola. Un servicio por
// cita (event_id): si re-palomea, se actualiza en vez de duplicar.
async function upsertServicioPalomeo(eventId, b, req, ctx) {
  const tasa = await tasaComision(b.tipo_servicio, ctx.sucursal, b.servicio || ctx.servicio);
  const precio = nz(b.precio);
  const comision = comisionServicio(precio, tasa);
  const numero_id = req.user.numero_id || null;
  const tecnicaNombre = req.user.rol === 'tecnica' ? req.user.nombre : (b.tecnica_nombre || null);
  const cliente = ctx.cliente || b.cliente || null;
  const servicio = b.servicio || ctx.servicio || null;
  const vals = [ctx.sucursal, numero_id, ctx.tecnicaId, tecnicaNombre, cliente, servicio, b.tipo_servicio || null,
    precio, nz(b.pago_efectivo), nz(b.pago_tarjeta), nz(b.pago_transfer), nz(b.pago_anticipo),
    nz(b.propina_tarjeta), nz(b.propina_transfer), b.observaciones || null, b.pigmento || null, b.cartuchos || null, comision, tasa];
  const existente = await new Promise(r => db.get('SELECT * FROM servicios WHERE event_id=?', [eventId], (e, x) => r(x)));
  if (existente) {
    await new Promise((resolve, reject) => db.run(
      `UPDATE servicios SET sucursal=?, numero_id=?, tecnica_id=?, tecnica_nombre=?, cliente=?, servicio=?, tipo_servicio=?,
         precio=?, pago_efectivo=?, pago_tarjeta=?, pago_transfer=?, pago_anticipo=?, propina_tarjeta=?, propina_transfer=?,
         observaciones=?, pigmento=?, cartuchos=?, comision=?, comision_tasa=?, anulado=0, sheet_estado='pendiente', updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      [...vals, existente.id], e => e ? reject(e) : resolve()));
    const nuevo = await new Promise(r => db.get('SELECT * FROM servicios WHERE id=?', [existente.id], (e, x) => r(x)));
    return { id: existente.id, comision, tasa, actualizado: true, antes: existente, despues: nuevo };
  }
  const id = await new Promise((resolve, reject) => db.run(
    `INSERT INTO servicios (sucursal, numero_id, tecnica_id, tecnica_nombre, cliente, servicio, tipo_servicio,
       precio, pago_efectivo, pago_tarjeta, pago_transfer, pago_anticipo, propina_tarjeta, propina_transfer,
       observaciones, pigmento, cartuchos, comision, comision_tasa, event_id, creado_por, fecha)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [...vals, eventId, req.user.id, ctx.fecha ? (String(ctx.fecha).length === 10 ? ctx.fecha + ' ' + ahoraMX().slice(11) : ctx.fecha) : ahoraMX()],
    function (e) { e ? reject(e) : resolve(this.lastID); }));
  const nuevo = await new Promise(r => db.get('SELECT * FROM servicios WHERE id=?', [id], (e, x) => r(x)));
  return { id, comision, tasa, creado: true, despues: nuevo };
}
// Bitacora del palomeo: alta, correccion (con antes/despues) o anulacion por "No vino"/desmarcar
function auditarPalomeo(req, svc) {
  if (!svc || !svc.despues) return;
  const s = svc.despues;
  if (svc.creado || (svc.antes && svc.antes.anulado)) {
    return auditarCorte(req, { sucursal: s.sucursal, numero_id: s.numero_id, accion: 'crear', entidad: 'servicio', entidad_id: s.id, riesgo: 0, despues: _svFoto(s),
      resumen: `${s.tipo_servicio === 'Producto' ? 'Venta extra en el cobro' : /#svc\d+$/.test(s.event_id || '') ? 'Servicio adicional en el cobro' : 'Palomeó "Vino"'} de ${_audPrim(s.tecnica_nombre)}: ${s.servicio || s.tipo_servicio || ''} ${_audM(s.precio)} (${_svPagoTxt(s)})` + (s.cliente ? ` · clienta ${s.cliente}` : '') });
  }
  const a = svc.antes, fa = _svFoto(a), fb = _svFoto(s);
  const dif = Object.keys(fb).filter(k => k !== 'anulado' && String(fa[k]) !== String(fb[k]));
  if (!dif.length) return;
  auditarCorte(req, { sucursal: s.sucursal, numero_id: s.numero_id, accion: 'editar', entidad: 'servicio', entidad_id: s.id, riesgo: _svRiesgoEdicion(a, s), antes: fa, despues: fb,
    resumen: `Corrigió el cobro de ${_audPrim(s.tecnica_nombre)} (${s.servicio || s.tipo_servicio || ''}): ` +
      dif.map(k => typeof fb[k] === 'number' ? `${k} ${_audM(fa[k])} → ${_audM(fb[k])}` : `${k} "${fa[k] || '—'}" → "${fb[k] || '—'}"`).join(', ') });
}
// v1.22: las ventas extra de una cita (pomadas) se guardan con event_id "<cita>#extraN"
// v1.23: los servicios adicionales de la misma cita (eyeliner, baby lips...) con "<cita>#svcN"
const _sqlCitaYExtras = '(event_id=? OR instr(event_id, ?)=1)';
const _paramsCitaYExtras = eventId => [eventId, eventId + '#'];
async function auditarAnulacionPalomeo(req, eventId, porQue) {
  const filas = await new Promise(r => db.all(`SELECT * FROM servicios WHERE ${_sqlCitaYExtras} AND anulado=0`, _paramsCitaYExtras(eventId), (e, x) => r(x || [])));
  filas.forEach(s => auditarCorte(req, { sucursal: s.sucursal, numero_id: s.numero_id, accion: 'anular', entidad: 'servicio', entidad_id: s.id, riesgo: 2, antes: _svFoto(s),
    resumen: `${porQue} → se anuló ${s.tipo_servicio === 'Producto' ? 'la venta extra' : 'el servicio'} de ${_audPrim(s.tecnica_nombre)}: ${s.servicio || s.tipo_servicio || ''} ${_audM(s.precio)}` + (s.cliente ? ` · clienta ${s.cliente}` : '') }));
}

app.post('/api/asistencias', auth, requireRole('tecnica', 'recepcionista', 'admin', 'supervisor'), async (req, res) => {
  const { event_id, fecha, cliente, servicio, hora, estado } = req.body;
  if (!event_id) return res.status(400).json({ error: 'event_id requerido' });
  const sucursal = (req.user.rol === 'tecnica' || req.user.rol === 'recepcionista')
    ? req.user.sucursal : (req.body.sucursal || null);
  // Estado vacio = des-marcar (borrar la fila) + anular el servicio ligado (sale del corte)
  if (!estado) {
    await auditarAnulacionPalomeo(req, event_id, 'Desmarcó "Vino" de la cita');
    db.run(`UPDATE servicios SET anulado=1, sheet_estado='pendiente', updated_at=CURRENT_TIMESTAMP WHERE ${_sqlCitaYExtras}`, _paramsCitaYExtras(event_id), () => programarSyncCorte());
    return db.run('DELETE FROM asistencias WHERE event_id = ?', [event_id],
      err => err ? res.status(500).json({ error: err.message }) : res.json({ ok: true, estado: null }));
  }
  if (!['asistio', 'no_asistio'].includes(estado)) return res.status(400).json({ error: 'Estado invalido' });
  const tecnicaId = req.user.rol === 'tecnica' ? req.user.id : (req.body.tecnica_id || null);
  if (estado === 'no_asistio') await auditarAnulacionPalomeo(req, event_id, 'Marcó "No vino" en una cita que ya tenía cobro');
  db.run(
    `INSERT INTO asistencias (event_id, sucursal, fecha, cliente, servicio, hora, estado, tecnica_id, marcado_por, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
     ON CONFLICT(event_id) DO UPDATE SET estado=excluded.estado, fecha=excluded.fecha, cliente=excluded.cliente,
       servicio=excluded.servicio, hora=excluded.hora, marcado_por=excluded.marcado_por, updated_at=CURRENT_TIMESTAMP`,
    [event_id, sucursal, fecha || null, cliente || null, servicio || null, hora || null, estado, tecnicaId, req.user.id],
    async err => {
      if (err) return res.status(500).json({ error: err.message });
      // "No vino": anular cualquier servicio ligado a esta cita (sale del corte)
      if (estado === 'no_asistio') {
        db.run(`UPDATE servicios SET anulado=1, sheet_estado='pendiente', updated_at=CURRENT_TIMESTAMP WHERE ${_sqlCitaYExtras}`, _paramsCitaYExtras(event_id), () => programarSyncCorte());
        return res.json({ ok: true, estado });
      }
      // "Vino" con cobro: crear/actualizar el servicio del corte
      let svc = null; const extrasSvc = [], serviciosSvc = [];
      try {
        if (nz(req.body.precio) > 0) svc = await upsertServicioPalomeo(event_id, req.body, req, { sucursal, cliente, servicio, hora, fecha, tecnicaId });
        // v1.22: ventas extra del mismo cobro (pomadas u otros productos). Cada una es una linea del corte, sin comision.
        // Si el cobro se vuelve a guardar, las que ya no vienen se anulan (solo si el formulario manda la lista).
        if (svc && Array.isArray(req.body.extras)) {
          const lista = req.body.extras.filter(x => x && nz(x.precio) > 0).slice(0, 10);
          for (let i = 0; i < lista.length; i++) {
            const x = lista[i], met = x.metodo === 'Tarjeta' ? 'pago_tarjeta' : x.metodo === 'Transferencia' ? 'pago_transfer' : 'pago_efectivo';
            const b = { tipo_servicio: 'Producto', servicio: String(x.concepto || 'Pomada').trim().slice(0, 80) || 'Pomada', precio: nz(x.precio),
              pago_efectivo: 0, pago_tarjeta: 0, pago_transfer: 0, pago_anticipo: 0, [met]: nz(x.precio), observaciones: 'Venta extra en el cobro de la cita' };
            extrasSvc.push(await upsertServicioPalomeo(event_id + '#extra' + (i + 1), b, req, { sucursal, cliente, servicio: b.servicio, hora, fecha, tecnicaId }));
          }
          const sobran = await new Promise(r => db.all("SELECT * FROM servicios WHERE instr(event_id, ?)=1 AND anulado=0", [event_id + '#extra'], (e, x) => r(x || [])));
          for (const s of sobran.filter(s => !extrasSvc.some(v => v.id === s.id))) {
            await new Promise(r => db.run("UPDATE servicios SET anulado=1, sheet_estado='pendiente', updated_at=CURRENT_TIMESTAMP WHERE id=?", [s.id], () => r()));
            auditarCorte(req, { sucursal: s.sucursal, numero_id: s.numero_id, accion: 'anular', entidad: 'servicio', entidad_id: s.id, riesgo: 1, antes: _svFoto(s),
              resumen: `Quitó la venta extra ${s.servicio || ''} ${_audM(s.precio)} al volver a guardar el cobro` + (s.cliente ? ` · clienta ${s.cliente}` : '') });
          }
        }
        // v1.23: servicios adicionales de la misma cita (otro servicio de micro, con su propia comision y material)
        if (svc && Array.isArray(req.body.servicios_extra)) {
          const lista = req.body.servicios_extra.filter(x => x && nz(x.precio) > 0).slice(0, 10);
          for (let i = 0; i < lista.length; i++) {
            const x = lista[i];
            const b = { tipo_servicio: String(x.tipo_servicio || 'Micropigmentación').slice(0, 40), servicio: String(x.servicio || '').trim().slice(0, 80) || null,
              precio: nz(x.precio), pago_efectivo: nz(x.pago_efectivo), pago_tarjeta: nz(x.pago_tarjeta), pago_transfer: nz(x.pago_transfer), pago_anticipo: nz(x.pago_anticipo),
              propina_tarjeta: nz(x.propina_tarjeta), propina_transfer: nz(x.propina_transfer), pigmento: x.pigmento || null, cartuchos: x.cartuchos || null,
              observaciones: 'Servicio adicional en la misma cita' };
            serviciosSvc.push(await upsertServicioPalomeo(event_id + '#svc' + (i + 1), b, req, { sucursal, cliente, servicio: b.servicio, hora, fecha, tecnicaId }));
          }
          const sobran = await new Promise(r => db.all("SELECT * FROM servicios WHERE instr(event_id, ?)=1 AND anulado=0", [event_id + '#svc'], (e, x) => r(x || [])));
          for (const s of sobran.filter(s => !serviciosSvc.some(v => v.id === s.id))) {
            await new Promise(r => db.run("UPDATE servicios SET anulado=1, sheet_estado='pendiente', updated_at=CURRENT_TIMESTAMP WHERE id=?", [s.id], () => r()));
            auditarCorte(req, { sucursal: s.sucursal, numero_id: s.numero_id, accion: 'anular', entidad: 'servicio', entidad_id: s.id, riesgo: 1, antes: _svFoto(s),
              resumen: `Quitó el servicio adicional ${s.servicio || s.tipo_servicio || ''} ${_audM(s.precio)} al volver a guardar el cobro` + (s.cliente ? ` · clienta ${s.cliente}` : '') });
          }
        }
      } catch (e) { console.error('[CORTE palomeo]', e.message); }
      res.json({ ok: true, estado, servicio: svc && { id: svc.id, comision: svc.comision, tasa: svc.tasa, creado: !!svc.creado, actualizado: !!svc.actualizado }, extras: extrasSvc.length, servicios_extra: serviciosSvc.length });
      if (svc) { auditarPalomeo(req, svc); extrasSvc.forEach(x => auditarPalomeo(req, x)); serviciosSvc.forEach(x => auditarPalomeo(req, x)); programarSyncCorte(); }
      // "Vino" -> cruzar por nombre, disparar Purchase y mover a Cerrado
      procesarVinoCapi({ cliente, sucursal }, req.user.rol).catch(e => console.error('[VINO]', e.message));
    }
  );
});

// Técnicas disponibles por sucursal
app.get('/api/tecnicas', auth, (req, res) => {
  const sucursal = req.query.sucursal || req.user.sucursal;
  db.all(`SELECT id, nombre FROM usuarios WHERE rol='tecnica' AND sucursal=?`, [sucursal], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});


// ============================================
// CONFIRMACIONES POR DÍA (técnica confirma / avisa que no puede)
// ============================================

// La técnica confirma que está enterada y acudirá ese día, o avisa que no puede
// (esto último genera una alerta para el gerente/supervisor). Upsert por día.
app.post('/api/confirmaciones', auth, requireRole('tecnica', 'admin'), (req, res) => {
  const { fecha, estado, motivo } = req.body;
  if (!fecha || !['confirmada', 'no_puede'].includes(estado)) return res.status(400).json({ error: 'Datos inválidos' });
  db.run(
    `INSERT INTO confirmaciones_dia (usuario_id, usuario_nombre, sucursal, fecha, estado, motivo, visto_gerente, updated_at)
     VALUES (?,?,?,?,?,?,0,CURRENT_TIMESTAMP)
     ON CONFLICT(usuario_id, fecha) DO UPDATE SET estado=excluded.estado, motivo=excluded.motivo,
       visto_gerente=0, updated_at=CURRENT_TIMESTAMP`,
    [req.user.id, req.user.nombre || null, req.user.sucursal || null, fecha, estado, motivo || null],
    err => err ? res.status(500).json({ error: err.message }) : res.json({ ok: true, estado })
  );
});

// La técnica consulta su propio estado de confirmación en un rango de fechas.
app.get('/api/confirmaciones/mias', auth, requireRole('tecnica', 'admin'), (req, res) => {
  const { fecha_inicio, fecha_fin } = req.query;
  const cond = ['usuario_id = ?']; const params = [req.user.id];
  if (fecha_inicio) { cond.push('fecha >= ?'); params.push(fecha_inicio); }
  if (fecha_fin) { cond.push('fecha <= ?'); params.push(fecha_fin); }
  db.all(`SELECT fecha, estado, motivo FROM confirmaciones_dia WHERE ${cond.join(' AND ')}`,
    params, (e, rows) => e ? res.status(500).json({ error: e.message }) : res.json(rows || []));
});

// El gerente/supervisor ve las alertas de técnicas que NO pueden acudir (de hoy en
// adelante), con el teléfono de la técnica para poder comunicarse por WhatsApp.
app.get('/api/confirmaciones/alertas', auth, requireRole('supervisor', 'admin'), (req, res) => {
  const hoy = new Date().toISOString().split('T')[0];
  const cond = ["c.estado = 'no_puede'", 'c.fecha >= ?']; const params = [hoy];
  if (req.user.rol === 'supervisor') { cond.push('c.sucursal = ?'); params.push(req.user.sucursal); }
  else if (req.query.sucursal) { cond.push('c.sucursal = ?'); params.push(req.query.sucursal); }
  db.all(`SELECT c.id, c.usuario_id, c.usuario_nombre, c.sucursal, c.fecha, c.motivo, c.visto_gerente, c.updated_at,
                 u.telefono, u.email
          FROM confirmaciones_dia c LEFT JOIN usuarios u ON u.id = c.usuario_id
          WHERE ${cond.join(' AND ')} ORDER BY c.fecha, c.updated_at DESC`,
    params, (e, rows) => e ? res.status(500).json({ error: e.message }) : res.json(rows || []));
});

// El gerente marca una alerta como atendida (deja de contar en el badge).
app.post('/api/confirmaciones/:id/visto', auth, requireRole('supervisor', 'admin'), (req, res) => {
  const cond = ['id = ?']; const params = [req.params.id];
  if (req.user.rol === 'supervisor') { cond.push('sucursal = ?'); params.push(req.user.sucursal); }
  db.run(`UPDATE confirmaciones_dia SET visto_gerente=1 WHERE ${cond.join(' AND ')}`,
    params, err => err ? res.status(500).json({ error: err.message }) : res.json({ ok: true }));
});

// ============================================
// CRON + NOTIFICACIONES WHATSAPP A TÉCNICAS
// ============================================
const cronJobs = require('node-cron');

// Nombre (en Meta) de la plantilla de utilidad del recordatorio nocturno. Se crea
// desde Admin → Plantillas con el nombre "Recordatorio citas manana" (Meta lo
// normaliza a este slug). Mientras no esté aprobada, el cron cae a texto libre.
const PLANTILLA_RECORDATORIO = 'recordatorio_citas_manana';

// Envía una plantilla SIN variables (texto fijo). A diferencia del texto libre,
// una plantilla aprobada llega fuera de la ventana de 24h de Meta.
async function enviarPlantillaWhatsApp(phoneNumberId, token, telefono, nombrePlantilla, idioma) {
  try {
    const tel = String(telefono).replace(/\D/g, '');
    const to = tel.length === 10 ? '52' + tel : tel;
    const response = await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: { name: nombrePlantilla, language: { code: idioma || 'es' } }
      })
    });
    const data = await response.json();
    return { ok: !data.error, data };
  } catch(e) {
    return { ok: false, error: e.message };
  }
}

async function enviarMensajeWhatsApp(phoneNumberId, token, telefono, mensaje) {
  try {
    const telefonoLimpio = telefono.replace(/\D/g, '');
    // Solo anteponer 52 a numeros locales MX de 10 digitos. Si ya trae codigo de
    // pais (11+ digitos, p.ej. US con 1) se respeta tal cual.
    const telefonoFinal = telefonoLimpio.length === 10 ? '52' + telefonoLimpio : telefonoLimpio;
    const response = await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: telefonoFinal,
        type: 'text',
        text: { body: mensaje }
      })
    });
    const data = await response.json();
    return { ok: !data.error, data };
  } catch(e) {
    return { ok: false, error: e.message };
  }
}

async function obtenerDatosSucursal(sucursalNombre) {
  return new Promise((resolve, reject) => {
    db.get(`SELECT s.phone_number_id, n.token FROM sucursales s
            LEFT JOIN numeros n ON n.phone_number_id = s.phone_number_id
            WHERE s.nombre = ? AND s.activo = 1`, [sucursalNombre], (err, row) => {
      if (err) reject(err); else resolve(row);
    });
  });
}

async function notificarTecnicaCitaNueva(citaId) {
  try {
    const cita = await new Promise((resolve, reject) => {
      db.get(`SELECT c.*, u.nombre as tecnica_nombre, u.email as tecnica_email,
              ct.nombre as contacto_nombre, ct.telefono as contacto_tel,
              u2.nombre as recepcionista_nombre
              FROM citas c
              LEFT JOIN usuarios u ON c.tecnica_id = u.id
              LEFT JOIN contactos ct ON c.contacto_id = ct.id
              LEFT JOIN usuarios u2 ON c.recepcionista_id = u2.id
              WHERE c.id = ?`, [citaId], (err, row) => {
        if (err) reject(err); else resolve(row);
      });
    });

    if (!cita || !cita.tecnica_id) return;

    // Obtener teléfono de la técnica desde contactos o email
    const tecnicaContacto = await new Promise((resolve) => {
      db.get(`SELECT telefono FROM contactos WHERE nombre LIKE ? LIMIT 1`,
        ['%' + (cita.tecnica_nombre || '') + '%'], (err, row) => resolve(row));
    });

    // Obtener número de la sucursal
    const sucursal = await obtenerDatosSucursal(cita.sucursal);
    if (!sucursal || !sucursal.phone_number_id || !sucursal.token) return;

    // Buscar teléfono de la técnica en usuarios
    const tecnicaUser = await new Promise((resolve) => {
      db.get(`SELECT telefono, numero_id FROM usuarios WHERE id = ?`, [cita.tecnica_id], (err, row) => resolve(row));
    });

    // Usar telefono personal o numero_id como fallback
    const telefonoTecnica = tecnicaUser?.telefono || tecnicaUser?.numero_id;
    if (!telefonoTecnica) {
      console.log(`[NOTIF] Técnica ${cita.tecnica_nombre} no tiene teléfono configurado`);
      return;
    }

    const fecha = new Date(cita.fecha + 'T12:00:00').toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' });
    const quien = cita.nombre_asistente || cita.contacto_nombre || 'Sin nombre';
    const mensaje = `🌸 *Nueva cita agendada*\n\nHola ${cita.tecnica_nombre}, tienes una nueva cita:\n\n📅 *Fecha:* ${fecha}\n🕐 *Hora:* ${cita.hora_inicio?.slice(0,5)}${cita.hora_fin ? ' – ' + cita.hora_fin.slice(0,5) : ''}\n👤 *Clienta:* ${quien}\n✂️ *Servicio:* ${cita.servicio || 'Sin especificar'}${cita.notas ? '\n📝 *Notas:* ' + cita.notas : ''}\n\nAgendada por: ${cita.recepcionista_nombre || 'Sistema'}`;

    await enviarMensajeWhatsApp(sucursal.phone_number_id, sucursal.token, telefonoTecnica, mensaje);
    console.log(`[NOTIF] Mensaje enviado a técnica ${cita.tecnica_nombre} por cita ${citaId}`);
  } catch(e) {
    console.error('[NOTIF] Error notificando técnica:', e.message);
  }
}

// Lee de Google Calendar los eventos de una sucursal para un día (YYYY-MM-DD),
// interpretando el día en zona de México (-06:00), igual que el endpoint web.
async function leerEventosCalendarioSucursal(sucursalNombre, fecha) {
  const config = await new Promise(resolve =>
    db.get(`SELECT * FROM google_calendar_config WHERE sucursal=? AND activo=1`, [sucursalNombre], (e, r) => resolve(r)));
  if (!config || !config.calendar_id) return [];
  const token = (await googleServiceToken()) || config.access_token;
  if (!token) return [];
  const timeMin = new Date(fecha + 'T00:00:00-06:00').toISOString();
  const timeMax = new Date(fecha + 'T23:59:59-06:00').toISOString();
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(config.calendar_id)}/events?timeMin=${timeMin}&timeMax=${timeMax}&singleEvents=true&orderBy=startTime`;
  try {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const data = await r.json();
    if (data.error) { console.error('[CRON] gcal', sucursalNombre, data.error.message); return []; }
    return data.items || [];
  } catch (e) { console.error('[CRON] gcal', sucursalNombre, e.message); return []; }
}

// El título de la cita termina con el "tag" de la técnica tras un guion
// ("Maria Velazquez-Bel"). Mismo criterio de match que el frontend de tecnica.html.
function _normTag(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, ''); }
function eventoEsDeTecnica(summary, tecnicaNombre) {
  const partes = String(summary || '').split('-');
  if (partes.length < 2) return false;                 // sin tag no se atribuye en el recordatorio
  const tag = _normTag(partes[partes.length - 1]);
  const primer = _normTag(String(tecnicaNombre || '').split(/\s+/)[0]);
  if (!tag || !primer) return false;
  return primer.startsWith(tag) || tag.startsWith(primer);
}

// Fecha de mañana en zona de México (YYYY-MM-DD), robusta ante DST/UTC.
function fechaMananaMx() {
  const hoyMx = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const [Y, M, D] = hoyMx.split('-').map(Number);
  return new Date(Date.UTC(Y, M - 1, D + 1)).toISOString().split('T')[0];
}

// CRON — Recordatorio la noche anterior (8pm MX) con las citas de mañana de
// Google Calendar. A cada técnica se le mandan SOLO las suyas (match por tag).
cronJobs.schedule('0 20 * * *', async () => {
  const fechaManana = fechaMananaMx();
  console.log('[CRON] Recordatorio 8pm para', fechaManana);
  const sucursales = await new Promise(resolve =>
    db.all(`SELECT nombre FROM sucursales WHERE activo=1`, [], (e, rows) => resolve(rows || [])));

  for (const s of sucursales) {
    const datos = await obtenerDatosSucursal(s.nombre);
    if (!datos?.phone_number_id || !datos?.token) continue;
    const eventos = await leerEventosCalendarioSucursal(s.nombre, fechaManana);
    if (!eventos.length) continue;
    const tecnicas = await new Promise(resolve =>
      db.all(`SELECT id, nombre, telefono, numero_id FROM usuarios WHERE rol='tecnica' AND sucursal=?`, [s.nombre], (e, rows) => resolve(rows || [])));
    const fechaTexto = new Date(fechaManana + 'T12:00:00').toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' });

    for (const t of tecnicas) {
      const tel = t.telefono || t.numero_id;
      if (!tel) continue;
      const suyas = eventos.filter(e => eventoEsDeTecnica(e.summary, t.nombre));
      if (!suyas.length) continue;
      const lista = suyas.map((e, i) => {
        const ini = e.start?.dateTime
          ? new Date(e.start.dateTime).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Mexico_City' })
          : 'Todo el día';
        return `${i + 1}. ${ini} — ${e.summary || 'Cita'}`;
      }).join('\n');
      const mensaje = `🌙 *Recordatorio para mañana*\n\nHola ${t.nombre}, mañana *${fechaTexto}* tienes *${suyas.length} cita${suyas.length > 1 ? 's' : ''}*:\n\n${lista}\n\nEntra a la app para confirmar que estás enterada. Si no puedes acudir, avísale a tu gerente desde ahí. ¡Excelente jornada! 🌸`;
      // 1) Plantilla de utilidad (llega fuera de la ventana de 24h). 2) Si no está
      //    aprobada aún o falla, respaldo con texto libre (solo llega dentro de 24h).
      let via = 'plantilla';
      let r = await enviarPlantillaWhatsApp(datos.phone_number_id, datos.token, tel, PLANTILLA_RECORDATORIO, 'es');
      if (!r.ok) { via = 'texto'; r = await enviarMensajeWhatsApp(datos.phone_number_id, datos.token, tel, mensaje); }
      console.log(`[CRON] 8pm ${s.nombre} -> ${t.nombre} (${via}): ${r.ok ? 'enviado' : 'fallo ' + JSON.stringify(r.data || r.error)}`);
    }
  }
}, { timezone: 'America/Mexico_City' });

// CRON — Recordatorio mismo día a las 7am
cronJobs.schedule('0 7 * * *', async () => {
  console.log('[CRON] Enviando recordatorios mañana...');
  const hoy = new Date().toISOString().split('T')[0];

  db.all(`SELECT c.*, u.nombre as tecnica_nombre, ct.nombre as contacto_nombre
          FROM citas c
          LEFT JOIN usuarios u ON c.tecnica_id = u.id
          LEFT JOIN contactos ct ON c.contacto_id = ct.id
          WHERE c.fecha = ? AND c.estado = 'pendiente' AND c.tecnica_id IS NOT NULL
          ORDER BY c.tecnica_id, c.hora_inicio`, [hoy], async (err, citas) => {
    if (err || !citas.length) return;

    const porTecnica = {};
    citas.forEach(c => {
      if (!porTecnica[c.tecnica_id]) porTecnica[c.tecnica_id] = { nombre: c.tecnica_nombre, sucursal: c.sucursal, citas: [] };
      porTecnica[c.tecnica_id].citas.push(c);
    });

    for (const [tecnicaId, data] of Object.entries(porTecnica)) {
      const tecnica = await new Promise(resolve => db.get(`SELECT telefono, numero_id FROM usuarios WHERE id=?`, [tecnicaId], (err,r) => resolve(r)));
      const telTecnica2 = tecnica?.telefono || tecnica?.numero_id;
      if (!telTecnica2) continue;
      const sucursal = await obtenerDatosSucursal(data.sucursal);
      if (!sucursal?.phone_number_id || !sucursal?.token) continue;

      const primera = data.citas[0];
      const listaCitas = data.citas.map((c, i) => `${i+1}. ${c.hora_inicio?.slice(0,5)} — ${c.contacto_nombre || 'Sin nombre'} (${c.servicio || 'Sin especificar'})`).join('\n');
      const mensaje = `🌸 *¡Buenos días ${data.nombre}!*\n\nHoy tienes *${data.citas.length} cita${data.citas.length > 1 ? 's' : ''}*:\n\n${listaCitas}\n\nTu primera cita es a las *${primera.hora_inicio?.slice(0,5)}*. ¡Mucho éxito hoy! ✨`;

      await enviarMensajeWhatsApp(sucursal.phone_number_id, sucursal.token, telTecnica2, mensaje);
    }
  });
}, { timezone: 'America/Mexico_City' });

// CRON — Re-sync diario de contactos de coexistencia (4:30am MX). Le pide al
// telefono su libreta para ir llenando los nombres de los contactos. Meta limita
// la frecuencia de este sync; una vez al dia va holgado. Con retraso entre numeros
// para no toparse con el rate limit cuando haya varios.
cronJobs.schedule('30 4 * * *', () => {
  const V = process.env.META_GRAPH_VERSION || 'v21.0';
  db.all("SELECT phone_number_id, token FROM numeros WHERE token IS NOT NULL AND token != ''", [], async (err, nums) => {
    if (err || !nums || !nums.length) return;
    console.log('[CRON] re-sync diario de contactos:', nums.length, 'numero(s)');
    for (const n of nums) {
      await dispararSyncCoexistencia(n.phone_number_id, n.token, V);
      await new Promise(r => setTimeout(r, 5000)); // espaciar para el rate limit
    }
  });
}, { timezone: 'America/Mexico_City' });

// ============================================
// ENDPOINTS DE SUCURSALES
// ============================================

app.get('/api/sucursales', auth, (req, res) => {
  db.all(`SELECT s.*, n.token FROM sucursales s
          LEFT JOIN numeros n ON n.phone_number_id = s.phone_number_id
          WHERE s.activo = 1 ORDER BY s.nombre`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

app.post('/api/sucursales', auth, requireRole('admin'), (req, res) => {
  const { nombre, direccion, phone_number_id, logo_url } = req.body;
  if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
  db.run(`INSERT INTO sucursales (nombre, direccion, phone_number_id, logo_url) VALUES (?,?,?,?)`,
    [nombre, direccion || null, phone_number_id || null, logo_url || null],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true, id: this.lastID });
    });
});

app.put('/api/sucursales/:id', auth, requireRole('admin'), (req, res) => {
  const { nombre, direccion, phone_number_id, logo_url } = req.body;
  db.run(`UPDATE sucursales SET nombre=?, direccion=?, phone_number_id=?, logo_url=? WHERE id=?`,
    [nombre, direccion || null, phone_number_id || null, logo_url || null, req.params.id],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    });
});

app.delete('/api/sucursales/:id', auth, requireRole('admin'), (req, res) => {
  db.run(`UPDATE sucursales SET activo=0 WHERE id=?`, [req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ ok: true });
  });
});

// Usuarios por sucursal
app.get('/api/sucursales/:id/usuarios', auth, requireRole('admin', 'supervisor'), (req, res) => {
  db.get(`SELECT nombre FROM sucursales WHERE id=?`, [req.params.id], (err, suc) => {
    if (!suc) return res.status(404).json({ error: 'Sucursal no encontrada' });
    db.all(`SELECT id, nombre, email, rol, numero_id FROM usuarios WHERE sucursal=?`,
      [suc.nombre], (err, rows) => res.json(rows || []));
  });
});

// Asignar un usuario que YA existe al equipo de la sucursal: mueve su campo
// `sucursal` y, si la sucursal tiene numero de WhatsApp, lo apunta a ese numero
// (la persona pasa a atender ese inbox). No toca su nombre, rol ni contrasena.
app.put('/api/sucursales/:id/usuarios/:userId', auth, requireRole('admin', 'supervisor'), (req, res) => {
  db.get('SELECT nombre, phone_number_id FROM sucursales WHERE id=? AND activo=1', [req.params.id], (eS, suc) => {
    if (eS || !suc) return res.status(404).json({ error: 'Sucursal no encontrada' });
    db.get('SELECT rol, sucursal FROM usuarios WHERE id=?', [req.params.userId], (eU, destino) => {
      if (eU || !destino) return res.status(404).json({ error: 'Usuario no encontrado' });
      // Mismas guardas que editar usuario: un supervisor no puede mover
      // admins/supervisores ni asignar personas a una sucursal que no es la suya.
      if (req.user.rol === 'supervisor') {
        if (destino.rol === 'admin' || destino.rol === 'supervisor') return res.status(403).json({ error: 'No puedes mover admins ni supervisores' });
        if (suc.nombre !== req.user.sucursal) return res.status(403).json({ error: 'Solo puedes asignar personas a tu sucursal' });
      }
      const done = (err) => res.json({ ok: !err, error: err?.message });
      if (suc.phone_number_id) {
        db.run('UPDATE usuarios SET sucursal=?, numero_id=? WHERE id=?', [suc.nombre, suc.phone_number_id, req.params.userId], done);
      } else {
        db.run('UPDATE usuarios SET sucursal=? WHERE id=?', [suc.nombre, req.params.userId], done);
      }
    });
  });
});

// Quitar un usuario del equipo de la sucursal: queda sin sucursal, la cuenta NO
// se elimina (para borrar la cuenta se usa DELETE /api/usuarios/:id).
app.delete('/api/sucursales/:id/usuarios/:userId', auth, requireRole('admin', 'supervisor'), (req, res) => {
  db.get('SELECT nombre FROM sucursales WHERE id=?', [req.params.id], (eS, suc) => {
    if (eS || !suc) return res.status(404).json({ error: 'Sucursal no encontrada' });
    db.get('SELECT rol, sucursal FROM usuarios WHERE id=?', [req.params.userId], (eU, destino) => {
      if (eU || !destino) return res.status(404).json({ error: 'Usuario no encontrado' });
      if (req.user.rol === 'supervisor') {
        if (destino.rol === 'admin' || destino.rol === 'supervisor') return res.status(403).json({ error: 'No puedes mover admins ni supervisores' });
        if (destino.sucursal !== req.user.sucursal) return res.status(403).json({ error: 'Solo puedes quitar personas de tu sucursal' });
      }
      db.run('UPDATE usuarios SET sucursal=NULL WHERE id=?', [req.params.userId], (err) => res.json({ ok: !err, error: err?.message }));
    });
  });
});


// ============================================
// MOTOR DE WORKFLOWS
// ============================================
// Un workflow se dispara con un evento (cita completada, etiqueta, cambio de
// etapa) e inscribe al contacto. Cada inscripcion avanza por los pasos: esperar,
// condicion, etiquetar, cambiar etapa o enviar plantilla. El programador corre
// cada minuto y solo toca las inscripciones cuya espera ya vencio.
//
// Solo actuan los workflows con activo=1: envian mensajes reales y cuestan dinero.

const wfGet = (q, p = []) => new Promise(r => db.get(q, p, (e, x) => r(x)));
const wfAll = (q, p = []) => new Promise(r => db.all(q, p, (e, x) => r(x || [])));
const wfRun = (q, p = []) => new Promise((res, rej) => db.run(q, p, function (e) { e ? rej(e) : res(this); }));

function wfLog(insc, paso, accion, resultado) {
  db.run('INSERT INTO workflow_log (inscripcion_id, workflow_id, telefono, paso, accion, resultado) VALUES (?,?,?,?,?,?)',
    [insc.id, insc.workflow_id, insc.telefono, paso, accion, resultado]);
}

// Busca o crea la etiqueta por nombre y se la pone al contacto
async function wfEtiquetar(contacto_id, nombreEtiqueta, quitar) {
  let et = await wfGet('SELECT id FROM etiquetas WHERE nombre=?', [nombreEtiqueta]);
  if (!et) {
    if (quitar) return 'la etiqueta no existe';
    const r = await wfRun('INSERT INTO etiquetas (nombre, color) VALUES (?,?)', [nombreEtiqueta, '#075e54']);
    et = { id: r.lastID };
  }
  if (quitar) {
    await wfRun('DELETE FROM contacto_etiquetas WHERE contacto_id=? AND etiqueta_id=?', [contacto_id, et.id]);
    return 'etiqueta quitada: ' + nombreEtiqueta;
  }
  await wfRun('INSERT OR IGNORE INTO contacto_etiquetas (contacto_id, etiqueta_id) VALUES (?,?)', [contacto_id, et.id]);
  return 'etiqueta puesta: ' + nombreEtiqueta;
}

// Evalua una condicion sobre el contacto. Devuelve true si SE CUMPLE.
async function wfCondicion(insc, cfg) {
  const cid = insc.contacto_id;
  switch (cfg.tipo) {
    case 'tiene_etiqueta': {
      const r = await wfGet(`SELECT 1 x FROM contacto_etiquetas ce JOIN etiquetas e ON e.id=ce.etiqueta_id
                             WHERE ce.contacto_id=? AND e.nombre=?`, [cid, cfg.valor]);
      return !!r;
    }
    case 'tiene_alguna_etiqueta': {
      // Verdadero si el contacto tiene AL MENOS UNA de las etiquetas de la lista.
      const lista = Array.isArray(cfg.valor) ? cfg.valor
        : String(cfg.valor || '').split(',').map(s => s.trim()).filter(Boolean);
      if (!lista.length) return false;
      const ph = lista.map(() => '?').join(',');
      const r = await wfGet(`SELECT 1 x FROM contacto_etiquetas ce JOIN etiquetas e ON e.id=ce.etiqueta_id
                             WHERE ce.contacto_id=? AND e.nombre IN (${ph})`, [cid, ...lista]);
      return !!r;
    }
    case 'etapa_es': {
      const r = await wfGet('SELECT etapa FROM contactos WHERE id=?', [cid]);
      return !!r && r.etapa === cfg.valor;
    }
    case 'tiene_cita_futura': {
      const r = await wfGet(`SELECT 1 x FROM citas WHERE contacto_id=? AND estado!='cancelada'
                             AND date(fecha) >= date('now')`, [cid]);
      return !!r;
    }
    case 'respondio': {
      // ¿escribio desde que entro al workflow?
      const r = await wfGet(`SELECT 1 x FROM mensajes WHERE contacto=? AND direccion='entrante'
                             AND timestamp > ?`, [insc.telefono, insc.created_at]);
      return !!r;
    }
    default:
      return false;
  }
}

// Evalua la regla de una rama. La rama "por defecto" (siempre/ninguna) siempre entra.
async function wfReglaRama(insc, regla) {
  regla = regla || {};
  if (regla.tipo === 'siempre' || regla.tipo === 'ninguna' || regla.es_default) return true;
  let ok = await wfCondicion(insc, regla);
  if (regla.negar) ok = !ok;
  return ok;
}

// Resuelve un camino (ruta) dentro del arbol de pasos.
// ruta alterna [idxPaso, idxRama, idxPaso, idxRama, ..., idxPaso].
// Devuelve { lista, idx, paso } donde lista es el array que contiene al paso.
function wfResolver(pasos, ruta) {
  let lista = pasos;
  for (let k = 0; k < ruta.length; k += 2) {
    const idx = ruta[k];
    if (k + 1 < ruta.length) {
      const paso = lista[idx];
      const b = ruta[k + 1];
      const rama = paso && paso.config && paso.config.ramas && paso.config.ramas[b];
      if (!rama) return { lista: [], idx: 0, paso: undefined };
      lista = rama.pasos || [];
    } else {
      return { lista, idx, paso: lista[idx] };
    }
  }
  return { lista, idx: 0, paso: lista[0] };
}

// Envia una plantilla a la inscripcion. Devuelve true si se envio, false si no.
// Devuelve el id del mensaje (wamid) si se envio, o null si no. El wamid sirve
// para ligar el estado de entrega (para la rama "no entregado").
async function wfEnviarPlantillaPaso(insc, plantilla_id, accion) {
  const p = await wfGet('SELECT * FROM plantillas WHERE id=?', [plantilla_id]);
  if (!p) { wfLog(insc, insc.paso_actual, accion, 'ERROR: plantilla no encontrada'); return null; }
  if (p.estado_meta !== 'aprobada') { wfLog(insc, insc.paso_actual, accion, `ERROR: plantilla no aprobada (${p.estado_meta})`); return null; }
  const contacto = await wfGet('SELECT numero_id, nombre FROM contactos WHERE id=?', [insc.contacto_id]);
  const num = await wfGet(`SELECT * FROM numeros WHERE phone_number_id=? AND token IS NOT NULL AND token!=''`,
    [contacto && contacto.numero_id]);
  if (!num) { wfLog(insc, insc.paso_actual, accion, 'ERROR: sin número con token para este contacto'); return null; }
  try {
    const resp = await axios.post(`https://graph.facebook.com/v18.0/${num.phone_number_id}/messages`,
      { messaging_product: 'whatsapp', to: insc.telefono, type: 'template',
        template: { name: p.nombre.toLowerCase().replace(/\s+/g, '_'), language: { code: p.idioma || 'es' },
          components: construirComponentesPlantilla(p, { nombre: contacto && contacto.nombre, telefono: insc.telefono }) } },
      { headers: { Authorization: 'Bearer ' + num.token } });
    const wamid = resp.data?.messages?.[0]?.id || null;
    const c = await calcularCosto(insc.telefono, p.categoria);
    db.run('INSERT INTO mensajes (numero_id, contacto, mensaje, direccion, tipo, categoria, facturable, costo_usd) VALUES (?,?,?,?,?,?,?,?)',
      [num.phone_number_id, insc.telefono, '[Workflow: ' + p.nombre + ']', 'saliente', 'plantilla', c.categoria, c.facturable, c.costo_usd]);
    wfLog(insc, insc.paso_actual, accion, `enviada ${p.nombre} ($${c.costo_usd})`);
    return wamid || 'ok'; // 'ok' si Meta no devolvio id, para que igual se espere
  } catch (e) {
    wfLog(insc, insc.paso_actual, accion, 'ERROR: ' + (e.response?.data?.error?.message || e.message));
    return null;
  }
}

// Ejecuta un paso. Devuelve { esperar_ms } para esperar, { salir, motivo } para
// sacar al contacto, { entrar_rama } para bajar a una rama, { esperar_respuesta }
// para aguardar la respuesta del cliente, o null para continuar.
async function wfEjecutarPaso(insc, paso) {
  const cfg = paso.config || {};
  switch (paso.tipo) {
    case 'esperar': {
      const ms = ((cfg.dias || 0) * 24 * 60 + (cfg.horas || 0) * 60 + (cfg.minutos || 0)) * 60 * 1000;
      // Una espera de 0 no debe ceder al programador: seguiria parada hasta la
      // siguiente vuelta del cron sin motivo. Se continua en el momento.
      if (ms <= 0) return null;
      wfLog(insc, insc.paso_actual, 'esperar', `${cfg.dias || 0}d ${cfg.horas || 0}h`);
      return { esperar_ms: ms };
    }
    case 'condicion': {
      const cumple = await wfCondicion(insc, cfg);
      // si_cumple: 'salir' saca al contacto; 'continuar' lo deja seguir
      const accion = cumple ? (cfg.si_cumple || 'continuar') : (cfg.si_no_cumple || 'continuar');
      wfLog(insc, insc.paso_actual, 'condicion', `${cfg.tipo}=${cumple} -> ${accion}`);
      if (accion === 'salir') return { salir: true, motivo: `condición ${cfg.tipo}` };
      return null;
    }
    case 'ramas': {
      // Elige la primera rama cuya regla se cumple; la ultima suele ser "por defecto".
      const ramas = cfg.ramas || [];
      for (let b = 0; b < ramas.length; b++) {
        if (await wfReglaRama(insc, ramas[b].regla)) {
          wfLog(insc, insc.paso_actual, 'ramas', `entra a "${ramas[b].nombre || ('rama ' + b)}"`);
          return { entrar_rama: b };
        }
      }
      // Ninguna rama coincidio y no hay "por defecto" -> el contacto sale
      wfLog(insc, insc.paso_actual, 'ramas', 'ninguna rama coincidió → sale');
      return { salir: true, motivo: 'ninguna rama coincidió' };
    }
    case 'agregar_etiqueta': {
      const r = await wfEtiquetar(insc.contacto_id, cfg.etiqueta, false);
      wfLog(insc, insc.paso_actual, 'agregar_etiqueta', r);
      return null;
    }
    case 'quitar_etiqueta': {
      const r = await wfEtiquetar(insc.contacto_id, cfg.etiqueta, true);
      wfLog(insc, insc.paso_actual, 'quitar_etiqueta', r);
      return null;
    }
    case 'cambiar_etapa': {
      await wfRun('UPDATE contactos SET etapa=? WHERE id=?', [cfg.etapa, insc.contacto_id]);
      wfLog(insc, insc.paso_actual, 'cambiar_etapa', cfg.etapa);
      return null;
    }
    case 'enviar_plantilla': {
      await wfEnviarPlantillaPaso(insc, cfg.plantilla_id, 'enviar_plantilla');
      return null;
    }
    case 'enviar_esperar': {
      // Envia la plantilla (con botones) y ESPERA la respuesta del cliente.
      // El ramificado por boton lo hace el webhook; el Time Out, el programador.
      const wamid = await wfEnviarPlantillaPaso(insc, cfg.plantilla_id, 'enviar_esperar');
      if (!wamid) return null; // si no se pudo enviar, no tiene sentido esperar: continuar
      const horas = cfg.timeout_horas != null ? cfg.timeout_horas : 24;
      return { esperar_respuesta: true, timeout_ms: horas * 3600 * 1000, wamid: wamid };
    }
    default:
      wfLog(insc, insc.paso_actual, 'desconocido', 'tipo de paso no reconocido: ' + paso.tipo);
      return null;
  }
}

// Avanza una inscripcion por el arbol hasta que toque esperar, salga o termine.
// La posicion se guarda como `ruta` (soporta ramas anidadas).
async function wfAvanzar(insc) {
  const wf = await wfGet('SELECT * FROM workflows WHERE id=?', [insc.workflow_id]);
  if (!wf || !wf.activo) return; // si lo desactivaron a mitad, se queda parado
  let pasos = [];
  try { pasos = JSON.parse(wf.pasos || '[]'); } catch (e) { return; }

  // Recuperar la ruta; compat con inscripciones viejas (solo tenian paso_actual)
  let ruta;
  try { ruta = JSON.parse(insc.ruta || 'null'); } catch (e) { ruta = null; }
  if (!Array.isArray(ruta) || !ruta.length) ruta = [insc.paso_actual || 0];

  const guardar = (campos, params) =>
    wfRun(`UPDATE workflow_inscripciones SET ${campos}, ruta=?, paso_actual=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      params.concat([JSON.stringify(ruta), ruta[ruta.length - 1] || 0, insc.id]));

  // Tope alto por vuelta: evita ciclos en workflows mal armados
  for (let n = 0; n < 100; n++) {
    const { lista, idx, paso } = wfResolver(pasos, ruta);
    if (!paso || idx >= lista.length) {
      // Fin de la lista (o de una rama): las ramas son terminales -> completado
      await guardar(`estado='completado'`, []);
      return;
    }
    insc.paso_actual = ruta[ruta.length - 1];
    const r = await wfEjecutarPaso(insc, paso);
    if (r && r.salir) {
      await guardar(`estado='salido', motivo_salida=?`, [r.motivo]);
      return;
    }
    if (r && r.esperar_ms != null) {
      const seg = Math.round(r.esperar_ms / 1000);
      ruta = ruta.slice(); ruta[ruta.length - 1] = idx + 1; // siguiente en la misma lista
      await guardar(`proximo_en=datetime('now','+' || ? || ' seconds')`, [seg]);
      return;
    }
    if (r && r.esperar_respuesta) {
      // Queda esperando la respuesta del cliente. La ruta apunta a ESTE paso;
      // el webhook la baja a la rama del boton (o a "no entregado"), y proximo_en marca el Time Out.
      const seg = Math.round((r.timeout_ms || 0) / 1000);
      await guardar(`estado='esperando', mensaje_wamid=?, proximo_en=datetime('now','+' || ? || ' seconds')`, [r.wamid || null, seg]);
      return;
    }
    if (r && r.entrar_rama != null) {
      ruta = ruta.concat([r.entrar_rama, 0]); // bajar a la rama elegida
      continue;
    }
    // continuar: siguiente paso en la misma lista
    ruta = ruta.slice(); ruta[ruta.length - 1] = idx + 1;
  }
  await guardar(`estado='error', motivo_salida='demasiados pasos sin espera'`, []);
}

// Inscribe contactos cuando ocurre un evento
async function dispararWorkflows(tipo, datos) {
  try {
    const wfs = await wfAll('SELECT * FROM workflows WHERE activo=1 AND trigger_tipo=?', [tipo]);
    for (const wf of wfs) {
      let cfg = {};
      try { cfg = JSON.parse(wf.trigger_config || '{}'); } catch (e) {}
      // Filtros del disparador
      if (cfg.etiqueta && cfg.etiqueta !== datos.etiqueta) continue;
      if (cfg.etapa && cfg.etapa !== datos.etapa) continue;

      const contacto = await wfGet('SELECT id, telefono, sucursal, numero_id FROM contactos WHERE id=?', [datos.contacto_id]);
      if (!contacto) continue;
      // Filtro por sucursal: un workflow acotado a una sucursal solo inscribe
      // contactos de ESA sucursal. Antes `datos.sucursal` nunca llegaba y el
      // filtro no actuaba, inscribiendo contactos de otras sucursales.
      if (wf.sucursal) {
        let sucContacto = contacto.sucursal;
        if (!sucContacto && contacto.numero_id) {
          const nr = await wfGet('SELECT sucursal FROM numeros WHERE phone_number_id=?', [contacto.numero_id]);
          sucContacto = nr && nr.sucursal;
        }
        if (sucContacto !== wf.sucursal) continue;
      }
      // No inscribir dos veces al mismo contacto en el mismo workflow.
      // Ademas se respeta un enfriamiento: aunque haya salido o terminado, no se
      // vuelve a inscribir enseguida. Sin esto, un disparador que se repite (doble
      // clic, o marcar la misma cita completada dos veces) mete al contacto varias
      // veces y le llegan mensajes repetidos.
      const horasEnfriamiento = cfg.enfriamiento_horas != null ? cfg.enfriamiento_horas : 24;
      const ya = await wfGet(
        `SELECT id, estado FROM workflow_inscripciones
         WHERE workflow_id=? AND contacto_id=?
           AND (estado='activo' OR created_at > datetime('now','-' || ? || ' hours'))
         LIMIT 1`,
        [wf.id, contacto.id, horasEnfriamiento]);
      if (ya) continue;
      const r = await wfRun('INSERT INTO workflow_inscripciones (workflow_id, contacto_id, telefono) VALUES (?,?,?)',
        [wf.id, contacto.id, contacto.telefono]);
      console.log(`[WF] inscrito ${contacto.telefono} en "${wf.nombre}" (${tipo})`);
      const insc = await wfGet('SELECT * FROM workflow_inscripciones WHERE id=?', [r.lastID]);
      await wfAvanzar(insc);
    }
  } catch (e) {
    console.error('[WF] error disparando', tipo, e.message);
  }
}

// Normaliza texto para comparar botones (sin mayus/acentos/espacios de sobra)
function wfNorm(s) {
  return String(s || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Enruta a la inscripcion que espera respuesta, segun el boton/palabra que llego.
// Devuelve true si enruto a una rama.
async function wfRutearRespuesta(telefono, texto) {
  const insc = await wfGet(`SELECT * FROM workflow_inscripciones WHERE telefono=? AND estado='esperando' ORDER BY id DESC LIMIT 1`, [telefono]);
  if (!insc) return false;
  const wf = await wfGet('SELECT pasos, activo FROM workflows WHERE id=?', [insc.workflow_id]);
  if (!wf) return false;
  let pasos = []; try { pasos = JSON.parse(wf.pasos || '[]'); } catch (e) { return false; }
  let ruta; try { ruta = JSON.parse(insc.ruta || '[0]'); } catch (e) { return false; }
  const { paso } = wfResolver(pasos, ruta);
  if (!paso || paso.tipo !== 'enviar_esperar') return false;
  const ramas = (paso.config && paso.config.ramas) || [];
  // Buscar la rama cuyo boton coincide con lo que escribio/toco el cliente
  let b = ramas.findIndex(r => r.boton && wfNorm(r.boton) === wfNorm(texto));
  if (b < 0) return false; // no coincide con ningun boton -> sigue esperando
  const nueva = ruta.concat([b, 0]);
  await wfRun(`UPDATE workflow_inscripciones SET estado='activo', ruta=?, proximo_en=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
    [JSON.stringify(nueva), insc.id]);
  const fresca = await wfGet('SELECT * FROM workflow_inscripciones WHERE id=?', [insc.id]);
  wfLog(fresca, 0, 'respuesta', `botón "${texto}" → rama "${ramas[b].nombre || ramas[b].boton}"`);
  await wfAvanzar(fresca);
  return true;
}

// Mensaje no entregado (status failed): enruta a la rama __undelivered__ del paso.
async function wfRutearUndelivered(wamid) {
  if (!wamid) return;
  const insc = await wfGet(`SELECT * FROM workflow_inscripciones WHERE mensaje_wamid=? AND estado='esperando' LIMIT 1`, [wamid]);
  if (!insc) return;
  const wf = await wfGet('SELECT pasos FROM workflows WHERE id=?', [insc.workflow_id]);
  let pasos = []; try { pasos = JSON.parse((wf && wf.pasos) || '[]'); } catch (e) { return; }
  let ruta; try { ruta = JSON.parse(insc.ruta || '[0]'); } catch (e) { return; }
  const { paso } = wfResolver(pasos, ruta);
  const ramas = (paso && paso.config && paso.config.ramas) || [];
  const b = ramas.findIndex(r => r.boton === '__undelivered__');
  if (b < 0) { // sin rama de no-entregado: se queda esperando (llegara el Time Out)
    wfLog(insc, 0, 'undelivered', 'no entregado, pero el flujo no tiene rama "No entregado"');
    return;
  }
  const nueva = ruta.concat([b, 0]);
  await wfRun(`UPDATE workflow_inscripciones SET estado='activo', ruta=?, proximo_en=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
    [JSON.stringify(nueva), insc.id]);
  const fresca = await wfGet('SELECT * FROM workflow_inscripciones WHERE id=?', [insc.id]);
  wfLog(fresca, 0, 'undelivered', 'mensaje no entregado → rama "No entregado"');
  await wfAvanzar(fresca);
}

// Time Out: una espera de respuesta que vencio. Enruta a la rama __timeout__ si existe.
async function wfTimeout(insc) {
  const wf = await wfGet('SELECT pasos FROM workflows WHERE id=?', [insc.workflow_id]);
  let pasos = []; try { pasos = JSON.parse((wf && wf.pasos) || '[]'); } catch (e) {}
  let ruta; try { ruta = JSON.parse(insc.ruta || '[0]'); } catch (e) { ruta = [0]; }
  const { paso } = wfResolver(pasos, ruta);
  const ramas = (paso && paso.config && paso.config.ramas) || [];
  const b = ramas.findIndex(r => r.boton === '__timeout__');
  if (b >= 0) {
    const nueva = ruta.concat([b, 0]);
    await wfRun(`UPDATE workflow_inscripciones SET estado='activo', ruta=?, proximo_en=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      [JSON.stringify(nueva), insc.id]);
    const fresca = await wfGet('SELECT * FROM workflow_inscripciones WHERE id=?', [insc.id]);
    wfLog(fresca, 0, 'timeout', 'no respondió a tiempo → rama Time Out');
    await wfAvanzar(fresca);
  } else {
    // Sin rama de Time Out: el contacto simplemente termina
    await wfRun(`UPDATE workflow_inscripciones SET estado='completado', motivo_salida='sin respuesta (Time Out)', updated_at=CURRENT_TIMESTAMP WHERE id=?`, [insc.id]);
    wfLog(insc, 0, 'timeout', 'no respondió y no hay rama Time Out → termina');
  }
}

// Programador: cada minuto avanza esperas vencidas y Time Outs
let wfCorriendo = false;
async function wfProcesarPendientes() {
  if (wfCorriendo) return; // evita solapamiento si una vuelta tarda
  wfCorriendo = true;
  try {
    const pendientes = await wfAll(`SELECT * FROM workflow_inscripciones
                                    WHERE estado='activo' AND proximo_en <= datetime('now') LIMIT 200`);
    for (const insc of pendientes) await wfAvanzar(insc);
    // Time Outs: esperas de respuesta que ya vencieron
    const vencidas = await wfAll(`SELECT * FROM workflow_inscripciones
                                  WHERE estado='esperando' AND proximo_en <= datetime('now') LIMIT 200`);
    for (const insc of vencidas) await wfTimeout(insc);
    if (pendientes.length || vencidas.length) console.log(`[WF] ${pendientes.length} avanzadas, ${vencidas.length} timeouts`);
  } catch (e) {
    console.error('[WF] error en el programador:', e.message);
  } finally {
    wfCorriendo = false;
  }
}
cronJobs.schedule('* * * * *', wfProcesarPendientes, { timezone: 'America/Mexico_City' });

// ===== API DE WORKFLOWS =====
app.get('/api/workflows', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const wfs = await wfAll('SELECT * FROM workflows ORDER BY created_at DESC');
  for (const w of wfs) {
    const s = await wfGet(`SELECT
        SUM(estado='activo') activos, SUM(estado='completado') completados,
        SUM(estado='salido') salidos, COUNT(*) total
      FROM workflow_inscripciones WHERE workflow_id=?`, [w.id]);
    w.stats = s || {};
    try { w.pasos = JSON.parse(w.pasos || '[]'); } catch (e) { w.pasos = []; }
    try { w.trigger_config = JSON.parse(w.trigger_config || '{}'); } catch (e) { w.trigger_config = {}; }
  }
  res.json(wfs);
});

app.post('/api/workflows', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const { nombre, trigger_tipo, trigger_config, pasos, sucursal, todas_coexistencia, sucursales } = req.body;
  if (!nombre || !trigger_tipo) return res.status(400).json({ error: 'Nombre y disparador son obligatorios' });
  const cfg = JSON.stringify(trigger_config || {}), pj = JSON.stringify(pasos || []);
  try {
    // Lista de sucursales (multi-seleccion) o "todas_coexistencia": una copia por sucursal
    let listaSuc = Array.isArray(sucursales) ? sucursales.filter(Boolean) : null;
    if (!listaSuc && todas_coexistencia) listaSuc = (await new Promise(r => db.all("SELECT DISTINCT sucursal FROM numeros WHERE es_coexistencia=1 AND sucursal IS NOT NULL AND sucursal!=''", [], (e, rr) => r(rr || [])))).map(s => s.sucursal);
    if (listaSuc && listaSuc.length) {
      for (const suc of listaSuc) await wfRun('INSERT INTO workflows (nombre, trigger_tipo, trigger_config, pasos, sucursal, activo) VALUES (?,?,?,?,?,0)', [nombre, trigger_tipo, cfg, pj, suc]);
      return res.json({ ok: true, todas: true, creados: listaSuc.length, sucursales: listaSuc, aviso: 'Creados desactivados, uno por sucursal.' });
    }
    const r = await wfRun('INSERT INTO workflows (nombre, trigger_tipo, trigger_config, pasos, sucursal, activo) VALUES (?,?,?,?,?,0)',
      [nombre, trigger_tipo, cfg, pj, sucursal || null]);
    // Nace desactivado a proposito
    res.json({ ok: true, id: r.lastID, activo: 0, aviso: 'Creado desactivado. Actívalo cuando lo hayas revisado.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cobertura de un workflow por nombre: sucursales en coexistencia y cuales ya lo tienen.
app.get('/api/workflows/cobertura', auth, requireRole('admin', 'supervisor'), (req, res) => {
  const nombre = String(req.query.nombre || '').trim();
  db.all("SELECT DISTINCT sucursal FROM numeros WHERE es_coexistencia=1 AND sucursal IS NOT NULL AND sucursal!='' ORDER BY sucursal", [], (e, sucs) => {
    if (e) return res.status(500).json({ error: e.message });
    db.all("SELECT DISTINCT sucursal FROM workflows WHERE nombre=?", [nombre], (e2, wf) => {
      const tienen = new Set((wf || []).map(w => w.sucursal));
      res.json((sucs || []).map(s => ({ sucursal: s.sucursal, tiene: tienen.has(s.sucursal) })));
    });
  });
});

app.put('/api/workflows/:id', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const { nombre, trigger_tipo, trigger_config, pasos, sucursal, activo } = req.body;
  try {
    await wfRun(`UPDATE workflows SET nombre=?, trigger_tipo=?, trigger_config=?, pasos=?, sucursal=?, activo=? WHERE id=?`,
      [nombre, trigger_tipo, JSON.stringify(trigger_config || {}), JSON.stringify(pasos || []), sucursal || null, activo ? 1 : 0, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/workflows/:id', auth, requireRole('admin'), async (req, res) => {
  await wfRun('DELETE FROM workflows WHERE id=?', [req.params.id]);
  await wfRun('DELETE FROM workflow_inscripciones WHERE workflow_id=?', [req.params.id]);
  res.json({ ok: true });
});

// Inscripciones y registro de un workflow (para ver que hizo con cada contacto)
app.get('/api/workflows/:id/inscripciones', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const insc = await wfAll(`SELECT i.*, c.nombre contacto_nombre FROM workflow_inscripciones i
                            LEFT JOIN contactos c ON c.id=i.contacto_id
                            WHERE i.workflow_id=? ORDER BY i.updated_at DESC LIMIT 100`, [req.params.id]);
  const log = await wfAll('SELECT * FROM workflow_log WHERE workflow_id=? ORDER BY created_at DESC LIMIT 100', [req.params.id]);
  res.json({ inscripciones: insc, log });
});

// Simulacion: a cuantos contactos afectaria hoy, sin enviar nada
app.post('/api/workflows/:id/simular', auth, requireRole('admin', 'supervisor'), async (req, res) => {
  const wf = await wfGet('SELECT * FROM workflows WHERE id=?', [req.params.id]);
  if (!wf) return res.status(404).json({ error: 'No encontrado' });
  let pasos = [], envios = 0;
  try { pasos = JSON.parse(wf.pasos || '[]'); } catch (e) {}
  for (const p of pasos) if (p.tipo === 'enviar_plantilla') envios++;
  const activos = await wfGet(`SELECT COUNT(*) n FROM workflow_inscripciones WHERE workflow_id=? AND estado='activo'`, [req.params.id]);
  res.json({
    ok: true, nombre: wf.nombre, activo: !!wf.activo,
    disparador: wf.trigger_tipo, pasos: pasos.length,
    envios_por_contacto: envios,
    inscripciones_activas: activos ? activos.n : 0,
    aviso: envios ? `Cada contacto recibirá ${envios} plantilla(s). Con muchos contactos esto cuesta dinero.` : 'Este workflow no envía mensajes.'
  });
});

// HOST permite que staging escuche solo en local (HOST=127.0.0.1) y no quede expuesto a internet.
// Sin HOST definido se comporta como siempre (0.0.0.0), para no cambiar produccion.
const HOST = process.env.HOST || '0.0.0.0';
// ==================== API WEB v1: prospectos desde sitios web ====================
// Una web (landing, formulario de Wix/WordPress, Zapier/Make o el backend de un sitio)
// manda prospectos con una clave de API. El prospecto entra como contacto de la
// sucursal de la clave (etapa Nuevo, origen 'web') con su etiqueta, aparece en el chat
// de recepción como aviso de sistema (sin abrir la ventana de 24h de WhatsApp), dispara
// los workflows "Llega un prospecto de la web" y, si la clave lo tiene activado, manda
// el evento Lead a Meta (CAPI) con los datos de la web para atribuir la campaña.
// Claves: 'secreta' (br_sk_…, servidor a servidor) y 'publica' (br_pk_…, formularios en
// el navegador; solo desde los dominios permitidos). En la base solo queda el SHA-256
// de la clave: se muestra completa una sola vez, al crearla.
// Documentacion para quien integra: public/api-docs.html (/api-docs.html).
db.run(`CREATE TABLE IF NOT EXISTS api_claves (
  id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT, tipo TEXT, prefijo TEXT, hash TEXT UNIQUE,
  numero_id TEXT, sucursal TEXT, dominios TEXT DEFAULT '[]', etiqueta TEXT DEFAULT 'Web', enviar_capi INTEGER DEFAULT 0,
  activo INTEGER DEFAULT 1, creado_por INTEGER, creado_por_nombre TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  ultimo_uso DATETIME, usos INTEGER DEFAULT 0, revocada_at DATETIME)`);
db.run(`CREATE TABLE IF NOT EXISTS api_leads_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, clave_id INTEGER, fecha DATETIME DEFAULT CURRENT_TIMESTAMP, ip TEXT, origen_web TEXT,
  resultado TEXT, codigo INTEGER, contacto_id INTEGER, telefono TEXT, nombre TEXT, idem TEXT, payload TEXT, error TEXT)`);
db.run('CREATE INDEX IF NOT EXISTS idx_api_log_clave ON api_leads_log(clave_id, fecha)');

const API_ETIQUETA_DEF = 'Web';
const _apiHash = k => require('crypto').createHash('sha256').update(String(k)).digest('hex');
const _apiGet = (sql, p) => new Promise(r => db.get(sql, p || [], (e, x) => r(e ? null : x)));
const _apiRun = (sql, p) => new Promise((ok, mal) => db.run(sql, p || [], function (e) { e ? mal(e) : ok(this); }));

// Limites por minuto (memoria): por IP antes de validar la clave, y por clave.
const _apiVentanas = new Map();
function _apiDentroLimite(k, max) {
  const ahora = Date.now(); let v = _apiVentanas.get(k);
  if (!v || ahora - v.desde > 60000) { v = { n: 0, desde: ahora }; _apiVentanas.set(k, v); }
  v.n++; return v.n <= max;
}
setInterval(() => { const a = Date.now(); for (const [k, v] of _apiVentanas) if (a - v.desde > 120000) _apiVentanas.delete(k); }, 5 * 60 * 1000);

function _apiError(res, status, codigo, mensaje, extra) {
  return res.status(status).json({ ok: false, error: { codigo, mensaje, ...(extra || {}) } });
}
// Telefono -> formato de WhatsApp que usa la app ('521' + 10 digitos en Mexico) y llave de cruce (ultimos 10)
function _apiTelefono(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10) return { tel: '521' + d, k: d };
  if (d.length === 12 && d.startsWith('52')) return { tel: '521' + d.slice(2), k: d.slice(2) };
  if (d.length === 13 && d.startsWith('521')) return { tel: d, k: d.slice(3) };
  if (d.length >= 11 && d.length <= 15 && !d.startsWith('52')) return { tel: d, k: d.slice(-10) };   // otro pais, con lada
  return null;
}
function _apiHost(url) { try { return new URL(url).hostname.toLowerCase(); } catch (e) { return null; } }
function _apiDominioPermitido(url, dominios) {
  const host = _apiHost(url); if (!host) return false;
  return (dominios || []).some(d => { d = String(d).toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, ''); return d && (host === d || host.endsWith('.' + d)); });
}
// Texto limpio: sin < > ni caracteres de control, recortado
function _apiTxt(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F<>]/g, '').trim();
  return s ? s.slice(0, max) : null;
}
const _apiPrim = (b, ...nombres) => { for (const n of nombres) if (b[n] !== undefined && b[n] !== null && String(b[n]).trim() !== '') return b[n]; return undefined; };

// Autenticacion por clave de API (no por sesion de usuario)
async function apiClave(req, res, next) {
  const ip = ipDe(req);
  if (!_apiDentroLimite('ip:' + ip, 60)) return res.set('Retry-After', '60') && _apiError(res, 429, 'demasiadas_peticiones', 'Demasiadas peticiones desde esta IP. Espera un minuto.');
  const h = String(req.headers.authorization || '');
  const clave = (h.toLowerCase().startsWith('bearer ') ? h.slice(7) : '') || req.headers['x-api-key'] || (req.body && req.body.api_key) || req.query.api_key || '';
  if (!clave) return _apiError(res, 401, 'falta_clave', 'Falta la clave de API: mándala en el encabezado Authorization: Bearer <clave> (o X-API-Key).');
  if (!/^br_(sk|pk)_[a-f0-9]{32,64}$/.test(String(clave).trim())) return _apiError(res, 401, 'clave_invalida', 'La clave de API no es válida.');
  const k = await _apiGet('SELECT * FROM api_claves WHERE hash=?', [_apiHash(String(clave).trim())]);
  if (!k || !k.activo || k.revocada_at) return _apiError(res, 401, 'clave_invalida', 'La clave de API no es válida o fue revocada.');
  let dominios = []; try { dominios = JSON.parse(k.dominios || '[]'); } catch (e) {}
  k.dominios_lista = dominios;
  const origen = req.headers.origin || req.headers.referer || '';
  if (k.tipo === 'publica') {
    if (!origen || !_apiDominioPermitido(origen, dominios)) return _apiError(res, 403, 'origen_no_permitido', 'Esta clave pública solo funciona desde los dominios permitidos' + (dominios.length ? ' (' + dominios.join(', ') + ').' : '. La clave no tiene dominios configurados.'));
  } else if (req.headers.origin) {
    // Una clave secreta en el navegador queda expuesta a cualquiera que vea el código de la página
    return _apiError(res, 403, 'clave_secreta_en_navegador', 'Las claves secretas (br_sk_) solo se usan desde un servidor. Para un formulario en el navegador usa una clave pública (br_pk_).');
  }
  if (!_apiDentroLimite('k:' + k.id, k.tipo === 'publica' ? 30 : 120)) return res.set('Retry-After', '60') && _apiError(res, 429, 'demasiadas_peticiones', 'Se alcanzó el límite por minuto de esta clave. Espera un minuto.');
  req.apiClave = k; req.apiIp = ip; req.apiOrigen = origen || null;
  next();
}

function _apiLog(req, d) {
  const b = Object.assign({}, req.body || {}); delete b.api_key;
  db.run('INSERT INTO api_leads_log (clave_id, ip, origen_web, resultado, codigo, contacto_id, telefono, nombre, idem, payload, error) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [req.apiClave ? req.apiClave.id : null, req.apiIp || ipDe(req), req.apiOrigen || null, d.resultado, d.codigo, d.contacto_id || null, d.telefono || null, d.nombre || null,
      d.idem || null, JSON.stringify(b).slice(0, 4000), d.error || null]);
  if (req.apiClave && d.resultado !== 'prueba') db.run('UPDATE api_claves SET ultimo_uso=CURRENT_TIMESTAMP, usos=COALESCE(usos,0)+1 WHERE id=?', [req.apiClave.id]);
}

// Lead a Meta (CAPI) con los datos de la web: correo, fbc/fbp, IP/navegador del visitante y pagina.
// Usa la config del numero de la clave; respeta capi_test_code. event_id = el de la web (para
// que Meta lo deduplique con el Pixel) o uno nuevo.
async function capiLeadWeb(k, c, extra) {
  const cfg = await _apiGet('SELECT pixel_id, capi_token, capi_version, capi_test_code FROM numeros WHERE phone_number_id=? AND capi_activo=1 AND pixel_id IS NOT NULL', [k.numero_id]);
  if (!cfg || !cfg.capi_token) return { ok: false, motivo: 'no_configurado' };
  const partes = String(c.nombre || '').trim().split(/\s+/);
  const ud = { ph: [hashData(String(c.telefono))] };
  if (partes[0]) ud.fn = [hashData(partes[0])];
  if (partes[1]) ud.ln = [hashData(partes[partes.length - 1])];
  if (c.email) ud.em = [hashData(c.email)];
  if (extra.fbc) ud.fbc = extra.fbc;
  if (extra.fbp) ud.fbp = extra.fbp;
  if (extra.ip) ud.client_ip_address = extra.ip;
  if (extra.ua) ud.client_user_agent = extra.ua;
  ud.external_id = [hashData(String(c.telefono))];
  const eventId = extra.event_id || ('web_' + require('crypto').randomBytes(6).toString('hex'));
  const ev = { event_name: 'Lead', event_time: Math.floor(Date.now() / 1000), event_id: eventId, action_source: 'website', user_data: ud };
  if (extra.pagina_url) ev.event_source_url = extra.pagina_url;
  const custom = {}; if (extra.servicio) custom.content_name = extra.servicio; if (extra.utm_campaign) custom.campaign = extra.utm_campaign;
  if (Object.keys(custom).length) ev.custom_data = custom;
  const payload = { data: [ev] }; if (cfg.capi_test_code) payload.test_event_code = cfg.capi_test_code;
  try {
    const r = await axios.post(`https://graph.facebook.com/${cfg.capi_version || 'v21.0'}/${cfg.pixel_id}/events?access_token=${cfg.capi_token}`, payload);
    db.run('INSERT INTO facebook_capi_logs (contacto_nombre, contacto_telefono, evento_tipo, etapa, event_id, status_code, respuesta, numero_id) VALUES (?,?,?,?,?,?,?,?)',
      [c.nombre, c.telefono, 'Lead', 'Web (API)', eventId, 200, JSON.stringify(r.data), k.numero_id]);
    return { ok: true, event_id: eventId };
  } catch (e) {
    const msg = (e.response && e.response.data && e.response.data.error && e.response.data.error.message) || e.message;
    db.run('INSERT INTO facebook_capi_logs (contacto_nombre, contacto_telefono, evento_tipo, etapa, event_id, status_code, respuesta, numero_id) VALUES (?,?,?,?,?,?,?,?)',
      [c.nombre, c.telefono, 'error', 'Web (API)', null, (e.response && e.response.status) || 0, msg, k.numero_id]);
    return { ok: false, motivo: msg };
  }
}

// Comprobar la clave (para que quien integra verifique que todo esta bien)
app.get('/api/v1/ping', apiClave, (req, res) => {
  const k = req.apiClave;
  res.json({ ok: true, mensaje: 'Clave válida', clave: { nombre: k.nombre, tipo: k.tipo, sucursal: k.sucursal, envia_a_meta: !!k.enviar_capi } });
});

// Recibir un prospecto. JSON o formulario HTML (application/x-www-form-urlencoded).
app.post('/api/v1/leads', express.urlencoded({ extended: false, limit: '50kb' }), apiClave, async (req, res) => {
  const k = req.apiClave, b = req.body || {};
  const esFormulario = !!req.is('application/x-www-form-urlencoded');
  const prueba = [b.prueba, req.query.prueba, req.headers['x-prueba']].some(v => v === true || v === 'true' || v === '1' || v === 1);
  // Formularios HTML: a donde regresar al visitante (solo a un dominio permitido de la clave)
  const redir = u => (esFormulario && u && _apiDominioPermitido(u, k.dominios_lista)) ? u : null;
  const fallar = (status, codigo, mensaje, extra) => {
    _apiLog(req, { resultado: 'error', codigo: status, error: codigo + ': ' + mensaje, telefono: _apiTxt(_apiPrim(b, 'telefono', 'phone'), 30), nombre: _apiTxt(_apiPrim(b, 'nombre', 'name'), 120) });
    const r = redir(b.redirect_error_url); if (r) return res.redirect(303, r);
    return _apiError(res, status, codigo, mensaje, extra);
  };
  try {
    if (JSON.stringify(b).length > 20000) return fallar(413, 'demasiado_grande', 'El prospecto trae demasiada información (máximo 20 KB).');
    // Trampa para bots: un campo oculto que una persona nunca llena. Se responde "ok" sin guardar.
    if (_apiTxt(_apiPrim(b, '_gotcha', '_trampa'), 200)) {
      _apiLog(req, { resultado: 'spam', codigo: 200, error: 'campo trampa lleno' });
      const r = redir(b.redirect_url); if (r) return res.redirect(303, r);
      return res.status(201).json({ ok: true, resultado: 'recibido' });
    }
    // ---- validar ----
    const errores = [];
    const nombre = _apiTxt(_apiPrim(b, 'nombre', 'name', 'full_name', 'nombre_completo'), 120);
    const telRaw = _apiPrim(b, 'telefono', 'phone', 'tel', 'celular', 'whatsapp');
    const tel = _apiTelefono(telRaw);
    const email = _apiTxt(_apiPrim(b, 'email', 'correo'), 150);
    if (!nombre || nombre.length < 2) errores.push({ campo: 'nombre', mensaje: 'Obligatorio (2 a 120 caracteres).' });
    if (!telRaw) errores.push({ campo: 'telefono', mensaje: 'Obligatorio.' });
    else if (!tel) errores.push({ campo: 'telefono', mensaje: 'No es un teléfono válido. Usa 10 dígitos (México) o el número con lada internacional.' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errores.push({ campo: 'email', mensaje: 'No es un correo válido.' });
    let etiquetasPedidas = _apiPrim(b, 'etiquetas', 'tags');
    if (typeof etiquetasPedidas === 'string') etiquetasPedidas = etiquetasPedidas.split(',');
    etiquetasPedidas = Array.isArray(etiquetasPedidas) ? etiquetasPedidas.map(x => _apiTxt(x, 40)).filter(Boolean).slice(0, 10) : [];
    let campos = b.campos && typeof b.campos === 'object' && !Array.isArray(b.campos) ? b.campos : {};
    campos = Object.fromEntries(Object.entries(campos).slice(0, 20).map(([kk, v]) => [_apiTxt(kk, 40), _apiTxt(typeof v === 'object' ? JSON.stringify(v) : v, 500)]).filter(x => x[0] && x[1]));
    if (errores.length) return fallar(422, 'datos_invalidos', 'Revisa los campos marcados.', { campos: errores });
    const d = {
      nombre, email, telefono: tel.tel,
      mensaje: _apiTxt(_apiPrim(b, 'mensaje', 'message', 'comentarios', 'comments'), 2000),
      servicio: _apiTxt(_apiPrim(b, 'servicio', 'service', 'interes'), 120),
      utm_source: _apiTxt(b.utm_source, 200), utm_medium: _apiTxt(b.utm_medium, 200), utm_campaign: _apiTxt(b.utm_campaign, 200),
      utm_content: _apiTxt(b.utm_content, 200), utm_term: _apiTxt(b.utm_term, 200),
      pagina_url: _apiTxt(_apiPrim(b, 'pagina_url', 'page_url', 'url'), 500) || (k.tipo === 'publica' ? _apiTxt(req.headers.referer, 500) : null),
      fbc: _apiTxt(b.fbc, 300), fbp: _apiTxt(b.fbp, 300), gclid: _apiTxt(b.gclid, 300), fbclid: _apiTxt(b.fbclid, 300),
      event_id: _apiTxt(b.event_id, 100)
    };
    // Meta acepta fbc armado desde el fbclid de la URL
    if (!d.fbc && d.fbclid) d.fbc = 'fb.1.' + Date.now() + '.' + d.fbclid;
    // IP y navegador del visitante: en clave publica son los de la peticion; en secreta los manda el servidor
    const visitante = k.tipo === 'publica'
      ? { ip: req.apiIp, ua: _apiTxt(req.headers['user-agent'], 400) }
      : { ip: _apiTxt(_apiPrim(b, 'client_ip', 'ip'), 64), ua: _apiTxt(_apiPrim(b, 'client_user_agent', 'user_agent'), 400) };
    const idem = _apiTxt(req.headers['idempotency-key'], 100) || d.event_id;

    // ---- repetidos: misma Idempotency-Key/event_id en 24 h, o mismo telefono en 10 min ----
    const previo = idem
      ? await _apiGet("SELECT contacto_id FROM api_leads_log WHERE clave_id=? AND idem=? AND resultado IN ('creado','actualizado') AND fecha>=datetime('now','-1 day') ORDER BY id DESC LIMIT 1", [k.id, idem])
      : null;
    const reciente = previo || await _apiGet("SELECT contacto_id FROM api_leads_log WHERE clave_id=? AND substr(telefono,-10)=? AND resultado IN ('creado','actualizado') AND fecha>=datetime('now','-10 minutes') ORDER BY id DESC LIMIT 1", [k.id, tel.k]);
    const existente = await _apiGet('SELECT id, telefono, nombre, email, etapa, numero_id, sucursal, notas FROM contactos WHERE substr(telefono,-10)=? ORDER BY id LIMIT 1', [tel.k]);
    const etiquetas = [k.etiqueta || API_ETIQUETA_DEF];
    for (const nom of etiquetasPedidas) { const e = await _apiGet('SELECT nombre FROM etiquetas WHERE nombre=? COLLATE NOCASE', [nom]); if (e && !etiquetas.includes(e.nombre)) etiquetas.push(e.nombre); }

    if (prueba) {
      _apiLog(req, { resultado: 'prueba', codigo: 200, telefono: d.telefono, nombre, idem });
      return res.json({ ok: true, prueba: true, mensaje: 'Modo prueba: los datos son válidos y NO se guardó nada.',
        resultado: reciente ? 'duplicado' : (existente ? 'actualizaria' : 'crearia'), sucursal: existente ? (existente.sucursal || k.sucursal) : k.sucursal,
        datos: { nombre, telefono: d.telefono, email, servicio: d.servicio, mensaje: d.mensaje, utm_campaign: d.utm_campaign, pagina_url: d.pagina_url },
        etiquetas, enviaria_a_meta: !!k.enviar_capi });
    }
    if (reciente) {
      _apiLog(req, { resultado: 'duplicado', codigo: 200, contacto_id: reciente.contacto_id, telefono: d.telefono, nombre, idem });
      const r = redir(b.redirect_url); if (r) return res.redirect(303, r);
      return res.status(200).json({ ok: true, resultado: 'duplicado', contacto_id: reciente.contacto_id, mensaje: 'Este prospecto ya se había recibido hace unos minutos; no se volvió a registrar.' });
    }

    // ---- guardar ----
    const ahoraTxt = ahoraMX().slice(0, 16);
    const nota = `🌐 Web ${ahoraTxt}` + (d.servicio ? ` · ${d.servicio}` : '') + (d.mensaje ? ` · "${d.mensaje}"` : '') + (d.utm_campaign ? ` · campaña ${d.utm_campaign}` : '') + (d.pagina_url ? ` · ${d.pagina_url}` : '');
    const webDatos = JSON.stringify(Object.fromEntries(Object.entries({ fbc: d.fbc, fbp: d.fbp, gclid: d.gclid, campos: Object.keys(campos).length ? campos : null }).filter(x => x[1])));
    let contactoId, resultado, numeroDestino;
    if (existente) {
      contactoId = existente.id; resultado = 'actualizado'; numeroDestino = existente.numero_id || k.numero_id;
      await _apiRun(`UPDATE contactos SET
          nombre = CASE WHEN nombre IS NULL OR TRIM(nombre)='' OR nombre GLOB '[0-9+]*' THEN ? ELSE nombre END,
          email = COALESCE(NULLIF(email,''), ?), notas = CASE WHEN notas IS NULL OR notas='' THEN ? ELSE notas || char(10) || ? END,
          utm_source = COALESCE(utm_source, ?), utm_medium = COALESCE(utm_medium, ?), utm_campaign = COALESCE(utm_campaign, ?),
          utm_content = COALESCE(utm_content, ?), utm_term = COALESCE(utm_term, ?), pagina_url = COALESCE(pagina_url, ?),
          servicio_interes = COALESCE(?, servicio_interes), web_datos = ?, ultimo_web_at = CURRENT_TIMESTAMP, archivado = 0,
          numero_id = COALESCE(numero_id, ?), sucursal = COALESCE(sucursal, ?),
          etapa_desde = CASE WHEN etapa = 'Perdido' THEN CURRENT_TIMESTAMP ELSE etapa_desde END,
          etapa = CASE WHEN etapa = 'Perdido' THEN 'Nuevo' ELSE etapa END
        WHERE id = ?`,
        [nombre, email, nota, nota, d.utm_source, d.utm_medium, d.utm_campaign, d.utm_content, d.utm_term, d.pagina_url, d.servicio, webDatos, k.numero_id, k.sucursal, contactoId]);
    } else {
      resultado = 'creado'; numeroDestino = k.numero_id;
      const r = await _apiRun(`INSERT OR IGNORE INTO contactos (telefono, nombre, notas, etapa, prioridad, sucursal, numero_id, origen, etapa_desde, email,
          utm_source, utm_medium, utm_campaign, utm_content, utm_term, pagina_url, servicio_interes, web_datos, ultimo_web_at)
        VALUES (?,?,?, 'Nuevo', 'Alta', ?, ?, 'web', CURRENT_TIMESTAMP, ?, ?,?,?,?,?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [d.telefono, nombre, nota, k.sucursal, k.numero_id, email, d.utm_source, d.utm_medium, d.utm_campaign, d.utm_content, d.utm_term, d.pagina_url, d.servicio, webDatos]);
      const c = await _apiGet('SELECT id FROM contactos WHERE telefono=?', [d.telefono]);
      contactoId = c && c.id;
      if (!r.changes) resultado = 'actualizado';   // llego otro igual al mismo tiempo
    }
    // Aviso en el chat de recepcion (direccion 'sistema': NO cuenta como mensaje del cliente ni abre la ventana de 24 h)
    const aviso = '🌐 Prospecto desde la web' + (k.nombre ? ` (${k.nombre})` : '') + `\n${nombre}` + (email ? ` · ${email}` : '') +
      (d.servicio ? `\nInteresada en: ${d.servicio}` : '') + (d.mensaje ? `\nMensaje: ${d.mensaje}` : '') +
      (d.utm_campaign || d.utm_source ? `\nCampaña: ${[d.utm_source, d.utm_medium, d.utm_campaign].filter(Boolean).join(' / ')}` : '') +
      (d.pagina_url ? `\nPágina: ${d.pagina_url}` : '') + '\nEscríbele con una plantilla: aún no ha escrito por WhatsApp.';
    await _apiRun("INSERT INTO mensajes (numero_id, contacto, mensaje, direccion, timestamp, leido, origen, tipo) VALUES (?,?,?, 'sistema', CURRENT_TIMESTAMP, 0, 'web', 'aviso')",
      [numeroDestino, existente ? existente.telefono : d.telefono, aviso]);
    db.run('UPDATE contactos SET no_leido=1 WHERE id=?', [contactoId]);
    // Etiquetas (la de la clave se crea si no existe; las pedidas solo si ya existen)
    await _apiRun("INSERT OR IGNORE INTO etiquetas (nombre, color, usuario_id) VALUES (?, '#1565c0', NULL)", [etiquetas[0]]);
    for (const nom of etiquetas) {
      const e = await _apiGet('SELECT id, nombre FROM etiquetas WHERE nombre=? COLLATE NOCASE', [nom]); if (!e) continue;
      const r = await _apiRun('INSERT OR IGNORE INTO contacto_etiquetas (contacto_id, etiqueta_id) VALUES (?,?)', [contactoId, e.id]);
      if (r.changes) dispararWorkflows('etiqueta_agregada', { contacto_id: contactoId, etiqueta: e.nombre });
    }
    dispararWorkflows('lead_web', { contacto_id: contactoId, sucursal: k.sucursal });
    _apiLog(req, { resultado, codigo: resultado === 'creado' ? 201 : 200, contacto_id: contactoId, telefono: d.telefono, nombre, idem });
    // Meta (CAPI) despues de responder: no hace esperar a la web
    const capi = k.enviar_capi ? 'enviando' : 'desactivado';
    if (k.enviar_capi) capiLeadWeb(k, { nombre, telefono: d.telefono, email }, { ...d, ...visitante }).catch(e => console.error('[API web] CAPI', e.message));
    const r = redir(b.redirect_url); if (r) return res.redirect(303, r);
    res.status(resultado === 'creado' ? 201 : 200).json({ ok: true, resultado, contacto_id: contactoId, sucursal: existente ? (existente.sucursal || k.sucursal) : k.sucursal,
      etiquetas, meta: capi, mensaje: resultado === 'creado' ? 'Prospecto registrado.' : 'El contacto ya existía: se actualizó con los datos de la web.' });
  } catch (e) {
    console.error('[API web] lead', e.message);
    return fallar(500, 'error_interno', 'No se pudo registrar el prospecto. Intenta de nuevo en unos minutos.');
  }
});

// ----- Administrar claves (solo admin) -----
app.get('/api/integraciones/claves', auth, requireRole('admin'), async (req, res) => {
  const rows = await _dbAll(`SELECT k.id, k.nombre, k.tipo, k.prefijo, k.numero_id, k.sucursal, k.dominios, k.etiqueta, k.enviar_capi, k.activo, k.creado_por_nombre,
      k.created_at, k.ultimo_uso, k.usos, k.revocada_at,
      (SELECT COUNT(*) FROM api_leads_log l WHERE l.clave_id=k.id AND l.resultado='creado') nuevos,
      (SELECT COUNT(*) FROM api_leads_log l WHERE l.clave_id=k.id AND l.resultado='error' AND l.fecha>=datetime('now','-7 days')) errores_7d
    FROM api_claves k ORDER BY k.revocada_at IS NOT NULL, k.id DESC`);
  res.json({ ok: true, claves: rows.map(r => ({ ...r, dominios: (() => { try { return JSON.parse(r.dominios || '[]'); } catch (e) { return []; } })() })) });
});
function _apiDominiosDe(v) {
  const arr = Array.isArray(v) ? v : String(v || '').split(/[\s,]+/);
  return [...new Set(arr.map(d => String(d).toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(d => /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)))].slice(0, 20);
}
app.post('/api/integraciones/claves', auth, requireRole('admin'), async (req, res) => {
  try {
    const b = req.body || {};
    const nombre = _apiTxt(b.nombre, 80), tipo = b.tipo === 'publica' ? 'publica' : 'secreta';
    if (!nombre) return res.status(400).json({ error: 'Ponle un nombre a la clave (ej. "Landing San Rafael")' });
    const num = await _apiGet('SELECT phone_number_id, sucursal FROM numeros WHERE phone_number_id=?', [b.numero_id]);
    if (!num) return res.status(400).json({ error: 'Elige la sucursal (número) a la que llegan los prospectos' });
    const dominios = _apiDominiosDe(b.dominios);
    if (tipo === 'publica' && !dominios.length) return res.status(400).json({ error: 'Una clave pública necesita al menos un dominio permitido (ej. caralinda.mx)' });
    const clave = 'br_' + (tipo === 'publica' ? 'pk' : 'sk') + '_' + require('crypto').randomBytes(24).toString('hex');
    const r = await _apiRun(`INSERT INTO api_claves (nombre, tipo, prefijo, hash, numero_id, sucursal, dominios, etiqueta, enviar_capi, creado_por, creado_por_nombre)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [nombre, tipo, clave.slice(0, 10) + '…' + clave.slice(-4), _apiHash(clave), num.phone_number_id, num.sucursal,
      JSON.stringify(dominios), _apiTxt(b.etiqueta, 40) || API_ETIQUETA_DEF, b.enviar_capi ? 1 : 0, req.user.id, req.user.nombre || null]);
    res.json({ ok: true, id: r.lastID, clave, aviso: 'Copia la clave ahora: por seguridad no se vuelve a mostrar.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/integraciones/claves/:id', auth, requireRole('admin'), async (req, res) => {
  const b = req.body || {};
  const k = await _apiGet('SELECT * FROM api_claves WHERE id=? AND revocada_at IS NULL', [req.params.id]);
  if (!k) return res.status(404).json({ error: 'Clave no encontrada o revocada' });
  const dominios = b.dominios !== undefined ? _apiDominiosDe(b.dominios) : JSON.parse(k.dominios || '[]');
  if (k.tipo === 'publica' && !dominios.length) return res.status(400).json({ error: 'Una clave pública necesita al menos un dominio permitido' });
  await _apiRun('UPDATE api_claves SET nombre=?, dominios=?, etiqueta=?, enviar_capi=?, activo=? WHERE id=?',
    [_apiTxt(b.nombre, 80) || k.nombre, JSON.stringify(dominios), _apiTxt(b.etiqueta, 40) || k.etiqueta, b.enviar_capi !== undefined ? (b.enviar_capi ? 1 : 0) : k.enviar_capi,
      b.activo !== undefined ? (b.activo ? 1 : 0) : k.activo, k.id]);
  res.json({ ok: true });
});
app.post('/api/integraciones/claves/:id/revocar', auth, requireRole('admin'), async (req, res) => {
  const r = await _apiRun('UPDATE api_claves SET activo=0, revocada_at=CURRENT_TIMESTAMP WHERE id=? AND revocada_at IS NULL', [req.params.id]);
  res.json({ ok: true, revocadas: r.changes });
});
app.get('/api/integraciones/log', auth, requireRole('admin'), async (req, res) => {
  const w = ['1=1'], p = [];
  if (req.query.clave_id) { w.push('l.clave_id=?'); p.push(req.query.clave_id); }
  if (req.query.resultado) { w.push('l.resultado=?'); p.push(req.query.resultado); }
  const rows = await _dbAll(`SELECT l.id, l.fecha, l.clave_id, k.nombre clave, l.ip, l.origen_web, l.resultado, l.codigo, l.contacto_id, l.telefono, l.nombre, l.error
    FROM api_leads_log l LEFT JOIN api_claves k ON k.id=l.clave_id WHERE ${w.join(' AND ')} ORDER BY l.id DESC LIMIT 200`, p);
  res.json({ ok: true, log: rows });
});

app.listen(process.env.PORT, HOST, () => console.log(`Sistema WhatsApp corriendo en ${HOST}:${process.env.PORT}`));
