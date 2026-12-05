/* Billetera – candado del dispositivo (iPhone y Mac). Archivo NUEVO: "candado.js".
 *
 * Qué hace:
 *  - Pide un PIN de 6 números (o Face ID / Touch ID) para abrir la app.
 *  - Todo lo que la app guarda en el dispositivo (URL de Apps Script, clave, datos
 *    descargados y cambios sin conexión) queda CIFRADO con AES-256. La llave se
 *    desbloquea con el PIN (PBKDF2, 600.000 vueltas) o con Face ID (WebAuthn PRF).
 *    Sin el PIN o tu cara, lo guardado es ilegible.
 *  - Se vuelve a bloquear solo cuando la app estuvo un rato en segundo plano.
 *  - 10 PIN equivocados seguidos borran todo lo guardado en el dispositivo
 *    (la planilla no se toca: se vuelve a configurar URL y clave y listo).
 *
 * Cómo se usa en la página:
 *  - El código de la app va en <script type="text/plain" id="app-js">. Se ejecuta
 *    recién cuando se desbloquea, y usa ALM.getItem/ALM.setItem en vez de localStorage.
 *  - Candado.iniciar({app:'billetera', prefijo:'billetera_', minutos:3, nombre:'iPhone'})
 */
(function () {
  'use strict';
  const ITER = 600000;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64 = buf => { const a = new Uint8Array(buf); let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = s => { const t = atob(s), a = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) a[i] = t.charCodeAt(i); return a; };
  const bytes = x => typeof x === 'string' ? unb64(x) : new Uint8Array(x); // lo viejo está en base64; lo nuevo, binario
  const azar = n => crypto.getRandomValues(new Uint8Array(n));

  let O = null;          // opciones
  let CFG = null;        // {v,salt,pin:{iv,ct},bio:{id,salt,iv,ct}|null,fallos,espera}
  let LLAVE = null;      // CryptoKey AES-GCM (solo en memoria mientras está abierta)
  let MAPA = {};         // lo que la app guarda (en memoria)
  let sucio = false, guardT = 0, oculto = 0, corriendo = false;

  /* ---------- IndexedDB (un almacén chico: clave -> valor) ---------- */
  // Una sola conexión. Safari (iPhone) a veces no responde la primera vez que se abre la base
  // en un sitio nuevo: si en 2,5 s no contesta, se reintenta (hasta 4 veces) en vez de quedar colgado.
  let DB = null;
  function abrirDb() {
    return new Promise((ok, mal) => {
      let listo = false;
      const r = indexedDB.open('billetera-candado', 1);
      const t = setTimeout(() => { if (!listo) { listo = true; mal(new Error('timeout')); } }, 2500);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => {
        const db = r.result;
        if (listo) { try { db.close(); } catch (e) {} return; }
        listo = true; clearTimeout(t);
        db.onversionchange = () => { try { db.close(); } catch (e) {} DB = null; };
        db.onclose = () => { DB = null; };
        ok(db);
      };
      r.onerror = () => { if (!listo) { listo = true; clearTimeout(t); mal(r.error); } };
      r.onblocked = () => {};
    });
  }
  async function idb() {
    if (DB) return DB;
    let err;
    for (let i = 0; i < 4; i++) {
      try { DB = await abrirDb(); return DB; }
      catch (e) { err = e; try { if (indexedDB.databases) await indexedDB.databases(); } catch (x) {} await new Promise(r => setTimeout(r, 300)); }
    }
    throw new Error('El iPhone no deja guardar datos en este momento. Cerrá Safari del todo y volvé a abrir la app (si estás en una pestaña privada, usá una normal).');
  }
  // Si la conexión guardada se cerró (Safari la corta al pasar a segundo plano), se abre otra y se reintenta.
  async function conDb(fn) { try { return await fn(await idb()); } catch (e) { if (e && e.name === 'InvalidStateError') { DB = null; return fn(await idb()); } throw e; } }
  function leer(k) { return conDb(db => new Promise((ok, mal) => { const t = db.transaction('kv').objectStore('kv').get(k); t.onsuccess = () => ok(t.result); t.onerror = () => mal(t.error); })); }
  function escribir(k, v) { return conDb(db => new Promise((ok, mal) => { const tx = db.transaction('kv', 'readwrite'); v === undefined ? tx.objectStore('kv').delete(k) : tx.objectStore('kv').put(v, k); tx.oncomplete = () => ok(); tx.onerror = () => mal(tx.error); tx.onabort = () => mal(tx.error || new Error('abort')); })); }
  const kCfg = () => 'cfg_' + O.app, kDat = () => 'datos_' + O.app, kGrande = () => 'datosg_' + O.app;
  // Lo pesado (la copia de las pantallas, "<prefijo>datos") va aparte: si tarda o falla, la app abre igual
  // (con la URL y la clave) y lo vuelve a bajar de la planilla.
  const esGrande = k => /_datos$/.test(k);

  /* ---------- Cifrado ---------- */
  async function aesDe(raw) { return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']); }
  async function cifrar(key, bytes) { const iv = azar(12); const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes); return { iv: b64(iv), ct: b64(ct) }; }
  async function descifrar(key, o) { return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(o.iv) }, key, bytes(o.ct))); }
  async function cifrarBin(key, data) { const iv = azar(12); const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data); return { iv: b64(iv), ct }; }
  const conTope = (p, ms) => Promise.race([p, new Promise((_, mal) => setTimeout(() => mal(new Error('tope')), ms))]);
  async function llavePin(pin, salt) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unb64(salt), iterations: CFG.iter || ITER, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  /* ---------- Almacén que usa la app (sincrónico, en memoria; se guarda cifrado) ---------- */
  window.ALM = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(MAPA, k) ? MAPA[k] : null; },
    setItem(k, v) { MAPA[k] = String(v); programar(k); },
    removeItem(k) { delete MAPA[k]; programar(k); }
  };
  let grandeSucio = false;
  let sucioDesde = 0;
  function programar(k) {
    if (!sucio) sucioDesde = Date.now();
    sucio = true; if (k === undefined || esGrande(k)) grandeSucio = true;
    clearTimeout(guardT);
    // Se junta lo que llega seguido, pero nunca se posterga más de 5 s
    guardT = setTimeout(guardar, Math.max(0, Math.min(grandeSucio ? 1500 : 400, sucioDesde + 5000 - Date.now())));
  }
  async function guardar() {
    clearTimeout(guardT);
    if (!sucio || !LLAVE) return;
    const g = grandeSucio; sucio = false; grandeSucio = false;
    const chico = {}, grande = {};
    Object.keys(MAPA).forEach(k => { (esGrande(k) ? grande : chico)[k] = MAPA[k]; });
    try {
      await escribir(kDat(), await cifrarBin(LLAVE, enc.encode(JSON.stringify(chico))));
      if (g) await escribir(kGrande(), await cifrarBin(LLAVE, enc.encode(JSON.stringify(grande))));
    } catch (e) { sucio = true; grandeSucio = grandeSucio || g; }
  }


  /* ---------- Pantalla del candado ---------- */
  const CSS = `#cand{position:fixed;inset:0;z-index:50;background:#12161a;color:#eef3f5;display:flex;align-items:center;justify-content:center;font:16px/1.35 ui-rounded,-apple-system,"SF Pro Rounded","Segoe UI",sans-serif;padding:calc(env(safe-area-inset-top,0px) + 20px) 20px calc(env(safe-area-inset-bottom,0px) + 20px)}
#cand .b{width:100%;max-width:340px;text-align:center}
#cand img{width:64px;height:64px;border-radius:16px;margin-bottom:12px}
#cand h1{font-size:20px;font-weight:600;margin:0 0 6px}
#cand p{color:#8d99a1;font-size:14px;margin:0 0 18px;min-height:19px}
#cand p.mal{color:#ec7480}
#cand .pts{display:flex;justify-content:center;gap:14px;margin:0 0 24px}
#cand .pts i{width:14px;height:14px;border-radius:50%;border:1.5px solid #8d99a1}
#cand .pts i.on{background:#eef3f5;border-color:#eef3f5}
#cand .pad{display:grid;grid-template-columns:repeat(3,76px);gap:14px 22px;justify-content:center}
#cand .pad button{width:76px;height:76px;border-radius:50%;border:0;background:#222a30;color:#eef3f5;font:inherit;font-size:28px}
#cand .pad button:active{background:#3a4a56}
#cand .pad button.t{background:none;font-size:15px;color:#8d99a1}
#cand .bio{display:block;width:100%;margin:22px 0 0;border:0;border-radius:999px;padding:14px;background:#e9eef1;color:#12161a;font:inherit;font-weight:600}
#cand .lnk{border:0;background:none;color:#5db4fb;font:inherit;font-size:14px;margin-top:16px}
#cand.sacude .pts{animation:sac .35s}
@keyframes sac{20%,60%{transform:translateX(-10px)}40%,80%{transform:translateX(10px)}}`;

  function pantalla() {
    let el = document.getElementById('cand');
    if (!el) {
      const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
      el = document.createElement('div'); el.id = 'cand'; document.body.appendChild(el);
      document.addEventListener('keydown', e => {
        if (!document.getElementById('cand') || !PAD) return;
        if (/^[0-9]$/.test(e.key)) { PAD.tecla(e.key); e.preventDefault(); }
        else if (e.key === 'Backspace') { PAD.tecla('<'); e.preventDefault(); }
      });
    }
    return el;
  }
  function cerrarPantalla() { const el = document.getElementById('cand'); if (el) el.remove(); PAD = null; }

  // Teclado de PIN. alListo(pin) devuelve true si está bien, o un texto de error.
  let PAD = null;
  function pedirPin(titulo, sub, alListo, extra) {
    const el = pantalla();
    el.innerHTML = `<div class="b"><img src="icon-180.png" alt=""><h1>${titulo}</h1><p id="cSub">${sub || ''}</p><div class="pts">${'<i></i>'.repeat(6)}</div>
      <div class="pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button data-k="${n}">${n}</button>`).join('')}<button class="t" data-k="x">${extra && extra.cancelar ? 'Cancelar' : ''}</button><button data-k="0">0</button><button class="t" data-k="<">Borrar</button></div>
      ${extra && extra.bio ? '<button class="bio" id="cBio">Abrir con ' + bioNombre() + '</button>' : ''}
      ${extra && extra.olvide ? '<button class="lnk" id="cOlv">Olvidé el PIN</button>' : ''}</div>`;
    let pin = '', ocupado = false;
    const pts = () => el.querySelectorAll('.pts i').forEach((i, n) => i.classList.toggle('on', n < pin.length));
    const msg = (t, mal) => { const p = el.querySelector('#cSub'); p.textContent = t; p.className = mal ? 'mal' : ''; };
    PAD = {
      async tecla(k) {
        if (ocupado) return;
        if (k === 'x') { if (extra && extra.cancelar) extra.cancelar(); return; }
        if (k === '<') { pin = pin.slice(0, -1); pts(); return; }
        if (pin.length >= 6) return;
        pin += k; pts();
        if (pin.length === 6) {
          ocupado = true; msg('Un momento…');
          let r; try {
            r = await Promise.race([alListo(pin), new Promise(res => setTimeout(() => res('Tardó demasiado. Cerrá Safari del todo y volvé a abrir la app.'), 25000))]);
          } catch (e) { r = e.message || String(e); }
          ocupado = false;
          if (r !== true) { pin = ''; pts(); msg(r || 'PIN incorrecto', true); el.classList.remove('sacude'); void el.offsetWidth; el.classList.add('sacude'); }
        }
      }, msg
    };
    el.querySelectorAll('.pad button').forEach(b => b.addEventListener('click', () => PAD.tecla(b.dataset.k)));
    if (extra && extra.bio) el.querySelector('#cBio').addEventListener('click', extra.bio);
    if (extra && extra.olvide) el.querySelector('#cOlv').addEventListener('click', extra.olvide);
  }
  function aviso(titulo, texto, botones) {
    const el = pantalla(); PAD = null;
    el.innerHTML = `<div class="b"><img src="icon-180.png" alt=""><h1>${titulo}</h1><p>${texto}</p>${botones.map((b, i) => `<button class="${i ? 'lnk' : 'bio'}" data-i="${i}">${b[0]}</button>`).join('<br>')}</div>`;
    el.querySelectorAll('button[data-i]').forEach(b => b.addEventListener('click', () => botones[+b.dataset.i][1]()));
  }
  const bioNombre = () => /Mac/.test(navigator.platform) && !('ontouchend' in document) ? 'Touch ID' : 'Face ID';

  /* ---------- Face ID / Touch ID (WebAuthn con PRF) ---------- */
  async function bioDisponible() {
    try { return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); } catch (e) { return false; }
  }
  async function bioPrf(id, salt) {
    const a = await navigator.credentials.get({ publicKey: {
      challenge: azar(32), allowCredentials: [{ type: 'public-key', id: unb64(id) }], userVerification: 'required', timeout: 60000,
      extensions: { prf: { eval: { first: unb64(salt) } } } } });
    const r = a.getClientExtensionResults().prf;
    if (!r || !r.results || !r.results.first) throw new Error('Este dispositivo no permite usar ' + bioNombre() + ' para cifrar. Seguí con el PIN.');
    return new Uint8Array(r.results.first);
  }
  let pendiente = null; // passkey creada pero sin el dato PRF todavía (hace falta otro toque)
  async function activarBio() {
    if (!LLAVE) throw new Error('Primero desbloqueá la app');
    if (pendiente) { const pd = pendiente; const out = await bioPrf(pd.id, pd.salt); pendiente = null; return envolverBio(pd.id, pd.salt, out); }
    const salt = b64(azar(32));
    const cred = await navigator.credentials.create({ publicKey: {
      rp: { name: 'Billetera' }, user: { id: azar(16), name: 'Billetera ' + (O.nombre || ''), displayName: 'Billetera ' + (O.nombre || '') },
      challenge: azar(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      timeout: 60000, extensions: { prf: { eval: { first: unb64(salt) } } } } });
    const id = b64(cred.rawId);
    const r = cred.getClientExtensionResults().prf || {};
    let out = r.results && r.results.first ? new Uint8Array(r.results.first) : null;
    if (!out) {
      if (r.enabled === false) throw new Error('Este dispositivo no permite usar ' + bioNombre() + ' para cifrar (hace falta iOS 18 / macOS 15 o más nuevo). Seguí con el PIN.');
      // Algunos equipos lo dan recién al usarla. Safari puede pedir otro toque para eso.
      try { out = await bioPrf(id, salt); }
      catch (e) { pendiente = { id, salt }; throw new Error('Listo el primer paso. Tocá de nuevo "Usar ' + bioNombre() + '" para terminar.'); }
    }
    return envolverBio(id, salt, out);
  }
  async function envolverBio(id, salt, out) {
    const raw = await crypto.subtle.exportKey('raw', LLAVE);
    CFG.bio = Object.assign({ id, salt }, await cifrar(await aesDe(out), raw));
    await escribir(kCfg(), CFG);
  }
  async function abrirBio() {
    const out = await bioPrf(CFG.bio.id, CFG.bio.salt);
    const raw = await descifrar(await aesDe(out), CFG.bio);
    await abrirCon(raw);
  }

  /* ---------- Abrir / crear ---------- */
  async function abrirCon(raw) {
    LLAVE = await crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
    // Lo chico (URL, clave, ajustes) es imprescindible; lo grande es una copia que se puede volver a bajar.
    let d = null;
    try { d = await conTope(leer(kDat()), 15000); } catch (e) { d = null; }
    try { MAPA = d ? JSON.parse(dec.decode(await descifrar(LLAVE, d))) : {}; } catch (e) { MAPA = {}; }
    const viejo = Object.keys(MAPA).some(esGrande); // formato anterior: todo junto
    if (!viejo) {
      try {
        const g = await conTope(leer(kGrande()), 8000);
        if (g) Object.assign(MAPA, JSON.parse(dec.decode(await conTope(descifrar(LLAVE, g), 8000))));
      } catch (e) { /* sin copia: la app la vuelve a bajar */ }
    } else { sucio = true; grandeSucio = true; setTimeout(guardar, 3000); } // pasar al formato nuevo
    if (CFG.fallos || CFG.espera) { CFG.fallos = 0; CFG.espera = 0; await escribir(kCfg(), CFG); }
    arrancar();
  }
  async function probarPin(pin) {
    const ahora = Date.now();
    if (CFG.espera && ahora < CFG.espera) return `Esperá ${Math.ceil((CFG.espera - ahora) / 1000)} segundos`;
    try {
      const raw = await descifrar(await llavePin(pin, CFG.salt), CFG.pin);
      await abrirCon(raw);
      return true;
    } catch (e) {
      if (LLAVE) throw e; // el PIN estaba bien y falló otra cosa
      CFG.fallos = (CFG.fallos || 0) + 1;
      if (CFG.fallos >= 10) { await borrarTodo(); location.reload(); return 'Se borraron los datos'; }
      if (CFG.fallos >= 5) CFG.espera = ahora + 30000 * (CFG.fallos - 4);
      await escribir(kCfg(), CFG);
      const quedan = 10 - CFG.fallos;
      return quedan <= 5 ? `PIN incorrecto. Con ${quedan} ${quedan === 1 ? 'error más' : 'errores más'} se borra lo guardado en este dispositivo` : 'PIN incorrecto';
    }
  }
  async function borrarTodo() {
    await escribir(kCfg()); await escribir(kDat()); await escribir(kGrande());
    try { Object.keys(localStorage).forEach(k => { if (k.indexOf(O.prefijo) === 0) localStorage.removeItem(k); }); } catch (e) {}
    LLAVE = null; MAPA = {}; CFG = null;
  }
  function crearPin(alTerminar, cancelar) {
    pedirPin('Elegí un PIN', 'Seis números para abrir la app. Protege la clave y los datos guardados en este ' + (O.nombre || 'dispositivo') + '.', async p1 => {
      if (/^(\d)\1{5}$/.test(p1) || '0123456789'.includes(p1) || '9876543210'.includes(p1)) return 'Muy fácil de adivinar. Probá otro';
      pedirPin('Repetí el PIN', '', async p2 => {
        if (p2 !== p1) { crearPin(alTerminar, cancelar); setTimeout(() => PAD && PAD.msg('No coinciden. Empezá de nuevo', true), 0); return true; }
        await guardarPin(p1); alTerminar(); return true;
      }, { cancelar });
      return true;
    }, { cancelar });
  }
  async function guardarPin(pin) {
    const nuevo = !LLAVE;
    if (nuevo) LLAVE = await crypto.subtle.importKey('raw', azar(32), 'AES-GCM', true, ['encrypt', 'decrypt']);
    CFG = Object.assign(CFG || {}, { v: 1, iter: ITER, salt: b64(azar(16)), fallos: 0, espera: 0 });
    CFG.pin = await cifrar(await llavePin(pin, CFG.salt), await crypto.subtle.exportKey('raw', LLAVE));
    if (nuevo) {
      // Lo que estaba guardado sin cifrar (versión anterior) pasa al almacén cifrado y se borra
      MAPA = {};
      try { Object.keys(localStorage).forEach(k => { if (k.indexOf(O.prefijo) === 0) { MAPA[k] = localStorage.getItem(k); } }); } catch (e) {}
      sucio = true; await guardar();
      try { Object.keys(MAPA).forEach(k => localStorage.removeItem(k)); } catch (e) {}
    }
    await escribir(kCfg(), CFG);
  }

  function arrancar() {
    cerrarPantalla();
    if (corriendo) return;
    corriendo = true;
    const src = document.getElementById('app-js');
    const s = document.createElement('script'); s.textContent = src.textContent; document.body.appendChild(s);
  }
  // Face ID / Touch ID: se lanza solo al abrir o al volver a la app. Si no reconoce o se cancela,
  // queda el teclado del PIN (y el botón para reintentar Face ID).
  let bioEnCurso = false;
  async function intentarBio(auto) {
    if (bioEnCurso || LLAVE) return;
    bioEnCurso = true;
    try { await abrirBio(); }
    catch (e) {
      if (PAD) PAD.msg(e.name === 'NotAllowedError' ? (auto ? 'Ingresá tu PIN' : bioNombre() + ' no te reconoció. Ingresá tu PIN') : (e.message || 'Ingresá tu PIN'), !auto && e.name !== 'NotAllowedError');
    } finally { bioEnCurso = false; }
  }
  function bioAutomatico() {
    if (!CFG || !CFG.bio || LLAVE) return;
    if (document.visibilityState !== 'visible') { document.addEventListener('visibilitychange', bioAutomatico, { once: true }); return; }
    setTimeout(() => intentarBio(true), 350);
  }
  function pantallaBloqueo() {
    pedirPin('Billetera', CFG.espera > Date.now() ? 'Demasiados intentos. Esperá un poco.' : 'Ingresá tu PIN', probarPin, {
      bio: CFG.bio ? () => intentarBio(false) : null,
      olvide: () => aviso('¿Olvidaste el PIN?', 'Se borra lo guardado en este dispositivo: la URL, la clave y los datos descargados. La planilla no se toca. Después volvés a pegar la URL y la clave.', [
        ['Borrar y empezar de nuevo', async () => { await borrarTodo(); location.reload(); }], ['Volver', pantallaBloqueo]])
    });
  }

  /* ---------- Bloqueo automático ---------- */
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { oculto = Date.now(); guardar(); }
    else if (LLAVE && oculto && Date.now() - oculto > minutos() * 60000) bloquear();
  });
  window.addEventListener('pagehide', () => { guardar(); });
  const minutos = () => (CFG && CFG.minutos) || O.minutos || 3;
  async function bloquear() { await guardar(); location.reload(); } // recargar borra la llave y los datos de la memoria

  /* ---------- Público ---------- */
  window.Candado = {
    async iniciar(op) {
      O = op;
      if (!window.crypto || !crypto.subtle || !window.indexedDB) { aviso('No se puede abrir', 'Este navegador no permite guardar datos cifrados (¿modo privado?). Abrí la app desde Safari normal.', [['Reintentar', () => location.reload()]]); return; }
      try { CFG = await leer(kCfg()); } catch (e) { CFG = null; }
      if (CFG && CFG.pin) { pantallaBloqueo(); bioAutomatico(); return; }
      // Primera vez con candado
      crearPin(async () => {
        if (await bioDisponible()) aviso('¿Usar ' + bioNombre() + '?', 'Así abrís la app sin escribir el PIN. El PIN sigue sirviendo siempre.', [
          ['Usar ' + bioNombre(), async () => {
            try { await activarBio(); arrancar(); }
            catch (e) {
              if (pendiente) { const p = document.querySelector('#cand p'); if (p) p.textContent = e.message; return; }
              alertar(e); arrancar();
            } }], ['Ahora no', arrancar]]);
        else arrancar();
      });
    },
    hayBio: () => !!(CFG && CFG.bio),
    minutos: () => minutos(),
    async setMinutos(n) { CFG.minutos = Number(n) || 0; await escribir(kCfg(), CFG); },
    bioNombre,
    bioDisponible,
    async activarBio() { await activarBio(); },
    async desactivarBio() { CFG.bio = null; await escribir(kCfg(), CFG); },
    cambiarPin() { crearPin(() => { cerrarPantalla(); if (window.toast) window.toast('PIN cambiado'); }, cerrarPantalla); },
    bloquear,
    async borrarTodo() { await borrarTodo(); location.reload(); },
    guardar
  };
  function alertar(e) { try { console.warn(e); } catch (x) {} }
})();
