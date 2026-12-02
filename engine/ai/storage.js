/* AI 答疑助手：配置、历史、面板尺寸的读写。
   配置与面板尺寸留在 localStorage（几十字节，同步读最省事，含 api key）。
   对话历史 26/11/10 起改存 IndexedDB 内容层，键 kb:{项目}:ai:history；
   抽屉里那份兼容裸键只在升级时读一次，搬进库以后就删掉。 */

(function (global) {
  'use strict';

  var KB = global.KB || (global.KB = {});

  function create(opt) {
    var cfg = opt.cfg;
    var util = opt.util;
    var S = opt.S;
    var st = cfg.storage || {};
    var proj = (global.PROJECT_CONFIG || {});
    var prefix = st.framePrefix || proj.storagePrefix || 'kb';
    var pid = st.projectId || proj.projectId || 'demo';

    function frameKey(kind) {
      return [prefix, pid, 'ai', kind].join(':');
    }
    function legacyKey(kind) {
      return st['legacy' + kind.charAt(0).toUpperCase() + kind.slice(1)] || '';
    }
    function readRaw(k) {
      try { return global.localStorage.getItem(k); } catch (e) { return null; }
    }
    function readJson(k, dft) {
      try {
        var raw = readRaw(k);
        return raw ? (JSON.parse(raw) || dft) : dft;
      } catch (e) { return dft; }
    }
    function writeRaw(k, v) {
      try { global.localStorage.setItem(k, v); return true; } catch (e) { return false; }
    }

    function loadCfg() {
      var d = Object.assign({}, cfg.defaults, { system: cfg.systemDefault });
      var got = readJson(frameKey(st.cfg || 'cfg'), null) ||
                readJson(legacyKey('cfg'), null);
      if (!got || typeof got !== 'object') return d;
      return Object.assign(d, got);
    }

    function saveCfg(c) {
      return writeRaw(frameKey(st.cfg || 'cfg'), JSON.stringify(c));
    }

    /* 提示词版本不符时强制套用当前默认文案，已有配置其余字段不动。 */
    function autoUpgradeSystem(c) {
      try {
        var k = frameKey(st.systemVersion || 'sysver');
        var legacy = legacyKey('sysVer');
        var saved = readRaw(k) || (legacy ? readRaw(legacy) : null);
        if (saved !== cfg.systemVersion) {
          c.system = cfg.systemDefault;
          saveCfg(c);
          writeRaw(k, cfg.systemVersion);
          if (legacy) writeRaw(legacy, cfg.systemVersion);
        }
      } catch (e) {}
      return c;
    }

    /* 历史属内容类，跟笔记、卡片一样进 IndexedDB：容量由库承担，
       不受抽屉 5MB 约束，写入无字符预算、无逐级降级。页面装配前已等过
       KB.Store.ready()，镜像已灌满，这里仍是同步读，调用方一行都不用改。 */
    function loadHistory() {
      var fk = frameKey(st.history || 'history');
      var idb = !!(KB.Store && KB.Store.idbActive && KB.Store.idbActive());

      /* 库不可用：只读抽屉，一个键都不动——那可能是唯一一份 */
      if (!idb) {
        var h0 = readJson(fk, null);
        if (!Array.isArray(h0)) {
          var lk0 = legacyKey('history');
          h0 = lk0 ? readJson(lk0, []) : [];
        }
        return Array.isArray(h0) ? h0 : [];
      }

      /* 抽屉里还留着框架键，说明迁移没跑成（库不可用导致）。
         这里补搬一次，搬成功才清副本 */
      var pending = readJson(fk, null);
      if (Array.isArray(pending)) {
        if (!pending.length) { dropLegacyCopies(); return pending; }
        if (KB.Store.set('ai', 'history', pending)) dropLegacyCopies();
        return pending;
      }

      var inStore = KB.Store.get('ai', 'history', null);
      if (Array.isArray(inStore)) { dropLegacyCopies(); return inStore; }

      /* 只剩更早的兼容裸键：搬一次，搬成就删掉 */
      var lk = legacyKey('history');
      var v = lk ? readJson(lk, null) : null;
      if (!Array.isArray(v)) return [];
      if (v.length && KB.Store.set('ai', 'history', v)) dropLegacyCopies();
      return v;
    }

    /* 库里已是主源，抽屉里的副本不清掉既白占空间，
       也会让还按旧键读的代码读到过期内容 */
    function dropLegacyCopies() {
      var lk = legacyKey('history');
      if (lk) { try { global.localStorage.removeItem(lk); } catch (e) {} }
      var fk = frameKey(st.history || 'history');
      try {
        if (global.localStorage.getItem(fk) != null) global.localStorage.removeItem(fk);
      } catch (e) {}
    }

    /* 进库以后没有字符预算，也没有四级降级：历史保持完整、不被裁短。
       写不进去只剩一种可能——本机存储真的满了，由存储层明确报出来。
       opt.replace 用于删除、清空、重新生成这类本来就该变短的操作；
       其余写入先与库里最新一份按 id 合并，几个窗口同时对话时不会互相覆盖。 */
    /* 删除与清空要留痕：别的窗口还存着旧副本，下次保存会把它顶回来。
       留痕只记 id 与时间，30 天后自然过期；导入备份时整份清掉。 */
    var TOMB_TTL = 30 * 24 * 3600 * 1000;
    function readTomb() {
      var t = readJson(frameKey('deleted'), null);
      return (t && typeof t === 'object') ? t : {};
    }
    function saveTomb(t) {
      try { writeRaw(frameKey('deleted'), JSON.stringify(t)); } catch (e) {}
    }
    function pruneTomb(t) {
      var now = Date.now();
      var ids = Object.keys(t);
      for (var i = 0; i < ids.length; i++) {
        if (ids[i].charAt(0) === '_') continue;
        if (now - (+t[ids[i]] || 0) > TOMB_TTL) delete t[ids[i]];
      }
      var left = Object.keys(t).filter(function (k) { return k.charAt(0) !== '_'; });
      if (left.length > 800) {
        left.sort(function (a, b) { return (+t[a] || 0) - (+t[b] || 0); });
        for (var j = 0; j < left.length - 800; j++) delete t[left[j]];
      }
      return t;
    }
    function tombBlocked(m, t) {
      if (!m || !m.id) return false;
      return !!t[m.id];
    }
    function resetTombstones() {
      try { global.localStorage.removeItem(frameKey('deleted')); } catch (e) {}
    }

    function saveHistory(history, opt) {
      if (S.isSharedView) return false;
      var list = Array.isArray(history) ? history : [];
      var merged = opt && opt.replace ? list : mergeHistory(list);
      if (Array.isArray(S.history) && S.history !== merged) {
        S.history.length = 0;
        for (var i = 0; i < merged.length; i++) S.history.push(merged[i]);
      }
      /* 覆盖写：把这次不见了的 id 记成删除痕迹，清空则记一个时间点 */
      if (opt && opt.replace) {
        var stored = null;
        try { stored = KB.Store ? KB.Store.get('ai', 'history', null) : null; } catch (e) {}
        if (!Array.isArray(stored)) stored = [];
        var tomb = pruneTomb(readTomb());
        var keep = Object.create(null);
        for (var a = 0; a < list.length; a++) if (list[a] && list[a].id) keep[list[a].id] = 1;
        var now = Date.now();
        for (var b = 0; b < stored.length; b++) {
          if (stored[b] && stored[b].id && !keep[stored[b].id]) tomb[stored[b].id] = now;
        }
        saveTomb(tomb);
      }
      var ok;
      if (KB.Store) {
        ok = KB.Store.set('ai', 'history', merged, {
          quotaMsg: '⚠️ 对话历史没能保存，本机存储空间可能满了，建议先导出备份'
        });
      } else {
        try {
          global.localStorage.setItem(frameKey(st.history || 'history'), JSON.stringify(merged));
          ok = true;
        } catch (e) {
          util.toast('⚠️ 对话历史无法保存（存储空间不足）');
          ok = false;
        }
      }
      if (ok) broadcast(merged);
      return ok;
    }

    var seq = 0;
    function newId() {
      seq++;
      return Date.now().toString(36) + '-' + seq.toString(36) + '-' +
        Math.random().toString(36).slice(2, 8);
    }

    /* 每条消息带 id：并集去重、内容取新，顺序以库里已有的为准，新消息接在末尾。
       删除痕迹里有的消息不再回来，清空之后更早的消息也不再回填。 */
    function mergeHistory(list) {
      for (var i = 0; i < list.length; i++) {
        if (list[i] && !list[i].id) list[i].id = newId();
      }
      var tomb = readTomb();
      var cur = null;
      try { cur = KB.Store ? KB.Store.get('ai', 'history', null) : null; } catch (e) {}
      if (!Array.isArray(cur) || !cur.length) {
        return list.filter(function (m) { return !tombBlocked(m, tomb); });
      }
      var out = [];
      for (var c = 0; c < cur.length; c++) if (!tombBlocked(cur[c], tomb)) out.push(cur[c]);
      var pos = Object.create(null);
      for (var j = 0; j < out.length; j++) {
        if (out[j] && !out[j].id) out[j].id = newId();
        if (out[j] && out[j].id) pos[out[j].id] = j;
      }
      for (var k = 0; k < list.length; k++) {
        var m = list[k];
        if (!m) continue;
        if (tombBlocked(m, tomb)) continue;
        if (m.id && pos[m.id] !== undefined) out[pos[m.id]] = m;
        else out.push(m);
      }
      return out;
    }

    var bc = null;
    try { bc = new global.BroadcastChannel('kb-ai-history:' + prefix + ':' + pid); } catch (e) {}
    var selfTag = Math.random().toString(36).slice(2);

    function broadcast(merged) {
      if (!bc) return;
      try { bc.postMessage({ tag: selfTag, list: merged }); } catch (e) {}
    }

    /* 别的窗口写完会带一份完整历史过来：直接替换本地镜像并通知界面重绘 */
    if (bc) {
      bc.onmessage = function (ev) {
        var d = ev && ev.data;
        if (!d || d.tag === selfTag || !Array.isArray(d.list)) return;
        if (S.isStreaming) return;
        S.history.length = 0;
        for (var i = 0; i < d.list.length; i++) S.history.push(d.list[i]);
        try { if (KB.Store) KB.Store.set('ai', 'history', d.list); } catch (e) {}
        try { global.dispatchEvent(new global.Event('kb-ai-history-remote')); } catch (e) {}
      };
    }

    function applySavedSize(panel) {
      if (util.isMobile(cfg)) return;
      var s = readJson(frameKey(st.size || 'size'), null) ||
              (legacyKey('size') ? readJson(legacyKey('size'), null) : null);
      if (s && s.w && s.h) {
        panel.style.setProperty('--ai-panel-w', Math.min(s.w, global.innerWidth - 20) + 'px');
        panel.style.setProperty('--ai-panel-h', Math.min(s.h, global.innerHeight - 20) + 'px');
      }
    }

    function saveSize(panel) {
      if (util.isMobile(cfg)) return;
      var w = Math.round(panel.offsetWidth || panel.getBoundingClientRect().width);
      var h = Math.round(panel.offsetHeight || panel.getBoundingClientRect().height);
      var payload = JSON.stringify({ w: w, h: h });
      writeRaw(frameKey(st.size || 'size'), payload);
      if (legacyKey('size')) writeRaw(legacyKey('size'), payload);
    }

    return {
      frameKey: frameKey,
      legacyKey: legacyKey,
      loadCfg: loadCfg,
      saveCfg: saveCfg,
      autoUpgradeSystem: autoUpgradeSystem,
      loadHistory: loadHistory,
      saveHistory: saveHistory,
      resetTombstones: resetTombstones,
      applySavedSize: applySavedSize,
      saveSize: saveSize
    };
  }

  KB.AIStorage = { create: create };
})(window);
