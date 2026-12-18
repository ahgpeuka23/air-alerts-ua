self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {}
  const title = data.title || "Повітряна тривога";
  const body = data.body || "Оновлення статусу";
  const tag = data.tag || "alert-" + Date.now();
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: true,
      requireInteraction: true,
      data: { url: data.url || "./", region: data.region || "" }
    })
  );
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "./";
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
      for (const client of list) {
        if ("focus" in client) {
          client.postMessage({ type: "SPEAK_ALERT", payload: event.notification.data });
          return client.focus();
        }
      }
      return clients.openWindow(targetUrl);
    })
  );
});
