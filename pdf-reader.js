/* 沉浸式双语翻译 —— PDF 双语阅读器
 *
 * 设计目标：
 * 1. 左页原文、右页译文；右页以 PDF 原页为底图，不重排页面；
 * 2. 按 PDF 的文字坐标和版面关系聚合段落，不按换行符硬切句子；
 * 3. 当前页翻译完成后，后台预取下一页；
 * 4. 图表、图片原样保留；能提取到文字层的图内标签按原坐标覆盖为译文。
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const DEFAULTS = {
    provider: 'auto',
    targetLang: 'zh-CN',
    autoTranslate: false,
    displayMode: 'bilingual',
    llmBaseUrl: 'https://api.deepseek.com',
    llmModel: 'deepseek-flash',
    llmApiKey: '',
    customGlossary: [],
    fontScale: 1
  };

  const BATCH_SIZE = 18;
  const PAGE_PREFETCH_DELAY = 260;

  const hasChrome = typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;

  if (typeof pdfjsLib === 'undefined') {
    document.body.innerHTML = '<div style="padding:40px;font:16px/1.8 sans-serif">pdf.js 没有加载成功，请重新安装扩展或检查 pdfjs/pdf.min.js 是否存在。</div>';
    return;
  }

  pdfjsLib.GlobalWorkerOptions.workerSrc = hasChrome
    ? chrome.runtime.getURL('pdfjs/pdf.worker.min.js')
    : 'pdfjs/pdf.worker.min.js';

  /* ------------------------------------------------------------------ *
   * DOM
   * ------------------------------------------------------------------ */
  const el = {
    fileInput: $('fileInput'),
    emptyFileInput: $('emptyFileInput'),
    fileMeta: $('fileMeta'),
    targetLang: $('targetLang'),
    btnSettings: $('btnSettings'),
    btnGlossary: $('btnGlossary'),
    btnFontMinus: $('btnFontMinus'),
    btnFontPlus: $('btnFontPlus'),
    fontScaleLabel: $('fontScaleLabel'),
    glossaryModal: $('glossaryModal'),
    glossarySource: $('glossarySource'),
    glossaryTarget: $('glossaryTarget'),
    glossaryAdd: $('glossaryAdd'),
    glossaryClose: $('glossaryClose'),
    glossaryList: $('glossaryList'),
    prevPage: $('prevPage'),
    nextPage: $('nextPage'),
    pageInput: $('pageInput'),
    pageCount: $('pageCount'),
    leftPageNo: $('leftPageNo'),
    rightPageNo: $('rightPageNo'),
    transStatus: $('transStatus'),
    footStatus: $('footStatus'),
    leftCanvas: $('leftCanvas'),
    leftLinks: $('leftLinks'),
    rightCanvas: $('rightCanvas'),
    rightOverlay: $('rightOverlay'),
    leftStack: $('leftStack'),
    rightStack: $('rightStack'),
    reader: $('reader'),
    emptyState: $('emptyState'),
    dropMask: $('dropMask'),
    toast: $('toast')
  };

  const state = {
    pdfDoc: null,
    numPages: 0,
    currentPage: 1,
    pageToken: 0,
    languageEpoch: 0,
    settings: Object.assign({}, DEFAULTS),
    pageData: new Map(),          // pageNo -> layout data
    translated: new Map(),        // pageNo -> Map(blockId -> Chinese)
    pageJobs: new Map(),          // pageNo -> { promise, epoch }
    prefetchTimer: null,
    renderChain: Promise.resolve(),
    toastTimer: null,
    dragDepth: 0,
    loading: false,
    opening: false
  };

  document.body.classList.add('no-pdf');

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */
  function isCjk(ch) {
    return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch);
  }

  function cleanText(s) {
    return String(s == null ? '' : s)
      .replace(/\u0000/g, '')
      .replace(/\u00ad/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function clamp(n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
  }

  function toast(message, ms) {
    clearTimeout(state.toastTimer);
    el.toast.textContent = message;
    el.toast.hidden = false;
    state.toastTimer = setTimeout(() => { el.toast.hidden = true; }, ms || 4200);
  }

  function setTransStatus(text, kind) {
    el.transStatus.textContent = text;
    el.transStatus.className = 'status-chip' + (kind ? ' ' + kind : '');
  }

  function setFoot(text) {
    el.footStatus.textContent = text;
  }

  function setNavDisabled() {
    const has = !!state.pdfDoc && !state.opening;
    el.prevPage.disabled = !has || state.currentPage <= 1;
    el.nextPage.disabled = !has || state.currentPage >= state.numPages;
    el.pageInput.disabled = !has;
  }

  function updateNav() {
    el.pageInput.value = state.currentPage || 1;
    el.pageInput.max = state.numPages || 1;
    el.pageCount.textContent = state.numPages || '--';
    el.leftPageNo.textContent = state.pdfDoc ? `第 ${state.currentPage} 页` : '第 1 页';
    el.rightPageNo.textContent = state.pdfDoc ? `第 ${state.currentPage} 页` : '第 1 页';
    setNavDisabled();
  }

  function updateFileMeta(name) {
    if (!state.pdfDoc) {
      el.fileMeta.textContent = '逐页翻译 · 原文左 / 译文右 · 后台预取下一页';
      return;
    }
    const n = state.numPages;
    el.fileMeta.textContent = `${name || 'PDF 文档'} · 共 ${n} 页 · 逐页翻译`;
  }

  /* ------------------------------------------------------------------ *
   * 设置
   * ------------------------------------------------------------------ */
  function loadSettings() {
    if (!hasChrome || !chrome.storage || !chrome.storage.local) {
      el.targetLang.value = 'zh-CN';
      applyFontScale();
      return;
    }
    chrome.storage.local.get(DEFAULTS, (s) => {
      state.settings = Object.assign({}, DEFAULTS, s || {});
      if (el.targetLang.querySelector(`option[value="${state.settings.targetLang}"]`)) {
        el.targetLang.value = state.settings.targetLang;
      }
      applyFontScale();
    });
  }

  function saveTargetLang() {
    state.settings.targetLang = el.targetLang.value;
    if (hasChrome && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ targetLang: state.settings.targetLang });
    }
  }

  function saveCustomGlossary(list) {
    state.settings.customGlossary = Array.isArray(list) ? list : [];
    if (hasChrome && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ customGlossary: state.settings.customGlossary });
    }
  }

  function currentFontScale() {
    return clamp(Number(state.settings.fontScale) || 1, 1, 2);
  }

  function updateFontScaleUI() {
    if (el.fontScaleLabel) el.fontScaleLabel.textContent = `${Math.round(currentFontScale() * 100)}%`;
  }

  function applyFontScale() {
    const scale = currentFontScale();
    if (el.rightStack) {
      el.rightStack.style.width = `${Math.round(scale * 100)}%`;
      el.rightStack.style.alignSelf = 'flex-end';
    }
    updateFontScaleUI();
  }

  function changeFontScale(delta) {
    state.settings.fontScale = Math.round(clamp(currentFontScale() + delta, 1, 2) * 10) / 10;
    if (hasChrome && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ fontScale: state.settings.fontScale });
    }
    applyFontScale();
  }

  function redrawCurrentPage() {
    const data = state.pageData.get(state.currentPage);
    if (!data) return;
    drawOverlay(data, state.translated.get(state.currentPage), data.renderScale);
  }

  function renderGlossaryList() {
    if (!el.glossaryList) return;
    const list = getCustomGlossary();
    el.glossaryList.replaceChildren();
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'glossary-empty';
      empty.textContent = '还没有自定义修正。';
      el.glossaryList.appendChild(empty);
      return;
    }
    list.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'glossary-item';
      const source = document.createElement('span');
      source.className = 'glossary-source';
      source.textContent = cleanText(item && item.source);
      const arrow = document.createElement('span');
      arrow.className = 'glossary-arrow';
      arrow.textContent = '→';
      const target = document.createElement('span');
      target.className = 'glossary-target';
      target.textContent = cleanText(item && item.target);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'glossary-remove';
      remove.textContent = '删除';
      remove.title = '删除这条修正';
      remove.addEventListener('click', () => {
        const next = getCustomGlossary().filter((_, i) => i !== index);
        saveCustomGlossary(next);
        renderGlossaryList();
        redrawCurrentPage();
        toast('已删除修正，当前页已重绘');
      });
      row.append(source, arrow, target, remove);
      el.glossaryList.appendChild(row);
    });
  }

  function openGlossaryModal(preset) {
    if (!el.glossaryModal) return;
    renderGlossaryList();
    el.glossaryModal.hidden = false;
    const hasPreset = preset && preset.source;
    if (el.glossarySource) {
      el.glossarySource.value = hasPreset ? cleanText(preset.source) : '';
      el.glossarySource.focus();
    }
    if (el.glossaryTarget) {
      el.glossaryTarget.value = hasPreset ? cleanText(preset.target) : '';
    }
  }

  function openGlossaryForBlock(block) {
    if (!block) return;
    const transMap = state.translated.get(state.currentPage);
    const current = transMap && transMap.get(block.id);
    if (!current) {
      toast('这一段还没有译文，翻译完成后再点击修正');
      return;
    }
    openGlossaryModal({ source: block.text, target: current });
    toast('已带入原文和当前译文，可直接修改');
  }

  function hitTestTranslatedBlock(data, clientX, clientY) {
    if (!data || !data.renderScale || !el.rightOverlay) return null;
    const rect = el.rightOverlay.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const scaleX = el.rightOverlay.width / rect.width;
    const scaleY = el.rightOverlay.height / rect.height;
    const px = (clientX - rect.left) * scaleX / data.renderScale;
    const py = (clientY - rect.top) * scaleY / data.renderScale;
    const map = state.translated.get(data.pageNo);
    let best = null;
    for (const block of data.blocks) {
      if (!block || block.skip) continue;
      const tr = map && map.get(block.id);
      if (!tr) continue;
      let left = block.left;
      let right = block.left + block.width;
      if (block.tableCell && Number.isFinite(block.tableCellLeft) && Number.isFinite(block.tableCellRight)) {
        left = block.tableCellLeft;
        right = block.tableCellRight;
      } else if (block.tableCell && Number.isFinite(block.tableCellCenter) &&
          Number.isFinite(block.tableCellWidth) && block.tableCellWidth > 0) {
        left = block.tableCellCenter - block.tableCellWidth / 2;
        right = block.tableCellCenter + block.tableCellWidth / 2;
      }
      const top = block.top;
      const bottom = block.top + Math.max(block.height, block.font * 1.15);
      if (px >= left && px <= right && py >= top && py <= bottom) {
        const area = Math.max(1, (right - left) * (bottom - top));
        if (!best || area < best.area) best = { block, area };
      }
    }
    return best && best.block;
  }

  function addGlossaryEntry() {
    const source = cleanText(el.glossarySource && el.glossarySource.value);
    const target = cleanText(el.glossaryTarget && el.glossaryTarget.value);
    if (!source) {
      toast('请填写要修正的原文，例如 0h');
      if (el.glossarySource) el.glossarySource.focus();
      return;
    }
    if (!target) {
      toast('请填写修正后的译文');
      if (el.glossaryTarget) el.glossaryTarget.focus();
      return;
    }
    const list = getCustomGlossary().slice();
    const index = list.findIndex((x) => cleanText(x && x.source).toLowerCase() === source.toLowerCase());
    const entry = { source, target };
    if (index >= 0) list[index] = entry;
    else list.push(entry);
    saveCustomGlossary(list);
    renderGlossaryList();
    redrawCurrentPage();
    el.glossarySource.value = '';
    el.glossaryTarget.value = '';
    el.glossarySource.focus();
    toast(index >= 0 ? '已更新修正，当前页已重绘' : '已添加修正，当前页已重绘');
  }

  /* ------------------------------------------------------------------ *
   * 翻译接口：复用扩展 background 的 translate 协议
   * ------------------------------------------------------------------ */

  // 纯技术标识在短标签里很容易被机翻误译（BOR 硼酸、PUC 公用事业委员会、port 港口…）：
  // 先把词形像寄存器/信号名的 token 换成占位符，翻完再原样还原。
  // TI 文档里的 0h / 1FFh 是十六进制，不是“0 小时”，必须连同 h 一起保护。
  function protectTechnicalTerms(text) {
    const tokens = [];
    let protectedText = String(text || '');
    const techRe = /\b(?:0x[0-9A-Fa-f]+|0[0-9A-Fa-f]*[hH]|[A-Z][A-Z0-9_]{1,}|[A-Za-z]+[A-Z][A-Za-z0-9_]*|[A-Z][A-Z0-9_]{1,}[a-z])\b/g;

    protectedText = protectedText.replace(techRe, (m) => {
      // 单字母 A / I 是普通英文，不保护
      if (m.length < 2) return m;
      // 0h 是十六进制字面量，单独保留；其余按原逻辑保护技术 token
      if (/^0[0-9A-F]*h$/i.test(m)) {
        const token = `ZQXK${tokens.length}ZQXK`;
        tokens.push(m);
        return token;
      }
      // 纯数字开头的 0x 十六进制也原样保留
      if (/^0x[0-9A-F]+$/i.test(m)) {
        const token = `ZQXK${tokens.length}ZQXK`;
        tokens.push(m);
        return token;
      }
      if (m.length < 2) return m;
      const token = `ZQXK${tokens.length}ZQXK`;
      tokens.push(m);
      return token;
    });

    return {
      text: protectedText,
      restore: (tr) => {
        let out = String(tr || '');
        for (let i = 0; i < tokens.length; i++) {
          out = out.split(`ZQXK${i}ZQXK`).join(tokens[i]);
        }
        return out;
      }
    };
  }

  const MANUAL_LABEL_TRANSLATIONS = {
    'BOR shadow': 'BOR 影子',
    'brownout circuit': '掉电电路',
    'Bit': '位',
    'Bit Name': '位名称',
    'Bit Description': '位描述',
    'Register': '寄存器',
    'Parameter': '参数',
    'Description': '描述',
    'Relevant Registers for Watchdog': '看门狗相关寄存器',
    'Relevant Registers for Voltage Measurement': '电压测量相关寄存器',
    'from port': '从端口',
    'from port wakeup logic': '从端口唤醒逻辑',
    'clr': '清除',
    'PUC Logic': 'PUC 逻辑',
    'PUCs': 'PUC',
    'Module PUCs': '模块 PUC',
    'Delay': '延迟',
    'Watchdog Timer': '看门狗定时器',
    'wakeup logic': '唤醒逻辑'
  };

  function getCustomGlossary() {
    const list = state.settings && state.settings.customGlossary;
    return Array.isArray(list) ? list : [];
  }

  function findCustomTranslation(source) {
    const src = cleanText(source);
    if (!src) return null;
    const item = getCustomGlossary().find((x) => {
      const key = cleanText(x && x.source);
      return key && (key === src || (key.length > 1 && key.toLowerCase() === src.toLowerCase()));
    });
    const target = item && cleanText(item.target);
    return target || null;
  }

  function fixTranslation(source, translation) {
    const src = cleanText(source);
    const tr = String(translation || '').trim();
    if (!src) return tr;
    // 用户自己的修正优先于内置术语；这样像 0h 这种被机翻成“0小时”的词
    // 可以在界面里直接改成 0h / 0x0，而不用等下一次版本更新。
    const custom = findCustomTranslation(src);
    if (custom) return custom;
    if (state.settings.targetLang !== 'zh-CN') return tr;
    if (MANUAL_LABEL_TRANSLATIONS[src]) return MANUAL_LABEL_TRANSLATIONS[src];

    // 表里的 000/001/010... 是取值的二进制编码，后面的 every / every 2nd
    // 是同一个字段的枚举说明。机翻单独处理这些短行时容易把 5th 译成
    // “五日一次”；这里按编码行统一成“每 / 每N次”，同时保留原编码。
    const enumLine = src.match(/^([0-9]{2,4}):\s*every(?:\s+([0-9]+)(?:st|nd|rd|th))?\s*$/i);
    if (enumLine) {
      return `${enumLine[1]}: ${enumLine[2] ? `每${Number(enumLine[2])}次` : '每'}`;
    }

    let out = tr;
    // 兜底修正短标签中常见的机翻歧义
    out = out.replace(/硼酸阴影/g, 'BOR 影子')
      .replace(/硼酸/g, 'BOR')
      .replace(/从港口/g, '从端口')
      .replace(/清除率/g, '清除')
      .replace(/公用事业委员会/g, 'PUC')
      .replace(/^NOTE\s*[：:]\s*/i, '注意：')
      .replace(/^Notes?\s*[：:]\s*/i, '注：');
    // PDF 图注/表注编号后的中文句号改回英文编号习惯
    if (/^(Figure|Table)\b/i.test(src)) {
      out = out.replace(/^(图|表)\s*(\d+(?:-\d+)?)。\s*/i, '$1 $2. ');
    }
    return out;
  }

  function sendTranslate(texts) {
    if (!texts || !texts.length) return Promise.resolve({ ok: true, translations: [] });
    if (!hasChrome) {
      return Promise.resolve({ ok: false, error: '请在扩展中打开本页面（chrome-extension://…/pdf-reader.html）' });
    }

    const protectedItems = texts.map((t) => protectTechnicalTerms(t));
    const payload = protectedItems.map((p) => p.text);

    return sendTranslateRaw(payload).then((res) => {
      if (res && res.ok && Array.isArray(res.translations)) {
        res.translations = res.translations.map((tr, i) => {
          const restore = protectedItems[i] ? protectedItems[i].restore : (x) => x;
          return restore(tr);
        });
      }
      return res;
    });
  }

  function sendTranslateRaw(texts) {
    if (!texts || !texts.length) return Promise.resolve({ ok: true, translations: [] });
    if (!hasChrome) {
      return Promise.resolve({ ok: false, error: '请在扩展中打开本页面（chrome-extension://…/pdf-reader.html）' });
    }

    return new Promise((resolve) => {
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        resolve({ ok: false, error: '翻译接口超时（60 秒）' });
      }, 60000);

      try {
        chrome.runtime.sendMessage(
          { type: 'translate', texts, targetLang: state.settings.targetLang || 'zh-CN' },
          (res) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message || '扩展消息通道失败' });
              return;
            }
            resolve(res || { ok: false, error: '翻译接口没有返回结果' });
          }
        );
      } catch (e) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ ok: false, error: (e && e.message) || String(e) });
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * PDF 加载
   * ------------------------------------------------------------------ */
  function clearPdfState() {
    state.pageData.clear();
    state.translated.clear();
    state.pageJobs.clear();
    clearPageLinks();
    clearTimeout(state.prefetchTimer);
  }

  async function openPdfTask(task, name) {
    state.loading = true;
    state.opening = true;
    setTransStatus('正在打开 PDF…', 'busy');
    setFoot('正在解析 PDF 结构…');
    try {
      if (state.pdfDoc) {
        try { await state.pdfDoc.destroy(); } catch (e) { /* ignore */ }
      }
      state.pdfDoc = null;
      clearPdfState();

      const doc = await task.promise;
      state.pdfDoc = doc;
      state.numPages = doc.numPages || 0;
      state.currentPage = 1;
      state.loading = false;

      document.body.classList.remove('no-pdf');
      document.body.classList.add('has-pdf');
      el.emptyState.setAttribute('aria-hidden', 'true');
      updateFileMeta(name);
      updateNav();
      setFoot('第 1 页加载中…');
      setTransStatus('正在准备第 1 页…', 'busy');

      await goToPage(1, { force: true, fromLoad: true });
      state.opening = false;
      updateNav();
    } catch (e) {
      state.loading = false;
      state.opening = false;
      state.pdfDoc = null;
      setTransStatus('打开失败', 'err');
      setFoot('可以重新选择 PDF 文件');
      toast('打开 PDF 失败：' + ((e && e.message) || e), 6500);
      el.emptyState.removeAttribute('aria-hidden');
      document.body.classList.add('no-pdf');
      document.body.classList.remove('has-pdf');
      updateFileMeta('');
      updateNav();
    }
  }

  async function loadFile(file) {
    if (!file) return;
    if (!/\.pdf$/i.test(file.name || '') && file.type !== 'application/pdf') {
      toast('请选择 PDF 文件');
      return;
    }
    if (state.loading) return;
    let data;
    try {
      data = new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      toast('读取本地 PDF 失败：' + ((e && e.message) || e), 6000);
      return;
    }
    if (!data.byteLength) {
      toast('这个 PDF 文件是空的');
      return;
    }

    const task = pdfjsLib.getDocument({
      data,
      isEvalSupported: false,
      // pdf.js 的字体/字符映射资源不在扩展内时，标准字体仍能回退渲染
      useSystemFonts: true
    });
    openPdfTask(task, file.name || 'PDF 文档');
  }

  async function loadUrl(url, name) {
    if (!url) return;
    if (/^file:/i.test(url)) {
      toast('浏览器不允许扩展页面直接读取 file:// 路径。请点“打开 PDF”选择本地文件。', 7000);
      return;
    }
    if (!/^https?:\/\//i.test(url) && !/^blob:/i.test(url) && !/^data:/i.test(url)) {
      toast('PDF 地址需要是 http(s)、blob 或 data URL');
      return;
    }
    if (state.loading) return;
    const task = pdfjsLib.getDocument({
      url,
      isEvalSupported: false,
      useSystemFonts: true
    });
    openPdfTask(task, name || (() => {
      try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || 'PDF 文档'); }
      catch (e) { return 'PDF 文档'; }
    })());
  }

  /* ------------------------------------------------------------------ *
   * 文本坐标 → 行 / 段落
   * ------------------------------------------------------------------ */

  function estimateWidth(text, font) {
    let w = 0;
    for (const ch of Array.from(text || '')) {
      if (isCjk(ch)) w += font * 1.0;
      else if (/\s/.test(ch)) w += font * 0.28;
      else if (/[ilI1.,;:!'"|]/.test(ch)) w += font * 0.32;
      else if (/[MW@#%&]/.test(ch)) w += font * 0.88;
      else w += font * 0.56;
    }
    return w;
  }

  function makeItems(textContent, viewport) {
    const items = [];
    const source = (textContent && textContent.items) || [];
    let index = 0;

    for (const raw of source) {
      if (!raw || typeof raw.str !== 'string' || !raw.str.trim()) continue;
      const tr = raw.transform || [1, 0, 0, 1, 0, 0];
      const tx = tr[4];
      const ty = tr[5];
      let vx = tx;
      let vy = ty;
      try {
        const pt = viewport.convertToViewportPoint(tx, ty);
        vx = pt[0];
        vy = pt[1];
      } catch (e) { /* 非标准页面，退回 PDF 坐标 */ }

      const font = Math.max(1, Math.abs(tr[0]) || raw.height || 10);
      const h = Math.max(1, raw.height || font);
      const width = Math.max(0, raw.width || estimateWidth(raw.str, font));

      items.push({
        index: index++,
        str: raw.str.replace(/\u0000/g, ''),
        x: vx,
        y: vy,
        right: vx + width,
        top: vy - h * 0.92,
        bottom: vy + h * 0.18,
        font,
        h,
        width
      });
    }
    return items;
  }

  function joinLineItems(items) {
    const list = items.slice().sort((a, b) => a.x - b.x);
    let text = '';
    let prev = null;
    for (const it of list) {
      const s = it.str;
      if (!s) continue;
      if (!text) {
        text = s;
      } else {
        const gap = it.x - (prev ? prev.right : it.x);
        const needSpace = gap > Math.max(1.2, Math.min(it.h, prev ? prev.h : it.h) * 0.16);
        const noSpaceBefore = /^[.,;:!?%)\]}>]/.test(s);
        const noSpaceAfter = /[\s\-/(\[{<]$/.test(text);
        if (needSpace && !noSpaceBefore && !noSpaceAfter) text += ' ';
        text += s;
      }
      prev = it;
    }
    return text.replace(/\s+/g, ' ').trim();
  }

  // PDF 里表格单元格经常是“同一基线、多个短文字块、块间有明显空隙”。
  // 如果先把它们合并成一行，后面就无法按列对齐；这里先在原始 item 上
  // 标记表格行，让 groupLines 保留单元格之间的列间隙。
  function markTableItems(items) {
    const rows = [];
    for (const item of items) {
      if (!item.str || !item.str.trim()) continue;
      let row = null;
      for (const r of rows) {
        if (Math.abs(r.y - item.y) <= Math.max(2.2, item.font * 0.45)) {
          row = r;
          break;
        }
      }
      if (!row) {
        row = { y: item.y, items: [] };
        rows.push(row);
      }
      row.items.push(item);
    }

    const headerPairs = new Set([
      'bit|description',
      'bit|bit description',
      'bit|bit name',
      'register|description',
      'parameter|description',
      'symbol|description'
    ]);

    for (const row of rows) {
      const sorted = row.items.slice().sort((a, b) => a.x - b.x);
      if (sorted.length >= 3) {
        const gaps = [];
        for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i].x - sorted[i - 1].right);
        const threshold = Math.max(5.5, Math.min(...sorted.map((x) => x.font)) * 0.85);
        const bigGaps = gaps.filter((g) => g >= threshold).length;
        const avgLen = sorted.reduce((n, x) => n + String(x.str).trim().length, 0) / sorted.length;
        if (avgLen <= 70 && bigGaps >= Math.min(2, sorted.length - 1)) {
          sorted.forEach((x) => { x.tableItem = true; });
        }
      } else if (sorted.length === 2) {
        const gap = sorted[1].x - sorted[0].right;
        if (gap < 24) continue;
        const pair = `${cleanText(sorted[0].str).toLowerCase()}|${cleanText(sorted[1].str).toLowerCase()}`;
        if (headerPairs.has(pair)) sorted.forEach((x) => { x.tableItem = true; });
      }
    }
  }

  // 表格里的多列文字如果按普通段落合并，表头会和单元格正文粘在一起，
  // 译文就会从表头位置开始向下挤，造成整张表错位。这里先找出“同一行、
  // 至少三列、列间有明显空隙”的表头/数据行，再把同一列中靠近这些行的
  // 文字标记为单元格行，后面逐行翻译、逐行按列中心覆盖。
  function markTableLines(lines, pageWidth) {
    const groups = [];
    for (const line of lines) {
      let group = null;
      for (const g of groups) {
        if (Math.abs(g.baseline - line.baseline) <= Math.max(2.2, line.font * 0.45)) {
          group = g;
          break;
        }
      }
      if (!group) {
        group = { baseline: line.baseline, lines: [] };
        groups.push(group);
      }
      group.lines.push(line);
    }

    const tableGroups = [];
    const headerPairs = new Set([
      'bit|description',
      'bit|bit description',
      'bit|bit name',
      'register|description',
      'parameter|description',
      'symbol|description'
    ]);

    // 一行的列中心：取每个文字块的中心。表头数字/短标签通常正好在单元格
    // 中心；表头下方标签较短，用表头这一行的中心作为整列锚点。
    function buildCols(sorted, pageWidth) {
      const pageRight = Math.max(0, Number(pageWidth) - 54);
      return sorted.map((l, idx) => {
        const x = l.left;
        const gapNext = idx < sorted.length - 1 ? Math.max(8, sorted[idx + 1].left - x) : null;
        const gapPrev = idx > 0 ? Math.max(8, x - sorted[idx - 1].left) : null;
        return {
          col: idx,
          x,
          center: x + (gapNext || gapPrev || Math.max(24, l.width)) / 2,
          gapNext,
          gapPrev,
          pageRight
        };
      });
    }

    function markRow(sorted) {
      sorted.forEach((l, idx) => {
        l.tableRow = true;
        l.tableCell = true;
        l.tableCol = idx;
      });
    }

    for (const g of groups) {
      const sorted = g.lines.slice().sort((a, b) => a.left - b.left);
      if (sorted.length >= 3) {
        let separated = true;
        for (let i = 1; i < sorted.length; i++) {
          const gap = sorted[i].left - sorted[i - 1].right;
          if (gap < Math.max(6.5, Math.min(sorted[i].font, sorted[i - 1].font) * 0.85)) {
            separated = false;
            break;
          }
        }
        if (!separated) continue;
        const avgLen = g.lines.reduce((n, l) => n + l.text.length, 0) / g.lines.length;
        if (avgLen > 70) continue;
        markRow(sorted);
        tableGroups.push({
          baseline: g.baseline,
          lines: sorted,
          cols: buildCols(sorted, pageWidth),
          avgLen
        });
        continue;
      }

      // 两列表格（例如 Bit / Description）没有第三列，单靠“三列同行”
      // 识别不到；用已知表头词组做补充识别，避免表头和第一行正文粘在一起。
      if (sorted.length === 2) {
        const gap = sorted[1].left - sorted[0].right;
        if (gap < Math.max(24, Math.max(sorted[0].font, sorted[1].font) * 2.2)) continue;
        const pair = `${cleanText(sorted[0].text).toLowerCase()}|${cleanText(sorted[1].text).toLowerCase()}`;
        if (!headerPairs.has(pair)) continue;
        markRow(sorted);
        tableGroups.push({
          baseline: g.baseline,
          lines: sorted,
          cols: buildCols(sorted, pageWidth),
          avgLen: g.lines.reduce((n, l) => n + l.text.length, 0) / g.lines.length
        });
      }
    }

    // 数据行通常比表头长，优先沿用同一张表里“平均文字最短”的同列数表头
    // 作为列锚点。这样 TECXFLTLVS6 会居中在 14 下面，而不是按文字左边缘绘制。
    let clusterId = -1;
    let prevBaseline = -Infinity;
    let clusterStart = true;
    const headerWords = new Set([
      'bit', 'bit name', 'bit description', 'field', 'type', 'reset',
      'description', 'symbol', 'parameter', 'register', 'value', 'name',
      'address', 'offset', 'bits', 'default',
      '位', '位名称', '位描述', '字段', '类型', '重置', '描述', '寄存器',
      '名称', '值', '地址', '偏移', '默认'
    ]);
    for (const group of tableGroups) {
      if (group.baseline - prevBaseline > 120) {
        clusterId++;
        clusterStart = true;
      }
      group.clusterId = clusterId;
      // cluster 的第一行不一定是表头：第 125 页的数据行与表头之间空白
      // 超过 120pt，会被切成新 cluster；如果直接当表头，会把说明列
      // 拆成 36pt 的假列。只有真正含 Bit/Field/Description 等表头词
      // 的行才作为列锚点。
      const isHeaderText = group.lines.some((l) =>
        headerWords.has(cleanText(l.text).toLowerCase())
      );
      group.isHeader = clusterStart && isHeaderText;
      clusterStart = false;
      prevBaseline = group.baseline;
    }

    const applyCellBox = (line, c) => {
      const pageRight = Math.max(0, Number(pageWidth) - 54);
      const leftAligned = Math.abs(line.left - c.x) <= 3.5;
      let left;
      let right;
      let align;
      if (leftAligned) {
        // 左对齐列：列首就是原文字的左边界，右边界取到下一列列首；
        // 最后一列取页面右边距，避免只按表头文字宽度把说明列算得过窄。
        align = 'left';
        left = Math.min(c.x, line.left);
        right = c.gapNext ? (c.x + c.gapNext) : Math.max(line.right + 8, pageRight);
      } else {
        // 数字/寄存器名等居中列：按原文字中心放在列宽中央。
        align = 'center';
        const width = c.gapNext || c.gapPrev || Math.max(24, line.width);
        const center = line.left + line.width / 2;
        left = center - width / 2;
        right = left + width;
      }
      line.tableAlign = align;
      line.tableCellLeft = Math.max(0, left);
      line.tableCellRight = Math.min(Number(pageWidth) || pageRight + 54, right);
      line.tableCellWidth = Math.max(8, line.tableCellRight - line.tableCellLeft);
      line.tableCellCenter = (line.tableCellLeft + line.tableCellRight) / 2;
    };

    // 数据行通常比表头长，优先沿用上方“平均文字最短”的同列数表头作为
    // 列锚点。这样 TECXFLTLVS6 会居中在 14 下面，而不是按文字左边缘绘制。
    for (let i = 0; i < tableGroups.length; i++) {
      const group = tableGroups[i];
      group.rowId = i;
      let anchor = null;
      let bestLen = Infinity;
      let bestCols = -1;
      if (!group.isHeader) {
        // 优先用“同一张表上方最近的一组表头”作为列锚点，不受行距造成的
        // cluster 切分影响；否则像第 125 页这种行间空白较大的表，数据行
        // 会被自身多出来的一小段文字撑成假列，说明列只剩几十 pt 宽。
        for (let j = 0; j < i; j++) {
          const prev = tableGroups[j];
          if (!prev.isHeader) continue;
          if (prev.baseline >= group.baseline) continue;
          if (group.baseline - prev.baseline > 520) continue;
          anchor = prev;
          bestCols = prev.cols.length;
          bestLen = prev.avgLen;
        }
      }
      if (!anchor) {
        for (let j = 0; j < i; j++) {
          const prev = tableGroups[j];
          if (prev.clusterId !== group.clusterId) continue;
          if (group.baseline - prev.baseline > 520) continue;
          if (prev.isHeader) {
            anchor = prev;
            bestCols = prev.cols.length;
            bestLen = prev.avgLen;
            break;
          }
          if (prev.cols.length > group.cols.length) continue;
          if (prev.avgLen + 0.5 >= group.avgLen) continue;
          if (prev.cols.length > bestCols ||
              (prev.cols.length === bestCols && prev.avgLen < bestLen)) {
            bestCols = prev.cols.length;
            bestLen = prev.avgLen;
            anchor = prev;
          }
        }
      }
      if (anchor) group.cols = anchor.cols;
      group.lines.forEach((l) => {
        const originalCol = l.tableCol;
        l.tableRowId = group.rowId;
        l.tableHeader = !!group.isHeader;
        const colIndex = Math.min(originalCol, group.cols.length - 1);
        l.tableCol = colIndex;
        const c = group.cols[colIndex];
        if (!c) return;
        if (originalCol > colIndex) {
          // 同一说明格被 PDF 拆成多段时，多出来的列仍属于最后一列；
          // 保留原始缩进并按整格宽度绘制，避免被“下一列”挤成细条。
          l.tableAlign = 'left';
          l.tableCellLeft = l.left;
          l.tableCellRight = Math.max(l.right + 8, c.pageRight);
          l.tableCellWidth = Math.max(8, l.tableCellRight - l.tableCellLeft);
          l.tableCellCenter = (l.tableCellLeft + l.tableCellRight) / 2;
        } else {
          applyCellBox(l, c);
        }
      });
    }

    // 单元格正文（含表头下方跨多行的说明）通常没有“同一行的相邻列”，
    // 用该行上方最近的表格行列坐标补标记；距离限制避免把表格下方正文误判成表格。
    for (const line of lines) {
      if (line.tableCell) continue;
      let chosen = null;
      let match = null;
      for (const g of tableGroups) {
        if (g.baseline > line.baseline + 1) break;
        if (line.baseline - g.baseline > 260) continue;
        const m = g.cols.find((c) => Math.abs(c.x - line.left) <= 3.5);
        if (m) {
          chosen = g;
          match = m;
        }
      }
      if (!chosen || !match) continue;
      // 如果一行从某列列首开始，却一直写到这一列的右边界之外，它通常是
      // 表格下方的普通正文（例如第 190 页代码示例后的说明段），不是该列
      // 单元格的续行。不能只凭“左边界相同”就把它压进第一列的窄格里。
      const cellRight = match.gapNext ? match.x + match.gapNext : match.pageRight;
      if (line.width > 0 && line.right > cellRight + 4) continue;
      line.tableCell = true;
      line.tableRowId = chosen.rowId;
      line.tableHeader = !!chosen.isHeader && Math.abs(line.baseline - chosen.baseline) <= 6;
      line.tableCol = match.col;
      applyCellBox(line, match);
    }

    // 一个单元格内可能有多行说明，但不同行也可能挨得很近。这里按“同一列、
    // 垂直间距很小、且中间没有新行首”的规则合并单元格；这样说明列能按整格
    // 重新排版，又不会把上下两行的说明粘成一大块。
    const colLast = new Map();
    const rowAnchors = lines
      .filter((l) => l.tableCell && l.tableCol === 0)
      .map((l) => l.top)
      .sort((a, b) => a - b);
    let nextCellGroup = 0;
    for (const line of lines) {
      if (!line.tableCell) continue;
      const prev = colLast.get(line.tableCol);
      let groupId = nextCellGroup++;
      if (prev && line.top - prev.last.top <= 14) {
        const anchorBetween = rowAnchors.some((y) =>
          y > prev.last.bottom - 0.5 && y <= line.top + 0.5
        );
        // 表头不能和正文说明粘在一起；同一列上两条“整行”文字
        // 也一定属于不同表格行，不能合并。
        const headerBreak = prev.last.tableHeader && !line.tableHeader;
        const rowBreak = prev.last.tableRow && line.tableRow;
        // 说明格里的子条目（0b = / 1b = / 000: / 2 to 127: 等）必须
        // 单独成段，不能和前一行拼成一句；否则译文会把原本分行的
        // 取值说明连成“000: 禁用 001: 每… 010: 每2次”一整段。
        const subEntryBreak = /^(?:[0-9a-f]+(?::[0-9a-f]+)?\s*[:=]|[0-9]+\s*(?:to|~|-)\s*[0-9]+\s*[:=]?|[01]b\s*=|0x[0-9a-f]+)/i
          .test(cleanText(line.text));
        // 一个说明格可能很长；按最多 3 行一组重新排版，既保留可读字号，
        // 又不会把整张长表压成一大段、溢出到相邻行。
        if (!anchorBetween && !headerBreak && !rowBreak && !subEntryBreak && prev.count < 3) {
          groupId = prev.groupId;
        }
      }
      line.tableCellGroup = groupId;
      colLast.set(line.tableCol, {
        groupId,
        last: line,
        count: prev && groupId === prev.groupId ? prev.count + 1 : 1
      });
    }
  }

  function groupLines(items, pageWidth) {
    markTableItems(items);
    const sorted = items.slice().sort((a, b) => (a.top - b.top) || (a.x - b.x));
    const lines = [];

    for (const item of sorted) {
      let line = null;

      for (let i = lines.length - 1; i >= 0 && i >= lines.length - 8; i--) {
        const cand = lines[i];
        const dy = Math.abs(item.y - cand.baseline);
        const refH = Math.max(cand.font, item.font);
        const minGap = Math.max(9, refH * 2.8);

        if (dy <= Math.max(2.2, refH * 0.45)) {
          // 同一行：太远的两个标签不能被拼成一行（例如图里的 Delay / BOR）。
          // 但表格单元格必须保留列间隙，不能为了“整行”把单元格并成一段。
          if (item.tableItem && cand.tableItem &&
              item.x - cand.right > Math.max(6, refH * 0.95)) {
            continue;
          }
          if (item.x - cand.right <= minGap && item.right >= cand.left - minGap) {
            line = cand;
            break;
          }
          continue;
        }

        // 上标/下标：字更小、横向落在主行内、纵向距离不超过约两个字号。
        // 长正文不能因为字号小就被当成上标，否则标题会和下一段正文粘在一起。
        if (item.h < cand.font * 0.82 && dy <= cand.font * 1.25 &&
            item.str.trim().length <= 8 && item.width <= cand.font * 3 &&
            item.x >= cand.left - 2 && item.x <= cand.right + 2) {
          line = cand;
          break;
        }
      }

      if (!line) {
        line = {
          items: [],
          text: '',
          left: item.x,
          right: item.right,
          top: item.top,
          bottom: item.bottom,
          baseline: item.y,
          font: item.font,
          height: item.h,
          tableItem: !!item.tableItem
        };
        lines.push(line);
      }

      line.items.push(item);
      line.tableItem = !!line.tableItem || !!item.tableItem;
      line.left = Math.min(line.left, item.x);
      line.right = Math.max(line.right, item.right);
      line.top = Math.min(line.top, item.top);
      line.bottom = Math.max(line.bottom, item.bottom);
      line.font = Math.max(line.font, item.font);
      line.height = Math.max(line.bottom - line.top, line.font * 1.05);
      line.text = joinLineItems(line.items);
    }

    const result = lines
      .map((l) => {
        l.text = cleanText(joinLineItems(l.items));
        l.width = Math.max(0, l.right - l.left);
        l.bullet = /^[•·▪◦‣\-–—]\s*/.test(l.text);
        l.heading = l.font >= 10.4 && l.text.length <= 90 && !/[.!?…]$/.test(l.text);
        l.caption = /^(Figure|Table|NOTE|Note|Example|CAUTION|WARNING)\b/i.test(l.text);
        l.labelish = l.font < 9.2 && l.text.length <= 110 && !isCompleteSentence(l.text);
        l.boilerplate = isBoilerplate(l.text, l.top);
        return l;
      })
      .filter((l) => l.text && l.width > 2)
      .sort((a, b) => (a.top - b.top) || (a.left - b.left));
    markTableLines(result, pageWidth);
    return result;
  }

  function isBoilerplate(text, top) {
    const t = text.trim();
    if (/^www\.ti\.com$/i.test(t)) return true;
    if (/^SLAU\d+/i.test(t)) return true;
    if (/^Submit Documentation Feedback$/i.test(t)) return true;
    if (/^Copyright ©/i.test(t)) return true;
    if (/^All rights reserved/i.test(t)) return true;
    if (/^\d{1,4}$/.test(t)) return true;
    if (top < 40 && /^[\d\s]+$/.test(t)) return true;
    return false;
  }

  function joinBlockText(lines) {
    let text = '';
    for (const line of lines) {
      let t = cleanText(line.text);
      if (!t) continue;
      if (!text) {
        text = t;
      } else if (/[‐-]$/.test(text) && /^[a-z]/.test(t)) {
        text = text.replace(/[‐-]$/, '') + t;
      } else {
        text += ' ' + t;
      }
    }
    return cleanText(text);
  }

  function isCompleteSentence(text) {
    return /[.!?…](["'”’)\]]*)$/.test(cleanText(text));
  }

  function splitSentences(text) {
    // 先保护缩写、编号、小数、版本号，再按句末标点切分。
    const marks = [];
    let protectedText = String(text || '');
    const protect = (re) => {
      protectedText = protectedText.replace(re, (m) => {
        const token = `\u0001${marks.length}\u0002`;
        marks.push(m);
        return token;
      });
    };
    protect(/\b(?:Mr|Mrs|Ms|Dr|Prof|Fig|Figs|Eq|Eqs|No|Nos|Inc|Ltd|Co|Corp|vs|etc|e\.g|i\.e|U\.S|U\.S\.A|Rev|Sec|Ch|Art|approx|al)\./gi);
    protect(/\b\d+\.\d+\b/g);
    protect(/\b(?:v|V)\d+\.\d+(?:\.\d+)*\b/g);
    protect(/\b\d+\.(?=\s|$)/g);

    const parts = [];
    let start = 0;
    const s = protectedText;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…') continue;

      let j = i + 1;
      while (j < s.length && /["'”’)\]]/.test(s[j])) j++;
      if (j < s.length && !/\s/.test(s[j])) continue;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (j >= s.length) break;

      const next = s[j];
      // 句末标点后接大写/数字/引号/中文，才认为新句子开始；小写通常是缩写或续句
      if (!/[A-Z0-9“”"'‘’\u3400-\u9fff]/.test(next)) continue;
      parts.push(s.slice(start, i + 1));
      start = j;
      i = j - 1;
    }
    if (start < s.length) parts.push(s.slice(start));

    return parts.map((p) => p.replace(/\u0001(\d+)\u0002/g, (_, n) => marks[Number(n)] || '').trim()).filter(Boolean);
  }

  function shouldSkipTranslate(text) {
    const t = cleanText(text);
    if (!t) return true;
    if (t.length < 2) return true;
    if (/^[\d\s.,:;()\-–—/]+$/.test(t)) return true;

    // 纯技术标识（MCLK、PMMRSTIFG、BOR 等）保留原样，避免被机翻成奇怪的中文
    const stripped = t.replace(/\s+[a-z]\b$/i, '').trim();
    if (/^[A-Z][A-Z0-9_./+-]{1,}(?:\s+[A-Z][A-Z0-9_./+-]{1,})*$/.test(stripped)) return true;
    if (/^(?:[A-Z][A-Z0-9_./+-]+|[A-Za-z]+[A-Z][A-Za-z0-9_.+-]*)$/.test(stripped)) return true;

    // 两个及以上技术 token 组成的标签（SYSNMI notRST、SVSHPE SVMHVLRIFG）不送翻译
    const words = stripped.split(/\s+/).filter(Boolean);
    if (words.length >= 2 && words.every((w) =>
      w.length >= 2 && /^(?:[A-Z][A-Z0-9_./+-]+|[A-Za-z]+[A-Z][A-Za-z0-9_.+-]*)$/.test(w)
    )) return true;

    if (/^[A-Z]{2,}[A-Z0-9_.-]*$/.test(t)) return true;
    return false;
  }

  function buildBlocks(lines) {
    const blocks = [];
    const tableBlocks = [];
    const tableCellBlocks = new Map();
    let cur = null;

    const start = (line) => ({
      lines: [line],
      left: line.left,
      right: line.right,
      top: line.top,
      bottom: line.bottom,
      font: line.font,
      bullet: !!line.bullet,
      heading: !!line.heading,
      caption: !!line.caption,
      labelish: !!line.labelish,
      boilerplate: !!line.boilerplate,
      tableCell: !!line.tableCell,
      tableRow: !!line.tableRow,
      tableCol: line.tableCol,
      tableRowId: line.tableRowId,
      tableCellGroup: line.tableCellGroup,
      tableCellCenter: line.tableCellCenter,
      tableCellWidth: line.tableCellWidth,
      tableCellLeft: line.tableCellLeft,
      tableCellRight: line.tableCellRight,
      tableAlign: line.tableAlign,
      kind: 'body',
      text: line.text,
      complete: isCompleteSentence(line.text)
    });

    const add = (block, line) => {
      block.lines.push(line);
      block.left = Math.min(block.left, line.left);
      block.right = Math.max(block.right, line.right);
      block.top = Math.min(block.top, line.top);
      block.bottom = Math.max(block.bottom, line.bottom);
      block.font = Math.max(block.font, line.font);
      block.text = joinBlockText(block.lines);
      block.complete = isCompleteSentence(block.text);
      return block;
    };

    const canJoin = (block, line) => {
      if (!block || !line) return false;
      if (block.boilerplate || line.boilerplate) return false;
      if (block.heading || block.caption || line.heading || line.caption) return false;
      if (line.bullet) return false;

      const gap = line.top - block.bottom;
      const sameIndent = Math.abs(line.left - block.left) <= 4.5;
      const bulletIndent = block.bullet && line.left >= block.left + 7 && line.left <= block.left + 44;

      // 图里的两行短标签（Module / PUCs、from port / wakeup logic）距离很近时合并，
      // 但不能把上下相邻的两条信号名硬并成一段。
      if (block.labelish && line.labelish && Math.abs(line.left - block.left) <= 8 &&
          gap <= Math.max(8, block.font * 1.25) &&
          (block.text.length + line.text.length) <= 42) {
        return true;
      }

      if (block.labelish || line.labelish) return false;
      if (!sameIndent && !bulletIndent) return false;
      // 列表项之后回到左对齐的整段文字，是下一段，不应并进上一条 bullet
      if (block.bullet && !bulletIndent) return false;

      const fontRatio = line.font / Math.max(1, block.font);
      if (fontRatio > 1.28 || fontRatio < 0.72) return false;

      // 完整句子结束后，空行/较大的行距视为新段落；
      // 没有句末标点时放宽行距，避免把跨行的同一句话切成两段。
      const maxGap = block.complete
        ? Math.max(block.font * 1.45, 14)
        : Math.max(block.font * 2.35, 23);
      return gap <= maxGap;
    };

    for (const line of lines) {
      if (line.boilerplate) {
        if (cur) { blocks.push(cur); cur = null; }
        const b = start(line);
        b.kind = 'boilerplate';
        b.skip = true;
        blocks.push(b);
        continue;
      }

      // 表格单元格按“同一单元格”合并成一个块：表头下方的多行说明
      // 只有合成一段，才能按整格宽度和整格高度重新排版，而不是逐行把
      // 中文缩到几个像素。不同列、不同行仍保持独立，避免跨列串行。
      if (line.tableCell) {
        if (cur) { blocks.push(cur); cur = null; }
        const key = line.tableCellGroup == null
          ? `${line.tableRowId == null ? line.top : line.tableRowId}:${line.tableCol}`
          : `g${line.tableCellGroup}:${line.tableCol}`;
        let cell = tableCellBlocks.get(key);
        if (!cell) {
          cell = start(line);
          cell.cellKey = key;
          tableCellBlocks.set(key, cell);
          tableBlocks.push(cell);
        } else {
          add(cell, line);
          if (Number.isFinite(line.tableCellLeft)) {
            cell.tableCellLeft = cell.tableCellLeft == null
              ? line.tableCellLeft : Math.min(cell.tableCellLeft, line.tableCellLeft);
          }
          if (Number.isFinite(line.tableCellRight)) {
            cell.tableCellRight = cell.tableCellRight == null
              ? line.tableCellRight : Math.max(cell.tableCellRight, line.tableCellRight);
          }
          if (Number.isFinite(cell.tableCellLeft) && Number.isFinite(cell.tableCellRight)) {
            cell.tableCellWidth = Math.max(8, cell.tableCellRight - cell.tableCellLeft);
            cell.tableCellCenter = (cell.tableCellLeft + cell.tableCellRight) / 2;
          }
          // 同一格内第一行是左对齐说明时，后续续行仍按左对齐排版。
          if (cell.tableAlign !== 'left') cell.tableAlign = line.tableAlign || cell.tableAlign;
        }
        continue;
      }

      if (!cur) {
        cur = start(line);
        continue;
      }

      if (canJoin(cur, line)) {
        add(cur, line);
      } else {
        blocks.push(cur);
        cur = start(line);
      }
    }
    if (cur) blocks.push(cur);
    blocks.push(...tableBlocks);
    blocks.sort((a, b) => (a.top - b.top) || (a.left - b.left));

    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      b.text = joinBlockText(b.lines);
      const tableHeaderText = /^(?:Bit(?:\s+Name|\s+Description)?|Addr:\s*0x[0-9A-F]+|CR_[A-Z0-9_]+)\b/i;
      const tableHeader = !!b.tableCell && (
        (b.tableRow && Number(b.tableCol) < 2) ||
        tableHeaderText.test(b.text)
      );
      b.kind = b.boilerplate ? 'boilerplate'
        : b.heading ? 'heading'
        : b.caption ? 'caption'
        : tableHeader ? 'label'
        : b.tableCell ? 'body'
        : (b.lines.length === 1 && b.lines[0].labelish) ? 'label'
        : (b.lines.length === 1 && b.text.length <= 96 && !isCompleteSentence(b.text)) ? 'label'
        : 'body';
      b.skip = b.boilerplate || shouldSkipTranslate(b.text);
      b.complete = isCompleteSentence(b.text) || b.kind === 'heading' || b.kind === 'caption' || b.kind === 'label';
      b.id = `p${state.currentPage || 0}-b${i}`;
      b.width = Math.max(0, b.right - b.left);
      b.height = Math.max(0, b.bottom - b.top);
    }

    return blocks;
  }

  function linkRectToPercent(rect, viewport) {
    if (!Array.isArray(rect) || rect.length < 4) return null;
    const p1 = viewport.convertToViewportPoint(rect[0], rect[1]);
    const p2 = viewport.convertToViewportPoint(rect[2], rect[3]);
    const left = Math.min(p1[0], p2[0]);
    const right = Math.max(p1[0], p2[0]);
    const top = Math.min(p1[1], p2[1]);
    const bottom = Math.max(p1[1], p2[1]);
    if (right - left < 1 || bottom - top < 1) return null;
    return {
      left: clamp(left / viewport.width * 100, 0, 100),
      top: clamp(top / viewport.height * 100, 0, 100),
      width: clamp((right - left) / viewport.width * 100, 0.2, 100),
      height: clamp((bottom - top) / viewport.height * 100, 0.2, 100)
    };
  }

  function safeExternalUrl(raw) {
    const url = String(raw || '').trim();
    if (!url) return null;
    try {
      const parsed = new URL(url, window.location.href);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
        return parsed.href;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  async function resolveLinkPage(dest) {
    if (!state.pdfDoc) return null;
    let destArray = dest;
    if (typeof dest === 'string') {
      destArray = await state.pdfDoc.getDestination(dest);
    }
    if (!Array.isArray(destArray) || !destArray.length) return null;
    const first = destArray[0];
    if (first && typeof first === 'object' && typeof first.num === 'number') {
      try {
        return (await state.pdfDoc.getPageIndex(first)) + 1;
      } catch (e) {
        return null;
      }
    }
    if (typeof first === 'number' && first >= 0 && first < state.numPages) {
      return first + 1;
    }
    return null;
  }

  async function collectPageLinks(annotations, viewport) {
    const links = [];
    for (const annotation of (annotations || [])) {
      if (!annotation || annotation.subtype !== 'Link') continue;
      const box = linkRectToPercent(annotation.rect, viewport);
      if (!box) continue;

      const url = safeExternalUrl(annotation.url || annotation.unsafeUrl);
      let pageNo = null;
      if (!url && annotation.dest) {
        try {
          pageNo = await resolveLinkPage(annotation.dest);
        } catch (e) { /* ignore broken destination */ }
      }
      if (!url && !pageNo) continue;

      links.push(Object.assign({
        url,
        pageNo,
        title: cleanText(annotation.contents || '')
      }, box));
    }
    return links;
  }

  async function getPageData(pageNo) {
    if (state.pageData.has(pageNo)) return state.pageData.get(pageNo);
    if (!state.pdfDoc) throw new Error('PDF 还没有加载');

    const page = await state.pdfDoc.getPage(pageNo);
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent({ includeMarkedContent: false });
    const annotations = await page.getAnnotations({ intent: 'display' }).catch(() => []);
    const links = await collectPageLinks(annotations, viewport);
    const items = makeItems(textContent, viewport);
    const lines = groupLines(items, viewport.width);
    const blocks = buildBlocks(lines);

    const data = {
      pageNo,
      page,
      width: viewport.width,
      height: viewport.height,
      items,
      lines,
      blocks,
      links,
      translatedComplete: false,
      renderScale: 0
    };
    // buildBlocks 里临时用了 currentPage；这里统一修正 block id
    data.blocks.forEach((b, i) => { b.id = `p${pageNo}-b${i}`; });

    state.pageData.set(pageNo, data);
    return data;
  }

  /* ------------------------------------------------------------------ *
   * 渲染
   * ------------------------------------------------------------------ */

  function chooseRenderScale(page) {
    const v = page.getViewport({ scale: 1 });
    // 以约 1400px 的页面宽度为目标，既能保持文字清晰，也不会让大页 PDF 吃掉太多内存
    return clamp(1400 / Math.max(1, v.width), 1.25, 2.25);
  }

  async function renderBase(canvas, page) {
    const scale = chooseRenderScale(page);
    const viewport = page.getViewport({ scale });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = '100%';
    canvas.style.height = 'auto';
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
    ctx.restore();
    return scale;
  }

  function clearPageLinks() {
    if (el.leftLinks) el.leftLinks.replaceChildren();
  }

  function renderPageLinks(data) {
    if (!el.leftLinks) return;
    el.leftLinks.replaceChildren();
    if (!data || !Array.isArray(data.links)) return;

    for (const link of data.links) {
      const a = document.createElement('a');
      a.className = 'pdf-link';
      a.style.left = link.left + '%';
      a.style.top = link.top + '%';
      a.style.width = link.width + '%';
      a.style.height = link.height + '%';
      a.title = link.url
        ? (link.title ? `${link.title}\n${link.url}` : `打开链接：${link.url}`)
        : `跳转到第 ${link.pageNo} 页`;

      if (link.url) {
        a.href = link.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.setAttribute('aria-label', `打开原文链接：${link.url}`);
      } else {
        a.href = '#';
        a.setAttribute('aria-label', `跳转到第 ${link.pageNo} 页`);
        a.addEventListener('click', (e) => {
          e.preventDefault();
          if (link.pageNo && link.pageNo !== state.currentPage) {
            goToPage(link.pageNo);
          }
        });
      }
      el.leftLinks.appendChild(a);
    }
  }

  function renderPage(data, token) {
    // PDF.js 不允许同一个 canvas 同时存在两个 render task。
    // 快速翻页时上一页可能还没画完，这里用串行队列把整次渲染（左页+右页）排队。
    const job = () => renderPageNow(data, token);
    const next = state.renderChain.then(job, job);
    state.renderChain = next.catch(() => {});
    return next;
  }

  async function renderPageNow(data, token) {
    if (!data) return;
    const scale = await renderBase(el.leftCanvas, data.page);
    if (token !== state.pageToken) return;
    data.renderScale = scale;
    renderPageLinks(data);

    // 右页不重复 render 同一个 PDFPageProxy（某些 PDF 页重复 render 会卡住），
    // 直接把左页已渲染好的位图拷贝过去，既更快也完全保持图片/线条原貌。
    el.rightCanvas.width = el.leftCanvas.width;
    el.rightCanvas.height = el.leftCanvas.height;
    el.rightCanvas.style.width = '100%';
    el.rightCanvas.style.height = 'auto';
    const rightCtx = el.rightCanvas.getContext('2d', { alpha: false });
    rightCtx.fillStyle = '#ffffff';
    rightCtx.fillRect(0, 0, el.rightCanvas.width, el.rightCanvas.height);
    rightCtx.drawImage(el.leftCanvas, 0, 0);

    el.rightOverlay.width = el.rightCanvas.width;
    el.rightOverlay.height = el.rightCanvas.height;
    applyFontScale();

    drawOverlay(data, state.translated.get(data.pageNo), scale);
  }

  function drawOverlay(data, transMap, scale) {
    const canvas = el.rightOverlay;
    if (!canvas || !data || !data.renderScale) return;
    if (!transMap) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const s = scale || data.renderScale || 1;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    for (const block of data.blocks) {
      if (!block || block.skip) continue;
      const tr = transMap.get(block.id);
      if (!tr || !String(tr).trim()) continue;

      // 1) 只擦掉这一段的英文文字区域，图片、线条、页框都不动
      ctx.save();
      ctx.fillStyle = '#ffffff';
      const pad = Math.max(1, s * 0.75);
      for (const line of block.lines) {
        const w = Math.max(0, line.width * s);
        const h = Math.max(1, line.height * s);
        ctx.fillRect(line.left * s - pad, line.top * s - pad, w + pad * 2, h + pad * 2);
      }
      ctx.restore();

      // 2) 在原来的段落框里写中文，必要时缩小字号，使其贴近原版位置
      drawBlockTranslation(ctx, block, fixTranslation(block.text, tr), s);
    }
  }

  function tokenizeForWrap(text) {
    const tokens = [];
    let word = '';
    for (const ch of Array.from(String(text || ''))) {
      if (isCjk(ch) || /[，。！？；：、（）【】《》“”‘’…—·]/.test(ch)) {
        if (word) { tokens.push(word); word = ''; }
        tokens.push(ch);
      } else if (/\s/.test(ch)) {
        if (word) { tokens.push(word); word = ''; }
        tokens.push(' ');
      } else {
        word += ch;
      }
    }
    if (word) tokens.push(word);
    return tokens;
  }

  function wrapText(ctx, text, maxWidth) {
    const tokens = tokenizeForWrap(text);
    const lines = [];
    let line = '';
    for (const token of tokens) {
      if (token === '\n') {
        if (line.trim()) lines.push(line.trim());
        line = '';
        continue;
      }
      const next = line + token;
      if (line && ctx.measureText(next).width > maxWidth) {
        lines.push(line.trimEnd());
        line = token === ' ' ? '' : token;
      } else {
        line = next;
      }
    }
    if (line.trim()) lines.push(line.trim());
    return lines.length ? lines : [''];
  }

  function drawBlockTranslation(ctx, block, text, s) {
    const x = block.left * s;
    const top = Math.max(0, block.top * s);
    const tableLine = !!block.tableCell;
    const cellLeft = Number(block.tableCellLeft);
    const cellRight = Number(block.tableCellRight);
    const cellWidth = Number(block.tableCellWidth);
    const hasCellBox = tableLine && Number.isFinite(cellLeft) && Number.isFinite(cellRight) && cellRight > cellLeft;
    // 表格译文的可用宽度是“整格宽度”，不是原文字块宽度；否则说明列
    // 会被表头文字宽度限制，中文只能缩到很小。
    let maxWidth = Math.max(18, block.width * s);
    if (hasCellBox) maxWidth = Math.max(18, (cellRight - cellLeft) * s * 0.94);
    else if (tableLine && Number.isFinite(cellWidth) && cellWidth > 0) maxWidth = Math.max(18, cellWidth * s * 0.94);
    const sourceSize = Math.max(5.5, block.font) * s;
    const baseSize = Math.max(8, sourceSize * (block.kind === 'label' ? 0.92 : 1.0));
    const minSize = Math.max(7, baseSize * (tableLine ? 0.72 : 0.54));
    const maxHeight = Math.max(baseSize * 1.32, block.height * s + baseSize * 0.72);
    const weight = block.kind === 'heading' ? '700' : block.kind === 'label' ? '500' : '400';

    let fontSize = baseSize;
    let lines = [];
    if (tableLine) {
      // 表格单元格允许在格内换行；最小字号保留原字号的约 72%，
      // 不再为了塞进一行把中文压成几像素。
      for (; fontSize >= minSize; fontSize -= Math.max(0.35, baseSize * 0.025)) {
        ctx.font = `${weight} ${fontSize}px "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`;
        lines = wrapText(ctx, text, maxWidth);
        const total = lines.length * fontSize * 1.28;
        if (total <= maxHeight * 1.08 || fontSize <= minSize + 0.01) break;
      }
    } else {
      for (; fontSize >= minSize; fontSize -= Math.max(0.35, baseSize * 0.025)) {
        ctx.font = `${weight} ${fontSize}px "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`;
        lines = wrapText(ctx, text, maxWidth);
        const total = lines.length * fontSize * 1.28;
        if (total <= maxHeight || fontSize <= minSize + 0.01) break;
      }
    }

    const lineHeight = fontSize * 1.28;
    const maxLines = tableLine
      ? Math.max(1, Math.min(lines.length, Math.ceil(maxHeight * 1.08 / lineHeight)))
      : Math.max(1, Math.min(lines.length, Math.ceil(maxHeight / lineHeight)));
    const color = block.kind === 'heading' || block.kind === 'label' ? '#0b57d0' : '#173d66';
    let drawX = x;
    let textAlign = 'left';
    if (tableLine) {
      // 按原文单元格的对齐方式绘制：左对齐列从列首开始，居中列沿用
      // 原文字块中心，右对齐列贴到单元格右边。
      const align = block.tableAlign === 'right' ? 'right' : block.tableAlign === 'center' ? 'center' : 'left';
      textAlign = align;
      if (align === 'center') drawX = ((block.left + block.right) / 2) * s;
      else if (align === 'right') drawX = (hasCellBox ? cellRight : block.right) * s;
      else drawX = (hasCellBox ? cellLeft : block.left) * s;
    }

    ctx.save();
    ctx.textBaseline = 'top';
    ctx.textAlign = textAlign;
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, fontSize * 0.2);
    ctx.strokeStyle = 'rgba(255,255,255,0.94)';
    ctx.fillStyle = color;

    for (let i = 0; i < Math.min(lines.length, tableLine ? maxLines : maxLines + 1); i++) {
      const y = top + i * lineHeight;
      if (y > el.rightCanvas.height) break;
      const line = lines[i];
      if (!line) continue;
      // 白色描边保证中文压到图线/底色上时仍然可读，同时不铺满大白块
      if (tableLine) {
        ctx.strokeText(line, drawX, y, maxWidth);
        ctx.fillText(line, drawX, y, maxWidth);
      } else {
        ctx.strokeText(line, drawX, y);
        ctx.fillText(line, drawX, y);
      }
    }
    ctx.restore();
  }

  /* ------------------------------------------------------------------ *
   * 逐页翻译 + 下一页预取
   * ------------------------------------------------------------------ */
  function getTransMap(pageNo) {
    if (!state.translated.has(pageNo)) state.translated.set(pageNo, new Map());
    return state.translated.get(pageNo);
  }

  function translatePage(pageNo, options) {
    const opts = options || {};
    if (!state.pdfDoc || pageNo < 1 || pageNo > state.numPages) return Promise.resolve();
    if (state.pageJobs.has(pageNo)) {
      const old = state.pageJobs.get(pageNo);
      if (old.epoch === state.languageEpoch) return old.promise;
    }

    const epoch = state.languageEpoch;
    if (pageNo === state.currentPage) setTransStatus(`第 ${pageNo} 页翻译中…`, 'busy');

    const promise = (async () => {
      const data = await getPageData(pageNo);
      if (epoch !== state.languageEpoch) return;

      const map = getTransMap(pageNo);
      const blocks = data.blocks.filter((b) => !b.skip && b.text && b.text.length >= 2);
      if (!blocks.length) {
        data.translatedComplete = true;
        if (pageNo === state.currentPage) {
          drawOverlay(data, map, data.renderScale);
          setTransStatus('本页没有可翻译文本', 'ok');
        }
        return;
      }

      let done = 0;
      for (let i = 0; i < blocks.length; i += BATCH_SIZE) {
        if (epoch !== state.languageEpoch) return;
        const chunk = blocks.slice(i, i + BATCH_SIZE);
        const res = await sendTranslate(chunk.map((b) => b.text));
        if (epoch !== state.languageEpoch) return;
        if (!res || !res.ok) {
          throw new Error((res && res.error) || '翻译失败');
        }

        chunk.forEach((b, j) => {
          const tr = res.translations && res.translations[j];
          // 保存机翻原文，绘制时再用 fixTranslation 叠加内置术语和用户修正；
          // 这样用户改术语后只需重绘当前页，不必重新请求翻译接口。
          if (tr && String(tr).trim()) map.set(b.id, String(tr).trim());
        });
        done += chunk.length;

        if (pageNo === state.currentPage) {
          drawOverlay(data, map, data.renderScale);
          setTransStatus(`翻译中 ${Math.min(done, blocks.length)} / ${blocks.length}`, 'busy');
          setFoot(`正在翻译第 ${pageNo} 页… 已处理 ${Math.min(done, blocks.length)}/${blocks.length} 段`);
        }
      }

      data.translatedComplete = true;
      if (pageNo === state.currentPage) {
        drawOverlay(data, map, data.renderScale);
        setTransStatus('本页已翻译', 'ok');
        setFoot(`第 ${pageNo} 页已完成；后台预取第 ${pageNo + 1} 页`);
      }

      if (opts.chain && pageNo < state.numPages) {
        schedulePrefetch(pageNo + 1);
      }
    })().catch((err) => {
      if (epoch === state.languageEpoch && pageNo === state.currentPage) {
        setTransStatus('翻译失败', 'err');
        setFoot('翻译接口出错：' + ((err && err.message) || err));
        toast('第 ' + pageNo + ' 页翻译失败：' + ((err && err.message) || err), 6500);
      }
    }).finally(() => {
      const entry = state.pageJobs.get(pageNo);
      if (entry && entry.promise === promise) state.pageJobs.delete(pageNo);
    });

    state.pageJobs.set(pageNo, { promise, epoch });
    return promise;
  }

  function schedulePrefetch(pageNo) {
    if (!state.pdfDoc || pageNo < 1 || pageNo > state.numPages) return;
    clearTimeout(state.prefetchTimer);
    state.prefetchTimer = setTimeout(() => {
      if (pageNo === state.currentPage) return;
      translatePage(pageNo, { chain: false });
    }, PAGE_PREFETCH_DELAY);
  }

  function maybeTranslateCurrent() {
    if (!state.pdfDoc) return;
    const data = state.pageData.get(state.currentPage);
    if (!data) return;
    const map = state.translated.get(state.currentPage);
    if (data.translatedComplete && map) {
      setTransStatus('本页已翻译', 'ok');
      const next = state.pageData.get(state.currentPage + 1);
      if (next && next.translatedComplete) setTransStatus('本页已翻译 · 下一页已就绪', 'ok');
    } else {
      translatePage(state.currentPage, { chain: true });
    }
  }

  /* ------------------------------------------------------------------ *
   * 翻页
   * ------------------------------------------------------------------ */
  async function goToPage(pageNo, options) {
    if (!state.pdfDoc) return;
    if (state.opening && !(options && options.fromLoad)) return;
    const target = clamp(Number(pageNo) || 1, 1, state.numPages || 1);
    const token = ++state.pageToken;
    state.currentPage = target;
    clearPageLinks();
    updateNav();
    setTransStatus('正在加载页面…', 'busy');
    setFoot(`正在渲染第 ${target} 页…`);

    try {
      const data = await getPageData(target);
      if (token !== state.pageToken) return;
      await renderPage(data, token);
      if (token !== state.pageToken) return;

      const map = state.translated.get(target);
      drawOverlay(data, map, data.renderScale);

      if (data.translatedComplete) {
        setTransStatus('本页已翻译', 'ok');
        setFoot(target < state.numPages
          ? `第 ${target} 页已翻译；后台预取第 ${target + 1} 页`
          : `第 ${target} 页已翻译`);
        if (target < state.numPages) schedulePrefetch(target + 1);
      } else {
        setTransStatus(map && map.size ? '翻译中…' : '准备翻译…', 'busy');
        translatePage(target, { chain: true });
      }

      if (target < state.numPages) {
        // 同时把下一页的文字布局取出来，翻页时能更快出图
        getPageData(target + 1).catch(() => {});
      }
    } catch (e) {
      if (token !== state.pageToken) return;
      setTransStatus('页面加载失败', 'err');
      toast('第 ' + target + ' 页加载失败：' + ((e && e.message) || e), 6000);
    }
  }

  function nextPage() {
    if (!state.pdfDoc || state.currentPage >= state.numPages) return;
    goToPage(state.currentPage + 1);
  }

  function prevPage() {
    if (!state.pdfDoc || state.currentPage <= 1) return;
    goToPage(state.currentPage - 1);
  }

  /* ------------------------------------------------------------------ *
   * 事件
   * ------------------------------------------------------------------ */
  function bindEvents() {
    el.fileInput.addEventListener('change', () => {
      const file = el.fileInput.files && el.fileInput.files[0];
      el.fileInput.value = '';
      if (file) loadFile(file);
    });
    el.emptyFileInput.addEventListener('change', () => {
      const file = el.emptyFileInput.files && el.emptyFileInput.files[0];
      el.emptyFileInput.value = '';
      if (file) loadFile(file);
    });

    el.prevPage.addEventListener('click', prevPage);
    el.nextPage.addEventListener('click', nextPage);
    el.pageInput.addEventListener('change', () => goToPage(parseInt(el.pageInput.value, 10) || 1));
    el.pageInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        goToPage(parseInt(el.pageInput.value, 10) || 1);
      }
    });

    el.targetLang.addEventListener('change', () => {
      saveTargetLang();
      state.languageEpoch++;
      state.translated.clear();
      for (const data of state.pageData.values()) data.translatedComplete = false;
      clearTimeout(state.prefetchTimer);
      if (!state.pdfDoc) return;
      drawOverlay(state.pageData.get(state.currentPage), null, 1);
      setTransStatus('切换语言，重新翻译…', 'busy');
      translatePage(state.currentPage, { chain: true });
    });

    el.btnSettings.addEventListener('click', () => {
      if (hasChrome) window.open(chrome.runtime.getURL('popup/popup.html'), '_blank', 'width=430,height=720');
      else toast('设置页只能在扩展环境中打开');
    });

    if (el.btnGlossary) {
      el.btnGlossary.addEventListener('click', openGlossaryModal);
    }
    if (el.btnFontMinus) {
      el.btnFontMinus.addEventListener('click', () => changeFontScale(-0.2));
    }
    if (el.btnFontPlus) {
      el.btnFontPlus.addEventListener('click', () => changeFontScale(0.2));
    }
    if (el.rightOverlay) {
      el.rightOverlay.addEventListener('click', (e) => {
        const data = state.pageData.get(state.currentPage);
        const block = hitTestTranslatedBlock(data, e.clientX, e.clientY);
        if (block) openGlossaryForBlock(block);
      });
    }
    if (el.glossaryClose) {
      el.glossaryClose.addEventListener('click', () => { el.glossaryModal.hidden = true; });
    }
    if (el.glossaryAdd) {
      el.glossaryAdd.addEventListener('click', addGlossaryEntry);
    }
    if (el.glossaryModal) {
      el.glossaryModal.addEventListener('click', (e) => {
        if (e.target === el.glossaryModal) el.glossaryModal.hidden = true;
      });
    }
    if (el.glossaryTarget) {
      el.glossaryTarget.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); addGlossaryEntry(); }
      });
    }
    if (el.glossarySource) {
      el.glossarySource.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); el.glossaryTarget && el.glossaryTarget.focus(); }
      });
    }

    document.addEventListener('keydown', (e) => {
      const target = e.target;
      if (e.key === 'Escape' && el.glossaryModal && !el.glossaryModal.hidden) {
        el.glossaryModal.hidden = true;
        return;
      }
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        nextPage();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        prevPage();
      }
    });

    // 拖拽打开
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      e.preventDefault();
      state.dragDepth++;
      el.dropMask.hidden = false;
    });
    window.addEventListener('dragover', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (e) => {
      e.preventDefault();
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (!state.dragDepth) el.dropMask.hidden = true;
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      state.dragDepth = 0;
      el.dropMask.hidden = true;
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) loadFile(file);
    });

    window.addEventListener('resize', () => {
      // 页面宽度变化后不需要重排 PDF，只保持画布比例；这里只重绘覆盖层
      const data = state.pageData.get(state.currentPage);
      if (data && data.renderScale) drawOverlay(data, state.translated.get(state.currentPage), data.renderScale);
    });
  }

  function loadFromQuery() {
    let q = '';
    try { q = new URLSearchParams(location.search).get('file') || ''; } catch (e) { q = ''; }
    if (!q) return;
    let url = q;
    try { url = decodeURIComponent(q); } catch (e) { /* ignore */ }
    if (/^file:/i.test(url)) {
      toast('已识别本地路径，但浏览器扩展不能直接读取 file://。请点击“打开 PDF”选择同一文件。', 8000);
      return;
    }
    loadUrl(url);
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */
  bindEvents();
  loadSettings();
  updateNav();
  setTransStatus('等待打开 PDF');
  setFoot('快捷键：← / → 翻页；打开 PDF 后自动翻译第 1 页。');
  setTimeout(loadFromQuery, 0);

  // 暴露少量诊断信息，方便开发时检查文本块/坐标；不包含 PDF 正文以外的数据
  window.__pdfReaderDebug = {
    getPageData,
    state,
    getCurrentBlocks: () => {
      const data = state.pageData.get(state.currentPage);
      return data ? data.blocks : [];
    }
  };
})();
