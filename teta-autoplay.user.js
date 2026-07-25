// ==UserScript==
// @name         TETA 课程目录连续播放
// @namespace    https://teta.ncet.edu.cn/
// @version      1.0.0
// @description  当前视频自然播放结束后，按左侧课程目录顺序打开并播放下一条。
// @author       Codex
// @match        https://teta.ncet.edu.cn/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(() => {
  'use strict';

  if (window.top !== window.self) return;

  const BLOCKED_PAGE_RE = /(?:^|[\/#?=._-])(login|captcha|verify|exam|test|quiz|homework)(?:$|[\/#?=._-])/i;
  const pageAddress = `${location.pathname}${location.search}${location.hash}`;
  if (BLOCKED_PAGE_RE.test(pageAddress)) return;

  const SCRIPT_NAME = 'TETA 连续播放';
  const STORAGE_ENABLED = 'teta-autoplay:enabled';
  const SESSION_PREFIX = 'teta-autoplay:lesson:';
  const SESSION_PENDING = 'teta-autoplay:pending-autoplay';
  const STATUS_ID = 'teta-autoplay-status';

  // 测试页可以缩短等待时间；真实页面不会定义该对象。
  const testConfig = globalThis.__TETA_AUTOPLAY_TEST_CONFIG__ || {};
  const CONFIG = Object.freeze({
    saveDelayMs: positiveNumber(testConfig.saveDelayMs, 3000),
    transitionTimeoutMs: positiveNumber(testConfig.transitionTimeoutMs, 15000),
    mediaTimeoutMs: positiveNumber(testConfig.mediaTimeoutMs, 15000),
    scanIntervalMs: positiveNumber(testConfig.scanIntervalMs, 1000),
    pendingMaxAgeMs: positiveNumber(testConfig.pendingMaxAgeMs, 45000),
  });

  const state = {
    enabled: false,
    generation: 0,
    transitioning: false,
    boundVideo: null,
    endedHandler: null,
    scanTimer: 0,
    observer: null,
    observerTimer: 0,
    statusRoot: null,
    statusText: null,
    manualButton: null,
    manualVideo: null,
  };

  registerMenus();
  void initialize();

  async function initialize() {
    state.enabled = Boolean(await getStoredValue(STORAGE_ENABLED, false));
    if (state.enabled) {
      await startAutomation();
    }
  }

  function positiveNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : fallback;
  }

  async function getStoredValue(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') {
        return await Promise.resolve(GM_getValue(key, fallback));
      }
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (error) {
      console.warn(`[${SCRIPT_NAME}] 读取本地设置失败`, error);
      return fallback;
    }
  }

  async function setStoredValue(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        await Promise.resolve(GM_setValue(key, value));
      } else {
        localStorage.setItem(key, JSON.stringify(value));
      }
    } catch (error) {
      console.warn(`[${SCRIPT_NAME}] 保存本地设置失败`, error);
    }
  }

  function registerMenus() {
    if (typeof GM_registerMenuCommand !== 'function') return;

    GM_registerMenuCommand('▶ 开启连续播放', () => void enableFromMenu());
    GM_registerMenuCommand('⏸ 暂停连续播放', () => void stopAutomation('已暂停连续播放', true));
    GM_registerMenuCommand('🧪 测试当前标题与下一课程', testCurrentPage);
    GM_registerMenuCommand('↺ 清除运行状态', () => void clearRuntimeState());
  }

  async function enableFromMenu() {
    state.enabled = true;
    await setStoredValue(STORAGE_ENABLED, true);
    await startAutomation();
  }

  async function startAutomation() {
    state.generation += 1;
    state.enabled = true;
    ensureStatusUi();
    setStatus('waiting', '正在查找当前任务和播放器…');

    cleanupWatchers();
    installWatchers();
    refreshVideoBinding();

    const pending = readPendingNavigation();
    if (pending) {
      void resumePendingAutoplay(pending, state.generation);
    } else if (state.boundVideo) {
      setStatus('waiting', '等待当前视频自然播放结束');
    }
  }

  async function stopAutomation(message, persistDisabled = false, statusKind = 'paused') {
    state.enabled = false;
    state.generation += 1;
    state.transitioning = false;
    hideManualPlayButton();
    cleanupWatchers();

    if (persistDisabled) {
      await setStoredValue(STORAGE_ENABLED, false);
    }

    ensureStatusUi();
    setStatus(statusKind, message || '已暂停');
  }

  async function pauseWithError(message) {
    console.warn(`[${SCRIPT_NAME}] ${message}`);
    await stopAutomation(message, true, 'warning');
  }

  async function clearRuntimeState() {
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (key && (key.startsWith(SESSION_PREFIX) || key === SESSION_PENDING)) {
        sessionStorage.removeItem(key);
      }
    }

    await stopAutomation('运行状态已清除，请重新开启', true);
  }

  function installWatchers() {
    state.scanTimer = window.setInterval(refreshVideoBinding, CONFIG.scanIntervalMs);

    if (document.documentElement && typeof MutationObserver === 'function') {
      state.observer = new MutationObserver(() => {
        window.clearTimeout(state.observerTimer);
        state.observerTimer = window.setTimeout(refreshVideoBinding, 250);
      });
      state.observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  function cleanupWatchers() {
    if (state.scanTimer) window.clearInterval(state.scanTimer);
    if (state.observerTimer) window.clearTimeout(state.observerTimer);
    state.scanTimer = 0;
    state.observerTimer = 0;

    state.observer?.disconnect();
    state.observer = null;
    unbindVideo();
  }

  function refreshVideoBinding() {
    if (!state.enabled) return;

    const result = findLargestVisibleVideo();
    if (!result.video) {
      if (!state.transitioning && !state.manualVideo) {
        const suffix = result.inaccessibleFrames > 0 ? '（检测到不可访问的跨域播放框架）' : '';
        setStatus('warning', `未找到可访问的 HTML5 播放器${suffix}`);
      }
      return;
    }

    if (state.boundVideo === result.video) return;

    unbindVideo();
    state.boundVideo = result.video;
    state.endedHandler = () => {
      if (!state.enabled || state.transitioning) return;
      if (!isNaturallyEnded(result.video)) return;
      void handleVideoEnded(result.video, state.generation);
    };
    state.boundVideo.addEventListener('ended', state.endedHandler);

    if (!state.transitioning && !state.manualVideo) {
      setStatus('waiting', '已连接播放器，等待视频自然结束');
    }
  }

  function unbindVideo() {
    if (state.boundVideo && state.endedHandler) {
      state.boundVideo.removeEventListener('ended', state.endedHandler);
    }
    state.boundVideo = null;
    state.endedHandler = null;
  }

  function isNaturallyEnded(video) {
    if (!video || video.ended !== true) return false;
    const duration = Number(video.duration);
    const currentTime = Number(video.currentTime);
    return !Number.isFinite(duration) || duration <= 0 || currentTime >= duration - 0.75;
  }

  async function handleVideoEnded(video, generation) {
    if (!state.enabled || state.transitioning || generation !== state.generation) return;

    const task = findCurrentTask();
    if (!task.ok) {
      await pauseWithError(task.message);
      return;
    }

    const lessonKey = buildLessonKey(task.title);
    const handledKey = `${SESSION_PREFIX}${lessonKey}`;
    if (sessionStorage.getItem(handledKey)) return;

    state.transitioning = true;
    sessionStorage.setItem(handledKey, new Date().toISOString());
    setStatus('switching', '视频已结束，等待平台保存进度…');

    if (!(await delayWithGeneration(CONFIG.saveDelayMs, generation))) return;

    const taskAfterDelay = findCurrentTask();
    if (!taskAfterDelay.ok || normalizeTitle(taskAfterDelay.title) !== normalizeTitle(task.title)) {
      state.transitioning = false;
      await pauseWithError('等待期间当前任务已变化，已停止自动点击');
      return;
    }

    const navigation = findNextCourse(task.title);
    if (!navigation.ok) {
      state.transitioning = false;
      await pauseWithError(navigation.message);
      return;
    }

    if (!navigation.next) {
      state.transitioning = false;
      await stopAutomation('课程列表已完成', true, 'complete');
      return;
    }

    const pending = {
      createdAt: Date.now(),
      previousTaskKey: normalizeTitle(task.title),
      previousTaskTitle: task.title,
      nextTaskTitle: navigation.nextTitle,
      previousMediaIdentity: getMediaIdentity(video),
    };
    writePendingNavigation(pending);

    setStatus('switching', `正在打开：${navigation.nextTitle}`);
    clickCourseControl(navigation.next);

    const nextTask = await waitForValue(
      () => {
        const candidate = findCurrentTask();
        return candidate.ok && normalizeTitle(candidate.title) !== pending.previousTaskKey ? candidate : null;
      },
      CONFIG.transitionTimeoutMs,
      generation,
    );

    if (!nextTask) {
      clearPendingNavigation();
      state.transitioning = false;
      await pauseWithError('15 秒内未检测到课程切换，已暂停');
      return;
    }

    await autoplayCurrentTask(generation, pending, video);
  }

  async function resumePendingAutoplay(pending, generation) {
    if (Date.now() - pending.createdAt > CONFIG.pendingMaxAgeMs) {
      clearPendingNavigation();
      return;
    }

    state.transitioning = true;
    setStatus('switching', '检测到上一课的切换记录，正在续播…');

    const nextTask = await waitForValue(
      () => {
        const candidate = findCurrentTask();
        return candidate.ok && normalizeTitle(candidate.title) !== pending.previousTaskKey ? candidate : null;
      },
      CONFIG.transitionTimeoutMs,
      generation,
    );

    if (!nextTask) {
      clearPendingNavigation();
      state.transitioning = false;
      await pauseWithError('重新加载后未确认课程已切换，已暂停');
      return;
    }

    await autoplayCurrentTask(generation, pending, null);
  }

  async function autoplayCurrentTask(generation, pending, previousVideo) {
    const videoResult = await waitForValue(
      () => {
        const result = findLargestVisibleVideo();
        if (!result.video) return null;

        const mediaChanged = getMediaIdentity(result.video) !== (pending.previousMediaIdentity || '');
        const elementChanged = previousVideo && result.video !== previousVideo;
        const playerReset = result.video.ended !== true;
        return mediaChanged || elementChanged || playerReset ? result : null;
      },
      CONFIG.mediaTimeoutMs,
      generation,
    );

    clearPendingNavigation();
    state.transitioning = false;

    if (!videoResult?.video) {
      const current = findLargestVisibleVideo();
      const suffix = current.inaccessibleFrames > 0 ? '，播放器可能位于跨域框架中' : '';
      await pauseWithError(`切换后未找到可访问的播放器${suffix}`);
      return;
    }

    refreshVideoBinding();
    await tryPlayVideo(videoResult.video, generation);
  }

  async function tryPlayVideo(video, generation) {
    if (!state.enabled || generation !== state.generation) return;

    await waitForMediaReady(video, Math.min(CONFIG.mediaTimeoutMs, 10000), generation);
    if (!state.enabled || generation !== state.generation) return;

    try {
      await Promise.resolve(video.play());
      await delayWithGeneration(250, generation);
      if (video.paused && !video.ended) {
        throw new Error('播放器仍处于暂停状态');
      }
      hideManualPlayButton();
      setStatus('waiting', '下一课已开始播放');
    } catch (error) {
      console.warn(`[${SCRIPT_NAME}] 浏览器未允许自动播放`, error);
      showManualPlayButton(video);
      setStatus('warning', '自动播放失败，请点击“继续播放”');
    }
  }

  async function waitForMediaReady(video, timeoutMs, generation) {
    if (video.readyState >= 2) return true;

    return new Promise((resolve) => {
      let finished = false;
      const finish = (value) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timeout);
        video.removeEventListener('loadedmetadata', onReady);
        video.removeEventListener('canplay', onReady);
        resolve(value);
      };
      const onReady = () => finish(true);
      const timeout = window.setTimeout(() => finish(false), timeoutMs);

      video.addEventListener('loadedmetadata', onReady, { once: true });
      video.addEventListener('canplay', onReady, { once: true });

      if (!state.enabled || generation !== state.generation) finish(false);
    });
  }

  function findCurrentTask() {
    const candidates = [];
    const selector = 'h1,h2,h3,h4,h5,h6,div,span,p,td,th,strong,b,label';

    for (const element of document.querySelectorAll(selector)) {
      if (!isDisplayed(element)) continue;

      const directText = normalizeDisplayText(
        [...element.childNodes]
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.nodeValue || '')
          .join(' '),
      );
      const totalText = normalizeDisplayText(element.textContent || '');
      const texts = new Set([directText]);
      if (totalText.length <= 220 && element.childElementCount <= 8) texts.add(totalText);

      for (const text of texts) {
        const match = text.match(/(?:^|\s)当前任务\s*[:：]\s*(.+)$/);
        const title = normalizeDisplayText(match?.[1] || '');
        if (!title || title.length > 180) continue;

        const rect = element.getBoundingClientRect();
        const score =
          (directText.includes('当前任务') ? 10 : 0) +
          (/^H[1-6]$/.test(element.tagName) ? 4 : 0) +
          (rect.top >= 0 && rect.top < window.innerHeight / 2 ? 2 : 0) -
          Math.min(element.childElementCount, 5);
        candidates.push({ element, title, score });
      }
    }

    if (candidates.length === 0) {
      return { ok: false, message: '未找到顶部“当前任务：课程名称”' };
    }

    candidates.sort((a, b) => b.score - a.score || a.title.length - b.title.length);
    const best = candidates[0];
    const competingTitles = new Set(
      candidates.filter((item) => item.score === best.score).map((item) => normalizeTitle(item.title)),
    );
    if (competingTitles.size > 1) {
      return { ok: false, message: '页面上出现多个不同的“当前任务”，无法安全判断' };
    }

    return { ok: true, title: best.title, element: best.element };
  }

  function findNextCourse(currentTitle) {
    const currentResult = findCurrentCourseControl(currentTitle);
    if (!currentResult.ok) return currentResult;

    const current = currentResult.control;
    const listResult = findStructuredCourseList(current);
    if (!listResult.ok) return listResult;

    return {
      ok: true,
      current,
      next: listResult.next,
      nextTitle: listResult.next ? getControlTitle(listResult.next) : '',
      source: listResult.source,
    };
  }

  function findCurrentCourseControl(currentTitle) {
    const key = normalizeTitle(currentTitle);
    const controls = getVisibleControls(document).filter((element) => normalizeTitle(getControlTitle(element)) === key);

    if (controls.length === 0) {
      return { ok: false, message: `左侧目录中未找到同名课程：${currentTitle}` };
    }
    if (controls.length > 1) {
      return { ok: false, message: `左侧目录中找到 ${controls.length} 个同名课程，已停止以避免误点` };
    }

    return { ok: true, control: controls[0] };
  }

  function findStructuredCourseList(current) {
    const currentItem = current.closest('li');
    const semanticList = current.closest('ul,ol');

    if (currentItem && semanticList && semanticList.contains(currentItem)) {
      const items = [...semanticList.children].filter((element) => element.tagName === 'LI');
      const currentIndex = items.indexOf(currentItem);
      if (currentIndex >= 0) {
        for (let index = currentIndex + 1; index < items.length; index += 1) {
          const next = pickCourseControl(items[index], current);
          if (next) return { ok: true, next, source: semanticList };
        }
        return { ok: true, next: null, source: semanticList };
      }
    }

    if (currentItem?.parentElement) {
      const siblings = [...currentItem.parentElement.children];
      const currentIndex = siblings.indexOf(currentItem);
      for (let index = currentIndex + 1; index < siblings.length; index += 1) {
        const next = pickCourseControl(siblings[index], current);
        if (next) return { ok: true, next, source: currentItem.parentElement };
      }
      if (siblings.length >= 2) return { ok: true, next: null, source: currentItem.parentElement };
    }

    let ancestor = current.parentElement;
    for (let depth = 0; ancestor && ancestor !== document.body && depth < 6; depth += 1, ancestor = ancestor.parentElement) {
      const controls = getVisibleControls(ancestor).filter((candidate) => sameControlFamily(current, candidate));
      const currentIndex = controls.indexOf(current);
      if (currentIndex < 0 || controls.length < 2) continue;

      const next = controls.slice(currentIndex + 1).find((candidate) => isPlausibleCourseControl(candidate));
      return { ok: true, next: next || null, source: ancestor };
    }

    return { ok: false, message: '已找到当前课程，但无法确认它所在的课程列表结构' };
  }

  function pickCourseControl(container, current) {
    const controls = getVisibleControls(container).filter((candidate) => isPlausibleCourseControl(candidate));
    if (controls.length === 0) return null;

    const sameFamily = controls.filter((candidate) => sameControlFamily(current, candidate));
    if (sameFamily.length === 1) return sameFamily[0];
    if (sameFamily.length > 1) return null;
    return controls.length === 1 ? controls[0] : null;
  }

  function getVisibleControls(root) {
    const controls = [];
    if (root.matches?.('a[href],a[onclick],[role="link"],button[onclick]')) controls.push(root);
    controls.push(...root.querySelectorAll('a[href],a[onclick],[role="link"],button[onclick]'));
    return controls.filter((element) => isDisplayed(element) && isPlausibleCourseControl(element));
  }

  function isPlausibleCourseControl(element) {
    const title = getControlTitle(element);
    if (!title || normalizeTitle(title).length < 3) return false;
    return !/^(学习内容|视频观看|讨论区|返回|首页)$/.test(normalizeDisplayText(title));
  }

  function sameControlFamily(current, candidate) {
    if (current === candidate) return true;
    if (current.tagName !== candidate.tagName) return false;

    const currentClasses = [...current.classList];
    const candidateClasses = new Set(candidate.classList);
    if (currentClasses.length > 0) {
      return currentClasses.some((className) => candidateClasses.has(className));
    }

    const currentParent = current.parentElement;
    const candidateParent = candidate.parentElement;
    return Boolean(currentParent && candidateParent && currentParent.tagName === candidateParent.tagName);
  }

  function getControlTitle(element) {
    const values = [
      element.getAttribute('title') || '',
      element.getAttribute('aria-label') || '',
      element.textContent || '',
    ]
      .map(normalizeDisplayText)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    return values[0] || '';
  }

  function clickCourseControl(control) {
    try {
      control.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch {
      // 某些旧浏览器不支持带参数的 scrollIntoView，不影响点击。
    }
    control.click();
  }

  function findLargestVisibleVideo() {
    const documents = [];
    const visited = new Set();
    const frameStats = { inaccessible: 0 };
    collectAccessibleDocuments(document, documents, visited, frameStats, 0);

    const videos = [];
    for (const doc of documents) {
      for (const video of doc.querySelectorAll('video')) {
        if (!isDisplayed(video)) continue;
        const rect = video.getBoundingClientRect();
        videos.push({ video, area: Math.max(0, rect.width) * Math.max(0, rect.height) });
      }
    }

    videos.sort((a, b) => b.area - a.area);
    return { video: videos[0]?.video || null, inaccessibleFrames: frameStats.inaccessible };
  }

  function getMediaIdentity(video) {
    if (!video) return '';
    const sourceElement = video.querySelector?.('source[src]');
    return String(video.currentSrc || video.getAttribute('src') || sourceElement?.getAttribute('src') || '');
  }

  function collectAccessibleDocuments(doc, output, visited, frameStats, depth) {
    if (!doc || visited.has(doc) || depth > 5) return;
    visited.add(doc);
    output.push(doc);

    for (const frame of doc.querySelectorAll('iframe,frame')) {
      try {
        const childDocument = frame.contentDocument;
        if (childDocument?.documentElement) {
          collectAccessibleDocuments(childDocument, output, visited, frameStats, depth + 1);
        } else {
          frameStats.inaccessible += 1;
        }
      } catch {
        frameStats.inaccessible += 1;
      }
    }
  }

  function isDisplayed(element) {
    if (!element?.isConnected) return false;
    const view = element.ownerDocument?.defaultView;
    if (!view) return false;

    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function normalizeDisplayText(value) {
    return String(value || '')
      .normalize('NFKC')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeTitle(value) {
    return normalizeDisplayText(value)
      .replace(/^当前任务\s*[:：]?\s*/, '')
      .replace(/[\s,.，。!！?？、:：;；“”"'‘’《》〈〉【】\[\]()（）—–_\-]/g, '')
      .toLowerCase();
  }

  function buildLessonKey(title) {
    return `${location.pathname}${location.search}|${normalizeTitle(title)}`;
  }

  function writePendingNavigation(value) {
    sessionStorage.setItem(SESSION_PENDING, JSON.stringify(value));
  }

  function readPendingNavigation() {
    try {
      const raw = sessionStorage.getItem(SESSION_PENDING);
      if (!raw) return null;
      const value = JSON.parse(raw);
      if (!value || !Number.isFinite(value.createdAt) || !value.previousTaskKey) return null;
      return value;
    } catch {
      return null;
    }
  }

  function clearPendingNavigation() {
    sessionStorage.removeItem(SESSION_PENDING);
  }

  async function delayWithGeneration(milliseconds, generation) {
    await new Promise((resolve) => window.setTimeout(resolve, milliseconds));
    return state.enabled && generation === state.generation;
  }

  async function waitForValue(check, timeoutMs, generation) {
    const startedAt = Date.now();
    while (state.enabled && generation === state.generation && Date.now() - startedAt <= timeoutMs) {
      try {
        const value = check();
        if (value) return value;
      } catch (error) {
        console.debug(`[${SCRIPT_NAME}] 等待页面时的临时错误`, error);
      }
      await new Promise((resolve) => window.setTimeout(resolve, 250));
    }
    return null;
  }

  function ensureStatusUi() {
    if (state.statusRoot?.isConnected) return;

    document.getElementById(STATUS_ID)?.remove();
    const root = document.createElement('div');
    root.id = STATUS_ID;
    root.style.cssText = [
      'position:fixed',
      'right:18px',
      'bottom:18px',
      'z-index:2147483647',
      'max-width:360px',
      'padding:10px 12px',
      'border-radius:8px',
      'box-shadow:0 4px 16px rgba(0,0,0,.25)',
      'font:14px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'color:#fff',
      'background:#334155',
    ].join(';');
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');

    const title = document.createElement('div');
    title.textContent = 'TETA 连续播放';
    title.style.cssText = 'font-weight:700;margin-bottom:3px';

    const statusText = document.createElement('div');
    statusText.textContent = '准备中…';

    const manualButton = document.createElement('button');
    manualButton.type = 'button';
    manualButton.textContent = '点击继续播放';
    manualButton.style.cssText = [
      'display:none',
      'width:100%',
      'margin-top:8px',
      'padding:8px 10px',
      'border:0',
      'border-radius:6px',
      'cursor:pointer',
      'font-weight:700',
      'color:#7c2d12',
      'background:#fef3c7',
    ].join(';');
    manualButton.addEventListener('click', () => void manualPlay());

    root.append(title, statusText, manualButton);
    document.documentElement.append(root);
    state.statusRoot = root;
    state.statusText = statusText;
    state.manualButton = manualButton;
  }

  function setStatus(kind, message) {
    ensureStatusUi();
    const colors = {
      waiting: '#334155',
      switching: '#075985',
      warning: '#9a3412',
      paused: '#52525b',
      complete: '#166534',
    };
    state.statusRoot.dataset.state = kind;
    state.statusRoot.style.background = colors[kind] || colors.waiting;
    state.statusText.textContent = message;
    console.info(`[${SCRIPT_NAME}] ${message}`);
  }

  function showManualPlayButton(video) {
    ensureStatusUi();
    state.manualVideo = video;
    state.manualButton.style.display = 'block';
  }

  function hideManualPlayButton() {
    state.manualVideo = null;
    if (state.manualButton) state.manualButton.style.display = 'none';
  }

  async function manualPlay() {
    const video = state.manualVideo;
    if (!video) return;

    try {
      await Promise.resolve(video.play());
      hideManualPlayButton();
      setStatus('waiting', '已继续播放，等待视频自然结束');
      refreshVideoBinding();
    } catch (error) {
      console.warn(`[${SCRIPT_NAME}] 手动继续播放失败`, error);
      setStatus('warning', '播放器尚未就绪，请稍后再点一次');
    }
  }

  function testCurrentPage() {
    const task = findCurrentTask();
    const video = findLargestVisibleVideo();
    const lines = [];

    if (task.ok) {
      lines.push(`当前任务：${task.title}`);
      const navigation = findNextCourse(task.title);
      if (navigation.ok) {
        lines.push(`下一课程：${navigation.next ? navigation.nextTitle : '（已是最后一条）'}`);
      } else {
        lines.push(`目录检测：${navigation.message}`);
      }
    } else {
      lines.push(`任务标题：${task.message}`);
    }

    lines.push(`HTML5 播放器：${video.video ? '已找到' : '未找到'}`);
    if (video.inaccessibleFrames > 0) {
      lines.push(`不可访问框架：${video.inaccessibleFrames} 个`);
    }
    lines.push('测试不会点击课程或改变播放状态。');

    window.alert(lines.join('\n'));
  }
})();
