(() => {
  const TARGET_OPS = /\/i\/api\/graphql\/([^/?#]+)\/(UserOriginalsTimeline|UserTweetsAndReplies|UserRepliesTimeline|UserRepostsTimeline|DeleteTweet|DeleteRetweet)\b/;

  const reportUrl = (url) => {
    try {
      if (typeof url !== "string") return;
      const match = url.match(TARGET_OPS);
      if (!match) return;
      window.postMessage(
        {
          source: "x-cleaner-hook",
          queryId: match[1],
          op: match[2]
        },
        window.location.origin
      );
    } catch (_) {}
  };

  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (...args) {
        try {
          const input = args[0];
          const url = typeof input === "string" ? input : input?.url;
          reportUrl(url);
        } catch (_) {}
        return origFetch.apply(this, args);
      };
    }
  } catch (_) {}

  try {
    const origOpen = XMLHttpRequest.prototype.open;
    if (typeof origOpen === "function") {
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        try {
          reportUrl(typeof url === "string" ? url : String(url));
        } catch (_) {}
        return origOpen.call(this, method, url, ...rest);
      };
    }
  } catch (_) {}
})();
