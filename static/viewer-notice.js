(() => {
  const headers = {'X-LUYS-Notice': '1'};
  const api = '/api/owner-notices';
  const call = async (url, options = {}) => {
    const res = await fetch(url, {
      ...options, cache: 'no-store',
      headers: {...headers, ...options.headers}
    });
    if (!res.ok) throw Error(String(res.status));
    return res.json();
  };

  function trackOpen() {
    const nav = performance.getEntriesByType('navigation')[0];
    let nextOpen = nav?.type === 'navigate' && !new URLSearchParams(location.search).has('luys_reload');
    // The PWA splash replaces / with /?luys_ready=... even on a reload.
    // A short shared debounce on the server also filters that duplicate.
    const report = () => {
      if (document.visibilityState !== 'visible') return;
      const opening = nextOpen;
      nextOpen = false;
      fetch('/api/view-presence', {
        method: 'POST', keepalive: true,
        headers: {...headers, 'X-LUYS-Open': opening ? '1' : '0'}
      }).catch(() => { if (opening) nextOpen = true; });
    };
    report();
    document.addEventListener('visibilitychange', report);
    setInterval(report, 45_000);
  }

  const button = (label, handler) => {
    const el = document.createElement('button');
    el.type = 'button'; el.className = 'btn alt'; el.textContent = label;
    el.addEventListener('click', handler);
    return el;
  };

  function adminPanel() {
    const card = document.createElement('details');
    card.className = 'card';
    const label = document.createElement('summary');
    label.textContent = 'Telefon bildirimleri';
    const status = document.createElement('p');
    status.setAttribute('aria-live', 'polite');
    const actions = document.createElement('div');
    actions.className = 'inline';
    card.append(label, status, actions);
    const dashboard = document.getElementById('dash');
    if (!dashboard) return;
    dashboard.append(card);
    let config;
    const draw = async () => {
      config = await call(api);
      status.textContent = config.enabled ? 'Bir telefona gönderim açık.' : 'Telefon bildirimi kapalı.';
      if (config.lastOpen) status.textContent += ' Son açılış: ' + new Date(config.lastOpen * 1000).toLocaleString('tr-TR', {timeZone: 'Europe/Istanbul'});
      actions.replaceChildren(button('Bu telefonda aç', async () => {
        try {
          if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window))
            throw Error('unsupported');
          if (await Notification.requestPermission() !== 'granted') {
            status.textContent = 'İzin verilmedi. Chrome ve Android bildirim ayarlarını kontrol et.';
            return;
          }
          const registration = await navigator.serviceWorker.register('/sw.js', {scope: '/'});
          await registration.update().catch(() => {});
          const worker = await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => setTimeout(reject, 8000))]);
          const padded = config.key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(config.key.length / 4) * 4, '=');
          const key = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
          const saved = await worker.pushManager.getSubscription() ??
            await worker.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: key});
          await call(api, {
            method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(saved)
          });
          await draw();
        } catch (error) {
          status.textContent = error.message === 'unsupported' || error.message === '400'
            ? 'Bu bildirim seçeneği Android Chrome ile çalışır.' : 'Bildirim açılamadı. LÜYS’ü yeniden açıp tekrar dene.';
        }
      }));
      if (config.enabled) actions.append(
        button('Deneme bildirimi gönder', async () => {
          try {
            await call(api + '/test', {method: 'POST'});
            status.textContent = 'Deneme bildirimi gönderildi. Telefonunun bildirimlerini kontrol et.';
          } catch (_) { status.textContent = 'Deneme gönderilemedi. Bu telefonda bildirimi tekrar aç.'; }
        }),
        button('Bildirimleri kapat', async () => {
          try {
            await call(api, {method: 'DELETE'});
            await draw();
          } catch (_) { status.textContent = 'Bildirimler kapatılamadı. Tekrar dene.'; }
        })
      );
    };
    card.addEventListener('toggle', () => {
      if (card.open) draw().catch(() => { status.textContent = 'Bildirim ayarları şu anda yüklenemedi.'; });
    });
  }

  call('/api/me').then(user => {
    if (user.role === 'viewer') trackOpen();
    if (user.can_edit) adminPanel();
  }).catch(() => {});
})();
