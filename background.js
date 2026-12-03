/* 沉浸式双语翻译 —— 后台 Service Worker
 * 职责：统一发起翻译请求（绕过网页的跨域限制）、结果缓存、接口降级。
 * 四种引擎：
 *   bing   —— 必应免费翻译接口（无需 Key，国内可直连）
 *   google —— 谷歌免费翻译接口（无需 Key，需要能访问 googleapis.com）
 *   baidu  —— 百度翻译开放平台（AppID + 密钥，国内直连，适合长期使用）
 *   llm    —— 任意 OpenAI 兼容的大模型接口（DeepSeek / 通义 / 智谱 / OpenAI 等）
 */

importScripts('md5.js');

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

const LANG_NAMES = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  'en': 'English',
  'ja': '日本語',
  'ko': '한국어',
  'fr': 'French',
  'de': 'German',
  'es': 'Spanish',
  'ru': 'Russian',
  'pt': 'Portuguese',
  'it': 'Italian',
  'ar': 'Arabic',
  'th': 'Thai',
  'vi': 'Vietnamese',
  'id': 'Indonesian',
  'tr': 'Turkish',
  'hi': 'Hindi'
};

const PROVIDER_LABEL = { auto: '自动（谷歌优先）', bing: '必应翻译', google: '谷歌翻译', baidu: '百度翻译', llm: 'AI 大模型' };
const BING_LANG = { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant' };

/* 百度通用翻译的语言代码与扩展内部代码不同，这里做一层映射。
 * 百度标准版单次 1000 字符、QPS 1；高级版单次 6000 字符、QPS 10。
 * 默认按标准版的安全上限切分，保证未认证账号也能直接跑。 */
const BAIDU_LANG = {
  'zh-CN': 'zh',
  'zh-TW': 'cht',
  'en': 'en',
  'ja': 'jp',
  'ko': 'kor',
  'fr': 'fra',
  'de': 'de',
  'es': 'spa',
  'ru': 'ru',
  'pt': 'pt',
  'it': 'it',
  'ar': 'ara',
  'th': 'th',
  'vi': 'vie',
  'id': 'id',
  'tr': 'tr',
  'hi': 'hi'
};
const BAIDU_ENDPOINT = 'https://fanyi-api.baidu.com/api/trans/vip/translate';
const BAIDU_MAX_CHARS = 1000;
const BAIDU_MIN_INTERVAL = 1100;
const BAIDU_ERRORS = {
  52001: '请求超时，请重试',
  52002: '百度系统错误，请重试',
  52003: '未授权用户，请检查 AppID',
  54000: '必填参数为空',
  54001: '签名错误，请检查密钥',
  54003: '访问频率受限，请稍后重试',
  54004: '账户余额不足',
  54005: '长 query 请求频繁，请稍后重试',
  58000: '客户端 IP 非法，请检查百度控制台的服务器地址设置',
  58001: '译文语言方向不支持',
  58002: '服务当前已关闭',
  58003: 'IP 被百度风控，请次日再试'
};

function providerReady(provider, cfg) {
  if (provider === 'baidu') return !!(cfg.baiduAppId && cfg.baiduSecret);
  if (provider === 'llm') return !!cfg.llmApiKey;
  return provider === 'bing' || provider === 'google';
}

function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(DEFAULTS, (s) => resolve(Object.assign({}, DEFAULTS, s || {})));
  });
}

/* ------------------------------------------------------------------ *
 * 必应免费翻译接口
 * 先从 bing.com/translator 页面取 IG、IID 和防滥用 token，再调 ttranslatev3
 * 凭证约 45 分钟有效，失效后自动重新获取
 * ------------------------------------------------------------------ */
let bingSession = { ig: '', iid: '', key: '', token: '', expires: 0 };

async function getBingSession(force) {
  if (!force && bingSession.token && Date.now() < bingSession.expires) return bingSession;
  const res = await fetch('https://www.bing.com/translator', {
    cache: 'no-store',
    headers: { Accept: 'text/html,application/xhtml+xml' }
  });
  if (!res.ok) throw new Error('获取必应翻译凭证失败（HTTP ' + res.status + '）');
  const html = await res.text();
  const ig = (html.match(/IG:"([^"]+)"/) || [])[1];
  const iid = (html.match(/data-iid="(translator\.\d+)"/) || [])[1] || 'translator.5023';
  const helper = html.match(/params_AbusePreventionHelper\s*=\s*\[\s*(\d+)\s*,\s*"([^"]+)"/);
  if (!ig || !helper) throw new Error('必应翻译页面结构已变化，请改用其他引擎');

  bingSession = {
    ig: ig,
    iid: iid,
    key: helper[1],
    token: helper[2],
    expires: Date.now() + 40 * 60 * 1000
  };
  return bingSession;
}

