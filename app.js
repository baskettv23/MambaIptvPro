/* =========================================================
   MAMBA IPTV PRO — app.js
   UI, almacenamiento (IndexedDB), reproductor, navegación D-Pad,
   control parental, EPG, backups.
   ========================================================= */
(function () {
  'use strict';

  const P = window.MambaParser;
  const $ = id => document.getElementById(id);
  const qsa = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const NATIVE = window.MambaNative || null;
  const IS_NATIVE = !!NATIVE || !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const IS_ANDROID = /Android/i.test(navigator.userAgent);
  const PAGE_SIZE = 96;
  const MAX_HISTORY = 150;
  const RECONNECT_DELAY = 3000;
  const RECONNECT_MAX = 8;
  const ADULT_RX = /(xxx|adult|adulto|\+18|18\+|porn|erotic|for adults|hot club|playboy)/i;

  /* =================================================================== STATE */
  const DEFAULTS = {
    engine: 'auto', buffer: 30, proxy: '', proxyStreams: false, ua: '',
    epgUrl: '', autoAdult: true, blocked: [], pinHash: '',
    autoplayLast: false, showEpgCards: true, lastPlayed: null,
    volume: 1, muted: false, aspect: 0
  };
  const S = {
    tab: 'live', cat: '__all', query: '',
    playlists: [], active: null,
    items: [], byKind: { live: [], movie: [], series: [] }, shows: [],
    favs: [], favSet: new Set(), history: [],
    settings: Object.assign({}, DEFAULTS),
    unlocked: false, epg: null,
    view: [], rendered: 0
  };

  /* =================================================================== IndexedDB */
  const DB = (() => {
    let dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise((res, rej) => {
        const r = indexedDB.open('mamba-iptv-pro', 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', { keyPath: 'k' });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      return dbp;
    }
    async function tx(store, mode, fn) {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction(store, mode);
        const st = t.objectStore(store);
        let out;
        const req = fn(st);
        if (req) req.onsuccess = () => { out = req.result; };
        t.oncomplete = () => res(out);
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('Transacción abortada'));
      });
    }
    return {
      get: (s, k) => tx(s, 'readonly', st => st.get(k)),
      all: s => tx(s, 'readonly', st => st.getAll()),
      put: (s, v) => tx(s, 'readwrite', st => st.put(v)),
      del: (s, k) => tx(s, 'readwrite', st => st.delete(k)),
      clear: s => tx(s, 'readwrite', st => st.clear()),
      kvGet: async k => { const r = await tx('kv', 'readonly', st => st.get(k)); return r ? r.v : undefined; },
      kvSet: (k, v) => tx('kv', 'readwrite', st => st.put({ k, v }))
    };
  })();

  const saveSettings = () => DB.kvSet('settings', S.settings).catch(() => {});
  const saveFavs = () => DB.kvSet('favs', S.favs).catch(() => {});
  const saveHistory = () => DB.kvSet('history', S.history).catch(() => {});

  /* =================================================================== UTILS */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }
  function fmtClock(ms) {
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function fmtDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return d.toLocaleDateString() + ' ' + fmtClock(ms);
  }
  function initials(name) {
    const w = String(name || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/);
    return ((w[0] || '?')[0] + (w[1] ? w[1][0] : (w[0] || '')[1] || '')).toUpperCase();
  }
  function pinHash(pin) { return P.hash('mamba-pin:' + pin + ':iptv'); }
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function toast(msg, type = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = msg;
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), type === 'err' ? 4500 : 2800);
  }

  function loader(text, frac) {
    if (text === false) { $('loader').hidden = true; return; }
    $('loader').hidden = false;
    if (text != null) $('loaderText').textContent = text;
    $('loaderBar').style.width = Math.round((frac || 0) * 100) + '%';
  }

  /* =================================================================== NETWORK */
  function applyProxy(url) {
    const p = (S.settings.proxy || '').trim();
    if (!p) return url;
    if (p.includes('{url}')) return p.replace('{url}', encodeURIComponent(url));
    if (p.includes('{rawurl}')) return p.replace('{rawurl}', url);
    return p + encodeURIComponent(url);
  }
  const mixedBlocked = url => location.protocol === 'https:' && /^http:\/\//i.test(url) && !IS_NATIVE;

  async function fetchRaw(url, asBuffer) {
    const attempt = async u => {
      const r = await fetch(u, { cache: 'no-store', credentials: 'omit' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return asBuffer ? r.arrayBuffer() : r.text();
    };
    const hasProxy = !!(S.settings.proxy || '').trim();
    if (hasProxy && mixedBlocked(url)) return attempt(applyProxy(url));
    try {
      return await attempt(url);
    } catch (e) {
      if (hasProxy) return attempt(applyProxy(url));
      if (mixedBlocked(url)) throw new Error('La web (HTTPS) no puede abrir listas HTTP: configura un proxy CORS en Ajustes o usa la app Android');
      if (e instanceof TypeError) throw new Error('Bloqueado por CORS o sin conexión. Configura un proxy CORS en Ajustes o usa la app Android');
      throw e;
    }
  }
  const fetchText = url => fetchRaw(url, false);
  async function fetchJson(url) {
    const t = await fetchRaw(url, false);
    try { return JSON.parse(t); } catch (e) { throw new Error('El servidor no devolvió JSON válido'); }
  }
  async function fetchMaybeGzip(url) {
    const buf = await fetchRaw(url, true);
    const b = new Uint8Array(buf);
    if (b[0] === 0x1f && b[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') throw new Error('Este dispositivo no puede descomprimir .gz; usa la URL .xml');
      const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
      return new Response(stream).text();
    }
    return new TextDecoder('utf-8').decode(b);
  }

  /* =================================================================== PARENTAL */
  function parentalOn() { return !!S.settings.pinHash; }
  function isBlockedGroup(g) {
    if (!parentalOn()) return false;
    if (S.settings.blocked.includes(g)) return true;
    return S.settings.autoAdult && ADULT_RX.test(g || '');
  }
  function isLocked(g) { return !S.unlocked && isBlockedGroup(g); }

  /* =================================================================== DATA SETUP */
  function setItems(items) {
    S.items = items || [];
    S.byKind = { live: [], movie: [], series: [] };
    const showMap = new Map();
    S.shows = [];
    for (const it of S.items) {
      if (it.kind === 'series') {
        if (it.isShow) { S.shows.push(it); continue; }
        const key = it.group + '|' + P.normalize(it.show || it.name);
        let sh = showMap.get(key);
        if (!sh) {
          sh = { id: 'sh' + P.hash(key), name: it.show || it.name, logo: it.logo, group: it.group, kind: 'series', isShow: true, episodes: [], s: P.normalize(it.show || it.name) };
          showMap.set(key, sh);
          S.shows.push(sh);
        }
        if (!sh.logo && it.logo) sh.logo = it.logo;
        sh.episodes.push(it);
      } else if (S.byKind[it.kind]) {
        S.byKind[it.kind].push(it);
      } else {
        S.byKind.live.push(it);
      }
    }
    S.shows.forEach(sh => sh.episodes && sh.episodes.sort((a, b) => (a.season - b.season) || (a.episode - b.episode)));
    S.byKind.series = S.shows;
  }

  function snapshot(it) {
    const o = {};
    ['id', 'name', 'logo', 'group', 'url', 'kind', 'tvgId', 'tvgName', 'chno', 'ua', 'referer', 'season', 'episode', 'show', 'showId', 'isShow', 'seriesId', 'plId'].forEach(k => {
      if (it[k] !== undefined && it[k] !== '') o[k] = it[k];
    });
    o.s = P.normalize(o.name);
    return o;
  }

  /* =================================================================== VIEW */
  const TAB_TITLES = { live: 'Live', movie: 'Películas', series: 'Series', fav: 'Favoritos', recent: 'Recientes' };
  const KIND_LABEL = { live: 'Live', movie: 'Películas', series: 'Series' };

  function baseListForTab() {
    switch (S.tab) {
      case 'live': return S.byKind.live;
      case 'movie': return S.byKind.movie;
      case 'series': return S.byKind.series;
      case 'fav': return S.favs;
      case 'recent': return S.history;
      default: return [];
    }
  }
  const catKeyOf = it => (S.tab === 'fav' || S.tab === 'recent') ? (KIND_LABEL[it.kind] || 'Live') : it.group;

  function matchQuery(it, tokens) {
    if (!tokens.length) return true;
    const s = it.s || (it.s = P.normalize(it.name));
    const g = P.normalize(it.group);
    return tokens.every(t => s.includes(t) || g.includes(t));
  }

  function computeView() {
    const list = baseListForTab();
    const tokens = P.normalize(S.query).split(' ').filter(Boolean);
    const cats = new Map();
    let total = 0;
    const out = [];
    const kindCats = S.tab === 'fav' || S.tab === 'recent';
    for (const it of list) {
      if (!matchQuery(it, tokens)) continue;
      const ck = catKeyOf(it);
      const c = cats.get(ck);
      if (c) c.n++; else cats.set(ck, { n: 1, locked: !kindCats && isLocked(ck) });
      if (isLocked(it.group)) continue; // oculto hasta desbloquear con PIN
      total++;
      if (S.cat === '__all' || S.cat === ck) out.push(it);
    }
    return { out, cats, total };
  }

  function render() {
    const { out, cats, total } = computeView();
    // categorías
    const ul = $('cats');
    const frag = document.createDocumentFragment();
    const mk = (key, name, n, locked) => {
      const li = document.createElement('li');
      li.innerHTML = `<button class="cat${S.cat === key ? ' active' : ''}" data-cat="${esc(key)}" data-nav>
        ${locked ? '<span class="lock">🔒</span>' : ''}<span class="name">${esc(name)}</span><span class="n">${n}</span></button>`;
      frag.appendChild(li);
    };
    mk('__all', 'Todos', total, false);
    cats.forEach((v, k) => mk(k, k, v.n, v.locked));
    ul.innerHTML = '';
    ul.appendChild(frag);
    $('catTotal').textContent = cats.size;

    $('viewTitle').textContent = S.cat === '__all' ? TAB_TITLES[S.tab] : S.cat;
    $('viewCount').textContent = out.length;
    $('activeListName').innerHTML = S.active ? 'Lista: <b>' + esc(S.active.name) + '</b>' : '';

    S.view = out;
    S.rendered = 0;
    const grid = $('grid');
    grid.innerHTML = '';
    grid.classList.toggle('poster', S.tab === 'movie' || S.tab === 'series');
    renderMore();

    // vacío
    const empty = $('empty');
    if (!out.length) {
      empty.hidden = false;
      let t = 'Nada por aquí', d = 'Esta sección no tiene contenido en la lista activa.', btn = false;
      if (!S.playlists.length) { t = 'Sin listas todavía'; d = 'Añade una lista M3U, un archivo o tu cuenta Xtream Codes para empezar.'; btn = true; }
      else if (!S.active) { t = 'Ninguna lista activa'; d = 'Activa una lista desde el gestor de listas.'; btn = true; }
      else if (S.query) { t = 'Sin resultados'; d = 'No hay coincidencias para “' + S.query + '”.'; }
      else if (S.tab === 'fav') { t = 'Sin favoritos'; d = 'Pulsa la estrella de un canal (o mantén OK en el mando) para guardarlo aquí.'; }
      else if (S.tab === 'recent') { t = 'Sin recientes'; d = 'Lo que reproduzcas aparecerá aquí.'; }
      $('emptyTitle').textContent = t;
      $('emptyText').textContent = d;
      $('emptyAdd').hidden = !btn;
    } else empty.hidden = true;
  }

  function epgLine(it) {
    if (!S.settings.showEpgCards || it.kind !== 'live') return '';
    const e = epgFor(it);
    return e && e.now ? `<span class="now">▶ ${esc(e.now.t)}</span>` : '';
  }

  function cardHTML(it) {
    const fav = S.favSet.has(it.id);
    const poster = it.kind === 'movie' || it.kind === 'series';
    const tag = S.tab === 'fav' || S.tab === 'recent'
      ? `<span class="tag ${it.kind === 'movie' ? 'vod' : it.kind === 'series' ? 'ser' : ''}">${it.kind === 'movie' ? 'VOD' : it.kind === 'series' ? 'SERIE' : 'LIVE'}</span>` : '';
    const sub = it.kind === 'series' && !it.isShow && it.show
      ? `${esc(it.show)} · T${it.season} E${it.episode}` : esc(it.group);
    const prog = it.dur && it.pos ? `<span class="progress"><i style="width:${Math.min(100, it.pos / it.dur * 100).toFixed(1)}%"></i></span>` : '';
    const img = it.logo ? `<img src="${esc(it.logo)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : '';
    return `<div class="card" tabindex="0" role="button" data-id="${esc(it.id)}" data-nav>
      <div class="thumb">${img}<span class="ph"${it.logo ? ' hidden' : ''}>${esc(initials(it.name))}</span>${tag}${prog}</div>
      <button class="star${fav ? ' on' : ''}" tabindex="-1" aria-label="Favorito"><svg viewBox="0 0 24 24"><path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/></svg></button>
      <div class="meta"><span class="t">${esc(it.chno && !poster ? it.chno + '. ' + it.name : it.name)}</span><span class="g">${sub}</span>${epgLine(it)}</div>
    </div>`;
  }

  function renderMore() {
    if (S.rendered >= S.view.length) return;
    const end = Math.min(S.view.length, S.rendered + PAGE_SIZE);
    const html = [];
    for (let i = S.rendered; i < end; i++) html.push(cardHTML(S.view[i]));
    $('grid').insertAdjacentHTML('beforeend', html.join(''));
    S.rendered = end;
  }

  // imágenes rotas → iniciales
  document.addEventListener('error', e => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && t.parentElement && t.parentElement.classList.contains('thumb')) {
      const ph = t.parentElement.querySelector('.ph');
      if (ph) ph.hidden = false;
      t.remove();
    }
  }, true);

  function findById(id) {
    return S.view.find(x => x.id === id) || S.items.find(x => x.id === id) || S.shows.find(x => x.id === id)
      || S.favs.find(x => x.id === id) || S.history.find(x => x.id === id);
  }

  function setTab(tab) {
    S.tab = tab;
    S.cat = '__all';
    qsa('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $('content').scrollTop = 0;
    render();
  }

  async function setCat(cat) {
    if (cat !== '__all' && isLocked(cat)) {
      const ok = await verifyPin('Categoría bloqueada. Introduce el PIN');
      if (!ok) return;
      S.unlocked = true;
    }
    S.cat = cat;
    $('content').scrollTop = 0;
    closeSidebar();
    render();
  }

  /* =================================================================== FAVORITES / HISTORY */
  function toggleFav(it) {
    if (!it) return;
    if (S.favSet.has(it.id)) {
      S.favs = S.favs.filter(f => f.id !== it.id);
      S.favSet.delete(it.id);
      toast('Quitado de favoritos');
    } else {
      S.favs.unshift(snapshot(it));
      S.favSet.add(it.id);
      toast('★ Añadido a favoritos', 'ok');
    }
    saveFavs();
    qsa(`.card[data-id="${CSS.escape(it.id)}"] .star`).forEach(s => s.classList.toggle('on', S.favSet.has(it.id)));
    if (S.tab === 'fav') render();
    if (Player.item && Player.item.id === it.id) $('pFav').classList.toggle('on', S.favSet.has(it.id));
  }

  function addHistory(it, pos, dur) {
    const prev = S.history.find(h => h.id === it.id);
    const snap = snapshot(it);
    snap.t = Date.now();
    snap.pos = pos != null ? pos : (prev ? prev.pos : 0);
    snap.dur = dur != null ? dur : (prev ? prev.dur : 0);
    S.history = [snap].concat(S.history.filter(h => h.id !== it.id)).slice(0, MAX_HISTORY);
    saveHistory();
  }

  /* =================================================================== OPEN ITEM */
  async function openItem(it, context) {
    if (!it) return;
    if (isLocked(it.group)) {
      const ok = await verifyPin('Contenido bloqueado. Introduce el PIN');
      if (!ok) return;
      S.unlocked = true;
    }
    if (it.isShow) return openShow(it);
    if (!it.url) return toast('Este elemento no tiene URL', 'err');
    const ctx = (context || S.view).filter(x => x.url && !x.isShow);
    Player.open(it, ctx);
  }

  /* =================================================================== SERIES */
  let epState = null;
  async function openShow(show) {
    let episodes = show.episodes;
    let info = {};
    if (!episodes) {
      // favorito/reciente de una serie M3U: buscar en la lista activa
      const live = S.shows.find(s => s.id === show.id);
      if (live && live.episodes) episodes = live.episodes;
    }
    if (!episodes && show.seriesId) {
      const pl = S.playlists.find(p => p.id === show.plId) || S.active;
      if (!pl || pl.type !== 'xtream') return toast('La lista de esta serie no está disponible', 'err');
      loader('Cargando episodios…', 0.3);
      try {
        const r = await P.xtreamSeriesInfo(pl.xtream, show.seriesId, fetchJson);
        episodes = r.episodes; info = r.info || {};
      } catch (e) {
        loader(false);
        return toast('Error al cargar la serie: ' + e.message, 'err');
      }
      loader(false);
    }
    if (!episodes || !episodes.length) return toast('No se encontraron episodios', 'err');
    episodes = episodes.map(ep => Object.assign({}, ep, {
      group: ep.group || show.group, show: show.name, showId: show.id,
      logo: ep.logo || show.logo, kind: 'series'
    }));
    const seasons = Array.from(new Set(episodes.map(e => e.season || 1))).sort((a, b) => a - b);
    epState = { show, episodes, seasons, season: seasons[0] };
    $('mEpisodesT').textContent = show.name;
    const meta = [show.group, seasons.length + (seasons.length === 1 ? ' temporada' : ' temporadas'), episodes.length + ' episodios'];
    if (info.rating || show.rating) meta.push('★ ' + (info.rating || show.rating));
    $('epMeta').textContent = meta.filter(Boolean).join(' · ');
    const cover = info.cover || show.logo;
    $('epCover').hidden = !cover;
    if (cover) $('epCover').src = cover;
    renderSeasons();
    openModal('mEpisodes');
  }

  function renderSeasons() {
    const { seasons, season, episodes } = epState;
    $('epSeasons').innerHTML = seasons.map(s => `<button class="season${s === season ? ' active' : ''}" data-season="${s}" data-nav>Temporada ${s}</button>`).join('');
    const list = episodes.filter(e => (e.season || 1) === season);
    $('epList').innerHTML = list.map(e => {
      const h = S.history.find(x => x.id === e.id);
      const seen = h ? (h.dur && h.pos / h.dur > 0.9 ? 'VISTO' : h.pos ? fmtTime(h.pos) : '') : '';
      return `<button class="episode" data-ep="${esc(e.id)}" data-nav><span class="num">T${e.season || 1} · E${e.episode || '?'}</span><span class="et">${esc(e.name)}</span>${seen ? `<span class="seen">${seen}</span>` : ''}</button>`;
    }).join('');
  }

  /* =================================================================== EPG */
  function epgFor(it) {
    const E = S.epg;
    if (!E || !it) return null;
    let id = null;
    if (it.tvgId) id = E.idIndex[it.tvgId.toLowerCase()];
    if (!id && it.tvgName) id = E.nameIndex[P.normalize(it.tvgName)];
    if (!id) id = E.nameIndex[P.normalize(it.name)];
    if (!id) return null;
    const list = E.programmes[id];
    if (!list) return null;
    const now = Date.now();
    let i = list.findIndex(p => p.s <= now && p.e > now);
    if (i < 0) {
      const nx = list.find(p => p.s > now);
      return nx ? { now: null, next: nx } : null;
    }
    const cur = list[i];
    return { now: cur, next: list[i + 1] || null, progress: (now - cur.s) / (cur.e - cur.s) };
  }

  function suggestedEpgUrl() {
    if (!S.active) return '';
    if (S.active.type === 'xtream' && S.active.xtream) {
      const x = S.active.xtream;
      return `${P.xtreamBase(x.server)}/xmltv.php?username=${encodeURIComponent(x.user)}&password=${encodeURIComponent(x.pass)}`;
    }
    return S.active.epgUrl || '';
  }

  async function loadEpg(manual) {
    const url = (S.settings.epgUrl || '').trim() || suggestedEpgUrl();
    if (!url) { if (manual) toast('Indica una URL XMLTV', 'err'); return; }
    if (manual) loader('Descargando guía EPG…', 0.05);
    try {
      const xml = await fetchMaybeGzip(url);
      if (manual) loader('Procesando guía…', 0.2);
      const ids = new Set(), names = new Set();
      S.byKind.live.forEach(it => {
        if (it.tvgId) ids.add(it.tvgId.toLowerCase());
        names.add(P.normalize(it.tvgName || it.name));
        names.add(P.normalize(it.name));
      });
      const epg = await P.parseXMLTV(xml, ids, names, f => { if (manual) loader(null, 0.2 + f * 0.8); });
      epg.url = url;
      S.epg = epg;
      DB.kvSet('epg', epg).catch(() => {});
      if (manual) toast('Guía cargada: ' + epg.channels + ' canales', 'ok');
      updateEpgInfo();
      render();
    } catch (e) {
      if (manual) toast('EPG: ' + e.message, 'err');
    } finally {
      if (manual) loader(false);
    }
  }

  function updateEpgInfo() {
    const e = S.epg;
    $('sEpgInfo').textContent = e ? `${e.channels} canales · ${fmtDate(e.loadedAt)}` : 'Sin guía cargada';
    $('sEpg').placeholder = suggestedEpgUrl() || 'http://servidor/epg.xml.gz';
  }

  /* =================================================================== PLAYLISTS */
  async function loadPlaylists() {
    S.playlists = (await DB.all('playlists').catch(() => [])) || [];
    S.playlists.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const activeId = await DB.kvGet('activeId');
    S.active = S.playlists.find(p => p.id === activeId) || S.playlists.find(p => p.active) || null;
    setItems(S.active ? S.active.items : []);
  }

  async function activate(id) {
    const pl = S.playlists.find(p => p.id === id);
    if (!pl) return;
    S.active = pl;
    await DB.kvSet('activeId', id);
    setItems(pl.items);
    S.cat = '__all';
    renderLists();
    render();
    toast('Lista activa: ' + pl.name, 'ok');
  }

  function tagPlId(items, plId) { items.forEach(it => { it.plId = plId; }); return items; }

  async function buildItems(pl, fileText) {
    if (pl.type === 'xtream') {
      const r = await P.xtreamToItems(pl.xtream, fetchJson, (f, msg) => loader(msg, f));
      pl.info = r.info;
      return r.items;
    }
    loader('Descargando lista…', 0.05);
    const text = pl.type === 'file' ? fileText : await fetchText(pl.url);
    if (!text || !/#EXTINF|^https?:\/\//im.test(text)) throw new Error('El contenido no parece una lista M3U válida');
    loader('Procesando canales…', 0.1);
    const r = await P.parseM3U(text, { onProgress: (f, n) => loader('Procesando… ' + n.toLocaleString() + ' elementos', 0.1 + f * 0.85) });
    pl.epgUrl = r.epgUrl || pl.epgUrl || '';
    return r.items;
  }

  async function addPlaylist(pl, fileText) {
    try {
      pl.id = pl.id || uid();
      pl.createdAt = pl.createdAt || Date.now();
      const items = await buildItems(pl, fileText);
      if (!items.length) throw new Error('La lista no contiene canales');
      pl.items = tagPlId(items, pl.id);
      pl.count = items.length;
      pl.counts = countKinds(items);
      pl.updatedAt = Date.now();
      await DB.put('playlists', pl);
      const i = S.playlists.findIndex(p => p.id === pl.id);
      if (i >= 0) S.playlists[i] = pl; else S.playlists.push(pl);
      loader(false);
      await activate(pl.id);
      toast(`${pl.name}: ${items.length.toLocaleString()} elementos`, 'ok');
      return true;
    } catch (e) {
      loader(false);
      toast('Error: ' + e.message, 'err');
      return false;
    }
  }

  function countKinds(items) {
    const c = { live: 0, movie: 0, series: 0 };
    items.forEach(it => { c[it.kind] = (c[it.kind] || 0) + 1; });
    return c;
  }

  let refreshFileTarget = null;
  async function refreshPlaylist(id) {
    const pl = S.playlists.find(p => p.id === id);
    if (!pl) return;
    if (pl.type === 'file') {
      refreshFileTarget = pl;
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.m3u,.m3u8,.txt';
      inp.onchange = async () => {
        const f = inp.files[0];
        if (!f) return;
        const text = await f.text();
        await addPlaylist(refreshFileTarget, text);
      };
      inp.click();
      return;
    }
    await addPlaylist(pl);
  }

  async function deletePlaylist(id) {
    const pl = S.playlists.find(p => p.id === id);
    if (!pl) return;
    const ok = await ask('¿Borrar la lista “' + pl.name + '”?', { confirm: true, title: 'Borrar lista' });
    if (!ok) return;
    await DB.del('playlists', id);
    S.playlists = S.playlists.filter(p => p.id !== id);
    if (S.active && S.active.id === id) {
      S.active = S.playlists[0] || null;
      await DB.kvSet('activeId', S.active ? S.active.id : null);
      setItems(S.active ? S.active.items : []);
    }
    renderLists();
    render();
    toast('Lista borrada');
  }

  async function renamePlaylist(id) {
    const pl = S.playlists.find(p => p.id === id);
    if (!pl) return;
    const name = await ask('Nuevo nombre de la lista', { value: pl.name, title: 'Renombrar' });
    if (!name || !name.trim()) return;
    pl.name = name.trim();
    await DB.put('playlists', pl);
    renderLists();
    render();
  }

  function exportPlaylist(id) {
    const pl = S.playlists.find(p => p.id === id);
    if (!pl) return;
    const m3u = P.toM3U(pl.items || [], pl.epgUrl);
    downloadText(pl.name.replace(/[^\w\-]+/g, '_') + '.m3u', m3u, 'audio/x-mpegurl');
  }

  function renderLists() {
    const box = $('listsBox');
    if (!S.playlists.length) {
      box.innerHTML = '<p class="muted">No tienes listas. Añade una abajo.</p>';
      return;
    }
    const TYPE = { url: 'URL', file: 'ARCHIVO', xtream: 'XTREAM' };
    box.innerHTML = S.playlists.map(pl => {
      const c = pl.counts || {};
      const src = pl.type === 'xtream' ? P.xtreamBase(pl.xtream.server) + ' · ' + pl.xtream.user : (pl.url || pl.fileName || '');
      const active = S.active && S.active.id === pl.id;
      return `<div class="list-item${active ? ' active' : ''}" data-pl="${esc(pl.id)}">
        <div class="info">
          <div class="nm">${esc(pl.name)}<span class="pill type">${TYPE[pl.type] || ''}</span>${active ? '<span class="pill on">ACTIVA</span>' : ''}</div>
          <div class="sub">${esc(src)}</div>
          <div class="sub">${(c.live || 0).toLocaleString()} live · ${(c.movie || 0).toLocaleString()} películas · ${(c.series || 0).toLocaleString()} series · ${fmtDate(pl.updatedAt)}</div>
        </div>
        <div class="acts">
          ${active ? '' : '<button class="btn sm ok" data-act="activate" data-nav>Activar</button>'}
          <button class="btn sm" data-act="refresh" data-nav>Actualizar</button>
          <button class="btn sm ghost" data-act="rename" data-nav>Renombrar</button>
          <button class="btn sm ghost" data-act="export" data-nav>M3U</button>
          <button class="btn sm danger" data-act="delete" data-nav>Borrar</button>
        </div>
      </div>`;
    }).join('');
  }

  /* =================================================================== DOWNLOAD */
  function downloadText(name, text, mime) {
    if (NATIVE && NATIVE.saveFile) {
      const path = NATIVE.saveFile(name, mime || 'application/octet-stream', text);
      if (path) toast('Guardado en ' + path, 'ok'); else toast('No se pudo guardar el archivo', 'err');
      return;
    }
    const blob = new Blob([text], { type: mime || 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    toast('Descargado: ' + name, 'ok');
  }

  /* =================================================================== BACKUP */
  async function backup() {
    const withItems = $('sBackupItems').checked;
    const data = {
      app: 'MAMBA IPTV PRO', format: 1,
      version: (window.MambaUpdater && MambaUpdater.current.version) || '',
      date: new Date().toISOString(),
      settings: S.settings,
      favorites: S.favs,
      history: S.history,
      activeId: S.active ? S.active.id : null,
      playlists: S.playlists.map(pl => {
        const o = Object.assign({}, pl);
        if (!withItems) { o.items = []; o.needsRefresh = true; }
        return o;
      })
    };
    const d = new Date();
    const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    downloadText(`mamba-iptv-backup-${stamp}.json`, JSON.stringify(data), 'application/json');
  }

  async function restore(file) {
    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { return toast('Archivo JSON no válido', 'err'); }
    if (!data || data.app !== 'MAMBA IPTV PRO' || !Array.isArray(data.playlists)) return toast('No es una copia de MAMBA IPTV PRO', 'err');
    const ok = await ask(`Restaurar ${data.playlists.length} listas, ${(data.favorites || []).length} favoritos y ajustes. Se reemplazarán los datos actuales.`, { confirm: true, title: 'Restaurar copia' });
    if (!ok) return;
    loader('Restaurando…', 0.3);
    try {
      await DB.clear('playlists');
      for (const pl of data.playlists) await DB.put('playlists', pl);
      S.settings = Object.assign({}, DEFAULTS, data.settings || {});
      S.favs = data.favorites || [];
      S.favSet = new Set(S.favs.map(f => f.id));
      S.history = data.history || [];
      await Promise.all([saveSettings(), saveFavs(), saveHistory(), DB.kvSet('activeId', data.activeId || null)]);
      await loadPlaylists();
      loader(false);
      fillSettings();
      applyUA();
      renderLists();
      render();
      toast('Copia restaurada', 'ok');
      if (S.active && S.active.needsRefresh && S.active.type !== 'file') {
        delete S.active.needsRefresh;
        await refreshPlaylist(S.active.id);
      }
    } catch (e) {
      loader(false);
      toast('Error al restaurar: ' + e.message, 'err');
    }
  }

  /* =================================================================== MODALS */
  const modalStack = [];
  function openModal(id, opts = {}) {
    const m = $(id);
    m.hidden = false;
    m.dataset.locked = opts.locked ? '1' : '';
    const i = modalStack.indexOf(id);
    if (i >= 0) modalStack.splice(i, 1);
    modalStack.push(id);
    modalStack[id + ':ret'] = document.activeElement;
    setTimeout(() => {
      const first = m.querySelector('.active[data-nav], [autofocus], input:not([type=hidden]):not([type=file]), [data-nav]:not(.close)');
      (first || m.querySelector('[data-nav]')).focus({ preventScroll: true });
    }, 30);
  }
  function closeModal(id) {
    const m = $(id);
    if (!m || m.hidden) return;
    m.hidden = true;
    const i = modalStack.indexOf(id);
    if (i >= 0) modalStack.splice(i, 1);
    if (m._onClose) { const f = m._onClose; m._onClose = null; f(); }
    const ret = modalStack[id + ':ret'];
    if (ret && document.contains(ret) && ret.offsetParent !== null) ret.focus({ preventScroll: true });
  }
  const topModal = () => modalStack.length ? modalStack[modalStack.length - 1] : null;

  qsa('.modal').forEach(m => {
    m.addEventListener('click', e => {
      if (e.target === m && !m.dataset.locked) closeModal(m.id);
      if (e.target.closest('[data-close]') && !m.dataset.locked) closeModal(m.id);
    });
  });

  /** Diálogo de texto o confirmación accesible con mando. */
  function ask(msg, opts = {}) {
    return new Promise(resolve => {
      const m = $('mPrompt');
      $('mPromptT').textContent = opts.title || (opts.confirm ? 'Confirmar' : 'Introduce un valor');
      $('mPromptMsg').textContent = msg;
      const inp = $('mPromptInput');
      inp.hidden = !!opts.confirm;
      inp.value = opts.value || '';
      let done = false;
      $('fPrompt').onsubmit = e => {
        e.preventDefault();
        done = true;
        closeModal('mPrompt');
        resolve(opts.confirm ? true : inp.value);
      };
      m._onClose = () => { if (!done) resolve(opts.confirm ? false : null); };
      openModal('mPrompt');
      if (opts.confirm) setTimeout(() => $('mPromptOk').focus(), 40);
    });
  }

  /* =================================================================== PIN */
  let pinState = null;
  function askPin(message) {
    return new Promise(resolve => {
      pinState = { val: '', resolve };
      $('mPinMsg').textContent = message;
      drawPin();
      $('mPin')._onClose = () => { if (pinState) { const r = pinState.resolve; pinState = null; r(null); } };
      openModal('mPin');
      setTimeout(() => $('pinPad').querySelector('[data-k="5"]').focus(), 40);
    });
  }
  function drawPin(err) {
    const d = $('pinDots');
    qsa('i', d).forEach((dot, i) => dot.classList.toggle('f', pinState && i < pinState.val.length));
    d.classList.toggle('err', !!err);
    if (err) setTimeout(() => d.classList.remove('err'), 400);
  }
  function pinKey(k) {
    if (!pinState) return;
    if (k === 'del') pinState.val = pinState.val.slice(0, -1);
    else if (k === 'ok') { if (pinState.val.length === 4) finishPin(); }
    else if (/^\d$/.test(k) && pinState.val.length < 4) {
      pinState.val += k;
      if (pinState.val.length === 4) { drawPin(); setTimeout(finishPin, 120); return; }
    }
    drawPin();
  }
  function finishPin() {
    if (!pinState) return;
    const st = pinState;
    pinState = null;
    closeModal('mPin');
    st.resolve(st.val);
  }
  async function verifyPin(msg) {
    if (!parentalOn()) return true;
    for (let i = 0; i < 3; i++) {
      const v = await askPin(i ? 'PIN incorrecto. Inténtalo de nuevo' : msg);
      if (v == null) return false;
      if (pinHash(v) === S.settings.pinHash) return true;
      toast('PIN incorrecto', 'err');
    }
    return false;
  }
  async function setPin() {
    if (parentalOn() && !(await verifyPin('Introduce el PIN actual'))) return;
    const a = await askPin('Nuevo PIN de 4 dígitos');
    if (a == null) return;
    const b = await askPin('Repite el nuevo PIN');
    if (b == null) return;
    if (a !== b) return toast('Los PIN no coinciden', 'err');
    S.settings.pinHash = pinHash(a);
    S.unlocked = false;
    saveSettings();
    fillParental();
    render();
    toast('PIN establecido. Control parental activo', 'ok');
  }

  /* =================================================================== SETTINGS UI */
  function fillSettings() {
    const st = S.settings;
    $('sEngine').value = st.engine;
    $('sBuffer').value = String(st.buffer);
    $('sProxy').value = st.proxy;
    $('sProxyStreams').checked = !!st.proxyStreams;
    $('sUA').value = st.ua;
    $('sEpg').value = st.epgUrl;
    $('sAutoAdult').checked = !!st.autoAdult;
    $('sAutoplayLast').checked = !!st.autoplayLast;
    $('sShowEpgCards').checked = !!st.showEpgCards;
    $('sVersion').textContent = 'v' + ((window.MambaUpdater && MambaUpdater.current.version) || '');
    updateEpgInfo();
    fillParental();
  }
  function fillParental() {
    const on = parentalOn();
    $('sPinState').textContent = on
      ? (S.unlocked ? 'Control parental activo · desbloqueado en esta sesión' : 'Control parental activo · categorías bloqueadas ocultas')
      : 'Sin PIN: establece uno para activar el control parental.';
    $('sPinSet').textContent = on ? 'Cambiar PIN' : 'Establecer PIN';
    $('sPinRemove').hidden = !on;
    $('sLockNow').hidden = !on;
    $('sLockNow').textContent = S.unlocked ? 'Bloquear ahora' : 'Desbloquear sesión';
    renderBlockList();
  }
  function allGroups() {
    const g = new Map();
    S.items.forEach(it => { if (!g.has(it.group)) g.set(it.group, it.kind); });
    S.settings.blocked.forEach(b => { if (!g.has(b)) g.set(b, ''); });
    return Array.from(g.keys()).sort((a, b) => a.localeCompare(b));
  }
  function renderBlockList() {
    const f = P.normalize($('sBlockFilter').value);
    const on = parentalOn();
    const groups = allGroups().filter(g => !f || P.normalize(g).includes(f));
    $('sBlockList').innerHTML = groups.slice(0, 600).map(g => {
      const auto = S.settings.autoAdult && ADULT_RX.test(g);
      const checked = S.settings.blocked.includes(g) || auto;
      return `<label class="check${on ? '' : ' disabled'}"><input type="checkbox" data-group="${esc(g)}" ${checked ? 'checked' : ''} ${auto || !on ? 'disabled' : ''} data-nav> ${esc(g)}</label>`;
    }).join('') || '<p class="muted">Sin categorías.</p>';
  }

  async function guardSettingsChange() {
    if (!parentalOn() || S.unlocked) return true;
    const ok = await verifyPin('Introduce el PIN para cambiar el control parental');
    if (ok) { S.unlocked = true; fillParental(); render(); }
    return ok;
  }

  function applyUA() {
    if (NATIVE && NATIVE.setUserAgent) NATIVE.setUserAgent(S.settings.ua || '');
  }

  /* =================================================================== PLAYER */
  const ASPECTS = [
    { cls: '', label: 'AJUSTAR' }, { cls: 'a-cover', label: 'RELLENAR' }, { cls: 'a-fill', label: 'ESTIRAR' },
    { cls: 'a-169', label: '16:9' }, { cls: 'a-43', label: '4:3' }, { cls: 'a-zoom', label: 'ZOOM' }
  ];

  const Player = {
    item: null, ctx: [], hls: null, mpegts: null, engines: [], engineIdx: 0,
    attempts: 0, played: false, userPaused: false, reconnectTimer: null, hideTimer: null,
    watchdog: null, lastTime: 0, lastProgressAt: 0, saveTimer: 0, resumeAt: 0, zapBuf: '', zapTimer: null,

    get video() { return $('video'); },
    isLive() { return this.item && this.item.kind === 'live'; },

    open(item, ctx) {
      this.stop();
      this.item = item;
      this.ctx = ctx && ctx.length ? ctx : [item];
      this.attempts = 0;
      this.played = false;
      this.userPaused = false;
      const hist = S.history.find(h => h.id === item.id);
      this.resumeAt = !this.isLive() && hist && hist.pos > 30 && (!hist.dur || hist.pos < hist.dur - 60) ? hist.pos : 0;
      $('player').hidden = false;
      document.body.classList.add('playing');
      if (NATIVE && NATIVE.keepScreenOn) NATIVE.keepScreenOn(true);
      this.fillInfo();
      addHistory(item, this.isLive() ? 0 : null, null);
      S.settings.lastPlayed = snapshot(item);
      saveSettings();
      const v = this.video;
      v.volume = S.settings.volume;
      v.muted = !!S.settings.muted;
      this.updateVolUI();
      this.setAspect(S.settings.aspect || 0, true);
      this.start(true);
      this.showUI();
      setTimeout(() => $('pPlay').focus({ preventScroll: true }), 50);
      this.watchdog = setInterval(() => this.tick(), 1000);
    },

    fillInfo() {
      const it = this.item;
      $('pTitle').textContent = it.chno && this.isLive() ? it.chno + '. ' + it.name : it.name;
      $('pSub').textContent = it.kind === 'series' && it.show ? `${it.show} · T${it.season || 1} E${it.episode || '?'}` : it.group || '';
      const logo = $('pLogo');
      logo.hidden = !it.logo;
      if (it.logo) { logo.src = it.logo; logo.onerror = () => { logo.hidden = true; }; }
      const live = this.isLive();
      $('pBadge').textContent = live ? 'LIVE' : it.kind === 'series' ? 'SERIE' : 'VOD';
      $('pBadge').classList.toggle('vod', !live);
      $('pProgressRow').hidden = live;
      $('pRew').hidden = live;
      $('pFwd').hidden = live;
      $('pFav').classList.toggle('on', !!(S.favSet.has(it.id) || (it.showId && S.favSet.has(it.showId))));
      this.updateEpg();
    },

    updateEpg() {
      const box = $('pEpg');
      if (!this.item || !this.isLive()) { box.hidden = true; return; }
      const e = epgFor(this.item);
      if (!e) { box.hidden = true; return; }
      box.hidden = false;
      $('pEpgNow').textContent = e.now ? `${fmtClock(e.now.s)}–${fmtClock(e.now.e)} ${e.now.t}` : '—';
      $('pEpgBar').style.width = e.progress ? (e.progress * 100).toFixed(1) + '%' : '0%';
      $('pEpgNext').textContent = e.next ? `${fmtClock(e.next.s)} ${e.next.t}` : '—';
    },

    streamType(url) {
      const u = url.split('?')[0].toLowerCase();
      if (/\.m3u8$/.test(u) || /\/hls\//.test(u) || /m3u8/.test(url.toLowerCase())) return 'hls';
      if (/\.flv$/.test(u)) return 'flv';
      if (/\.ts$/.test(u) || /\.mpegts$/.test(u)) return 'ts';
      if (/\.(mp4|mkv|webm|mov|m4v|avi|mp3|aac|ogg|wmv|mpg|mpeg)$/.test(u)) return 'file';
      if (/\/live\/[^/]+\/[^/]+\/\d+$/.test(u)) return 'ts';
      return 'unknown';
    },

    engineOrder(type) {
      const pref = S.settings.engine;
      const hlsOk = !!(window.Hls && Hls.isSupported());
      const mpOk = !!(window.mpegts && mpegts.getFeatureList && mpegts.getFeatureList().mseLivePlayback);
      const nativeHls = !!this.video.canPlayType('application/vnd.apple.mpegurl');
      let order;
      switch (type) {
        case 'hls': order = hlsOk ? ['hlsjs', 'native'] : ['native']; if (!hlsOk && !nativeHls && mpOk) order.push('mpegts'); break;
        case 'ts': order = mpOk ? ['mpegts', 'native', 'hlsjs'] : ['native', 'hlsjs']; break;
        case 'flv': order = mpOk ? ['mpegts', 'native'] : ['native']; break;
        case 'file': order = ['native', 'mpegts']; break;
        default: order = hlsOk ? ['hlsjs', 'mpegts', 'native'] : ['native', 'mpegts'];
      }
      if (pref !== 'auto') order = [pref].concat(order.filter(e => e !== pref));
      return order.filter(e => (e !== 'hlsjs' || hlsOk) && (e !== 'mpegts' || mpOk));
    },

    status(text, spin = true) {
      const st = $('playerStatus');
      if (text === false) { st.hidden = true; return; }
      st.hidden = false;
      st.querySelector('.spinner').hidden = !spin;
      $('playerStatusText').textContent = text;
    },

    start(fresh) {
      this.destroyEngines();
      const url = this.item.url;
      const type = this.streamType(url);
      if (fresh) { this.engines = this.engineOrder(type); this.engineIdx = 0; }
      const engine = this.engines[this.engineIdx] || 'native';
      this.type = type;
      this.engine = engine;
      this.status(this.attempts ? `Reconectando (${this.attempts}/${RECONNECT_MAX})…` : 'Cargando…');
      this.lastProgressAt = Date.now();
      const v = this.video;
      const proxied = S.settings.proxyStreams && S.settings.proxy ? applyProxy(url) : url;
      if (mixedBlocked(proxied)) {
        this.status('La versión web (HTTPS) no puede reproducir streams HTTP. Activa “proxy para streams” o usa la app Android.', false);
        return;
      }
      try {
        if (engine === 'hlsjs') this.startHls(url);
        else if (engine === 'mpegts') this.startMpegts(proxied, type);
        else this.startNative(proxied);
      } catch (e) {
        this.fail('Error del motor ' + engine + ': ' + e.message);
      }
      const p = v.play();
      if (p && p.catch) p.catch(err => { if (err && err.name === 'NotAllowedError') { v.muted = true; v.play().catch(() => {}); this.updateVolUI(); } });
    },

    startHls(url) {
      const buf = Number(S.settings.buffer) || 30;
      const useProxy = S.settings.proxyStreams && S.settings.proxy;
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: buf,
        maxMaxBufferLength: buf * 2,
        backBufferLength: Math.min(buf, 30),
        liveSyncDurationCount: buf <= 10 ? 2 : 3,
        liveMaxLatencyDurationCount: buf <= 10 ? 5 : 10,
        manifestLoadingMaxRetry: 2,
        levelLoadingMaxRetry: 3,
        fragLoadingMaxRetry: 4,
        startPosition: this.resumeAt || -1,
        xhrSetup: (xhr, u) => { if (useProxy) xhr.open('GET', applyProxy(u), true); }
      });
      this.hls = hls;
      let mediaRecovered = false;
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
          mediaRecovered = true;
          hls.recoverMediaError();
          return;
        }
        this.fail('HLS: ' + (data.details || data.type), data.response && data.response.code);
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => { this.video.play().catch(() => {}); });
      hls.loadSource(url);
      hls.attachMedia(this.video);
    },

    startMpegts(url, type) {
      const buf = Number(S.settings.buffer) || 30;
      const live = this.isLive();
      const p = mpegts.createPlayer(
        { type: type === 'flv' ? 'flv' : (type === 'file' ? 'mp4' : 'mpegts'), isLive: live, url },
        {
          enableWorker: true,
          enableStashBuffer: buf > 10,
          stashInitialSize: buf > 10 ? 384 * 1024 : 128 * 1024,
          liveBufferLatencyChasing: live && buf <= 20,
          liveBufferLatencyMaxLatency: Math.max(3, buf / 2),
          liveBufferLatencyMinRemain: 1,
          autoCleanupSourceBuffer: true,
          lazyLoad: !live,
          reuseRedirectedURL: true
        }
      );
      this.mpegts = p;
      p.on(mpegts.Events.ERROR, (type, detail) => this.fail('MPEG-TS: ' + type + ' ' + (detail || '')));
      p.attachMediaElement(this.video);
      p.load();
      if (this.resumeAt) this.video.currentTime = this.resumeAt;
    },

    startNative(url) {
      const v = this.video;
      v.src = url;
      v.load();
      if (this.resumeAt) {
        const seek = () => { try { v.currentTime = this.resumeAt; } catch (e) { /* aún no */ } };
        v.addEventListener('loadedmetadata', seek, { once: true });
      }
    },

    destroyEngines() {
      clearTimeout(this.reconnectTimer);
      if (this.hls) { try { this.hls.destroy(); } catch (e) { /* ya destruido */ } this.hls = null; }
      if (this.mpegts) {
        try { this.mpegts.pause(); this.mpegts.unload(); this.mpegts.detachMediaElement(); this.mpegts.destroy(); } catch (e) { /* ya destruido */ }
        this.mpegts = null;
      }
      const v = this.video;
      v.removeAttribute('src');
      try { v.load(); } catch (e) { /* sin fuente */ }
    },

    fail(reason, httpCode) {
      if (!this.item) return;
      console.warn('[MAMBA] fallo de reproducción:', reason, this.engine);
      // Primer arranque: probar el siguiente motor
      if (!this.played && this.engineIdx < this.engines.length - 1) {
        this.engineIdx++;
        this.start(false);
        return;
      }
      this.reconnect(reason, httpCode);
    },

    reconnect(reason) {
      if (!this.item) return;
      clearTimeout(this.reconnectTimer);
      if (this.attempts >= RECONNECT_MAX) {
        this.destroyEngines();
        this.status('No se pudo reproducir tras ' + RECONNECT_MAX + ' intentos. ' + (reason || ''), false);
        return;
      }
      this.attempts++;
      if (!this.isLive() && this.video.currentTime > 5) this.resumeAt = this.video.currentTime;
      this.status(`Reconectando (${this.attempts}/${RECONNECT_MAX})…`);
      this.destroyEngines();
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.item) return;
        this.engineIdx = 0;
        this.start(false);
      }, RECONNECT_DELAY);
    },

    tick() {
      if (!this.item) return;
      const v = this.video;
      const now = Date.now();
      if (v.currentTime !== this.lastTime) {
        this.lastTime = v.currentTime;
        this.lastProgressAt = now;
      }
      // Watchdog: sin avanzar 20 s (sin pausa del usuario) → reconexión
      if (!this.userPaused && !this.reconnectTimer && $('playerStatus').hidden === false && now - this.lastProgressAt > 20000) {
        this.lastProgressAt = now;
        this.reconnect('Sin datos');
      } else if (!this.userPaused && this.played && !v.paused && now - this.lastProgressAt > 20000) {
        this.lastProgressAt = now;
        this.reconnect('Stream congelado');
      }
      if (!this.isLive()) {
        this.updateProgress();
        if (++this.saveTimer % 10 === 0 && v.currentTime > 5) addHistory(this.item, v.currentTime, v.duration || 0);
      } else if (this.saveTimer++ % 30 === 0) this.updateEpg();
    },

    updateProgress() {
      const v = this.video;
      const d = isFinite(v.duration) ? v.duration : 0;
      $('pCur').textContent = fmtTime(v.currentTime);
      $('pDur').textContent = d ? fmtTime(d) : '--:--';
      if (!this.seeking) {
        const pct = d ? v.currentTime / d * 1000 : 0;
        $('pSeek').value = pct;
        $('pSeek').style.setProperty('--p', (pct / 10).toFixed(2) + '%');
      }
    },

    stop() {
      clearInterval(this.watchdog);
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      if (this.item && !this.isLive() && this.video.currentTime > 5) addHistory(this.item, this.video.currentTime, this.video.duration || 0);
      this.destroyEngines();
      this.item = null;
    },

    close() {
      if (document.fullscreenElement || document.webkitFullscreenElement) this.toggleFull();
      this.stop();
      $('player').hidden = true;
      $('player').classList.remove('idle', 'paused');
      document.body.classList.remove('playing');
      this.status(false);
      if (NATIVE && NATIVE.keepScreenOn) NATIVE.keepScreenOn(false);
      if (S.tab === 'recent') render();
      const back = document.querySelector('.card:focus') || document.querySelector('.card');
      if (back && document.body.classList.contains('dpad')) back.focus({ preventScroll: false });
    },

    togglePlay() {
      const v = this.video;
      if (v.paused) { this.userPaused = false; v.play().catch(() => {}); }
      else { this.userPaused = true; v.pause(); }
    },

    zap(dir) {
      if (!this.ctx.length) return;
      const i = this.ctx.findIndex(x => x.id === this.item.id);
      const n = this.ctx[(i + dir + this.ctx.length) % this.ctx.length];
      if (n && n !== this.item) this.open(n, this.ctx);
    },

    zapNumber(d) {
      this.zapBuf = (this.zapBuf + d).slice(-4);
      $('zap').hidden = false;
      $('zap').textContent = this.zapBuf;
      clearTimeout(this.zapTimer);
      this.zapTimer = setTimeout(() => {
        const num = this.zapBuf;
        this.zapBuf = '';
        $('zap').hidden = true;
        const target = this.ctx.find(x => String(x.chno) === num) || this.ctx[parseInt(num, 10) - 1];
        if (target) this.open(target, this.ctx); else toast('Canal ' + num + ' no encontrado', 'err');
      }, 1400);
    },

    seekBy(sec) {
      const v = this.video;
      if (this.isLive() || !isFinite(v.duration)) return;
      v.currentTime = Math.max(0, Math.min(v.duration - 1, v.currentTime + sec));
      this.updateProgress();
    },

    setAspect(i, silent) {
      i = ((i % ASPECTS.length) + ASPECTS.length) % ASPECTS.length;
      const w = $('videoWrap');
      ASPECTS.forEach(a => a.cls && w.classList.remove(a.cls));
      if (ASPECTS[i].cls) w.classList.add(ASPECTS[i].cls);
      $('pAspect').textContent = ASPECTS[i].label;
      S.settings.aspect = i;
      if (!silent) { saveSettings(); toast('Aspecto: ' + ASPECTS[i].label); }
    },

    updateVolUI() {
      const v = this.video;
      const vol = v.muted ? 0 : Math.round(v.volume * 100);
      $('pVol').value = vol;
      $('pVol').style.setProperty('--p', vol + '%');
      $('player').classList.toggle('muted-on', v.muted || v.volume === 0);
    },

    async pip() {
      const v = this.video;
      if (NATIVE && NATIVE.enterPip) {
        if (NATIVE.enterPip()) return;
      }
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else if (document.pictureInPictureEnabled && v.requestPictureInPicture) await v.requestPictureInPicture();
        else if (v.webkitSupportsPresentationMode && v.webkitSupportsPresentationMode('picture-in-picture')) v.webkitSetPresentationMode('picture-in-picture');
        else toast('PiP no disponible en este dispositivo', 'err');
      } catch (e) { toast('PiP: ' + e.message, 'err'); }
    },

    toggleFull() {
      const el = $('player');
      const fs = document.fullscreenElement || document.webkitFullscreenElement;
      try {
        if (fs) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
        else if (el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' }).catch(() => this.videoFull());
        else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
        else this.videoFull();
      } catch (e) { this.videoFull(); }
    },
    videoFull() {
      const v = this.video;
      if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
      else toast('Pantalla completa no disponible', 'err');
    },

    openVlc() {
      const it = this.item;
      if (!it) return;
      const url = it.url;
      const m = url.match(/^([a-z][a-z0-9+.\-]*):\/\/(.*)$/i);
      if (!m) return toast('URL no compatible con VLC', 'err');
      const fallback = 'https://play.google.com/store/apps/details?id=org.videolan.vlc';
      let intent = `intent://${m[2]}#Intent;scheme=${m[1]};package=org.videolan.vlc;type=video/*;S.title=${encodeURIComponent(it.name)};`;
      if (it.ua) intent += `S.http-user-agent=${encodeURIComponent(it.ua)};`;
      intent += `S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
      if (!IS_ANDROID && !IS_NATIVE) {
        toast('Abrir en VLC solo funciona en Android. URL copiada.', 'err');
        if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
        return;
      }
      const v = this.video;
      if (!v.paused) { this.userPaused = true; v.pause(); }
      if (NATIVE && NATIVE.openIntent) { if (!NATIVE.openIntent(intent)) toast('No se pudo abrir VLC', 'err'); }
      else location.href = intent;
    },

    showUI() {
      const p = $('player');
      p.classList.remove('idle');
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => {
        if (!this.video.paused && $('playerStatus').hidden) {
          p.classList.add('idle');
          if (p.contains(document.activeElement) && document.activeElement !== document.body) document.activeElement.blur();
        }
      }, 4500);
    },
    uiVisible() { return !$('player').classList.contains('idle'); }
  };

  /* -------- eventos del <video> */
  (function bindVideo() {
    const v = $('video');
    v.addEventListener('playing', () => {
      Player.played = true;
      Player.attempts = 0;
      Player.resumeAt = 0;
      Player.status(false);
      $('player').classList.remove('paused');
      Player.showUI();
    });
    v.addEventListener('pause', () => { $('player').classList.add('paused'); Player.showUI(); });
    v.addEventListener('play', () => $('player').classList.remove('paused'));
    let waitT;
    v.addEventListener('waiting', () => { clearTimeout(waitT); waitT = setTimeout(() => { if (v.readyState < 3 && Player.item && !Player.reconnectTimer) Player.status(Player.attempts ? `Reconectando (${Player.attempts}/${RECONNECT_MAX})…` : 'Cargando…'); }, 800); });
    v.addEventListener('canplay', () => { clearTimeout(waitT); if (Player.played) Player.status(false); });
    v.addEventListener('error', () => {
      if (!Player.item || Player.engine !== 'native') return;
      const err = v.error;
      Player.fail('Nativo: ' + (err ? 'código ' + err.code : 'error'));
    });
    v.addEventListener('ended', () => {
      if (!Player.item) return;
      if (Player.isLive()) { Player.reconnect('Fin del stream'); return; }
      addHistory(Player.item, v.duration || 0, v.duration || 0);
      if (Player.item.kind === 'series') {
        const i = Player.ctx.findIndex(x => x.id === Player.item.id);
        if (i >= 0 && i < Player.ctx.length - 1) { toast('Siguiente episodio'); Player.open(Player.ctx[i + 1], Player.ctx); return; }
      }
      Player.status('Reproducción terminada', false);
    });
    v.addEventListener('volumechange', () => Player.updateVolUI());
    v.addEventListener('durationchange', () => Player.updateProgress());
  })();

  /* -------- controles */
  $('pBack').onclick = () => Player.close();
  $('pPlay').onclick = () => Player.togglePlay();
  $('pPrev').onclick = () => Player.zap(-1);
  $('pNext').onclick = () => Player.zap(1);
  $('pRew').onclick = () => Player.seekBy(-10);
  $('pFwd').onclick = () => Player.seekBy(10);
  $('pMute').onclick = () => {
    const v = Player.video;
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) v.volume = 0.5;
    S.settings.muted = v.muted;
    saveSettings();
  };
  $('pVol').oninput = e => {
    const v = Player.video;
    v.volume = e.target.value / 100;
    v.muted = v.volume === 0;
    S.settings.volume = v.volume;
    S.settings.muted = v.muted;
    Player.updateVolUI();
  };
  $('pVol').onchange = () => saveSettings();
  $('pSeek').oninput = e => {
    Player.seeking = true;
    const d = Player.video.duration;
    e.target.style.setProperty('--p', (e.target.value / 10) + '%');
    if (isFinite(d)) $('pCur').textContent = fmtTime(e.target.value / 1000 * d);
  };
  $('pSeek').onchange = e => {
    const d = Player.video.duration;
    if (isFinite(d)) Player.video.currentTime = e.target.value / 1000 * d;
    Player.seeking = false;
  };
  $('pAspect').onclick = () => Player.setAspect((S.settings.aspect || 0) + 1);
  $('pPip').onclick = () => Player.pip();
  $('pFull').onclick = () => Player.toggleFull();
  $('pVlc').onclick = () => Player.openVlc();
  $('pFav').onclick = () => {
    const it = Player.item;
    if (!it) return;
    if (it.showId) {
      const sh = S.shows.find(s => s.id === it.showId) || (epState && epState.show);
      if (sh) toggleFav(sh);
    } else toggleFav(it);
    $('pFav').classList.toggle('on', !!(S.favSet.has(it.id) || (it.showId && S.favSet.has(it.showId))));
  };
  $('player').addEventListener('mousemove', () => Player.showUI());
  $('player').addEventListener('touchstart', () => Player.showUI(), { passive: true });
  $('videoWrap').addEventListener('click', () => { if (Player.uiVisible()) Player.togglePlay(); Player.showUI(); });
  $('videoWrap').addEventListener('dblclick', () => Player.toggleFull());
  window.mambaPip = on => { $('player').classList.toggle('idle', !!on); };

  /* =================================================================== D-PAD / SPATIAL NAV */
  const body = document.body;
  window.addEventListener('mousemove', () => body.classList.remove('dpad'), { passive: true });
  window.addEventListener('touchstart', () => body.classList.remove('dpad'), { passive: true });

  function navScope() {
    const t = topModal();
    if (t) return $(t);
    if (!$('player').hidden) return $('player');
    if ($('sidebar').classList.contains('open')) return $('sidebar');
    return $('app');
  }
  function visible(el) {
    if (el.disabled || el.hidden) return false;
    if (el.closest('[hidden]')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function focusables(scope) {
    return qsa('[data-nav]', scope).filter(visible);
  }
  function moveFocus(dir) {
    const scope = navScope();
    const cur = document.activeElement;
    const list = focusables(scope);
    if (!list.length) return false;
    if (!cur || cur === document.body || !scope.contains(cur)) {
      const first = scope.querySelector('.card[data-nav]') || scope.querySelector('.active[data-nav]') || list[0];
      first.focus();
      first.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    }
    const r = cur.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const REGION = '.modal-box, .player-ui, .topbar, .sidebar, .content';
    const region = cur.closest(REGION);
    let best = null, bestScore = Infinity;
    let bestOv = null, bestOvScore = Infinity;
    for (const el of list) {
      if (el === cur || el.contains(cur) || cur.contains(el)) continue;
      const c = el.getBoundingClientRect();
      const ex = c.left + c.width / 2, ey = c.top + c.height / 2;
      let main, cross, overlap;
      if (dir === 'right') { if (c.left < r.right - r.width * 0.3 || ex <= cx) continue; main = Math.max(0, c.left - r.right); cross = Math.abs(ey - cy); overlap = c.top < r.bottom && c.bottom > r.top; }
      else if (dir === 'left') { if (c.right > r.left + r.width * 0.3 || ex >= cx) continue; main = Math.max(0, r.left - c.right); cross = Math.abs(ey - cy); overlap = c.top < r.bottom && c.bottom > r.top; }
      else if (dir === 'down') { if (c.top < r.bottom - r.height * 0.3 || ey <= cy) continue; main = Math.max(0, c.top - r.bottom); cross = Math.abs(ex - cx); overlap = c.left < r.right && c.right > r.left; }
      else { if (c.bottom > r.top + r.height * 0.3 || ey >= cy) continue; main = Math.max(0, r.top - c.bottom); cross = Math.abs(ex - cx); overlap = c.left < r.right && c.right > r.left; }
      const score = main + cross * (overlap ? 0.5 : 2.5) + (overlap ? 0 : 60);
      if (overlap && score < bestOvScore) { bestOvScore = score; bestOv = el; }
      // Sin solape: en vertical solo dentro de la misma zona (evita saltar de la rejilla a la barra lateral)
      const vertical = dir === 'up' || dir === 'down';
      if (!overlap && vertical && region && el.closest(REGION) !== region && !(dir === 'up' && el.closest('.topbar'))) continue;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (bestOv) best = bestOv;
    if (!best) return false;
    best.focus({ preventScroll: true });
    best.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (best.classList.contains('card')) {
      const content = $('content');
      const br = best.getBoundingClientRect(), cr = content.getBoundingClientRect();
      if (br.bottom > cr.bottom - 20) content.scrollTop += br.bottom - cr.bottom + 40;
      if (br.top < cr.top + 10) content.scrollTop -= cr.top - br.top + 40;
    }
    return true;
  }

  /** Volver: true si se gestionó (Android no cierra la app). */
  window.mambaBack = function () {
    if (pinState && !$('mPin').hidden) { closeModal('mPin'); return true; }
    const t = topModal();
    if (t) { if (!$(t).dataset.locked) closeModal(t); return true; }
    if (!$('player').hidden) { Player.close(); return true; }
    if ($('sidebar').classList.contains('open')) { closeSidebar(); return true; }
    if (S.query) { $('search').value = ''; S.query = ''; $('searchClear').hidden = true; render(); return true; }
    if (S.cat !== '__all') { S.cat = '__all'; render(); return true; }
    if (S.tab !== 'live') { setTab('live'); return true; }
    return false;
  };

  const KEY = {
    LEFT: ['ArrowLeft', 'Left'], RIGHT: ['ArrowRight', 'Right'], UP: ['ArrowUp', 'Up'], DOWN: ['ArrowDown', 'Down'],
    BACK: ['Escape', 'GoBack', 'BrowserBack', 'Back'],
    OK: ['Enter', 'NumpadEnter', 'Select', 'Accept']
  };
  const isKey = (e, k) => KEY[k].includes(e.key);

  let okHold = null;
  document.addEventListener('keydown', e => {
    const k = e.key;
    const el = document.activeElement;
    const tag = el && el.tagName;
    const typing = tag === 'INPUT' && !['checkbox', 'range', 'file', 'button'].includes(el.type) || tag === 'TEXTAREA';
    const arrow = isKey(e, 'LEFT') || isKey(e, 'RIGHT') || isKey(e, 'UP') || isKey(e, 'DOWN');
    if (arrow) body.classList.add('dpad');

    // PIN con teclado numérico
    if (!$('mPin').hidden && pinState) {
      if (/^\d$/.test(k)) { pinKey(k); e.preventDefault(); return; }
      if (k === 'Backspace') { pinKey('del'); e.preventDefault(); return; }
    }

    // Atrás
    if (isKey(e, 'BACK') || (k === 'Backspace' && !typing) || e.keyCode === 4 || e.keyCode === 10009 || e.keyCode === 461) {
      if (typing && k === 'Escape' && el.value) { el.value = ''; el.dispatchEvent(new Event('input')); e.preventDefault(); return; }
      if (window.mambaBack()) e.preventDefault();
      return;
    }

    // ----- Reproductor
    if (!$('player').hidden && !topModal()) {
      const live = Player.isLive();
      const media = {
        MediaPlayPause: () => Player.togglePlay(), MediaPlay: () => Player.video.play(), MediaPause: () => Player.video.pause(),
        MediaStop: () => Player.close(), MediaTrackNext: () => Player.zap(1), MediaTrackPrevious: () => Player.zap(-1),
        MediaFastForward: () => Player.seekBy(30), MediaRewind: () => Player.seekBy(-30),
        ChannelUp: () => Player.zap(-1), ChannelDown: () => Player.zap(1), PageUp: () => Player.zap(-1), PageDown: () => Player.zap(1)
      };
      if (media[k]) { media[k](); Player.showUI(); e.preventDefault(); return; }
      if (e.keyCode === 166) { Player.zap(-1); e.preventDefault(); return; }
      if (e.keyCode === 167) { Player.zap(1); e.preventDefault(); return; }
      if (/^\d$/.test(k) && live && !typing) { Player.zapNumber(k); e.preventDefault(); return; }
      if (!typing && (k === ' ' || k === 'k')) { Player.togglePlay(); Player.showUI(); e.preventDefault(); return; }
      if (!typing && k === 'm') { $('pMute').click(); return; }
      if (!typing && k === 'f') { Player.toggleFull(); return; }
      if (!Player.uiVisible()) {
        // UI oculta: atajos de mando
        if (live && isKey(e, 'UP')) { Player.zap(-1); e.preventDefault(); return; }
        if (live && isKey(e, 'DOWN')) { Player.zap(1); e.preventDefault(); return; }
        if (!live && isKey(e, 'LEFT')) { Player.seekBy(-10); Player.showUI(); e.preventDefault(); return; }
        if (!live && isKey(e, 'RIGHT')) { Player.seekBy(10); Player.showUI(); e.preventDefault(); return; }
        Player.showUI();
        $('pPlay').focus({ preventScroll: true });
        e.preventDefault();
        return;
      }
      Player.showUI();
    }

    // ----- Navegación espacial
    if (arrow) {
      if (typing) {
        const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
        const atEnd = el.selectionStart === el.value.length;
        if ((isKey(e, 'LEFT') && !atStart) || (isKey(e, 'RIGHT') && !atEnd)) return;
      }
      if (tag === 'INPUT' && el.type === 'range' && (isKey(e, 'LEFT') || isKey(e, 'RIGHT'))) {
        Player.showUI();
        if (el.id === 'pSeek') {
          Player.seekBy(isKey(e, 'LEFT') ? -10 : 10);
          e.preventDefault();
        }
        return;
      }
      const dir = isKey(e, 'LEFT') ? 'left' : isKey(e, 'RIGHT') ? 'right' : isKey(e, 'UP') ? 'up' : 'down';
      if (moveFocus(dir)) e.preventDefault();
      else if (dir === 'down' && el && el.classList.contains('card')) { renderMore(); if (moveFocus('down')) e.preventDefault(); }
      return;
    }

    // ----- OK sobre tarjetas (mantener = favorito)
    if (isKey(e, 'OK') && el && el.classList.contains('card')) {
      e.preventDefault();
      if (!okHold || okHold.el !== el) okHold = { el, t: Date.now(), done: false };
      else if (e.repeat && !okHold.done && Date.now() - okHold.t > 650) {
        okHold.done = true;
        toggleFav(findById(el.dataset.id));
      }
      return;
    }
    if (isKey(e, 'OK') && el && el.tagName === 'LABEL' && el.classList.contains('file-btn')) {
      el.querySelector('input').click();
      e.preventDefault();
      return;
    }
    // Menú / ContextMenu o tecla "f" sobre tarjeta = favorito
    if ((k === 'ContextMenu' || e.keyCode === 82 && e.altKey || k === 'f' && !typing) && el && el.classList.contains('card')) {
      toggleFav(findById(el.dataset.id));
      e.preventDefault();
      return;
    }
    if (!typing && k === '/' && $('player').hidden && !topModal()) { $('search').focus(); e.preventDefault(); }
  });

  document.addEventListener('keyup', e => {
    if (isKey(e, 'OK') && okHold) {
      const h = okHold;
      okHold = null;
      if (!h.done && document.activeElement === h.el) {
        const it = findById(h.el.dataset.id);
        openItem(it);
      }
    }
  });

  /* =================================================================== EVENTS: main UI */
  $('tabs').addEventListener('click', e => {
    const b = e.target.closest('.tab');
    if (b) setTab(b.dataset.tab);
  });
  $('cats').addEventListener('click', e => {
    const b = e.target.closest('.cat');
    if (b) setCat(b.dataset.cat);
  });
  $('grid').addEventListener('click', e => {
    const card = e.target.closest('.card');
    if (!card) return;
    const it = findById(card.dataset.id);
    if (e.target.closest('.star')) { e.stopPropagation(); toggleFav(it); return; }
    openItem(it);
  });
  $('grid').addEventListener('contextmenu', e => {
    const card = e.target.closest('.card');
    if (!card) return;
    e.preventDefault();
    toggleFav(findById(card.dataset.id));
  });

  const doSearch = debounce(() => {
    S.cat = '__all';
    $('content').scrollTop = 0;
    render();
  }, 120);
  $('search').addEventListener('input', e => {
    S.query = e.target.value;
    $('searchClear').hidden = !S.query;
    doSearch();
  });
  $('searchClear').onclick = () => { $('search').value = ''; S.query = ''; $('searchClear').hidden = true; render(); $('search').focus(); };

  new IntersectionObserver(entries => {
    if (entries.some(en => en.isIntersecting)) renderMore();
  }, { root: $('content'), rootMargin: '600px' }).observe($('sentinel'));

  function openSidebar() { $('sidebar').classList.add('open'); $('scrim').hidden = false; const a = $('sidebar').querySelector('.cat.active'); if (a) a.focus(); }
  function closeSidebar() { $('sidebar').classList.remove('open'); $('scrim').hidden = true; }
  $('btnMenu').onclick = () => $('sidebar').classList.contains('open') ? closeSidebar() : openSidebar();
  $('scrim').onclick = closeSidebar;

  $('btnLists').onclick = () => { renderLists(); openModal('mLists'); };
  $('emptyAdd').onclick = () => { renderLists(); openModal('mLists'); };
  $('btnSettings').onclick = () => { fillSettings(); openModal('mSettings'); };

  /* -------- gestor de listas */
  qsa('.seg-btn').forEach(b => b.addEventListener('click', () => {
    qsa('.seg-btn').forEach(x => x.classList.toggle('active', x === b));
    qsa('.src-form').forEach(f => { f.hidden = f.dataset.src !== b.dataset.src; });
  }));
  $('listsBox').addEventListener('click', e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const id = b.closest('[data-pl]').dataset.pl;
    ({ activate, refresh: refreshPlaylist, rename: renamePlaylist, delete: deletePlaylist, export: exportPlaylist })[b.dataset.act](id);
  });
  $('fUrl').onsubmit = async e => {
    e.preventDefault();
    const f = e.target;
    const url = f.url.value.trim();
    const name = f.name.value.trim();
    const xt = P.xtreamFromUrl(url);
    let ok;
    if (xt) {
      toast('Detectada cuenta Xtream: separando Live / Películas / Series');
      ok = await addPlaylist({ type: 'xtream', name: name || 'Xtream ' + new URL(xt.server).hostname, xtream: Object.assign(xt, { live: true, vod: true, series: true, output: 'm3u8' }) });
    } else {
      let host = 'Lista';
      try { host = new URL(url).hostname; } catch (er) { return toast('URL no válida', 'err'); }
      ok = await addPlaylist({ type: 'url', name: name || host, url });
    }
    if (ok) { f.reset(); closeModal('mLists'); }
  };
  $('fFile').onsubmit = async e => {
    e.preventDefault();
    const f = e.target;
    const file = f.file.files[0];
    if (!file) return toast('Elige un archivo', 'err');
    loader('Leyendo archivo…', 0.02);
    const text = await file.text();
    const ok = await addPlaylist({ type: 'file', name: f.name.value.trim() || file.name.replace(/\.[^.]+$/, ''), fileName: file.name }, text);
    if (ok) { f.reset(); closeModal('mLists'); }
  };
  $('fXtream').onsubmit = async e => {
    e.preventDefault();
    const f = e.target;
    const x = {
      server: P.xtreamBase(f.server.value), user: f.user.value.trim(), pass: f.pass.value.trim(),
      live: f.live.checked, vod: f.vod.checked, series: f.series.checked, output: f.output.value
    };
    if (!x.live && !x.vod && !x.series) return toast('Marca al menos una sección', 'err');
    let host = x.server;
    try { host = new URL(x.server).hostname; } catch (er) { return toast('Servidor no válido', 'err'); }
    const ok = await addPlaylist({ type: 'xtream', name: f.name.value.trim() || host, xtream: x });
    if (ok) { f.reset(); f.live.checked = f.vod.checked = f.series.checked = true; closeModal('mLists'); }
  };

  /* -------- episodios */
  $('epSeasons').addEventListener('click', e => {
    const b = e.target.closest('.season');
    if (!b) return;
    epState.season = parseInt(b.dataset.season, 10);
    renderSeasons();
    const first = $('epList').querySelector('.episode');
    if (body.classList.contains('dpad')) (qsa('.season.active')[0] || first).focus();
  });
  $('epList').addEventListener('click', e => {
    const b = e.target.closest('.episode');
    if (!b || !epState) return;
    const ep = epState.episodes.find(x => x.id === b.dataset.ep);
    closeModal('mEpisodes');
    Player.open(ep, epState.episodes);
  });

  /* -------- PIN */
  $('pinPad').addEventListener('click', e => {
    const b = e.target.closest('[data-k]');
    if (b) pinKey(b.dataset.k);
  });

  /* -------- ajustes */
  const setS = (k, v) => { S.settings[k] = v; saveSettings(); };
  $('sEngine').onchange = e => setS('engine', e.target.value);
  $('sBuffer').onchange = e => setS('buffer', Number(e.target.value));
  $('sProxy').onchange = e => setS('proxy', e.target.value.trim());
  $('sProxyStreams').onchange = e => setS('proxyStreams', e.target.checked);
  $('sUA').onchange = e => { setS('ua', e.target.value.trim()); applyUA(); toast('User-Agent guardado'); };
  $('sEpg').onchange = e => setS('epgUrl', e.target.value.trim());
  $('sAutoplayLast').onchange = e => setS('autoplayLast', e.target.checked);
  $('sShowEpgCards').onchange = e => { setS('showEpgCards', e.target.checked); render(); };
  $('sEpgLoad').onclick = () => { S.settings.epgUrl = $('sEpg').value.trim(); saveSettings(); loadEpg(true); };
  $('sEpgClear').onclick = async () => { S.epg = null; await DB.kvSet('epg', null); updateEpgInfo(); render(); toast('Guía borrada'); };
  $('sPinSet').onclick = () => setPin();
  $('sPinRemove').onclick = async () => {
    if (!(await verifyPin('Introduce el PIN para desactivarlo'))) return;
    S.settings.pinHash = '';
    S.unlocked = false;
    saveSettings();
    fillParental();
    render();
    toast('Control parental desactivado');
  };
  $('sLockNow').onclick = async () => {
    if (S.unlocked) { S.unlocked = false; toast('Contenido bloqueado'); }
    else if (await verifyPin('Introduce el PIN para desbloquear')) { S.unlocked = true; toast('Desbloqueado hasta cerrar la app', 'ok'); }
    fillParental();
    render();
  };
  $('sAutoAdult').onchange = async e => {
    if (!(await guardSettingsChange())) { e.target.checked = S.settings.autoAdult; return; }
    setS('autoAdult', e.target.checked);
    renderBlockList();
    render();
  };
  $('sBlockFilter').oninput = debounce(renderBlockList, 150);
  $('sBlockList').addEventListener('change', async e => {
    const cb = e.target.closest('input[data-group]');
    if (!cb) return;
    if (!(await guardSettingsChange())) { cb.checked = !cb.checked; return; }
    const g = cb.dataset.group;
    const set = new Set(S.settings.blocked);
    if (cb.checked) set.add(g); else set.delete(g);
    setS('blocked', Array.from(set));
    render();
  });
  $('sBackup').onclick = () => backup();
  $('sRestore').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) restore(f); };
  $('sClearHistory').onclick = async () => {
    if (!(await ask('¿Borrar todo el historial de recientes?', { confirm: true }))) return;
    S.history = []; saveHistory(); render(); toast('Recientes borrados');
  };
  $('sClearFavs').onclick = async () => {
    if (!(await ask('¿Borrar todos los favoritos?', { confirm: true }))) return;
    S.favs = []; S.favSet = new Set(); saveFavs(); render(); toast('Favoritos borrados');
  };
  $('sCheckUpdate').onclick = () => window.MambaUpdater && MambaUpdater.check(true);

  // minuto a minuto: refrescar EPG visible
  setInterval(() => {
    if (!S.epg) return;
    if (!$('player').hidden) Player.updateEpg();
  }, 60000);

  /* =================================================================== PUBLIC */
  window.MambaApp = { toast, openModal, closeModal, get state() { return S; }, player: Player };

  /* =================================================================== BOOT */
  async function boot() {
    try {
      const [settings, favs, history, epg] = await Promise.all([
        DB.kvGet('settings'), DB.kvGet('favs'), DB.kvGet('history'), DB.kvGet('epg')
      ]);
      S.settings = Object.assign({}, DEFAULTS, settings || {});
      if (!Array.isArray(S.settings.blocked)) S.settings.blocked = [];
      S.favs = Array.isArray(favs) ? favs : [];
      S.favSet = new Set(S.favs.map(f => f.id));
      S.history = Array.isArray(history) ? history : [];
      if (epg && epg.programmes) S.epg = epg;
      await loadPlaylists();
    } catch (e) {
      console.error(e);
      toast('No se pudo abrir el almacenamiento local: ' + e.message, 'err');
    }
    applyUA();

    const tv = (NATIVE && NATIVE.isTv && NATIVE.isTv()) || /Android TV|AFT|BRAVIA|SMART-TV|SmartTV|GoogleTV|Tizen|Web0S/i.test(navigator.userAgent);
    if (tv) body.classList.add('tv', 'dpad');

    render();
    if (window.MambaUpdater) await MambaUpdater.loadCurrent();
    $('sVersion').textContent = 'v' + ((window.MambaUpdater && MambaUpdater.current.version) || '');

    if (tv || body.classList.contains('dpad')) {
      const first = document.querySelector('.card') || document.querySelector('.tab.active');
      if (first) first.focus();
    }
    if (S.settings.autoplayLast && S.settings.lastPlayed && S.settings.lastPlayed.url) {
      openItem(S.settings.lastPlayed, null);
    }
    // EPG automática si hay URL y la caché tiene > 12 h
    if ((S.settings.epgUrl || suggestedEpgUrl()) && (!S.epg || Date.now() - S.epg.loadedAt > 12 * 3600e3)) {
      if (S.settings.epgUrl) loadEpg(false);
    }
    setTimeout(() => window.MambaUpdater && MambaUpdater.check(false), 2500);

    // Service Worker (solo web)
    if (!IS_NATIVE && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW', err));
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || reloaded) return;
        reloaded = true;
        if ($('player').hidden) location.reload();
      });
    }
  }

  boot();
})();
