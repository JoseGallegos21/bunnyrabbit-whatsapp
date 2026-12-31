# Changelog — BunnyRabbit

## v1.29.4 — Meta borra los archivos en ~7-10 días, no en 30 (30 dic 2026)

- Al guardar el historial se comprobó con Meta: los archivos de los números en coexistencia ya no existen a los ~7-10 días (del 20 dic hacia atrás ya no estaban; del 25 en adelante sí). Por eso el guardado en el servidor de v1.29.3 es lo único que los conserva.
- El aviso del chat ahora dice «Archivo no disponible: WhatsApp ya lo borró (solo los guarda unos días)» en vez de «30 días».
- Al publicar v1.29.3 se guardaron los archivos que Meta aún tenía (aprox. del 21 dic en adelante); los anteriores ya no se pueden recuperar.

## v1.29.3 — Las fotos y audios de WhatsApp se guardan en el servidor (30 dic 2026)

- **Antes:** el chat pedía cada archivo a Meta al abrirlo, y Meta los borra a los ~30 días: las fotos viejas salían «no disponible».
- **Ahora:** cada foto, audio, video, documento o sticker se **baja al servidor en cuanto llega** (recibidos, enviados desde el celular e historial) y el chat lo muestra desde ahí. Nuevo módulo `media_local.js`; columna `mensajes.media_local` (ruta del archivo, o `-` si Meta ya no lo tiene).
- Carpeta `MEDIA_DIR` (por defecto `/root/bunnyrabbit-whatsapp-media`, **fuera del repo**: ningún deploy la toca), con subcarpetas por mes. **No entra en el respaldo de la base.**
- Cola de 2 descargas a la vez, escritas directo a disco (el servidor tiene poca RAM). Si Meta pide bajar el ritmo, se pausa 15 min. Archivos de más de 25 MB no se guardan (se siguen mostrando desde Meta mientras existan).
- **Espacio:** si la carpeta pasa de `MEDIA_MAX_GB` (3.5) o el disco queda con menos de `MEDIA_MIN_LIBRE_GB` (1.5) libres, se borran primero los archivos más viejos. Cron diario 4:45 am: limpieza + guardar lo pendiente de los últimos 30 días. Al arrancar (a los 2 min) se encola lo de los últimos 30 días que aún no está guardado.
- `GET /api/media-estado` (admin/supervisor): espacio usado, cola y disco libre.
- Repo: carpeta **`android/`** con el proyecto del APK (sin la llave de firma), instrucciones para regenerarlo y las pruebas del aviso y del chat; `tools/test_media_local.js` prueba el guardado de archivos.

## v1.29.2 — Ya no salen mensajes «[media]» que parecían fotos rotas (30 dic 2026)

- **Causa:** cuando WhatsApp avisa de un mensaje pero no manda su contenido (foto «ver una vez», encuesta, reacción, ubicación, contacto, mensaje editado o eliminado, archivos pendientes del historial), se guardaba el texto `[media]` sin archivo. En el chat parecía una imagen que no cargaba, en la web y en el APK por igual. Las fotos normales sí se bajan bien (se comprobó con las de hoy).
- **Ahora se guardan legibles:** «Reaccionó ❤️ a un mensaje», «📍 Ubicación: … (liga a Maps)», «👤 Contacto compartido: …», «✏️ (editado) …», «🚫 Eliminó un mensaje», «🖼️ Álbum de fotos». Lo que WhatsApp no comparte queda como «📎 Mensaje que WhatsApp no comparte con el CRM (foto de una sola vez, encuesta u otro). Revísalo en el celular.» El log registra una vez por arranque cada tipo que no se sabe leer (`[MENSAJE] tipo sin contenido legible`), para poder agregarlo.
- **Mensajes viejos** guardados como `[media]` se muestran con ese mismo aviso (recepción y supervisor); en la lista de chats salen como «📎 Archivo».
- **Archivo que ya no carga:** si Meta ya lo borró (lo guarda unos 30 días) dice «Archivo no disponible: WhatsApp solo lo guarda 30 días»; si fue un error de red o de sesión dice «No se pudo cargar el archivo. Toca para reintentar».

