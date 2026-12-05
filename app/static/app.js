(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  const STATE = {
    device:       { label: 'Connessa',           long: 'Connesso e autorizzato',                       cls: 'ok' },
    unauthorized: { label: 'Autorizza sulla TV', long: 'In attesa di autorizzazione sullo schermo TV', cls: 'wait' },
    offline:      { label: 'Offline',            long: 'Offline: la TV non risponde',                  cls: 'bad' },
    disconnected: { label: 'Non connessa',       long: 'Non connesso',                                 cls: 'bad' },
  };
  const HINT = {
    device: 'Tutto pronto: la TV è autorizzata e puoi usare il telecomando.',
    unauthorized: 'Guarda lo schermo della TV: spunta «Consenti sempre da questo computer» e premi OK. Se il badge resta giallo dopo l\'OK, invia di nuovo la richiesta.',
    offline: 'La TV non risponde. Controlla che sia accesa e collegata alla rete, poi invia di nuovo la richiesta.',
    disconnected: 'Nessuna connessione. Controlla l\'IP nel docker-compose e che il Debug ADB sia attivo, poi invia la richiesta.',
  };

  let cfg = { tvs: [], apps: [] };
  let status = {};
  let current = localStorage.getItem('tv');
  let wzStep = 1;

  // ---------- rete ----------
  async function api(path, body) {
    try {
      const r = await fetch(path, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), keepalive: true,
      });
      const j = await r.json().catch(() => ({}));
      j._status = r.status;
      return j;
    } catch {
      return { ok: false, state: 'disconnected', error: 'Server non raggiungibile', _status: 0 };
    }
  }

  // ---------- feedback ----------
  let toastT, lastToast = 0;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg; el.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2600);
  }
  const buzz = () => { if (navigator.vibrate) navigator.vibrate(10); };

  // ---------- comandi ----------
  async function fire(path, body) {
    if (!current) { toast('Nessuna Fire TV configurata'); return; }
    const r = await api(`/api/tv/${current}/${path}`, body);
    if (r.ok === false && Date.now() - lastToast > 3000) {
      lastToast = Date.now();
      if (r.state && r.state !== 'device') {
        status[current] = { state: r.state }; renderStatus();
        toast(r.state === 'unauthorized' ? 'Autorizza la connessione sulla TV' : 'TV non connessa: apri la guida (?)');
      } else toast(r.error || 'Comando non inviato');
    }
    return r;
  }
  const sendKey = key => fire('key', { key });

  // ---------- stato ----------
  function renderStatus() {
    const st = (status[current] || {}).state || 'disconnected';
    const m = STATE[st] || STATE.disconnected;
    $('#dot').className = 'dot ' + m.cls;
    $('#stLabel').textContent = m.label;
    const b = $('#wzBadge'); b.className = 'badge ' + m.cls; b.textContent = m.long;
    $('#wzHint').textContent = HINT[st] || '';
    $('#wzRetry').classList.toggle('hidden', st === 'device');
    $('#wzDone').classList.toggle('hidden', st !== 'device');
  }
  async function poll() {
    const s = await api('/api/status');
    if (s._status === 200) { delete s._status; status = s; renderStatus(); }
    return status;
  }
  async function connect(reset = true) {
    if (!current) return {};
    const btn = $('#reconnect'); btn.classList.add('spin');
    const r = await api(`/api/tv/${current}/connect`, { reset });
    btn.classList.remove('spin');
    await poll();
    return r;
  }

  // ---------- selezione TV ----------
  function renderTvs() {
    const opts = cfg.tvs.length
      ? cfg.tvs.map(t => `<option value="${t.id}">${t.name}</option>`).join('')
      : '<option value="">Nessuna TV configurata</option>';
    $('#tvSelect').innerHTML = opts; $('#wzTv').innerHTML = opts;
    if (!cfg.tvs.some(t => t.id === current)) current = cfg.tvs[0] ? cfg.tvs[0].id : null;
    setCurrent(current);
  }
  function setCurrent(id) {
    current = id;
    if (id) localStorage.setItem('tv', id);
    $('#tvSelect').value = id || ''; $('#wzTv').value = id || '';
    renderStatus();
  }
  $('#tvSelect').addEventListener('change', e => setCurrent(e.target.value));
  $('#wzTv').addEventListener('change', e => setCurrent(e.target.value));
  $('#reconnect').addEventListener('click', async () => {
    const r = await connect(true);
    const st = (status[current] || {}).state;
    toast(st === 'device' ? 'Connessa' : st === 'unauthorized' ? 'Autorizza la connessione sulla TV' : (r.output || 'Non connessa'));
  });

  // ---------- app ----------
  function renderApps() {
    $('#apps').innerHTML = cfg.apps.map(a =>
      `<button class="appbtn" data-app="${a.id}" aria-label="${a.name}"><i style="background:${a.color || '#444'}">${a.label || a.name[0]}</i><span>${a.name}</span></button>`
    ).join('');
  }
  $('#apps').addEventListener('click', e => {
    const b = e.target.closest('[data-app]'); if (!b) return;
    buzz(); fire('app', { id: b.dataset.app });
  });

  // ---------- pressione tasti (con ripetizione) ----------
  let holdT, holdI;
  function stopHold() {
    clearTimeout(holdT); clearInterval(holdI);
    $$('.press').forEach(el => el.classList.remove('press'));
  }
  document.addEventListener('pointerdown', e => {
    const el = e.target.closest('[data-key]'); if (!el) return;
    e.preventDefault(); stopHold();
    const key = el.dataset.key;
    const go = () => { buzz(); sendKey(key); };
    go(); el.classList.add('press');
    if (el.hasAttribute('data-repeat')) holdT = setTimeout(() => { holdI = setInterval(go, 140); }, 380);
  });
  ['pointerup', 'pointercancel', 'blur'].forEach(t => window.addEventListener(t, stopHold));
  document.addEventListener('contextmenu', e => { if (e.target.closest('[data-key],.appbtn')) e.preventDefault(); });

  // ---------- tastiera fisica ----------
  const MAP = { ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
                Enter: 'OK', Backspace: 'BACK', Escape: 'BACK', ' ': 'PLAY_PAUSE' };
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test((e.target.tagName || '')) ) return;
    if ($('#wizard').classList.contains('show') || document.querySelector('.sheet.open')) return;
    const key = MAP[e.key]; if (!key) return;
    e.preventDefault(); sendKey(key);
  });

  // ---------- sheet tastiera / tastierino ----------
  function closeSheets() {
    $$('.sheet').forEach(s => s.classList.remove('open'));
    $('#backdrop').classList.remove('show');
    $('#txt').blur();
  }
  function openSheet(id) {
    closeSheets();
    $(id).classList.add('open'); $('#backdrop').classList.add('show');
    if (id === '#sheetKbd') setTimeout(() => $('#txt').focus(), 120);
  }
  $('#kbdBtn').addEventListener('click', () => { buzz(); openSheet('#sheetKbd'); });
  $('#padBtn').addEventListener('click', () => { buzz(); openSheet('#sheetPad'); });
  $('#backdrop').addEventListener('click', closeSheets);
  $$('[data-close]').forEach(b => b.addEventListener('click', closeSheets));

  async function sendText() {
    const el = $('#txt'); const text = el.value;
    if (!text) return;
    buzz();
    const r = await fire('text', { text });
    if (r && r.ok) el.value = '';
    el.focus();
  }
  $('#sendTxt').addEventListener('click', sendText);
  $('#txt').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); sendText(); } });

  // ---------- guida ----------
  function goStep(n) {
    wzStep = Math.max(1, Math.min(4, n));
    $$('.step').forEach(s => s.classList.toggle('show', +s.dataset.step === wzStep));
    $('#wzDots').innerHTML = [1, 2, 3, 4].map(i => `<i class="${i <= wzStep ? 'on' : ''}"></i>`).join('');
    $('#wzPrev').classList.toggle('hidden', wzStep === 1);
    $('#wzNext').classList.toggle('hidden', wzStep === 4);
    if (wzStep === 4) $('#wzOut').textContent = '';
    renderStatus();
  }
  function openWizard(n = 1) { closeSheets(); $('#wizard').classList.add('show'); goStep(n); }
  function closeWizard() { $('#wizard').classList.remove('show'); }
  $('#helpBtn').addEventListener('click', () => openWizard(1));
  $('#wzClose').addEventListener('click', closeWizard);
  $('#wzDone').addEventListener('click', closeWizard);
  $('#wzPrev').addEventListener('click', () => goStep(wzStep - 1));
  $('#wzNext').addEventListener('click', () => goStep(wzStep + 1));
  async function wzSend() {
    $('#wzConnect').disabled = true; $('#wzRetry').disabled = true;
    goStep(4); $('#wzOut').textContent = 'Invio della richiesta...';
    const r = await connect(true);
    $('#wzOut').textContent = r.output ? `ADB: ${r.output}` : '';
    $('#wzConnect').disabled = false; $('#wzRetry').disabled = false;
  }
  $('#wzConnect').addEventListener('click', wzSend);
  $('#wzRetry').addEventListener('click', wzSend);

  // ---------- avvio ----------
  async function boot() {
    const c = await api('/api/config');
    if (c.tvs) cfg = c;
    renderTvs(); renderApps(); goStep(1);
    await poll();
    setInterval(poll, 2500);
    setInterval(() => { if ($('#wizard').classList.contains('show')) poll(); }, 1000);
    // La riconnessione automatica del server può servire qualche secondo: poi decidiamo se mostrare la guida.
    setTimeout(async () => {
      await poll();
      const anyOk = Object.values(status).some(s => s.state === 'device');
      if (!anyOk && !sessionStorage.getItem('wz')) {
        sessionStorage.setItem('wz', '1');
        openWizard(1);
      }
    }, 3500);
  }
  boot();
})();
