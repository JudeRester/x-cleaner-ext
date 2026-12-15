const $ = (id) => document.getElementById(id);

let currentMode = "timeline";
let loadedArchiveTweets = [];
let cachedDetectedQueryIds = {};

const setMode = (mode) => {
  currentMode = mode === "archive" ? "archive" : "timeline";
  $("tabTimeline").classList.toggle("active", currentMode === "timeline");
  $("tabArchive").classList.toggle("active", currentMode === "archive");
  $("archivePanel").classList.toggle("hidden", currentMode !== "archive");
  $("endpointRow").classList.toggle("hidden", currentMode !== "timeline");
  updateArchivePreview();
  updateEndpointPreview();
};

$("tabTimeline").addEventListener("click", () => setMode("timeline"));
$("tabArchive").addEventListener("click", () => setMode("archive"));

const getConfig = () => ({
  mode: currentMode,
  timelineEndpoint: $("timelineEndpoint").value,
  dateFrom: $("dateFrom").value,
  dateTo: $("dateTo").value,
  types: {
    tweet: $("typeTweet").checked,
    reply: $("typeReply").checked,
    quote: $("typeQuote").checked,
    retweet: $("typeRetweet").checked
  },
  mediaFilter: $("mediaFilter").value,
  includeKeywords: $("includeKeywords").value.split(",").map((s) => s.trim()).filter(Boolean),
  excludeKeywords: $("excludeKeywords").value.split(",").map((s) => s.trim()).filter(Boolean),
  protectLikes: Math.max(0, Number($("protectLikes").value) || 0),
  protectRts: Math.max(0, Number($("protectRts").value) || 0),
  dryRun: $("dryRun").checked,
  resumeProgress: $("resumeProgress").checked,
  delayMs: Math.max(1000, Number($("delayMs").value) || 4000),
  cooldownEvery: Math.max(5, Number($("cooldownEvery").value) || 30),
  cooldownSec: Math.max(10, Number($("cooldownSec").value) || 60),
  userId: $("userId").value.trim(),
  originalsQueryId: $("originalsQueryId").value.trim(),
  tweetsAndRepliesQueryId: $("tweetsAndRepliesQueryId").value.trim(),
  repliesQueryId: $("repliesQueryId").value.trim(),
  repostsQueryId: $("repostsQueryId").value.trim(),
  deleteQueryId: $("deleteQueryId").value.trim(),
  deleteRtQueryId: $("deleteRtQueryId").value.trim(),
  txId: $("txId").value.trim()
});

const resolvePreviewEndpoint = (cfg) => {
  if (cfg.timelineEndpoint && cfg.timelineEndpoint !== "auto") {
    return { op: cfg.timelineEndpoint, isAuto: false };
  }
  const { tweet, reply, quote, retweet } = cfg.types;
  if (reply && !tweet && !quote && !retweet) {
    const hasRepliesId = Boolean(cachedDetectedQueryIds.UserRepliesTimeline || cfg.repliesQueryId);
    return { op: hasRepliesId ? "UserRepliesTimeline" : "UserTweetsAndReplies", isAuto: true };
  }
  if (retweet && !tweet && !quote && !reply) {
    const hasRepostsId = Boolean(cachedDetectedQueryIds.UserRepostsTimeline || cfg.repostsQueryId);
    return { op: hasRepostsId ? "UserRepostsTimeline" : "UserTweetsAndReplies", isAuto: true };
  }
  if (!reply && !retweet && (tweet || quote)) {
    return { op: "UserOriginalsTimeline", isAuto: true };
  }
  return { op: "UserTweetsAndReplies", isAuto: true };
};

const getPreviewQueryId = (op, cfg) => {
  if (cachedDetectedQueryIds[op]) return { id: cachedDetectedQueryIds[op], source: "자동감지" };
  const map = {
    UserOriginalsTimeline: cfg.originalsQueryId,
    UserTweetsAndReplies: cfg.tweetsAndRepliesQueryId,
    UserRepliesTimeline: cfg.repliesQueryId,
    UserRepostsTimeline: cfg.repostsQueryId
  };
  return { id: map[op] || "", source: map[op] ? "설정값" : "없음" };
};

