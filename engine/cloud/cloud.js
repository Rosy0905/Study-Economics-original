/* 云端共享层：AI 分享短链 + 学习数据快照备份的云端读写。
   镜像域名下直接读写云端；其它域名经镜像中转页代写。
   配置取自 ai.config.js 的 cloud 段，加载即自动初始化。 */

(function (global) {
  'use strict';

  var KB = global.KB || (global.KB = {});

  var CODE_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';

  function randStr(n) {
    var out = '', i;
    try {
      var b = new Uint8Array(n);
      if (global.crypto && global.crypto.getRandomValues) global.crypto.getRandomValues(b);
      else for (i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
      for (i = 0; i < n; i++) out += CODE_CHARS[b[i] % CODE_CHARS.length];
    } catch (e) {
      for (i = 0; i < n; i++) out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    return out;
  }

  function validCode(s) { return /^[a-z0-9]{6,16}$/.test(String(s || '')); }

  /* 字符串的 UTF-8 字节数（中文按 3 字节估），云端表按字节数设 CHECK 上限 */
  function utf8Bytes(str) {
    var n = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      n += c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    }
    return n;
  }

  /* 本机密钥：删除云端快照的唯一凭据，存 localStorage，换浏览器不带 */
  var DEVICE_KEY_STORAGE = 'eco_cloud_device_key_v1';

  function deviceKey() {
    try {
      var k = global.localStorage.getItem(DEVICE_KEY_STORAGE);
      if (k && /^[A-Za-z0-9]{16,64}$/.test(k)) return k;
      k = randStr(24);
      global.localStorage.setItem(DEVICE_KEY_STORAGE, k);
      return k;
    } catch (e) { return randStr(24); }
  }

  function create(cloudCfg) {
    var cfg = cloudCfg;
    var cloud = null;
    try {
      if (global.WorkBuddyCloud && typeof global.WorkBuddyCloud.createWorkBuddyCloud === 'function') {
        cloud = global.WorkBuddyCloud.createWorkBuddyCloud({
          endpoint: cfg.endpoint,
          oauthRelayBaseUrl: cfg.oauthRelayBaseUrl,
          publishableKey: cfg.publishableKey
        });
      }
    } catch (e) { cloud = null; }

    function onMirror() {
      try { return global.location.origin === cfg.shareOrigin; } catch (e) { return false; }
    }

    /* file:// 页面的 origin 是 null，网关对 null 来源放行，可直连云端；
       其它外部域名（如 GitHub Pages）被网关拒绝，必须走镜像中转页 */
    function useRelay() {
      try {
        if (onMirror()) return false;
        return global.location.protocol !== 'file:' && global.location.origin !== 'null';
      } catch (e) { return true; }
    }

    function cleanRow(row) {
      return {
        code: validCode(row.code) ? row.code : '',
        payload: String(row.payload || ''),
        title: String(row.title || '').slice(0, 120),
        msg_count: Math.max(0, Math.min(9999, +row.msg_count || 0)),
        manage_key: /^[A-Za-z0-9]{16,64}$/.test(String(row.manage_key || '')) ? row.manage_key : ''
      };
    }

    function insertRow(row) {
      return cloud.database.from(cfg.table).insert(row);
    }

    /* 非镜像域名：弹镜像中转页代写，拿到结果后中转页自关 */
    function relayWrite(row) {
      return new Promise(function (resolve) {
        var relayUrl = cfg.shareOrigin + '/' + cfg.relayPage + '?' + cfg.shareCodeParam;
        /* 每次开新名字的窗口：固定名字会复用上次遗留的旧页面，旧协议听不懂新消息就一直沉默 */
        var winName = 'eco_cloud_relay_' + Date.now().toString(36);
        var win = null;
        try { win = global.open(relayUrl, winName, 'width=420,height=320'); } catch (e) {}
        if (!win) { resolve({ ok: false, error: '弹窗被浏览器拦截，请允许弹窗后重试' }); return; }
        var done = false;
        var timer = global.setTimeout(function () {
          if (done) return;
          done = true;
          global.removeEventListener('message', onMsg);
          try { win.close(); } catch (e) {}
          resolve({ ok: false, error: '云端写入超时，请检查网络后重试' });
        }, cfg.writeTimeout || 60000);
        function onMsg(e) {
          var d = e.data;
          if (!d || typeof d !== 'object') return;
          if (d.type === 'eco-cloud-ready') {
            try { win.postMessage({ type: 'eco-cloud-write', row: row }, '*'); } catch (e2) {}
            return;
          }
          if (d.type !== 'eco-cloud-result') return;
          done = true;
          global.clearTimeout(timer);
          global.removeEventListener('message', onMsg);
          try { win.close(); } catch (e2) {}
          if (d.ok && validCode(d.code)) resolve({ ok: true, code: d.code, key: d.key });
          else resolve({ ok: false, error: String(d.error || '云端写入失败') });
        }
        global.addEventListener('message', onMsg);
      });
    }

    /* 通用云端操作中转：备份的写入/查询/删除也走同一张中转页。
       消息协议：eco-cloud-op → eco-cloud-op-result（带 opId 配对） */
    var OP_TIMEOUT = cfg.writeTimeout || 60000;

    function relayOp(op) {
      return new Promise(function (resolve) {
        var relayUrl = cfg.shareOrigin + '/' + cfg.relayPage + '?' + cfg.shareCodeParam;
        var winName = 'eco_cloud_relay_' + Date.now().toString(36);
        var win = null;
        try { win = global.open(relayUrl, winName, 'width=420,height=320'); } catch (e) {}
        if (!win) { resolve({ ok: false, error: '弹窗被浏览器拦截，请允许弹窗后重试' }); return; }
        var opId = randStr(12);
        var done = false;
        var timer = global.setTimeout(function () {
          if (done) return;
          done = true;
          global.removeEventListener('message', onMsg);
          try { win.close(); } catch (e) {}
          resolve({ ok: false, error: '云端操作超时，请检查网络后重试' });
        }, OP_TIMEOUT);
        function onMsg(e) {
          var d = e.data;
          if (!d || typeof d !== 'object') return;
          if (d.type === 'eco-cloud-ready') {
            try { win.postMessage({ type: 'eco-cloud-op', opId: opId, op: op }, '*'); } catch (e2) {}
            return;
          }
          /* 中转页组件加载失败时走旧协议报错，这里接住立刻收尾，不挂到超时 */
          if (d.type === 'eco-cloud-result' && d.ok === false) {
            done = true;
            global.clearTimeout(timer);
            global.removeEventListener('message', onMsg);
            try { win.close(); } catch (e2) {}
            resolve({ ok: false, error: String(d.error || '云端操作失败') });
            return;
          }
          if (d.type !== 'eco-cloud-op-result' || d.opId !== opId) return;
          done = true;
          global.clearTimeout(timer);
          global.removeEventListener('message', onMsg);
          try { win.close(); } catch (e2) {}
          if (d.ok) resolve({ ok: true, data: d.data });
          else resolve({ ok: false, error: String(d.error || '云端操作失败') });
        }
        global.addEventListener('message', onMsg);
      });
    }

    function createShortShare(opts) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var payload = String(opts && opts.payload || '');
      if (!payload) return Promise.resolve({ ok: false, error: '内容为空' });
      if (payload.length > (cfg.maxPayloadChars || 12000000)) {
        return Promise.resolve({ ok: false, error: '内容过大，请减少勾选的图片或消息' });
      }
      var row = {
        code: randStr(10),
        payload: payload,
        title: String(opts && opts.title || '').slice(0, 120),
        msg_count: (opts && opts.msgCount) || 0,
        manage_key: randStr(24),
        device_key: deviceKey()
      };
      if (!useRelay()) {
        return insertRow(row).then(function (r) {
          if (r && r.error) return { ok: false, error: String(r.error.message || r.error) };
          return { ok: true, code: row.code, key: row.manage_key };
        }).catch(function (e) {
          return { ok: false, error: String((e && e.message) || e) };
        });
      }
      return relayWrite(row);
    }

    function fetchShortShare(code) {
      if (!cloud) return Promise.resolve({ error: '云端组件未加载' });
      if (!validCode(code)) return Promise.resolve({ error: '链接无效' });
      if (useRelay()) {
        return relayOp({ kind: 'fetchShare', code: code }).then(function (res) {
          if (!res.ok) return { error: res.error };
          return { data: res.data };
        });
      }
      return cloud.database.from(cfg.table)
        .select('payload,title,msg_count,created_at')
        .eq('code', code)
        .maybeSingle();
    }

    function deleteShortShare(code, key) {
      if (!cloud) return Promise.resolve(false);
      if (!validCode(code)) return Promise.resolve(false);
      /* 删除已不做密钥校验（与快照同策略，任意设备可删），密钥仅作协议占位 */
      var k = /^[A-Za-z0-9]{16,64}$/.test(String(key || '')) ? key : deviceKey();
      if (!useRelay()) {
        return cloud.database.rpc('delete_share', { p_code: code, p_key: k })
          .then(function (r) { return !!(r && r.data === true); })
          .catch(function () { return false; });
      }
      return relayOp({ kind: 'deleteShare', code: code, key: k }).then(function (res) {
        return !!(res && res.ok);
      }).catch(function () { return false; });
    }

    /* 改短链标题：云端与所有设备同步生效 */
    function updateShareTitle(code, title) {
      if (!cloud) return Promise.resolve(false);
      if (!validCode(code)) return Promise.resolve(false);
      var t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!t) return Promise.resolve(false);
      if (!useRelay()) {
        return cloud.database.rpc('update_share_title', { p_code: code, p_title: t })
          .then(function (r) { return !!(r && r.data === true); })
          .catch(function () { return false; });
      }
      return relayOp({ kind: 'updateShareTitle', code: code, title: t }).then(function (res) {
        return !!(res && res.ok);
      }).catch(function () { return false; });
    }

    /* 云端分享清单：全设备可见，供分享管理面板合并展示 */
    function listShares() {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      if (!useRelay()) {
        return cloud.database.rpc('list_shares', { p_limit: 60 }).then(function (r) {
          if (r && r.error) return { ok: false, error: String(r.error.message || r.error) };
          return { ok: true, data: (r.data || []) };
        }).catch(function (e) {
          return { ok: false, error: String((e && e.message) || e) };
        });
      }
      return relayOp({ kind: 'listShares' });
    }

    function shortUrl(code) {
      return cfg.shareOrigin + '/share.html?' + cfg.shareCodeParam + '&s=' + code;
    }

    /* ---------------- 云端备份快照 ----------------
       表 cloud_snapshots：payload / summary / byte_size / device_key / created_at。
       RLS 只放开读和写；删除与修剪走云端函数：delete_snapshot 不分设备，
       prune_snapshots 全局保留最新数份。快照互不合并：上传=新增一份，恢复=按键覆盖到本机。 */

    var BACKUP_TABLE = cfg.backupTable || 'cloud_snapshots';
    var MAX_SNAPSHOT_BYTES = cfg.maxSnapshotBytes || 33000000;   /* 表 CHECK 上限 35MB，留余量 */
    var KEEP_SNAPSHOTS = 5;   /* 全局保留份数，所有设备合计 */

    function insertSnapshotRow(row) {
      return cloud.database.from(BACKUP_TABLE).insert(row);
    }

    function selectSnapshots(cols, limit) {
      return cloud.database.from(BACKUP_TABLE).select(cols)
        .order('created_at', { ascending: false })
        .limit(limit);
    }

    function rpcDeleteSnapshot(id, key) {
      return cloud.database.rpc('delete_snapshot', { p_id: id, p_key: key });
    }

    /* 校验并上传一份快照；成功后修剪全局超出份额的最旧快照（不分设备） */
    function uploadSnapshot(opts) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var payload = String(opts && opts.payload || '');
      var summary = String(opts && opts.summary || '').slice(0, 300);
      if (!payload) return Promise.resolve({ ok: false, error: '备份内容为空' });
      var bytes = utf8Bytes(payload);
      if (bytes > MAX_SNAPSHOT_BYTES) {
        return Promise.resolve({ ok: false, error: '备份过大（约 ' + Math.round(bytes / 1048576) + ' MB），云端单份上限 33 MB，请减少勾选的图片或对话历史' });
      }
      var row = {
        payload: payload,
        summary: summary,
        byte_size: bytes,
        device_key: deviceKey()
      };
      var task;
      if (!useRelay()) {
        task = insertSnapshotRow(row).then(function (r) {
          if (r && r.error) return { ok: false, error: String(r.error.message || r.error) };
          return { ok: true };
        }).catch(function (e) {
          return { ok: false, error: String((e && e.message) || e) };
        });
      } else {
        task = relayOp({ kind: 'insertSnapshot', row: row });
      }
      return task.then(function (res) {
        if (!res.ok) return res;
        pruneSnapshots();
        return { ok: true, bytes: bytes };
      });
    }

    /* 全局超出保留份数的最旧快照静默清理（云端函数一次删完，不分设备）；
       失败不打扰（下次上传再试） */
    function pruneSnapshots() {
      if (!useRelay()) {
        return cloud.database.rpc('prune_snapshots', { p_keep: KEEP_SNAPSHOTS })
          .catch(function () {});
      }
      return relayOp({ kind: 'pruneSnapshots', keep: KEEP_SNAPSHOTS });
    }

    function listSnapshots() {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      if (!useRelay()) {
        return selectSnapshots('id,summary,byte_size,created_at', 10).then(function (r) {
          if (r && r.error) return { ok: false, error: String(r.error.message || r.error) };
          return { ok: true, data: (r.data || []) };
        }).catch(function (e) {
          return { ok: false, error: String((e && e.message) || e) };
        });
      }
      return relayOp({ kind: 'listSnapshots' });
    }

    function fetchSnapshot(id) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var num = Math.floor(+id);
      if (!(num > 0)) return Promise.resolve({ ok: false, error: '快照编号无效' });
      if (!useRelay()) {
        return cloud.database.from(BACKUP_TABLE)
          .select('payload,summary,byte_size,created_at')
          .eq('id', num)
          .maybeSingle()
          .then(function (r) {
            if (r && r.error) return { ok: false, error: String(r.error.message || r.error) };
            if (!r.data) return { ok: false, error: '快照不存在或已被清理' };
            return { ok: true, data: r.data };
          }).catch(function (e) {
            return { ok: false, error: String((e && e.message) || e) };
          });
      }
      return relayOp({ kind: 'fetchSnapshot', id: num });
    }

    function deleteSnapshot(id) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var num = Math.floor(+id);
      if (!(num > 0)) return Promise.resolve({ ok: false, error: '快照编号无效' });
      if (!useRelay()) {
        return rpcDeleteSnapshot(num, deviceKey()).then(function (r) {
          if (r && r.error) return { ok: false, error: String(r.error.message || r.error) };
          return { ok: true, deleted: !!(r && r.data === true) };
        }).catch(function (e) {
          return { ok: false, error: String((e && e.message) || e) };
        });
      }
      return relayOp({ kind: 'deleteSnapshot', id: num, key: deviceKey() });
    }

    return {
      available: !!cloud,
      onMirror: onMirror,
      createShortShare: createShortShare,
      fetchShortShare: fetchShortShare,
      deleteShortShare: deleteShortShare,
      updateShareTitle: updateShareTitle,
      listShares: listShares,
      shortUrl: shortUrl,
      uploadSnapshot: uploadSnapshot,
      listSnapshots: listSnapshots,
      fetchSnapshot: fetchSnapshot,
      deleteSnapshot: deleteSnapshot
    };
  }

  function init() {
    var cfg = global.AI_CONFIG && global.AI_CONFIG.cloud;
    if (!cfg) return null;
    var api = create(cfg);
    KB.CloudShare = api;
    KB.CloudBackup = api;
    return api;
  }

  init();
})(window);
