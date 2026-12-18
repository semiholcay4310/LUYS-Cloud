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

  function calendarPanel() {
    const tk = 'Europe/Istanbul';
    const dateKey = new Intl.DateTimeFormat('en-CA', {timeZone: tk, year: 'numeric', month: '2-digit', day: '2-digit'});
    const keyFor = (date) => {
      const parts = Object.fromEntries(dateKey.formatToParts(date).map(p => [p.type, p.value]));
      return parts.year + '-' + parts.month + '-' + parts.day;
    };
    const monthFormat = new Intl.DateTimeFormat('tr-TR', {timeZone: tk, year: 'numeric', month: 'long'});
    const dayFormat = new Intl.DateTimeFormat('tr-TR', {timeZone: tk, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'});
    const timeFormat = new Intl.DateTimeFormat('tr-TR', {timeZone: tk, hour: '2-digit', minute: '2-digit', second: '2-digit'});
    const prettyPush = {sent:'Bildirim hizmetine gönderildi', failed:'Bildirim gönderilemedi', off:'Telefon bildirimi kapalıydı', pending:'Gönderim sonucu henüz bilinmiyor', legacy:'Önceki sürümden aktarılan açılış'};
    const el = document.createElement('details'); el.style.marginTop = '14px';
    const summary = document.createElement('summary'); summary.textContent = 'Açılış geçmişi';
    const note = document.createElement('p');
    note.className = 'small';
    note.textContent = 'Kayıtlar görüntüleme hesabına aittir. Hesabı kimin açtığını göstermez. Telefon bildirimi kapalı olsa da geçmiş saklanır.';
    const nav = document.createElement('div'); nav.className = 'inline';
    const current = document.createElement('strong');
    const prev = button('‹', () => shift(-1)); prev.setAttribute('aria-label', 'Önceki ay');
    const next = button('›', () => shift(1)); next.setAttribute('aria-label', 'Sonraki ay');
    nav.append(prev, current, next);
    const grid = document.createElement('div');
    Object.assign(grid.style, {display:'grid', gridTemplateColumns:'repeat(7,minmax(0,1fr))', gap:'4px', marginTop:'8px'});
    const list = document.createElement('div'); list.setAttribute('aria-live','polite');
    el.append(summary, note, nav, grid, list);
    let month = keyFor(new Date()).slice(0, 7);
    let selected;
    let version = 0;
    const stamp = (year, index, day=1) => new Date(Date.UTC(year, index, day, 9));
    function shift(offset) {
      const [y,m] = month.split('-').map(Number);
      month = keyFor(stamp(y, m-1+offset)).slice(0, 7);
      selected = undefined;
      load();
    }
    async function load() {
      const run = ++version;
      const [y,m] = month.split('-').map(Number), first = stamp(y, m-1);
      current.textContent = monthFormat.format(first);
      next.disabled = month >= keyFor(new Date()).slice(0, 7);
      prev.disabled = month <= '2000-01';
      grid.replaceChildren(); list.textContent = 'Geçmiş yükleniyor…';
      try {
        const {entries} = await call(api + '/history?month=' + encodeURIComponent(month));
        if (run !== version) return;
        const byDay = new Map();
        for (const entry of entries) {
          const key = keyFor(new Date(entry.at * 1000));
          if (!byDay.has(key)) byDay.set(key, []);
          byDay.get(key).push(entry);
        }
        selected ??= byDay.keys().next().value;
        const labels = ['Pt','Sa','Ça','Pe','Cu','Ct','Pa'];
        for (const name of labels) {
          const item = document.createElement('b'); item.textContent = name; item.style.textAlign = 'center'; grid.append(item);
        }
        for (let i=0;i<(first.getUTCDay()+6)%7;i++) grid.append(document.createElement('span'));
        const dates = [];
        const total = new Date(Date.UTC(y,m,0)).getUTCDate();
        for (let d=1;d<=total;d++) {
          const date = stamp(y,m-1,d), key = keyFor(date), count = byDay.get(key)?.length ?? 0;
          const item = button(String(d), () => { selected=key; showDay(); });
          const badge = document.createElement('small');
          badge.textContent = count ? String(count) : '\u00a0';
          badge.style.display = 'block'; badge.style.fontSize = '10px';
          item.append(badge);
          item.style.padding = '6px 1px';
          item.setAttribute('aria-label', dayFormat.format(date) + ', ' + count + ' açılış');
          dates.push({key,date,item}); grid.append(item);
        }
        function showDay() {
          const day = dates.find(d=>d.key===selected);
          for (const cell of dates) {
            cell.item.classList.toggle('alt',cell.key!==selected);
            cell.item.setAttribute('aria-pressed', String(cell.key===selected));
          }
          list.replaceChildren();
          const title = document.createElement('p');
          title.textContent = day ? dayFormat.format(day.date) : 'Bu ay kayıtlı açılış yok.';
          list.append(title);
          if (!day) return;
          const logs = byDay.get(selected);
          if (!logs?.length) { const p=document.createElement('p'); p.textContent='Bu gün kayıtlı açılış yok.'; list.append(p); return; }
          const lines = document.createElement('ul');
          for (const log of logs) {
            const item = document.createElement('li');
            item.textContent = timeFormat.format(new Date(log.at*1000)) + ' · ' + (prettyPush[log.push] ?? 'Görüntüleme hesabı açıldı');
            lines.append(item);
          }
          list.append(lines);
        }
        showDay();
      } catch (_) {
        if (run === version) list.textContent = 'Geçmiş yüklenemedi. Kapatıp tekrar aç.';
      }
    }
    el.addEventListener('toggle', () => { if (el.open) load(); });
    return el;
  }

  function adminPanel() {
    const card = document.createElement('details');
    card.className = 'card';
    const label = document.createElement('summary');
    label.textContent = 'Telefon bildirimleri';
    const status = document.createElement('p');
    status.setAttribute('aria-live', 'polite');
    const actions = document.createElement('div');
    actions.className = 'inline';
    const history = calendarPanel();
    card.append(label, status, actions, history);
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
