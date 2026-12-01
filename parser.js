/* =========================================================
   MAMBA IPTV PRO — parser.js
   M3U por lotes, Xtream Codes → items/M3U, XMLTV (EPG), utilidades.
   ========================================================= */
(function (global) {
  'use strict';

  const yieldUI = () => new Promise(r => setTimeout(r, 0));

  /** Normaliza para búsqueda: sin acentos, minúsculas, espacios compactados. */
  function normalize(str) {
    return String(str || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9ñ+]+/g, ' ')
      .trim();
  }

  /** Hash FNV-1a 32 bits → base36. */
  function hash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(36);
  }

  const MOVIE_EXT = /\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v|mpg|mpeg|divx)(\?|$)/i;
  const SERIES_GROUP = /(serie|series|temporada|season|novela|telenovela|anime|tv show|tvshow|show tv|doramas?)/i;
  const MOVIE_GROUP = /(pelicula|peliculas|movie|movies|film|films|cine|vod|estreno|estrenos|cinema|4k movies)/i;
  const EP_RX = [
    /^(.*?)[\s._\-|:]*\bs(\d{1,2})\s*[._\-]?\s*e(\d{1,4})\b/i,
    /^(.*?)[\s._\-|:]*\b(\d{1,2})x(\d{1,3})\b/i,
    /^(.*?)[\s._\-|:]*\b(?:temporada|temp|season)\s*(\d{1,2})\D{1,12}?(?:capitulo|cap|episodio|ep|episode)\s*(\d{1,4})/i
  ];

  /** Extrae {show, season, episode} de un título de episodio o null. */
  function episodeInfo(name) {
    const n = String(name || '');
    for (const rx of EP_RX) {
      const m = n.match(rx);
      if (m) {
        const show = (m[1] || '').replace(/[\s._\-|:]+$/, '').trim() || n;
        return { show, season: parseInt(m[2], 10) || 1, episode: parseInt(m[3], 10) || 0 };
      }
    }
    return null;
  }

  /** Decide si un item es live / movie / series. */
  function detectKind(item) {
    const url = item.url || '';
    const g = normalize(item.group);
    if (/\/series\//i.test(url)) return 'series';
    if (/\/movie\//i.test(url)) return 'movie';
    if (/\/live\//i.test(url)) return 'live';
    const isFile = MOVIE_EXT.test(url);
    if (SERIES_GROUP.test(g) && (isFile || episodeInfo(item.name))) return 'series';
    if (isFile) return episodeInfo(item.name) ? 'series' : 'movie';
    if (MOVIE_GROUP.test(g) && !/\.m3u8|\.ts(\?|$)/i.test(url)) return 'movie';
    return 'live';
  }

  const ATTR_RX = /([a-zA-Z0-9_\-]+)\s*=\s*"([^"]*)"/g;

  /** Separa la línea #EXTINF en duración, atributos y título. */
  function parseExtinf(line) {
    let body = line.slice(line.indexOf(':') + 1);
    // el título está tras la última coma fuera de comillas
    let inQ = false, cut = -1;
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c === '"') inQ = !inQ;
      else if (c === ',' && !inQ) { cut = i; break; }
    }
    const head = cut >= 0 ? body.slice(0, cut) : body;
    const title = cut >= 0 ? body.slice(cut + 1).trim() : '';
    const attrs = {};
    let m;
    ATTR_RX.lastIndex = 0;
    while ((m = ATTR_RX.exec(head))) attrs[m[1].toLowerCase()] = m[2].trim();
    const dur = parseFloat(head.trim().split(/\s+/)[0]);
    return { duration: isNaN(dur) ? -1 : dur, attrs, title };
  }

  /**
   * Parser M3U por lotes (no bloquea la UI).
   * @returns {Promise<{items:Array, epgUrl:string, total:number}>}
   */
  async function parseM3U(text, opts = {}) {
    const batch = opts.batch || 2500;
    const onProgress = opts.onProgress || (() => {});
    const forcedKind = opts.kind || null;
    const src = String(text || '').replace(/^﻿/, '');
    const lines = src.split(/\r?\n/);
    const items = [];
    const seen = new Set();
    let epgUrl = '';
    let cur = null;
    let opt = {};
    let extgrp = '';

    if (!/^\s*#EXTM3U/i.test(src) && !/#EXTINF/i.test(src)) {
      // Lista "plana": una URL por línea
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (/^(https?|rtmp|rtsp|udp|rtp):\/\//i.test(l)) {
          const name = decodeURIComponent(l.split('/').pop().split('?')[0] || 'Canal ' + (items.length + 1));
          items.push(makeItem({ name, url: l, group: 'Sin categoría' }, forcedKind, seen));
        }
      }
      return { items: items.filter(Boolean), epgUrl, total: items.length };
    }

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const line = raw.trim();
      if (!line) continue;

      if (line[0] === '#') {
        const up = line.slice(0, 12).toUpperCase();
        if (up.startsWith('#EXTM3U')) {
          const m = line.match(/(?:url-tvg|x-tvg-url|tvg-url)\s*=\s*"([^"]+)"/i);
          if (m) epgUrl = m[1].split(',')[0].trim();
        } else if (up.startsWith('#EXTINF')) {
          const p = parseExtinf(line);
          cur = {
            name: p.attrs['tvg-name'] && !p.title ? p.attrs['tvg-name'] : (p.title || p.attrs['tvg-name'] || 'Sin nombre'),
            tvgId: p.attrs['tvg-id'] || '',
            tvgName: p.attrs['tvg-name'] || '',
            logo: p.attrs['tvg-logo'] || p.attrs['logo'] || '',
            group: p.attrs['group-title'] || '',
            chno: p.attrs['tvg-chno'] || p.attrs['channel-number'] || '',
            catchup: p.attrs['catchup'] || p.attrs['catchup-type'] || '',
            catchupDays: p.attrs['catchup-days'] || p.attrs['timeshift'] || '',
            catchupSource: p.attrs['catchup-source'] || '',
            duration: p.duration,
            ua: p.attrs['user-agent'] || '',
            referer: p.attrs['referrer'] || p.attrs['referer'] || ''
          };
          if (!cur.group && extgrp) cur.group = extgrp;
        } else if (up.startsWith('#EXTGRP')) {
          extgrp = line.slice(line.indexOf(':') + 1).trim();
          if (cur && !cur.group) cur.group = extgrp;
        } else if (up.startsWith('#EXTVLCOPT')) {
          const kv = line.slice(line.indexOf(':') + 1);
          const eq = kv.indexOf('=');
          if (eq > 0) opt[kv.slice(0, eq).trim().toLowerCase()] = kv.slice(eq + 1).trim();
        }
      } else if (cur) {
        let url = line;
        // Sintaxis "url|User-Agent=...&Referer=..." (Kodi)
        const pipe = url.indexOf('|');
        if (pipe > 0) {
          const extra = url.slice(pipe + 1);
          url = url.slice(0, pipe);
          extra.split('&').forEach(kv => {
            const [k, v] = kv.split('=');
            if (!k || v == null) return;
            const lk = k.toLowerCase();
            try {
              if (lk === 'user-agent') cur.ua = decodeURIComponent(v);
              if (lk === 'referer' || lk === 'referrer') cur.referer = decodeURIComponent(v);
            } catch (e) { /* valor mal codificado */ }
          });
        }
        if (opt['http-user-agent'] && !cur.ua) cur.ua = opt['http-user-agent'];
        if (opt['http-referrer'] && !cur.referer) cur.referer = opt['http-referrer'];
        cur.url = url;
        const it = makeItem(cur, forcedKind, seen);
        if (it) items.push(it);
        cur = null; opt = {};
      }

      if (i % batch === 0) {
        onProgress(i / lines.length, items.length);
        await yieldUI();
      }
    }
    onProgress(1, items.length);
    return { items, epgUrl, total: items.length };
  }

  function makeItem(c, forcedKind, seen) {
    if (!c.url) return null;
    const group = (c.group || 'Sin categoría').trim() || 'Sin categoría';
    const item = {
      id: hash(c.url + '|' + c.name),
      name: String(c.name).trim(),
      url: c.url.trim(),
      logo: c.logo || '',
      group,
      tvgId: c.tvgId || '',
      tvgName: c.tvgName || ''
    };
    if (c.chno) item.chno = c.chno;
    if (c.ua) item.ua = c.ua;
    if (c.referer) item.referer = c.referer;
    if (c.catchup) { item.catchup = c.catchup; item.catchupDays = c.catchupDays; item.catchupSource = c.catchupSource; }
    item.kind = forcedKind || detectKind(item);
    if (item.kind === 'series') {
      const ep = episodeInfo(item.name);
      if (ep) { item.show = ep.show; item.season = ep.season; item.episode = ep.episode; }
      else { item.show = item.name; item.season = 1; item.episode = 0; }
    }
    if (seen.has(item.id)) item.id = item.id + '_' + seen.size.toString(36);
    seen.add(item.id);
    item.s = normalize(item.name + ' ' + (item.tvgName && item.tvgName !== item.name ? item.tvgName : ''));
    return item;
  }

  /* ------------------------------------------------------------------ Xtream Codes */
  function xtreamBase(server) {
    let s = String(server || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    s = s.replace(/\/(player_api\.php|get\.php|c)(\?.*)?$/i, '');
    return s;
  }

  /** Extrae servidor/usuario/clave de una URL get.php?username=&password= */
  function xtreamFromUrl(url) {
    try {
      const u = new URL(url);
      const user = u.searchParams.get('username');
      const pass = u.searchParams.get('password');
      if (user && pass && /get\.php|player_api\.php/i.test(u.pathname)) {
        return { server: u.origin, user, pass };
      }
    } catch (e) { /* no es URL */ }
    return null;
  }

  function apiUrl(x, action, extra) {
    const b = xtreamBase(x.server);
    let u = `${b}/player_api.php?username=${encodeURIComponent(x.user)}&password=${encodeURIComponent(x.pass)}`;
    if (action) u += `&action=${action}`;
    if (extra) u += '&' + extra;
    return u;
  }

  /**
   * Convierte una cuenta Xtream en items (live / movie / series separados).
   * @param {object} x {server,user,pass,live,vod,series,output}
   * @param {function(string):Promise<any>} fetchJson
   */
  async function xtreamToItems(x, fetchJson, onProgress = () => {}) {
    const base = xtreamBase(x.server);
    const U = encodeURIComponent(x.user), P = encodeURIComponent(x.pass);
    onProgress(0.02, 'Autenticando…');
    const auth = await fetchJson(apiUrl(x));
    if (!auth || !auth.user_info) throw new Error('Respuesta Xtream no válida');
    if (String(auth.user_info.auth) === '0') throw new Error('Usuario o contraseña incorrectos');
    if (auth.user_info.status && !/active/i.test(auth.user_info.status)) throw new Error('Cuenta ' + auth.user_info.status);
    const formats = (auth.user_info.allowed_output_formats || []).map(String);
    let ext = x.output || 'm3u8';
    if (formats.length && !formats.includes(ext)) ext = formats.includes('m3u8') ? 'm3u8' : (formats[0] || 'ts');

    const items = [];
    const seen = new Set();
    const catMap = list => {
      const m = {};
      (Array.isArray(list) ? list : []).forEach(c => { m[c.category_id] = c.category_name; });
      return m;
    };
    const push = it => {
      if (seen.has(it.id)) it.id += '_' + seen.size.toString(36);
      seen.add(it.id);
      it.s = normalize(it.name);
      items.push(it);
    };

    if (x.live !== false) {
      onProgress(0.1, 'Canales en directo…');
      const [cats, streams] = await Promise.all([
        fetchJson(apiUrl(x, 'get_live_categories')),
        fetchJson(apiUrl(x, 'get_live_streams'))
      ]);
      const cm = catMap(cats);
      (Array.isArray(streams) ? streams : []).forEach(s => push({
        id: 'xl' + s.stream_id,
        name: String(s.name || 'Canal ' + s.stream_id).trim(),
        url: `${base}/live/${U}/${P}/${s.stream_id}.${ext}`,
        logo: s.stream_icon || '',
        group: cm[s.category_id] || 'Sin categoría',
        tvgId: s.epg_channel_id || '',
        tvgName: s.name || '',
        chno: s.num ? String(s.num) : '',
        kind: 'live',
        xid: s.stream_id,
        archive: s.tv_archive ? Number(s.tv_archive_duration || 0) : 0
      }));
      await yieldUI();
    }
    if (x.vod !== false) {
      onProgress(0.45, 'Películas…');
      const [cats, streams] = await Promise.all([
        fetchJson(apiUrl(x, 'get_vod_categories')),
        fetchJson(apiUrl(x, 'get_vod_streams'))
      ]);
      const cm = catMap(cats);
      (Array.isArray(streams) ? streams : []).forEach(s => push({
        id: 'xm' + s.stream_id,
        name: String(s.name || 'Película ' + s.stream_id).trim(),
        url: `${base}/movie/${U}/${P}/${s.stream_id}.${s.container_extension || 'mp4'}`,
        logo: s.stream_icon || '',
        group: cm[s.category_id] || 'Sin categoría',
        tvgId: '', tvgName: '',
        kind: 'movie',
        xid: s.stream_id,
        rating: s.rating || ''
      }));
      await yieldUI();
    }
    if (x.series !== false) {
      onProgress(0.75, 'Series…');
      const [cats, list] = await Promise.all([
        fetchJson(apiUrl(x, 'get_series_categories')),
        fetchJson(apiUrl(x, 'get_series'))
      ]);
      const cm = catMap(cats);
      (Array.isArray(list) ? list : []).forEach(s => push({
        id: 'xs' + s.series_id,
        name: String(s.name || 'Serie ' + s.series_id).trim(),
        url: '',
        logo: s.cover || '',
        group: cm[s.category_id] || 'Sin categoría',
        tvgId: '', tvgName: '',
        kind: 'series',
        isShow: true,
        seriesId: s.series_id,
        plot: s.plot || '',
        rating: s.rating || '',
        year: s.releaseDate || s.release_date || ''
      }));
    }
    onProgress(1, 'Listo');
    return { items, info: { exp: auth.user_info.exp_date, maxCon: auth.user_info.max_connections, formats, ext } };
  }

  /** Episodios de una serie Xtream. */
  async function xtreamSeriesInfo(x, seriesId, fetchJson) {
    const base = xtreamBase(x.server);
    const U = encodeURIComponent(x.user), P = encodeURIComponent(x.pass);
    const data = await fetchJson(apiUrl(x, 'get_series_info', 'series_id=' + encodeURIComponent(seriesId)));
    const out = [];
    const eps = data && data.episodes ? data.episodes : {};
    const groups = Array.isArray(eps) ? { 1: eps.flat ? eps.flat() : eps } : eps;
    Object.keys(groups).forEach(season => {
      (groups[season] || []).forEach(e => {
        const sn = parseInt(e.season || season, 10) || 1;
        const en = parseInt(e.episode_num, 10) || 0;
        out.push({
          id: 'xe' + e.id,
          name: e.title || `T${sn} E${en}`,
          url: `${base}/series/${U}/${P}/${e.id}.${e.container_extension || 'mp4'}`,
          logo: (e.info && (e.info.movie_image || e.info.cover_big)) || '',
          season: sn, episode: en,
          duration: e.info && e.info.duration ? e.info.duration : '',
          kind: 'series'
        });
      });
    });
    out.sort((a, b) => a.season - b.season || a.episode - b.episode);
    return { info: (data && data.info) || {}, episodes: out };
  }

  /* ------------------------------------------------------------------ export M3U */
  function esc(v) { return String(v || '').replace(/"/g, "'"); }
  function toM3U(items, epgUrl) {
    const out = [epgUrl ? `#EXTM3U url-tvg="${esc(epgUrl)}"` : '#EXTM3U'];
    for (const it of items) {
      if (!it.url) continue;
      let attrs = `tvg-id="${esc(it.tvgId)}" tvg-name="${esc(it.tvgName || it.name)}" tvg-logo="${esc(it.logo)}" group-title="${esc(it.group)}"`;
      if (it.chno) attrs += ` tvg-chno="${esc(it.chno)}"`;
      if (it.kind && it.kind !== 'live') attrs += ` tvg-type="${it.kind}"`;
      out.push(`#EXTINF:-1 ${attrs},${it.name}`);
      if (it.ua) out.push(`#EXTVLCOPT:http-user-agent=${it.ua}`);
      if (it.referer) out.push(`#EXTVLCOPT:http-referrer=${it.referer}`);
      out.push(it.url);
    }
    return out.join('\n') + '\n';
  }

  /* ------------------------------------------------------------------ XMLTV */
  const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
  function decodeEnt(s) {
    return String(s || '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&(amp|lt|gt|quot|apos);/g, m => ENT[m])
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
      .trim();
  }

  /** "20261201083000 +0100" → epoch ms */
  function xmltvTime(s) {
    const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/);
    if (!m) return 0;
    let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    if (m[7]) {
      const sign = m[7][0] === '-' ? -1 : 1;
      const off = sign * ((+m[7].slice(1, 3)) * 60 + (+m[7].slice(3, 5)));
      t -= off * 60000;
    }
    return t;
  }

  /**
   * Parsea XMLTV conservando solo los canales pedidos y la ventana [ahora-3h, ahora+36h].
   * @param {string} xml
   * @param {Set<string>} wantIds  tvg-id en minúsculas
   * @param {Set<string>} wantNames nombres normalizados
   */
  async function parseXMLTV(xml, wantIds, wantNames, onProgress = () => {}) {
    const now = Date.now();
    const from = now - 3 * 3600e3, to = now + 36 * 3600e3;
    const keepAll = (!wantIds || !wantIds.size) && (!wantNames || !wantNames.size);
    const channels = {};      // xmlId → {names:[]}
    const nameIndex = {};     // nombre normalizado → xmlId
    const wanted = new Set(); // xmlIds a conservar

    const chRx = /<channel\b[^>]*\bid\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/channel>/g;
    const dnRx = /<display-name[^>]*>([\s\S]*?)<\/display-name>/g;
    let m, n = 0;
    while ((m = chRx.exec(xml))) {
      const id = decodeEnt(m[1]);
      const names = [];
      let d; dnRx.lastIndex = 0;
      while ((d = dnRx.exec(m[2]))) names.push(decodeEnt(d[1]));
      channels[id] = { names };
      const lid = id.toLowerCase();
      let keep = keepAll || (wantIds && wantIds.has(lid));
      names.forEach(nm => {
        const k = normalize(nm);
        if (k) { if (!nameIndex[k]) nameIndex[k] = id; if (wantNames && wantNames.has(k)) keep = true; }
      });
      const kid = normalize(id);
      if (kid && !nameIndex[kid]) nameIndex[kid] = id;
      if (keep) wanted.add(id);
      if (++n % 2000 === 0) await yieldUI();
    }
    onProgress(0.3);

    const progs = {};
    const pRx = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
    const aRx = /(\w+)\s*=\s*"([^"]*)"/g;
    const tRx = /<title[^>]*>([\s\S]*?)<\/title>/;
    const dRx = /<desc[^>]*>([\s\S]*?)<\/desc>/;
    const total = xml.length;
    n = 0;
    while ((m = pRx.exec(xml))) {
      aRx.lastIndex = 0;
      const a = {}; let am;
      while ((am = aRx.exec(m[1]))) a[am[1]] = am[2];
      const ch = decodeEnt(a.channel || '');
      if (++n % 3000 === 0) { onProgress(0.3 + 0.7 * (pRx.lastIndex / total)); await yieldUI(); }
      if (!keepAll && !wanted.has(ch)) continue;
      const s = xmltvTime(a.start), e = xmltvTime(a.stop) || s + 3600e3;
      if (e < from || s > to) continue;
      const t = m[2].match(tRx), d = m[2].match(dRx);
      (progs[ch] || (progs[ch] = [])).push({ s, e, t: t ? decodeEnt(t[1]) : '', d: d ? decodeEnt(d[1]).slice(0, 400) : '' });
    }
    Object.values(progs).forEach(l => l.sort((x, y) => x.s - y.s));
    // índice solo de canales conservados para ahorrar memoria
    const idx = {};
    Object.keys(nameIndex).forEach(k => { if (progs[nameIndex[k]]) idx[k] = nameIndex[k]; });
    const ids = {};
    Object.keys(progs).forEach(id => { ids[id.toLowerCase()] = id; });
    onProgress(1);
    return { programmes: progs, nameIndex: idx, idIndex: ids, channels: Object.keys(progs).length, loadedAt: now };
  }

  global.MambaParser = {
    normalize, hash, parseM3U, parseExtinf, detectKind, episodeInfo,
    xtreamBase, xtreamFromUrl, xtreamToItems, xtreamSeriesInfo, toM3U,
    parseXMLTV, xmltvTime
  };
})(typeof window !== 'undefined' ? window : globalThis);