## v1.29.1 — El aviso «Descargar app» baja el APK en Android (30 dic 2026)

- En teléfonos Android el aviso de la app ahora dice **«Descargar app»** y baja `/descargas/BunnyRabbit.apk` (antes instalaba la versión web y solo salía cuando Chrome lo ofrecía). Al tocarlo explica el siguiente paso (abrir el archivo e Instalar) con liga a `/descargar/`. Chrome ya no muestra su propio aviso de instalar la versión web.
- No sale dentro de la app (abierta desde el APK con `?app=1`/referrer `android-app://`, o instalada como web), ni en computadoras/tabletas. iPhone sigue con las instrucciones de «Agregar a inicio».

## v1.29.0 — App para Android (APK) descargable (30 dic 2026)

### Nuevo
- **APK de Android** `lat.bunnyrabbit.app` v1.0.0 (Trusted Web Activity generada con Bubblewrap desde el manifest de la PWA): abre `https://bunnyrabbit.lat/?app=1` a pantalla completa, con el ícono y colores de la app; Android 7+ (minSdk 24, targetSdk 36). Las mejoras de la web llegan solas: solo hay que publicar un APK nuevo si cambia algo del contenedor (nombre, ícono, paquete).
- **Página de descarga** `/descargar/` con instrucciones según el dispositivo (Android: descargar e instalar paso a paso; iPhone: agregar a inicio desde Safari; computadora: abrir en el teléfono), preguntas frecuentes y la huella SHA-256 del archivo. El APK se sirve en `/descargas/BunnyRabbit.apk`.
- **`/.well-known/assetlinks.json`** (ruta propia en `index.js`, porque `express.static` ignora carpetas con punto) con la huella del certificado de firma, para que Android abra la app sin barra del navegador.

### Firma
- Llave en la PC de administración: `C:\Users\AyoTh\BunnyRabbit-Respaldos\android\` (fuera de OneDrive, con su LEEME). SHA-256 del certificado: `93:4A:CB:D2:…:A0:5B`. Sin esa llave no se pueden publicar actualizaciones del APK. Si algún día se sube a Play Store con Play App Signing, agregar también la huella de Google a `assetlinks.json`.
- Proyecto Android (Bubblewrap) en la PC: `C:\Users\AyoTh\bunnyrabbit-apk\` (`generar.js`, carpeta `twa/`).

## v1.25.0 — Los gerentes crean plantillas de WhatsApp (10 dic 2026)

- Nueva pestaña **📝 Plantillas** en el panel de gerentes: nombre (se corrige solo a minúsculas y guion bajo), categoría (Marketing / Utilidad), idioma, **a qué sucursales mandarla** (marca cuáles ya la tienen), encabezado (ninguno, texto o imagen), mensaje con negritas y **+ Variable** con sus ejemplos, pie y hasta 3 botones, con vista previa de cómo le llega a la clienta. «Guardar y enviar a Meta» la manda a cada sucursal elegida y dice cuáles fallaron.
- Abajo, la lista de plantillas de todas las sucursales con su estado (Aprobada, En revisión, Rechazada…) y el botón «🔄 Revisar estado en Meta». Botón «?» con las reglas para que Meta la apruebe.
- Validaciones antes de mandar: ejemplos de variables llenos, sin variable al inicio o al final, encabezado completo y al menos una sucursal.
- Recepción: el nombre de la plantilla se corrige solo (minúsculas, sin acentos ni espacios) y el aviso ya no dice «enviada» cuando la sucursal no está conectada a Meta o Meta no la recibió.

## v1.24.0 — Botón «💰 Corte del día» para gerentes (7 dic 2026)

- En el panel de gerentes, arriba a la derecha, hay un botón **💰 Corte del día** que abre directo el corte de su sucursal igual que lo ve recepción (Día y Semana, servicios, egresos, cuadre de caja, registrar servicio). Desde ahí puede cambiar de sucursal y regresar al panel. Antes había que entrar a la pestaña 💰 Cortes → Ver corte.

## v1.23.0 — Otro servicio en la misma cita (4 dic 2026)

- En «✓ Vino — Registrar cobro» hay un botón **«＋ Agregar otro servicio»** que agrega un bloque completo igual al principal (tipo, servicio, precio, cómo pagó —incluye Mixto—, propina, pigmento y cartuchos), para cuando en la misma cita se hace otro servicio de micro (eyeliner, baby lips…). Se pueden agregar varios y quitar con ✕.
- Cada servicio adicional entra al corte como su propia línea **con su comisión** (misma regla de tasas que el principal) y su material, ligado a la cita con `event_id` + `#svcN`.
- «No vino» o desmarcar anula también los servicios adicionales; si el cobro se vuelve a guardar sin alguno, ese se anula. La auditoría lo registra como «Servicio adicional en el cobro».

