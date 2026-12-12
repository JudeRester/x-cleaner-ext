let state = {
  isRunning: false,
  runningTabId: null,
  runningTabUrl: null,
  logs: [],
  stats: { scanned: 0, matched: 0, deleted: 0, skipped: 0 }
};

let hydrated = false;
let activePort = null;
let activeSleep = null; // { id, deadline, timerId }

const hydrateState = async () => {
  if (hydrated) return;
  hydrated = true;
  try {
    const res = await chrome.storage.session.get("runtimeState");
    if (res?.runtimeState) {
      state = { ...state, ...res.runtimeState };
    }
  } catch (_) {}
};

const persistState = async () => {
  try {
    await chrome.storage.session.set({ runtimeState: state });
  } catch (_) {}
};

const updateBadge = async () => {
  try {
    if (!state.isRunning) {
      await chrome.action.setBadgeText({ text: "" });
      return;
    }
    const del = state.stats?.deleted || 0;
    const text = del > 0 ? (del > 9999 ? "9999+" : String(del)) : "RUN";
    await chrome.action.setBadgeBackgroundColor({ color: "#1d9bf0" });
    await chrome.action.setBadgeText({ text });
  } catch (_) {}
};

const setTabAutoDiscardable = async (tabId, discardable) => {
  if (!tabId) return;
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: discardable });
  } catch (_) {}
};

const appendBgLog = (msg) => {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  state.logs = [...(state.logs || []), line].slice(-120);
};

const clearActiveSleep = (sendAbort = false) => {
  if (!activeSleep) return;
  const { id, timerId } = activeSleep;
  if (timerId) clearTimeout(timerId);
  activeSleep = null;
  if (sendAbort && activePort) {
    try {
      activePort.postMessage({ type: "SLEEP_ABORT", id });
    } catch (_) {}
  }
};

const scheduleSleepTick = () => {
  if (!activeSleep) return;
  const { id, deadline } = activeSleep;

  if (!state.isRunning) {
    clearActiveSleep(true);
    return;
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    activeSleep = null;
    if (activePort) {
      try {
        activePort.postMessage({ type: "SLEEP_DONE", id });
      } catch (_) {}
    }
    return;
  }

  // MV3 Service Worker 30초 유휴 종료를 막기 위해 15초 단위로 분할하여 KEEPALIVE 송신
  const chunk = Math.min(remaining, 15000);
  activeSleep.timerId = setTimeout(() => {
    if (!activeSleep || activeSleep.id !== id) return;
    if (!state.isRunning) {
      clearActiveSleep(true);
      return;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      activeSleep = null;
      if (activePort) {
        try {
          activePort.postMessage({ type: "SLEEP_DONE", id });
        } catch (_) {}
      }
      return;
    }
    if (activePort) {
      try {
        activePort.postMessage({ type: "KEEPALIVE", id, remainingMs: left });
      } catch (_) {}
    }
    scheduleSleepTick();
  }, chunk);
};

const finishRunCleanup = async (reasonMsg = null) => {
  const prevTabId = state.runningTabId;
  state.isRunning = false;
  state.runningTabId = null;
  state.runningTabUrl = null;
  clearActiveSleep(true);
  if (reasonMsg) appendBgLog(reasonMsg);
  await setTabAutoDiscardable(prevTabId, true);
  await updateBadge();
  await persistState();
};

// Content Script 장기 포트 연결 (타이머 드라이버 + 실시간 상태 동기화)
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "x-cleaner-worker") return;

  activePort = port;
  const senderTabId = port.sender?.tab?.id || null;

  port.onMessage.addListener(async (msg) => {
    await hydrateState();
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "SLEEP") {
      clearActiveSleep(false);
      const ms = Math.max(0, Number(msg.ms) || 0);
      activeSleep = {
        id: msg.id,
        deadline: Date.now() + ms,
        timerId: null
      };
      scheduleSleepTick();
      return;
    }

    if (msg.type === "PONG") {
      // 수신 자체로 SW 유휴 타이머가 갱신됨
      return;
    }

    if (msg.type === "STATE_UPDATE") {
      state.isRunning = Boolean(msg.isRunning);
      if (senderTabId && state.isRunning) {
        state.runningTabId = senderTabId;
      }
      if (Array.isArray(msg.logs)) state.logs = msg.logs.slice(-120);
      if (msg.stats) state.stats = msg.stats;
      await updateBadge();
      await persistState();
      return;
    }

    if (msg.type === "RUN_ENDED") {
      if (Array.isArray(msg.logs)) state.logs = msg.logs.slice(-120);
      if (msg.stats) state.stats = msg.stats;
      await finishRunCleanup();
    }
  });

  port.onDisconnect.addListener(() => {
    if (activePort === port) {
      activePort = null;
      if (activeSleep?.timerId) {
        clearTimeout(activeSleep.timerId);
        activeSleep = null;
      }
    }
  });
});

