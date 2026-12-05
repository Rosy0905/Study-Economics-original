/* 云端备份 · 面板与上传弹窗的接线。
   依赖：KB.CloudBackup（engine/cloud/cloud.js）、主页同步模块 cloud API
   （home.js 把 KB.Sync.mount 的返回值传进来）、KB.UI 的弹层与轻提示。

   快照互不合并：上传 = 新增一份完整备份；恢复 = 备份里有哪块就覆盖哪块，
   本机多出的数据不动（与导入 JSON 文件同一条确认与覆盖链路）。

   快照保留最近 5 份（云端全局，不分设备），超出在上传后由云端函数自动清理。 */
(function (global) {
  'use strict';

  var KB = global.KB = global.KB || {};

  var esc = KB.escape;

  function fmtBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /* 同步码行的事件委托在面板挂载前就绑定，用不到面板里的 toast 闭包，
     这里单独给一个全站轻提示的入口 */
  function say(text) {
    if (KB.UI && KB.UI.toast) KB.UI.toast(text);
  }

  /* 面板层最后一道提示防线。云端接口已摊平错误，但 build 等本地抛错
     仍可能是普通对象，统一交给 cloud.js 的同一函数处理，口径一致 */
  function errText(e, fallback) {
    try {
      if (KB.CloudBackup && KB.CloudBackup.errText) return KB.CloudBackup.errText(e, fallback);
    } catch (x) {}
    var s = (e && e.message) || e;
    return (s == null || s === '' || String(s) === '[object Object]') ? (fallback || '云端操作失败') : String(s);
  }

  /* 面板挂载后把快照列表刷新函数挂到这里，同步码行的事件委托据此刷新 */
  var panelRefresh = null;

  /* ISO 时间 → 「MM-DD HH:MM」本地展示 */
  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '时间未知';
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /* 同步码行：事件委托绑定，脚本加载即生效，不依赖面板挂载时序 */
  var EYE_OPEN = "<svg viewBox='0 0 20 14' width='18' height='13' aria-hidden='true'><path d='M1.5 7C3.6 3.4 6.6 1.5 10 1.5s6.4 1.9 8.5 5.5C16.4 10.6 13.4 12.5 10 12.5S3.6 10.6 1.5 7z' fill='none' stroke='currentColor' stroke-width='1.3' stroke-linejoin='round'/><circle cx='10' cy='7' r='2.6' fill='none' stroke='currentColor' stroke-width='1.3'/></svg>";
  var EYE_OFF = "<svg viewBox='0 0 20 14' width='18' height='13' aria-hidden='true'><path d='M1.5 7C3.6 3.4 6.6 1.5 10 1.5s6.4 1.9 8.5 5.5C16.4 10.6 13.4 12.5 10 12.5S3.6 10.6 1.5 7z' fill='none' stroke='currentColor' stroke-width='1.3' stroke-linejoin='round'/><circle cx='10' cy='7' r='2.6' fill='none' stroke='currentColor' stroke-width='1.3'/><path d='M3.5 12L16.5 2' stroke='currentColor' stroke-width='1.3' stroke-linecap='round'/></svg>";
  /* 长按「应用」：弹窗确认后把同步码改回本机最初的那个 */
  var LP_MS = 600;
  var lpTimer = 0;
  var lpFired = false;

  /* 弹窗里只露头尾各几位：位数随码长收，8 位的手填码不会整串露出来 */
  function shortCode(code) {
    var s = String(code || '');
    var n = Math.max(1, Math.min(4, Math.floor(s.length / 3)));
    return s.slice(0, n) + '…' + s.slice(-n);
  }

  function restoreOriginDialog() {
    if (!KB.CloudBackup || !KB.CloudBackup.available) { say('云端组件未就绪，请刷新页面后重试'); return; }
    var origin = KB.CloudBackup.originCode ? KB.CloudBackup.originCode() : '';
    var cur = KB.CloudBackup.ownerCode();
    if (!origin) { say('本机没有记录原始同步码'); return; }
    if (origin === cur) { say('当前已在用原始同步码'); return; }
    KB.UI.confirm({
      title: '恢复本机原始同步码',
      message: '把同步码改回本机最初的那个（' + shortCode(origin) +
        '）。云端按码分账，改回后看到的是那个码下的快照与分享清单。',
      okText: '恢复', cancelText: '取消'
    }).then(function (ok) {
      if (!ok) return;
      Promise.resolve(KB.CloudBackup.restoreOriginCode()).then(function (r) {
        if (!r || !r.ok) { say('恢复失败：' + (errText(r && r.error, '请稍后重试'))); return; }
        var inp = document.getElementById('cloudCodeInput');
        if (inp) { inp.value = r.code; inp.classList.add('masked'); }
        var eyeEl = document.getElementById('cloudCodeEye');
        if (eyeEl) eyeEl.innerHTML = EYE_OFF;
        say('已恢复本机原始同步码');
        if (panelRefresh) panelRefresh();
      }, function (err) {
        say('恢复失败：' + ((err && err.message) || '请稍后重试'));
      });
    });
  }

  document.addEventListener('pointerdown', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var btn = t.closest('#cloudCodeApply');
    if (!btn || btn.disabled) return;
    lpFired = false;
    if (lpTimer) clearTimeout(lpTimer);
    lpTimer = setTimeout(function () { lpTimer = 0; lpFired = true; restoreOriginDialog(); }, LP_MS);
  });

  ['pointerup', 'pointercancel'].forEach(function (name) {
    document.addEventListener(name, function (e) {
      var t = e.target;
      if (!t || !t.closest || !t.closest('#cloudCodeApply')) return;
      if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; }
    });
  });

  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var eye = t.closest('#cloudCodeEye');
    if (eye) {
      var inp = document.getElementById('cloudCodeInput');
      if (!inp) return;
      /* 遮住靠样式实现，输入框始终是普通文本框，不触发浏览器的密码保存提示 */
      var masked = inp.classList.contains('masked');
      inp.classList.toggle('masked', !masked);
      eye.innerHTML = masked ? EYE_OPEN : EYE_OFF;
      return;
    }
    var apply = t.closest('#cloudCodeApply');
    if (!apply) return;
    if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; }
    /* 长按已经走过恢复流程，松手带来的这次点击不再当作「应用」 */
    if (lpFired) { lpFired = false; return; }
    if (!KB.CloudBackup || !KB.CloudBackup.available) { say('云端组件未就绪，请刷新页面后重试'); return; }
    var input = document.getElementById('cloudCodeInput');
    if (!input) return;
    var next = String(input.value || '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9]{8,64}$/.test(next)) { say('同步码需 8-64 位字母或数字'); return; }
    var prev = KB.CloudBackup.ownerCode();
    if (next === prev) { say('这个码已经在用了'); return; }
    apply.disabled = true;
    var job;
    try { job = KB.CloudBackup.setOwnerCode(next); }
    catch (err) {
      apply.disabled = false;
      say('应用失败：' + ((err && err.message) || '请稍后重试'));
      return;
    }
    Promise.resolve(job).then(function (r) {
      apply.disabled = false;
      if (!r || !r.ok) { say('应用失败：' + (errText(r && r.error, '请稍后重试'))); return; }
      say('同步码已应用');
      input.classList.add('masked');
      var eyeEl = document.getElementById('cloudCodeEye');
      if (eyeEl) eyeEl.innerHTML = EYE_OFF;
      if (panelRefresh) panelRefresh();
    }, function (err) {
      apply.disabled = false;
      say('应用失败：' + ((err && err.message) || '请稍后重试'));
    });
  });

  KB.CloudUI = {
    mount: function (opt) {
      var sync = opt && opt.sync;
      if (!sync || !sync.cloud) return null;
      if (!KB.CloudBackup || !KB.CloudBackup.available) return null;

      var toast = (opt && opt.toast) || function () {};

      var overlay = document.getElementById('cloudOverlay');
      var snapList = document.getElementById('cloudSnapList');
      var snapMeta = document.getElementById('cloudSnapMeta');
      var upBtn = document.getElementById('cloudUpBtn');
      var downBtn = document.getElementById('cloudDownBtn');
      var cancelBtn = document.getElementById('cloudCancel');

      var upOverlay = document.getElementById('cloudUploadOverlay');
      var upSize = document.getElementById('cloudUpSize');
      var upOk = document.getElementById('cloudUpOk');
      var upCancel = document.getElementById('cloudUpCancel');
      var cbStudy = document.getElementById('cUpStudy');
      var cbImages = document.getElementById('cUpImages');
      var cbConfig = document.getElementById('cUpConfig');
      var cbHistory = document.getElementById('cUpHistory');
      var optStudy = document.getElementById('cOptStudy');
      var optImages = document.getElementById('cOptImages');
      var optConfig = document.getElementById('cOptConfig');
      var optHistory = document.getElementById('cOptHistory');
      var codeInput = document.getElementById('cloudCodeInput');
      var codeEye = document.getElementById('cloudCodeEye');
      var codeApply = document.getElementById('cloudCodeApply');
      var devEdit = document.getElementById('cloudDevEdit');
      var devRow = document.getElementById('cloudDevRow');
      var devName = document.getElementById('cloudDevName');
      var devSave = document.getElementById('cloudDevSave');
      var devCancel = document.getElementById('cloudDevCancel');

      if (!overlay || !snapList || !upOverlay) return null;

      var prepared = null;   /* cloudPrepare() 的结果缓存 */
      var uploading = false;
      var restoring = false;


      function fillCode() {
        if (codeInput && KB.CloudBackup) codeInput.value = KB.CloudBackup.ownerCode();
      }

      /* 默认遮住：打开面板时同步码显示为圆点，点眼睛才看明文 */
      function maskCode() {
        if (!codeInput) return;
        codeInput.classList.add('masked');
        if (codeEye) codeEye.innerHTML = EYE_OFF;
      }

      function show(el) { el.classList.add('show'); }
      function hide(el) { el.classList.remove('show'); }

      function open() {
        show(overlay);
        fillCode();
        maskCode();
        refreshList();
      }
      function close() {
        hide(overlay);
      }

      /* ---------------- 快照列表 ---------------- */

      /* 摘要里存 {d:设备 id, n:设备名, t:内容口径}；早期快照是纯文本，照旧显示 */
      var lastList = [];

      function snapInfo(it) {
        var s = String((it && it.summary) || '');
        try {
          var d = JSON.parse(s);
          if (d && d.v === 1 && d.t) {
            return { dev: String(d.d || ''), name: String(d.n || ''), note: String(d.t) };
          }
        } catch (e) {}
        return { dev: '', name: '', note: s || '未记录内容摘要' };
      }

      function myDevice() {
        try { return KB.CloudBackup.deviceInfo ? KB.CloudBackup.deviceInfo() : { id: '', name: '' }; }
        catch (e) { return { id: '', name: '' }; }
      }

      function renderList(list) {
        lastList = list || [];
        if (!list.length) {
          snapList.innerHTML = '<div class="cloud-snap-empty">云端还没有快照，先上传一份吧</div>';
          snapMeta.textContent = '';
          return;
        }
        var total = 0;
        list.forEach(function (it) { total += (+it.byte_size || 0); });
        snapMeta.textContent = '共 ' + list.length + ' 份 · 约 ' + fmtBytes(total);

        var me = myDevice();
        var html = '';
        list.forEach(function (it) {
          var info = snapInfo(it);
          var mine = !!info.dev && info.dev === me.id;
          /* 本机行跟当前设备名走，别人的行用快照里存的那份，缺信息统一写未标注 */
          var label = mine ? (me.name || '设备未标注') : (info.name || '设备未标注');
          html += '<div class="cloud-snap-item" data-id="' + esc(String(it.id)) + '">' +
            '<span class="dot"></span>' +
            '<span class="tm">' + esc(fmtTime(it.created_at)) + '</span>' +
            '<span class="sum" title="' + esc(info.note) + '">' + esc(label + (mine ? '（本机）' : '')) + '</span>' +
            '<span class="sz">' + esc(fmtBytes(+it.byte_size || 0)) + '</span>' +
            '<button class="del" type="button" data-id="' + esc(String(it.id)) + '">删除</button>' +
            '</div>';
        });
        snapList.innerHTML = html;
      }

      function refreshList() {
        snapList.innerHTML = '<div class="cloud-snap-empty">正在读取云端快照…</div>';
        snapMeta.textContent = '';
        KB.CloudBackup.listSnapshots().then(function (res) {
          if (!res.ok) {
            snapList.innerHTML = '<div class="cloud-snap-empty">云端暂不可用：' + esc(errText(res.error, '')) + '\n可能是网络问题、额度用尽或会员到期</div>';
            return;
          }
          renderList(res.data || []);
        });
      }

      panelRefresh = refreshList;

      /* 点快照 = 恢复：拉全文 → 走导入确认（模块明细在确认层里列清） */
      snapList.addEventListener('click', function (e) {
        var delBtn = e.target.closest('.del');
        if (delBtn) {
          e.stopPropagation();
          askDelete(delBtn.getAttribute('data-id'));
          return;
        }
        var item = e.target.closest('.cloud-snap-item');
        if (!item || restoring) return;
        restoring = true;
        var id = item.getAttribute('data-id');
        KB.CloudBackup.fetchSnapshot(id).then(function (res) {
          if (!res.ok) { toast('读取快照失败：' + errText(res.error, '')); return; }
          var raw = res.data && res.data.payload;
          var obj = null;
          if (raw && typeof raw === 'object') obj = raw;
          else {
            try { obj = JSON.parse(raw); }
            catch (err) { toast('快照内容损坏，无法恢复'); return; }
          }
          return sync.cloud.importObject(obj).then(function () { return true; });
        }).catch(function (err) {
          toast('恢复中断：' + errText(err, '请稍后重试'));
        }).then(function () {
          restoring = false;
        });
      });

      function askDelete(id) {
        if (!id) return;
        var ask = (KB.UI && KB.UI.confirm)
          ? KB.UI.confirm
          : function (o) { return Promise.resolve(global.confirm(o.message)); };
        Promise.resolve(ask({
          title: '删除快照',
          message: '删除后无法找回。\n\n确定删除这份云端快照吗？',
          okText: '删除',
          danger: true
        })).then(function (ok) {
          if (!ok) return;
          KB.CloudBackup.deleteSnapshot(id).then(function (res) {
            if (!res.ok) { toast('删除失败：' + errText(res.error, '')); return; }
            if (!res.deleted) { toast('删除失败：快照不存在或已被清理'); return; }
            toast('快照已删除');
            refreshList();
          });
        });
      }

      /* ---------------- 上传弹窗 ---------------- */

      /* 无数据的分类整条禁用并取消勾选，避免空选 */
      function setOptEnabled(label, cb, has) {
        if (!cb) return;
        var none = !has;
        cb.disabled = none;
        cb.checked = !none;
        if (label) label.classList.toggle('disabled', none);
      }

      function uploadOpts() {
        return {
          study: !cbStudy || cbStudy.checked,
          images: !cbImages || cbImages.checked,
          config: !cbConfig || cbConfig.checked,
          history: !cbHistory || cbHistory.checked
        };
      }

      /* 上传按钮两道门：数据没统计完不准点，没勾任何数据类也不准点。
         图片必须依附正文，只勾图片时 build 会抛错，与其点下去再报错，
         不如直接置灰。与导出面板的 syncExportBtn 同一口径 */
      function syncUpBtn() {
        if (!upOk) return;
        var o = uploadOpts();
        upOk.disabled = !prepared || !(o.study || o.config || o.history);
      }

      function refreshUpSize() {
        syncUpBtn();
        if (!upSize) return;
        if (!prepared) { upSize.textContent = '正在统计本机数据…'; return; }
        var bytes = prepared.estimate(uploadOpts());
        upSize.innerHTML = '☁️ 将存到云端 · 预计约 <b>' + esc(fmtBytes(bytes)) + '</b>';
      }

      function syncUpOptions() {
        if (!prepared) return;
        setOptEnabled(optStudy, cbStudy, prepared.counts.study > 0);
        setOptEnabled(optConfig, cbConfig, prepared.counts.aiConfig > 0);
        setOptEnabled(optHistory, cbHistory, prepared.counts.aiHistory > 0);
        var st = prepared.imagesState();
        var imgs = st === 'ok' && prepared.imagesCount() > 0;
        setOptEnabled(optImages, cbImages, imgs);
        refreshUpSize();
      }

      function openUpload() {
        show(upOverlay);
        prepared = null;
        uploading = false;
        if (upOk) { upOk.textContent = '上传到云端'; upOk.disabled = true; }
        upSize.textContent = '正在统计本机数据…';
        sync.cloud.prepare().then(function (p) {
          prepared = p;
          if (!p.total) {
            hide(upOverlay);
            toast('本机暂无记录，先学一点再备份吧~~');
            return;
          }
          syncUpOptions();
        });
      }

      if (cbStudy) cbStudy.addEventListener('change', refreshUpSize);
      if (cbImages) cbImages.addEventListener('change', refreshUpSize);
      if (cbConfig) cbConfig.addEventListener('change', refreshUpSize);
      if (cbHistory) cbHistory.addEventListener('change', refreshUpSize);

      if (upOk) {
        upOk.addEventListener('click', function () {
          if (uploading) return;
          uploading = true;
          upOk.textContent = '上传中…';
          upOk.disabled = true;
          function reset() { uploading = false; upOk.textContent = '上传到云端'; syncUpBtn(); }
          /* build 的兜底文案来自导出面板（图片跟着正文一起导出），
             云上传场景里改成上传，免得让人以为点错了按钮 */
          function upErr(e) {
            var s = errText(e, '上传失败');
            toast('上传失败：' + s.replace('一起导出', '一起上传'));
          }
          var built;
          try { built = sync.cloud.build(uploadOpts()); }
          catch (err) {
            reset();
            upErr(err);
            return;
          }
          Promise.resolve(built).then(function (payload) {
            var dev = myDevice();
            return KB.CloudBackup.uploadSnapshot({
              payload: JSON.stringify(payload),
              summary: JSON.stringify({ v: 1, d: dev.id, n: dev.name, t: payload.note || '' })
            }).then(function (res) {
              reset();
              if (!res.ok) { toast(errText(res.error, '上传失败')); return; }
              hide(upOverlay);
              toast('已备份到云端：' + (payload.note || ''));
              refreshList();
            });
          }).catch(function (err) {
            reset();
            upErr(err);
          });
        });
      }
      if (upCancel) {
        upCancel.addEventListener('click', function () { hide(upOverlay); });
      }

      /* ---------------- 本机设备名 ---------------- */

      function openDevEdit() {
        if (!devRow || !devName) return;
        devName.value = myDevice().name || '';
        devRow.classList.remove('hide');
        try { devName.focus(); devName.select(); } catch (e) {}
      }
      function closeDevEdit() { if (devRow) devRow.classList.add('hide'); }
      function saveDevEdit() {
        if (!KB.CloudBackup.setDeviceName) return;
        if (!KB.CloudBackup.setDeviceName(devName.value)) { toast('名字不能为空'); return; }
        closeDevEdit();
        renderList(lastList);
        toast('设备名已更新');
      }
      if (devEdit) devEdit.addEventListener('click', function (e) { e.stopPropagation(); openDevEdit(); });
      if (devCancel) devCancel.addEventListener('click', closeDevEdit);
      if (devSave) devSave.addEventListener('click', saveDevEdit);
      if (devName) {
        devName.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); saveDevEdit(); }
          else if (e.key === 'Escape') { e.preventDefault(); closeDevEdit(); }
        });
      }

      /* ---------------- 面板入口 ---------------- */

      if (upBtn) upBtn.addEventListener('click', openUpload);
      if (downBtn) {
        downBtn.addEventListener('click', function () {
          if (!snapList.querySelector('.cloud-snap-item')) {
            toast('云端还没有快照，先上传一份吧');
            return;
          }
          toast('点下面任意一份快照即可恢复');
        });
      }
      if (cancelBtn) cancelBtn.addEventListener('click', close);
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) close();
      });
      upOverlay.addEventListener('click', function (e) {
        if (e.target === upOverlay) hide(upOverlay);
      });

      /* Escape：先关上传弹窗，再关面板（与导出弹层同一优先级习惯） */
      document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        if (upOverlay.classList.contains('show')) { hide(upOverlay); return; }
        if (overlay.classList.contains('show')) close();
      });

      return {
        open: open,
        close: close,
        refreshList: refreshList
      };
    }
  };
})(window);