## v1.22.0 — Venta extra (pomadas) en el cobro de la técnica (3 dic 2026)

- En «✓ Vino — Registrar cobro» hay una sección **Venta extra · pomada u otro producto** con «＋ Agregar venta extra»: producto (Pomada por defecto), precio y cómo pagó (efectivo, tarjeta o transferencia). Se pueden agregar varias.
- Cada venta extra entra al corte como su propia línea (tipo «Producto», sin comisión) con el mismo día, técnica y clienta de la cita: suma al total vendido y a efectivo/tarjeta/transferencia del día y de la semana.
- Se guardan ligadas a la cita (`event_id` + `#extraN`): si se marca «No vino» o se desmarca, se anulan junto con el servicio; si el cobro se vuelve a guardar sin alguna, esa se anula. Todo queda en la auditoría.
- Nueva regla de comisión global: tipo «Producto» = 0 %.

## v1.21.0 — Gerentes ven los cortes de todas las sucursales (3 dic 2026)

- Nueva pestaña **💰 Cortes** en el panel de gerentes: por semana, una fila por sucursal con vendido, servicios, efectivo/tarjeta/transferencia, gastos, nómina, pendiente de pagar, utilidad y cajas cerradas (días con venta cerrados, faltantes). Arriba, totales de todas las sucursales.
- **Ver corte** abre el corte completo de esa sucursal (Día y Semana, igual que recepción) en modo «solo cortes» (`/?cortes=1&numero=…`), con selector de sucursal y botón para volver al panel.
- Nuevo `GET /api/corte/resumen-cajas?desde&hasta` (gerente/admin).
- La Auditoría de cortes deja elegir cualquier sucursal también a gerentes (antes solo veían la suya).

## v1.20.0 — Sistema de Cortes en producción (2 dic 2026)

- Se libera a producción todo el Sistema de Cortes (v1.0 – v1.19.1 de la rama `feature/cortes`): palomeo con cobro, Mi corte de la técnica, corte de caja de recepción, corte semanal con nómina, pagos, gastos y utilidad, comparar semana contra el Excel (solo lectura: la app no escribe en el Excel), auditoría con cadena de hashes, bonos automáticos con el tabulador de los Acuerdos 2025 y pestaña de Grupos de bonos para gerentes.
- Se unió con `main` (app instalable PWA y Purchase de la hoja CPL a Meta). `index.js` e `index.html` quedan con finales de línea LF, igual que `main`.
- Las tablas de Cortes se crean solas al arrancar (`CREATE TABLE IF NOT EXISTS` + `ensureColumns`) y la siembra (`seedCorteDefaults`) carga tasas, tabulador y grupos.

## v1.19.1 — «¿Quién es?» solo personas registradas (2 dic 2026)
- Las sugerencias solo muestran usuarias de la app (incluidas gerentes) y colaboradoras sin usuario que ya están en los servicios; si no hay coincidencia exacta muestra las más parecidas (la primera letra cuenta) y si no hay ninguna no deja guardar.
- El servidor rechaza nombres libres al registrar o editar comisiones y bonos externos.