async function bingOne(text, to, session) {
  if (!text) return '';
  const lang = BING_LANG[to] || to;
  const body = new URLSearchParams({
    fromLang: 'auto-detect',
    to: lang,
    text: text,
    token: session.token,
    key: session.key
  });
  const url =
    'https://www.bing.com/ttranslatev3?isVertical=1&IG=' +
    encodeURIComponent(session.ig) +
    '&IID=' +
    encodeURIComponent(session.iid);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  if (!res.ok) throw new Error('必应翻译返回 HTTP ' + res.status);
  const parsed = await res.json();
  // 必应返回的是数组：[{ translations: [{ text }] }]，兼容对象形式
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const tr = first && first.translations && first.translations[0];
  if (!tr || typeof tr.text !== 'string') throw new Error('必应翻译返回格式异常');
  return tr.text;
}

async function bingBatch(texts, to, session) {
  const out = new Array(texts.length).fill('');
  let fails = [];
  let cursor = 0;
  // 必应单条延迟约 0.3-0.6s，并发 6 时 20 段的批次大约 3-4 波就能回完；
  // 再高容易触发限流，反而更慢
  const concurrency = 6;
  async function worker() {
    while (cursor < texts.length) {
      const i = cursor++;
      try {
        out[i] = await bingOne(texts[i], to, session);
      } catch (e) {
        fails.push(i);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, texts.length) }, () => worker())
  );

  // 个别段落失败不该拖垮整批（一页几十段时整批重试极易被限流）：
  // 失败的几条换一套新凭证单独补一次，其余已成功的照常返回
  if (fails.length) {
    let s2 = null;
    try { s2 = await getBingSession(true); } catch (e) { s2 = null; }
    if (s2) {
      const retry = fails.slice();
      fails = [];
      for (const i of retry) {
        try { out[i] = await bingOne(texts[i], to, s2); }
        catch (e) { fails.push(i); }
      }
    }
  }

  if (texts.length && out.every((t) => !t)) {
    throw new Error('必应翻译全部失败（可能被限流，稍后自动重试）');
  }
  return out;
}

async function bingTranslate(texts, to) {
  let session = await getBingSession();
  try {
    return await bingBatch(texts, to, session);
  } catch (e) {
    // 凭证失效或触发风控：换一套凭证再试一次
    bingSession = { ig: '', iid: '', key: '', token: '', expires: 0 };
    session = await getBingSession(true);
    return await bingBatch(texts, to, session);
  }
}

