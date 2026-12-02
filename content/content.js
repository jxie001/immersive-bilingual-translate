/* 沉浸式双语翻译 —— 页面脚本
 * 能力：
 *   1. 段落级双语对照（原文下方插入译文，保持页面排版）
 *   2. 整页一键翻译 / 恢复原文（Alt+A 快捷键）
 *   3. 动态内容自动补译（MutationObserver）
 *   4. 划词翻译气泡
 *   5. 输入框翻译按钮（一键把外文改写为中文，可还原）
 */
(() => {
  'use strict';
  if (window.__ittLoaded) return;
  window.__ittLoaded = true;

  /* ===================== 常量 ===================== */
  const TR_CLASS = 'itt-translation';
  const splitOriginals = new WeakMap();
  const qqOrig = new WeakMap();
  const BLOCK_TAGS = new Set([
    'P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'TD', 'TH', 'BLOCKQUOTE', 'DD', 'DT', 'FIGCAPTION', 'CAPTION', 'SUMMARY',
    'DIV', 'ARTICLE', 'SECTION', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'LABEL'
  ]);
  const BLOCK_SEL =
    'p,li,h1,h2,h3,h4,h5,h6,td,th,blockquote,dd,dt,figcaption,caption,summary,' +
    'div,article,section,aside,header,footer,main,label';
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'KBD', 'SAMP', 'TEXTAREA',
    'INPUT', 'SELECT', 'OPTION', 'SVG', 'CANVAS', 'IFRAME', 'VIDEO', 'AUDIO',
    'TEMPLATE', 'MATH', 'BUTTON', 'TITLE', 'META', 'LINK', 'HEAD', 'BR', 'HR'
  ]);
  const UI_MARK = 'data-itt-ui';
  const MAX_BATCH_ITEMS = 40;
  const MAX_BATCH_CHARS = 6000;
  const MAX_ITEM_CHARS = 900;

  const DEFAULTS = {
    provider: 'auto',
    targetLang: 'zh-CN',
    autoTranslate: false,
    displayMode: 'bilingual'
  };

  const PROVIDER_LABEL = { auto: '自动', bing: '必应翻译', google: '谷歌翻译', llm: 'AI 大模型' };
  const LETTER_RE = /[A-Za-z\u00c0-\u024f\u0400-\u04ff\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
  const CJK_RE = /[\u4e00-\u9fff]/g;
  const LATIN_RE = /[A-Za-z]/g;

  /* ===================== 状态 ===================== */
  let settings = Object.assign({}, DEFAULTS);
  let active = false;
  let busy = false;
  let queue = [];
  let seqCounter = 0;
  let observer = null;
  let stats = { queued: 0, done: 0, failed: 0 };
  let lastProvider = '';
  let sessionTranslated = 0;
  let scrollHookAdded = false;
  let observedBody = null;   // 当前 MutationObserver 观察的 body
  let watchdog = null;       // 看门狗：防止 SPA 整页重渲染后监听失效
  let lastHref = '';
  let lastMarkedCount = 0;
  let lastSweepAt = 0;
  let lastRescanAt = 0;
  let lastViewportAt = 0;
  let lastFullScanAt = 0;
  const origStyle = new WeakMap();
  const compactOrig = new WeakMap();  // 单行窄条：原文的 white-space/overflow 原值，重置时还原
  const spinnerOf = new WeakMap();   // 块 → 正在翻译的转圈元素
  const trCache = new WeakMap();     // 块 → { h: 内容哈希, t: 译文 }，供页面重渲染抹掉译文后原地补回
  const shadowRoots = new Set();     // 已发现的开放 shadow root（QQ 邮箱正文就在 shadow DOM 里）
  const OBSERVE_OPTIONS = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] };

  /* shadow DOM 不会继承页面里的 content.css，必须单独注入一份译文样式 */
  const SHADOW_CSS = [
    '.itt-translation{display:block!important;margin:.3em 0 .45em 0!important;',
    'padding:0 0 0 9px!important;border-left:2px solid rgba(37,99,235,.42)!important;',
    'color:#1f5fd0!important;background:transparent!important;font-weight:normal!important;',
    'font-style:normal!important;text-decoration:none!important;text-transform:none!important;',
    'text-indent:0!important;letter-spacing:normal!important;white-space:pre-wrap!important;',
    'word-break:break-word!important;overflow-wrap:anywhere!important;opacity:.96;}',
    ':host-context(.itt-dark-page) .itt-translation{color:#8ec2ff!important;',
    'border-left-color:rgba(142,194,255,.45)!important;}',
    '.itt-spinner{display:inline-block!important;width:12px!important;height:12px!important;',
    'margin:0 0 0 .45em!important;padding:0!important;border:2px solid rgba(37,99,235,.2)!important;',
    'border-top-color:rgba(37,99,235,.9)!important;border-radius:50%!important;',
    'box-sizing:border-box!important;vertical-align:-1px!important;',
    'animation:itt-spin .75s linear infinite!important;pointer-events:none!important;}',
    '@keyframes itt-spin{to{transform:rotate(360deg)}}'
  ].join('');

  function ensureShadowCss(root) {
    try {
      if (!root || root.querySelector('style[data-itt-css]')) return;
      const style = document.createElement('style');
      style.setAttribute('data-itt-css', '1');
      style.textContent = SHADOW_CSS;
      root.insertBefore(style, root.firstChild);
    } catch (e) { /* ignore */ }
  }

  /* 登记一个 shadow root：注入样式、纳入 MutationObserver、后续清理/统计都走它 */
  function trackShadow(root) {
    if (!root || !root.host || !root.host.isConnected) return;
    ensureShadowCss(root);
    if (shadowRoots.has(root)) return;
    shadowRoots.add(root);
    try {
      if (observer) observer.observe(root, OBSERVE_OPTIONS);
    } catch (e) { /* ignore */ }
  }

  /* 节点树里新冒出来的 shadow host（不深挖正文，只登记 root） */
  function discoverShadows(node) {
    if (!node || node.nodeType !== 1) return;
    try {
      if (node.shadowRoot) trackShadow(node.shadowRoot);
      for (const el of node.querySelectorAll('*')) {
        if (el.shadowRoot) trackShadow(el.shadowRoot);
      }
    } catch (e) { /* ignore */ }
  }

  /* 全页找一遍开放 shadow root（自动翻译判定前调用，正文在 shadow 里也能被算进外文比例） */
  function discoverAllShadows(root) {
    try {
      const base = root || document;
      for (const el of base.querySelectorAll('*')) {
        if (!el.shadowRoot) continue;
        trackShadow(el.shadowRoot);
        discoverAllShadows(el.shadowRoot);
      }
    } catch (e) { /* ignore */ }
  }

  function eachRoot() {
    const roots = [document];
    for (const sr of shadowRoots) {
      try { if (sr.host && sr.host.isConnected) roots.push(sr); } catch (e) {}
    }
    return roots;
  }

  function queryAllDeep(selector) {
    const out = [];
    for (const r of eachRoot()) {
      try { r.querySelectorAll(selector).forEach((n) => out.push(n)); } catch (e) {}
    }
    return out;
  }


  /* ===================== 工具函数 ===================== */
  function loadSettings() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(DEFAULTS, (s) => resolve(Object.assign({}, DEFAULTS, s || {})));
      } catch (e) {
        resolve(Object.assign({}, DEFAULTS));
      }
    });
  }

  function callBg(msg, timeout) {
    return new Promise((resolve) => {
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        resolve({ ok: false, error: '请求超时，请检查网络或更换翻译引擎' });
      }, timeout || 25000);
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: '后台通信失败：' + err.message });
          else resolve(res || { ok: false, error: '后台无响应' });
        });
      } catch (e) {
        clearTimeout(timer);
        resolve({ ok: false, error: '扩展已更新，请刷新页面后重试' });
      }
    });
  }

  function isVisible(el) {
    if (!el || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    if (parseFloat(cs.opacity) === 0) return false;
    return true;
  }

  /* ===================== 文本采集 ===================== */
  /* 手动遍历文本节点：能排除自己插入的译文块，也能正确处理 <br> */
  function collectNodeText(node, out) {
    const kids = node.childNodes;
    if (!kids) return out;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child.nodeType === 3) {
        out.push(child.nodeValue);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName;
      if (tag === 'BR') {
        out.push('\n');
        continue;
      }
      if (child.classList && (child.classList.contains(TR_CLASS) || child.hasAttribute(UI_MARK))) continue;
      if (SKIP_TAGS.has(tag)) continue;
      if (child.hasAttribute('hidden')) continue;
      try {
        const cs = getComputedStyle(child);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      } catch (e) { /* ignore */ }
      collectNodeText(child, out);
    }
    return out;
  }

  function getText(el) {
    const raw = collectNodeText(el, []).join(' ');
    return raw
      .replace(/\u00a0/g, ' ')
      .replace(/\r/g, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n+/g, '\n')
      .trim();
  }

  /* 页面里被 max-height/overflow:hidden 折叠起来的卡片（Quora 答案预览等）：
     只取真正落在可视区域内的文字，别把后面隐藏的整篇答案也翻出来。 */
  function visibleOnlyBox(el) {
    try {
      if (!el || el.nodeType !== 1) return null;
      if (!BLOCK_TAGS.has(el.tagName)) return null;
      if (el.closest && el.closest('.mail-list-page-item')) return null; // QQ 收件箱单独处理
      const rect = el.getBoundingClientRect();
      if (!rect.height || rect.height > 600) return null;
      const cs = getComputedStyle(el);
      const clamp = parseInt(cs.webkitLineClamp || '0', 10) || 0;
      const maxH = parseFloat(cs.maxHeight);
      const hasMax = cs.maxHeight !== 'none' && Number.isFinite(maxH) && maxH > 0 && rect.height >= maxH - 2;
      if (!/hidden|clip/.test(cs.overflowY) && !clamp && !hasMax) return null;
      if (el.scrollHeight <= el.clientHeight + 8 && !clamp && !hasMax) return null;
      // 8 字以下的短标签/按钮不当作折叠正文；80 字以上才可能是答案预览
      if (getText(el).length < 80) return null;
      return el;
    } catch (e) { return null; }
  }

  /* 元素自己没设 overflow，但外层预览卡片是固定高度 + hidden：
     这时答案全文也在 DOM 里，只是被卡片裁掉了，同样只能翻可见前缀。 */
  function clipBoxForText(el) {
    try {
      let found = null;
      let cur = el.parentElement;
      for (let i = 0; i < 8 && cur; i++, cur = cur.parentElement) {
        if (!cur.getBoundingClientRect) continue;
        const rect = cur.getBoundingClientRect();
        if (!rect.height || rect.height > 600) continue;
        const cs = getComputedStyle(cur);
        if (!/hidden|clip/.test(cs.overflowY)) continue;
        if (cur.clientHeight + 4 < cur.scrollHeight) found = cur;
      }
      return found;
    } catch (e) { return null; }
  }

  let measureCanvas = null;
  let measureCtx = null;
  /* 被 overflow:hidden/nowrap 裁掉时，Range.getClientRects() 只返回“可见那截”，
     量不出后半句还有多宽。用离屏 canvas 按同样字体量全文/前缀宽度。 */
  function textWidthOf(node, text) {
    try {
      if (!measureCanvas) {
        measureCanvas = document.createElement('canvas');
        measureCtx = measureCanvas.getContext('2d');
      }
      const cs = getComputedStyle(node.parentElement);
      measureCtx.font = [cs.fontStyle, cs.fontVariant, cs.fontWeight, cs.fontSize, cs.fontFamily].join(' ');
      return measureCtx.measureText(text).width + (parseFloat(cs.letterSpacing) || 0) * text.length;
    } catch (e) { return 0; }
  }

  function visibleText(el, box) {
    try {
      const clip = (box || el).getBoundingClientRect();
      const bottom = clip.bottom + 1;
      const right = clip.right + 1;
      const out = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          const p = node.parentElement;
          if (p && p.closest && p.closest('.' + TR_CLASS)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      let node = walker.nextNode();
      while (node) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        if (rects.length) {
          const first = rects[0];
          const last = rects[rects.length - 1];
          let nowrap = false;
          try { nowrap = getComputedStyle(node.parentElement).whiteSpace === 'nowrap'; } catch (e) {}
          if (nowrap && first.top < bottom - 1 && first.left < right) {
            // nowrap 行：Range 宽度被裁到容器边缘，改用 canvas 量完整宽度
            const avail = right - first.left;
            const full = node.nodeValue;
            if (textWidthOf(node, full) <= avail + 1) {
              out.push(full);
            } else {
              let lo = 1, hi = full.length, best = 0;
              while (lo <= hi) {
                const mid = Math.floor((lo + hi) / 2);
                if (textWidthOf(node, full.slice(0, mid)) <= avail + 1) { best = mid; lo = mid + 1; }
                else { hi = mid - 1; }
              }
              if (best > 0) out.push(full.slice(0, best));
              break;
            }
            node = walker.nextNode();
            continue;
          }
          if (last.bottom <= bottom && last.right <= right) {
            out.push(node.nodeValue);
          } else if (first.top < bottom - 1 && first.left < right) {
            // 这一行被裁掉一半：二分出可见前缀，后面的隐藏正文不要
            let lo = 1, hi = node.nodeValue.length, best = 0;
            while (lo <= hi) {
              const mid = Math.floor((lo + hi) / 2);
              range.setStart(node, 0);
              range.setEnd(node, mid);
              const rs = range.getClientRects();
              const rLast = rs[rs.length - 1];
              if (rLast && rLast.bottom <= bottom && rLast.right <= right) { best = mid; lo = mid + 1; }
              else { hi = mid - 1; }
            }
            if (best > 0) out.push(node.nodeValue.slice(0, best));
            break;
          } else {
            break;
          }
        }
        node = walker.nextNode();
      }
      return out.join(' ').replace(/\s+/g, ' ').trim();
    } catch (e) { return ''; }
  }

  /* 内容指纹：用来判断元素文本是否变过（页面框架重渲染后需要重新翻译） */
  function textHash(t) {
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + '_' + t.length;
  }

  function looksLikeTarget(t) {
    const total = t.length || 1;
    const target = settings.targetLang || 'zh-CN';
    const cjk = (t.match(CJK_RE) || []).length;
    const latin = (t.match(LATIN_RE) || []).length;
    if (target.indexOf('zh') === 0) return cjk / total > 0.45;
    if (target === 'en') return cjk === 0 && latin / total > 0.5;
    if (target === 'ja') return cjk / total > 0.45 && latin / total < 0.3;
    if (target === 'ko') return /[\uac00-\ud7af]/.test(t);
    if (target === 'ru') return /[\u0400-\u04ff]/.test(t) && latin === 0;
    return false;
  }

  /* 页面正文里外文是否占多数（用于「UI 中文、内容外文」的站点自动开翻） */
  function pageHasForeignContent() {
    let cjk = 0, foreign = 0, picked = 0;
    discoverAllShadows(document);
    const nodes = queryAllDeep('p,li,h1,h2,h3,h4,blockquote,td,yt-formatted-string,#content-text,#description');
    for (const el of nodes) {
      if (picked >= 60 || cjk + foreign > 6000) break;
      if (el.children.length > 2) continue;
      const t = (el.innerText || '').trim();
      if (t.length < 12) continue;
      picked++;
      for (const ch of t) {
        if (/[\u4e00-\u9fff]/.test(ch)) cjk++;
        else if (/[A-Za-z\uac00-\ud7af\u3040-\u30ff\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f]/.test(ch)) foreign++;
      }
    }
    const total = cjk + foreign;
    if (total < 100) return false;
    return foreign / total > 0.35;
  }

  /* 末尾带 (more) 的答案预览：它不是普通单行单元格，译文必须另起一段，
     不能 inline 跟在被 nowrap 裁掉的原文后面（那样会被裁没）。 */
  function hasMoreMarker(el) {
    try {
      const re = /(?:\(|（)?\s*(?:more|show more|read more|see more|load more|展开|更多|查看更多|更多的)\s*(?:\)|）)?\s*$/i;
      if (re.test(getText(el))) return true;
      let next = el.nextElementSibling;
      for (let i = 0; i < 1 && next; i++, next = next.nextElementSibling) {
        const nt = (next.innerText || '').trim();
        // 只有紧挨着的短导航词才算；否则标题后面紧跟的正文预览会误伤标题
        if (nt.length <= 24 && re.test(nt)) return true;
      }
      let p = el.parentElement;
      for (let i = 0; i < 2 && p; i++, p = p.parentElement) {
        const pt = getText(p);
        // 父级只比它多一点点文字时，才认为 (more) 是这段的尾巴，避免把整张卡片误判
        if (pt.length <= getText(el).length + 40 && re.test(pt)) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function isTitleLike(el, cs) {
    try {
      const tag = (el.tagName || '').toUpperCase();
      if (/^H[1-6]$/.test(tag)) return true;
      const cls = ((el.className || '') + ' ' + (el.id || '')).toLowerCase();
      if (/(^|[\s_-])(title|headline|heading|question)([\s_-]|$)/.test(cls)) return true;
      const fs = parseFloat(cs.fontSize) || 0;
      const fw = parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 0);
      // Quora 的问题标题通常 18~22px、加粗；正文/作者名不会同时满足这两个条件
      if (fs >= 17 && fw >= 600) return true;
      return false;
    } catch (e) { return false; }
  }

  function titleHost(el) {
    try {
      let host = el;
      let p = el.parentElement;
      for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
        const pcs = getComputedStyle(p);
        if ((/flex|grid/.test(pcs.display)) && p.getBoundingClientRect().height <= 80) return p;
        const hcs = getComputedStyle(host);
        if (/^inline/.test(hcs.display) && /block|flow-root/.test(getComputedStyle(p).display)) {
          host = p;
        } else {
          break;
        }
      }
      return host;
    } catch (e) { return el; }
  }

  function isTranslatable(el, text) {    if (!text || text.length < 4) return false;
    // 展开/更多这类导航词不翻，避免正文下面多出一行没意义的中文
    const low = text.trim().toLowerCase();
    if (/^(?:\(?\s*(?:more|show more|read more|see more|load more|查看更多|展开|更多|更多的)\s*\)?)(?:\s*\(?\s*(?:more|更多的)\s*\)?)?$/.test(low)) return false;
    if (!LETTER_RE.test(text)) return false;
    if (text.length < 40) {
      if (/^(https?:\/\/|www\.)[^\s]+$/i.test(text)) return false;
      if (/^[\w.+-]+@[\w-]+\.[\w.]+$/.test(text)) return false;
      if (/^[\d\s.,:%$+\-/()\[\]{}°]+$/.test(text)) return false;
    }
    if (looksLikeTarget(text)) return false;
    if (el.isContentEditable) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    return true;
  }

  function shouldSkipElement(el) {
    const tag = el.tagName;
    if (!tag) return true;
    if (SKIP_TAGS.has(tag)) return true;
    if (el.classList && el.classList.contains(TR_CLASS)) return true;
    if (el.hasAttribute(UI_MARK)) return true;
    if (el.isContentEditable) return true;
    if (el.getAttribute('translate') === 'no') return true;
    if (el.id === 'movie_player') return true; // YouTube 播放器控件不翻
    return false;
  }

  /* 元素自身直接包含的文本长度（不算子元素里的文字） */
  function directTextLen(el) {
    let n = 0;
    for (const k of el.childNodes) {
      if (k.nodeType === 3) n += (k.nodeValue || '').trim().length;
    }
    return n;
  }

  function isCandidate(el) {
    if (!BLOCK_TAGS.has(el.tagName)) return false;
    // 只取「叶子级」文本块，避免同一段文字被父子元素重复翻译。
    // 注意：Quora 会在正文里塞一层绝对定位的 (more) 蒙层，这种覆盖层不算块级子元素，
    // 否则整段正文会被误判为「有子块」而永远不翻。
    for (const c of el.children) {
      if (!BLOCK_TAGS.has(c.tagName)) continue;
      let pos = '';
      try { pos = getComputedStyle(c).position; } catch (e) {}
      if (pos === 'absolute' || pos === 'fixed') continue;
      return false;
    }
    // Quora 答案正文是 <div class="q-text"><span><p>…</p><p>…</p></span></div>：
    // 外层 div 的直接子元素只有 span（非块级），但它其实包着一串段落。
    // 若把它当成一个块来翻，整篇答案会被合成一大段、段落结构全丢。
    // 规则：自己没有直接文本、但后代还有块级文本容器 → 下沉到真正的段落。
    if (directTextLen(el) < 12) {
      // 注意：不能只看 querySelector 的“第一个”块级后代。YouTube 的 ytd-app 里第一个
      // 块级后代是个 position:fixed 的空 div（弹层根），只看它就会把整页当成一个块，
      // 结果整站只翻出一大坨、标题/评论全都漏掉。这里要扫到第一个「有文字、且是常规流」
      // 的块级后代才算「外层还有真正的段落」。
      let hasStaticBlock = false;
      try {
        for (const inner of el.querySelectorAll(BLOCK_SEL)) {
          if (!inner.textContent || !inner.textContent.trim()) continue;
          let pos = '';
          try { pos = getComputedStyle(inner).position; } catch (e) {}
          if (pos !== 'absolute' && pos !== 'fixed') { hasStaticBlock = true; break; }
        }
      } catch (e) {}
      if (hasStaticBlock) return false;
    }

    // 列表行常见：display:flex/grid，一行里并排放着发件人、主题、时间。
    // 整行拼起来翻会把三列糊成一句、还会撑破固定行高；这种行下沉到各列分别翻。
    try {
      const d = getComputedStyle(el).display;
      if ((/flex/.test(d) || /grid/.test(d)) && el.children.length >= 2) {
        let textCols = 0;
        for (const c of el.children) {
          if ((c.innerText || '').trim()) textCols++;
          if (textCols >= 2) break;
        }
        if (textCols >= 2) return false;
      }
    } catch (e) {}

    return true;
  }

  /* 文字挂在内联/自定义元素里（YouTube 的 yt-formatted-string、评论 #content-text、
     新版相关视频的标题等）时，按普通块级规则永远扫不到：一直往下递归也没有块级标签。
     这类“整段文字都在一个没有块级后代的小容器里”的节点，直接当成一个文本块处理。 */
  function isInlineLeaf(el) {
    if (!el || el.nodeType !== 1) return false;
    if (shouldSkipElement(el)) return false;
    let hasBlock = false;
    try { hasBlock = !!el.querySelector(BLOCK_SEL); } catch (e) { return false; }
    if (hasBlock) return false;
    const t = getText(el);
    if (t.length < 8 || t.length > 1500) return false;
    if ((t.match(/\n/g) || []).length > 3) return false;
    return isTranslatable(el, t);
  }


  /* 取某个块对应的译文 span：可能在块内，也可能是紧随其后的兄弟节点（截断卡片用） */
  function trOf(el) {
    if (!el) return null;
    const tok = el.getAttribute('data-itt-tok');
    if (tok) {
      // 只认「属于这一块」的译文，避免容器把子块的译文当成自己的
      for (const sp of el.querySelectorAll('.' + TR_CLASS)) {
        if (sp.getAttribute('data-itt-tok') === tok) return sp;
      }
    } else {
      const inside = el.querySelector('.' + TR_CLASS);
      if (inside) return inside;
    }
    // 标题译文放在标题行/块的外面，按 token 找不到时用标题标记回收，
    // 避免同一标题在后续扫描里又渲染一遍
    if (el.getAttribute('data-itt-title-host') === '1') {
      try {
        const host = titleHost(el);
        let next = host && host.nextElementSibling;
        for (let k = 0; k < 2 && next; k++, next = next.nextElementSibling) {
          if (next.classList && next.classList.contains(TR_CLASS) &&
              next.getAttribute('data-itt-title') === '1') return next;
        }
      } catch (e) { /* ignore */ }
    }
    if (!tok) return null;
    // 译文可能被放到某个被裁祖先的后面，所以沿祖先链找带同一标记的兄弟 span
    let cur = el;
    for (let i = 0; i < 6 && cur; i++) {
      let next = cur.nextElementSibling;
      for (let k = 0; k < 3 && next; k++) {
        if (next.classList && next.classList.contains(TR_CLASS) &&
            (next.getAttribute('data-itt-sib') === '1' || next.getAttribute('data-itt-title') === '1') &&
            next.getAttribute('data-itt-tok') === tok) return next;
        next = next.nextElementSibling;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function removeTr(el) {
    if (!el) return;
    el.querySelectorAll('.' + TR_CLASS).forEach((n) => n.remove());
    // 清掉紧跟在该块（或其被裁祖先）后面的兄弟译文，避免换 tok 后旧译文残留形成重复
    let cur = el;
    for (let i = 0; i < 6 && cur; i++) {
      let next = cur.nextElementSibling;
      for (let k = 0; k < 3 && next; k++) {
        if (next.classList && next.classList.contains(TR_CLASS) &&
            (next.getAttribute('data-itt-sib') === '1' || next.getAttribute('data-itt-title') === '1')) next.remove();
        next = next.nextElementSibling;
      }
      cur = cur.parentElement;
    }
  }

  /* 正在翻译的提示：在该段末尾（或裁剪盒外面）转一个小圈，
     让用户知道「这段已经排队了，不是没翻」 */
  function showSpinner(el) {
    if (!el || !el.isConnected) return;
    const old = spinnerOf.get(el);
    if (old && old.isConnected) return;
    const sp = document.createElement('span');
    sp.className = 'itt-spinner';
    sp.setAttribute(UI_MARK, '1');
    sp.setAttribute('aria-hidden', 'true');
    try {
      // 块被裁剪时，插在里面会被裁掉，放到块后面才看得见
      if (el.clientHeight + 4 < el.scrollHeight) {
        el.insertAdjacentElement('afterend', sp);
      } else {
        el.appendChild(sp);
      }
    } catch (e) {
      try { el.appendChild(sp); } catch (e2) { return; }
    }
    spinnerOf.set(el, sp);
  }

  function hideSpinner(el) {
    if (!el) return;
    const sp = spinnerOf.get(el);
    if (sp) {
      try { sp.remove(); } catch (e) {}
      spinnerOf.delete(el);
    }
  }

  /* 容器里已经嵌了「别的块」的译文（自己没翻过）：整块再翻一遍会把那段文字译两遍。
     这种情况不再把容器当块，而是继续往下扫，只补还没译文的部分。 */
  function hasForeignTr(el) {
    // 子块已经有译文（甚至只是已排队）时，容器不能再整块翻一遍
    if (el.querySelector('[data-itt-done]')) return true;
    const tok = el.getAttribute('data-itt-tok');
    for (const sp of el.querySelectorAll('.' + TR_CLASS)) {
      if (!tok || sp.getAttribute('data-itt-tok') !== tok) return true;
    }
    return false;
  }

  function collectCandidates(root, out) {
    if (!root || !root.children) return out;
    for (const el of Array.from(root.children)) {
      if (shouldSkipElement(el)) continue;
      // QQ 邮箱正文：shadow 内单个 div + 很多 <br>，先拆成段落再逐段翻
      if (el.tagName === 'DIV') splitBrBlock(el);
      // 开放 shadow root（QQ 邮箱 .xmail-html-render-shadow-wrap 的正文）：
      // document.querySelectorAll 进不去，必须显式下钻
      if (el.shadowRoot) {
        trackShadow(el.shadowRoot);
        collectCandidates(el.shadowRoot, out);
      }
      // 已经整块翻过的容器，不再往里钻：门户卡片（The Verge、BBC 等）会在翻译后
      // 把日期/评论数重新渲染成子 span，再扫就会父块、子块各出一遍中文。
      // 例外：折叠预览展开后，旧的“可见前缀译文”要换成逐段译文。
      if (el.hasAttribute && el.hasAttribute('data-itt-done')) {
        rescanExpandedContainer(el);
        continue;
      }
      // Quora 这类“只显示几行 + (more)”的折叠卡片：整块只翻可见部分，
      // 不再往下钻，否则会把隐藏的整篇答案翻成一大段中文。
      if (visibleOnlyBox(el)) { out.push(el); continue; }
      if (BLOCK_TAGS.has(el.tagName)) {
        if (isCandidate(el)) {
          if (!hasForeignTr(el)) {
            out.push(el);
            continue; // 不再深入，避免重复
          }
          // 内部已有译文：继续下沉，补还没翻的子块
        }
      } else if (isInlineLeaf(el)) {
        // 文字全在内联/自定义元素里（yt-formatted-string 等）：整体当一个块
        out.push(el);
        continue;
      }
      collectCandidates(el, out);
    }
    return out;
  }

  /* 长段落切分，避免单次请求过大 */
  function splitLong(text) {
    if (text.length <= MAX_ITEM_CHARS) return [text];
    const pieces = [];
    const parts = text.split(/(?<=[。！？!?；;\.])\s*/);
    let buf = '';
    for (const p of parts) {
      if (!p) continue;
      if (buf && buf.length + p.length > MAX_ITEM_CHARS) {
        pieces.push(buf.trim());
        buf = '';
      }
      buf += p;
      if (buf.length > MAX_ITEM_CHARS * 1.6) {
        pieces.push(buf.trim());
        buf = '';
      }
    }
    if (buf.trim()) pieces.push(buf.trim());
    return pieces.filter((s) => s.length >= 2);
  }

  /* ===================== 队列 ===================== */
  /* 视野优先级：先翻当前屏幕里的段落，屏幕外的排后面。
     长页面（Quora 一屏能挂十几段、整页上百段）如果按文档顺序翻，
     用户盯着的一屏要等前面的几十段跑完，体感就是「慢半拍」。 */
  function rankOf(el) {
    try {
      if (!el || !el.isConnected) return 0;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return 0;
      const vh = window.innerHeight || 800;
      if (r.bottom > 0 && r.top < vh) return 3;              // 当前视野
      if (r.bottom > -0.35 * vh && r.top < 1.35 * vh) return 2; // 上下各半屏
      if (r.bottom > -2 * vh && r.top < 3 * vh) return 1;    // 再远一点
      return 0;
    } catch (e) { return 0; }
  }

  /* 每次取批之前重排一次：滚动后新进入视野的段落会立刻插到队首 */
  function rerankQueue() {
    if (queue.length < 2) return;
    for (const it of queue) it.rank = rankOf(it.el);
    queue.sort((a, b) => (b.rank - a.rank) || (a.seq - b.seq));
  }

  /* 判断并处理单个候选块：
   * - 没翻译过 → 入队
   * - 翻译过但译文被清掉 / 文本变了（页面框架重渲染）→ 清标记后重新入队
   */
  function processCandidate(el) {
    if (!el || !el.isConnected) return false;
    if (!isVisible(el)) return false;
    // 祖先整块已经翻过（或正在翻）：子块再单独翻就会在同一张卡片里重复出中文
    if (!el.hasAttribute('data-itt-done')) {
      let p = el.parentElement;
      for (let i = 0; i < 8 && p; i++, p = p.parentElement) {
        if (p.hasAttribute && p.hasAttribute('data-itt-done')) return false;
      }
    }
    // 新块里已经嵌着别的块的译文：不要再整块译一遍（否则同一段出两遍中文）
    if (!el.hasAttribute('data-itt-done') && hasForeignTr(el)) return false;

    let text = getText(el);
    const vbox = visibleOnlyBox(el);
    const textClip = vbox || clipBoxForText(el);
    const previewMode = !!textClip || hasMoreMarker(el);
    if (textClip) {
      // 折叠预览/外层固定高度裁剪：只翻看得见的那段，隐藏正文先不动
      text = visibleText(el, textClip);
      if (text.length < 4) return false;
    } else if (previewMode) {
      // (more) 预览正文：原文可能被 nowrap/外层卡片裁掉，只取可见前缀；
      // 渲染时走 block，并由 renderSpan 把它移到裁剪盒外面。
      text = visibleText(el, clippingBoxOf(el) || el);
      if (text.length < 4) return false;
    }
    if (previewMode) el.setAttribute('data-itt-preview', '1');
    try {
      const cs = getComputedStyle(el);
      if (!previewMode && isCompactLine(el, cs)) {
        const ct = compactText(el, text);
        if (!ct) return false;
        text = ct;
      }
    } catch (e) { /* ignore */ }
    if (!isTranslatable(el, text)) return false;
    const hash = textHash(text);
    const span = trOf(el);
    const pending = el.getAttribute('data-itt-pending') === '1';
    const pendingTs = parseInt(el.getAttribute('data-itt-ts') || '0', 10) || 0;

    // 已在队列里 / 请求在途，且内容没变 → 不重复入队。
    // （曾出现同一段翻出两遍：入队后还没有 span，被重复扫描时又排了一次）
    if (pending && el.getAttribute('data-itt-qh') === hash &&
        Date.now() - pendingTs < 90000) return false;

    if (el.hasAttribute('data-itt-done')) {
      if (span && el.getAttribute('data-itt-h') === hash) return false; // 已完成且内容没变
      // 页面框架重渲染把译文 span 删掉、但文字没变：直接用上次译文补回，不再发请求。
      // （YouTube 这类站点会不停重建 DOM，不这样做同一段会被反复送去翻译）
      if (!span && el.getAttribute('data-itt-h') === hash) {
        const cached = trCache.get(el);
        if (cached && cached.h === hash && cached.t) {
          render(el, cached.t);
          return true;
        }
      }
      const tries = (parseInt(el.getAttribute('data-itt-tries') || '0', 10) || 0) + 1;
      // Quora 的 (more) 可以来回展开多次，这里放宽到 6 次；再多就认为是框架在拉锯
      if (tries > 6) return false;
      el.setAttribute('data-itt-tries', String(tries));
      removeTr(el);
      restoreStyle(el);
      el.removeAttribute('data-itt-done');
      el.removeAttribute('data-itt-h');
      el.removeAttribute('data-itt-pending');
    } else {
      el.setAttribute('data-itt-tries', '0');
    }

    el.setAttribute('data-itt-pending', '1');
    el.setAttribute('data-itt-ts', String(Date.now()));
    // 代际号：每次重新入队 +1。请求回来时若代际对不上，说明这块内容已经换了，
    // 迟到的译文必须丢弃，否则会和新的译文并排出现（页面上看到同一段中文两遍）
    const gen = String((parseInt(el.getAttribute('data-itt-gen') || '0', 10) || 0) + 1);
    el.setAttribute('data-itt-gen', gen);
    el.setAttribute('data-itt-done', '1');
    el.setAttribute('data-itt-h', hash);
    el.setAttribute('data-itt-tok', String(Math.random()).slice(2, 10)); // 译文归属标记（截断容器会用到）
    el.setAttribute('data-itt-new', '1'); // 本轮第一段译文要新建 span，后续分段追加到同一个 span
    const chunks = splitLong(text);
    el.setAttribute('data-itt-qh', hash);
    el.setAttribute('data-itt-rem', String(chunks.length));
    for (const chunk of chunks) {
      queue.push({ el: el, text: chunk, gen: gen, seq: ++seqCounter, rank: rankOf(el) });
      stats.queued++;
    }
    showSpinner(el); // 排队即转圈
    return true;
  }

  /* 折叠预览被点开（(more)）后：旧译文只是可见前缀，必须丢掉，
     清掉容器标记，重新按展开后的段落逐段翻。 */
  function rescanExpandedContainer(el) {
    if (!el || !el.hasAttribute || !el.hasAttribute('data-itt-done')) return false;
    if (visibleOnlyBox(el)) return false;            // 仍然折叠着
    if (isCandidate(el) || isInlineLeaf(el)) return false; // 仍是单段，processCandidate 处理
    const oldGen = parseInt(el.getAttribute('data-itt-gen') || '0', 10) || 0;
    removeTr(el);
    restoreStyle(el);
    try { restoreCompact(el); } catch (e) {}
    for (const a of ['data-itt-done', 'data-itt-h', 'data-itt-pending', 'data-itt-new',
      'data-itt-tok', 'data-itt-rem', 'data-itt-qh', 'data-itt-ts', 'data-itt-tries']) {
      el.removeAttribute(a);
    }
    // 旧队列里的分片代际对不上，回来时会被丢弃
    el.setAttribute('data-itt-gen', String(oldGen + 1));
    scanAndQueue(el);
    return true;
  }

  function scanAndQueue(root) {
    if (!root) return;
    if (root.nodeType === 1 && root.tagName === 'DIV') splitBrBlock(root);
    // 折叠容器展开后，原来的“可见前缀译文”已经不适用，先清掉再按段落重扫
    if (root.nodeType === 1 && root.hasAttribute && rescanExpandedContainer(root)) return;
    // 从某个块开始补扫时（SPA 局部重渲染会直接 push 这个块），先看它自己：
    // 这块已经有译文、文字也没变，就不要再钻进去翻它的子元素，否则父块和子块
    // 会各出一遍中文（YouTube 的播放量/日期行就是这样重复的）。
    if (root.nodeType === 1 && root.hasAttribute && root.hasAttribute('data-itt-done')) {
      if (trOf(root) || isCandidate(root) || isInlineLeaf(root)) {
        processCandidate(root);
        if (root.hasAttribute('data-itt-done')) return;
      }
    }
    const candidates = collectCandidates(root, []);
    for (const el of candidates) processCandidate(el);
  }

  /* 扫描「已经标记但没有译文」的块（页面重渲染后译文被清掉的典型症状） */
  function sweepStale(limit) {
    if (!active) return 0;
    const list = queryAllDeep('[data-itt-done]')
      .filter((el) => !trOf(el));
    let n = 0;
    for (let i = 0; i < list.length && n < (limit || 150); i++) {
      const el = list[i];
      if (!el.isConnected) continue;
      n++;
      if (isCandidate(el) || isInlineLeaf(el)) {
        processCandidate(el);
      } else {
        el.removeAttribute('data-itt-done');
        scanAndQueue(el);
      }
    }
    return n;
  }

  async function pump() {
    if (busy) return;
    busy = true;
    let failStreak = 0;
    try {
      while (active && queue.length) {
        rerankQueue();
        const batch = [];
        let chars = 0;
        while (queue.length && batch.length < MAX_BATCH_ITEMS && chars < MAX_BATCH_CHARS) {
          const item = queue.shift();
          if (!item.el.isConnected) continue;
          batch.push(item);
          chars += item.text.length;
        }
        if (!batch.length) continue;

        updatePill();
        const res = await callBg({
          type: 'translate',
          texts: batch.map((b) => b.text),
          targetLang: settings.targetLang,
          provider: settings.provider
        });

        if (!active) break;

        if (res && res.ok && Array.isArray(res.translations)) {
          if (res.provider) lastProvider = res.provider;
          res.translations.forEach((tr, i) => {
            const item = batch[i];
            if (!item || !tr) {
              stats.failed++;
              return;
            }
            if (!item.el.isConnected) return;
            // 迟到的译文（这块内容已经换过一轮）直接丢弃，避免出现两遍译文
            if (item.gen && item.el.getAttribute('data-itt-gen') !== item.gen) return;
            render(item.el, tr);
            stats.done++;
            sessionTranslated++;
          });
          updatePill();
        } else {
          failStreak++;
          // 失败的段落放回队首：网络抖动、接口限流恢复后会自动补上，而不是永久漏译
          for (let k = batch.length - 1; k >= 0; k--) {
            const it = batch[k];
            it.tries = (it.tries || 0) + 1;
            if (it.tries <= 10) queue.unshift(it);
            else { stats.failed++; hideSpinner(it.el); }
          }
          // 指数退避，最长 15 秒一次；不再「连续失败 3 次就整页停掉」
          const wait = Math.min(15000, 1200 * Math.pow(1.8, failStreak - 1));
          if (failStreak === 1) notifyError((res && res.error) || '翻译失败');
          else showPill('翻译接口暂时不可用，' + Math.round(wait / 1000) + ' 秒后自动重试…', 0, true);
          await sleep(wait);
          continue;
        }
        failStreak = 0;

        await sleep(40);
      }
    } finally {
      busy = false;
      updatePill();
      if (!queue.length && active) finishPill();
    }
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /* ===================== 渲染 ===================== */
  function render(el, text) {
    if (!el || !el.isConnected) return;
    try {
      // 先收圈再量尺寸：转圈会撑高 scrollHeight，留在里面会把正常段落误判成「被裁剪」
      hideSpinner(el);
      renderSpan(el, text);
    } finally {
      // 本轮分段计数；归零后允许该块接受下一轮内容变更
      const rem = (parseInt(el.getAttribute('data-itt-rem') || '0', 10) || 0) - 1;
      if (rem > 0) {
        el.setAttribute('data-itt-rem', String(rem));
        showSpinner(el); // 还有分片没回来，继续转
      } else {
        el.removeAttribute('data-itt-rem');
        el.removeAttribute('data-itt-qh');
        el.removeAttribute('data-itt-pending');
        el.removeAttribute('data-itt-ts');
        hideSpinner(el); // 译完收圈
        const sp = trOf(el);
        if (sp && sp.textContent) {
          trCache.set(el, { h: el.getAttribute('data-itt-h'), t: sp.textContent });
        }
      }
    }
  }

  /* 邮箱/邮件列表这类单行窄条：整行 nowrap + 省略号、行高固定。
     译文按块追加会溢出到下一行、叠成一团；改成同一行内联显示，排版不动。 */
  function isCompactLine(el, cs) {
    try {
      // QQ 收件箱第一次翻译后会把行高从 28px 撑到两行；不能因为行变高就
      // 丢掉“单行列表”的判定，否则第二轮会把隐藏正文整块再翻一遍。
      if (el.hasAttribute && el.hasAttribute('data-itt-qq')) return true;
      const r = el.getBoundingClientRect();
      let inCompactRow = false;
      let p = el.parentElement;
      for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
        const pr = p.getBoundingClientRect();
        const pcs = getComputedStyle(p);
        const pd = pcs.display;
        if ((/flex/.test(pd) || /grid/.test(pd) ||
             pcs.position === 'absolute' || pcs.position === 'fixed') && pr.height <= 64) {
          inCompactRow = true; break;
        }
      }
      // 元素本身可能被隐藏正文撑到 200+px（QQ 邮箱 .mail-text 就是），
      // 只要它位于 28px 的列表行内，就按单行处理，不能因为自身高度大而放弃。
      if (r.height > 64 && !inCompactRow) return false;
      const clamp = parseInt(cs.webkitLineClamp || '0', 10) || 0;
      if (!(cs.whiteSpace === 'nowrap' || cs.textOverflow === 'ellipsis' ||
            clamp === 1 || inCompactRow)) return false;
      const t = getText(el);
      // 真实 QQ 收件箱的 .mail-text 高 144px、文字 900+，但整行只有 28px。
      // 只要它在一行列表里，就必须按单行处理；否则会整块翻成 block，压住下面所有行。
      if (inCompactRow && t.length >= 4) return true;
      if (t.length <= 500) return true;
      // 大块里夹着隐藏正文时，只认第一行可见文字（主题行）
      const first = firstLineText(el);
      return first.length >= 4 && first.length <= 500;
    } catch (e) { return false; }
  }

  function inShadow(el) {
    try {
      const root = el.getRootNode ? el.getRootNode() : null;
      return !!(root && root !== document && root.host);
    } catch (e) { return false; }
  }

  /* QQ 邮箱正文是一个 div + 一堆 <br>（实测 29 个），整块翻会变成一大坨。
     在 shadow 内把它按 <br> 拆成多个 div 段落，后续正常逐段翻译，中文就会跟在英文段后面。 */
  function splitBrBlock(el) {
    try {
      if (!el || el.nodeType !== 1 || el.tagName !== 'DIV') return false;
      if (!inShadow(el) || el.hasAttribute('data-itt-split')) return false;
      if (el.querySelector('.' + TR_CLASS)) return false;
      if (el.querySelector(BLOCK_SEL)) return false;
      let brCount = 0;
      for (const n of Array.from(el.childNodes)) {
        if (n.nodeType === 1 && n.tagName === 'BR') brCount++;
      }
      if (brCount < 3) return false;
      const fullText = getText(el);
      if (fullText.length < 400) return false;

      const segs = [];
      let cur = [];
      const flush = () => {
        if (cur.some((n) => (n.nodeType === 3 && n.nodeValue.trim()) ||
            (n.nodeType === 1 && n.tagName !== 'BR' && (n.innerText || '').trim()))) {
          segs.push(cur);
        }
        cur = [];
      };
      for (const n of Array.from(el.childNodes)) {
        if (n.nodeType === 1 && n.tagName === 'BR') { flush(); continue; }
        cur.push(n);
      }
      flush();
      if (segs.length < 2) return false;
      splitOriginals.set(el, Array.from(el.childNodes).map((n) => n.cloneNode(true)));

      const frag = document.createDocumentFragment();
      for (const seg of segs) {
        const p = document.createElement('div');
        p.setAttribute('data-itt-para', '1');
        p.style.setProperty('margin', '0 0 10px 0', 'important');
        for (const n of seg) p.appendChild(n);
        if ((p.textContent || '').trim()) frag.appendChild(p);
      }
      el.textContent = '';
      el.appendChild(frag);
      el.setAttribute('data-itt-split', '1');
      return true;
    } catch (e) { return false; }
  }

  function compactAnchor(el) {
    // list 单元格里第一行（主题）通常是一个矮的子元素；隐藏正文会撑到 200px+，跳过
    try {
      for (const c of el.children) {
        if (c.getBoundingClientRect().height <= 64 && (c.innerText || '').trim().length >= 4) return c;
      }
    } catch (e) { /* ignore */ }
    return el;
  }

  function firstLineText(el) {    try {
      const t = (el.innerText || '').trim();
      for (const line of t.split(/\n/)) {
        const s = line.trim();
        if (s.length >= 4) return s;
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  /* 列表行里只翻可见的第一行，避免把隐藏的整封正文一起翻成几百字的大块 */
  function compactText(el, fullText) {
    // QQ 收件箱 .mail-text 里同时塞了主题和正文预览，甚至还有被 nowrap 裁掉的
    // 后半段正文。必须先按屏幕可见区域取字，不能因为 fullText<=500 就整块翻。
    try {
      const row = el.closest && el.closest('.mail-list-page-item');
      if (row && /mail-text/.test(el.className || '')) {
        const vt = visibleText(el, el);
        if (vt.length >= 4) return vt;
        for (const c of el.children) {
          const t = (c.innerText || '').trim();
          if (t.length < 4) continue;
          const first = t.split(/\n/).map((s) => s.trim()).filter((s) => s.length >= 4)[0] || t;
          if (first.length <= 300) return first;
        }
        for (const n of el.childNodes) {
          if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length >= 4) {
            return n.nodeValue.trim().slice(0, 200);
          }
        }
        return '';
      }
    } catch (e) { /* ignore */ }
    if (fullText && fullText.length <= 500) return fullText;
    const line = firstLineText(el);
    if (line && line.length <= 500) return line;
    // innerText 被 nowrap/隐藏正文糊成一行时，退到第一个矮的、有文字的子元素
    try {
      for (const c of el.children) {
        const t = (c.innerText || '').trim();
        if (t.length < 4) continue;
        const first = t.split(/\n/).map((s) => s.trim()).filter((s) => s.length >= 4)[0] || t;
        if (first.length <= 500) return first;
      }
      for (const n of el.childNodes) {
        if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length >= 4) {
          return n.nodeValue.trim().slice(0, 500);
        }
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  /* 段落被裁剪时，译文不能只放在它自己后面：如果裁剪发生在更外层（Quora 的
     预览卡、固定高度的答案容器），放在里层照样会被裁掉。找到真正裁剪它、
     高度又不超过一屏的最近外层，把译文放到该外层后面。 */
  function clippingBoxOf(el) {
    try {
      let found = null;
      let cur = el;
      for (let i = 0; i < 8 && cur && cur !== document.body; i++, cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        const r = cur.getBoundingClientRect();
        if (r.height > 700) continue;
        if (/hidden|clip|auto|scroll/.test(cs.overflowY) && cur.clientHeight + 4 < cur.scrollHeight) {
          found = cur;
        }
      }
      return found;
    } catch (e) { return null; }
  }

  function renderSpan(el, text) {
    // 长段落被 splitLong 切成多段分别请求，这里把同一块的译文合并进同一个 span，
    // 否则一段话会碎成好几行
    const existing = trOf(el);
    if (existing && !el.hasAttribute('data-itt-new')) {
      // 同一段文字重复入队（页面重复触发扫描）时不要追加，避免出现两遍译文
      if (existing.textContent && existing.textContent.indexOf(text) !== -1) return;
      const sep = /[\u4e00-\u9fff]/.test(text) && /[\u4e00-\u9fff]/.test(existing.textContent || '')
        ? '' : ' ';
      existing.textContent = (existing.textContent || '') + sep + text;
      return;
    }
    el.removeAttribute('data-itt-new');
    removeTr(el); // 重建前先清掉可能残留的旧译文

    const cs = getComputedStyle(el);
    const fontSize = parseFloat(cs.fontSize) || 16;
    const span = document.createElement('span');
    span.className = TR_CLASS;
    span.textContent = text;
    if (el.getAttribute('data-itt-tok')) span.setAttribute('data-itt-tok', el.getAttribute('data-itt-tok'));
    const compactLine = isCompactLine(el, cs) && el.getAttribute('data-itt-preview') !== '1';
    const qqRow = el.closest && el.closest('.mail-list-page-item');
    const qqMode = !!(qqRow && /mail-text/.test(el.className || ''));
    const previewMode = el.getAttribute('data-itt-preview') === '1';
    const titleMode = !qqMode && !previewMode && isTitleLike(el, cs);
    const compact = compactLine && !titleMode;
    span.style.setProperty('display', (qqMode || compact) ? (qqMode ? 'block' : 'inline') : 'block', 'important');
    span.style.setProperty('font-size', qqMode ? '12px' : (fontSize + 'px'), 'important');
    span.style.setProperty('line-height', qqMode ? '1.4' : (compact ? '1.2' : '1.65'), 'important');
    if (previewMode || titleMode) span.style.setProperty('white-space', 'normal', 'important');
    if (qqMode) {
      span.style.setProperty('white-space', 'normal', 'important');
      // 译文不裁：原文可见部分多长，中文就完整显示在第二行，列表行继续跟着变高
    }
    if (compact && !qqMode) {
      span.style.setProperty('white-space', 'nowrap', 'important');
      // 窄条单元格：把原文也锁成单行并裁剪，否则译文会被挤到第二行、盖住下一行
      try {
        if (!compactOrig.has(el)) {
          compactOrig.set(el, {
            ws: el.style.getPropertyValue('white-space'), wsP: el.style.getPropertyPriority('white-space'),
            ov: el.style.getPropertyValue('overflow'), ovP: el.style.getPropertyPriority('overflow'),
            to: el.style.getPropertyValue('text-overflow'), toP: el.style.getPropertyPriority('text-overflow')
          });
        }
        el.style.setProperty('white-space', 'nowrap', 'important');
        el.style.setProperty('overflow', 'hidden', 'important');
        el.style.setProperty('text-overflow', 'ellipsis', 'important');
      } catch (e) {}
    }
    span.style.setProperty('text-align', cs.textAlign === 'start' ? 'inherit' : cs.textAlign, 'important');
    span.style.setProperty('font-family', cs.fontFamily, 'important');
    span.style.setProperty('font-weight', 'normal', 'important');
    span.style.setProperty('word-break', 'break-word', 'important');
    // 作者名、栏目名这类块常被 flex 横排：译文即使 display:block 也会紧贴原文，
    // 补一点左边距，读起来是「Robert Lee 罗伯特·李」而不是连在一起
    try {
      const parentDisplay = el.parentElement ? getComputedStyle(el.parentElement).display : '';
      if (/flex/.test(parentDisplay) || /^inline/.test(cs.display)) {
        span.style.setProperty('margin-left', '0.4em', 'important');
      }
    } catch (e) {}
    if (cs.direction === 'rtl') span.setAttribute('dir', 'rtl');

    if (titleMode) {
      // 标题译文必须独占一段：放到标题所在行/块的后面，而不是跟在标题英文
      // 同一行（Quora 标题行是 flex，行内追加会被 nowrap 裁成“如何...”）
      try {
        const host = titleHost(el);
        el.setAttribute('data-itt-title-host', '1');
        if (host && host.setAttribute) host.setAttribute('data-itt-title-host', '1');
        span.setAttribute('data-itt-title', '1');
        span.style.setProperty('width', '100%', 'important');
        span.style.setProperty('max-width', '100%', 'important');
        span.style.setProperty('box-sizing', 'border-box', 'important');
        span.style.setProperty('margin', '0.25em 0 0 0', 'important');
        span.style.setProperty('white-space', 'normal', 'important');
        host.insertAdjacentElement('afterend', span);
        applyMode(el);
        return;
      } catch (e) { /* fall through */ }
    }

    if (qqMode) {
      // QQ 收件箱参考两行样式：第一行原文（主题+预览）保持 nowrap 裁切，
      // 中文作为第二行 block 放在下面；列表行跟着变高，不再压住下一封邮件。
      try {
        if (!qqOrig.has(el)) {
          qqOrig.set(el, {
            h: el.style.getPropertyValue('height'), hP: el.style.getPropertyPriority('height'),
            ov: el.style.getPropertyValue('overflow'), ovP: el.style.getPropertyPriority('overflow'),
            ws: el.style.getPropertyValue('white-space'), wsP: el.style.getPropertyPriority('white-space'),
            to: el.style.getPropertyValue('text-overflow'), toP: el.style.getPropertyPriority('text-overflow'),
            rh: qqRow.style.getPropertyValue('height'), rhP: qqRow.style.getPropertyPriority('height'),
            rmin: qqRow.style.getPropertyValue('min-height'), rminP: qqRow.style.getPropertyPriority('min-height')
          });
        }
        el.setAttribute('data-itt-qq', '1');
        el.style.setProperty('height', 'auto', 'important');
        el.style.setProperty('overflow', 'hidden', 'important');
        el.style.setProperty('white-space', 'nowrap', 'important');
        el.style.setProperty('text-overflow', 'ellipsis', 'important');
        qqRow.style.setProperty('height', 'auto', 'important');
        qqRow.style.setProperty('min-height', '28px', 'important');
        span.style.setProperty('margin', '0', 'important');
        span.style.setProperty('padding', '1px 0 3px', 'important');
        el.appendChild(span);
        applyMode(el);
        return;
      } catch (e) { /* fall through */ }
    }
    if (compact) {
      // 单行列表也保持“原文在前、译文在后”。之前插到 firstChild 会让中文跑到
      // Quora 标题/作者名前面，看起来像整段被替换了；追加到元素末尾才是
      // “English ... 中文”的顺序。
      el.appendChild(span);
    } else if (inShadow(el) && !(el.closest && el.closest('[data-itt-split]')) && text.length > 700) {
      // shadow 里的整块正文（未被拆分时）追加到末尾会落在容器底部甚至被裁掉；
      // 只有这种超长单块才放段首，拆分后的普通段落仍然“英文在上、中文在下”。
      try { el.insertBefore(span, el.firstChild); } catch (e) { el.appendChild(span); }
    } else {
      el.appendChild(span);
    }
    applyMode(el);

    // 单行窄条：保持行内，不能再走「裁剪盒外移」那套，否则又变成块级叠行
    if (compact) return;
    // shadow 内已在段首渲染，不要再往外挪
    if (inShadow(el)) return;

    // 关键自检：容器或外层如果是「N 行预览」这种裁剪盒（Quora 卡片常见），
    // 追加在内部/里层后面都会被裁掉看不见。把译文挪到最外层裁剪盒之后。
    try {
      const clipBox = clippingBoxOf(el);
      if (clipBox) {
        span.setAttribute('data-itt-sib', '1');
        if (el.getAttribute('data-itt-tok')) span.setAttribute('data-itt-tok', el.getAttribute('data-itt-tok'));
        span.style.setProperty('margin-top', '0.35em', 'important');
        clipBox.insertAdjacentElement('afterend', span);
        return;
      }
    } catch (e) {}

    // 若段落原本有下外边距很小的情况，稍微补一点间距
    const mt = parseFloat(cs.marginBottom);
    if (Number.isFinite(mt) && mt < 2) span.style.setProperty('margin-bottom', '0.3em', 'important');
  }

  function applyMode(el) {
    const span = trOf(el);
    if (!span) return;
    if (settings.displayMode === 'translation') {
      if (!origStyle.has(el)) {
        origStyle.set(el, {
          size: el.style.getPropertyValue('font-size'),
          sizePriority: el.style.getPropertyPriority('font-size'),
          lh: el.style.getPropertyValue('line-height'),
          lhPriority: el.style.getPropertyPriority('line-height')
        });
      }
      el.style.setProperty('font-size', '0px', 'important');
      el.style.setProperty('line-height', '0', 'important');
      span.style.setProperty('margin-left', '0', 'important');
    } else {
      restoreStyle(el);
    }
  }

  function restoreCompact(el) {
    if (!compactOrig.has(el)) return;
    const o = compactOrig.get(el);
    el.style.removeProperty('white-space');
    el.style.removeProperty('overflow');
    el.style.removeProperty('text-overflow');
    if (o.ws) el.style.setProperty('white-space', o.ws, o.wsP || '');
    if (o.ov) el.style.setProperty('overflow', o.ov, o.ovP || '');
    if (o.to) el.style.setProperty('text-overflow', o.to, o.toP || '');
    compactOrig.delete(el);
  }

  function restoreStyle(el) {
    if (!origStyle.has(el)) return;
    const o = origStyle.get(el);
    el.style.removeProperty('font-size');
    el.style.removeProperty('line-height');
    if (o.size) el.style.setProperty('font-size', o.size, o.sizePriority || '');
    if (o.lh) el.style.setProperty('line-height', o.lh, o.lhPriority || '');
    origStyle.delete(el);
  }

  function reapplyAllModes() {
    queryAllDeep('[data-itt-done]').forEach((el) => {
      if (trOf(el)) applyMode(el);
    });
  }

  /* ===================== 启停 ===================== */
  function start(silent) {
    if (active) return;
    if (!document.body) return;
    active = true;
    markPageTheme();
    scanAndQueue(document.body);
    startObserver();
    updatePill();
    pump();
    if (!stats.queued && !silent) showPill('没有找到需要翻译的文本（可能是页面已为中文，或内容在特殊容器中）', 2600);
  }

  function restoreSplitBlocks() {
    try {
      queryAllDeep('[data-itt-split]').forEach((el) => {
        const orig = splitOriginals.get(el);
        if (!orig) return;
        el.textContent = '';
        for (const n of orig) el.appendChild(n.cloneNode(true));
        el.removeAttribute('data-itt-split');
        splitOriginals.delete(el);
      });
    } catch (e) { /* ignore */ }
  }

  function restoreQQList() {
    try {
      queryAllDeep('[data-itt-qq]').forEach((el) => {
        const o = qqOrig.get(el);
        el.removeAttribute('data-itt-qq');
        if (!o) return;
        const row = el.closest && el.closest('.mail-list-page-item');
        const put = (node, key, pri) => {
          node.style.removeProperty(key);
          if (o[key]) node.style.setProperty(key, o[key], o[pri] || '');
        };
        put(el, 'height', 'hP'); put(el, 'overflow', 'ovP'); put(el, 'white-space', 'wsP'); put(el, 'text-overflow', 'toP');
        if (row) { put(row, 'height', 'rhP'); put(row, 'min-height', 'rminP'); }
        qqOrig.delete(el);
      });
    } catch (e) { /* ignore */ }
  }

  function reset(remember) {
    active = false;
    queue = [];
    stats = { queued: 0, done: 0, failed: 0 };
    restoreSplitBlocks();
    restoreQQList();
    queryAllDeep('.' + TR_CLASS).forEach((n) => n.remove());
    queryAllDeep('.itt-spinner').forEach((n) => n.remove());
    queryAllDeep('[data-itt-done]').forEach((el) => {
      restoreStyle(el);
      restoreCompact(el);
      el.removeAttribute('data-itt-done');
      el.removeAttribute('data-itt-h');
      el.removeAttribute('data-itt-qh');
      el.removeAttribute('data-itt-rem');
      el.removeAttribute('data-itt-new');
      el.removeAttribute('data-itt-pending');
      el.removeAttribute('data-itt-ts');
      el.removeAttribute('data-itt-tries');
      el.removeAttribute('data-itt-tok');
      el.removeAttribute('data-itt-gen');
      el.removeAttribute('data-itt-preview');
      el.removeAttribute('data-itt-title-host');
    });
    queryAllDeep('[data-itt-title-host]').forEach((el) => el.removeAttribute('data-itt-title-host'));
    stopObserver();
    hidePill();
    hideBubble();
    if (remember !== false) sessionTranslated = 0;
  }

  function toggle() {
    if (active) {
      reset();
      showPill('已恢复原文', 1400);
    } else {
      start();
    }
  }

  function startObserver() {
    if (observer || !document.body) return;
    if (!scrollHookAdded) {
      scrollHookAdded = true;
      let scrollTimer = null;
      window.addEventListener('scroll', () => {
        if (!active) return;
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          if (!active) return;
          const n = sweepStale(80) + scanViewportTop();
          if (n || queue.length) {
            updatePill();
            pump();
          }
        }, 700);
      }, { passive: true });
    }
    let pending = [];
    let timer = null;
    /* 把节点归到它最近的块级容器：Quora 点 (more) 展开时只是在原来的 <p> 里补文字，
       只扫新增节点本身是扫不到块级候选的，必须回头重查它所在的段落 */
    const pushBlock = (node) => {
      if (!node) return;
      let cur = node.nodeType === 1 ? node : node.parentElement;
      for (let i = 0; i < 6 && cur; i++) {
        if (cur.nodeType === 1) {
          if (BLOCK_TAGS.has(cur.tagName) && pending.indexOf(cur) === -1) pending.push(cur);
          // 折叠容器本身可能带着 data-itt-done，展开时只改了内部文字，
          // 也要把容器送进 pending，否则旧的“可见前缀译文”不会被清掉
          if (cur.hasAttribute && cur.hasAttribute('data-itt-done') && pending.indexOf(cur) === -1) pending.push(cur);
        }
        cur = cur.parentElement;
      }
      if (node.nodeType === 1 && pending.indexOf(node) === -1) pending.push(node);
    };
    observer = new MutationObserver((muts) => {
      if (!active) return;
      for (const m of muts) {
        if (m.type === 'characterData') {
          // 文本内容就地更新（React 常用 / (more) 展开）：重新检查它所在的块
          if (m.target) pushBlock(m.target.parentElement);
          continue;
        }
        if (m.type === 'attributes') {
          const t = m.target;
          if (!t || t.nodeType !== 1) continue;
          if ((t.classList && t.classList.contains(TR_CLASS)) || t.hasAttribute(UI_MARK)) continue;
          // 折叠→展开通常只改 class/style，不改文字；把容器本身送去重查
          pending.push(t);
          continue;
        }
        if (!m.addedNodes) continue;
        for (const n of m.addedNodes) {
          if (n.nodeType === 3) {
            // 新增的是文本节点：检查父块
            if (m.target && m.target.nodeType === 1) pushBlock(m.target);
            continue;
          }
          if (n.nodeType !== 1) continue;
          if (n.classList && n.classList.contains(TR_CLASS)) continue;
          if (n.hasAttribute(UI_MARK)) continue;
          discoverShadows(n);
          pending.push(n);
          // 新增元素只是往老段落里补内容时，父块本身也要重查
          if (n.parentElement) pushBlock(n.parentElement);
        }
      }
      if (!pending.length) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!active) {
          pending = [];
          return;
        }
        const seen = new Set();
        const roots = [];
        for (const r of pending) {
          if (roots.length >= 60) break;
          if (!r || seen.has(r)) continue;
          seen.add(r);
          roots.push(r);
        }
        pending = [];
        for (const r of roots) {
          if (!r.isConnected) continue;
          // 命中已标记的块时，processCandidate 会自动判断是否内容变了
          scanAndQueue(r);
        }
        // 框架就地重渲染时可能只清掉译文、不产生新节点，这里补一刀（节流）
        const nowT = Date.now();
        if (nowT - lastSweepAt > 1200) {
          lastSweepAt = nowT;
          sweepStale(120);
        }
        if (stats.queued > stats.done + stats.failed) {
          updatePill();
          pump();
        }
      }, 380);
    });
    observer.observe(document.body, OBSERVE_OPTIONS);
    // start() 里先扫描、后挂 observer，扫描时发现的 shadow root 要补挂监听
    for (const sr of shadowRoots) {
      try { observer.observe(sr, OBSERVE_OPTIONS); } catch (e) {}
    }
    observedBody = document.body;
    startWatchdog();
  }

  /* 看门狗：SPA（Quora / YouTube / X 等）整页或大区块重渲染后，
     MutationObserver 可能挂在已被替换的 body 上而失效，这里定期自检并自愈 */
  function startWatchdog() {
    if (watchdog) return;
    lastHref = location.href;
    watchdog = setInterval(() => {
      if (!active) return;
      const body = document.body;
      if (!body) return;

      // 1) 观察目标被替换或监听丢失 → 重新挂载并全页补译
      if (!observer || observedBody !== body) {
        stopObserver();
        startObserver();
        scanAndQueue(body);
        updatePill();
        pump();
        return;
      }

      // 2) 已经翻译过的标记全部消失（整页被框架重绘）→ 全页重扫（限流，避免拖垮页面）
      const markedNow = queryAllDeep('[data-itt-done]').length;
      const now = Date.now();
      if (stats.done > 0 && markedNow === 0 && lastMarkedCount > 0 &&
          now - lastRescanAt > 8000) {
        lastRescanAt = now;
        scanAndQueue(body);
        updatePill();
        pump();
      }
      lastMarkedCount = markedNow;

      // 3) 单页应用路由切换 → 新页面同样要翻
      if (location.href !== lastHref) {
        lastHref = location.href;
        try { markPageTheme(); } catch (e) {}
        scanAndQueue(body);
        updatePill();
        pump();
      }

      // 4) 空闲补扫：有标记却没有译文的块（上一批失败、或被页面重绘清掉），
      //    没这条时失败过的段落会一直留着英文不补
      if (!busy && !queue.length && Date.now() - lastSweepAt > 2000) {
        lastSweepAt = Date.now();
        const n = sweepStale(40);
        if (n) {
          updatePill();
          pump();
        }
      }

      // 5) 视口补扫：Quora 的卡片经常「先隐藏、后显示」，显示时没有 DOM 变更，
      //    只靠 MutationObserver 会漏掉，表现为「滚动后大片英文没翻」
      if (!busy && !queue.length && Date.now() - lastViewportAt > 2200) {
        lastViewportAt = Date.now();
        const n2 = scanViewportTop();
        if (n2) {
          updatePill();
          pump();
        }
      }

      // 6) 定期全页兜底（20 秒一次，仅空闲）：新内容未必落在视口采样点上，
      //    比如侧栏、下方新插入的卡片、或者 (more) 展开后的长段落
      if (!busy && !queue.length && !document.hidden &&
          Date.now() - lastFullScanAt > 20000) {
        lastFullScanAt = Date.now();
        scanAllIdle();
      }
    }, 2500);
  }

  /* 在视口内抽样取点，把点上的块级文本容器补进队列（开销很小，适合空闲时反复跑） */
  function scanViewportTop() {
    const w = window.innerWidth, h = window.innerHeight;
    if (!w || !h) return 0;
    let found = 0, checked = 0;
    const seen = new Set();
    for (const fx of [0.12, 0.3, 0.5, 0.7, 0.88]) {
      for (const fy of [0.08, 0.22, 0.36, 0.5, 0.64, 0.78, 0.92]) {
        let el = document.elementFromPoint(Math.round(w * fx), Math.round(h * fy));
        for (let d = 0; d < 9 && el; d++) {
          if (el.nodeType !== 1 || seen.has(el)) break;
          seen.add(el);
          if (BLOCK_TAGS.has(el.tagName)) {
            if (!el.hasAttribute('data-itt-done')) {
              if (isCandidate(el) && processCandidate(el)) found++;
            } else if (checked < 30 && !el.hasAttribute('data-itt-pending')) {
              // 已经翻过、但内容变长了（点了 (more) 展开）→ 重新翻这一段
              checked++;
              const t = getText(el);
              if (t && textHash(t) !== el.getAttribute('data-itt-h')) {
                if (rescanExpandedContainer(el)) found++;
                else if (isCandidate(el)) {
                  if (processCandidate(el)) found++;
                }
              }
            }
          }
          el = el.parentElement;
        }
      }
    }
    return found;
  }

  /* 全页兜底扫描：新内容未必在视口采样点上（比如侧栏、下方新插入的卡片），
     空闲时定期整体过一遍；用 requestIdleCallback 避免卡住滚动 */
  function scanAllIdle() {
    if (!document.body) return 0;
    const run = () => {
      if (!active) return;
      const before = stats.queued;
      scanAndQueue(document.body);
      const n = stats.queued - before;
      if (n) { updatePill(); pump(); }
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 3000 });
      return 1;
    }
    run();
    return 1;
  }


  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  /* 判断页面深浅色，决定译文字体颜色 */
  function markPageTheme() {
    try {
      let bg = getComputedStyle(document.body).backgroundColor;
      if (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') {
        bg = getComputedStyle(document.documentElement).backgroundColor;
      }
      const m = bg && bg.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
      if (!m) return;
      const lum = (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255;
      if (lum < 0.45) document.documentElement.classList.add('itt-dark-page');
      else document.documentElement.classList.remove('itt-dark-page');
    } catch (e) { /* ignore */ }
  }

  /* ===================== 状态提示条 ===================== */
  let pill = null;
  let pillTimer = null;

  function ensurePill() {
    if (pill && pill.isConnected) return pill;
    pill = document.createElement('div');
    pill.className = 'itt-pill';
    pill.setAttribute(UI_MARK, '1');
    const text = document.createElement('span');
    text.className = 'itt-pill-text';
    const stopBtn = document.createElement('button');
    stopBtn.className = 'itt-pill-btn';
    stopBtn.textContent = '停止';
    stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      reset();
      showPill('已恢复原文', 1400);
    });
    pill.appendChild(text);
    pill.appendChild(stopBtn);
    document.documentElement.appendChild(pill);
    return pill;
  }

  function showPill(msg, ms, isError) {
    const p = ensurePill();
    p.classList.toggle('itt-pill-error', !!isError);
    p.querySelector('.itt-pill-text').textContent = msg;
    p.style.display = 'flex';
    clearTimeout(pillTimer);
    if (ms) {
      pillTimer = setTimeout(() => {
        p.style.display = 'none';
      }, ms);
    }
  }

  function updatePill() {
    if (!active && !queue.length) return;
    const total = stats.queued;
    const finished = stats.done + stats.failed;
    if (!total) return;
    if (finished < total) {
      showPill('正在翻译… ' + finished + '/' + total);
    }
  }

  function finishPill() {
    if (stats.done > 0) showPill('翻译完成 ' + stats.done + ' 段', 1600);
  }

  function hidePill() {
    clearTimeout(pillTimer);
    if (pill) pill.style.display = 'none';
  }

  function notifyError(msg) {
    const engine = PROVIDER_LABEL[settings.provider] || settings.provider;
    showPill('翻译失败（' + engine + '）：' + msg, 8000, true);
    console.warn('[沉浸式双语翻译]', msg);
  }

  /* ===================== 划词翻译 ===================== */
  let bubble = null;

  function hideBubble() {
    if (bubble) {
      bubble.remove();
      bubble = null;
    }
  }

  function showBubble(rect, text) {
    hideBubble();
    bubble = document.createElement('div');
    bubble.className = 'itt-bubble';
    bubble.setAttribute(UI_MARK, '1');

    const head = document.createElement('div');
    head.className = 'itt-bubble-head';
    const label = document.createElement('span');
    label.textContent = '划词翻译 · ' + (PROVIDER_LABEL[settings.provider] || settings.provider);
    const actions = document.createElement('div');
    actions.className = 'itt-bubble-actions';
    const copyBtn = document.createElement('button');
    copyBtn.textContent = '复制';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '关闭';
    actions.appendChild(copyBtn);
    actions.appendChild(closeBtn);
    head.appendChild(label);
    head.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'itt-bubble-body itt-loading';
    body.textContent = '翻译中…';

    bubble.appendChild(head);
    bubble.appendChild(body);
    document.documentElement.appendChild(bubble);

    const top = window.scrollY + rect.bottom + 8;
    const left = Math.min(
      window.scrollX + rect.left,
      window.scrollX + document.documentElement.clientWidth - 356
    );
    bubble.style.top = Math.max(8, top) + 'px';
    bubble.style.left = Math.max(8, left) + 'px';

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideBubble();
    });
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = body.textContent || '';
      if (t && t !== '翻译中…') {
        navigator.clipboard.writeText(t).then(
          () => { copyBtn.textContent = '已复制'; },
          () => { copyBtn.textContent = '复制失败'; }
        );
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
      }
    });

    callBg({ type: 'translate', texts: [text], targetLang: settings.targetLang, provider: settings.provider }, 20000)
      .then((res) => {
        if (!bubble || !body.isConnected) return;
        body.classList.remove('itt-loading');
        if (res && res.ok && res.translations && res.translations[0]) {
          body.textContent = res.translations[0];
          if (res.provider) label.textContent = '划词翻译 · ' + (PROVIDER_LABEL[res.provider] || res.provider);
        } else {
          body.textContent = (res && res.error) || '翻译失败';
        }
      });
  }

  document.addEventListener(
    'mouseup',
    (e) => {
      if (e.target && e.target.closest && e.target.closest('[data-itt-ui]')) return;
      setTimeout(() => {
        const sel = window.getSelection();
        const text = sel ? String(sel).trim() : '';
        if (!text || text.length < 2 || text.length > 1200) return;
        if (!LETTER_RE.test(text)) return;
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (!rect || (!rect.width && !rect.height)) return;
        if (looksLikeTarget(text)) return;
        showBubble(rect, text);
      }, 30);
    },
    true
  );

  document.addEventListener(
    'mousedown',
    (e) => {
      if (!bubble) return;
      if (e.target && e.target.closest && e.target.closest('[data-itt-ui]')) return;
      hideBubble();
    },
    true
  );

  /* ===================== 输入框翻译 ===================== */
  let inputBtn = null;
  let inputTarget = null;
  let inputState = { el: null, original: '' };

  function isEditable(el) {
    if (!el) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return ['text', 'search', 'email', 'url', ''].includes(type);
    }
    return false;
  }

  function ensureInputBtn() {
    if (inputBtn && inputBtn.isConnected) return inputBtn;
    inputBtn = document.createElement('button');
    inputBtn.className = 'itt-input-btn';
    inputBtn.setAttribute(UI_MARK, '1');
    inputBtn.textContent = '译';
    inputBtn.title = '把框内文本翻译为' + (settings.targetLang || 'zh-CN');
    inputBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleInputTranslate();
    });
    document.documentElement.appendChild(inputBtn);
    return inputBtn;
  }

  function positionInputBtn() {
    if (!inputTarget || !inputBtn) return;
    const rect = inputTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      inputBtn.style.display = 'none';
      return;
    }
    inputBtn.style.display = 'flex';
    const size = 24;
    let top = rect.top + 4;
    let left = rect.right - size - 4;
    if (top < 4) top = 4;
    if (left < 4) left = 4;
    inputBtn.style.top = top + 'px';
    inputBtn.style.left = left + 'px';
  }

  function hideInputBtn() {
    if (inputBtn) inputBtn.style.display = 'none';
  }

  async function handleInputTranslate() {
    if (!inputTarget) return;
    const el = inputTarget;

    // 已翻译过 → 还原
    if (inputState.el === el && inputState.original) {
      el.value = inputState.original;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      inputState = { el: null, original: '' };
      inputBtn.textContent = '译';
      inputBtn.classList.remove('itt-input-btn-back');
      showPill('已还原原文', 1200);
      return;
    }

    const text = el.value || '';
    if (!text.trim()) {
      showPill('输入框里还没有内容', 1600);
      return;
    }
    if (looksLikeTarget(text)) {
      showPill('这段文字已经是目标语言了', 1600);
      return;
    }

    inputBtn.textContent = '…';
    const res = await callBg({
      type: 'translate',
      texts: [text.slice(0, 2000)],
      targetLang: settings.targetLang,
      provider: settings.provider
    }, 20000);
    inputBtn.textContent = '译';

    if (res && res.ok && res.translations && res.translations[0]) {
      inputState = { el: el, original: text };
      el.value = res.translations[0];
      el.dispatchEvent(new Event('input', { bubbles: true }));
      inputBtn.textContent = '原';
      inputBtn.classList.add('itt-input-btn-back');
      inputBtn.title = '点击还原原文';
    } else {
      showPill('翻译失败：' + ((res && res.error) || '未知错误'), 5000, true);
    }
  }

  document.addEventListener(
    'focusin',
    (e) => {
      const el = e.target;
      if (!isEditable(el)) return;
      if (!el.getClientRects().length) return;
      inputTarget = el;
      const btn = ensureInputBtn();
      btn.textContent = inputState.el === el && inputState.original ? '原' : '译';
      btn.classList.toggle('itt-input-btn-back', inputState.el === el && !!inputState.original);
      positionInputBtn();
    },
    true
  );

  document.addEventListener(
    'focusout',
    (e) => {
      if (e.target === inputTarget) {
        setTimeout(() => {
          if (document.activeElement !== inputTarget) {
            inputTarget = null;
            hideInputBtn();
          }
        }, 120);
      }
    },
    true
  );

  window.addEventListener('scroll', () => { if (inputTarget) positionInputBtn(); }, true);
  window.addEventListener('resize', () => { if (inputTarget) positionInputBtn(); }, true);

  /* ===================== 消息与设置 ===================== */
  function onMessage(msg, sender, sendResponse) {
    if (!msg || !msg.type) return;
    if (msg.type === 'diag') {
      try { sendResponse({ ok: true, json: collectDiag() }); }
      catch (e) { sendResponse({ ok: false, error: String(e) }); }
      return;
    }
    if (msg.type === 'toggle') {
      toggle();
      sendResponse({ ok: true, active: active });
      return;
    }
    if (msg.type === 'start') {
      start();
      sendResponse({ ok: true, active: active });
      return;
    }
    if (msg.type === 'reset') {
      reset();
      sendResponse({ ok: true, active: active });
      return;
    }
    if (msg.type === 'status') {
      sendResponse({
        ok: true,
        active: active,
        stats: stats,
        provider: lastProvider || settings.provider,
        translated: queryAllDeep('.' + TR_CLASS).length
      });
      return;
    }
    if (msg.type === 'settingsUpdated') {
      loadSettings().then((s) => {
        const modeChanged = s.displayMode !== settings.displayMode;
        settings = s;
        markPageTheme();
        if (modeChanged) reapplyAllModes();
        sendResponse({ ok: true });
      });
      return true;
    }
  }

  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch (e) { /* ignore */ }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const keys = Object.keys(changes);
      if (!keys.length) return;
      loadSettings().then((s) => {
        const modeChanged = s.displayMode !== settings.displayMode;
        settings = s;
        if (modeChanged) {
          markPageTheme();
          reapplyAllModes();
        }
      });
    });
  } catch (e) { /* ignore */ }

  /* ===================== 页面结构诊断 ===================== */
  /* 只采集标签、类名、尺寸、布局与文本长度，不采集任何正文内容，便于排查特殊站点排版 */
  function diagEl(el) {
    let cls = '';
    try { cls = Array.from(el.classList).slice(0, 2).join('.').slice(0, 32); } catch (e) {}
    let cs = {};
    try { cs = getComputedStyle(el); } catch (e) {}
    let r = { width: 0, height: 0 };
    try { r = el.getBoundingClientRect(); } catch (e) {}
    let len = 0;
    try { len = (el.innerText || '').trim().length; } catch (e) {}
    return {
      tag: el.tagName,
      cls: cls,
      w: Math.round(r.width), h: Math.round(r.height),
      pos: cs.position || '', disp: cs.display || '', ov: cs.overflow || '', ws: cs.whiteSpace || '',
      len: len,
      tr: !!el.querySelector('.' + TR_CLASS),
      done: el.hasAttribute && el.hasAttribute('data-itt-done')
    };
  }

  function collectDiag() {
    const host = location.hostname;
    const pathKind = /\/read\//.test(location.pathname) ? 'read' : (/\/list/.test(location.pathname) ? 'list' : 'other');
    const frames = [];
    try {
      for (const f of Array.from(document.querySelectorAll('iframe')).slice(0, 8)) {
        const src = f.getAttribute('src') || '';
        let kind = 'http';
        if (!src) kind = 'empty';
        else if (src.indexOf('about:blank') === 0) kind = 'about:blank';
        else if (src.indexOf('about:srcdoc') === 0) kind = 'srcdoc';
        else if (src.indexOf('data:') === 0) kind = 'data';
        else if (src.indexOf('blob:') === 0) kind = 'blob';
        let inner = { ok: false, bodyLen: 0, p: 0, tr: 0, kids: 0 };
        try {
          const d = f.contentDocument;
          if (d) {
            inner.ok = true;
            inner.bodyLen = ((d.body && d.body.innerText) || '').trim().length;
            inner.p = d.querySelectorAll('p').length;
            inner.tr = d.querySelectorAll('.' + TR_CLASS).length;
            inner.kids = d.body ? d.body.children.length : 0;
          }
        } catch (e) {}
        let r = { width: 0, height: 0 };
        try { r = f.getBoundingClientRect(); } catch (e) {}
        frames.push(Object.assign({ kind, w: Math.round(r.width), h: Math.round(r.height) }, inner));
      }
    } catch (e) {}

    // 开放 shadow root 的分布：邮件正文/列表有时会被 Web Component 包住
    const shadow = [];
    try {
      const scan = (root, depth) => {
        for (const el of Array.from(root.querySelectorAll('*'))) {
          if (!el.shadowRoot || shadow.length >= 8) continue;
          const sr = el.shadowRoot;
          let slen = 0;
          try { slen = (sr.textContent || '').trim().length; } catch (e) {}
          shadow.push({
            host: el.tagName, cls: (typeof el.className === 'string' ? el.className.trim().slice(0, 32) : ''),
            mode: sr.mode, kids: sr.children.length, len: slen,
            p: sr.querySelectorAll('p').length, tr: sr.querySelectorAll('.' + TR_CLASS).length,
            br: sr.querySelectorAll('br').length,
            kidsInfo: Array.from(sr.children).slice(0, 5).map((c) => Object.assign(diagEl(c), {
              br: c.querySelectorAll('br').length,
              kids: Array.from(c.children).slice(0, 8).map(diagEl)
            }))
          });
          if (depth < 2) scan(sr, depth + 1);
        }
      };
      scan(document, 0);
    } catch (e) {}

    const texts = [];
    try {
      for (const el of Array.from(document.querySelectorAll('div,article,section,td,p'))) {
        let t = '';
        try { t = (el.innerText || '').trim(); } catch (e) {}
        if (t.length < 200 || t.length > 30000) continue;
        if (el.getClientRects().length === 0) continue;
        texts.push(diagEl(el));
      }
    } catch (e) {}
    texts.sort((a, b) => b.len - a.len);

    const lists = [];
    try {
      for (const p of Array.from(document.querySelectorAll('div,ul,ol,section,main'))) {
        if (!p.children || p.children.length < 4) continue;
        const rows = Array.from(p.children);
        const keyOf = (c) => c.tagName + '.' + (typeof c.className === 'string' ? c.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
        const counts = {};
        for (const c of rows) { const k = keyOf(c); counts[k] = (counts[k] || 0) + 1; }
        let best = 0;
        for (const k in counts) if (counts[k] > best) best = counts[k];
        if (best < 4) continue;
        let r = { height: 0 };
        try { r = p.getBoundingClientRect(); } catch (e) {}
        if (r.height < 80) continue;
        lists.push({
          parent: diagEl(p),
          role: p.getAttribute('role') || '',
          count: best,
          rows: rows.slice(0, 6).map((row) => Object.assign(diagEl(row), {
            cells: Array.from(row.children).slice(0, 8).map(diagEl)
          }))
        });
        if (lists.length >= 3) break;
      }
    } catch (e) {}

    return JSON.stringify({
      host, pathKind,
      lang: document.documentElement.lang || '',
      settings: { displayMode: settings.displayMode, autoTranslate: settings.autoTranslate },
      body: document.body ? diagEl(document.body) : null,
      frames,
      shadow,
      texts: texts.slice(0, 12),
      lists
    });
  }

  /* ===================== 初始化 ===================== */
  // 调试入口：可在控制台的隔离环境里查看状态（普通网页无法访问）
  try {
    window.__ittDebug = () => ({
      active: active,
      busy: busy,
      queue: queue.length,
      stats: Object.assign({}, stats),
      translated: queryAllDeep('.' + TR_CLASS).length,
      marked: queryAllDeep('[data-itt-done]').length,
      inView: queue.filter((it) => it.rank === 3).length
    });
    window.__ittDiag = collectDiag;
  } catch (e) { /* ignore */ }

  loadSettings().then((s) => {
    settings = s;
    if (settings.autoTranslate) {
      let tries = 0;
      const run = () => {
        const lang = (document.documentElement.lang || '').toLowerCase();
        const base = (settings.targetLang || 'zh').slice(0, 2);
        // 界面语言是中文不代表内容也是中文：YouTube、X 这类站点会把 UI 本地化，
        // 正文仍是英/韩/日文。抽样看正文，外文占比够高才跳过「页面已是目标语言」的判断。
        if (lang.indexOf(base) === 0) {
          if (base === 'zh' && pageHasForeignContent()) { start(true); return; }
          if (base !== 'zh') return;
          // 正文可能还没渲染出来（YouTube 这类先出界面、后出内容），稍后再看两眼
          if (tries++ < 3) { setTimeout(run, 900); return; }
          return;
        }
        start(true);
      };
      // 不等 load：BBC、The Verge 这类门户的广告/统计脚本会把 load 拖到几十秒，
      // 旧逻辑要等 load 完才开翻，用户看到的就是「半天不动」。DOM 就绪就先翻，
      // 后续内容交给 MutationObserver 和看门狗补。
      let kicked = false;
      const kick = () => {
        if (kicked) return;
        kicked = true;
        setTimeout(run, 300);
      };
      if (document.readyState !== 'loading') kick();
      else {
        document.addEventListener('DOMContentLoaded', kick, { once: true });
        setTimeout(run, 2500); // DOMContentLoaded 被长任务拖住时的兜底
      }
    }
  });
})();
