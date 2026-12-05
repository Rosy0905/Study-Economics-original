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

  /* 把任意错误摊平成一句可读文本。
     SDK 返回的 error 可能是 {code, details, hint} 这类没有 message 的对象，
     直接 String 会得到 [object Object]，提示等于没说。这里按
     message → error → 嵌套 message → hint → code → JSON 逐级取，
     取不到就用兜底文案，并限制长度避免 toast 撑爆面板。 */
  function errText(e, fallback) {
    var fb = fallback || '云端操作失败';
    var s = '';
    if (e == null) return fb;
    if (typeof e === 'string') s = e.trim();
    else if (typeof e === 'object') {
      if (typeof e.message === 'string') s = e.message.trim();
      else if (typeof e.error === 'string') s = e.error.trim();
      else if (e.error && typeof e.error === 'object' && typeof e.error.message === 'string') s = e.error.message.trim();
      else if (typeof e.hint === 'string') s = ((e.code != null) ? e.code + '：' : '') + e.hint.trim();
      else if (e.code != null) s = '错误码 ' + e.code;
      else {
        try { s = JSON.stringify(e) || ''; } catch (x) { s = ''; }
        if (s === '{}' || s === '[]') s = '';
      }
    } else s = String(e);
    if (!s || s === '[object Object]') return fb;
    return s.length > 200 ? s.slice(0, 200) + '…' : s;
  }

  /* 字符串的 UTF-8 字节数，代理对按 4 字节计，与 engine/sync/core.js 同口径 */
  function utf8Bytes(str) {
    var n = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  /* 归属码：备份与分享清单的唯一身份，存 localStorage；数据库函数强制验码 */
  var CODE_STORAGE = 'eco_cloud_code_v1';
  var LEGACY_KEY_STORAGE = 'eco_cloud_device_key_v1';
  /* 本机最初分到的那个码：换码只改当前码，这份另存不动，用于改回来 */
  var ORIGIN_CODE_STORAGE = 'eco_cloud_code_origin_v1';

  /* 设备标识：id 用来认出"这份是本机上传的"，name 可改，系统与浏览器从 UA 读 */
  var DEV_ID_STORAGE = 'eco_cloud_device_id_v1';
  var DEV_NAME_STORAGE = 'eco_cloud_device_name_v1';

  function parseUA(ua) {
    var s = String(ua || '');
    var os = /Windows NT/.test(s) ? 'Windows'
      : /iPad/.test(s) ? 'iPad'
      : /iPhone|iPod/.test(s) ? 'iPhone'
      : /Android/.test(s) ? 'Android'
      : /Mac OS X/.test(s) ? 'Mac'
      : /Linux/.test(s) ? 'Linux' : '未知系统';
    /* 国产浏览器与套壳都带 Chrome 字样，按自家标记优先判定 */
    var br = /Edg\//.test(s) ? 'Edge'
      : /HuaweiBrowser\//i.test(s) ? '华为浏览器'
      : /VivoBrowser\//i.test(s) ? 'vivo浏览器'
      : /UCBrowser\//i.test(s) ? 'UC'
      : /MicroMessenger\//i.test(s) ? '微信'
      : /Firefox\//.test(s) ? 'Firefox'
      : /Chrome\//.test(s) ? 'Chrome'
      : /Safari\//.test(s) ? 'Safari' : '浏览器';
    return { os: os, browser: br };
  }

  function deviceInfo() {
    var ua = '';
    try { ua = global.navigator.userAgent || ''; } catch (e) {}
    var p = parseUA(ua);
    var id = '', name = '';
    try {
      id = global.localStorage.getItem(DEV_ID_STORAGE) || '';
      name = global.localStorage.getItem(DEV_NAME_STORAGE) || '';
    } catch (e) {}
    if (!/^[A-Za-z0-9]{8,16}$/.test(id)) {
      id = randStr(8);
      try { global.localStorage.setItem(DEV_ID_STORAGE, id); } catch (e) {}
    }
    if (!name) {
      name = p.os + ' · ' + p.browser;
      try { global.localStorage.setItem(DEV_NAME_STORAGE, name); } catch (e) {}
    }
    return { id: id, name: name, os: p.os, browser: p.browser, ua: ua };
  }

  function setDeviceName(name) {
    var v = String(name || '').trim().slice(0, 24);
    if (!v) return false;
    try { global.localStorage.setItem(DEV_NAME_STORAGE, v); return true; } catch (e) { return false; }
  }

  function ownerCode() {
    try {
      var c = global.localStorage.getItem(CODE_STORAGE);
      if (c && /^[A-Za-z0-9]{8,64}$/.test(c)) return c;
      var k = global.localStorage.getItem(LEGACY_KEY_STORAGE);
      if (k && /^[A-Za-z0-9]{8,64}$/.test(k)) {
        global.localStorage.setItem(CODE_STORAGE, k);
        return k;
      }
      c = randStr(24);
      global.localStorage.setItem(CODE_STORAGE, c);
      return c;
    } catch (e) { return randStr(24); }
  }

  /* 本机最初分到的码：第一次读到时顺手记下，之后无论换几次码都不动它 */
  function originCode() {
    try {
      var o = global.localStorage.getItem(ORIGIN_CODE_STORAGE);
      if (o && /^[A-Za-z0-9]{8,64}$/.test(o)) return o;
      var c = ownerCode();
      global.localStorage.setItem(ORIGIN_CODE_STORAGE, c);
      return c;
    } catch (e) { return ownerCode(); }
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

    /* 换归属码：只改本机存储的码。云端按码分账，旧码下的数据留在旧码，不做迁移 */
    function setOwnerCode(code) {
      if (!/^[A-Za-z0-9]{8,64}$/.test(String(code || ''))) return Promise.resolve({ ok: false, error: '码格式无效' });
      originCode();   /* 先记下最初的码，再写新码 */
      try {
        global.localStorage.setItem(CODE_STORAGE, code);
        return Promise.resolve({ ok: true });
      } catch (e) { return Promise.resolve({ ok: false, error: '存储不可用' }); }
    }

    /* 改回本机最初的那个码：云端数据按码分账，回到原码即回到原码下的快照 */
    function restoreOriginCode() {
      var o = originCode();
      if (!o) return Promise.resolve({ ok: false, error: '本机没有记录原始同步码' });
      return setOwnerCode(o).then(function (r) {
        return r && r.ok ? { ok: true, code: o } : r;
      });
    }

    /* 通用云端操作中转：备份的写入/查询/删除也走同一张中转页。
       消息协议：eco-cloud-op → eco-cloud-op-result（带 opId 配对） */
    var OP_TIMEOUT = cfg.writeTimeout || 20000;
    var READY_TIMEOUT = 8000;
    /* 中转页本身的 URL 不带版本号，浏览器会把旧 HTML 缓存住；
       这里沿用本脚本的引用版本给它做缓存区分，升级后自动失效旧页面 */
    var RELAY_BUILD = (function () {
      var el = document.currentScript;
      if (!el || !el.src) {
        var all = document.getElementsByTagName('script');
        for (var i = 0; i < all.length; i++) {
          if (/cloud\/cloud\.js/i.test(all[i].src || '')) { el = all[i]; break; }
        }
      }
      var m = el && el.src ? el.src.match(/[?&]v=([0-9a-z]+)/i) : null;
      return m ? m[1] : '0';
    })();

    function relayOp(op) {
      return new Promise(function (resolve) {
        var relayUrl = cfg.shareOrigin + '/' + cfg.relayPage + '?' + cfg.shareCodeParam + '&v=' + RELAY_BUILD;
        var winName = 'eco_cloud_relay_' + Date.now().toString(36);
        var win = null;
        try { win = global.open(relayUrl, winName, 'width=420,height=320'); } catch (e) {}
        if (!win) { resolve({ ok: false, error: '弹窗被浏览器拦截，请允许弹窗后重试' }); return; }
        var opId = randStr(12);
        var done = false;
        /* 大备份走体量动态超时：按 250KB/s 保守估算传输时间再留装载与修剪余量，
           避免慢网传大快照时前端先掐线、云端却写入成功的假超时 */
        var timeoutMs = op.timeoutMs || OP_TIMEOUT;
        var timer = global.setTimeout(function () {
          if (done) return;
          done = true;
          global.removeEventListener('message', onMsg);
          try { win.close(); } catch (e) {}
          var msg = op.kind === 'uploadSnapshot'
            ? '上传超时，云端可能已保存，请刷新快照列表确认后再决定是否重试'
            : '云端操作超时，请检查网络后重试';
          resolve({ ok: false, error: msg });
        }, timeoutMs);
        /* 中转页被挡、加载失败或迟迟不回话时提前收尾，不把白窗挂到超时 */
        var readyTimer = global.setTimeout(function () {
          if (done) return;
          done = true;
          global.clearTimeout(timer);
          global.removeEventListener('message', onMsg);
          try { win.close(); } catch (e) {}
          resolve({ ok: false, error: '中转页没有响应，请稍后重试' });
        }, READY_TIMEOUT);
        function onMsg(e) {
          var d = e.data;
          if (!d || typeof d !== 'object') return;
          if (d.type === 'eco-cloud-ready') {
            global.clearTimeout(readyTimer);
            try { win.postMessage({ type: 'eco-cloud-op', opId: opId, op: op }, '*'); } catch (e2) {}
            return;
          }
          /* 中转页组件加载失败时回一条 eco-cloud-result 报错，这里接住立刻收尾，不挂到超时 */
          if (d.type === 'eco-cloud-result' && d.ok === false) {
            done = true;
            global.clearTimeout(timer);
            global.clearTimeout(readyTimer);
            global.removeEventListener('message', onMsg);
            try { win.close(); } catch (e2) {}
            resolve({ ok: false, error: errText(d.error, '云端操作失败') });
            return;
          }
          if (d.type !== 'eco-cloud-op-result' || d.opId !== opId) return;
          done = true;
          global.clearTimeout(timer);
          global.clearTimeout(readyTimer);
          global.removeEventListener('message', onMsg);
          try { win.close(); } catch (e2) {}
          if (d.ok) resolve({ ok: true, data: d.data });
          else resolve({ ok: false, error: errText(d.error, '云端操作失败') });
        }
        global.addEventListener('message', onMsg);
      });
    }

    /* 设备信息随分享上传；云端未升级 v2 函数时回落旧签名 */
    function deviceMeta() {
      var d = deviceInfo();
      return JSON.stringify({ v: 1, d: d.id, n: d.name, os: d.os, br: d.browser });
    }

    function noSuchFunction(err) {
      return /Could not find the function/i.test(String(err || ''));
    }

    function createShortShare(opts) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var payload = String(opts && opts.payload || '');
      if (!payload) return Promise.resolve({ ok: false, error: '内容为空' });
      if (payload.length > (cfg.maxPayloadChars || 12000000)) {
        return Promise.resolve({ ok: false, error: '内容过大，请减少勾选的图片或消息' });
      }
      var sc = randStr(10);
      var mk = randStr(24);
      var args = {
        p_code: sc,
        p_payload: payload,
        p_title: String(opts && opts.title || '').slice(0, 120),
        p_msg_count: (opts && opts.msgCount) || 0,
        p_key: mk,
        p_owner: ownerCode()
      };
      var argsWithMeta = Object.assign({}, args, { p_meta: deviceMeta() });
      var done = function () { return { ok: true, code: sc, key: mk }; };

      if (!useRelay()) {
        return cloud.database.rpc('share_create_v2', argsWithMeta).then(function (r) {
          if (r && r.error && noSuchFunction(errText(r.error, ''))) return cloud.database.rpc('share_create', args);
          return r;
        }).then(function (r) {
          if (r && r.error) return { ok: false, error: errText(r.error, '云端操作失败') };
          return done();
        }).catch(function (e) {
          return { ok: false, error: errText(e, '云端操作失败') };
        });
      }
      return relayOp({ kind: 'createShareV2', args: argsWithMeta }).then(function (res) {
        if (res.ok) return done();
        if (!noSuchFunction(errText(res.error, ''))) return { ok: false, error: errText(res.error, '云端操作失败') };
        return relayOp({ kind: 'createShare', args: args }).then(function (res2) {
          return res2.ok ? done() : { ok: false, error: res2.error || '云端操作失败' };
        });
      });
    }

    function fetchShortShare(code) {
      if (!cloud) return Promise.resolve({ error: '云端组件未加载' });
      if (!validCode(code)) return Promise.resolve({ error: '链接无效' });
      var args = { p_code: code };
      var task = useRelay()
        ? relayOp({ kind: 'fetchShare', args: args })
        : cloud.database.rpc('share_fetch', args);
      /* 云端按行返回，单行也包在数组里；两种通道统一收成单个对象 */
      return task.then(function (res) {
        if (!res) return { error: '云端操作失败' };
        if (res.error && !res.ok) return { error: String(res.error.message || res.error) };
        var d = res.data;
        if (Array.isArray(d)) d = d[0];
        if (!d) return { error: '分享不存在或已被删除' };
        return { data: d };
      });
    }

    function deleteShortShare(code, key) {
      if (!cloud) return Promise.resolve(false);
      if (!validCode(code)) return Promise.resolve(false);
      var args = {
        p_code: code,
        p_key: /^[A-Za-z0-9]{8,64}$/.test(String(key || '')) ? key : '',
        p_owner: ownerCode()
      };
      if (!useRelay()) {
        return cloud.database.rpc('delete_share', args)
          .then(function (r) { return (r && r.data === true) ? true : 'missing'; })
          .catch(function () { return false; });
      }
      return relayOp({ kind: 'deleteShare', args: args }).then(function (res) {
        if (!res || !res.ok) return false;
        return (res.data === true) ? true : 'missing';
      }).catch(function () { return false; });
    }

    /* 改短链标题：本机记录凭管理密钥、本码设备凭归属码，两者其一即可改 */
    function updateShareTitle(code, title) {
      if (!cloud) return Promise.resolve(false);
      if (!validCode(code)) return Promise.resolve(false);
      var t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!t) return Promise.resolve(false);
      var args = { p_code: code, p_title: t, p_key: '', p_owner: ownerCode() };
      if (!useRelay()) {
        return cloud.database.rpc('update_share_title', args)
          .then(function (r) { return !!(r && r.data === true); })
          .catch(function () { return false; });
      }
      return relayOp({ kind: 'updateShareTitle', args: args }).then(function (res) {
        return !!(res && res.ok && res.data === true);
      }).catch(function () { return false; });
    }

    /* 本码设备的分享清单（凭归属码过滤，其他码的看不见）；v2 带回设备信息 */
    function listShares() {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var args = { p_owner: ownerCode(), p_limit: 60 };
      if (!useRelay()) {
        return cloud.database.rpc('list_shares_v2', args).then(function (r) {
          if (r && r.error && noSuchFunction(errText(r.error, ''))) return cloud.database.rpc('list_shares', args);
          return r;
        }).then(function (r) {
          if (r && r.error) return { ok: false, error: errText(r.error, '云端操作失败') };
          return { ok: true, data: (r.data || []) };
        }).catch(function (e) {
          return { ok: false, error: errText(e, '云端操作失败') };
        });
      }
      return relayOp({ kind: 'listSharesV2', args: args }).then(function (res) {
        if (res.ok || !noSuchFunction(errText(res.error, ''))) return res;
        return relayOp({ kind: 'listShares', args: args });
      });
    }

    /* 打开管理面板时认领：本机记录凭管理密钥把云端行挂到当前码上 */
    function claimShares(claims) {
      if (!cloud) return Promise.resolve(0);
      if (!Array.isArray(claims) || !claims.length) return Promise.resolve(0);
      var args = {
        p_claims: claims.filter(function (c) {
          return validCode(c && c.code) && /^[A-Za-z0-9]{8,64}$/.test(String(c && c.key || ''));
        }).map(function (c) { return { code: c.code, key: c.key }; }),
        p_owner: ownerCode()
      };
      if (!args.p_claims.length) return Promise.resolve(0);
      if (!useRelay()) {
        return cloud.database.rpc('claim_shares', args)
          .then(function (r) { return +((r && r.data) || 0) || 0; })
          .catch(function () { return 0; });
      }
      return relayOp({ kind: 'claimShares', args: args }).then(function (res) {
        return (res && res.ok) ? (+res.data || 0) : 0;
      }).catch(function () { return 0; });
    }

    function shortUrl(code) {
      return cfg.shareOrigin + '/share.html?' + cfg.shareCodeParam + '&s=' + code;
    }

    /* ---------------- 云端备份快照 ----------------
       表 cloud_snapshots 直接读写已对匿名收回，全部走强制验码的云端函数：
       snap_upload / snap_list / snap_fetch / snap_delete / snap_prune。
       快照互不合并：上传=新增一份，恢复=按键覆盖到本机；每码保留最新 5 份。 */

    var MAX_SNAPSHOT_BYTES = cfg.maxSnapshotBytes || 33000000;   /* 表 CHECK 上限 35MB，留余量 */
    var KEEP_SNAPSHOTS = 5;   /* 每个归属码保留的份数 */

    /* 校验并上传一份快照；成功后修剪本码超出份额的最旧快照 */
    function uploadSnapshot(opts) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var payload = String(opts && opts.payload || '');
      var summary = String(opts && opts.summary || '').slice(0, 300);
      if (!payload) return Promise.resolve({ ok: false, error: '备份内容为空' });
      var bytes = utf8Bytes(payload);
      if (bytes > MAX_SNAPSHOT_BYTES) {
        return Promise.resolve({ ok: false, error: '备份过大（约 ' + Math.round(bytes / 1048576) + ' MB），云端单份上限 33 MB，请减少勾选的图片或对话历史' });
      }
      var args = { p_payload: payload, p_summary: summary, p_bytes: bytes, p_code: ownerCode() };
      var task;
      if (!useRelay()) {
        task = cloud.database.rpc('snap_upload', args).then(function (r) {
          if (r && r.error) return { ok: false, error: errText(r.error, '云端操作失败') };
          return { ok: true };
        }).catch(function (e) {
          return { ok: false, error: errText(e, '云端操作失败') };
        });
      } else {
        /* 上传按体量放宽超时：基础 20s + 每 250KB 加 1s + 修剪与装载 10s 余量 */
        var uploadTimeoutMs = OP_TIMEOUT + Math.ceil(bytes / 250000) * 1000 + 10000;
        task = relayOp({ kind: 'uploadSnapshot', args: args, timeoutMs: uploadTimeoutMs });
      }
      return task.then(function (res) {
        if (!res.ok) return res;
        /* 走中转时由中转页顺手修剪，避免再开第二个窗口 */
        if (!useRelay()) pruneSnapshots();
        return { ok: true, bytes: bytes };
      });
    }

    /* 本码超出保留份数的最旧快照静默清理；失败不打扰（下次上传再试） */
    function pruneSnapshots() {
      var args = { p_code: ownerCode(), p_keep: KEEP_SNAPSHOTS };
      if (!useRelay()) {
        try {
          return Promise.resolve(cloud.database.rpc('snap_prune', args)).catch(function () {});
        } catch (e) { return Promise.resolve(null); }
      }
      return relayOp({ kind: 'pruneSnapshots', args: args }).catch(function () { return null; });
    }

    function listSnapshots() {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var args = { p_code: ownerCode() };
      if (!useRelay()) {
        return cloud.database.rpc('snap_list', args).then(function (r) {
          if (r && r.error) return { ok: false, error: errText(r.error, '云端操作失败') };
          return { ok: true, data: (r.data || []) };
        }).catch(function (e) {
          return { ok: false, error: errText(e, '云端操作失败') };
        });
      }
      return relayOp({ kind: 'listSnapshots', args: args });
    }

    function fetchSnapshot(id) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var num = Math.floor(+id);
      if (!(num > 0)) return Promise.resolve({ ok: false, error: '快照编号无效' });
      var args = { p_id: num, p_code: ownerCode() };
      if (!useRelay()) {
        return cloud.database.rpc('snap_fetch', args).then(function (r) {
          if (r && r.error) return { ok: false, error: errText(r.error, '云端操作失败') };
          if (!r.data || (Array.isArray(r.data) && !r.data.length)) return { ok: false, error: '快照不存在或已被清理' };
          var d = Array.isArray(r.data) ? r.data[0] : r.data;
          return { ok: true, data: d };
        }).catch(function (e) {
          return { ok: false, error: errText(e, '云端操作失败') };
        });
      }
      /* 中转页回传的是云端数据原样，单行也用数组包着，这里与直连分支收成同一形状 */
      return relayOp({ kind: 'fetchSnapshot', args: args }).then(function (res) {
        if (!res.ok) return res;
        var d = Array.isArray(res.data) ? res.data[0] : res.data;
        if (!d) return { ok: false, error: '快照不存在或已被清理' };
        return { ok: true, data: d };
      });
    }

    function deleteSnapshot(id) {
      if (!cloud) return Promise.resolve({ ok: false, error: '云端组件未加载' });
      var num = Math.floor(+id);
      if (!(num > 0)) return Promise.resolve({ ok: false, error: '快照编号无效' });
      var args = { p_id: num, p_code: ownerCode() };
      if (!useRelay()) {
        return cloud.database.rpc('snap_delete', args).then(function (r) {
          if (r && r.error) return { ok: false, error: errText(r.error, '云端操作失败') };
          return { ok: true, deleted: !!(r && r.data === true) };
        }).catch(function (e) {
          return { ok: false, error: errText(e, '云端操作失败') };
        });
      }
      /* 中转页回传的 data 与直连一致，是布尔值，这里收成同一形状 */
      return relayOp({ kind: 'deleteSnapshot', args: args }).then(function (res) {
        if (!res || !res.ok) return { ok: false, error: errText(res && res.error, '云端操作失败') };
        return { ok: true, deleted: res.data === true };
      });
    }

    return {
      available: !!cloud,
      onMirror: onMirror,
      ownerCode: ownerCode,
      originCode: originCode,
      setOwnerCode: setOwnerCode,
      restoreOriginCode: restoreOriginCode,
      deviceInfo: deviceInfo,
      setDeviceName: setDeviceName,
      deviceMeta: deviceMeta,
      createShortShare: createShortShare,
      fetchShortShare: fetchShortShare,
      deleteShortShare: deleteShortShare,
      updateShareTitle: updateShareTitle,
      listShares: listShares,
      claimShares: claimShares,
      shortUrl: shortUrl,
      uploadSnapshot: uploadSnapshot,
      listSnapshots: listSnapshots,
      fetchSnapshot: fetchSnapshot,
      deleteSnapshot: deleteSnapshot,
      errText: errText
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
