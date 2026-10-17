// 背景服務：代替頁面呼叫翻譯 API（避開網站的 CORS / CSP 限制）
const SEP = '\n';

async function googleBatch(texts, target) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=auto'
    + '&tl=' + encodeURIComponent(target);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: 'q=' + encodeURIComponent(texts.join(SEP)),
  });
  if (!res.ok) throw new Error('translate ' + res.status);
  const data = await res.json();
  return (data[0] || []).map(seg => seg[0] || '').join('').split(SEP);
}

async function translate(texts, target) {
  // 字幕內的換行先壓成空白，才能用換行當分隔
  const flat = texts.map(t => t.replace(/\s*\n\s*/g, ' '));
  const parts = await googleBatch(flat, target);
  if (parts.length === flat.length) return parts;
  // 行數對不上時逐句翻
  const out = [];
  for (const t of flat) out.push((await googleBatch([t], target)).join(' '));
  return out;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'vst-translate') return;
  translate(msg.texts, msg.target).then(
    result => sendResponse({ ok: true, result }),
    err => sendResponse({ ok: false, error: String(err) }),
  );
  return true; // 非同步回應
});

// ── 語音辨識（沒有字幕的影片）────────────────────────────────────
// popup 取得分頁聲音的 streamId → 這裡開 offscreen 頁面跑 Whisper → 文字轉送給該分頁
let pendingStart = null;
let asrTabId = null;

const getAsrTab = async () => {
  if (asrTabId == null) asrTabId = (await chrome.storage.session.get('asrTabId')).asrTabId ?? null;
  return asrTabId;
};
const setStatus = s => chrome.storage.session.set({ asr: { ...s, at: Date.now() } });

async function hasOffscreen() {
  try { return await chrome.offscreen.hasDocument(); }
  catch { return (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0; }
}

async function startAsr({ tabId, streamId, model, language }) {
  asrTabId = tabId;
  await chrome.storage.session.set({ asrTabId: tabId });
  await setStatus({ state: 'starting' });
  const cfg = { type: 'offscreen-start', streamId, model, language };
  if (await hasOffscreen()) {
    chrome.runtime.sendMessage(cfg).catch(() => {});
  } else {
    pendingStart = cfg; // 等 offscreen 頁面說 ready 再送
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: '擷取分頁聲音，在本機做語音辨識產生字幕',
    });
  }
}

async function stopAsr() {
  const tabId = await getAsrTab();
  chrome.runtime.sendMessage({ type: 'offscreen-stop' }).catch(() => {});
  if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'vst-asr-stop' }).catch(() => {});
  asrTabId = null;
  await chrome.storage.session.remove('asrTabId');
  await setStatus({ state: 'idle' });
  setTimeout(async () => { if (await hasOffscreen()) chrome.offscreen.closeDocument().catch(() => {}); }, 500);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg && msg.type) {
    case 'asr-start':
      startAsr(msg).then(() => sendResponse({ ok: true }), e => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'asr-stop':
      stopAsr().then(() => sendResponse({ ok: true }));
      return true;
    case 'offscreen-ready':
      if (pendingStart) { chrome.runtime.sendMessage(pendingStart).catch(() => {}); pendingStart = null; }
      break;
    case 'asr-status':
      setStatus(msg);
      if (msg.state === 'stopped' || msg.state === 'error') {
        getAsrTab().then(id => id != null && chrome.tabs.sendMessage(id, { type: 'vst-asr-stop' }).catch(() => {}));
      }
      break;
    case 'asr-text':
      getAsrTab().then(id => {
        if (id != null) chrome.tabs.sendMessage(id, { type: 'vst-asr', text: msg.text, partial: msg.partial }).catch(() => {});
      });
      break;
  }
});

chrome.tabs.onRemoved.addListener(async tabId => { if (tabId === await getAsrTab()) stopAsr(); });
