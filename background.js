// FXFlow v3.5.1 - Service Worker (background.js)
// 역할: 큐 관리 + API 상태 관리 + 상태 브로드캐스트 (이미지 데이터 없음)

console.log('[FXFlow BG] v3.5.1 loaded');

// ═══ State ═══
let queue = {
  status: 'idle',    // idle | running | paused | stopped
  prompts: [],
  currentIndex: 0,
  results: [],       // 'pending' | 'generating' | 'success' | 'error'
  errors: []
};

let apiReady = false;
let imageTabId = null;
let pendingResult = null;
let retryCount = {};
const MAX_RETRIES = 2;
const DELAY_BETWEEN = 5000;

// ═══ Side Panel 설정 ═══
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ═══ 탭 감지 ═══
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' && tab.url?.includes('labs.google/fx')) {
    imageTabId = tabId;
    console.log('[FXFlow BG] ImageFX 탭 감지:', tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === imageTabId) {
    imageTabId = null;
    apiReady = false;
    broadcastState();
  }
});

// ═══ ImageFX 탭 찾기 ═══
async function findImageFxTab() {
  const patterns = [
    'https://labs.google/fx/*/tools/image-fx*',
    'https://labs.google/fx/tools/image-fx*',
    'https://labs.google/fx/*'
  ];
  for (const p of patterns) {
    try {
      const tabs = await chrome.tabs.query({ url: p });
      if (tabs.length > 0) {
        imageTabId = tabs[0].id;
        return tabs[0];
      }
    } catch (e) {}
  }
  // fallback
  try {
    const all = await chrome.tabs.query({});
    for (const t of all) {
      if (t.url?.includes('labs.google') && t.url?.includes('image-fx')) {
        imageTabId = t.id;
        return t;
      }
    }
  } catch (e) {}
  return null;
}

// ═══ Content Script(탭)에 메시지 전송 ═══
async function sendToTab(message) {
  if (!imageTabId) {
    const tab = await findImageFxTab();
    if (!tab) {
      console.log('[FXFlow BG] ImageFX 탭 없음');
      return null;
    }
  }

  try {
    const resp = await chrome.tabs.sendMessage(imageTabId, message);
    console.log(`[FXFlow BG] → Tab 응답:`, JSON.stringify(resp));
    return resp;
  } catch (e) {
    console.log('[FXFlow BG] 탭 메시지 에러:', e.message);
    // content script 주입 시도
    try {
      await chrome.scripting.executeScript({ target: { tabId: imageTabId }, files: ['content.js'] });
      await sleep(1000);
      const resp = await chrome.tabs.sendMessage(imageTabId, message);
      console.log(`[FXFlow BG] → Tab 재시도 응답:`, JSON.stringify(resp));
      return resp;
    } catch (e2) {
      console.log('[FXFlow BG] 재시도도 실패:', e2.message);
      return null;
    }
  }
}