const updateEndpointPreview = () => {
  const box = $("endpointRow");
  const hint = $("endpointHint");
  if (!box || !hint) return;

  const cfg = getConfig();
  const anyType = Object.values(cfg.types).some(Boolean);
  if (!anyType) {
    box.classList.add("warn");
    hint.textContent = "삭제 대상 유형을 최소 1개 이상 선택하세요.";
    return;
  }

  const { op, isAuto } = resolvePreviewEndpoint(cfg);
  const { id, source } = getPreviewQueryId(op, cfg);

  let warnMsg = "";
  if (!id) {
    warnMsg = `${op} Query ID가 비어 있습니다. x.com 프로필 탭을 열거나 고급 설정에 입력하세요.`;
  } else if (!isAuto) {
    if (op === "UserRepliesTimeline" && !cfg.types.reply) {
      warnMsg = "주의: 답글이 해제되어 있는데 UserRepliesTimeline(답글 전용)으로 고정되어 있습니다.";
    } else if (op === "UserOriginalsTimeline" && cfg.types.reply) {
      warnMsg = "주의: 답글이 선택되어 있는데 UserOriginalsTimeline은 답글을 포함하지 않을 수 있습니다.";
    } else if (op === "UserRepostsTimeline" && !cfg.types.retweet) {
      warnMsg = "주의: 리트윗이 해제되어 있는데 UserRepostsTimeline(리트윗 전용)으로 고정되어 있습니다.";
    }
  }

  if (warnMsg) {
    box.classList.add("warn");
    hint.textContent = warnMsg;
  } else {
    box.classList.remove("warn");
    const modeLabel = isAuto ? "자동 선택" : "수동 고정";
    hint.textContent = `적용 API: ${op} (${modeLabel} · ${source} ${id.slice(0, 8)}…)`;
  }
};

const parseArchiveText = (text) => {
  const trimmed = text.trim();
  const eqIdx = trimmed.indexOf("=");
  const firstBracket = trimmed.indexOf("[");
  let jsonStr = trimmed;
  if (trimmed.startsWith("window.") && eqIdx !== -1 && firstBracket !== -1) {
    jsonStr = trimmed.slice(firstBracket);
  }
  const arr = JSON.parse(jsonStr);
  if (!Array.isArray(arr)) return [];

  const parsed = [];
  for (const item of arr) {
    const raw = item?.tweet || item;
    if (!raw) continue;
    const id = String(raw.id_str || raw.id || raw.tweet_id || "").trim();
    if (!id) continue;

    const fullText = raw.full_text || raw.text || "";
    const createdAt = raw.created_at ? new Date(raw.created_at) : null;
    if (!createdAt || Number.isNaN(createdAt.getTime())) continue;

    const isRetweet = Boolean(
      raw.retweeted_status_result ||
      raw.retweeted_status ||
      /^RT @\w+:\s/.test(fullText)
    );
    const isReply = !isRetweet && Boolean(
      raw.in_reply_to_status_id_str ||
      raw.in_reply_to_user_id_str ||
      raw.in_reply_to_screen_name ||
      /^@\w+/.test(fullText.trim())
    );
    const isQuote = !isRetweet && Boolean(
      raw.is_quote_status ||
      raw.quoted_status_id_str ||
      (raw.entities?.urls || []).some((u) =>
        /https?:\/\/(x\.com|twitter\.com)\/[^/]+\/status\/\d+/i.test(u.expanded_url || "")
      )
    );
    const hasMedia = Boolean(
      raw.extended_entities?.media?.length || raw.entities?.media?.length
    );

    parsed.push({
      id,
      createdAt,
      text: fullText,
      likes: Number(raw.favorite_count) || 0,
      rts: Number(raw.retweet_count) || 0,
      isRetweet,
      isReply,
      isQuote,
      isNormal: !isRetweet && !isReply && !isQuote,
      hasMedia
    });
  }
  return parsed;
};