/* ------------------------------------------------------------------ *
 * 百度翻译开放平台（通用文本翻译）
 * 文档：https://fanyi-api.baidu.com/doc/21
 * 请求：POST application/x-www-form-urlencoded
 * 签名：sign = MD5(appid + q + salt + secret)
 *
 * 标准版单次 1000 字符、QPS 1；高级版单次 6000 字符、QPS 10。
 * 这里按 1000 字符切分，未认证账号也能用；多个 chunk 之间留 1.1 秒，
 * 避免触发 54003。PDF 一页通常 2-4 个 chunk，后台预取下一页时不会明显卡。
 * ------------------------------------------------------------------ */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanBaiduText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\n+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function splitBaiduText(text) {
  const clean = cleanBaiduText(text);
  if (clean.length <= BAIDU_MAX_CHARS) return clean ? [clean] : [];

  const parts = [];
  let rest = clean;
  while (rest.length > BAIDU_MAX_CHARS) {
    let cut = rest.lastIndexOf(' ', BAIDU_MAX_CHARS);
    if (cut < Math.floor(BAIDU_MAX_CHARS * 0.6)) cut = BAIDU_MAX_CHARS;
    const part = rest.slice(0, cut).trim();
    if (part) parts.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function baiduBatch(items, to, cfg) {
  const appid = String(cfg.baiduAppId || '').trim();
  const secret = String(cfg.baiduSecret || '').trim();
  if (!appid || !secret) throw new Error('百度翻译未配置 AppID 或密钥');

  const target = BAIDU_LANG[to] || to;
  if (!target) throw new Error('百度翻译不支持目标语言：' + to);

  const q = items.join('\n');
  const salt = String(Math.floor(Math.random() * 1000000000));
  const sign = md5(appid + q + salt + secret);
  const body = new URLSearchParams({
    q: q,
    from: 'auto',
    to: target,
    appid: appid,
    salt: salt,
    sign: sign
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let res;
  try {
    res = await fetch(BAIDU_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: controller.signal
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('百度翻译请求超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }

  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error('百度翻译返回 HTTP ' + res.status + '，内容不是 JSON');
  }

  if (data && data.error_code) {
    const code = String(data.error_code);
    const msg = BAIDU_ERRORS[code] || data.error_msg || '未知错误';
    throw new Error('百度翻译错误 ' + code + '：' + msg);
  }
  if (!res.ok) throw new Error('百度翻译返回 HTTP ' + res.status);

  const list = data && data.trans_result;
  if (!Array.isArray(list) || list.length !== items.length) {
    throw new Error('百度翻译返回段落数不一致（期望 ' + items.length + '，实际 ' + (list ? list.length : 0) + '）');
  }
  return list.map((item) => (item && typeof item.dst === 'string' ? item.dst : ''));
}

async function baiduTranslate(texts, to, cfg) {
  const out = new Array(texts.length).fill('');

  // 先把每条文本拆成不超过 1000 字符的 unit；同一条原文的多个 unit 最后再拼回去
  const units = [];
  texts.forEach((text, idx) => {
    const parts = splitBaiduText(text);
    parts.forEach((part, partIndex) => {
      units.push({ idx: idx, text: part, partIndex: partIndex, partCount: parts.length });
    });
  });
  if (!units.length) return out;

  // 按字符预算装箱，尽量一次请求多翻几段，减少 QPS 压力
  const chunks = [];
  let current = [];
  let currentLen = 0;
  for (const unit of units) {
    const addLen = (current.length ? 1 : 0) + unit.text.length;
    if (current.length && currentLen + addLen > BAIDU_MAX_CHARS) {
      chunks.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(unit);
    currentLen += (current.length > 1 ? 1 : 0) + unit.text.length;
  }
  if (current.length) chunks.push(current);

  const partStore = new Map();
  for (let c = 0; c < chunks.length; c++) {
    if (c > 0) await sleep(BAIDU_MIN_INTERVAL);
    const chunk = chunks[c];
    const translated = await baiduBatch(chunk.map((u) => u.text), to, cfg);
    translated.forEach((dst, k) => {
      const unit = chunk[k];
      let entry = partStore.get(unit.idx);
      if (!entry) {
        entry = { parts: new Array(unit.partCount).fill('') };
        partStore.set(unit.idx, entry);
      }
      entry.parts[unit.partIndex] = dst || '';
    });
  }

  partStore.forEach((entry, idx) => {
    out[idx] = entry.parts.filter(Boolean).join(' ').trim();
  });
  return out;
}


/* ------------------------------------------------------------------ *
 * 谷歌免费翻译接口
 * ------------------------------------------------------------------ */
async function googleOne(text, to) {
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' +
    encodeURIComponent(to) +
    '&dt=t&q=' +
    encodeURIComponent(text);
  const res = await fetch(url);
  if (!res.ok) throw new Error('谷歌翻译接口返回 HTTP ' + res.status);
  const data = await res.json();
  if (!data || !data[0]) throw new Error('谷歌翻译返回格式异常');
  return data[0].map((seg) => (seg && seg[0]) || '').join('');
}

/* 谷歌「多段一次」接口：把整批文本作为多个 q 参数 POST 过去，
   40 段大约 0.5 秒就能全部返回，比逐条请求快一个数量级 */
async function googleBatchOne(texts, to) {
  const body = texts.map((t) => 'q=' + encodeURIComponent(t)).join('&');
  const res = await fetch(
    'https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl=' + encodeURIComponent(to),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body
    }
  );
  if (!res.ok) throw new Error('谷歌批量翻译返回 HTTP ' + res.status);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('谷歌批量翻译返回格式异常');
  const out = new Array(texts.length).fill('');
  for (let i = 0; i < texts.length && i < data.length; i++) {
    const item = data[i];
    if (Array.isArray(item)) out[i] = item[0] || '';
    else if (typeof item === 'string') out[i] = item;
    else if (item && typeof item === 'object') out[i] = item.trans || item.text || '';
  }
  return out;
}

async function googleTranslate(texts, to) {
  let out = new Array(texts.length).fill('');
  try {
    out = await googleBatchOne(texts, to);
  } catch (e) {
    // 批量接口偶尔会 429/格式变化，退回逐条再试
  }
  const miss = [];
  texts.forEach((t, i) => {
    if (!out[i] && t.trim()) miss.push(i);
  });
  if (miss.length) {
    const concurrency = 10;
    let cursor = 0;
    async function worker() {
      while (cursor < miss.length) {
        const k = cursor++;
        try {
          out[miss[k]] = await googleOne(texts[miss[k]], to);
        } catch (e) { /* 留给上层用必应补 */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, miss.length) }, () => worker()));
  }
  if (texts.length && out.every((t) => !t)) {
    throw new Error('谷歌翻译全部失败（可能被限流）');
  }
  return out;
}

/* 自动模式：先用谷歌（快 5-10 倍），缺的段落再用必应补。
   国内网络访问不了 googleapis 时，谷歌全空 → 整批走必应，不影响可用性。
   谷歌偶尔会限流（429）：连续两批成功率过低就先「冷处理」一分钟，避免每批都白跑一趟再等必应。 */
let googlePenaltyUntil = 0;

async function autoTranslate(texts, to) {
  const out = new Array(texts.length).fill('');
  let gErr = '';
  let gOk = 0;
  if (Date.now() >= googlePenaltyUntil) {
    try {
      const g = await googleTranslate(texts, to);
      g.forEach((t, i) => { if (t) { out[i] = t; gOk++; } });
      const need = texts.filter((t) => t.trim()).length;
      if (need >= 4 && gOk / need < 0.4) googlePenaltyUntil = Date.now() + 60000;
    } catch (e) {
      gErr = (e && e.message) || String(e);
      googlePenaltyUntil = Date.now() + 60000;
    }
  }
  const miss = [];
  texts.forEach((t, i) => {
    if (!out[i] && t.trim()) miss.push(i);
  });
  if (miss.length) {
    const b = await bingTranslate(miss.map((i) => texts[i]), to);
    miss.forEach((i, k) => {
      if (b[k]) out[i] = b[k];
    });
  }
  if (out.every((t) => !t) && texts.some((t) => t.trim())) {
    throw new Error('自动翻译全部失败' + (gErr ? '（谷歌：' + gErr + '）' : ''));
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * AI 大模型（OpenAI 兼容 /chat/completions）
 * 采用「JSON 数组进、JSON 数组出」，一次请求翻译多段文本
 * ------------------------------------------------------------------ */
function parseTranslations(content, expected) {
  if (!content) return null;
  let text = String(content).trim();
  text = text.replace(/^```(?:json)?/i, '').replace(/```$/,'').trim();
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  let arr;
  try {
    arr = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    return null;
  }
  if (!Array.isArray(arr)) return null;
  const out = arr.map((item) => {
    if (typeof item === 'string') return item;
    if (item && typeof item === 'object') return item.text || item.translation || item.target || '';
    return '';
  });
  while (out.length < expected) out.push('');
  return out.slice(0, Math.max(expected, out.length));
}

async function llmTranslate(texts, to, cfg) {
  const base = String(cfg.llmBaseUrl || DEFAULTS.llmBaseUrl).trim().replace(/\/+$/, '');
  const key = String(cfg.llmApiKey || '').trim();
  const model = String(cfg.llmModel || DEFAULTS.llmModel).trim();
  const target = LANG_NAMES[to] || to;

  const system = [
    '你是一个专业的网页翻译引擎，负责把用户给出的 JSON 字符串数组中的每一段文本翻译成「' + target + '」。',
    '必须遵守：',
    '1. 只输出一个 JSON 字符串数组，不要输出任何解释、注释或 Markdown 代码块标记；',
    '2. 输出数组的长度、顺序必须与输入数组完全一致，第 i 个元素就是第 i 段文本的译文；',
    '3. 译文通顺自然，符合「' + target + '」的表达习惯，不要逐字硬译，不要合并或拆分段落；',
    '4. 原文中的数字、单位、网址、邮箱、代码片段、占位符（如 {name}、%s、$1、[[1]]）以及品牌专有名词必须原样保留；',
    '5. 如果某段文本本身已经是「' + target + '」或没有可翻译内容（纯数字、符号、链接），原样返回该段。'
  ].join('\n');

  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      key ? { Authorization: 'Bearer ' + key } : {}
    ),
    body: JSON.stringify({
      model: model,
      temperature: 0.2,
      stream: false,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(texts) }
      ]
    })
  });

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 160);
    } catch (e) { /* ignore */ }
    throw new Error('AI 接口返回 HTTP ' + res.status + (detail ? '：' + detail : ''));
  }

  const data = await res.json();
  const content =
    (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  const parsed = parseTranslations(content, texts.length);
  if (!parsed) throw new Error('AI 返回内容无法解析为 JSON 数组');
  return parsed;
}

