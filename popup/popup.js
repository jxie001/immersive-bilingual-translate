/* 沉浸式双语翻译 —— 设置面板 */

const DEFAULTS = {
  provider: 'auto',
  targetLang: 'zh-CN',
  autoTranslate: false,
  displayMode: 'bilingual',
  llmBaseUrl: 'https://api.deepseek.com',
  llmModel: 'deepseek-flash',
  llmApiKey: '',
  baiduAppId: '',
  baiduSecret: ''
};

const PROVIDER_LABEL = { auto: '自动（谷歌优先）', bing: '必应翻译', google: '谷歌翻译', baidu: '百度翻译', llm: 'AI 大模型' };

const $ = (id) => document.getElementById(id);
const el = {
  provider: $('provider'),
  targetLang: $('targetLang'),
  displayMode: $('displayMode'),
  autoTranslate: $('autoTranslate'),
  baiduBox: $('baiduBox'),
  baiduAppId: $('baiduAppId'),
  baiduSecret: $('baiduSecret'),
  llmBox: $('llmBox'),
  llmBaseUrl: $('llmBaseUrl'),
  llmModel: $('llmModel'),
  llmApiKey: $('llmApiKey'),
  btnTranslate: $('btnTranslate'),
  btnRestore: $('btnRestore'),
  btnTest: $('btnTest'),
  btnClear: $('btnClear'),
  btnDiag: $('btnDiag'),
  btnPdf: $('btnPdf'),
  diagOut: $('diagOut'),
  status: $('status')
};

let settings = Object.assign({}, DEFAULTS);

function setStatus(text, kind) {
  el.status.textContent = text;
  el.status.className = 'status' + (kind ? ' ' + kind : '');
}

function readForm() {
  return {
    provider: el.provider.value,
    targetLang: el.targetLang.value,
    displayMode: el.displayMode.value,
    autoTranslate: !!el.autoTranslate.checked,
    baiduAppId: el.baiduAppId.value.trim(),
    baiduSecret: el.baiduSecret.value.trim(),
    llmBaseUrl: el.llmBaseUrl.value.trim(),
    llmModel: el.llmModel.value.trim(),
    llmApiKey: el.llmApiKey.value.trim()
  };
}

function fillForm(s) {
  el.provider.value = s.provider;
  el.targetLang.value = s.targetLang;
  el.displayMode.value = s.displayMode;
  el.autoTranslate.checked = !!s.autoTranslate;
  el.baiduAppId.value = s.baiduAppId || '';
  el.baiduSecret.value = s.baiduSecret || '';
  el.llmBaseUrl.value = s.llmBaseUrl || '';
  el.llmModel.value = s.llmModel || '';
  el.llmApiKey.value = s.llmApiKey || '';
  el.baiduBox.classList.toggle('show', s.provider === 'baidu');
  el.llmBox.classList.toggle('show', s.provider === 'llm');
}

function save() {
  settings = Object.assign({}, settings, readForm());
  el.baiduBox.classList.toggle('show', settings.provider === 'baidu');
  el.llmBox.classList.toggle('show', settings.provider === 'llm');
  chrome.storage.local.set(settings);
  sendToActiveTab({ type: 'settingsUpdated' });
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0];
}

async function sendToActiveTab(msg) {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return { ok: false, error: '没有可用的当前标签页' };
  try {
    return await chrome.tabs.sendMessage(tab.id, msg);
  } catch (e) {
    return { ok: false, error: '该页面不支持翻译（浏览器系统页面、扩展商店等无法注入脚本）' };
  }
}

/* ---------- 初始化 ---------- */
chrome.storage.local.get(DEFAULTS, (s) => {
  settings = Object.assign({}, DEFAULTS, s || {});
  fillForm(settings);
  sendToActiveTab({ type: 'status' }).then((res) => {
    if (res && res.ok) {
      if (res.active) setStatus('本页翻译中… 已翻译 ' + (res.translated || 0) + ' 段');
      else setStatus('快捷键 Alt + A 可随时开关翻译');
    } else {
      setStatus((res && res.error) || '当前页面不支持翻译', 'err');
    }
  });
});

['provider', 'targetLang', 'displayMode', 'autoTranslate'].forEach((key) => {
  el[key].addEventListener('change', save);
});
['llmBaseUrl', 'llmModel', 'llmApiKey', 'baiduAppId', 'baiduSecret'].forEach((key) => {
  el[key].addEventListener('input', () => {
    clearTimeout(el[key].__timer);
    el[key].__timer = setTimeout(save, 500);
  });
});

/* ---------- 操作按钮 ---------- */
el.btnTranslate.addEventListener('click', async () => {
  save();
  setStatus('正在翻译…');
  const res = await sendToActiveTab({ type: 'start' });
  if (!res || !res.ok) {
    setStatus((res && res.error) || '翻译失败', 'err');
    return;
  }
  setTimeout(async () => {
    const st = await sendToActiveTab({ type: 'status' });
    if (st && st.ok) {
      if (st.translated > 0) setStatus('已翻译 ' + st.translated + ' 段（' + (PROVIDER_LABEL[st.provider] || st.provider) + '）', 'ok');
      else setStatus('没有找到可翻译的文本', 'err');
    }
  }, 1200);
});

el.btnRestore.addEventListener('click', async () => {
  const res = await sendToActiveTab({ type: 'reset' });
  if (res && res.ok) setStatus('已恢复原文', 'ok');
  else setStatus((res && res.error) || '操作失败', 'err');
});

el.btnPdf.addEventListener('click', () => {
  window.open(chrome.runtime.getURL('pdf-reader.html'), '_blank');
});

el.btnTest.addEventListener('click', async () => {
  save();
  setStatus('正在测试接口…');
  const res = await chrome.runtime.sendMessage({
    type: 'testTranslate',
    provider: el.provider.value,
    targetLang: el.targetLang.value
  });
  if (res && res.ok && res.translations && res.translations[0]) {
    const label = PROVIDER_LABEL[res.provider] || res.provider;
    setStatus('接口可用（' + label + '）：' + res.translations[0].slice(0, 40), 'ok');
  } else {
    setStatus('接口不可用：' + ((res && res.error) || '未知错误'), 'err');
  }
});

el.btnClear.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clearCache' });
  setStatus('缓存已清空', 'ok');
});

/* 复制页面结构诊断：只含标签/类名/尺寸/文本长度，不含正文 */
el.btnDiag.addEventListener('click', async () => {
  const res = await sendToActiveTab({ type: 'diag' });
  if (!res || !res.ok || !res.json) {
    setStatus('诊断失败：' + ((res && res.error) || '当前页面不支持'), 'err');
    return;
  }
  let copied = false;
  try {
    await navigator.clipboard.writeText(res.json);
    copied = true;
  } catch (e) {
    try {
      el.diagOut.hidden = false;
      el.diagOut.value = res.json;
      el.diagOut.focus();
      el.diagOut.select();
      copied = document.execCommand('copy');
    } catch (e2) { copied = false; }
  }
  setStatus(copied
    ? '诊断信息已复制（' + res.json.length + ' 字），直接发给开发者即可'
    : '诊断信息已生成，请在下方文本框手动复制', copied ? 'ok' : 'err');
});