## v1.19.0 — Los gerentes cambian el grupo de bonos de cada sucursal (rama `feature/cortes`, 2 dic 2026)

### Nuevo
- Panel del gerente (supervisor.html, también admin) → pestaña **🏆 Grupos de bonos**: tabulador de cada grupo, lista de sucursales con su grupo, selector "Cambiar a" y **"Desde la semana del"** (por defecto la semana actual). `GET/POST /api/corte/grupos` (admin, supervisor).
- Historial `corte_grupo_cambios` (grupo antes/después, desde qué lunes, quién): `grupoDeSucursal(sucursal, semana)` devuelve el grupo que tenía ESA semana, así un cambio no mueve el bono de semanas anteriores. Si se elige una fecha pasada, se avisa y la bitácora lo marca riesgo alto.
- Bitácora: entidad `grupo_bonos` ("Cambió X del Grupo 1 al Grupo 2 de bonos desde la semana del …"), con filtro propio en Auditoría de cortes.

## v1.18.1 – v1.18.3 (2 dic 2026)
- Corte semanal: etiqueta junto al título con el grupo de bonos, el bono de la semana y cuánto falta para el siguiente nivel (`bono_siguiente`).
- Nómina por colaborador: botón **✏️ Externos (n)** para editar o borrar comisiones y bonos externos desde la tabla; la celda Comisiones marca "+$X externo".
- El **bono semanal ya no se captura a mano**: sale solo del tabulador. Se quitó del formulario y el servidor lo rechaza (los movimientos viejos de ese tipo se pueden editar o borrar). "Ajustar" conserva el campo para casos especiales.

## v1.18.0 — Bonos automáticos con los Acuerdos 2025, editar movimientos y "¿quién es?" (rama `feature/cortes`, 2 dic 2026)

### Nuevo
- **Tabulador completo de Bonos Semanales para Encargados** (Acuerdos 2025 HRD, vigente desde 3 feb 2025): grupo 1 desde $30,000 y grupo 2 desde $25,000, 9 niveles cada uno ($1,000 a $5,000). Se agregan solos los niveles que faltaban del grupo 2 (40k–70k) sin pisar montos existentes (`TAB_BONOS_2025`).
- **Grupo de cada sucursal** (`GRUPOS_SUCURSAL_2025` → `corte_sucursal_grupo`): G1 = CL Insurgentes, Roma, Satélite, La Joya, San Rafael, Valle, HV Polanco, Sinaloa, Av. Toluca, Renuevat Satélite, Roma, Simoné Real Coyoacán; G2 = CL Cafetales, Mario Colín, Lindavista, Coyoacán, Simoné La Virgen, Xola. `bonoDeSucursal()` reconoce el nombre aunque varíe ("CL Valle", "Caralinda Studio Valle", "HV Avenida Toluca"…) con `_normSucursal()`. Venta arriba del último nivel = bono máximo ($5,000); abajo del primero = $0.
- **Editar movimientos de Pagos** (✏️ junto al ✕): persona, tipo (Comisión / Bono semanal / Bono mensual / Pagado), cantidad y método. `POST /api/corte/pagos/:id/editar` respeta el candado de efectivo (sin contar el mismo pago) y deja en la bitácora el antes y después (riesgo 2).
- **"¿Quién es?"**: al escribir un nombre (alta o edición) salen sugerencias de usuarias de todas las sucursales y de personas sin usuario que ya aparecen en servicios/pagos (`GET /api/corte/colaboradores?todas=1` → `conocidos`). Busca por palabras, sin acentos, nombres incompletos y errores de 1–2 letras. Al registrar: si hay una sola parecida pregunta "¿Es …?", si hay varias pide elegir, y si no hay ninguna avisa que se guardará sin usuario.
- `colaboradoraDePago()` y `_tipoPago()` compartidos por alta y edición.

## v1.17.0 — Bono semanal y bono mensual en «Comisión o bono externo» (rama `feature/cortes`, 2 dic 2026)