// 실행 중인 탭이 닫히면 상태 정리
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await hydrateState();
  if (state.isRunning && state.runningTabId === tabId) {
    await finishRunCleanup("대상 x.com 탭이 닫혀 작업이 중단되었습니다.");
  }
});

// 실행 중인 탭이 x.com 외부로 이동하거나 강제 폐기된 경우 상태 정리
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  await hydrateState();
  if (!state.isRunning || state.runningTabId !== tabId) return;

  if (changeInfo.discarded === true) {
    await finishRunCleanup("브라우저에 의해 x.com 탭이 폐기되어 작업이 중단되었습니다.");
    return;
  }
  if (changeInfo.url && !changeInfo.url.startsWith("https://x.com/")) {
    await finishRunCleanup("대상 탭이 x.com 외부로 이동하여 작업이 중단되었습니다.");
  }
});

const findTargetXTab = async () => {
  // 1순위: 현재 활성 탭이 x.com이면 우선 사용
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.url?.startsWith("https://x.com/")) {
    return activeTab;
  }
  // 2순위: 열려 있는 x.com 탭 중 하나 선택
  const xTabs = await chrome.tabs.query({ url: "https://x.com/*" });
  if (xTabs.length === 0) return null;
  return xTabs.find((t) => !t.discarded) || xTabs[0];
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await hydrateState();

    if (msg.action === "CONTENT_LOADED") {
      const tabId = sender.tab?.id;
      if (state.isRunning && tabId && state.runningTabId === tabId) {
        await finishRunCleanup("대상 x.com 탭이 새로고침되어 작업이 중단되었습니다.");
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.action === "GET_STATUS") {
      const xTabs = await chrome.tabs.query({ url: "https://x.com/*" });
      if (state.isRunning && state.runningTabId) {
        const stillExists = xTabs.some((t) => t.id === state.runningTabId);
        if (!stillExists) {
          await finishRunCleanup("대상 x.com 탭을 찾을 수 없어 작업을 종료 상태로 전환했습니다.");
        }
      }
      const runningTab = state.runningTabId
        ? xTabs.find((t) => t.id === state.runningTabId)
        : null;
      sendResponse({
        ...state,
        xTabsCount: xTabs.length,
        runningTabActive: Boolean(runningTab?.active)
      });
      return;
    }

    if (msg.action === "START_RUN") {
      if (state.isRunning) {
        sendResponse({ ok: false, reason: "이미 실행 중입니다." });
        return;
      }

      const targetTab = await findTargetXTab();
      if (!targetTab) {
        sendResponse({
          ok: false,
          reason: "열려 있는 https://x.com 탭이 없습니다. 먼저 x.com 탭을 열어 로그인하세요."
        });
        return;
      }

      if (targetTab.discarded) {
        sendResponse({
          ok: false,
          reason: "대상 x.com 탭이 절전(폐기) 상태입니다. 해당 탭을 한 번 클릭해 활성화한 뒤 실행하세요."
        });
        return;
      }

      await setTabAutoDiscardable(targetTab.id, false);

      try {
        const res = await chrome.tabs.sendMessage(targetTab.id, {
          action: "START",
          config: msg.config
        });
        if (!res?.ok) {
          await setTabAutoDiscardable(targetTab.id, true);
          sendResponse({ ok: false, reason: res?.reason || "실행 시작에 실패했습니다." });
          return;
        }
      } catch (_) {
        await setTabAutoDiscardable(targetTab.id, true);
        sendResponse({
          ok: false,
          reason: "x.com 탭에 스크립트가 아직 주입되지 않았습니다. x.com 탭을 새로고침(F5)한 뒤 다시 시도하세요."
        });
        return;
      }

      state.isRunning = true;
      state.runningTabId = targetTab.id;
      state.runningTabUrl = targetTab.url || "https://x.com/";
      state.logs = [];
      state.stats = { scanned: 0, matched: 0, deleted: 0, skipped: 0 };
      await updateBadge();
      await persistState();

      sendResponse({ ok: true, tabId: targetTab.id });
      return;
    }

    if (msg.action === "STOP_RUN") {
      const targetId = state.runningTabId;
      clearActiveSleep(true);
      if (targetId) {
        try {
          await chrome.tabs.sendMessage(targetId, { action: "STOP" });
        } catch (_) {}
      }
      await finishRunCleanup("사용자 중단 요청 처리됨.");
      sendResponse({ ok: true });
      return;
    }

    if (msg.action === "RESET_UI_STATE") {
      if (!state.isRunning) {
        state.logs = [];
        state.stats = { scanned: 0, matched: 0, deleted: 0, skipped: 0 };
        await persistState();
      }
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, reason: "알 수 없는 요청" });
  })();

  return true;
});
