// FXFlow v3.5.1 - Injected Script (MAIN world)
// v2.0 성공 패턴 기반으로 재작성
// 이미지 데이터는 전송하지 않음 (성공/실패 + 이미지 수만 보고)

(function () {
  'use strict';

  if (window.__fxflow_injected) return;
  window.__fxflow_injected = true;

  console.log('[FXFlow INJ] v3.5.1 Loaded (API Replay Mode)');

  // ═══ State ═══
  const originalFetch = window.fetch;

  let capturedRequest = null;  // { url, method, headers, bodyTemplate, promptPath, capturedAt }
  let apiReady = false;
  let currentPromptIndex = -1;

  // ═══ Fetch Interception ═══
  window.fetch = async function (...args) {
    const [resource, init] = args;
    const url = typeof resource === 'string' ? resource : resource?.url || '';

    // ═══ 요청(REQUEST) 캡처 ═══
    if (url.includes('aisandbox-pa.googleapis.com') && url.includes('runImageFx')) {
      try {
        // resource가 Request 객체인 경우 대응
        if (resource instanceof Request) {
          log('📋 fetch 호출: Request 객체 감지');
          const clonedReq = resource.clone();
          const bodyText = await clonedReq.text();
          const reqInit = {
            method: clonedReq.method,
            headers: clonedReq.headers,
            body: bodyText
          };
          captureRequestTemplate(url, reqInit);
        } else {
          captureRequestTemplate(url, init);
        }
      } catch (err) {
        log(`캡처 오류: ${err.message}`);
      }
    }

    // 원본 fetch 실행
    const response = await originalFetch.apply(this, args);

    return response;
  };

  // ═══ 요청 템플릿 캡처 (v2.0 방식 - 검증됨) ═══
  function captureRequestTemplate(url, init) {
    if (!init || !init.body) return;

    // 헤더 추출 (모든 형태 대응)
    const headers = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        // Headers 객체
        init.headers.forEach((value, key) => {
          headers[key] = value;
        });
      } else if (Array.isArray(init.headers)) {
        // [['key','value'], ...] 형태
        for (const [key, value] of init.headers) {
          headers[key] = value;
        }
      } else if (typeof init.headers === 'object') {
        // 일반 객체
        for (const key of Object.keys(init.headers)) {
          headers[key] = init.headers[key];
        }
      }
    }
    log(`   헤더 추출 상세: ${JSON.stringify(Object.keys(headers))}`);
    if (!headers['authorization'] && !headers['Authorization']) {
      log('   ⚠️ Authorization 헤더 없음! 리플레이 시 인증 실패 가능');
    }

    // body 파싱
    let bodyObj;
    try {
      bodyObj = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body));
    } catch (e) {
      log('Body 파싱 실패 (JSON 아님)');
      return;
    }

    // 프롬프트 텍스트 경로 찾기
    const promptPath = findPromptPath(bodyObj);

    capturedRequest = {
      url,
      method: init.method || 'POST',
      headers,
      bodyTemplate: bodyObj,  // v2.0처럼 파싱된 객체 저장!
      promptPath,
      capturedAt: Date.now()
    };
    apiReady = true;

    const promptValue = promptPath ? getNestedValue(bodyObj, promptPath) : '(경로 미발견)';
    log(`🎯 API 캡처 완료!`);
    log(`   URL: ${url.substring(0, 80)}...`);
    log(`   헤더 수: ${Object.keys(headers).length}`);
    log(`   프롬프트 경로: ${promptPath ? promptPath.join('.') : '미발견'}`);
    log(`   프롬프트 값: "${(promptValue || '').toString().substring(0, 50)}"`);
    log(`   Body 키: ${Object.keys(bodyObj).join(', ')}`);

    // content.js에 알림
    send({ type: 'API_READY', capturedAt: capturedRequest.capturedAt });
  }

  // ═══ 프롬프트 텍스트 경로 탐색 (v2.0 + 배열 지원) ═══
  function findPromptPath(obj) {
    // 1단계: 알려진 경로들 먼저 시도
    const knownPaths = [
      ['userInput', 'prompts', 0],   // ImageFX 실제 구조! 배열의 첫 번째 요소
      ['userInput', 'text'],
      ['request', 'userInput', 'text'],
      ['request', 'userInput', 'prompts', 0],
      ['prompt'],
      ['request', 'prompt'],
      ['textInput'],
      ['text'],
      ['generationRequest', 'prompt'],
      ['input', 'text'],
      ['query'],
    ];

    for (const kp of knownPaths) {
      const val = getNestedValue(obj, kp);
      if (typeof val === 'string' && val.length > 3) {
        log(`   경로 발견 (알려진): ${kp.join('.')}`);
        return kp;
      }
    }

    // 2단계: 배열 내 첫 번째 문자열 탐색
    // { userInput: { prompts: ["실제 프롬프트"] } } 패턴
    const arrayPaths = [
      ['userInput', 'prompts'],
      ['prompts'],
      ['request', 'prompts'],
    ];
    for (const ap of arrayPaths) {
      const arr = getNestedValue(obj, ap);
      if (Array.isArray(arr) && arr.length > 0 && typeof arr[0] === 'string' && arr[0].length > 3) {
        const fullPath = [...ap, 0];
        log(`   경로 발견 (배열): ${fullPath.join('.')}`);
        return fullPath;
      }
    }

    // 3단계: 폴백 - 가장 긴 문자열 값의 경로를 찾기
    const excludeKeys = new Set([
      'aspectRatio', 'ratio', 'model', 'modelVersion', 'version',
      'candidatesCount', 'count', 'seed', 'seeds', 'width', 'height',
      'steps', 'guidanceScale', 'negativePrompt', 'negative',
      'style', 'styles', 'format', 'quality', 'safety', 'filter',
      'clientContext', 'modelInput'
    ]);

    const best = { path: null, length: 0 };
    findLongestStringPath(obj, [], best, excludeKeys);
    if (best.path) {
      log(`   경로 발견 (폴백): ${best.path.join('.')}`);
    }
    return best.path;
  }

  function findLongestStringPath(obj, path, best, excludeKeys) {
    if (typeof obj === 'string') {
      // 설정값 같은 문자열은 제외
      if (obj.length > best.length && obj.length > 5 && !looksLikeConfig(obj)) {
        best.path = [...path];
        best.length = obj.length;
      }
      return;
    }
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        if (typeof obj[i] === 'string' && obj[i].length > 5 && !looksLikeConfig(obj[i])) {
          if (obj[i].length > best.length) {
            best.path = [...path, i];
            best.length = obj[i].length;
          }
        } else if (typeof obj[i] === 'object') {
          findLongestStringPath(obj[i], [...path, i], best, excludeKeys);
        }
      }
      return;
    }
    if (obj && typeof obj === 'object') {
      for (const key of Object.keys(obj)) {
        if (excludeKeys.has(key)) continue;
        findLongestStringPath(obj[key], [...path, key], best, excludeKeys);
      }
    }
  }

  function looksLikeConfig(str) {
    const s = str.toLowerCase();
    return s.startsWith('image_') || s.startsWith('model_') ||
      s.includes('aspect_ratio') || s.includes('version') ||
      /^[A-Z_]+$/.test(str) || /^\d+$/.test(str) ||
      s.includes('IMAGE_ASPECT_RATIO');
  }

  // ═══ 중첩 객체 헬퍼 (v2.0 방식) ═══
  function getNestedValue(obj, path) {
    let current = obj;
    for (const key of path) {
      if (current == null || typeof current !== 'object') return undefined;
      current = current[key];
    }
    return current;
  }

  // v2.0 방식: JSON deep copy로 안전하게 값 설정
  function setNestedValue(obj, path, value) {
    const copy = JSON.parse(JSON.stringify(obj));
    let current = copy;
    for (let i = 0; i < path.length - 1; i++) {
      if (current[path[i]] == null) return copy;
      current = current[path[i]];
    }
    current[path[path.length - 1]] = value;
    return copy;
  }

  // ═══ 직접 API 호출 (리플레이) - v2.0 성공 패턴 ═══
  async function replayGenerate(promptText) {
    if (!capturedRequest || !capturedRequest.promptPath) {
      send({ type: 'GENERATE_RESULT', success: false, error: 'no_api' });
      return;
    }

    try {
      // 1. body 복제 + 프롬프트 교체 (v2.0 방식: deep copy!)
      const newBody = setNestedValue(
        capturedRequest.bodyTemplate,
        capturedRequest.promptPath,
        promptText
      );

      const bodyStr = JSON.stringify(newBody);
      log(`📡 API 호출: "${promptText.substring(0, 50)}..."`);
      log(`   URL: ${capturedRequest.url}`);
      log(`   경로: ${capturedRequest.promptPath.join('.')}`);
      log(`   교체된 값: "${getNestedValue(newBody, capturedRequest.promptPath)?.toString().substring(0, 50)}"`);
      log(`   Body 전송 (앞 200자): ${bodyStr.substring(0, 200)}`);

      // 2. originalFetch로 직접 호출 (window.fetch가 아님! 재귀 방지)
      const response = await originalFetch(capturedRequest.url, {
        method: capturedRequest.method,
        headers: capturedRequest.headers,
        body: JSON.stringify(newBody)
      });

      // 3. 인증 만료 처리
      if (response.status === 401 || response.status === 403) {
        log('🔑 인증 만료! 재인증 필요.');
        apiReady = false;
        capturedRequest = null;
        send({ type: 'API_EXPIRED' });
        send({ type: 'GENERATE_RESULT', success: false, error: 'auth_expired' });
        return;
      }

      // 4. Rate limit
      if (response.status === 429 || response.status === 503) {
        log(`⚠️ Rate limit: ${response.status}`);
        send({ type: 'GENERATE_RESULT', success: false, error: `rate_limit_${response.status}` });
        return;
      }

      // 5. 기타 에러
      if (response.status >= 400) {
        const errText = await response.text();
        log(`❌ API 에러 ${response.status}: ${errText.substring(0, 500)}`);

        let errMsg = `http_${response.status}`;
        if (errText.includes('RESOURCE_EXHAUSTED')) {
          errMsg = 'rate_limit';
        } else if (errText.includes('PROMINENT_PEOPLE') || errText.includes('SAFETY') || errText.includes('FILTER_FAILED')) {
          errMsg = 'policy';  // 콘텐츠 정책 → 재시도 없이 스킵
        }
        send({ type: 'GENERATE_RESULT', success: false, error: errMsg });
        return;
      }

      // 6. 성공! 이미지 추출 + 전달
      const data = await response.json();
      const images = extractImages(data);

      if (images.length > 0) {
        log(`✅ 리플레이 성공: ${images.length}개 이미지`);

        // 이미지를 1개씩 별도 이벤트로 전달 (크기 분산 → 메시지 제한 우회)
        images.forEach((b64, i) => {
          send({
            type: 'IMAGE_DATA',
            promptIndex: currentPromptIndex,
            prompt: promptText,
            imageIndex: i,
            base64: b64
          });
        });

        send({ type: 'GENERATE_RESULT', success: true, imageCount: images.length });
      } else {
        log(`⚠️ 리플레이 완료: 이미지 0개 (정책 위반?)`);
        send({ type: 'GENERATE_RESULT', success: false, error: 'policy', imageCount: 0 });
      }

    } catch (err) {
      log(`❌ 리플레이 오류: ${err.message}`);

      // 네트워크 오류 → 인증 만료일 수 있음
      if (err.message.includes('Failed to fetch') || err.message.includes('NetworkError')) {
        apiReady = false;
        send({ type: 'API_EXPIRED' });
      }

      send({ type: 'GENERATE_RESULT', success: false, error: err.message });
    }
  }

  // ═══ 이미지 카운트 (v2.0 방식 + 확장) ═══
  function countImages(data) {
    if (!data || typeof data !== 'object') return 0;

    // 방법 1: imagePanels > generatedImages (v2.0에서 검증된 구조)
    if (data.imagePanels?.length > 0) {
      let count = 0;
      for (const panel of data.imagePanels) {
        // v2.0 구조: panel.generatedImages[].encodedImage
        if (Array.isArray(panel.generatedImages)) {
          for (const img of panel.generatedImages) {
            if (img.encodedImage) count++;
          }
        }
        // 대안 구조
        if (panel.generatedImage?.encodedImage) count++;
        if (panel.image?.encodedImage) count++;
      }
      if (count > 0) return count;
    }

    // 방법 2: images 배열
    if (Array.isArray(data.images)) {
      return data.images.filter(img => img?.encodedImage || img?.imageBytes).length;
    }

    // 방법 3: generatedImages 배열 (최상위)
    if (Array.isArray(data.generatedImages)) {
      return data.generatedImages.filter(img => img?.encodedImage || img?.imageBytes).length;
    }

    // 방법 4: 재귀 탐색
    return countImagesRecursive(data, 0);
  }

  function countImagesRecursive(obj, depth) {
    if (depth > 5 || !obj || typeof obj !== 'object') return 0;
    if (obj.encodedImage || obj.imageBytes) return 1;

    let total = 0;
    if (Array.isArray(obj)) {
      for (const item of obj) {
        total += countImagesRecursive(item, depth + 1);
      }
    } else {
      for (const key of Object.keys(obj)) {
        total += countImagesRecursive(obj[key], depth + 1);
      }
    }
    return total;
  }

  // ═══ 이미지 base64 추출 (v3.6 갤러리용) ═══
  function extractImages(data) {
    const images = [];
    if (!data || typeof data !== 'object') return images;

    // 방법 1: imagePanels > generatedImages (v2.0 검증됨)
    if (data.imagePanels?.length > 0) {
      for (const panel of data.imagePanels) {
        let found = false;
        if (Array.isArray(panel.generatedImages)) {
          for (const img of panel.generatedImages) {
            if (img.encodedImage) { images.push(img.encodedImage); found = true; }
          }
        }
        // 폴백: generatedImages가 없을 때만 단일 이미지 확인
        if (!found && panel.generatedImage?.encodedImage) images.push(panel.generatedImage.encodedImage);
        if (!found && panel.image?.encodedImage) images.push(panel.image.encodedImage);
      }
      if (images.length > 0) return images;
    }

    // 방법 2: images 배열
    if (Array.isArray(data.images)) {
      for (const img of data.images) {
        if (img?.encodedImage) images.push(img.encodedImage);
        else if (img?.imageBytes) images.push(img.imageBytes);
      }
      if (images.length > 0) return images;
    }

    // 방법 3: generatedImages 최상위
    if (Array.isArray(data.generatedImages)) {
      for (const img of data.generatedImages) {
        if (img?.encodedImage) images.push(img.encodedImage);
        else if (img?.imageBytes) images.push(img.imageBytes);
      }
    }

    return images;
  }

  // ═══ Command Listener ═══
  window.addEventListener('__fxflow_command', (event) => {
    try {
      const data = JSON.parse(event.detail);
      log(`명령 수신: ${data.type}`);

      if (data.type === 'GENERATE') {
        currentPromptIndex = data.promptIndex ?? -1;
        replayGenerate(data.prompt);
      }

      if (data.type === 'CHECK_API') {
        send({
          type: 'API_STATUS',
          ready: apiReady,
          url: capturedRequest?.url?.substring(0, 60) || null
        });
      }
    } catch (err) {
      log(`명령 처리 오류: ${err.message}`);
      send({ type: 'GENERATE_RESULT', success: false, error: 'command_error: ' + err.message });
    }
  });

  // ═══ Utilities ═══
  function send(data) {
    window.dispatchEvent(new CustomEvent('__fxflow_response', {
      detail: JSON.stringify(data)
    }));
  }
  function log(msg) { console.log(`[FXFlow INJ] ${msg}`); }

  log('초기화 완료. ImageFX에서 이미지를 한 번 생성하면 API가 캡처됩니다.');
})();