### Nuevo
- Corte → Semana → Pagos → **"＋ Comisión o bono externo"**: además de Comisión y Pagado, tipos **Bono semanal** y **Bono mensual** (`corte_pagos.tipo`). No son dinero entregado: se suman a los bonos del colaborador (`bono_ext_semanal` / `bono_ext_mensual` en cada renglón de la nómina, aparte de los bonos de Ajustar y del bono de la tabla), entran al subtotal, a `totales.bonos` (`totales.bono_ext`) y se restan de la utilidad. Funciona para colaboradoras de esta u otra sucursal, por nombre.
- Nómina: la columna Bonos muestra "+$X externo". Mi corte de la técnica suma estos bonos al subtotal y los lista con su tipo.
- Bitácora: "Registró bono semanal/mensual de $X a …" (riesgo 1, como la comisión externa).
- El comparador con el Excel y el candado de efectivo no cambian (solo "Pagado" en efectivo sale de caja).

## v1.16.0 — Bono de la tabla, utilidad igual al Excel, Remoción 50%, comisiones externas y candado de efectivo (rama `feature/cortes`, 1 dic 2026)

### Nuevo
- **Bono semanal automático** (pestaña "Bonos" del Excel): tablas `corte_bonos` (grupo, rango de venta, bono) y `corte_sucursal_grupo` (San Rafael = grupo 1; sin registro = grupo 1). `bonoDeSucursal()` da el bono por la venta total de la semana; se suma a cada **recepcionista de la sucursal** (no técnicas, ni externas). `corte_ajustes.bono_auto`: si el ajuste deja el bono igual al de la tabla, sigue a la tabla; si se pone otro monto, manda el de a mano. `/api/corte/semana` devuelve `grupo`, `bono_sucursal` y `bono_es_auto` por renglón; Mi corte de la recepcionista muestra el mismo bono.
- **Utilidad igual a la pestaña Cortes**: se restan solo las propinas cobradas con tarjeta y transferencia (`propinas_servicios`); ya no se resta la "propina extra" del ajuste (el Excel no la resta).
- **Remoción al 50% en San Rafael**: regla `servicio:remocion` en `corte_tasas`. `tasaComision()` busca regla exacta por servicio, luego por prefijo ("Remoción láser", "remocion de ceja"…) y luego por tipo; prefiere la de la sucursal sobre la global. "Remoción" agregado a la lista de servicios.
- **Comisiones externas por nombre, de cualquier sucursal**: Corte → Semana → Pagos → "＋ Comisión externa" (tipo Comisión o Pagado). `GET /api/corte/colaboradores?todas=1` lista técnicas y recepcionistas de todas las sucursales. `POST /api/corte/pagos` resuelve por id (su sucursal u otra) o por nombre normalizado (`nombre` / `nombre_corte`, sin acentos); si no existe, se guarda por nombre. En la nómina salen con la etiqueta "de <sucursal>" (sueldo 0, sin Ajustar) o "sin usuario en la app"; cuentan en la sucursal que las registra y no se duplican en la de origen. Mi corte de la técnica suma `comision_extra` y lista `comisiones_externas`.
- **Candado de efectivo**: `efectivoEnCaja()` = efectivo cobrado − gastos en efectivo − pagos "Pagado" en efectivo de la semana (lunes–domingo, `semanaDe()`). Un pago en efectivo mayor responde 400 `{sin_efectivo, efectivo_disponible}`. La pantalla de pago muestra el efectivo en caja y cambia sola a Transferencia cuando no hay.

### Validado (lab)
- Semana 23–29 nov de San Rafael importada del Excel: corte, nómina, pagado, pendiente y utilidad iguales a la pestaña Cortes; 16–22 nov y octubre sin cambios.
- Pruebas de escritura (candado, bono automático/manual, comisión externa de otra sucursal y sin usuario, Remoción 50%, Latin Brows 25.5%, Pomada 0) sobre respaldo y base restaurada; bitácora íntegra.
- Manual de usuario actualizado a v1.16 (24 páginas, capturas con nombres de ejemplo).