const matchesFilter = (t, cfg) => {
  if (cfg.dateFrom && t.createdAt < new Date(`${cfg.dateFrom}T00:00:00`)) return false;
  if (cfg.dateTo && t.createdAt > new Date(`${cfg.dateTo}T23:59:59.999`)) return false;

  const typeMatch =
    (cfg.types.retweet && t.isRetweet) ||
    (cfg.types.reply && t.isReply) ||
    (cfg.types.quote && t.isQuote) ||
    (cfg.types.tweet && t.isNormal);
  if (!typeMatch) return false;

  if (cfg.mediaFilter === "only" && !t.hasMedia) return false;
  if (cfg.mediaFilter === "exclude" && t.hasMedia) return false;

  const lower = t.text.toLowerCase();
  if (cfg.includeKeywords.length > 0) {
    if (!cfg.includeKeywords.some((kw) => lower.includes(kw.toLowerCase()))) return false;
  }
  if (cfg.excludeKeywords.length > 0) {
    if (cfg.excludeKeywords.some((kw) => lower.includes(kw.toLowerCase()))) return false;
  }

  if (cfg.protectLikes > 0 && t.likes >= cfg.protectLikes) return false;
  if (cfg.protectRts > 0 && t.rts >= cfg.protectRts) return false;

  return true;
};

const updateArchivePreview = () => {
  if (loadedArchiveTweets.length === 0) {
    $("archiveSummary").textContent = "선택된 아카이브 파일 없음 (tweets.js 권장)";
    return;
  }
  const cfg = getConfig();
  const matchedCount = loadedArchiveTweets.filter((t) => matchesFilter(t, cfg)).length;
  $("archiveSummary").textContent = `아카이브 로드됨: 총 ${loadedArchiveTweets.length.toLocaleString()}건 / 현재 필터 매칭: ${matchedCount.toLocaleString()}건`;
};

$("archiveFiles").addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  if (files.length === 0) return;

  const seen = new Set();
  const merged = [];
  try {
    for (const file of files) {
      const text = await file.text();
      const list = parseArchiveText(text);
      for (const t of list) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        merged.push(t);
      }
    }
    merged.sort((a, b) => a.createdAt - b.createdAt);
    loadedArchiveTweets = merged;
    updateArchivePreview();
  } catch (err) {
    loadedArchiveTweets = [];
    $("archiveSummary").textContent = `파싱 오류: ${err.message}`;
  }
});

[
  "dateFrom", "dateTo", "typeTweet", "typeReply", "typeQuote", "typeRetweet",
  "mediaFilter", "includeKeywords", "excludeKeywords", "protectLikes", "protectRts"
].forEach((id) => {
  $(id).addEventListener("input", () => {
    updateArchivePreview();
    updateEndpointPreview();
  });
  $(id).addEventListener("change", () => {
    updateArchivePreview();
    updateEndpointPreview();
  });
});

[
  "timelineEndpoint", "originalsQueryId", "tweetsAndRepliesQueryId",
  "repliesQueryId", "repostsQueryId"
].forEach((id) => {
  $(id).addEventListener("input", updateEndpointPreview);
  $(id).addEventListener("change", updateEndpointPreview);
});

const updateQidTag = (tagId, detected, fallbackValue) => {
  const el = $(tagId);
  if (!el) return;
  if (detected) {
    el.textContent = "자동감지";
    el.classList.add("detected");
  } else if (fallbackValue) {
    el.textContent = "기본값";
    el.classList.remove("detected");
  } else {
    el.textContent = "미감지";
    el.classList.remove("detected");
  }
};

