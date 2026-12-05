(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage non disponibile */ } },
  };
  const session = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* idem */ } },
  };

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
  const GROUPS = ['tools', 'keyboard', 'numpad', 'media', 'volume', 'sleep', 'apps'];

  let cfg = { tvs: [], apps: [] };
  let status = {};
  let current = store.get('tv');
  let haptic = store.get('haptic') !== '0';
  const asleep = {};
  let wzStep = 1;
  let dictOn = false, dictT = 0, dictComposing = false;
  let shotLive = false, shotBusy = false, shotUrl = null;

  const curTv = () => cfg.tvs.find(t => t.id === current) || null;
  const curState = () => (status[current] || {}).state || 'disconnected';

  // ---------- rete ----------
  async function api(path, body, method) {
    try {
      const opt = (body === undefined && !method) ? {} : {
        method: method || 'POST', headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), keepalive: true,
      };
      const r = await fetch(path, opt);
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
  const buzz = () => { if (haptic && navigator.vibrate) navigator.vibrate(10); };

  // ---------- comandi ----------
  async function fire(path, body) {
    if (!current) { toast('Nessuna Fire TV configurata'); return; }
    const r = await api(`/api/tv/${current}/${path}`, body);
    if (r.ok === false && Date.now() - lastToast > 3000) {
      lastToast = Date.now();
      if (r.state && r.state !== 'device') {
        status[current] = { ...(status[current] || {}), state: r.state }; renderHeader();
        toast(r.state === 'unauthorized' ? 'Autorizza la connessione sulla TV' : 'TV non connessa: apri la guida dal menu');
      } else toast(r.error || 'Comando non inviato');
    }
    return r;
  }
  const sendKey = key => fire('key', { key });

  // ---------- stato e intestazione ----------
  function renderHeader() {
    const t = curTv(), st = curState(), m = STATE[st] || STATE.disconnected;
    $('#tvTitle').textContent = t ? `${t.name} - ${t.ip}` : 'Nessuna Fire TV';
    $('#titleBtn').className = 'title ' + m.cls;
    $('#tvSub').textContent = st === 'device' ? '' : m.label;
    $('#sleepUse').setAttribute('href', asleep[current] ? '#i-sun' : '#i-moon');
    const b = $('#wzBadge'); b.className = 'badge ' + m.cls; b.textContent = m.long;
    $('#wzHint').textContent = HINT[st] || '';
    $('#wzRetry').classList.toggle('hidden', st === 'device');
    $('#wzDone').classList.toggle('hidden', st !== 'device');
    renderFastNote();
    if ($('#sheetTv').classList.contains('open')) renderTvList();
  }
  function applyHide() {
    const h = (curTv() || {}).hide || [];
    const app = $('#app');
    GROUPS.forEach(g => app.classList.toggle('hide-' + g, h.includes(g)));
    app.classList.toggle('no-ctrl', h.includes('media') && h.includes('volume'));
  }
  async function poll() {
    const s = await api('/api/status');
    if (s._status === 200) { delete s._status; status = s; renderHeader(); }
    return status;
  }
  async function connect(reset = true) {
    if (!current) return {};
    const r = await api(`/api/tv/${current}/connect`, { reset });
    await poll();
    return r;
  }

  // ---------- scelta TV ----------
  function setCurrent(id) {
    current = id;
    if (id) store.set('tv', id);
    $('#wzTv').value = id || '';
    applyHide(); renderHeader();
  }
  function renderTvs() {
    $('#wzTv').innerHTML = cfg.tvs.length
      ? cfg.tvs.map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')
      : '<option value="">Nessuna TV configurata</option>';
    if (!cfg.tvs.some(t => t.id === current)) current = cfg.tvs[0] ? cfg.tvs[0].id : null;
    setCurrent(current);
  }
  function renderTvList() {
    $('#tvList').innerHTML = cfg.tvs.map(t => {
      const m = STATE[(status[t.id] || {}).state || 'disconnected'];
      return `<button class="tvrow ${t.id === current ? 'sel' : ''}" data-tv="${esc(t.id)}"><i class="dot ${m.cls}"></i><span><b>${esc(t.name)}</b><small>${esc(t.ip)} · ${m.label}</small></span></button>`;
    }).join('') || '<p class="note">Nessuna Fire TV configurata. Imposta TV1_IP nel docker-compose.</p>';
  }
  $('#wzTv').addEventListener('change', e => setCurrent(e.target.value));
  $('#titleBtn').addEventListener('click', () => { renderTvList(); openSheet('#sheetTv'); });
  $('#tvList').addEventListener('click', e => {
    const r = e.target.closest('[data-tv]'); if (!r) return;
    setCurrent(r.dataset.tv); closeSheets();
  });
  async function reconnectNow() {
    toast('Connessione in corso...');
    await connect(true);
    const st = curState();
    toast(st === 'device' ? 'Connessa' : st === 'unauthorized' ? 'Autorizza la connessione sulla TV' : 'Non connessa');
  }
  $('#tvReconnect').addEventListener('click', () => { closeSheets(); reconnectNow(); });

  // ---------- standby ----------
  function toggleSleep() {
    buzz();
    const key = asleep[current] ? 'WAKEUP' : 'SLEEP';
    asleep[current] = !asleep[current];
    renderHeader(); sendKey(key);
  }
  $('#sleepBtn').addEventListener('click', toggleSleep);

  // ---------- menu ----------
  $('#moreBtn').addEventListener('click', () => openSheet('#sheetMenu'));
  $('#sheetMenu').addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const a = b.dataset.act;
    closeSheets();
    if (a === 'reconnect') reconnectNow();
    else if (a === 'help') openWizard(1);
    else if (a === 'options') openOptions();
    else if (a === 'apk') openApk();
    else if (a === 'shot') openShot();
    else if (a === 'apps') { renderManage(); openSheet('#sheetApps'); }
    else if (a === 'sleep') { asleep[current] = true; renderHeader(); sendKey('SLEEP'); }
    else if (a === 'wake') { asleep[current] = false; renderHeader(); sendKey('WAKEUP'); }
  });

  // ---------- opzioni ----------
  function renderFastNote() {
    const el = $('#fastNote'); if (!el) return;
    const s = status[current] || {}, t = curTv();
    if (t && t.fast === false) el.textContent = 'Disattivata: uso il metodo standard';
    else if (s.mode === 'fast') el.textContent = 'Attiva: i tasti arrivano subito';
    else if (s.state === 'device') el.textContent = 'Non disponibile su questa TV: uso il metodo standard';
    else el.textContent = 'Si attiva quando la TV è connessa';
  }
  function openOptions() {
    const t = curTv(); if (!t) { toast('Nessuna Fire TV configurata'); return; }
    $('#optTv').textContent = t.name;
    $$('[data-opt]').forEach(i => { i.checked = !(t.hide || []).includes(i.dataset.opt); });
    $('#optFast').checked = t.fast !== false;
    $('#optHaptic').checked = haptic;
    renderFastNote(); openSheet('#sheetOpt');
  }
  async function saveOptions() {
    const t = curTv(); if (!t) return;
    t.hide = $$('[data-opt]').filter(i => !i.checked).map(i => i.dataset.opt);
    t.fast = $('#optFast').checked;
    applyHide(); renderFastNote();
    const r = await api(`/api/tv/${t.id}/settings`, { hide: t.hide, fast: t.fast }, 'PUT');
    if (r.ok === false) toast(r.error || 'Salvataggio non riuscito');
    else setTimeout(poll, 2500);
  }
  $$('[data-opt], #optFast').forEach(i => i.addEventListener('change', saveOptions));
  $('#optHaptic').addEventListener('change', e => { haptic = e.target.checked; store.set('haptic', haptic ? '1' : '0'); buzz(); });

  // ---------- barra delle app ----------
  const tileInner = a => a.icon
    ? `<img class="${a.fit === 'cover' ? 'cover' : ''}" src="${esc(a.icon)}" alt="">`
    : `<span>${esc(a.name || 'Nome app')}</span>`;
  const tileHTML = a => `<button class="tile" data-app="${esc(a.id)}" style="background:${esc(a.color || '#3a3a3a')}" aria-label="${esc(a.name)}">${tileInner(a)}</button>`;
  function renderApps() { $('#appList').innerHTML = cfg.apps.map(tileHTML).join(''); }
  $('#appList').addEventListener('click', e => {
    const b = e.target.closest('[data-app]'); if (!b) return;
    buzz(); fire('app', { id: b.dataset.app });
    $('#tray').classList.remove('open'); $('#backdrop').classList.remove('show');
  });
  $('#trayHandle').addEventListener('click', () => {
    const open = $('#tray').classList.toggle('open');
    $('#backdrop').classList.toggle('show', open);
  });

  // ---------- gestione app ----------
  const stripIcon = list => list.map(({ icon, ...a }) => a);
  async function reloadApps() {
    const c = await api('/api/config');
    if (c.apps) { cfg.apps = c.apps; renderApps(); renderManage(); }
  }
  function renderManage() {
    $('#manageList').innerHTML = cfg.apps.map((a, i) =>
      `<div class="arow" data-id="${esc(a.id)}"><div class="tile" style="background:${esc(a.color || '#3a3a3a')}">${tileInner(a)}</div>
        <b>${esc(a.name)}</b>
        <button class="mini" data-mv="-1" aria-label="Sposta su" ${i === 0 ? 'disabled' : ''}>▲</button>
        <button class="mini" data-mv="1" aria-label="Sposta giù" ${i === cfg.apps.length - 1 ? 'disabled' : ''}>▼</button>
        <button class="chip" data-edit>Modifica</button></div>`).join('')
      || '<p class="note">Nessuna app. Aggiungine una.</p>';
  }
  $('#manageList').addEventListener('click', async e => {
    const row = e.target.closest('.arow'); if (!row) return;
    const id = row.dataset.id;
    if (e.target.closest('[data-edit]')) { openEdit(id); return; }
    const mv = e.target.closest('[data-mv]');
    if (mv) {
      const i = cfg.apps.findIndex(a => a.id === id), j = i + Number(mv.dataset.mv);
      if (j < 0 || j >= cfg.apps.length) return;
      [cfg.apps[i], cfg.apps[j]] = [cfg.apps[j], cfg.apps[i]];
      renderApps(); renderManage();
      const r = await api('/api/apps', stripIcon(cfg.apps), 'PUT');
      if (r.ok === false) toast(r.error || 'Salvataggio non riuscito');
    }
  });
  $('#addApp').addEventListener('click', () => openEdit(null));

  let ed = null, delArm = 0;
  function openEdit(id, preset = {}) {
    const a = cfg.apps.find(x => x.id === id);
    ed = a ? { ...a, isNew: false } : {
      id: 'app-' + Math.random().toString(36).slice(2, 8), name: preset.name || '', package: preset.package || '', color: '#3a3a3a', fit: 'contain', isNew: true,
    };
    ed.blob = null; ed.removeIcon = false;
    $('#edTitle').textContent = ed.isNew ? 'Nuova app' : ed.name;
    $('#edName').value = ed.name; $('#edPkg').value = ed.package; $('#edColor').value = ed.color || '#3a3a3a';
    $('#edFit').checked = ed.fit === 'cover';
    $('#edDelete').classList.toggle('hidden', ed.isNew);
    $('#edDelete').textContent = 'Elimina app'; delArm = 0;
    renderPreview(); loadPackages(); openSheet('#sheetEdit');
  }
  function renderPreview() {
    const url = ed.blob ? ed.blobUrl : (ed.removeIcon ? null : ed.icon);
    const p = $('#edPreview');
    p.style.background = $('#edColor').value;
    p.innerHTML = tileInner({ icon: url, name: $('#edName').value, fit: $('#edFit').checked ? 'cover' : 'contain' });
  }
  ['#edName', '#edColor', '#edFit'].forEach(s => $(s).addEventListener('input', () => ed && renderPreview()));
  async function loadPackages() {
    if (!current || curState() !== 'device') return;
    const r = await api(`/api/tv/${current}/packages`);
    if (r.packages) $('#pkgs').innerHTML = r.packages.map(p => `<option value="${esc(p)}">`).join('');
  }
  $('#edPick').addEventListener('click', () => $('#edFile').click());
  $('#edClear').addEventListener('click', () => { ed.blob = null; ed.removeIcon = true; renderPreview(); });
  $('#edFile').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const bmp = await createImageBitmap(f);
      const k = Math.min(1, 360 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      ed.blob = await new Promise(res => c.toBlob(res, 'image/png'));
      ed.blobUrl = URL.createObjectURL(ed.blob); ed.removeIcon = false;
      renderPreview();
    } catch { toast('Immagine non leggibile'); }
  });
  $('#edSave').addEventListener('click', async () => {
    const name = $('#edName').value.trim(), pkg = $('#edPkg').value.trim();
    if (!name || !/^[A-Za-z0-9_.]+$/.test(pkg)) { toast('Inserisci un nome e un pacchetto validi'); return; }
    const item = { id: ed.id, name, package: pkg, color: $('#edColor').value, fit: $('#edFit').checked ? 'cover' : 'contain' };
    const list = stripIcon(cfg.apps);
    const i = list.findIndex(a => a.id === ed.id);
    if (i >= 0) list[i] = { ...list[i], ...item }; else list.push(item);
    const r = await api('/api/apps', list, 'PUT');
    if (r.ok === false) { toast(r.error || 'Salvataggio non riuscito'); return; }
    try {
      if (ed.blob) await fetch(`/api/apps/${ed.id}/icon`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: ed.blob });
      else if (ed.removeIcon) await fetch(`/api/apps/${ed.id}/icon`, { method: 'DELETE' });
    } catch { toast('Immagine non salvata'); }
    await reloadApps(); openSheet('#sheetApps');
  });
  $('#edDelete').addEventListener('click', async () => {
    if (Date.now() - delArm > 3000) { delArm = Date.now(); $('#edDelete').textContent = 'Tocca ancora per eliminare'; return; }
    const list = stripIcon(cfg.apps).filter(a => a.id !== ed.id);
    const r = await api('/api/apps', list, 'PUT');
    if (r.ok === false) { toast(r.error || 'Salvataggio non riuscito'); return; }
    await reloadApps(); openSheet('#sheetApps');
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
  document.addEventListener('contextmenu', e => { if (e.target.closest('[data-key],.tile')) e.preventDefault(); });

  // ---------- tastiera fisica ----------
  const MAP = { ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
                Enter: 'OK', Backspace: 'BACK', Escape: 'BACK', ' ': 'PLAY_PAUSE' };
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(e.target.tagName || '')) return;
    if ($('#wizard').classList.contains('show') || $('.sheet.open')) return;
    const key = MAP[e.key]; if (!key) return;
    e.preventDefault(); sendKey(key);
  });

  // ---------- fogli ----------
  function closeSheets() {
    setShotLive(false); setDict(false);
    $$('.sheet').forEach(s => s.classList.remove('open'));
    $('#tray').classList.remove('open');
    $('#backdrop').classList.remove('show');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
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
    const el = $('#txt'); if (!el.value) return;
    buzz();
    const r = await fire('text', { text: el.value });
    if (r && r.ok) el.value = '';
    el.focus();
  }
  $('#sendTxt').addEventListener('click', sendText);
  $('#txt').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); sendText(); } });

  // ---------- dettatura ----------
  const DICT_HINT = 'Tocca il microfono della tastiera del telefono e parla: appena smetti, il testo parte da solo verso la TV.';
  function setDict(on) {
    dictOn = on; clearTimeout(dictT);
    $('#dictBtn').classList.toggle('on', on);
    $('#dictBtn').setAttribute('aria-pressed', on ? 'true' : 'false');
    $('#dictNote').classList.toggle('hidden', !on);
    if (on) $('#dictNote').textContent = DICT_HINT;
    $('#txt').placeholder = on ? 'Parla col microfono...' : 'Testo da inviare';
  }
  async function flushDict() {
    const el = $('#txt'), v = el.value;
    if (!dictOn || !v.trim()) return;
    if (dictComposing) { dictT = setTimeout(flushDict, 500); return; }
    const r = await fire('text', { text: v });
    if (r && r.ok) { if (el.value === v) el.value = ''; else el.value = el.value.slice(v.length); $('#dictNote').textContent = 'Inviato: ' + v.slice(0, 60); }
  }
  $('#dictBtn').addEventListener('click', () => { buzz(); setDict(!dictOn); $('#txt').focus(); });
  $('#txt').addEventListener('compositionstart', () => { dictComposing = true; });
  $('#txt').addEventListener('compositionend', () => { dictComposing = false; });
  $('#txt').addEventListener('input', () => {
    if (!dictOn) return;
    clearTimeout(dictT); dictT = setTimeout(flushDict, 1200);
  });

  // ---------- schermo della TV ----------
  function setShotLive(on) {
    shotLive = on;
    const b = $('#shotLiveBtn'); if (b) b.classList.toggle('on', on);
  }
  async function shoot() {
    if (shotBusy) return;
    shotBusy = true;
    const msg = $('#shotMsg'), img = $('#shotImg');
    try {
      const r = await fetch(`/api/tv/${current}/screenshot?t=${Date.now()}`);
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.state && j.state !== 'device' ? 'TV non connessa' : (j.error || 'Screenshot non riuscito'));
      }
      const url = URL.createObjectURL(await r.blob());
      if (shotUrl) URL.revokeObjectURL(shotUrl);
      shotUrl = url; img.src = url; img.hidden = false; msg.hidden = true;
      const s = $('#shotSave'); s.href = url; s.classList.remove('hidden');
      s.download = `schermo-${((curTv() || {}).name || 'tv').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.png`;
    } catch (e) {
      setShotLive(false);
      if (img.hidden) { msg.hidden = false; msg.textContent = e.message || 'Server non raggiungibile'; }
      else toast(e.message || 'Server non raggiungibile');
    } finally {
      shotBusy = false;
      if (shotLive && $('#sheetShot').classList.contains('open')) setTimeout(shoot, 400);
    }
  }
  function openShot() {
    const t = curTv(); if (!t) { toast('Nessuna Fire TV configurata'); return; }
    $('#shotTv').textContent = t.name;
    $('#shotImg').hidden = true; $('#shotMsg').hidden = false; $('#shotMsg').textContent = 'Cattura in corso...';
    $('#shotSave').classList.add('hidden');
    openSheet('#sheetShot'); shoot();
  }
  $('#shotRefresh').addEventListener('click', () => { buzz(); shoot(); });
  $('#shotLiveBtn').addEventListener('click', () => { buzz(); setShotLive(!shotLive); if (shotLive) shoot(); });

  // ---------- installazione APK ----------
  let apkMeta = { name: '', pkg: '' }, apkBusy = false;
  function apkShow(msg, { pct, busy, err } = {}) {
    $('#apkBox').classList.remove('hidden');
    $('#apkMsg').textContent = msg;
    const bar = $('.bar', $('#apkBox'));
    bar.classList.toggle('busy', !!busy); bar.classList.toggle('err', !!err);
    $('#apkBar').style.width = (pct == null ? (err ? 100 : 0) : pct) + '%';
  }
  function openApk() {
    const t = curTv(); if (!t) { toast('Nessuna Fire TV configurata'); return; }
    $('#apkTv').textContent = t.name;
    if (!apkBusy) { $('#apkBox').classList.add('hidden'); $('#apkAdd').classList.add('hidden'); }
    openSheet('#sheetApk');
  }
  function uploadApk(url, file, onProgress) {
    return new Promise(resolve => {
      const x = new XMLHttpRequest();
      x.open('POST', url);
      x.setRequestHeader('Content-Type', 'application/vnd.android.package-archive');
      x.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      x.onload = () => { let r = {}; try { r = JSON.parse(x.responseText); } catch { /* risposta non JSON */ } r._status = x.status; resolve(r); };
      x.onerror = () => resolve({ ok: false, error: 'Server non raggiungibile', _status: 0 });
      x.send(file);
    });
  }
  async function installApk(file) {
    if (apkBusy) return;
    const tvId = current, tvName = (curTv() || {}).name || 'TV';
    if (curState() !== 'device') { toast('Connetti prima la TV'); return; }
    apkBusy = true; $('#apkPick').disabled = true; $('#apkAdd').classList.add('hidden');
    $('#apkName').textContent = `${file.name} · ${(file.size / 1048576).toFixed(1)} MB`;
    apkMeta = { name: file.name.replace(/\.apk$/i, '').replace(/[-_.]+/g, ' ').trim().slice(0, 24), pkg: '' };
    apkShow('Caricamento: 0%', { pct: 0 });
    try {
      const r = await uploadApk(`/api/tv/${tvId}/install`, file, f => apkShow(`Caricamento: ${Math.round(f * 100)}%`, { pct: f * 100 }));
      if (r.ok === false || (r._status && r._status >= 400)) {
        apkShow(r.state && r.state !== 'device' ? 'TV non connessa' : (r.error || 'Caricamento non riuscito'), { err: true }); return;
      }
      apkShow(`Installazione su ${tvName}... può richiedere un minuto`, { busy: true });
      for (let i = 0; i < 400; i++) {
        await new Promise(res => setTimeout(res, 1000));
        const s = await api(`/api/tv/${tvId}/install`);
        if (s.state === 'done') {
          apkMeta.pkg = s.package || '';
          apkShow(s.package ? `Installata: ${s.package}` : 'Installata (era già presente: aggiornata)', { pct: 100 });
          buzz(); toast('App installata');
          if (s.package && !cfg.apps.some(a => a.package === s.package)) $('#apkAdd').classList.remove('hidden');
          return;
        }
        if (s.state === 'error') { apkShow(s.message || 'Installazione non riuscita', { err: true }); return; }
        if (s._status !== 200) { apkShow('Server non raggiungibile', { err: true }); return; }
      }
      apkShow('Timeout: controlla la TV', { err: true });
    } finally { apkBusy = false; $('#apkPick').disabled = false; }
  }
  $('#apkPick').addEventListener('click', () => $('#apkFile').click());
  $('#apkFile').addEventListener('change', e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (!/\.apk$/i.test(f.name)) { toast('Scegli un file .apk'); return; }
    installApk(f);
  });
  $('#apkAdd').addEventListener('click', () => { renderManage(); openEdit(null, { name: apkMeta.name, package: apkMeta.pkg }); });

  // ---------- guida ----------
  function goStep(n) {
    wzStep = Math.max(1, Math.min(4, n));
    $$('.step').forEach(s => s.classList.toggle('show', +s.dataset.step === wzStep));
    $('#wzDots').innerHTML = [1, 2, 3, 4].map(i => `<i class="${i <= wzStep ? 'on' : ''}"></i>`).join('');
    $('#wzPrev').classList.toggle('hidden', wzStep === 1);
    $('#wzNext').classList.toggle('hidden', wzStep === 4);
    if (wzStep === 4) $('#wzOut').textContent = '';
    renderHeader();
  }
  function openWizard(n = 1) { closeSheets(); $('#wizard').classList.add('show'); goStep(n); }
  const closeWizard = () => $('#wizard').classList.remove('show');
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


  // ---------- barra in basso ----------
  $('#navHome').addEventListener('click', () => { buzz(); closeSheets(); });
  $('#navHelp').addEventListener('click', () => { buzz(); openWizard(1); });

  // ---------- avvio ----------
  async function boot() {
    const c = await api('/api/config');
    if (c.tvs) cfg = c;
    renderTvs(); renderApps(); goStep(1);
    await poll();
    setInterval(poll, 2500);
    setInterval(() => { if ($('#wizard').classList.contains('show')) poll(); }, 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    // La riconnessione automatica del server può servire qualche secondo: poi decidiamo se mostrare la guida.
    setTimeout(async () => {
      await poll();
      const anyOk = Object.values(status).some(s => s.state === 'device');
      if (!anyOk && !session.get('wz')) { session.set('wz', '1'); openWizard(1); }
    }, 3500);
  }
  boot();
})();
