const DEFAULTS = { enabled: true, target: 'zh-TW', mode: 'bilingual', fontSize: 24 };
const $ = id => document.getElementById(id);

chrome.storage.sync.get(DEFAULTS, s => {
  $('enabled').checked = s.enabled;
  $('target').value = s.target;
  $('mode').value = s.mode;
  $('fontSize').value = s.fontSize;
});

$('enabled').addEventListener('change', e => chrome.storage.sync.set({ enabled: e.target.checked }));
$('target').addEventListener('change', e => chrome.storage.sync.set({ target: e.target.value }));
$('mode').addEventListener('change', e => chrome.storage.sync.set({ mode: e.target.value }));
$('fontSize').addEventListener('input', e => chrome.storage.sync.set({ fontSize: Number(e.target.value) }));

// ── 語音辨識（沒有字幕的影片）────────────────────────────────────
const ASR_DEFAULTS = { asrModel: 'base', asrLang: '' };
chrome.storage.sync.get(ASR_DEFAULTS, s => { $('asrModel').value = s.asrModel; $('asrLang').value = s.asrLang; });
$('asrModel').addEventListener('change', e => chrome.storage.sync.set({ asrModel: e.target.value }));
$('asrLang').addEventListener('change', e => chrome.storage.sync.set({ asrLang: e.target.value }));

const RUNNING = ['starting', 'loading', 'listening'];
let asrState = { state: 'idle' };
let asrTabId = null;
let currentTabId = null;

function showAsr() {
  const st = asrState.state;
  const running = RUNNING.includes(st);
  const btn = $('asrBtn');
  const el = $('asrStatus');
  btn.disabled = false;
  if (running && asrTabId != null && asrTabId !== currentTabId) {
    btn.textContent = '停止（正在聽另一個分頁）';
  } else {
    btn.textContent = running ? '停止聽寫' : '開始聽寫這個分頁';
  }
  btn.classList.toggle('stop', running);
  el.classList.toggle('error', st === 'error');
  el.textContent = {
    idle: '',
    stopped: '已停止',
    starting: '準備中…',
    loading: `下載／載入模型中… ${asrState.progress ?? 0}%（第一次會比較久）`,
    listening: `🟢 聆聽中（${asrState.device || ''}）— 有人說話時字幕會出現在影片上`,
    error: '❌ ' + (asrState.message || '發生錯誤'),
  }[st] ?? '';
}

async function refreshAsr() {
  const s = await chrome.storage.session.get(['asr', 'asrTabId']);
  asrState = s.asr || { state: 'idle' };
  asrTabId = s.asrTabId ?? null;
  showAsr();
}

chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => { currentTabId = tab?.id ?? null; refreshAsr(); });
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'session') refreshAsr(); });

$('asrBtn').addEventListener('click', async () => {
  const btn = $('asrBtn');
  btn.disabled = true;
  if (RUNNING.includes(asrState.state)) {
    await chrome.runtime.sendMessage({ type: 'asr-stop' });
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const res = await chrome.runtime.sendMessage({
      type: 'asr-start', tabId: tab.id, streamId,
      model: $('asrModel').value, language: $('asrLang').value || null,
    });
    if (!res?.ok) throw new Error(res?.error || '無法啟動');
  } catch (e) {
    asrState = { state: 'error', message: /active stream/i.test(String(e)) ? '這個分頁已經在擷取聲音，請先停止再試' : String(e.message || e) };
    showAsr();
  }
});
