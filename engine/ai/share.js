/* AI 答疑助手：勾选分享、链接编解码、图片导出与只读视图。
   链接格式与原版一致（v2 紧凑格式，旧 v1 链接仍可读）。 */

(function (global) {
  'use strict';

  var KB = global.KB || (global.KB = {});

  function create(opt) {
    var cfg = opt.cfg;
    var util = opt.util;
    var S = opt.S;
    var D = opt.D;
    var A = opt.A;
    var codec = KB.AICodec;
    var ICONS = util.icons;
    var L = cfg.limits;

    var shareImgBusy = false;
    var shareImgDataUrl = '';
    var genCloudBusy = false;
    var SHARES_KEY = 'kb:eco:ai:shares';
    var cloudShares = null;   /* 云端分享清单缓存：listShares() 的结果 */

    function localShares() {
      try {
        var a = JSON.parse(global.localStorage.getItem(SHARES_KEY) || '[]');
        return Array.isArray(a) ? a : [];
      } catch (e) { return []; }
    }

    /* 本机记录里留下的设备戳：id 判定是不是本机，名字是生成当时的快照 */
    function deviceStamp() {
      var d = KB.CloudShare && KB.CloudShare.deviceInfo ? KB.CloudShare.deviceInfo() : null;
      return d ? { v: 1, d: d.id, n: d.name, os: d.os, br: d.browser } : null;
    }

    function parseStamp(raw) {
      if (!raw) return null;
      try {
        var o = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (o && typeof o.n === 'string' && o.n) return { d: String(o.d || ''), n: o.n };
      } catch (e) {}
      return null;
    }

    function saveShares(list) {
      try { global.localStorage.setItem(SHARES_KEY, JSON.stringify(list.slice(0, 200))); }
      catch (e) { util.toast('分享记录没能写入本机存储'); }
    }

    function shareLinkBase() {
      try {
        var u = new URL(global.location.href);
        u.hash = '';
        return u.toString();
      } catch (e) { return global.location.origin + global.location.pathname; }
    }

    /* 云端短链的码：?s= 或 #s=，6~16 位小写字母数字 */
    function cloudShareCode() {
      var m = /[?&]s=([a-z0-9]{6,16})/.exec(global.location.search || '');
      if (m) return m[1];
      m = /(?:^|[#&])s=([a-z0-9]{6,16})/.exec(global.location.hash || '');
      return m ? m[1] : null;
    }

    /* 带 #conv= 打开时还原分享对话，仅查看，不覆盖本地记录；
       带 ?s=/#s= 打开时先置为分享视图，内容由云端按码异步取回。 */
    function loadSharedConv() {
      var cs = cloudShareCode();
      if (cs) return { history: null, shared: true, broken: false, cloudCode: cs };

      var m = /(?:^|[#&])conv=([^&]+)/.exec(global.location.hash || '');
      if (!m) return { history: null, shared: false, broken: false };

      /* 接收端同样按 shareLinkMax 校验：发送端不会生成超限链接，
         超限只可能来自转发时的拼接、截断后补字符，或非本站链接 */
      var raw = '';
      try { raw = decodeURIComponent(m[1]); } catch (e) { raw = ''; }
      var limit = (L && L.shareLinkMax) || 16000;
      if (!raw) return { history: null, shared: false, broken: true, reason: 'empty' };
      if (raw.length > limit) return { history: null, shared: false, broken: true, reason: 'too-long' };

      var dec = null;
      try { dec = codec.decodeConv(raw); }
      catch (e) { dec = null; }
      if (dec && dec.length) return { history: dec, shared: true, broken: false };
      return { history: null, shared: false, broken: true, reason: 'truncated' };
    }

    function setSharedReadOnly(on) {
      if (D.headTitle) {
        D.headTitle.textContent = on ? 'AI 答疑助手 · 分享片段' : 'AI 答疑助手';
      }
      /* 输入框、进度条、头部按钮、读卡开关与拖拽手柄由 body 上的类统一隐藏 */
    }

    function countSelectable() {
      return D.msgsEl.querySelectorAll('.ai-msg:not(.sys):not(.err)').length;
    }

    /* 删除／截断 history 后，旧下标会指到别的消息，这两处负责校正。 */
    function pruneSelection() {
      Object.keys(S.selectedSet).forEach(function (k) {
        var i = +k;
        if (!isFinite(i) || i < 0 || i >= S.history.length) delete S.selectedSet[k];
      });
    }
    function shiftSelectionAfter(fromIdx) {
      var old = S.selectedSet;
      S.selectedSet = {};
      Object.keys(old).forEach(function (k) {
        var i = +k;
        if (!isFinite(i) || i === fromIdx) return;
        S.selectedSet[i > fromIdx ? i - 1 : i] = true;
      });
    }

    function updateShareCount() {
      pruneSelection();
      var n = Object.keys(S.selectedSet).length;
      if (D.shareCount) D.shareCount.textContent = '已选 ' + n + ' 条';
      if (D.shareGen) D.shareGen.disabled = n === 0;
      if (D.shareAll) {
        D.shareAll.textContent = (n > 0 && n === countSelectable()) ? '取消全选' : '全选';
      }
    }

    /* 选择态同时服务分享与删除：进入前先定好这一轮要做什么 */
    function modeOf(mode) { return mode === 'delete' ? 'delete' : 'share'; }

    /* 退出时按钮文案要等收起动画结束再复位，免得"删除所选"当场变回"生成分享" */
    var shareBtnTimer = 0;

    function enterSelectMode(mode) {
      var next = modeOf(mode);
      if (!S.history.length) { util.toast(next === 'delete' ? '暂无可删除的对话' : '暂无可分享的对话'); return; }
      if (shareBtnTimer) { clearTimeout(shareBtnTimer); shareBtnTimer = 0; }
      var firstEnter = !S.selecting;
      if (firstEnter || S.selectMode !== next) {
        S.selecting = true;
        S.selectedSet = {};   /* 换用途时不带着上一轮的勾选 */
        S.selectMode = next;
      }
      D.msgsEl.classList.add('selecting');
      D.panel.classList.add('ai-selecting');
      D.msgsEl.querySelectorAll('.ai-msg').forEach(function (div) {
        if (div.classList.contains('sys') || div.classList.contains('err')) return;
        if (div.querySelector('.ai-select-box')) return;
        var box = document.createElement('div');
        box.className = 'ai-select-box';
        box.innerHTML = ICONS.CHECK;
        div.appendChild(box);
      });
      if (D.shareGen) {
        D.shareGen.textContent = S.selectMode === 'delete' ? '删除所选' : '生成分享';
        D.shareGen.classList.toggle('ai-share-danger', S.selectMode === 'delete');
      }
      updateShareCount();
      if (D.shareBar) D.shareBar.classList.add('show');
      if (firstEnter) {
        util.toast(S.selectMode === 'delete'
          ? '点选要删除的对话，再点"删除所选"'
          : '点选要分享的对话，再点"生成分享"');
      }
    }

    function exitSelectMode() {
      S.selecting = false;
      S.selectedSet = {};
      S.selectMode = 'share';
      D.msgsEl.classList.remove('selecting');
      D.panel.classList.remove('ai-selecting');
      D.msgsEl.querySelectorAll('.ai-select-box').forEach(function (b) { b.remove(); });
      D.msgsEl.querySelectorAll('.ai-msg.selected').forEach(function (d) {
        d.classList.remove('selected');
      });
      if (D.shareBar) D.shareBar.classList.remove('show');
      if (D.shareAll) D.shareAll.textContent = '全选';
      if (shareBtnTimer) clearTimeout(shareBtnTimer);
      shareBtnTimer = setTimeout(function () {
        shareBtnTimer = 0;
        if (S.selecting || !D.shareGen) return;
        D.shareGen.textContent = '生成分享';
        D.shareGen.classList.remove('ai-share-danger');
      }, 240);
    }

    /* 删除所勾选的消息：从后往前删，下标不会错位 */
    function deleteSelected() {
      pruneSelection();
      var idxs = Object.keys(S.selectedSet).map(function (k) { return +k; })
        .filter(function (n) { return isFinite(n) && n >= 0 && n < S.history.length; })
        .sort(function (a, b) { return b - a; });
      if (!idxs.length) { util.toast('先勾选要删除的消息'); return; }
      var n = idxs.length;
      KB.UI.confirm({
        title: '删除所选消息',
        message: '将删除所选 ' + n + ' 条对话，此操作不可恢复。',
        okText: '删除', cancelText: '取消', danger: true
      }).then(function (ok) {
        if (!ok) return;
        for (var i = 0; i < idxs.length; i++) S.history.splice(idxs[i], 1);
        A.storage.saveHistory(S.history, { replace: true });
        exitSelectMode();
        A.messages.renderHistory();
        util.toast('已删除 ' + n + ' 条');
      });
    }

    function pickedMessages() {
      pruneSelection();
      var picked = [];
      S.history.forEach(function (m, i) { if (S.selectedSet[i]) picked.push(m); });
      return picked;
    }

    function genShareLink() {
      var picked = pickedMessages();
      if (!picked.length) { util.toast('勾选状态已失效，请重新点选要分享的消息'); return; }
      var enc = codec.encodeConv(picked);
      if (!enc) { util.toast('暂无可分享的内容'); return; }
      if (enc.length > L.shareLinkMax) { util.toast('所选内容过长，请减少勾选'); return; }
      var base = global.location.href.split('#')[0].replace(/[^/]*$/, cfg.sharePage);
      var url = base + '#conv=' + encodeURIComponent(enc);
      var title = '';
      for (var i = 0; i < picked.length; i++) {
        if (picked[i].role === 'user') { title = String(picked[i].content || ''); break; }
      }
      title = title.replace(/\s+/g, ' ').trim().slice(0, 40) || '分享的对话';
      util.copy(url, function () {
        var list = localShares();
        list.unshift({ title: title, msgs: picked.length, time: Date.now(), url: url, dev: deviceStamp() });
        saveShares(list);
        util.toast('已复制分享链接（仅含所选 ' + picked.length + ' 条）✅');
        exitSelectMode();
      });
    }

    /* 云端短链：内容（含图片）打包写入云端，链接只带短码。
       镜像域名直写，其它域名由镜像中转页代写。 */
    function genCloudShare() {
      if (genCloudBusy) return;
      if (!KB.CloudShare || !KB.CloudShare.available) { util.toast('云端组件没有加载，暂时无法生成短链'); return; }
      var picked = pickedMessages();
      if (!picked.length) { util.toast('勾选状态已失效，请重新点选要分享的消息'); return; }
      var enc = codec.encodeConvCloud(picked);
      if (!enc) { util.toast('暂无可分享的内容'); return; }
      var maxChars = (cfg.cloud && cfg.cloud.maxPayloadChars) || 12000000;
      if (enc.length > maxChars) { util.toast('所选内容过大（含图片），请减少勾选'); return; }
      var title = '';
      for (var i = 0; i < picked.length; i++) {
        if (picked[i].role === 'user') { title = String(picked[i].content || ''); break; }
      }
      title = title.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '分享的对话';
      genCloudBusy = true;
      util.toast('正在写入云端…');
      KB.CloudShare.createShortShare({ payload: enc, title: title, msgCount: picked.length })
        .then(function (r) {
          genCloudBusy = false;
          if (!r || !r.ok) {
            util.toast('云端写入失败：' + ((r && r.error) || '请稍后重试'));
            return;
          }
          var url = KB.CloudShare.shortUrl(r.code);
          var list = localShares();
          list.unshift({ type: 'cloud', title: title, msgs: picked.length, time: Date.now(), url: url, code: r.code, key: r.key, dev: deviceStamp() });
          saveShares(list);
          util.copy(url);
          showShareLinkDialog(url);
        });
    }

    /* 云端短链结果框：写库是异步的，复制那一下已不算真实点击手势，手机上容易静默失败；
       链接摆进可选中文本框，复制按钮提供一次新点击保证成功 */
    function showShareLinkDialog(url) {
      var ov = document.createElement('div');
      ov.className = 'ai-share-link-ov';
      ov.innerHTML =
        '<div class="ai-share-link-box">' +
          '<div class="ai-share-choice-title">✅ 云端短链已生成</div>' +
          '<div class="ai-share-choice-sub">已尝试自动复制；若粘贴为空，点下面按钮再复制一次</div>' +
          '<div class="ai-share-link-url">' + escText(url) + '</div>' +
          '<div class="ai-share-link-btns">' +
            '<button type="button" class="ai-share-link-copy">复制链接</button>' +
            '<button type="button" class="ai-share-link-done">完成</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(ov);
      global.requestAnimationFrame(function () { ov.classList.add('show'); });
      function close() {
        ov.classList.remove('show');
        setTimeout(function () { try { ov.remove(); } catch (e) {} }, 220);
        exitSelectMode();
        util.toast('已存入分享管理 ✅');
      }
      ov.querySelector('.ai-share-link-copy').addEventListener('click', function () {
        util.copy(url, function () { util.toast('已复制 ✅'); });
      });
      ov.querySelector('.ai-share-link-done').addEventListener('click', close);
      ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    }

    function fmtShareTime(t) {
      var d = new Date(t);
      var p = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function escText(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /* 本机记录与云端清单合并后的完整列表（按时间倒序）。
       云端有、本机没有的短链补一条 cloudOnly 记录，保证任何设备都能看到并删除。 */
    function mergedShares() {
      var locals = localShares();
      var seen = {};
      locals.forEach(function (it) { if (it.code) seen[it.code] = true; });
      var out = locals.slice();
      if (cloudShares && Array.isArray(cloudShares.data) && KB.CloudShare && KB.CloudShare.shortUrl) {
        cloudShares.data.forEach(function (c) {
          if (seen[c.code]) return;
          out.push({
            type: 'cloud', cloudOnly: true,
            title: c.title || '分享的对话',
            msgs: c.msg_count || 0,
            time: Date.parse(c.created_at) || 0,
            url: KB.CloudShare.shortUrl(c.code),
            code: c.code,
            dev: parseStamp(c.device_meta)
          });
        });
      }
      out.sort(function (a, b) { return (b.time || 0) - (a.time || 0); });
      return out;
    }

    /* 一行的设备归属：本机行跟着当前名字走，别人的行用记录里的那份，
       没有设备信息的行统一写“设备未标注” */
    function rowDevice(it) {
      var cur = KB.CloudShare && KB.CloudShare.deviceInfo ? KB.CloudShare.deviceInfo() : null;
      var dev = it.dev || null;
      if (dev && dev.d && cur && dev.d === cur.id) return { name: cur.name || '设备未标注', mine: true };
      if (dev && dev.n) return { name: dev.n, mine: false };
      if (!it.code && cur && cur.name) return { name: cur.name, mine: true };
      return { name: '设备未标注', mine: false };
    }

    /* 合并行 → 本机记录下标；没有对应本机记录时返回 -1 */
    function localIndexOf(item) {
      var ls = localShares();
      for (var i = 0; i < ls.length; i++) {
        if (item.code ? ls[i].code === item.code : (ls[i].url === item.url && ls[i].time === item.time)) return i;
      }
      return -1;
    }

    function renderShareList(box) {
      var list = mergedShares();
      if (!list.length) {
        box.innerHTML = '<div class="ai-share-empty">还没有保存过分享链接。在对话里点分享生成一条，这里就会出现。</div>';
        box.ondblclick = null;
        box.onclick = null;
        return;
      }
      box.innerHTML = list.map(function (it, i) {
        var dev = rowDevice(it);
        return '<div class="ai-share-row" data-i="' + i + '">' +
          '<div class="ai-share-info"><div class="ai-share-title" title="双击修改标题">' + escText(it.title || '分享的对话') + '</div>' +
          '<div class="ai-share-meta">' + fmtShareTime(it.time) + ' · ' + it.msgs + ' 条 · ' +
          (it.code ? '云端' : '长链') + ' · ' + escText(dev.name) + (dev.mine ? '（本机）' : '') + '</div></div>' +
          '<div class="ai-share-acts"><button type="button" data-act="copy">复制</button>' +
          '<button type="button" data-act="del" class="danger">删除</button></div></div>';
      }).join('');
      /* 双击标题就地改名：本机记录改本地，带短链码的行同时同步云端标题 */
      box.ondblclick = function (e) {
        var t = e.target && e.target.closest ? e.target.closest('.ai-share-title') : null;
        if (!t) return;
        var row = t.closest('.ai-share-row');
        if (!row || row.querySelector('.ai-share-title-input')) return;
        var idx = +row.getAttribute('data-i');
        var item = list[idx];
        if (!item) return;
        var li = localIndexOf(item);
        if (li < 0 && !item.code) return;
        var done = false;
        var inp = document.createElement('input');
        inp.className = 'ai-share-title-input';
        inp.maxLength = 60;
        inp.value = li >= 0 ? (localShares()[li].title || '') : (item.title || '');
        t.textContent = '';
        t.appendChild(inp);
        inp.focus();
        inp.select();
        function commit(save) {
          if (done) return;
          done = true;
          var nv = save ? inp.value.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
          if (save && nv) {
            if (li >= 0) {
              var fresh = localShares();
              if (fresh[li]) { fresh[li].title = nv; saveShares(fresh); }
            }
            if (item.code && KB.CloudShare && KB.CloudShare.available && KB.CloudShare.updateShareTitle) {
              KB.CloudShare.updateShareTitle(item.code, nv).then(function (ok) {
                if (ok && cloudShares && Array.isArray(cloudShares.data)) {
                  cloudShares.data.forEach(function (c) { if (c.code === item.code) c.title = nv; });
                } else if (!ok) {
                  util.toast('云端标题同步失败，可稍后重试改名');
                }
                renderShareList(box);
              });
            }
          }
          renderShareList(box);
        }
        inp.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
          else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
        });
        inp.addEventListener('blur', function () { commit(true); });
        inp.addEventListener('click', function (ev) { ev.stopPropagation(); });
      };
      box.onclick = function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('button') : null;
        if (!btn) return;
        var row = btn.closest('.ai-share-row');
        if (!row) return;
        var idx = +row.getAttribute('data-i');
        var item = list[idx];
        if (!item) return;
        if (btn.getAttribute('data-act') === 'copy') {
          util.copy(item.url, function () { util.toast('分享链接已复制 ✅'); });
        } else if (btn.getAttribute('data-act') === 'del') {
          var isCloud = !!item.code;
          if (!global.KB || !global.KB.UI || !global.KB.UI.confirm) {
            util.toast('确认组件没有加载，暂时无法删除');
            return;
          }
          global.KB.UI.confirm({
            title: '删除分享',
            message: isCloud
              ? '会删除云端内容，这条短链立刻失效，所有设备都不再显示。确定吗？'
              : '只删除这台设备上的记录，链接本身仍然有效。确定吗？',
            okText: '删除', cancelText: '取消', danger: true
          }).then(function (ok) {
            if (!ok) return;
            var del = isCloud
              ? (KB.CloudShare && KB.CloudShare.available
                ? KB.CloudShare.deleteShortShare(item.code, item.key) : Promise.resolve(false))
              : Promise.resolve(true);
            del.then(function (cloudOk) {
              /* false=请求失败保留本机记录；'missing'=云端本无此行，照样清掉本机记录 */
              if (isCloud && cloudOk === false) {
                util.toast('云端删除失败，请稍后重试');
                return;
              }
              /* 云端清单缓存与本机记录同步移除 */
              if (isCloud && cloudShares && Array.isArray(cloudShares.data)) {
                cloudShares.data = cloudShares.data.filter(function (c) { return c.code !== item.code; });
              }
              var li = localIndexOf(item);
              if (li >= 0) {
                var fresh = localShares();
                if (fresh[li]) { fresh.splice(li, 1); saveShares(fresh); }
              }
              renderShareList(box);
              util.toast(isCloud ? (cloudOk === 'missing' ? '云端已无这条记录，已从列表移除' : '已删除（含云端内容）') : '已从本机记录移除');
            });
          });
        }
      };
    }

    /* 打开即渲染本机记录；先凭管理密钥把云端行认领到当前码上，再拉清单合并重绘 */
    function refreshShareList(box) {
      renderShareList(box);
      if (KB.CloudShare && KB.CloudShare.available && KB.CloudShare.claimShares) {
        var claims = localShares().filter(function (it) { return it.code && it.key; });
        KB.CloudShare.claimShares(claims).catch(function () {});
      }
      if (KB.CloudShare && KB.CloudShare.available && KB.CloudShare.listShares) {
        KB.CloudShare.listShares().then(function (res) {
          if (res && res.ok) {
            cloudShares = res;
            renderShareList(box);
          }
        });
      }
    }

    function openShareManage() {
      var mask = global.document.getElementById('aiShareManageMask');
      if (!mask) {
        mask = global.document.createElement('div');
        mask.className = 'ai-share-mgr-mask';
        mask.id = 'aiShareManageMask';
        mask.innerHTML = '<div class="ai-share-mgr">' +
          '<div class="ai-share-mgr-head"><h3>管理分享</h3>' +
          '<p class="ai-share-mgr-sub">云端清单全设备同步，可复制、改名、删除；双击标题改名。</p></div>' +
          '<div class="ai-share-mgr-list" id="aiShareMgrList"></div>' +
          '<div class="ai-share-mgr-foot"><button type="button" class="ai-share-mgr-close">关闭</button></div></div>';
        global.document.body.appendChild(mask);
        mask.querySelector('.ai-share-mgr-close').onclick = function () { mask.classList.remove('show'); };
        mask.addEventListener('click', function (e) { if (e.target === mask) mask.classList.remove('show'); });
      }
      mask.classList.add('show');
      refreshShareList(mask.querySelector('#aiShareMgrList'));
    }

    function bindManageButton() {
      var btn = global.document.getElementById('aiShareManage');
      if (btn) return;
      var anchor = global.document.getElementById('aiShare');
      if (!anchor || !anchor.parentNode) return;
      btn = global.document.createElement('button');
      btn.id = 'aiShareManage';
      btn.title = '分享管理';
      btn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5h14l2 9H3L5 5z"/><path d="M3 14v4a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-4"/><path d="M9 18h6"/></svg>';
      anchor.parentNode.insertBefore(btn, anchor.nextSibling);
      btn.addEventListener('click', openShareManage);
    }

    function openShareChoice() {
      if (shareImgBusy) { util.toast('正在生成分享图片，请稍候…'); return; }
      var picked = pickedMessages();
      if (!picked.length) { util.toast('勾选状态已失效，请重新点选要分享的消息'); return; }
      var cloudReady = KB.CloudShare && KB.CloudShare.available;
      var cloudBtn = cloudReady
        ? '<button type="button" class="ai-share-opt" data-mode="cloud">' +
            '<span class="opt-txt"><span class="opt-tt">☁️云端短链</span><span class="opt-dd">内容存到云端生成短链，图片也能一起分享</span></span>' +
          '</button>'
        : '';
      var overlay = document.createElement('div');
      overlay.className = 'ai-share-choice-ov';
      overlay.innerHTML =
        '<div class="ai-share-choice-box">' +
          '<div class="ai-share-choice-title">生成分享</div>' +
          '<div class="ai-share-choice-sub">已选 ' + picked.length + ' 条对话，请选择分享方式：</div>' +
          cloudBtn +
          '<button type="button" class="ai-share-opt" data-mode="link">' +
            '<span class="opt-txt"><span class="opt-tt">🔗生成链接</span><span class="opt-dd">复制一条分享链接，对方打开即可查看所选对话</span></span>' +
          '</button>' +
          '<button type="button" class="ai-share-opt" data-mode="img">' +
            '<span class="opt-txt"><span class="opt-tt">🖼️生成图片</span><span class="opt-dd">把所选对话渲染成一张图片，保存到相册或下载</span></span>' +
          '</button>' +
          '<button type="button" class="ai-share-choice-cancel">取消</button>' +
        '</div>';
      document.body.appendChild(overlay);
      global.requestAnimationFrame(function () { overlay.classList.add('show'); });
      function closeChoice() {
        overlay.classList.remove('show');
        setTimeout(function () { overlay.remove(); }, 220);
      }
      overlay.addEventListener('click', function (e) {
        var opt = e.target && e.target.closest ? e.target.closest('.ai-share-opt') : null;
        if (opt && !opt.disabled) {
          closeChoice();
          if (opt.dataset.mode === 'cloud') genCloudShare();
          else if (opt.dataset.mode === 'link') genShareLink();
          else generateShareImage();
          return;
        }
        if (e.target === overlay || (e.target.closest && e.target.closest('.ai-share-choice-cancel'))) {
          closeChoice();
        }
      });
    }

    function loadHtml2Canvas() {
      if (global.html2canvas) return Promise.resolve(global.html2canvas);
      var urls = cfg.share.html2canvasUrls;
      function tryLoad(i) {
        return new Promise(function (resolve, reject) {
          if (i >= urls.length) { reject(new Error('组件加载失败，请检查网络')); return; }
          var s = document.createElement('script');
          var done = false;
          s.src = urls[i];
          s.onload = function () {
            if (done) return;
            done = true;
            if (global.html2canvas) resolve(global.html2canvas);
            else tryLoad(i + 1).then(resolve, reject);
          };
          s.onerror = function () {
            if (done) return;
            done = true;
            tryLoad(i + 1).then(resolve, reject);
          };
          setTimeout(function () {
            if (done || global.html2canvas) return;
            done = true;
            try { s.remove(); } catch (e) {}
            tryLoad(i + 1).then(resolve, reject);
          }, cfg.share.html2canvasTimeout);
          document.head.appendChild(s);
        });
      }
      return tryLoad(0);
    }

    function cssColor(name) {
      return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#ffffff';
    }

    function buildShareImage(h2c, picked) {
      return new Promise(function (resolve, reject) {
        var wrap = document.createElement('div');
        wrap.className = 'ai-share-img-wrap';

        var head = document.createElement('div');
        head.className = 'ai-share-img-head';
        head.innerHTML = '<div>🤖 AI 答疑助手 · 分享片段</div>';
        wrap.appendChild(head);

        var body = document.createElement('div');
        body.className = 'ai-share-img-body';
        picked.forEach(function (p) {
          var src = null;
          try { src = D.msgsEl.querySelector('.ai-msg[data-idx="' + p.i + '"]'); } catch (e) {}
          var node;
          if (src) {
            node = src.cloneNode(true);
            node.querySelectorAll('.ai-msg-actions, .ai-select-box, .ai-cursor').forEach(function (n) {
              n.remove();
            });
            node.classList.remove('selected');
          } else {
            node = document.createElement('div');
            node.className = 'ai-msg ' + (p.m.role === 'user' ? 'user' : 'ai');
            if (p.m.role === 'user') node.textContent = p.m.content || '';
            else node.innerHTML = A.markdown.renderMD(p.m.content || '');
          }
          body.appendChild(node);
        });
        wrap.appendChild(body);

        var foot = document.createElement('div');
        foot.className = 'ai-share-img-foot';
        foot.textContent = cfg.share.downloadedTip;
        wrap.appendChild(foot);
        document.body.appendChild(wrap);

        var cleanup = function () { try { wrap.remove(); } catch (e) {} };
        var waitImgs = [];
        wrap.querySelectorAll('img').forEach(function (img) {
          if (img.complete) return;
          waitImgs.push(new Promise(function (res) {
            img.addEventListener('load', res, { once: true });
            img.addEventListener('error', res, { once: true });
          }));
        });
        var fontsReady = (document.fonts && document.fonts.ready) ? document.fonts.ready : Promise.resolve();
        Promise.all([fontsReady, Promise.all(waitImgs)]).then(function () {
          return new Promise(function (res) { setTimeout(res, 60); });
        }).then(function () {
          var h = wrap.offsetHeight || 0;
          if (!h) { cleanup(); reject(new Error('渲染失败')); return; }
          if (h > L.shareImageMaxHeight) {
            cleanup();
            reject(new Error('内容过长，建议减少勾选后重试'));
            return;
          }
          var scale = 2;
          if (h * scale > L.shareImageScaleLimit) scale = Math.max(1, L.shareImageScaleLimit / h);
          h2c(wrap, {
            backgroundColor: cssColor('--ai-c001'),
            scale: scale,
            useCORS: true,
            logging: false,
            width: L.shareImageWidth,
            height: h
          }).then(function (canvas) {
            var dataUrl = '';
            try { dataUrl = canvas.toDataURL('image/png'); }
            catch (e) { console.error('[ai-share] toDataURL 失败:', e); }
            cleanup();
            if (dataUrl) resolve(dataUrl);
            else reject(new Error('导出图片失败'));
          }).catch(function (err) { cleanup(); reject(err); });
        }).catch(function (err) { cleanup(); reject(err); });
      });
    }

    function generateShareImage() {
      if (shareImgBusy) return;
      pruneSelection();
      var picked = [];
      S.history.forEach(function (m, i) { if (S.selectedSet[i]) picked.push({ m: m, i: i }); });
      if (!picked.length) { util.toast('勾选状态已失效，请重新点选要分享的消息'); return; }
      /* 勾了但 DOM 里找不到节点时先重绘补齐，否则图片会莫名少几条 */
      if (picked.some(function (p) {
        return !D.msgsEl.querySelector('.ai-msg[data-idx="' + p.i + '"]');
      })) {
        A.messages.renderHistory();
        picked = [];
        S.history.forEach(function (m, i) { if (S.selectedSet[i]) picked.push({ m: m, i: i }); });
        if (!picked.length) { util.toast('请重新点选要分享的消息'); return; }
      }
      shareImgBusy = true;
      util.toast('正在生成分享图片，请稍候…');
      loadHtml2Canvas().then(function (h2c) {
        return buildShareImage(h2c, picked);
      }).then(function (dataUrl) {
        shareImgBusy = false;
        shareImgDataUrl = dataUrl;
        exitSelectMode();
        showShareImgPreview();
      }).catch(function (err) {
        shareImgBusy = false;
        console.error('[ai-share] 生成图片失败:', err);
        util.toast('图片生成失败：' + ((err && err.message) || '请检查网络后重试'));
      });
    }

    function showShareImgPreview() {
      if (!shareImgDataUrl) return;
      var ov = document.createElement('div');
      ov.className = 'ai-share-img-ov';
      ov.innerHTML =
        '<div class="ai-share-img-scroll"><img alt="分享图片" /></div>' +
        '<div class="ai-share-img-tip">✅ 图片已生成 · 长按图片可直接保存；点「保存图片」可保存到相册或下载</div>' +
        '<div class="ai-share-img-btns">' +
          '<button type="button" class="ai-share-img-save">保存图片</button>' +
          '<button type="button" class="ai-share-img-close">关闭</button>' +
        '</div>';
      var img = ov.querySelector('img');
      if (img) img.src = shareImgDataUrl;
      document.body.appendChild(ov);
      global.requestAnimationFrame(function () { ov.classList.add('show'); });
      function closePreview() {
        ov.classList.remove('show');
        setTimeout(function () { try { ov.remove(); } catch (e) {} }, 230);
      }
      var saveBtn = ov.querySelector('.ai-share-img-save');
      if (saveBtn) {
        saveBtn.addEventListener('click', function () {
          saveShareImgToAlbum(saveBtn, closePreview);
        });
      }
      var closeBtn = ov.querySelector('.ai-share-img-close');
      if (closeBtn) closeBtn.addEventListener('click', closePreview);
      ov.addEventListener('click', function (e) { if (e.target === ov) closePreview(); });
    }

    function downloadShareImg(done) {
      try {
        var d = new Date();
        function p(n) { return (n < 10 ? '0' : '') + n; }
        var name = cfg.share.fileNamePrefix + d.getFullYear() +
          p(d.getMonth() + 1) + p(d.getDate()) + '_' +
          p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.png';
        var a = document.createElement('a');
        a.href = shareImgDataUrl;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { try { a.remove(); } catch (e) {} }, 120);
        util.toast('图片已开始下载；若未自动保存，可在预览中长按图片另存');
        if (typeof done === 'function') done();
      } catch (err) {
        console.error('[ai-share] 下载失败:', err);
        util.toast('当前环境不支持自动下载，请长按预览图片保存');
      }
    }

    function saveShareImgToAlbum(btn, done) {
      if (!shareImgDataUrl) { util.toast('图片还没生成好，请稍候'); return; }
      if (global.wusiSaveImage) {
        if (btn) btn.disabled = true;
        util.toast('正在保存到相册…');
        try {
          global.wusiSaveImage(shareImgDataUrl).then(function (result) {
            if (btn) btn.disabled = false;
            if (result && result.status === 'success') {
              util.toast('图片已保存到相册 ✅');
              if (typeof done === 'function') done();
            } else {
              util.toast('保存失败：' + ((result && result.message) || '未知错误'));
            }
          }).catch(function (err) {
            if (btn) btn.disabled = false;
            console.error('[ai-share] 保存相册失败:', err);
            downloadShareImg(done);
          });
        } catch (err) {
          if (btn) btn.disabled = false;
          console.error('[ai-share] 保存相册异常:', err);
          downloadShareImg(done);
        }
      } else {
        downloadShareImg(done);
      }
    }

    /* 点空白处也按点击位置找最近的一条消息：气泡窄的时候整行都能勾 */
    function msgAtPoint(y) {
      var nodes = D.msgsEl.querySelectorAll('.ai-msg[data-idx]');
      var near = null;
      var nearGap = Infinity;
      for (var i = 0; i < nodes.length; i++) {
        var r = nodes[i].getBoundingClientRect();
        if (r.height && y >= r.top && y <= r.bottom) return nodes[i];
        var gap = y < r.top ? r.top - y : y - r.bottom;
        if (gap < nearGap) { nearGap = gap; near = nodes[i]; }
      }
      return nearGap <= 16 ? near : null;
    }

    function bindEvents() {
      bindManageButton();
      D.msgsEl.addEventListener('click', function (e) {
        if (!S.selecting) return;
        /* 勾选时清除文本选区，避免高亮残留 */
        try { var sel = global.getSelection(); if (sel && !sel.isCollapsed) sel.removeAllRanges(); } catch (err) {}
        var div = e.target && e.target.closest ? e.target.closest('.ai-msg') : null;
        if (!div) div = msgAtPoint(e.clientY);
        if (!div) return;
        if (div.classList.contains('sys') || div.classList.contains('err')) return;
        var idx = +div.dataset.idx;
        if (!isFinite(idx) || idx < 0) {
          util.toast('这条还没生成完，等它结束再勾选');
          return;
        }
        if (S.selectedSet[idx]) {
          delete S.selectedSet[idx];
          div.classList.remove('selected');
        } else {
          S.selectedSet[idx] = true;
          div.classList.add('selected');
        }
        updateShareCount();
      });
      if (D.shareGen) D.shareGen.addEventListener('click', function () {
        if (S.selectMode === 'delete') deleteSelected();
        else openShareChoice();
      });
      if (D.shareCancel) D.shareCancel.addEventListener('click', exitSelectMode);
      if (D.shareAll) {
        D.shareAll.addEventListener('click', function () {
          pruneSelection();
          var allSel = Object.keys(S.selectedSet).length === countSelectable() && countSelectable() > 0;
          D.msgsEl.querySelectorAll('.ai-msg').forEach(function (div) {
            if (div.classList.contains('sys') || div.classList.contains('err')) return;
            var idx = +div.dataset.idx;
            if (!isFinite(idx) || idx < 0) return;
            if (allSel) { delete S.selectedSet[idx]; div.classList.remove('selected'); }
            else { S.selectedSet[idx] = true; div.classList.add('selected'); }
          });
          updateShareCount();
        });
      }
    }

    return {
      loadSharedConv: loadSharedConv,
      setSharedReadOnly: setSharedReadOnly,
      enterSelectMode: enterSelectMode,
      exitSelectMode: exitSelectMode,
      deleteSelected: deleteSelected,
      pruneSelection: pruneSelection,
      shiftSelectionAfter: shiftSelectionAfter,
      updateShareCount: updateShareCount,
      genShareLink: genShareLink,
      generateShareImage: generateShareImage,
      openShareManage: openShareManage,
      bindEvents: bindEvents
    };
  }

  KB.AIShare = { create: create };
})(window);
