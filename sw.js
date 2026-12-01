// Billetera – service worker: guarda la app (iPhone y Mac) para que abra sin conexión.
// Los datos NO pasan por acá (van a Apps Script y quedan en el almacenamiento de la app).
// Estrategia: primero la red (con 2,5 s de espera máxima) y si no hay, la copia guardada.
// Así, cuando subís una versión nueva a GitHub, se ve en la próxima apertura con red.
const CACHE = 'billetera-v9';
const ARCHIVOS = ['./', 'index.html', 'mac.html', 'candado.js', 'manifest.json', 'manifest-mac.json', 'icon-180.png', 'icon-512.png'];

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

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // Apps Script y Google: directo a la red
  if (url.search && req.mode !== 'navigate') return; // pedidos con parámetros: nunca desde la copia
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const red = fetch(req, { cache: 'no-cache' }).then(r => {
      if (r && r.ok) c.put(req, r.clone()).catch(() => null);
      return r;
    });
    const espera = new Promise(res => setTimeout(res, 2500, null));
    try {
      const r = await Promise.race([red, espera]);
      if (r && r.ok) return r;
    } catch (err) {}
    const guardada = await c.match(req, { ignoreSearch: true });
    if (guardada) return guardada;
    return red; // no hay copia: esperar a la red igual
  })());
});
