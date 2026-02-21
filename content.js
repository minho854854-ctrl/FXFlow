// FXFlow v3.6 - Content Script (ISOLATED world)
// 역할: background.js ↔ injected.js 메시지 브릿지 + IndexedDB 이미지 저장

(function() {
  'use strict';

  console.log('[FXFlow Content] v3.6 loaded');

  // ═══ 컨텍스트 유효성 ═══
  function isContextValid() {
    try { return !!chrome.runtime?.id; } catch { return false; }
  }

  function safeSendMessage(data) {
    if (!isContextValid()) return;
    try {
      chrome.runtime.sendMessage(data).catch(() => {});
    } catch (err) {
      console.log('[FXFlow Content] sendMessage 예외:', err.message);
    }
  }

  // ═══ IndexedDB ═══
  const DB_NAME = 'fxflow_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'images';
  let db = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      if (db) { resolve(db); return; }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(STORE_NAME)) {
          const store = d.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
          store.createIndex('promptIndex', 'promptIndex', { unique: false });
          store.createIndex('sessionId', 'sessionId', { unique: false });
        }
      };
      req.onsuccess = (e) => { db = e.target.result; resolve(db); };
      req.onerror = (e) => { console.log('[FXFlow Content] IndexedDB 오류:', e); reject(e); };
    });
  }

  async function saveImage(data) {
    try {
      const d = await openDB();
      const tx = d.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).add({
        sessionId: data.sessionId || 'default',
        promptIndex: data.promptIndex,
        prompt: data.prompt || '',
        imageIndex: data.imageIndex,
        base64: data.base64,
        timestamp: Date.now()
      });
      await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
    } catch (e) {
      console.log('[FXFlow Content] 이미지 저장 실패:', e);
    }
  }

  async function getImagesByPromptIndex(promptIndex) {
    try {
      const d = await openDB();
      const tx = d.transaction(STORE_NAME, 'readonly');
      const idx = tx.objectStore(STORE_NAME).index('promptIndex');
      const req = idx.getAll(promptIndex);
      return new Promise((res, rej) => {
        req.onsuccess = () => res(req.result || []);
        req.onerror = rej;
      });
    } catch (e) {
      console.log('[FXFlow Content] 이미지 조회 실패:', e);
      return [];
    }
  }

  async function clearImagesByPromptIndex(promptIndex) {
    try {
      const d = await openDB();
      const tx = d.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const idx = store.index('promptIndex');
      const req = idx.getAllKeys(promptIndex);
      return new Promise((res, rej) => {
        req.onsuccess = () => {
          const keys = req.result || [];
          keys.forEach(key => store.delete(key));
          tx.oncomplete = () => {
            console.log(`[FXFlow Content] prompt#${promptIndex} 이미지 ${keys.length}개 삭제`);
            res();
          };
          tx.onerror = rej;
        };
        req.onerror = rej;
      });
    } catch (e) {
      console.log('[FXFlow Content] 프롬프트별 이미지 삭제 실패:', e);
    }
  }

  async function clearAllImages() {
    try {
      const d = await openDB();
      const tx = d.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
      console.log('[FXFlow Content] IndexedDB 이미지 전체 삭제');
    } catch (e) {
      console.log('[FXFlow Content] 이미지 삭제 실패:', e);
    }
  }

  // ═══ Injected Script → Background 브릿지 ═══
  window.addEventListener('__fxflow_response', (e) => {
    let data;
    try { data = JSON.parse(e.detail); } catch { return; }

    // IMAGE_DATA는 IndexedDB에 저장하고, background에는 보내지 않음 (크기 제한 우회)
    if (data.type === 'IMAGE_DATA') {
      console.log(`[FXFlow Content] 💾 이미지 저장: prompt#${data.promptIndex} img#${data.imageIndex}`);
      saveImage(data);
      return;  // background에 전달하지 않음!
    }

    console.log(`[FXFlow Content] ← Inject: ${data.type}`);
    safeSendMessage(data);
  });

  // ═══ Background → Injected Script 브릿지 + 이미지 조회 ═══
  if (isContextValid()) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      // 생성 명령 → injected.js로 전달
      if (message.type === 'GENERATE' || message.type === 'CHECK_API') {
        console.log(`[FXFlow Content] → Inject: ${message.type}`);
        window.dispatchEvent(new CustomEvent('__fxflow_command', {
          detail: JSON.stringify(message)
        }));
        sendResponse({ forwarded: true });
        return true;
      }

      // 이미지 조회 요청 (sidepanel → background → content.js)
      if (message.type === 'GET_IMAGES') {
        console.log(`[FXFlow Content] 이미지 조회: prompt#${message.promptIndex}`);
        getImagesByPromptIndex(message.promptIndex).then(images => {
          // base64 제외한 메타만 먼저 응답
          sendResponse({
            count: images.length,
            images: images.map(img => ({
              id: img.id,
              promptIndex: img.promptIndex,
              imageIndex: img.imageIndex,
              prompt: img.prompt,
              base64: img.base64  // 1개씩 보내면 OK (개별 메시지 ~1-2MB)
            }))
          });
        }).catch(() => sendResponse({ count: 0, images: [] }));
        return true;  // 비동기 응답
      }

      // 특정 프롬프트의 이미지만 삭제 (재시도용)
      if (message.type === 'CLEAR_IMAGES_FOR_PROMPT') {
        console.log(`[FXFlow Content] 이미지 삭제: prompt#${message.promptIndex}`);
        clearImagesByPromptIndex(message.promptIndex).then(() => sendResponse({ ok: true }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      // 이미지 전체 삭제
      if (message.type === 'CLEAR_IMAGES') {
        clearAllImages().then(() => sendResponse({ ok: true }));
        return true;
      }

      if (message.type === 'PING') {
        sendResponse({ ok: true });
        return true;
      }

      sendResponse({ ignored: true });
      return true;
    });

    safeSendMessage({ type: 'CONTENT_READY' });
  }
})();