// ═══ 상태 브로드캐스트 (sidepanel에만) ═══
function broadcastState() {
  const msg = {
    type: 'STATE_UPDATE',
    queue: {
      status: queue.status,
      prompts: [...queue.prompts],
      currentIndex: queue.currentIndex,
      results: [...queue.results],
      errors: [...queue.errors]
    },
    apiReady
  };
  // chrome.runtime.sendMessage는 sidepanel + content.js 모두에게 감
  // content.js는 무시하도록 처리됨 (sendResponse({ ignored: true }))
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function notify(text) {
  chrome.runtime.sendMessage({ type: 'NOTIFICATION', text }).catch(() => {});
}

// ═══ 메시지 수신 ═══
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  console.log(`[FXFlow BG] ← 메시지: ${msg.type}`, sender.tab ? `(탭 ${sender.tab.id})` : '(내부)');

  // ─── injected.js에서 온 응답 (content.js 경유) ───
  if (msg.type === 'API_READY') {
    apiReady = true;
    if (sender.tab) imageTabId = sender.tab.id;
    console.log('[FXFlow BG] ✅ API 준비 완료!');
    broadcastState();
    notify('API 캡처 완료! 배치 생성을 시작할 수 있습니다.');
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'API_EXPIRED') {
    apiReady = false;
    console.log('[FXFlow BG] ⚠️ API 만료');
    broadcastState();
    notify('API 인증 만료. ImageFX에서 수동으로 한 번 생성해주세요.');
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'API_STATUS') {
    apiReady = msg.ready;
    console.log(`[FXFlow BG] API 상태: ${msg.ready ? '준비됨' : '미준비'}`);
    broadcastState();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'GENERATE_RESULT') {
    console.log('[FXFlow BG] 📨 생성 결과:', JSON.stringify(msg));
    pendingResult = msg;
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'CONTENT_READY') {
    if (sender.tab) imageTabId = sender.tab.id;
    console.log('[FXFlow BG] Content script 준비 (탭:', imageTabId, ')');
    // API 상태 확인 요청
    sendToTab({ type: 'CHECK_API' });
    sendResponse({ ok: true });
    return true;
  }

  // ─── Sidepanel에서 온 명령 ───
  if (msg.type === 'START_GENERATION') {
    const prompts = msg.prompts;
    if (!prompts?.length) { sendResponse({ ok: false }); return true; }

    if (!apiReady) {
      notify('API가 아직 캡처되지 않았습니다. ImageFX에서 이미지를 수동으로 한 번 생성해주세요.');
      sendResponse({ ok: false });
      return true;
    }

    queue = {
      status: 'running',
      prompts,
      currentIndex: 0,
      results: prompts.map(() => 'pending'),
      errors: []
    };
    retryCount = {};
    console.log(`[FXFlow BG] 🚀 배치 시작: ${prompts.length}개 프롬프트`);
    broadcastState();
    processNext();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'PAUSE_GENERATION') {
    if (queue.status === 'running') queue.status = 'paused';
    broadcastState();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'RESUME_GENERATION') {
    if (queue.status === 'paused') {
      queue.status = 'running';
      broadcastState();
      processNext();
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'STOP_GENERATION') {
    queue.status = 'stopped';
    if (queue.results[queue.currentIndex] === 'generating') {
      queue.results[queue.currentIndex] = 'error';
      queue.errors.push({
        index: queue.currentIndex,
        prompt: queue.prompts[queue.currentIndex],
        error: '사용자가 중지함'
      });
    }
    broadcastState();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'CLEAR') {
    queue = { status: 'idle', prompts: [], currentIndex: 0, results: [], errors: [] };
    retryCount = {};
    apiReady = false;
    broadcastState();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'GET_STATE') {
    sendResponse({ queue: { ...queue }, apiReady });
    return true;
  }

  // ─── 개별 재시도 ───
  if (msg.type === 'RETRY_SINGLE') {
    const idx = msg.promptIndex;
    if (queue.status === 'running') {
      notify('생성 중에는 재시도할 수 없습니다.');
      sendResponse({ ok: false });
      return true;
    }
    if (idx < 0 || idx >= queue.prompts.length) {
      sendResponse({ ok: false });
      return true;
    }

    // apiReady가 false이면 content.js에 확인 요청 (Service Worker 재시작 시 변수 초기화됨)
    if (!apiReady) {
      console.log('[FXFlow BG] apiReady=false, content.js에 API 상태 확인 요청...');
      (async () => {
        await sendToTab({ type: 'CHECK_API' });
        await sleep(1500);  // API_STATUS 응답 대기
        if (!apiReady) {
          notify('API가 아직 캡처되지 않았습니다. ImageFX에서 이미지를 한 번 생성해주세요.');
          broadcastState();
        } else {
          console.log('[FXFlow BG] API 확인 완료! 재시도 진행');
          notify(`#${idx + 1} 재시도 시작...`);
          executeRetry(idx);
        }
      })();
      sendResponse({ ok: true, reason: 'checking_api' });
      return true;
    }

    // 에러 목록에서 해당 인덱스 제거
    queue.errors = queue.errors.filter(e => e.index !== idx);
    queue.results[idx] = 'generating';
    queue.status = 'running';
    broadcastState();
    sendResponse({ ok: true });

    executeRetry(idx);
    return true;
  }

  // ─── 갤러리: 이미지 조회/삭제 → content.js로 중계 ───
  if (msg.type === 'GET_IMAGES') {
    sendToTab(msg).then(resp => {
      sendResponse(resp || { count: 0, images: [] });
    }).catch(() => sendResponse({ count: 0, images: [] }));
    return true;
  }

  if (msg.type === 'CLEAR_IMAGES') {
    sendToTab(msg).then(resp => sendResponse(resp || { ok: false }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  // 알 수 없는 메시지도 응답
  sendResponse({ ok: false, unknown: msg.type });
  return true;
});

// ═══ 개별 재시도 실행 ═══
async function executeRetry(idx) {
  const prompt = queue.prompts[idx];
  console.log(`[FXFlow BG] 🔄 재시도 #${idx + 1}: "${prompt.substring(0, 50)}"`);

  // 상태 업데이트
  queue.errors = queue.errors.filter(e => e.index !== idx);
  queue.results[idx] = 'generating';
  queue.status = 'running';
  broadcastState();

  try {
    // 기존 이미지 삭제 (실패해도 계속 진행)
    await sendToTab({ type: 'CLEAR_IMAGES_FOR_PROMPT', promptIndex: idx }).catch(() => {});
    await sleep(500);

    // 생성 요청
    pendingResult = null;
    const resp = await sendToTab({ type: 'GENERATE', prompt, promptIndex: idx });
    console.log(`[FXFlow BG] 재시도 sendToTab 결과:`, JSON.stringify(resp));

    if (!resp || !resp.forwarded) {
      console.log('[FXFlow BG] ❌ 재시도 탭 전달 실패');
      queue.results[idx] = 'error';
      queue.errors.push({ index: idx, prompt, error: 'ImageFX 탭 연결 실패' });
      queue.status = 'idle';
      broadcastState();
      notify(`#${idx + 1} 재시도 실패: 탭 연결 오류`);
      return;
    }

    console.log('[FXFlow BG] 재시도 결과 대기 중...');
    const result = await waitForResult(120000);
    console.log(`[FXFlow BG] 재시도 결과:`, JSON.stringify(result));

    if (result?.success) {
      queue.results[idx] = 'success';
      console.log(`[FXFlow BG] ✅ 재시도 #${idx + 1} 성공 (${result.imageCount || '?'}개)`);
      notify(`#${idx + 1} 재시도 성공!`);
    } else {
      queue.results[idx] = 'error';
      queue.errors.push({ index: idx, prompt, error: result?.error || '알 수 없는 오류' });
      console.log(`[FXFlow BG] ❌ 재시도 #${idx + 1} 실패: ${result?.error || 'unknown'}`);
      notify(`#${idx + 1} 재시도 실패: ${result?.error || '오류'}`);
    }
  } catch (e) {
    console.log(`[FXFlow BG] 재시도 예외:`, e);
    queue.results[idx] = 'error';
    queue.errors.push({ index: idx, prompt, error: '재시도 중 오류 발생' });
    notify(`#${idx + 1} 재시도 중 오류 발생`);
  }

  queue.status = 'idle';
  broadcastState();
}

// ═══ 큐 처리 ═══
async function processNext() {
  if (queue.status !== 'running') return;

  const idx = queue.currentIndex;
  if (idx >= queue.prompts.length) {
    queue.status = 'idle';
    broadcastState();
    const sc = queue.results.filter(r => r === 'success').length;
    const ec = queue.errors.length;
    notify(`완료! 성공 ${sc}개, 실패 ${ec}개`);
    return;
  }

  const prompt = queue.prompts[idx];
  queue.results[idx] = 'generating';
  broadcastState();

  console.log(`[FXFlow BG] ▶ [${idx + 1}/${queue.prompts.length}]: "${prompt.substring(0, 50)}"`);

  // 생성 명령 전송
  pendingResult = null;
  const resp = await sendToTab({ type: 'GENERATE', prompt, promptIndex: idx });

  console.log(`[FXFlow BG] sendToTab 결과:`, JSON.stringify(resp));

  if (!resp || !resp.forwarded) {
    console.log('[FXFlow BG] ❌ 탭 전달 실패! resp:', JSON.stringify(resp));
    queue.results[idx] = 'error';
    queue.errors.push({ index: idx, prompt, error: 'ImageFX 탭 연결 실패' });
    advanceNext();
    return;
  }

  console.log('[FXFlow BG] ⏳ 결과 대기 시작...');

  // 결과 대기 (최대 120초)
  const result = await waitForResult(120000);

  console.log(`[FXFlow BG] 대기 완료, result:`, JSON.stringify(result));

  if (queue.status !== 'running') return;

  if (result?.success) {
    queue.results[idx] = 'success';
    console.log(`[FXFlow BG] ✅ #${idx + 1} 성공 (이미지 ${result.imageCount || '?'}개)`);
    advanceNext();
  } else if (result?.error === 'policy' && result?.imageCount === 0) {
    // 200 OK인데 이미지 0개 → 재시도 가치 있음
    const tries = retryCount[idx] || 0;
    if (tries < MAX_RETRIES) {
      retryCount[idx] = tries + 1;
      console.log(`[FXFlow BG] 🔄 #${idx + 1} 이미지 0개, 재시도 ${retryCount[idx]}/${MAX_RETRIES}`);
      queue.results[idx] = 'pending';
      broadcastState();
      notify(`#${idx + 1} 이미지 0개 - 재시도 ${retryCount[idx]}/${MAX_RETRIES}`);
      await sleep(DELAY_BETWEEN);
      processNext();
    } else {
      queue.results[idx] = 'error';
      queue.errors.push({ index: idx, prompt, error: `이미지 0개 (${MAX_RETRIES}회 재시도 실패)` });
      advanceNext();
    }
  } else if (result?.error === 'policy') {
    // 400 에러 (인물 필터 등) → 재시도 의미 없음, 바로 스킵
    queue.results[idx] = 'error';
    queue.errors.push({ index: idx, prompt, error: '콘텐츠 정책 위반 (인물/안전 필터)' });
    console.log(`[FXFlow BG] ⛔ #${idx + 1} 정책 필터 → 스킵`);
    advanceNext();
  } else if (result?.error === 'auth_expired') {
    queue.results[idx] = 'error';
    queue.errors.push({ index: idx, prompt, error: 'API 인증 만료' });
    queue.status = 'stopped';
    apiReady = false;
    broadcastState();
    notify('API 인증 만료. ImageFX에서 수동으로 한 번 생성해주세요.');
  } else {
    queue.results[idx] = 'error';
    queue.errors.push({ index: idx, prompt, error: result?.error || '알 수 없는 오류' });
    console.log(`[FXFlow BG] ❌ #${idx + 1} 실패: ${result?.error || 'unknown'}`);
    advanceNext();
  }
}

function advanceNext() {
  queue.currentIndex++;
  broadcastState();

  if (queue.currentIndex >= queue.prompts.length) {
    queue.status = 'idle';
    broadcastState();
    const sc = queue.results.filter(r => r === 'success').length;
    const ec = queue.errors.length;
    notify(`완료! 성공 ${sc}개, 실패 ${ec}개`);
    return;
  }

  if (queue.status === 'running') {
    setTimeout(() => processNext(), DELAY_BETWEEN);
  }
}

// ═══ 결과 대기 ═══
function waitForResult(timeout) {
  return new Promise(resolve => {
    const start = Date.now();
    const check = setInterval(() => {
      if (pendingResult) {
        clearInterval(check);
        const r = pendingResult;
        pendingResult = null;
        resolve(r);
        return;
      }
      if (Date.now() - start > timeout) {
        clearInterval(check);
        console.log('[FXFlow BG] ⏰ 타임아웃!');
        resolve({ success: false, error: 'timeout' });
      }
    }, 500);
  });
}

// ═══ 유틸리티 ═══
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
