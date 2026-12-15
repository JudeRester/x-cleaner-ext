(() => {
  const BEARER = "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

  const FEATURES = {
    rweb_video_screen_enabled: false,
    rweb_cashtags_enabled: true,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: true,
    rweb_tipjar_consumption_enabled: false,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: true,
    rweb_cashtags_composer_attachment_enabled: true,
    responsive_web_jetfuel_frame: true,
    rweb_sports_post_context_enabled: true,
    x_elections_post_context_enabled: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_grok_annotations_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    rweb_conversational_replies_downvote_enabled: false,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    content_disclosure_indicator_enabled: true,
    content_disclosure_ai_generated_indicator_enabled: true,
    responsive_web_grok_show_grok_translated_post: true,
    responsive_web_grok_analysis_button_from_backend: true,
    post_ctas_fetch_enabled: false,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: false,
    responsive_web_nested_quote_preview_enabled: true,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_made_on_x_label_enabled: false,
    responsive_web_grok_community_note_auto_translation_is_enabled: true,
    responsive_web_enhance_cards_enabled: false
  };

  const FIELD_TOGGLES = { withPayments: false, withArticlePlainText: false };

  const TIMELINE_OPS = new Set([
    "UserOriginalsTimeline",
    "UserTweetsAndReplies",
    "UserRepliesTimeline",
    "UserRepostsTimeline"
  ]);

  let isRunning = false;
  let logs = [];
  let stats = { scanned: 0, matched: 0, deleted: 0, skipped: 0 };
  const detectedQueryIds = {};

  // Service Worker 장기 포트 & 백그라운드 타이머 브리지
  let workerPort = null;
  let pendingSleep = null; // { id, deadline, resolve, fallbackTimer, watchdogInterval }
  let activeFetchController = null;
  let sleepSeq = 0;
  let lastSyncTs = 0;
  let syncTimer = null;

  // 페이지 로드 시 백그라운드에 알림 (새로고침으로 중단된 경우 상태 정리용)
  try {
    chrome.runtime.sendMessage({ action: "CONTENT_LOADED" }).catch(() => {});
  } catch (_) {}

  // MAIN world(page_hook.js)에서 자동 감지된 GraphQL queryId 수신 및 저장
  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "x-cleaner-hook") return;
    if (!data.op || !data.queryId) return;
    if (detectedQueryIds[data.op] === data.queryId) return;

    detectedQueryIds[data.op] = data.queryId;
    try {
      const prev = (await chrome.storage.local.get("detectedQueryIds")).detectedQueryIds || {};
      prev[data.op] = data.queryId;
      await chrome.storage.local.set({ detectedQueryIds: prev });
    } catch (_) {}
  });

  const resolvePendingSleep = () => {
    if (!pendingSleep) return;
    const { resolve, fallbackTimer, watchdogInterval } = pendingSleep;
    if (fallbackTimer) clearTimeout(fallbackTimer);
    if (watchdogInterval) clearInterval(watchdogInterval);
    pendingSleep = null;
    resolve();
  };

  const ensurePort = () => {
    if (workerPort) return workerPort;
    try {
      const port = chrome.runtime.connect({ name: "x-cleaner-worker" });
      workerPort = port;

      port.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "KEEPALIVE") {
          try {
            port.postMessage({ type: "PONG", id: msg.id });
          } catch (_) {}
          return;
        }
        if (msg.type === "SLEEP_DONE" || msg.type === "SLEEP_ABORT") {
          if (pendingSleep && pendingSleep.id === msg.id) {
            resolvePendingSleep();
          }
        }
      });

      port.onDisconnect.addListener(() => {
        if (workerPort === port) {
          workerPort = null;
        }
        // 실행 중 대기 상태에서 SW가 일시 재시작된 경우 즉시 재연결해 잔여 시간 이어서 대기
        if (isRunning && pendingSleep) {
          const left = pendingSleep.deadline - Date.now();
          if (left <= 0) {
            resolvePendingSleep();
          } else {
            const targetId = pendingSleep.id;
            setTimeout(() => {
              if (!isRunning || !pendingSleep || pendingSleep.id !== targetId) return;
              const rem = pendingSleep.deadline - Date.now();
              if (rem <= 0) {
                resolvePendingSleep();
                return;
              }
              const nextPort = ensurePort();
              if (nextPort) {
                try {
                  nextPort.postMessage({ type: "SLEEP", id: targetId, ms: rem });
                  return;
                } catch (_) {}
              }
              // 포트 재연결 불가 시 Date.now 기반 로컬 폴백
              if (pendingSleep.fallbackTimer) clearTimeout(pendingSleep.fallbackTimer);
              pendingSleep.fallbackTimer = setTimeout(resolvePendingSleep, rem);
            }, 150);
          }
        }
      });

      return port;
    } catch (_) {
      workerPort = null;
      return null;
    }
  };

  const pushStateToBg = (force = false) => {
    const now = Date.now();
    if (!force && now - lastSyncTs < 300) {
      if (!syncTimer) {
        syncTimer = setTimeout(() => {
          syncTimer = null;
          pushStateToBg(true);
        }, 300);
      }
      return;
    }
    lastSyncTs = now;
    const port = ensurePort();
    if (!port) return;
    try {
      port.postMessage({
        type: "STATE_UPDATE",
        isRunning,
        logs: logs.slice(-120),
        stats: { ...stats }
      });
    } catch (_) {}
  };

  const notifyRunEnded = () => {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    const port = ensurePort();
    if (port) {
      try {
        port.postMessage({
          type: "RUN_ENDED",
          logs: logs.slice(-120),
          stats: { ...stats }
        });
      } catch (_) {}
      try {
        port.disconnect();
      } catch (_) {}
      workerPort = null;
    }
  };

  const log = (msg) => {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    logs.push(line);
    if (logs.length > 300) logs.shift();
    console.log("[X-Cleaner]", msg);
    if (isRunning) pushStateToBg(false);
  };

  const getCookie = (name) => {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    return match ? decodeURIComponent(match[1]) : null;
  };

  const resolveUserId = (manualId) => {
    if (manualId) return manualId;
    const twid = getCookie("twid");
    if (twid && twid.startsWith("u=")) return twid.slice(2);
    throw new Error("User ID를 자동 추출할 수 없습니다. 고급 설정에 직접 입력하세요.");
  };

  const getHeaders = (cfg) => {
    const ct0 = getCookie("ct0");
    if (!ct0) throw new Error("ct0 쿠키 없음. x.com 로그인 상태를 확인하세요.");
    const headers = {
      "accept": "*/*",
      "authorization": BEARER,
      "content-type": "application/json",
      "x-csrf-token": ct0,
      "x-twitter-active-user": "yes",
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-client-language": "ko"
    };
    if (cfg?.txId) {
      headers["x-client-transaction-id"] = cfg.txId;
    }
    return headers;
  };

  // 비활성 탭 타이머 쓰로틀링 우회: Service Worker(background.js)에서 타이머 구동 + 로컬 워치독 이중 안전망
  const interruptibleSleep = (ms) => new Promise((resolve) => {
    if (!isRunning || ms <= 0) return resolve();

    const id = ++sleepSeq;
    const deadline = Date.now() + ms;
    const watchdogInterval = setInterval(() => {
      if (!pendingSleep || pendingSleep.id !== id) {
        clearInterval(watchdogInterval);
        return;
      }
      if (!isRunning || Date.now() >= deadline) {
        resolvePendingSleep();
      }
    }, 1000);

    pendingSleep = { id, deadline, resolve, fallbackTimer: null, watchdogInterval };

    const port = ensurePort();
    if (port) {
      try {
        port.postMessage({ type: "SLEEP", id, ms });
        // SW 종료/메시지 유실 시 무한 대기 방지용 로컬 안전망 타이머
        pendingSleep.fallbackTimer = setTimeout(() => {
          if (pendingSleep && pendingSleep.id === id) {
            resolvePendingSleep();
          }
        }, ms + 5000);
        return;
      } catch (_) {}
    }

    // 포트 사용 불가 시 Date.now 기반 단일 setTimeout 폴백
    pendingSleep.fallbackTimer = setTimeout(() => {
      if (pendingSleep && pendingSleep.id === id) {
        resolvePendingSleep();
      }
    }, ms);
  });

  // 헤더 수신뿐 아니라 응답 본문(res.text) 읽기까지 전체 타임아웃으로 보호
  const fetchWithBodyTimeout = async (url, options, timeoutMs = 30000) => {
    const controller = new AbortController();
    activeFetchController = controller;
    let timedOut = false;
    let timer = null;

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch (_) {}
        reject(new Error(`요청 타임아웃 (${Math.round(timeoutMs / 1000)}초)`));
      }, timeoutMs);
    });

    try {
      const res = await Promise.race([
        fetch(url, { ...options, signal: controller.signal }),
        timeoutPromise
      ]);
      const text = await Promise.race([res.text(), timeoutPromise]);
      return { res, text };
    } catch (err) {
      if (timedOut) {
        throw new Error(`요청 타임아웃 (${Math.round(timeoutMs / 1000)}초)`);
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (activeFetchController === controller) {
        activeFetchController = null;
      }
    }
  };

  const jitterSleep = (baseMs, maxJitterMs = 2000) => {
    const total = baseMs + Math.floor(Math.random() * maxJitterMs);
    return interruptibleSleep(total);
  };

  const calcResetWaitMs = (res) => {
    const resetEpoch = Number(res.headers.get("x-rate-limit-reset"));
    if (resetEpoch && !Number.isNaN(resetEpoch)) {
      return Math.max(15000, resetEpoch * 1000 - Date.now() + 5000);
    }
    return 15 * 60 * 1000;
  };

  const checkRateLimitHeaders = async (res, label) => {
    const remRaw = res.headers.get("x-rate-limit-remaining");
    if (remRaw === null) return;
    const remaining = Number(remRaw);
    if (!Number.isNaN(remaining) && remaining <= 5) {
      const waitMs = calcResetWaitMs(res);
      log(`[선제대기] ${label} 잔여 ${remaining}회 -> ${Math.ceil(waitMs / 1000)}초 대기`);
      await interruptibleSleep(waitMs);
    }
  };

  const parseGraphqlErrors = (json) => {
    if (!Array.isArray(json?.errors) || json.errors.length === 0) return null;
    const first = json.errors[0];
    const code = Number(first?.code || 0);
    const msg = String(first?.message || "Unknown GraphQL error");
    const isRateLimit = code === 88 || code === 429 || /rate limit/i.test(msg);
    const isNotFound = code === 144 || /no status found|already deleted/i.test(msg);
    return { code, msg, isRateLimit, isNotFound };
  };

  const getQueryIdForOp = (op, cfg) => {
    if (detectedQueryIds[op]) return detectedQueryIds[op];
    switch (op) {
      case "UserOriginalsTimeline":
        return cfg?.originalsQueryId || "";
      case "UserTweetsAndReplies":
        return cfg?.tweetsAndRepliesQueryId || "";
      case "UserRepliesTimeline":
        return cfg?.repliesQueryId || "";
      case "UserRepostsTimeline":
        return cfg?.repostsQueryId || "";
      default:
        return "";
    }
  };

  const resolveTimelineOperation = (cfg) => {
    const explicit = cfg?.timelineEndpoint;
    if (explicit && explicit !== "auto" && TIMELINE_OPS.has(explicit)) {
      return explicit;
    }

    const types = cfg?.types || {};
    const wantTweet = Boolean(types.tweet);
    const wantReply = Boolean(types.reply);
    const wantQuote = Boolean(types.quote);
    const wantRetweet = Boolean(types.retweet);

    // 답글만 단독 선택
    if (wantReply && !wantTweet && !wantQuote && !wantRetweet) {
      return getQueryIdForOp("UserRepliesTimeline", cfg)
        ? "UserRepliesTimeline"
        : "UserTweetsAndReplies";
    }
    // 리트윗만 단독 선택 (전용 Query ID가 있을 때만 UserRepostsTimeline 사용)
    if (wantRetweet && !wantTweet && !wantQuote && !wantReply) {
      return getQueryIdForOp("UserRepostsTimeline", cfg)
        ? "UserRepostsTimeline"
        : "UserTweetsAndReplies";
    }
    // 일반 트윗 및/또는 인용만 선택 (답글·리트윗 미포함)
    if (!wantReply && !wantRetweet && (wantTweet || wantQuote)) {
      return "UserOriginalsTimeline";
    }
    // 그 외 혼합 선택 (예: 일반+답글, 일반+RT 등)
    return "UserTweetsAndReplies";
  };

  const buildTimelineVariables = (op, userId, cursor) => {
    const base = {
      userId,
      count: 40,
      includePromotedContent: false,
      withVoice: true,
      ...(cursor ? { cursor } : {})
    };

    if (op === "UserOriginalsTimeline" || op === "UserRepostsTimeline") {
      return {
        ...base,
        withQuickPromoteEligibilityTweetFields: true
      };
    }
    if (op === "UserTweetsAndReplies") {
      return {
        ...base,
        withCommunity: true,
        withQuickPromoteEligibilityTweetFields: true
      };
    }
    // UserRepliesTimeline
    return {
      ...base,
      withCommunity: true
    };
  };

  const extractTimelineInstructions = (json) => {
    const userResult = json?.data?.user?.result;
    return (
      userResult?.timeline?.timeline?.instructions ||
      userResult?.timeline_v2?.timeline?.instructions ||
      []
    );
  };

  const extractBottomCursor = (instructions, entries) => {
    const fromEntries = entries.find((e) => e.content?.cursorType === "Bottom")?.content?.value;
    if (fromEntries) return fromEntries;
    for (const inst of instructions) {
      if (inst?.type === "TimelineReplaceEntry" && inst?.entry?.content?.cursorType === "Bottom") {
        if (inst.entry.content.value) return inst.entry.content.value;
      }
    }
    return null;
  };

  const extractMyTweets = (entries, userId) => {
    const items = [];
    const inspect = (itemContent) => {
      const result = itemContent?.tweet_results?.result;
      const legacy = result?.legacy || result?.tweet?.legacy;
      if (!legacy || legacy.user_id_str !== userId) return;

      const fullText = legacy.full_text || "";
      const isRetweet = Boolean(legacy.retweeted_status_result);
      const isReply = !isRetweet && Boolean(
        legacy.in_reply_to_status_id_str ||
        legacy.in_reply_to_user_id_str ||
        legacy.in_reply_to_screen_name ||
        /^@\w+/.test(fullText.trim())
      );
      const isQuote = !isRetweet && Boolean(legacy.is_quote_status);
      const hasMedia = Boolean(
        legacy.extended_entities?.media?.length || legacy.entities?.media?.length
      );

      items.push({
        id: legacy.id_str,
        sourceTweetId: legacy.retweeted_status_result?.result?.rest_id || null,
        createdAt: new Date(legacy.created_at),
        text: fullText,
        likes: Number(legacy.favorite_count) || 0,
        rts: Number(legacy.retweet_count) || 0,
        isRetweet,
        isReply,
        isQuote,
        isNormal: !isRetweet && !isReply && !isQuote,
        hasMedia
      });
    };

    for (const entry of entries) {
      const c = entry.content;
      if (!c) continue;
      if (c.entryType === "TimelineTimelineItem") {
        inspect(c.itemContent);
      } else if (c.entryType === "TimelineTimelineModule" && Array.isArray(c.items)) {
        for (const sub of c.items) inspect(sub?.item?.itemContent);
      }
    }
    return items;
  };

  const getRejectReason = (t, cfg) => {
    if (cfg.dateFrom && t.createdAt < new Date(`${cfg.dateFrom}T00:00:00`)) return "date";
    if (cfg.dateTo && t.createdAt > new Date(`${cfg.dateTo}T23:59:59.999`)) return "date";

    const typeMatch =
      (cfg.types.retweet && t.isRetweet) ||
      (cfg.types.reply && t.isReply) ||
      (cfg.types.quote && t.isQuote) ||
      (cfg.types.tweet && t.isNormal);
    if (!typeMatch) return "type";

    if (cfg.mediaFilter === "only" && !t.hasMedia) return "media";
    if (cfg.mediaFilter === "exclude" && t.hasMedia) return "media";

    const lowerText = t.text.toLowerCase();
    if (cfg.includeKeywords.length > 0) {
      if (!cfg.includeKeywords.some((kw) => lowerText.includes(kw.toLowerCase()))) return "keyword";
    }
    if (cfg.excludeKeywords.length > 0) {
      if (cfg.excludeKeywords.some((kw) => lowerText.includes(kw.toLowerCase()))) return "keyword";
    }

    if (cfg.protectLikes > 0 && t.likes >= cfg.protectLikes) return "protect";
    if (cfg.protectRts > 0 && t.rts >= cfg.protectRts) return "protect";

    return null;
  };

  const fetchTimelinePage = async (op, userId, cursor, cfg, retry = 0) => {
    const queryId = getQueryIdForOp(op, cfg);
    if (!queryId) {
      throw new Error(`${op} Query ID가 비어 있습니다. x.com 프로필 탭을 열어 자동 감지하거나 고급 설정에 입력하세요.`);
    }

    const variables = buildTimelineVariables(op, userId, cursor);
    const url = `https://x.com/i/api/graphql/${queryId}/${op}?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent(JSON.stringify(FEATURES))}&fieldToggles=${encodeURIComponent(JSON.stringify(FIELD_TOGGLES))}`;

    let res;
    let text;
    try {
      ({ res, text } = await fetchWithBodyTimeout(url, {
        method: "GET",
        headers: getHeaders(cfg),
        credentials: "include"
      }));
    } catch (err) {
      if (!isRunning) return null;
      if (retry < 3) {
        log(`[네트워크/타임아웃] ${op} 조회 오류(${err.message}). 5초 후 재시도 (${retry + 1}/3)...`);
        await interruptibleSleep(5000);
        if (!isRunning) return null;
        return fetchTimelinePage(op, userId, cursor, cfg, retry + 1);
      }
      throw new Error(`${op} 네트워크/타임아웃 재시도 한도(3회) 초과: ${err.message}`);
    }

    if (res.status === 429) {
      if (retry >= 3) throw new Error(`${op} 429 재시도 한도(3회) 초과`);
      const waitMs = calcResetWaitMs(res);
      log(`[429] ${op} 제한. ${Math.ceil(waitMs / 1000)}초 대기 후 재시도 (${retry + 1}/3)...`);
      await interruptibleSleep(waitMs);
      if (!isRunning) return null;
      return fetchTimelinePage(op, userId, cursor, cfg, retry + 1);
    }

    if (res.status >= 500 && retry < 3) {
      log(`[HTTP ${res.status}] ${op} 일시 오류. 5초 후 재시도 (${retry + 1}/3)...`);
      await interruptibleSleep(5000);
      if (!isRunning) return null;
      return fetchTimelinePage(op, userId, cursor, cfg, retry + 1);
    }

    if (res.status === 403 || res.status === 404) {
      throw new Error(`${op} HTTP ${res.status}: Query ID 만료 또는 x-client-transaction-id 필요`);
    }
    if (!res.ok) {
      throw new Error(`${op} 조회 실패 (HTTP ${res.status})`);
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      if (retry < 3) {
        log(`[응답 파싱 오류] ${op} JSON 파싱 실패(${err.message}). 5초 후 재시도 (${retry + 1}/3)...`);
        await interruptibleSleep(5000);
        if (!isRunning) return null;
        return fetchTimelinePage(op, userId, cursor, cfg, retry + 1);
      }
      throw new Error(`${op} 응답 JSON 파싱 실패: ${err.message}`);
    }

    const gqlErr = parseGraphqlErrors(json);
    if (gqlErr) {
      if (gqlErr.isRateLimit && retry < 3) {
        const waitMs = calcResetWaitMs(res);
        log(`[GQL RateLimit] ${op} 제한(${gqlErr.code}). ${Math.ceil(waitMs / 1000)}초 대기...`);
        await interruptibleSleep(waitMs);
        if (!isRunning) return null;
        return fetchTimelinePage(op, userId, cursor, cfg, retry + 1);
      }
      throw new Error(`${op} GraphQL 오류(${gqlErr.code}): ${gqlErr.msg}`);
    }

    await checkRateLimitHeaders(res, op);
    return json;
  };

  const deleteItem = async (t, cfg, retry = 0) => {
    const deleteQid = detectedQueryIds.DeleteTweet || cfg.deleteQueryId;
    const deleteRtQid = detectedQueryIds.DeleteRetweet || cfg.deleteRtQueryId;

    const useDeleteRetweet = cfg.mode === "timeline" && t.isRetweet && Boolean(deleteRtQid);
    const endpoint = useDeleteRetweet
      ? `https://x.com/i/api/graphql/${deleteRtQid}/DeleteRetweet`
      : `https://x.com/i/api/graphql/${deleteQid}/DeleteTweet`;

    const body = useDeleteRetweet
      ? { variables: { source_tweet_id: t.sourceTweetId || t.id, dark_request: false }, queryId: deleteRtQid }
      : { variables: { tweet_id: t.id, dark_request: false }, queryId: deleteQid };

    let res;
    let text;
    try {
      ({ res, text } = await fetchWithBodyTimeout(endpoint, {
        method: "POST",
        headers: getHeaders(cfg),
        credentials: "include",
        body: JSON.stringify(body)
      }));
    } catch (err) {
      if (!isRunning) return { aborted: true };
      if (retry < 3) {
        log(`[네트워크/타임아웃] 삭제 요청 오류(${err.message}). 5초 후 재시도 (${retry + 1}/3)...`);
        await interruptibleSleep(5000);
        if (!isRunning) return { aborted: true };
        return deleteItem(t, cfg, retry + 1);
      }
      throw new Error(`삭제 네트워크/타임아웃 재시도 한도(3회) 초과: ${err.message}`);
    }

    if (res.status === 429) {
      if (retry >= 3) throw new Error("삭제 429 재시도 한도(3회) 초과");
      const waitMs = calcResetWaitMs(res);
      log(`[429] 삭제 제한 감지. ${Math.ceil(waitMs / 1000)}초 대기 후 재시도 (${retry + 1}/3)...`);
      await interruptibleSleep(waitMs);
      if (!isRunning) return { aborted: true };
      return deleteItem(t, cfg, retry + 1);
    }

    if (res.status >= 500 && retry < 3) {
      log(`[HTTP ${res.status}] 삭제 일시 오류. 5초 후 재시도 (${retry + 1}/3)...`);
      await interruptibleSleep(5000);
      if (!isRunning) return { aborted: true };
      return deleteItem(t, cfg, retry + 1);
    }

    if (res.status === 403 || res.status === 404) {
      throw new Error(`삭제 HTTP ${res.status}: Query ID 만료 또는 x-client-transaction-id 필요`);
    }
    if (!res.ok) {
      throw new Error(`${useDeleteRetweet ? "DeleteRetweet" : "DeleteTweet"} 실패 (HTTP ${res.status})`);
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      if (retry < 3) {
        log(`[응답 파싱 오류] 삭제 JSON 파싱 실패(${err.message}). 5초 후 재시도 (${retry + 1}/3)...`);
        await interruptibleSleep(5000);
        if (!isRunning) return { aborted: true };
        return deleteItem(t, cfg, retry + 1);
      }
      throw new Error(`삭제 응답 JSON 파싱 실패: ${err.message}`);
    }

    const gqlErr = parseGraphqlErrors(json);
    if (gqlErr) {
      if (gqlErr.isNotFound) {
        return { skipped: true, reason: `이미 없음(${gqlErr.code})` };
      }
      if (gqlErr.isRateLimit && retry < 3) {
        const waitMs = calcResetWaitMs(res);
        log(`[GQL RateLimit] 삭제 제한(${gqlErr.code}). ${Math.ceil(waitMs / 1000)}초 대기...`);
        await interruptibleSleep(waitMs);
        if (!isRunning) return { aborted: true };
        return deleteItem(t, cfg, retry + 1);
      }
      throw new Error(`삭제 GraphQL 오류(${gqlErr.code}): ${gqlErr.msg}`);
    }

    await checkRateLimitHeaders(res, "Delete");
    return { deleted: true };
  };

  const loadProgress = async (resume, op = null) => {
    if (!resume) return { processedSet: new Set(), cursorsByOp: {}, lastCursor: null };
    const { progressState } = await chrome.storage.local.get("progressState");
    const cursorsByOp = { ...(progressState?.cursorsByOp || {}) };
    // 기존 단일 lastCursor는 UserRepliesTimeline 전용이었으므로 호환 마이그레이션
    if (progressState?.lastCursor && !cursorsByOp.UserRepliesTimeline) {
      cursorsByOp.UserRepliesTimeline = progressState.lastCursor;
    }
    return {
      processedSet: new Set(progressState?.processedIds || []),
      cursorsByOp,
      lastCursor: op ? (cursorsByOp[op] || null) : null
    };
  };

  const saveProgress = async (processedSet, cursorsByOp, op = null, cursor = null) => {
    const nextCursors = { ...(cursorsByOp || {}) };
    if (op) {
      if (cursor) {
        nextCursors[op] = cursor;
      } else {
        delete nextCursors[op];
      }
    }
    await chrome.storage.local.set({
      progressState: {
        processedIds: Array.from(processedSet),
        cursorsByOp: nextCursors,
        lastCursor: op ? (cursor || null) : null,
        lastOp: op || null,
        updatedAt: Date.now()
      }
    });
  };

  const applyPacing = async (deletedCount, cfg) => {
    if (deletedCount > 0 && deletedCount % cfg.cooldownEvery === 0) {
      log(`[배치 쿨다운] ${deletedCount}건 삭제 완료 -> ${cfg.cooldownSec}초(+지터) 휴식`);
      await jitterSleep(cfg.cooldownSec * 1000, 15000);
    } else {
      await jitterSleep(cfg.delayMs, 2000);
    }
  };

  const runTimelineMode = async (cfg, processedSet, cursorsByOp, op, startCursor) => {
    const userId = resolveUserId(cfg.userId);
    let cursor = startCursor;
    let pageNum = 0;
    const seenInRun = new Set();

    log(`타임라인 모드 시작 (API: ${op}, UserID: ${userId}, DRY_RUN: ${cfg.dryRun}, 이어하기 커서: ${cursor ? "있음" : "처음부터"})`);

    while (isRunning) {
      const json = await fetchTimelinePage(op, userId, cursor, cfg);
      if (!json || !isRunning) break;

      pageNum++;
      const rejectCounts = { date: 0, type: 0, media: 0, keyword: 0, protect: 0 };
      const typeBreakdown = { normal: 0, rt: 0, quote: 0, atStart: 0 };
      let minTs = Infinity;
      let maxTs = -Infinity;

      const instructions = extractTimelineInstructions(json);
      const addEntries = instructions.find((i) => i.type === "TimelineAddEntries");
      const isTerminated = instructions.some((i) => i.type === "TimelineTerminateTimeline");
      const entries = addEntries?.entries || [];

      const tweets = extractMyTweets(entries, userId);

      for (const t of tweets) {
        if (!isRunning) break;
        if (seenInRun.has(t.id)) continue;
        seenInRun.add(t.id);
        stats.scanned++;

        const ts = t.createdAt.getTime();
        if (Number.isFinite(ts)) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        }

        if (processedSet.has(t.id)) {
          stats.skipped++;
          continue;
        }

        const rejectReason = getRejectReason(t, cfg);
        if (rejectReason) {
          rejectCounts[rejectReason]++;
          if (rejectReason === "type") {
            if (t.isRetweet) typeBreakdown.rt++;
            else if (t.isQuote) typeBreakdown.quote++;
            else typeBreakdown.normal++;
            if (!t.isRetweet && /^@\w+/.test(t.text.trim())) typeBreakdown.atStart++;
          }
          continue;
        }
        stats.matched++;

        if (cfg.dryRun) {
          log(`[DRY-RUN] ${t.createdAt.toISOString().slice(0, 10)} | ${t.id} | ${t.text.slice(0, 28)}`);
        } else {
          const outcome = await deleteItem(t, cfg);
          if (outcome.aborted || !isRunning) break;

          processedSet.add(t.id);
          if (outcome.skipped) {
            stats.skipped++;
            log(`[스킵] ${t.id} (${outcome.reason})`);
          } else {
            stats.deleted++;
            log(`[삭제 #${stats.deleted}] ${t.createdAt.toISOString().slice(0, 10)} | ${t.id}`);
          }

          if (stats.deleted % 5 === 0) {
            await saveProgress(processedSet, cursorsByOp, op, cursor);
          }
          await applyPacing(stats.deleted, cfg);
        }
      }

      const rangeStr = Number.isFinite(minTs)
        ? `${new Date(minTs).toISOString().slice(0, 10)}~${new Date(maxTs).toISOString().slice(0, 10)}`
        : "-";
      log(
        `[페이지 #${pageNum}] 구간:${rangeStr} | 본인:${tweets.length} | 탈락(기간:${rejectCounts.date}, 유형:${rejectCounts.type}[일반:${typeBreakdown.normal}/RT:${typeBreakdown.rt}/인용:${typeBreakdown.quote}/@시작:${typeBreakdown.atStart}], 미디어:${rejectCounts.media}, 키워드:${rejectCounts.keyword}, 보호:${rejectCounts.protect})`
      );

      pushStateToBg(false);

      const bottom = extractBottomCursor(instructions, entries);
      const nextCursor = isRunning ? (bottom || cursor) : cursor;
      if (nextCursor) {
        cursorsByOp[op] = nextCursor;
      }
      if (!cfg.dryRun) {
        await saveProgress(processedSet, cursorsByOp, op, nextCursor);
      }

      if (!isRunning) break;

      if (isTerminated || !bottom || bottom === cursor) {
        log(`${op} 조회 한계/끝 도달 (과거 데이터는 아카이브 모드를 사용하세요).`);
        break;
      }

      cursor = bottom;
      await jitterSleep(Math.max(2000, Math.floor(cfg.delayMs * 0.6)), 1000);
    }
  };

  const runArchiveMode = async (cfg, processedSet, cursorsByOp) => {
    const { archiveQueue, archiveTotal } = await chrome.storage.local.get([
      "archiveQueue",
      "archiveTotal"
    ]);
    if (!Array.isArray(archiveQueue) || archiveQueue.length === 0) {
      throw new Error("저장된 아카이브 삭제 큐가 없습니다. 팝업에서 tweets.js를 다시 선택하세요.");
    }

    stats.scanned = archiveTotal || archiveQueue.length;
    stats.matched = archiveQueue.length;
    log(`아카이브 모드 시작 (대상: ${archiveQueue.length}건, DRY_RUN: ${cfg.dryRun})`);

    let dryLogged = 0;
    for (let i = 0; i < archiveQueue.length; i++) {
      if (!isRunning) break;
      const item = archiveQueue[i];

      if (processedSet.has(item.id)) {
        stats.skipped++;
        continue;
      }

      const dateLabel = String(item.createdAt || "").slice(0, 10);
      if (cfg.dryRun) {
        if (dryLogged < 100) {
          log(`[DRY-RUN] ${dateLabel} | ${item.id} | ${String(item.text || "").slice(0, 28)}`);
        } else if (dryLogged === 100) {
          log(`[DRY-RUN] 100건 이후 개별 로그는 생략합니다 (나머지 건수 집계 중)...`);
        }
        dryLogged++;
        if (dryLogged % 500 === 0) {
          pushStateToBg(false);
          await new Promise((r) => setTimeout(r, 0));
        }
      } else {
        const outcome = await deleteItem(item, cfg);
        if (outcome.aborted || !isRunning) break;

        processedSet.add(item.id);
        if (outcome.skipped) {
          stats.skipped++;
          log(`[스킵] ${item.id} (${outcome.reason})`);
        } else {
          stats.deleted++;
          log(`[삭제 #${stats.deleted}/${archiveQueue.length}] ${dateLabel} | ${item.id}`);
        }

        if ((stats.deleted + stats.skipped) % 5 === 0) {
          await saveProgress(processedSet, cursorsByOp);
        }
        await applyPacing(stats.deleted, cfg);
      }
    }

    if (!cfg.dryRun) {
      await saveProgress(processedSet, cursorsByOp);
    }
  };

  const runCleaner = async (cfg) => {
    isRunning = true;
    logs = [];
    stats = { scanned: 0, matched: 0, deleted: 0, skipped: 0 };
    ensurePort();
    pushStateToBg(true);

    try {
      // storage에 저장된 최신 자동 감지 Query ID 동기화
      try {
        const stored = (await chrome.storage.local.get("detectedQueryIds")).detectedQueryIds;
        if (stored && typeof stored === "object") {
          Object.assign(detectedQueryIds, stored);
        }
      } catch (_) {}

      if (cfg.mode === "archive") {
        const { processedSet, cursorsByOp } = await loadProgress(cfg.resumeProgress, null);
        await runArchiveMode(cfg, processedSet, cursorsByOp);
      } else {
        const op = resolveTimelineOperation(cfg);
        const { processedSet, cursorsByOp, lastCursor } = await loadProgress(cfg.resumeProgress, op);
        await runTimelineMode(cfg, processedSet, cursorsByOp, op, lastCursor);
      }
    } catch (err) {
      log(`오류 중단: ${err.message}`);
    } finally {
      isRunning = false;
      resolvePendingSleep();
      log(`작업 종료. 스캔:${stats.scanned} / 매칭:${stats.matched} / 삭제:${stats.deleted} / 스킵:${stats.skipped}`);
      notifyRunEnded();
    }
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === "START") {
      if (isRunning) {
        sendResponse({ ok: false, reason: "이미 실행 중입니다." });
        return;
      }
      runCleaner(msg.config);
      sendResponse({ ok: true });
    } else if (msg.action === "STOP") {
      isRunning = false;
      if (activeFetchController) {
        try { activeFetchController.abort(); } catch (_) {}
      }
      resolvePendingSleep();
      log("사용자 중단 요청됨.");
      sendResponse({ ok: true });
    } else if (msg.action === "STATUS") {
      sendResponse({ isRunning, logs, stats });
    }
  });
})();
