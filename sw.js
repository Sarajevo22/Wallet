// Billetera – service worker: guarda la app (iPhone y Mac) para que abra al instante y sin conexión.
// Los datos NO pasan por acá (van a Apps Script y quedan en el almacenamiento de la app).
// Estrategia: se abre SIEMPRE desde la copia guardada (sin esperar a la red) y, por detrás,
// se baja la versión de GitHub. Si cambió, queda guardada para la próxima apertura y se deja
// la marca "__version_nueva" para que la app ofrezca "Actualizar".
const CACHE = 'billetera-v14';
const ARCHIVOS = ['./', 'index.html', 'mac.html', 'candado.js', 'manifest.json', 'manifest-mac.json', 'icon-180.png', 'icon-512.png'];
const MARCA = '__version_nueva';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => Promise.all(ARCHIVOS.map(a => c.add(new Request(a, { cache: 'reload' })).catch(() => null))))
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
  if (url.pathname.endsWith(MARCA)) return;
  if (url.search && req.mode !== 'navigate') return; // pedidos con parámetros: nunca desde la copia
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const guardada = await c.match(req, { ignoreSearch: true });
    const red = fetch(req, { cache: 'no-cache' }).then(async r => {
      if (r && r.ok) {
        if (guardada && esTexto(url)) {
          try {
            const [a, b] = await Promise.all([guardada.clone().text(), r.clone().text()]);
            if (a !== b) await c.put(MARCA, new Response(String(Date.now())));
          } catch (err) {}
        }
        await c.put(req, r.clone()).catch(() => null);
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
