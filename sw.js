const CACHE_NAME = 'mi-salud-v10';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/badge-96.png',
  './js/utils.js',
  './js/storage.js',
  './js/app.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// Network-first so app updates arrive automatically when online, with offline cache fallback
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((cached) => cached || caches.match('./index.html')))
  );
});

// Cola de acciones hechas desde la notificacion (con la app cerrada). La pagina la vacia
// al abrirse (drainSwActions en app.js) y registra la toma o el aplazamiento.
const QUEUE_DB = 'mi_salud_sw_queue';

function openQueueDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(QUEUE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('actions', { autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function queueAction(item) {
  const db = await openQueueDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('actions', 'readwrite');
    tx.objectStore('actions').add(item);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

// Push enviado por el servidor de recordatorios (push-server/): llega aunque la app este cerrada
self.addEventListener('push', (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  } catch {
    p = { body: event.data ? event.data.text() : '' };
  }
  const options = {
    body: p.body || '',
    icon: './icons/icon-192.png',
    badge: './icons/badge-96.png',
    tag: p.tag || 'mi-salud',
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200, 100, 200],
    data: p.data || {}
  };
  if (Array.isArray(p.actions)) options.actions = p.actions;
  event.waitUntil(self.registration.showNotification(p.title || 'Mi Salud', options));
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};
  const action = event.action || 'open';
  event.notification.close();

  event.waitUntil(
    (async () => {
      const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });

      // "Ya me la tome" / "En 10 min": se resuelven sin abrir la app
      if ((action === 'take' || action === 'snooze') && data.medId) {
        try {
          await queueAction({ action, medId: data.medId, dateISO: data.dateISO, timeHM: data.timeHM, at: Date.now() });
        } catch {
          // Sin IndexedDB: la pagina abierta igual recibe el mensaje
        }
        if (data.ackUrl && data.subId && data.key) {
          try {
            await fetch(data.ackUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ subId: data.subId, key: data.key, action, minutes: 10 })
            });
          } catch {
            // Sin red: el servidor seguira recordando hasta que la app sincronice
          }
        }
        for (const client of clientList) client.postMessage({ type: 'NOTIFICATION_ACTION', action, data });
        return;
      }

      for (const client of clientList) {
        if ('focus' in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow('./index.html');
    })()
  );
});
