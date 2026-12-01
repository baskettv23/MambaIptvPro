/* =========================================================
   MAMBA IPTV PRO — updater.js
   Lee version.json local (versión instalada) y el remoto publicado en GitHub Pages.
   Si hay una versión más nueva muestra el modal con changelog y enlace a la APK.
   ========================================================= */
(function (global) {
  'use strict';

  const REMOTE_URL = 'https://baskettv23.github.io/MambaIptvPro/version.json';
  const RELEASES_URL = 'https://github.com/baskettv23/MambaIptvPro/releases/latest';
  const SNOOZE_KEY = 'mamba.update.snooze';
  const SNOOZE_MS = 12 * 3600e3;

  let current = { version: '0.0.0', versionCode: 0 };
  let latest = null;

  function cmp(a, b) {
    const pa = String(a || '0').replace(/^v/i, '').split(/[.\-+]/).map(n => parseInt(n, 10) || 0);
    const pb = String(b || '0').replace(/^v/i, '').split(/[.\-+]/).map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }

  async function getJson(url) {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(url + sep + 't=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  function storeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function storeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* sin storage */ } }

  async function loadCurrent() {
    try {
      const local = await getJson('version.json');
      current = local;
    } catch (e) { /* usa valores por defecto */ }
    const nativeV = global.MambaNative && global.MambaNative.getVersion ? global.MambaNative.getVersion() : '';
    if (nativeV) current.version = nativeV;
    return current;
  }

  function isNewer(remote) {
    if (!remote) return false;
    if (remote.versionCode && current.versionCode) return Number(remote.versionCode) > Number(current.versionCode) || cmp(remote.version, current.version) > 0;
    return cmp(remote.version, current.version) > 0;
  }

  function openExternal(url) {
    if (global.MambaNative && global.MambaNative.openUrl) {
      if (global.MambaNative.openUrl(url)) return;
    }
    global.open(url, '_blank', 'noopener');
  }

  function show(remote) {
    const $ = id => document.getElementById(id);
    $('uCur').textContent = 'v' + current.version;
    $('uNew').textContent = 'v' + remote.version;
    $('uDate').textContent = remote.date ? 'Publicada: ' + remote.date + (remote.mandatory ? ' · Actualización obligatoria' : '') : '';
    const ul = $('uLog');
    ul.innerHTML = '';
    const log = Array.isArray(remote.changelog) ? remote.changelog : String(remote.changelog || '').split('\n');
    log.filter(Boolean).forEach(line => {
      const li = document.createElement('li');
      li.textContent = String(line).replace(/^[-*•]\s*/, '');
      ul.appendChild(li);
    });
    $('uLater').hidden = !!remote.mandatory;
    $('uGet').onclick = () => openExternal(remote.apk || RELEASES_URL);
    $('uLater').onclick = () => {
      storeSet(SNOOZE_KEY, JSON.stringify({ v: remote.version, t: Date.now() }));
      global.MambaApp && global.MambaApp.closeModal('mUpdate');
    };
    if (global.MambaApp) global.MambaApp.openModal('mUpdate', { locked: !!remote.mandatory });
  }

  /**
   * @param {boolean} manual  true = el usuario pulsó "Buscar actualización"
   */
  async function check(manual) {
    await loadCurrent();
    try {
      latest = await getJson(REMOTE_URL);
    } catch (e) {
      if (manual && global.MambaApp) global.MambaApp.toast('No se pudo comprobar la actualización', 'err');
      return null;
    }
    if (isNewer(latest)) {
      if (!manual && !latest.mandatory) {
        try {
          const sn = JSON.parse(storeGet(SNOOZE_KEY) || 'null');
          if (sn && sn.v === latest.version && Date.now() - sn.t < SNOOZE_MS) return latest;
        } catch (e) { /* ignorar */ }
      }
      show(latest);
    } else if (manual && global.MambaApp) {
      global.MambaApp.toast('Tienes la última versión (v' + current.version + ')', 'ok');
    }
    return latest;
  }

  global.MambaUpdater = {
    check,
    loadCurrent,
    get current() { return current; },
    get latest() { return latest; },
    compare: cmp,
    REMOTE_URL,
    RELEASES_URL
  };
})(window);
