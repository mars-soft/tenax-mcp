import zlib from "node:zlib";

const INDEX_BATCH_TURNS = 200;
const PREBUNDLE_NEIGHBORS_TOP_K = 6;
const MAX_RERANK_CAND_CHARS = 1200;
const MAX_NEIGHBOR_CHARS = 400;
const MIN_COMPRESS_BYTES = 1024;
const CLIENT_USER_AGENT = "tenax-mcp-client/0.1.0";
const FEEDBACK_TIMEOUT_MS = 2_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_WAKE_RETRIES = 15;
const MIN_RETRY_ATTEMPT_MS = 250;
const WAKE_DELAY_SCHEDULE_MS = [750, 1000, 1500, 2000, 2500];
const NON_RETRYABLE_503_ERRORS = new Set([
  "origin_not_configured",
  "proxy_not_configured",
  "store_not_configured",
]);

function clipMiddle(text, maxChars) {
  const s = String(text || "").trim();
  if (s.length <= maxChars) {
    return s;
  }
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head - 9;
  return `${s.slice(0, head)}\n...\n${s.slice(-tail)}`;
}

function clipTail(text, maxChars) {
  const s = String(text || "").trim();
  return s.length <= maxChars ? s : s.slice(-maxChars);
}

function clipHead(text, maxChars) {
  const s = String(text || "").trim();
  return s.length <= maxChars ? s : s.slice(0, maxChars);
}

function parseRetryAfterHeaderMs(headerVal) {
  const raw = String(headerVal || "").trim();
  if (!raw) {
    return null;
  }
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(30_000, Math.ceil(secs * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(30_000, Math.ceil(delta));
    }
  }
  return null;
}

function computeRateLimitDelayMs(headerVal, rateAttempt) {
  const fromHeader = parseRetryAfterHeaderMs(headerVal);
  if (fromHeader !== null) {
    return fromHeader;
  }
  return 1000 * (rateAttempt + 1);
}

function computeWakeDelayMs(headerVal, wakeAttempt) {
  const fromHeader = parseRetryAfterHeaderMs(headerVal);
  const base =
    WAKE_DELAY_SCHEDULE_MS[
      Math.min(wakeAttempt, WAKE_DELAY_SCHEDULE_MS.length - 1)
    ];
  if (fromHeader !== null) {
    return Math.min(30_000, Math.max(fromHeader, base));
  }
  return base + Math.floor(Math.random() * 150);
}