const refreshProgressInfo = async () => {
  const { progressState, detectedQueryIds } = await chrome.storage.local.get([
    "progressState",
    "detectedQueryIds"
  ]);
  const count = progressState?.processedIds?.length || 0;
  const cursorOps = Object.keys(progressState?.cursorsByOp || {}).filter(
    (k) => Boolean(progressState.cursorsByOp[k])
  );
  let cursorNote = "";
  if (cursorOps.length > 0) {
    cursorNote = ` / 커서: ${cursorOps.map((op) => op.replace(/^User|Timeline$/g, "")).join(", ")}`;
  } else if (progressState?.lastCursor) {
    cursorNote = " / 커서 저장됨";
  }
  $("progressInfo").textContent = `저장된 처리 기록: ${count.toLocaleString()}건${cursorNote}`;

  cachedDetectedQueryIds = detectedQueryIds || {};
  updateQidTag("tagOriginals", cachedDetectedQueryIds.UserOriginalsTimeline, $("originalsQueryId").value);
  updateQidTag("tagTweetsAndReplies", cachedDetectedQueryIds.UserTweetsAndReplies, $("tweetsAndRepliesQueryId").value);
  updateQidTag("tagReplies", cachedDetectedQueryIds.UserRepliesTimeline, $("repliesQueryId").value);
  updateQidTag("tagReposts", cachedDetectedQueryIds.UserRepostsTimeline, $("repostsQueryId").value);
  updateQidTag("tagDelete", cachedDetectedQueryIds.DeleteTweet, $("deleteQueryId").value);
  updateQidTag("tagDeleteRt", cachedDetectedQueryIds.DeleteRetweet, $("deleteRtQueryId").value);

  if (detectedQueryIds) {
    const ops = Object.entries(detectedQueryIds)
      .map(([op, id]) => `${op}=${id.slice(0, 8)}...`)
      .join(", ");
    if (ops) {
      $("hookStatus").textContent = `자동 감지됨: ${ops}`;
    }
  }
  updateEndpointPreview();
};

const syncStatus = async () => {
  await refreshProgressInfo();
  try {
    const res = await chrome.runtime.sendMessage({ action: "GET_STATUS" });
    if (!res) return;

    $("runBadge").textContent = res.isRunning ? "실행 중" : "대기";
    $("runBadge").classList.toggle("running", Boolean(res.isRunning));

    const tabBar = $("tabBar");
    if (res.isRunning) {
      tabBar.classList.remove("warn");
      const modeText = res.runningTabActive ? "활성 탭 실행 중" : "백그라운드 x.com 탭 실행 중 (폐기 방지 활성)";
      tabBar.textContent = modeText;
    } else if (res.xTabsCount > 0) {
      tabBar.classList.remove("warn");
      tabBar.textContent = `열려 있는 x.com 탭 ${res.xTabsCount}개 감지됨 (다른 탭 전환 시에도 유지)`;
    } else {
      tabBar.classList.add("warn");
      tabBar.textContent = "열려 있는 x.com 탭 없음 — https://x.com 탭을 열어 로그인하세요.";
    }

    if (res.stats) {
      $("stScanned").textContent = String(res.stats.scanned || 0);
      $("stMatched").textContent = String(res.stats.matched || 0);
      $("stDeleted").textContent = String(res.stats.deleted || 0);
      $("stSkipped").textContent = String(res.stats.skipped || 0);
    }
    if (Array.isArray(res.logs) && res.logs.length > 0) {
      $("status").textContent = res.logs.slice(-50).join("\n");
      $("status").scrollTop = $("status").scrollHeight;
    }
  } catch (_) {}
};

$("btnStart").addEventListener("click", async () => {
  const config = getConfig();

  const anyType = Object.values(config.types).some(Boolean);
  if (!anyType) {
    $("status").textContent = "오류: 삭제 대상 유형을 최소 1개 이상 선택하세요.";
    return;
  }

  if (config.mode === "archive") {
    if (loadedArchiveTweets.length === 0) {
      $("status").textContent = "오류: 아카이브 모드에서는 먼저 tweets.js 파일을 선택해야 합니다.";
      return;
    }
    const queue = loadedArchiveTweets
      .filter((t) => matchesFilter(t, config))
      .map((t) => ({
        id: t.id,
        createdAt: t.createdAt.toISOString(),
        text: t.text.slice(0, 60),
        isRetweet: t.isRetweet
      }));

    if (queue.length === 0) {
      $("status").textContent = "필터 조건에 일치하는 아카이브 트윗이 0건입니다.";
      return;
    }
    await chrome.storage.local.set({ archiveQueue: queue, archiveTotal: loadedArchiveTweets.length });
  }

  await chrome.storage.local.set({ savedConfig: config });

  try {
    const res = await chrome.runtime.sendMessage({ action: "START_RUN", config });
    if (res && !res.ok) {
      $("status").textContent = `실행 불가: ${res.reason || "알 수 없는 오류"}`;
    }
    await syncStatus();
  } catch (err) {
    $("status").textContent = `오류: ${err.message}`;
  }
});

