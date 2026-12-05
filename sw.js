// Billetera – service worker: guarda la app (iPhone y Mac) para que abra al instante y sin conexión.
// Los datos NO pasan por acá (van a Apps Script y quedan en el almacenamiento de la app).
// Estrategia: se abre SIEMPRE desde la copia guardada (sin esperar a la red) y, por detrás,
// se baja la versión de GitHub. Si cambió, queda guardada para la próxima apertura y se deja
// la marca "__version_nueva" para que la app ofrezca "Actualizar".
const CACHE = 'billetera-v12';
const ARCHIVOS = ['./', 'index.html', 'mac.html', 'candado.js', 'manifest.json', 'manifest-mac.json', 'icon-180.png', 'icon-512.png'];
const MARCA = '__version_nueva';
const VENCIDA = '__sesion_vencida'; // Cloudflare Access: la sesión venció (la app ofrece "Volver a entrar")

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    // Si falta bajar algún archivo (p. ej. venció el acceso), no se instala: sigue la versión anterior.
    .then(c => Promise.all(ARCHIVOS.map(a => c.add(new Request(a, { cache: 'reload' })))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('billetera-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const esTexto = url => !/\.(png|jpe?g|gif|webp|ico)$/i.test(url.pathname);

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // Apps Script y Google: directo a la red
  if (url.pathname.endsWith(MARCA) || url.pathname.endsWith(VENCIDA)) return;
  if (url.search && req.mode !== 'navigate') return; // pedidos con parámetros: nunca desde la copia
  if (req.mode === 'navigate' && url.searchParams.has('entrar')) return; // "Volver a entrar": directo a la red (login de Access)
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const guardada = await c.match(req, { ignoreSearch: true });
    const red = fetch(req, { cache: 'no-cache' }).then(async r => {
      // Acceso vencido: Cloudflare Access redirige al login (otro dominio). No se guarda nada;
      // se deja la marca para que la app ofrezca "Volver a entrar". Sin copia guardada, la
      // redirección pasa tal cual y aparece el login.
      const vencida = r && (r.type === 'opaqueredirect' || r.type === 'opaque' || r.status === 401 || r.status === 403 ||
        (r.redirected && new URL(r.url).origin !== location.origin));
      if (vencida && guardada) await c.put(VENCIDA, new Response('1')).catch(() => null);
      if (r && r.ok && !vencida) {
        await c.delete(VENCIDA).catch(() => null);
        if (guardada && esTexto(url)) {
          try {
            const [a, b] = await Promise.all([guardada.clone().text(), r.clone().text()]);
            if (a !== b) await c.put(MARCA, new Response(String(Date.now())));
          } catch (err) {}
        }
        if (!r.redirected) await c.put(req, r.clone()).catch(() => null); // Safari no abre copias redirigidas
      }
      return r;
    });
    if (guardada) {
      e.waitUntil(red.catch(() => null)); // se actualiza por detrás
      return guardada;
    }
    return red; // no hay copia: esperar a la red
  })());
});
