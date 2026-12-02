/* 富文本公共内核：两份编辑器共用的纯算法与可注入能力。
   页面外壳负责 DOM、状态与保存时机；页面差异通过 opt 注入，这里不按页面分叉。 */
(function (global) {
    'use strict';

    var KB = global.KB || (global.KB = {});
    var doc = global.document;

    function escapeHtml(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function isTableRow(s) { return /^\s*\|.*\|\s*$/.test(s); }
    function isTableSep(s) { return /^\s*\|?[\s:\-|]+\|[\s:\-|]*$/.test(s) && /-/.test(s); }
    function splitRow(s) {
        return s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (x) { return x.trim(); });
    }

    /* 行内标记转换：先保护 $...$ / $$...$$，避免 * 斜体破坏 LaTeX 结构 */
    function inlineMd(s) {
        var t = escapeHtml(s), maths = [];
        t = t.replace(/\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g, function (m) {
            maths.push(m);
            return '\u0000M' + (maths.length - 1) + '\u0000';
        });
        t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
        t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
        t = t.replace(/~~([^~]+)~~/g, '<s>$1</s>');
        t = t.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
        t = t.replace(/\u0000M(\d+)\u0000/g, function (_, i) { return maths[+i]; });
        return t;
    }

    /* 记下的选区边界点可能已随 DOM 重绘脱离文档，用之前先判一次 */
    function rangeIsStale(range) {
        if (!range) return false;
        try {
            if (doc.body.contains(range.startContainer) && doc.body.contains(range.endContainer)) return false;
        } catch (e) {}
        return true;
    }

    /* 系统抖动产生的空光标不算真实选区：点工具栏或触摸时会清掉选区再塞回一个 */
    function liveCaretIsBogus(opt) {
        var o = opt || {};
        var sel = global.getSelection();
        if (!sel || sel.rangeCount === 0) return false;
        var r;
        try { r = sel.getRangeAt(0); } catch (e) { return false; }
        if (!r.collapsed) return false;
        if (!o.savedRange) return false;
        if (!o.savedRange.collapsed) return true;
        return Date.now() < (o.pressUntil || 0);
    }

    function syncFormatButtons(bar, activeClass) {
        if (!bar) return;
        ['bold', 'italic', 'underline'].forEach(function (cmd) {
            var b = bar.querySelector('button[data-cmd="' + cmd + '"]');
            if (!b) return;
            var on = false;
            try { on = doc.queryCommandState(cmd); } catch (e) {}
            b.classList.toggle(activeClass || 'on', !!on);
        });
    }

    /* 插图共用流程：瘦身与入库排队执行，页面只注入容器、插入方式与提示 */
    function readAndInsertImage(file, opt) {
        var o = opt || {};
        if (!file) return;
        /* 与 AI 附件同口径：超大图在瘦身完成前会以完整 base64 待在内存里 */
        var maxBytes = o.maxBytes || 12 * 1024 * 1024;
        if (file.size && file.size > maxBytes) {
            if (KB.UI && KB.UI.toast) KB.UI.toast('⚠️ 图片超过 12MB，请先压缩后再插入');
            return;
        }
        if (KB.Store && KB.Store.warnIfLow) KB.Store.warnIfLow();
        var reader = new FileReader();
        reader.onload = function (ev) {
            var img = doc.createElement('img');
            img.src = ev.target.result;
            img.alt = o.alt || '图片';
            img.__origSrc = ev.target.result;
            if (o.mark) img.dataset[o.mark] = 'true';
            var probe = new Image();
            probe.onload = function () {
                img.__pxW = probe.naturalWidth || 0;
                img.__pxH = probe.naturalHeight || 0;
                /* 显示宽度存占容器的百分比，编辑器与卡片答案区各按自己的容器算 */
                KB.ImgCtl.setRatio(img, KB.ImgCtl.insertRatio(o.editor, img.__pxW));
            };
            probe.src = ev.target.result;
            KB.ImgCtl.shrink(img, ev.target.result).then(function () { return KB.ImgCtl.store(img); }).then(function (id) {
                if (id && o.editor) {
                    o.editor.__pendingBlobs = o.editor.__pendingBlobs || [];
                    o.editor.__pendingBlobs.push(id);
                }
            });
            o.insert(img);
            if (o.tip) o.tip();
        };
        reader.readAsDataURL(file);
    }

    /* 放弃编辑时回收本次临时插入、最终没被正文引用的图。
       已落库的图有正文引用，reclaim 内部的 refsAll 会拦住，不会误删；
       只有真的孤儿（插了没保存）才删。 */
    function discardPending(editor) {
        if (!editor || !editor.__pendingBlobs || !editor.__pendingBlobs.length) return;
        var ids = editor.__pendingBlobs;
        editor.__pendingBlobs = [];
        ids.forEach(function (id) {
            if (KB.ImageStore && KB.ImageStore.reclaim) KB.ImageStore.reclaim(id);
        });
    }
    function flushPending(editor) {
        if (editor) editor.__pendingBlobs = [];
    }

    /* 整段 Markdown 转 HTML。页面差异只剩两个口径：段落换行与空引用行是否保留 */
    function mdToHtml(md, opt) {
        var o = opt || {};
        var paraJoin = o.paraJoin || '<br>';
        var skipEmptyQuote = !!o.skipEmptyQuote;
        var src = normalizeMathBlocks(String(md || '').replace(/\r\n?/g, '\n'));
        var fences = [];
        src = src.replace(/```[^\n]*\n([\s\S]*?)```/g, function (m, code) {
            fences.push('<pre><code>' + escapeHtml(code.replace(/\n+$/, '')) + '</code></pre>');
            return '\n\u0000F' + (fences.length - 1) + '\u0000\n';
        });
        /* $$...$$ 整块搬走再放回：块里的空行、|、#、- 不参与分行与标记解析，
           跨行公式才不会被拆成多个段落。 */
        var maths = [];
        src = src.replace(/\$\$([\s\S]+?)\$\$/g, function (m) {
            maths.push(m);
            return '\u0000B' + (maths.length - 1) + '\u0000';
        });
        var lines = src.split('\n'), out = [], i = 0;
        while (i < lines.length) {
            var line = lines[i];
            if (!line.trim()) { i++; continue; }
            var fm = line.trim().match(/^\u0000F(\d+)\u0000$/);
            if (fm) { out.push(fences[+fm[1]] || ''); i++; continue; }

            if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
                var head = splitRow(line); i += 2; var rows = [];
                while (i < lines.length && isTableRow(lines[i])) { rows.push(splitRow(lines[i])); i++; }
                out.push('<table><thead><tr>' +
                    head.map(function (h) { return '<th>' + inlineMd(h) + '</th>'; }).join('') +
                    '</tr></thead><tbody>' +
                    rows.map(function (r) {
                        return '<tr>' + head.map(function (_, ci) { return '<td>' + inlineMd(r[ci] || '') + '</td>'; }).join('') + '</tr>';
                    }).join('') + '</tbody></table>');
                continue;
            }
            var h = line.match(/^(#{1,6})\s+(.*)$/);
            if (h) { var lv = Math.min(6, h[1].length); out.push('<h' + lv + '>' + inlineMd(h[2]) + '</h' + lv + '>'); i++; continue; }
            if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { out.push('<hr>'); i++; continue; }
            if (/^\s*>\s?/.test(line)) {
                var q = [];
                while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
                    var qc = lines[i].replace(/^\s*>\s?/, '');
                    if (!skipEmptyQuote || qc.trim()) q.push(qc);
                    i++;
                }
                out.push('<blockquote>' + q.map(inlineMd).join('<br>') + '</blockquote>');
                continue;
            }
            if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
                var ordered = /^\s*\d+[.)]\s+/.test(line), items = [];
                while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
                    items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, '')); i++;
                }
                out.push('<' + (ordered ? 'ol' : 'ul') + '>' +
                    items.map(function (t) { return '<li>' + inlineMd(t) + '</li>'; }).join('') +
                    '</' + (ordered ? 'ol' : 'ul') + '>');
                continue;
            }
            var para = [];
            while (i < lines.length && lines[i].trim() &&
                   !/^\s*>\s?/.test(lines[i]) &&
                   !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) &&
                   !/^#{1,6}\s+/.test(lines[i]) &&
                   !(isTableRow(lines[i]) && i + 1 < lines.length && isTableSep(lines[i + 1])) &&
                   !/^\u0000F\d+\u0000$/.test(lines[i].trim())) {
                para.push(lines[i]); i++;
            }
            if (!para.length) { i++; continue; }
            out.push('<p>' + para.map(inlineMd).join(paraJoin) + '</p>');
        }
        return out.join('').replace(/\u0000B(\d+)\u0000/g, function (_, i) {
            return mathBlockText(maths[+i] || '');
        });
    }

    /* 公式定界归一：模型回复常把行间公式写成 \[...\]，行内写成 \(...\)，
       卡片渲染只认 $ 定界符，这里先统一。\[1\] 这类纯数字是文献标记，不当公式。
       块内空行会把 $$...$$ 切成多个段落节点，渲染时匹配不到，此处压成单换行。 */
    function normalizeMathBlocks(s) {
        return String(s == null ? '' : s)
            .replace(/\\\[([\s\S]+?)\\\]/g, function (m, expr) {
                var t = expr.trim();
                if (!t || t.indexOf('$') >= 0 || /^[\d\s,.\-]+$/.test(t)) return m;
                return '$$' + expr + '$$';
            })
            .replace(/\\\(([\s\S]+?)\\\)/g, function (m, expr) {
                var t = expr.trim();
                if (!t || t.indexOf('$') >= 0 || /^[\d\s,.\-]+$/.test(t)) return m;
                return '$' + expr + '$';
            })
            .replace(/\$\$([\s\S]+?)\$\$/g, function (m, expr) {
                var body = expr.replace(/\n[ \t]*\n+/g, '\n').trim();
                return body ? '$$' + body + '$$' : m;
            });
    }

    /* 回填公式块：只转 & < >，反斜杠与 $ 原样留着，KaTeX 仍按源码渲染。
       < 不转义会被 innerHTML 当成标签开头，公式从那里断掉。 */
    function mathBlockText(raw) {
        return String(raw == null ? '' : raw)
            .replace(/&(?![a-zA-Z#0-9]+;)/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    /* 表格块判据：相邻两行分别为表格行与分隔行时认作表格，
       与 mdToHtml 共用 isTableRow / isTableSep，不依赖表格在段中的位置。 */
    function hasTableBlock(s) {
        var lines = String(s == null ? '' : s).split('\n');
        for (var i = 0; i + 1 < lines.length; i++) {
            if (isTableRow(lines[i]) && isTableSep(lines[i + 1])) return true;
        }
        return false;
    }

    /* 粘贴内容是否像 Markdown：两处判据不同，按 mode 选择，不各自维护一份正则 */
    function looksLikeMarkdown(s, opt) {
        var mode = (opt && opt.mode) || 'card';
        if (mode === 'note') {
            return /(^|\n)\s{0,3}#{1,6}\s+/.test(s) ||
                /\*\*[^*\n]+\*\*/.test(s) ||
                /(^|\n)\s*([-*+]|\d+[.)])\s+/.test(s) ||
                hasTableBlock(s) ||
                /^\s*>\s?/m.test(s);
        }
        return /(^|\n)\s{0,3}#{1,6}\s/.test(s) ||
            /\*\*|__/.test(s) ||
            /\$\$/.test(s) ||
            /(^|\n)[^\n]*\|[^\n]*\|/.test(s) ||
            /(^|\n)\s*[-*+]\s+\S/.test(s) ||
            /(^|\n)\s*\d+[.)]\s+\S/.test(s) ||
            /```/.test(s);
    }

    /* 粘贴清洗：外部网页的 HTML 会带来源页的配色、字号与背景，留在编辑器里
       会让后续输入的文字继承底色。这里只保留结构标签与图片尺寸，样式一律剥掉。
       图片显示宽度存在 style="width:65%"，data-insw 是还原基准，两者都必须留住。 */
    var DROP_TAG = /^(STYLE|META|LINK|TITLE|SCRIPT|HEAD|BASE|XML|IFRAME|OBJECT|EMBED|FORM|INPUT|BUTTON|TEXTAREA|SELECT)$/;
    var KEEP_STYLE = /^(width|height|max-width|min-width)$/i;
    var KEEP_ATTR = /^(src|href|alt|width|height|colspan|rowspan|target|rel)$/i;

    /* 复制自渲染结果的公式：KaTeX 把同一公式排了两份（MathML 与视觉层），
       复制出来的文本会重复三遍，外层几十个 span 也没有用途。
       剥 class 之后再也认不出是公式，只能在这里按原始 TeX 换回 $...$ 源码。 */
    function mathSourceOf(el) {
        var tex = el.getAttribute('data-tex');
        if (tex) return { tex: tex, disp: el.getAttribute('data-disp') === '1' };
        var ann = el.querySelector('annotation[encoding="application/x-tex"]');
        if (!ann) return null;
        return { tex: ann.textContent || '', disp: !!el.querySelector('.katex-display') };
    }

    function flattenMath(root) {
        var found = [];
        root.querySelectorAll('[data-tex], .katex').forEach(function (el) { found.push(el); });
        found.forEach(function (el) {
            var outer = true;
            found.forEach(function (other) {
                if (other !== el && other.contains(el)) outer = false;
            });
            if (!outer || !el.parentNode) return;
            var src = mathSourceOf(el);
            if (!src || !src.tex) return;
            var txt = doc.createTextNode(src.disp ? '$$' + src.tex + '$$' : '$' + src.tex + '$');
            el.parentNode.replaceChild(txt, el);
        });
    }

    /* 只剩一层无属性的 span、font：来源页用来套字体和颜色的壳，
       样式已剥掉，留着只会把一段文字切成好几个节点。 */
    function unwrapBareInline(root) {
        var bare = [];
        root.querySelectorAll('span, font').forEach(function (el) {
            if (!el.attributes.length) bare.push(el);
        });
        bare.forEach(function (el) {
            if (!el.parentNode) return;
            var frag = doc.createDocumentFragment();
            while (el.firstChild) frag.appendChild(el.firstChild);
            el.parentNode.replaceChild(frag, el);
        });
    }

    function sanitizePastedHtml(html) {
        var raw = String(html || '');
        if (!raw.trim()) return '';
        var parsed;
        try { parsed = new DOMParser().parseFromString(raw, 'text/html'); }
        catch (e) { return ''; }
        var root = parsed.body;
        if (!root) return '';

        /* 公式先还原：清洗会剥掉 class 与 encoding，之后无从辨认 */
        flattenMath(root);

        var showAll = global.NodeFilter ? global.NodeFilter.SHOW_ALL : -1;
        var nodes = [], walker = parsed.createTreeWalker(root, showAll, null, false), node;
        while ((node = walker.nextNode())) nodes.push(node);

        nodes.forEach(function (n) {
            if (n.nodeType === 8) {
                if (n.parentNode) n.parentNode.removeChild(n);
                return;
            }
            if (n.nodeType !== 1) return;
            var tag = n.tagName.toUpperCase();
            /* 来源页的样式定义、命名空间标签与 Office 私有标签整段删掉 */
            if (DROP_TAG.test(tag) || tag.indexOf(':') >= 0) {
                if (n.parentNode) n.parentNode.removeChild(n);
                return;
            }
            var names = [], i;
            for (i = 0; i < n.attributes.length; i++) names.push(n.attributes[i].name);
            names.forEach(function (name) {
                var low = name.toLowerCase();
                if (low === 'style') {
                    var kept = [];
                    (n.getAttribute(name) || '').split(';').forEach(function (decl) {
                        var p = decl.indexOf(':');
                        if (p < 0) return;
                        if (KEEP_STYLE.test(decl.slice(0, p).trim())) kept.push(decl.trim());
                    });
                    if (kept.length) n.setAttribute('style', kept.join('; '));
                    else n.removeAttribute('style');
                } else if (KEEP_ATTR.test(low) || low.indexOf('data-') === 0) {
                    /* 结构属性与图片基准数据保留 */
                    if ((low === 'src' || low === 'href') && /^\s*javascript:/i.test(n.getAttribute(name) || '')) {
                        n.removeAttribute(name);
                    }
                } else {
                    n.removeAttribute(name);
                }
            });
        });
        /* 样式剥完后再拆空壳行内标签，相邻文本合并成一段，
           公式源码不会因为中间夹着标签而被切开 */
        unwrapBareInline(root);
        root.normalize();
        return root.innerHTML;
    }

    /* 表格结构标签上的内联宽度与 width 属性一律移除，宽度由样式表接管；
       图片的 style="width:65%"（data-insw 基准）不受影响。 */
    var TBL_TAGS = 'table, thead, tbody, tfoot, tr, th, td, col, colgroup';
    function stripTableInlineWidths(root) {
        var n = 0;
        root.querySelectorAll(TBL_TAGS).forEach(function (el) {
            if (el.hasAttribute('width')) { el.removeAttribute('width'); n++; }
            if (el.hasAttribute('style')) {
                var before = el.getAttribute('style');
                el.style.removeProperty('width');
                el.style.removeProperty('max-width');
                if (el.getAttribute('style') !== before) n++;
                if (!el.getAttribute('style')) el.removeAttribute('style');
            }
        });
        return n;
    }
    function stripTableWidthsHtml(html) {
        var raw = String(html || '');
        try {
            var div = document.createElement('div');
            div.innerHTML = raw;
            if (!div.querySelector('table')) return raw;
            stripTableInlineWidths(div);
            return div.innerHTML;
        } catch (e) { return raw; }
    }

    /* 一段富文本的纯文字：公式按源码算一份，块级元素之间补换行。 */
    function mathTextOf(el) {
        if (!el) return '';
        var box = el.cloneNode(true);
        Array.prototype.slice.call(box.querySelectorAll('p,div,li,h1,h2,h3,h4,h5,h6,blockquote,tr'))
            .forEach(function (b) {
                if (b.parentNode) b.appendChild(doc.createTextNode('\n'));
            });
        Array.prototype.slice.call(box.querySelectorAll('td,th')).forEach(function (c) {
            if (c.parentNode) c.appendChild(doc.createTextNode(' '));
        });
        flattenMath(box);
        return (box.textContent || '').replace(/[ \t\u00a0]+/g, ' ')
            .replace(/\s*\n\s*/g, '\n').trim();
    }

    /* 统一门面：页面装配层只认 KB.Editor，不直接摸内核实现 */
    KB.Editor = KB.EditorCore = {
        escapeHtml: escapeHtml,
        isTableRow: isTableRow,
        isTableSep: isTableSep,
        splitRow: splitRow,
        inlineMd: inlineMd,
        mdToHtml: mdToHtml,
        normalizeMathBlocks: normalizeMathBlocks,
        looksLikeMarkdown: looksLikeMarkdown,
        rangeIsStale: rangeIsStale,
        liveCaretIsBogus: liveCaretIsBogus,
        syncFormatButtons: syncFormatButtons,
        readAndInsertImage: readAndInsertImage,
        discardPending: discardPending,
        flushPending: flushPending,
        sanitizePastedHtml: sanitizePastedHtml,
        mathTextOf: mathTextOf,
        stripTableInlineWidths: stripTableInlineWidths,
        stripTableWidthsHtml: stripTableWidthsHtml
    };
})(window);