## v1.15.0 — Material, captura en recepción, comparación con el Excel y auditoría (rama `feature/cortes`, noviembre 2026)

### Nuevo
- **Técnica — pigmento y cartuchos** en el cobro del palomeo, con las opciones exactas del Google Form (pigmento obligatorio, "NO APLICA" disponible). Se guardan en `servicios.pigmento` / `servicios.cartuchos` (antes `upsertServicioPalomeo` los ignoraba).
- **Recepción — registrar el servicio de una técnica** (Corte → Día → "＋ Registrar servicio de una técnica"): técnica de su sucursal (`GET /api/corte/colaboradores`), fecha no futura, pago dividido que debe sumar el precio, pigmento/cartuchos. Etiqueta "recepción" en la tabla del día.
- **Material utilizado** en el corte semanal (`material` en `/api/corte/semana`): servicios por pigmento (combinaciones con "/" o "," cuentan para cada pigmento) y puntas #1/#3 por número, total y por técnica.
- **La app ya no escribe en el Excel**: `corte_sheet_config.escribir_servicios`, `escribir_egresos` y `escribir_pagos` (default 0). El Excel se sigue llenando a mano durante la comparación. El indicador del corte lo dice.
- **Comparar con el Excel** (Corte → Semana, `GET /api/corte/comparar`): lee en solo lectura (`sheet_lectura_id` o `sheet_id`) "Respuestas de formulario 1", "Egresos" y "Comisiones Externas"; ignora filas `BR-*` y anuladas. Servicios: totales, por colaborador, diferencias (forma de pago / precio) y solo en un lado. Gastos (por monto) y pagos tipo Pagado/Comisión (por colaboradora y monto): totales y solo en un lado.
- Corregido: `/api/corte/excel-estado` devolvía `ok: 0` cuando no había filas enviadas (el contador `ok` pisaba la bandera); ahora es `enviados`.
- **Gerente — Auditoría de cortes** (`supervisor.html` → "🧾 Auditoría de cortes", `GET /api/corte/auditoria`): bitácora `corte_auditoria` de servicios (crear/corregir/anular, incl. palomeo y "No vino"), gastos, pagos, ajustes de nómina, gastos fijos, comisión bancaria, cierres y config del Excel, con antes/después, IP y nivel de riesgo (0 normal, 1 revisar, 2 alto). Supervisor ve solo su sucursal; admin elige. Filtros por fecha, usuario, tipo y riesgo; resumen por usuario.
- **Integridad de la bitácora**: solo inserción (sin endpoints de edición/borrado), cadena de hashes SHA-256 (`hash_prev` → `hash`); el panel avisa si una fila fue modificada o borrada directo en la base.

### Seguridad
- Anular servicio: la recepcionista solo puede anular servicios de su número (antes cualquier id) y se pide motivo.
- Recepcionista: `POST /api/servicios` exige técnica de su sucursal y fecha no futura; sucursal tomada del token.

### Herramientas (lab)
- `_test_v115.js` — prueba de punta a punta por roles (registro, anulación, palomeo/corrección, cierre, auditoría, detección de alteraciones, material, comparación).
- Validado: semana real 12–18 oct 2026 cuadra al centavo contra la pestaña Cortes; comparación app vs Excel 12–18 oct = 26/26 servicios, 3/3 gastos y 3/3 pagos iguales (5–11 oct: 30 servicios, 1/1 gasto, 3/3 pagos).

### Pendiente antes de activar en producción
- Escribir en "Comisiones Externas" las filas de concepto "Sueldo"/"Bono" de cada semana.
- Configurar la hoja REAL en `corte_sheet_config` y `usuarios.nombre_corte` en producción.

## v1.14.0 — Sistema de Cortes (rama `feature/cortes`, octubre 2026)