export class TenaxCloudClient {
  constructor(apiUrl, apiKey, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.apiUrl = apiUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    const parsedTimeout = Number(timeoutMs);
    this.timeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? parsedTimeout
        : DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async requestJson(method, routePath, body = undefined) {
    if (!this.apiKey) {
      throw new Error(
        "Missing TENAX_API_KEY. Run `tenax-mcp-client init --api-key <key>` or set TENAX_API_KEY."
      );
    }
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": CLIENT_USER_AGENT,
    };
    let payloadBody;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      const rawBuf = Buffer.from(JSON.stringify(body), "utf8");
      if (
        rawBuf.length >= MIN_COMPRESS_BYTES &&
        typeof zlib.zstdCompressSync === "function"
      ) {
        const compressed = zlib.zstdCompressSync(rawBuf, {
          params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 },
        });
        if (compressed.length < rawBuf.length) {
          headers["Content-Encoding"] = "zstd";
          payloadBody = compressed;
        } else {
          payloadBody = rawBuf;
        }
      } else {
        payloadBody = rawBuf;
      }
    }
    const deadline = Date.now() + this.timeoutMs;
    let rateLimitRetries = 0;
    let wakeRetries = 0;
    while (true) {
      const attemptTimeoutMs = Math.max(1, deadline - Date.now());
      const resp = await fetch(`${this.apiUrl}${routePath}`, {
        method,
        headers,
        body: payloadBody,
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });
      if (resp.status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
        const waitMs = computeRateLimitDelayMs(
          resp.headers.get("retry-after"),
          rateLimitRetries
        );
        if (deadline - Date.now() - waitMs >= MIN_RETRY_ATTEMPT_MS) {
          await resp.body?.cancel?.();
          rateLimitRetries += 1;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
      }
      const text = await resp.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
      const errCode =
        typeof parsed?.error === "string"
          ? parsed.error.trim().toLowerCase()
          : "";
      const isTransientWake =
        (resp.status === 503 && !NON_RETRYABLE_503_ERRORS.has(errCode)) ||
        (resp.status === 502 && errCode === "upstream_unavailable");
      if (isTransientWake && wakeRetries < MAX_WAKE_RETRIES) {
        const waitMs = computeWakeDelayMs(
          resp.headers.get("retry-after"),
          wakeRetries
        );
        if (deadline - Date.now() - waitMs >= MIN_RETRY_ATTEMPT_MS) {
          wakeRetries += 1;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
      }
      if (!resp.ok) {
        const detail =
          parsed?.error ||
          text.slice(0, 200).trim() ||
          resp.statusText ||
          "unavailable";
        throw new Error(
          `Tenax API ${method} ${routePath} failed (HTTP ${resp.status}): ${detail}`
        );
      }
      const reqId = resp.headers.get("x-request-id");
      if (reqId && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsed._request_id = reqId;
      }
      return parsed;
    }
  }

  async indexPointers(turns, rotatedFileIds = [], flushToOrigin = true) {
    let totalAdmitted = 0;
    let totalIngested = 0;
    let lastMeta = null;
    if (turns.length === 0 && (rotatedFileIds.length > 0 || flushToOrigin)) {
      return this.requestJson("POST", "/v1/index", {
        turns: [],
        rotated_file_ids: rotatedFileIds,
        flush_to_origin: flushToOrigin,
      });
    }
    for (let i = 0; i < turns.length; i += INDEX_BATCH_TURNS) {
      const slice = turns.slice(i, i + INDEX_BATCH_TURNS);
      const isFirst = i === 0;
      const res = await this.requestJson("POST", "/v1/index", {
        turns: slice,
        rotated_file_ids: isFirst ? rotatedFileIds : [],
        flush_to_origin: flushToOrigin,
      });
      totalAdmitted += Number(res.spans_admitted || 0);
      totalIngested += Number(res.turns_ingested || 0);
      lastMeta = res;
    }
    return {
      ...(lastMeta || {}),
      turns_ingested: totalIngested,
      spans_admitted: totalAdmitted,
      pointer_only: true,
    };
  }

  async recallPointers(params) {
    return this.requestJson("POST", "/v1/pointers", params);
  }

  async rerankStateless(payload) {
    return this.requestJson("POST", "/v1/rerank", payload);
  }

  async status() {
    return this.requestJson("GET", "/v1/tenants/status");
  }

  sendFeedback(payload) {
    if (!this.apiKey || !payload?.query_request_id) {
      return;
    }
    fetch(`${this.apiUrl}/v1/feedback`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": CLIENT_USER_AGENT,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(FEEDBACK_TIMEOUT_MS),
    })
      .then((r) => r.body?.cancel?.())
      .catch(() => {});
  }
}

export function buildRerankRequest(
  query,
  ptrResp,
  localTextsByIdx,
  localNeighborsByIdx,
  opts
) {
  const candidates = [];
  const candPtrMap = [];
  const neighbors = [];
  for (let i = 0; i < ptrResp.pointers.length; i += 1) {
    const p = ptrResp.pointers[i];
    const text = localTextsByIdx.get(i);
    if (!text) {
      continue;
    }
    candidates.push({
      span_id: p.span_id,
      session_num: p.session_num,
      turn_idx: p.turn_idx,
      timestamp_s: p.timestamp_s,
      tier1_score: p.tier1_score,
      text: clipMiddle(text, MAX_RERANK_CAND_CHARS),
    });
    candPtrMap.push(p);
    if (candidates.length <= PREBUNDLE_NEIGHBORS_TOP_K) {
      const nb = localNeighborsByIdx.get(i);
      if (nb && (nb.prev || nb.next)) {
        neighbors.push({
          span_id: p.span_id,
          session_num: p.session_num,
          ...(nb.prev ? { prev: clipTail(nb.prev, MAX_NEIGHBOR_CHARS) } : {}),
          ...(nb.next ? { next: clipHead(nb.next, MAX_NEIGHBOR_CHARS) } : {}),
        });
      }
    }
  }
  return {
    candPtrMap,
    payload: {
      query,
      effective_query: ptrResp.effective_query || query,
      best_lambda: ptrResp.best_lambda || 0,
      margin_delta: ptrResp.margin_delta || 0,
      continuous_confidence: ptrResp.continuous_confidence || 0,
      has_time_window: Boolean(ptrResp.has_time_window),
      tier1_supported: Boolean(ptrResp.tier1_supported),
      explicit_tool: true,
      run_verify: true,
      max_hits: opts.maxHits || 8,
      max_tokens: opts.maxTokens || 1200,
      mode: opts.mode || "snippets",
      compress: Boolean(opts.compress),
      candidates,
      neighbors,
    },
  };
}
