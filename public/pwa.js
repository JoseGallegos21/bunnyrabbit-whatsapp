// App instalable SOLO en teléfonos (Android y iPhone).
// En computadoras y tabletas no se agrega el manifest ni se muestra aviso: la página queda como siempre.
// Android: botón que descarga la app (APK de /descargar). iPhone (Safari): instrucciones de "Agregar a inicio".
(function () {
  var ua = navigator.userAgent || '';
  var esAndroidTel = /android/i.test(ua) && /mobile/i.test(ua);       // las tabletas Android no dicen "Mobile"
  var esIPhone = /iphone|ipod/i.test(ua);                               // iPad queda fuera
  // Ya dentro de la app: instalada como PWA (standalone) o abierta desde el APK (llega con ?app=1 y
  // referrer android-app://). Se recuerda porque al navegar se pierden el ?app=1 y el referrer.
  var desdeApp = /[?&]app=1(&|$)/.test(location.search) || String(document.referrer).indexOf('android-app://') === 0;
  try { if (desdeApp) sessionStorage.setItem('brEnApp', '1'); else desdeApp = sessionStorage.getItem('brEnApp') === '1'; } catch (e) {}
  var instalada = desdeApp || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  var esTelefono = esAndroidTel || esIPhone;
  if (!esTelefono && !instalada) return;

  // El manifest se agrega aquí (no en el HTML) para que Chrome de computadora no ofrezca instalar
  if (!document.querySelector('link[rel="manifest"]')) {
    var l = document.createElement('link'); l.rel = 'manifest'; l.href = '/manifest.webmanifest';
    document.head.appendChild(l);
  }
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }
  if (instalada) return;

  var CLAVE = 'pwaAvisoOcultoHasta';
  function oculto() { try { return Date.now() < Number(localStorage.getItem(CLAVE) || 0); } catch (e) { return false; } }
  function ocultar(dias) { try { localStorage.setItem(CLAVE, String(Date.now() + dias * 864e5)); } catch (e) {} }

  function tarjeta(titulo, htmlTexto, textoBoton, alInstalar) {
    if (document.getElementById('pwaAviso')) return;
    var d = document.createElement('div');
    d.id = 'pwaAviso';
    d.setAttribute('role', 'dialog');
    d.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));z-index:2147483000;' +
      'max-width:420px;margin:0 auto;background:#202c33;color:#e9edef;border:1px solid #2a3942;border-radius:14px;' +
      'box-shadow:0 8px 28px rgba(0,0,0,.45);padding:14px;display:flex;gap:12px;align-items:flex-start;' +
      'font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif';
    d.innerHTML = '<img src="/icons/icon-192.png" alt="" style="width:44px;height:44px;border-radius:10px;flex:none">' +
      '<div style="flex:1"><div id="pwaTitulo" style="font-weight:600;margin-bottom:2px">' + titulo + '</div>' +
      '<div id="pwaTexto" style="color:#aebac1">' + htmlTexto + '</div>' +
      '<div style="display:flex;gap:8px;margin-top:10px;justify-content:flex-end">' +
      '<button type="button" id="pwaAhoraNo" style="background:transparent;color:#aebac1;border:1px solid #3b4a54;border-radius:8px;padding:7px 12px;font-size:13px">Ahora no</button>' +
      (textoBoton ? '<button type="button" id="pwaInstalar" style="background:#00a884;color:#fff;border:0;border-radius:8px;padding:7px 14px;font-size:13px;font-weight:600">' + textoBoton + '</button>' : '') +
      '</div></div>';
    document.body.appendChild(d);
    document.getElementById('pwaAhoraNo').onclick = function () { ocultar(7); d.remove(); };
    if (textoBoton) document.getElementById('pwaInstalar').onclick = function () { alInstalar(d); };
  }

  // Android: se ofrece la app (APK) en lugar de la versión web instalable
  if (esAndroidTel) {
    // Que Chrome no muestre su propio aviso de "Instalar" de la versión web
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); });
    window.addEventListener('load', function () {
      if (oculto()) return;
      setTimeout(function () {
        tarjeta('Descarga la app BunnyRabbit', 'Ábrela desde su ícono, como cualquier app, sin buscar la página.', 'Descargar app', function (d) {
          var a = document.createElement('a');
          a.href = '/descargas/BunnyRabbit.apk'; a.download = 'BunnyRabbit.apk';
          document.body.appendChild(a); a.click(); a.remove();
          ocultar(3);
          // Siguiente paso: abrir el archivo e instalar
          document.getElementById('pwaTitulo').textContent = 'Descargando BunnyRabbit…';
          document.getElementById('pwaTexto').innerHTML = 'Al terminar, abre <b>BunnyRabbit.apk</b> y toca <b>Instalar</b>. Si Android lo pide, permite instalar apps de esta fuente. ' +
            '<a href="/descargar/" style="color:#25d366">Ver los pasos</a>';
          var b = document.getElementById('pwaInstalar'); if (b) b.remove();
          var n = document.getElementById('pwaAhoraNo'); n.textContent = 'Listo'; n.onclick = function () { d.remove(); };
        });
      }, 1500);
    });
  }

  // iPhone: Apple no deja mostrar un botón de instalar; se explica cómo hacerlo
  if (esIPhone) {
    window.addEventListener('load', function () {
      if (oculto()) return;
      setTimeout(function () {
        tarjeta('Instala la app BunnyRabbit', 'Toca <b>Compartir</b> <span style="display:inline-block;border:1px solid #8696a0;border-radius:4px;padding:0 4px;font-size:12px">⬆︎</span> abajo en Safari y luego <b>«Agregar a inicio»</b>.', '', null);
      }, 1500);
    });
  }
})();