### Nuevo
- **Técnica — palomeo con cobro:** al marcar "✓ Vino" se registra el cobro (tipo, servicio, precio, forma de pago incl. mixto, propina). "✗ No vino" anula. Un servicio por cita (`servicios.event_id`); re-palomear actualiza.
- **Técnica — pestaña "Comisiones":** sus comisiones de la semana (solo lectura).
- **Recepción — Corte del día** (`index.html` → Corte → Día): total vendido, efectivo en caja, terminal, transferencias; ingresos; cuadre; servicios del día; por técnica; egresos (anulables); cierre con efectivo contado y diferencia (`corte_cierres`), aviso si cambia tras el cierre.
- **Recepción — Corte semanal** (Corte → Semana): equivalente al "Corte por fecha" del Excel; gastos fijos (`corte_fijos`), comisión bancaria (`configuracion.corte_tasa_banco`, 2.5%), utilidad, efectivo/tarjeta por día, sobrante de efectivo.
- **Nómina:** comisiones, sueldo, propinas, bonos (manuales), descuentos; "💵 Pagar" (`corte_pagos`, pagos parciales, colaboradores sin usuario por nombre) y "Ajustar" (`corte_ajustes`).
- **Excel del corte (Google Sheets):** escritura automática de servicios → "Respuestas de formulario 1", egresos → "Egresos", pagos → "Comisiones Externas", con el formato del Google Form; marca `BR-S/E/P<id>` para actualizar/anular en sitio; reintento cada 5 min; indicador de estado. Config por número en `corte_sheet_config` (`/api/corte/excel-config`).

### Reglas de cálculo (validadas contra el Excel, semana real 5–11 oct 2026: cuadra al centavo)
- Comisión: 25.5% micropigmentación · 29.75% pestañas · 0% pomada (`corte_tasas`, regla por servicio `servicio:pomada`). Sin redondeo por fila.
- Comisión bancaria: 2.5% × (tarjeta + anticipos a futuro con tarjeta + propinas con tarjeta).
- Utilidad: total − comisiones − sueldos − bonos − propinas − gastos − gastos fijos − comisión bancaria.
- Pagado: pagos tipo "Pagado" o "Comisión" en Comisiones Externas.

### Endpoints
`/api/servicios` (+ `/:id/anular`), `/api/corte/mi-corte`, `/api/corte/dia`, `/api/corte/cerrar`, `/api/corte/semana`, `/api/corte/ajustes`, `/api/corte/fijos`, `/api/corte/pagos` (+ `/:id/borrar`), `/api/corte/egresos` (+ `/:id/borrar`), `/api/corte/excel-estado`, `/api/corte/excel-config`.

### Herramientas
- `import_real.js DESDE HASTA` — importa al laboratorio una semana real del Excel (solo lectura).
- `cotejo.js DESDE HASTA` — compara el corte semanal de la app contra la pestaña Cortes del Excel.

### Pendiente antes de activar en producción
- Registrar ventas/servicios **sin cita** desde recepción (p. ej. pomadas).
- Escribir en "Comisiones Externas" las filas de concepto "Sueldo"/"Bono" de cada semana (el Excel las lee de ahí).
- Configurar la hoja REAL en `corte_sheet_config` y `usuarios.nombre_corte` en producción; cerrar el Google Form.

### Infraestructura (aplicado en el servidor, fuera del repo)
- Drop-in `pm2-root.service.d/override.conf` (Type=oneshot, sin PIDFile): corrige el ciclo de reinicios cada ~46 s causado por SELinux.
- Respaldo completo `/root/scripts/backup_full.sh` (bases + uploads + config) descargado 2×/día a la PC de administración.

## v1.13.0 — cambios en producción desde v1.12.2 (agosto–septiembre 2026, sin etiquetar)
Asistencias (palomeo Vino/No vino), CPL (hoja de compras → etiqueta "Compró"), plantillas con imagen/botones, chats estilo WhatsApp, agenda tipo Google Calendar, envío de fotos, confirmación de citas por WhatsApp, citas con acompañante, estado en línea en admin, remarketing del supervisor, mejoras móviles.