/* ------------------------------------------------------------------ *
 * 缓存
 * ------------------------------------------------------------------ */
const CACHE_MAX = 3000;
const cache = new Map();

function cacheKey(provider, to, text) {
  return provider + '|' + to + '|' + text;
}

function cacheSet(key, value) {
  if (!value) return;
  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next();
    if (!first.done) cache.delete(first.value);
  }
  cache.set(key, value);
}

/* ------------------------------------------------------------------ *
 * 主流程：按引擎翻译，失败自动降级
 * ------------------------------------------------------------------ */
function runProvider(provider, texts, to, cfg) {
  if (provider === 'auto') return autoTranslate(texts, to);
  if (provider === 'google') return googleTranslate(texts, to);
  if (provider === 'baidu') return baiduTranslate(texts, to, cfg);
  if (provider === 'llm') return llmTranslate(texts, to, cfg);
  return bingTranslate(texts, to);
}

async function handleTranslate(msg) {
  const settings = await getSettings();
  const provider = msg.provider || settings.provider;
  const to = msg.targetLang || settings.targetLang;
  const texts = (msg.texts || []).map((t) => (t == null ? '' : String(t)));
  if (!texts.length) return { ok: true, translations: [] };

  const result = new Array(texts.length).fill('');
  const todo = [];
  texts.forEach((t, i) => {
    const key = cacheKey(provider, to, t);
    if (cache.has(key)) result[i] = cache.get(key);
    else todo.push(i);
  });
  if (!todo.length) return { ok: true, translations: result, provider: provider, cached: true };

  const payload = todo.map((i) => texts[i]);

  // 候选引擎顺序：非严格模式先选中的引擎，失败后按「百度 → 必应 → 谷歌 → 已配置的大模型」降级。
  // 测试接口时 strict=true，只测当前选中的引擎，避免百度凭据错误却悄悄落到必应。
  const strict = !!msg.strict;
  const candidates = [provider];
  if (!strict && provider !== 'auto') {
    for (const p of ['baidu', 'bing', 'google', 'llm']) {
      if (p !== provider && providerReady(p, settings)) candidates.push(p);
    }
  }

  const errors = [];
  let output = null;
  let used = provider;

  for (const p of candidates) {
    try {
      output = await runProvider(p, payload, to, settings);
      used = p;
      break;
    } catch (e) {
      errors.push((PROVIDER_LABEL[p] || p) + '：' + ((e && e.message) || e));
    }
  }

  if (!output) {
    return { ok: false, error: errors.join('；') || '翻译失败' };
  }

  todo.forEach((idx, k) => {
    const tr = output[k] || '';
    result[idx] = tr;
    if (tr) cacheSet(cacheKey(provider, to, texts[idx]), tr);
  });

  return {
    ok: true,
    translations: result,
    provider: used,
    fallback: used !== provider,
    error: errors.length ? errors.join('；') : ''
  };
}

/* ------------------------------------------------------------------ *
 * 消息与快捷键
 * ------------------------------------------------------------------ */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'translate') {
    handleTranslate(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
    return true;
  }

  if (msg.type === 'getSettings') {
    getSettings().then((s) => sendResponse({ ok: true, settings: s }));
    return true;
  }

  if (msg.type === 'testTranslate') {
    handleTranslate({
      texts: ['Hello world, this is a translation test.'],
      provider: msg.provider,
      targetLang: msg.targetLang,
      strict: true
    })
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
    return true;
  }

  if (msg.type === 'clearCache') {
    cache.clear();
    bingSession = { ig: '', iid: '', key: '', token: '', expires: 0 };
    sendResponse({ ok: true });
    return true;
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'toggle-translate') return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || !tab.id) return;
    chrome.tabs.sendMessage(tab.id, { type: 'toggle' }, () => {
      // 忽略「接收端不存在」的错误（chrome:// 等页面无法注入）
      void chrome.runtime.lastError;
    });
  });
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(DEFAULTS, (s) => {
    const merged = Object.assign({}, DEFAULTS, s || {});
    chrome.storage.local.set(merged);
  });
});
