// Sesión que no se cae a media captura.
// 1) Cada respuesta del servidor puede traer X-Token-Nuevo (renovación): se guarda y se usa en adelante.
// 2) Toda petición a /api/ sale con el token más reciente de localStorage (aunque la página guarde uno viejo).
// 3) Si el token ya venció (al abrir, al volver a la app o al guardar), se pide la contraseña en una
//    ventanita SIN salir de la página: lo capturado se queda y solo hay que volver a picar Guardar.
(function () {
  var fetchOriginal = window.fetch.bind(window);
  var abierto = false;

  function tokenActual() { try { return localStorage.getItem('token') || ''; } catch (e) { return ''; } }
  function venceEn(t) {
    try {
      var p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return (p.exp || 0) * 1000;
    } catch (e) { return 0; }
  }
  function esApi(url) {
    try { var u = new URL(url, location.href); return u.origin === location.origin && u.pathname.indexOf('/api/') === 0; }
    catch (e) { return false; }
  }

  window.fetch = function (entrada, opts) {
    var url = typeof entrada === 'string' ? entrada : (entrada && entrada.url) || '';
    if (!esApi(url) || typeof entrada !== 'string') return fetchOriginal(entrada, opts);
    opts = opts || {};
    var esLogin = /\/api\/login\b/.test(url);
    var soloVerificar = false;
    var t = tokenActual();
    if (opts.headers && !(opts.headers instanceof Headers)) {
      var h = {};
      Object.keys(opts.headers).forEach(function (k) {
        if (k.toLowerCase() === 'x-solo-verificar') { soloVerificar = true; return; }
        h[k] = opts.headers[k];
      });
      Object.keys(h).forEach(function (k) {
        if (k.toLowerCase() === 'authorization' && t && /^Bearer /.test(h[k])) h[k] = 'Bearer ' + t;
      });
      opts = Object.assign({}, opts, { headers: h });
    }
    var correo = '';
    if (esLogin) { try { correo = JSON.parse(opts.body || '{}').email || ''; } catch (e) {} }
    return fetchOriginal(url, opts).then(function (r) {
      var nuevo = r.headers.get('X-Token-Nuevo');
      if (nuevo) { try { localStorage.setItem('token', nuevo); } catch (e) {} }
      if (esLogin && r.ok && correo) { try { localStorage.setItem('ultimoCorreo', correo); } catch (e) {} }
      if (r.status === 401 && !esLogin && !soloVerificar && tokenActual()) pedirContrasena();
      return r;
    });
  };

  function pedirContrasena() {
    if (abierto || !document.body) return;
    abierto = true;
    var correo = ''; try { correo = localStorage.getItem('ultimoCorreo') || ''; } catch (e) {}
    var fondo = document.createElement('div');
    fondo.id = 'sesionVencida';
    fondo.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px;font-family:inherit';
    fondo.innerHTML =
      '<div style="background:#1a1d24;color:#eee;border:1px solid #333;border-radius:14px;max-width:360px;width:100%;padding:20px">' +
      '<div style="font-size:17px;font-weight:700;margin-bottom:6px">Tu sesión venció 🔒</div>' +
      '<div style="font-size:14px;color:#aaa;margin-bottom:14px">Escribe tu contraseña para seguir. Lo que ya capturaste no se borra.</div>' +
      '<input id="svCorreo" type="email" placeholder="Correo" autocomplete="username" style="width:100%;box-sizing:border-box;padding:11px;border-radius:9px;border:1px solid #444;background:#0f1115;color:#eee;margin-bottom:8px;font-size:15px">' +
      '<input id="svPass" type="password" placeholder="Contraseña" autocomplete="current-password" style="width:100%;box-sizing:border-box;padding:11px;border-radius:9px;border:1px solid #444;background:#0f1115;color:#eee;font-size:15px">' +
      '<div id="svError" style="color:#f87171;font-size:13px;min-height:18px;margin:8px 0"></div>' +
      '<button id="svEntrar" style="width:100%;padding:12px;border:0;border-radius:10px;background:#9333ea;color:#fff;font-weight:700;font-size:15px">Entrar y seguir</button>' +
      '<button id="svSalir" style="width:100%;padding:10px;border:0;background:none;color:#888;margin-top:6px;font-size:13px">Cerrar sesión</button>' +
      '</div>';
    document.body.appendChild(fondo);
    var inCorreo = fondo.querySelector('#svCorreo'), inPass = fondo.querySelector('#svPass');
    inCorreo.value = correo;
    (correo ? inPass : inCorreo).focus();
    function entrar() {
      var err = fondo.querySelector('#svError'); err.textContent = '';
      fetchOriginal('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: inCorreo.value.trim(), password: inPass.value }) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d.token) { err.textContent = d.error || 'No se pudo entrar'; return; }
          try {
            localStorage.setItem('token', d.token);
            localStorage.setItem('ultimoCorreo', inCorreo.value.trim());
            var u = JSON.parse(localStorage.getItem('user') || 'null');
            if (u && d.usuario && u.id !== d.usuario.id) { localStorage.setItem('user', JSON.stringify(d.usuario)); location.reload(); return; }
          } catch (e) {}
          fondo.remove(); abierto = false;
          avisar('Listo, ya puedes volver a guardar ✅');
        })
        .catch(function () { err.textContent = 'Sin conexión, intenta otra vez'; });
    }
    fondo.querySelector('#svEntrar').onclick = entrar;
    inPass.addEventListener('keydown', function (e) { if (e.key === 'Enter') entrar(); });
    fondo.querySelector('#svSalir').onclick = function () { try { localStorage.removeItem('token'); localStorage.removeItem('user'); } catch (e) {} location.href = '/'; };
  }

  function avisar(texto) {
    var a = document.createElement('div');
    a.textContent = texto;
    a.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#16a34a;color:#fff;padding:10px 16px;border-radius:10px;z-index:99999;font-size:14px';
    document.body.appendChild(a); setTimeout(function () { a.remove(); }, 3000);
  }

  // Al abrir o al regresar a la app (pantalla bloqueada, otra app): si ya venció, pedirla antes de capturar
  function revisar(enCarga) {
    var t = tokenActual();
    // En la página de inicio, al cargar, ya lo valida restaurarSesion() (si venció muestra el login)
    if (!t || (enCarga === true && (location.pathname === '/' || location.pathname === '/index.html'))) return;
    var v = venceEn(t);
    if (v && Date.now() > v - 60000) pedirContrasena();
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) revisar(); });
  window.addEventListener('load', function () { revisar(true); });
  window.sesionPedirContrasena = pedirContrasena;
})();