$("btnStop").addEventListener("click", async () => {
  try {
    await chrome.runtime.sendMessage({ action: "STOP_RUN" });
    await syncStatus();
  } catch (_) {}
});

$("btnResetProgress").addEventListener("click", async () => {
  await chrome.storage.local.remove(["progressState", "archiveQueue"]);
  try {
    await chrome.runtime.sendMessage({ action: "RESET_UI_STATE" });
  } catch (_) {}
  $("status").textContent = "진행 기록(처리 완료 ID 및 엔드포인트별 커서)을 초기화했습니다.";
  $("stScanned").textContent = "0";
  $("stMatched").textContent = "0";
  $("stDeleted").textContent = "0";
  $("stSkipped").textContent = "0";
  await refreshProgressInfo();
});

chrome.storage.local.get(["savedConfig", "detectedQueryIds"], ({ savedConfig, detectedQueryIds }) => {
  cachedDetectedQueryIds = detectedQueryIds || {};

  if (savedConfig) {
    setMode(savedConfig.mode || "timeline");
    $("timelineEndpoint").value = savedConfig.timelineEndpoint || "auto";
    $("dateFrom").value = savedConfig.dateFrom || "";
    $("dateTo").value = savedConfig.dateTo || "";
    $("typeTweet").checked = Boolean(savedConfig.types?.tweet);
    $("typeReply").checked = savedConfig.types?.reply ?? true;
    $("typeQuote").checked = Boolean(savedConfig.types?.quote);
    $("typeRetweet").checked = Boolean(savedConfig.types?.retweet);
    $("mediaFilter").value = savedConfig.mediaFilter || "all";
    $("includeKeywords").value = (savedConfig.includeKeywords || []).join(", ");
    $("excludeKeywords").value = (savedConfig.excludeKeywords || []).join(", ");
    $("protectLikes").value = savedConfig.protectLikes || 0;
    $("protectRts").value = savedConfig.protectRts || 0;
    $("dryRun").checked = savedConfig.dryRun ?? true;
    $("resumeProgress").checked = savedConfig.resumeProgress ?? true;
    $("delayMs").value = savedConfig.delayMs || 4000;
    $("cooldownEvery").value = savedConfig.cooldownEvery || 30;
    $("cooldownSec").value = savedConfig.cooldownSec || 60;
    if (savedConfig.userId) $("userId").value = savedConfig.userId;
    if (savedConfig.originalsQueryId) $("originalsQueryId").value = savedConfig.originalsQueryId;
    if (savedConfig.tweetsAndRepliesQueryId) $("tweetsAndRepliesQueryId").value = savedConfig.tweetsAndRepliesQueryId;
    if (savedConfig.repliesQueryId) $("repliesQueryId").value = savedConfig.repliesQueryId;
    if (savedConfig.repostsQueryId) $("repostsQueryId").value = savedConfig.repostsQueryId;
    if (savedConfig.deleteQueryId) $("deleteQueryId").value = savedConfig.deleteQueryId;
    if (savedConfig.deleteRtQueryId) $("deleteRtQueryId").value = savedConfig.deleteRtQueryId;
    if (savedConfig.txId) $("txId").value = savedConfig.txId;
  }

  if (detectedQueryIds?.UserOriginalsTimeline) {
    $("originalsQueryId").value = detectedQueryIds.UserOriginalsTimeline;
  }
  if (detectedQueryIds?.UserTweetsAndReplies) {
    $("tweetsAndRepliesQueryId").value = detectedQueryIds.UserTweetsAndReplies;
  }
  if (detectedQueryIds?.UserRepliesTimeline) {
    $("repliesQueryId").value = detectedQueryIds.UserRepliesTimeline;
  }
  if (detectedQueryIds?.UserRepostsTimeline) {
    $("repostsQueryId").value = detectedQueryIds.UserRepostsTimeline;
  }
  if (detectedQueryIds?.DeleteTweet) {
    $("deleteQueryId").value = detectedQueryIds.DeleteTweet;
  }
  if (detectedQueryIds?.DeleteRetweet && !$("deleteRtQueryId").value) {
    $("deleteRtQueryId").value = detectedQueryIds.DeleteRetweet;
  }

  updateEndpointPreview();
});

setInterval(syncStatus, 1000);
syncStatus();
