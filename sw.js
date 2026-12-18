self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { title: "Повітряна тривога", body: event.data ? event.data.text() : "" };
  }

  const title = data.title || "Повітряна тривога";
  const body = data.body || "Оновлення статусу";
  const tag = data.tag || `alert-${Date.now()}`;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: true,
      requireInteraction: true,
      data: {
        url: data.url || "./",
        region: data.region || "",
        kind: data.kind || "alert",
      },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const payload = event.notification.data || {};
  const targetUrl = payload.url || "./";

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ("focus" in client) {
          client.postMessage({ type: "SPEAK_ALERT", payload });
          return client.focus();
        }
      }
      return clients.openWindow(targetUrl);
    })
  );
});
