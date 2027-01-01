const q = new URL(location.href).searchParams;
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("push", e => e.waitUntil(
  fetch(q.get("relay") + "/push/what?id=" + q.get("id")).then(r => r.json())
    .catch(() => ({ title: "Pocket Chat", body: "Something new arrived." }))
    .then(n => self.registration.showNotification(n.title, { body: n.body, icon: "icon.svg", tag: n.call ? "call" : "message",
      renotify: true, requireInteraction: !!n.call, vibrate: n.call ? [900, 300, 900, 300, 900] : [200] }))));
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: "window" }).then(w => w.length ? w[0].focus() : clients.openWindow("./")));
});
