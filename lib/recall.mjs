import { buildRerankRequest } from "./cloud.mjs";
import { resolveRealDir } from "./log_discovery.mjs";
import { readTurnsForPointers } from "./logs.mjs";
import { resolveAllowedLocalLogPath, syncLocalLogs } from "./sync.mjs";

const NEIGHBOR_FETCH_TOP_K = 10;

export async function runPointerRecall(
  cloud,
  state,
  statePath,
  logDirs,
  args,
  maxAgeDays = null
) {
  const t0 = Date.now();
  const excludeSessionId =
    typeof args.exclude_session_id === "string"
      ? args.exclude_session_id.trim()
      : "";
  const scopedSessionIds = Array.isArray(args.session_ids)
    ? args.session_ids.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  await syncLocalLogs(cloud, state, statePath, logDirs, maxAgeDays, true, {
    excludeSessionId: excludeSessionId || null,
    onlySessionIds: scopedSessionIds.length > 0 ? scopedSessionIds : null,
  });
  const ptrParams = {
    query: String(args.query || "").trim(),
    ...(Array.isArray(args.queries) ? { queries: args.queries } : {}),
    ...(args.project ? { project: args.project } : {}),
    ...(args.source ? { source: args.source } : {}),
    ...(typeof args.since_days === "number"
      ? { since_days: args.since_days }
      : {}),
    ...(args.exclude_session_id
      ? { exclude_session_id: args.exclude_session_id }
      : {}),
    ...(Array.isArray(args.session_ids) && args.session_ids.length > 0
      ? { session_ids: args.session_ids }
      : {}),
  };
  const ptrResp = await cloud.recallPointers(ptrParams);
  if (!Array.isArray(ptrResp.pointers) || ptrResp.pointers.length === 0) {
    return {
      confidence: "abstain",
      supported: false,
      abstained: true,
      fallback_advice: "No indexed memory matched this query.",
      provider: "cloud-pointer",
      latency_total_ms: Date.now() - t0,
      hits: [],
    };
  }

  const realBases = logDirs.map(resolveRealDir).filter(Boolean);
  const wantedByFile = new Map();
  const realPathByFileId = new Map();
  for (let i = 0; i < ptrResp.pointers.length; i += 1) {
    const p = ptrResp.pointers[i];
    if (!Object.hasOwn(state.idToPath, p.file_id)) {
      continue;
    }
    const candidatePath = state.idToPath[p.file_id];
    let realPath = realPathByFileId.get(p.file_id);
    if (realPath === undefined) {
      realPath = resolveAllowedLocalLogPath(candidatePath, logDirs, realBases);
      realPathByFileId.set(p.file_id, realPath);
    }
    if (!realPath) {
      continue;
    }
    let set = wantedByFile.get(realPath);
    if (!set) {
      set = { source: p.source || "generic_jsonl", turns: new Set() };
      wantedByFile.set(realPath, set);
    }
    set.turns.add(p.turn_idx);
    if (i < NEIGHBOR_FETCH_TOP_K) {
      if (p.turn_idx > 0) {
        set.turns.add(p.turn_idx - 1);
      }
      set.turns.add(p.turn_idx + 1);
    }
  }

  const loadedByFile = new Map();
  for (const [realPath, info] of wantedByFile.entries()) {
    try {
      const hint = Object.hasOwn(state.files, realPath)
        ? state.files[realPath]
        : null;
      loadedByFile.set(
        realPath,
        readTurnsForPointers(realPath, info.source, info.turns, true, hint)
      );
    } catch {
      continue;
    }
  }

  const localTextsByIdx = new Map();
  const localNeighborsByIdx = new Map();
  for (let i = 0; i < ptrResp.pointers.length; i += 1) {
    const p = ptrResp.pointers[i];
    const realPath = realPathByFileId.get(p.file_id);
    const loaded = realPath ? loadedByFile.get(realPath) : null;
    if (!loaded) {
      continue;
    }
    const cur = loaded.byTurn.get(p.turn_idx);
    if (!cur) {
      continue;
    }
    localTextsByIdx.set(i, cur.text);
    const prev =
      p.turn_idx > 0 ? loaded.byTurn.get(p.turn_idx - 1)?.text : undefined;
    const next = loaded.byTurn.get(p.turn_idx + 1)?.text;
    if (prev || next) {
      localNeighborsByIdx.set(i, { prev, next });
    }
  }

  const { candPtrMap, payload } = buildRerankRequest(
    ptrParams.query,
    ptrResp,
    localTextsByIdx,
    localNeighborsByIdx,
    {
      maxHits: args.max_hits,
      maxTokens: args.max_tokens,
      mode: args.mode,
      compress: args.compress,
    }
  );
  if (payload.candidates.length === 0) {
    return {
      confidence: "abstain",
      supported: false,
      abstained: true,
      fallback_advice: "Indexed pointers could not be read from local files.",
      provider: "cloud-pointer",
      latency_total_ms: Date.now() - t0,
      hits: [],
    };
  }

  const rr = await cloud.rerankStateless(payload);
  const hits = (rr.packed_hits || []).map((ph) => {
    const p = candPtrMap[ph.cand_idx];
    const localPath = realPathByFileId.get(p.file_id) || p.file_id;
    return {
      rank: ph.rank,
      session_id: p.session_id,
      source: p.source,
      project: p.project,
      file_path: localPath,
      line_no: p.line_no,
      turn_idx: p.turn_idx,
      timestamp_s: p.timestamp_s,
      speaker: p.speaker,
      score: ph.score,
      snippet: ph.snippet,
    };
  });

  return {
    confidence: rr.confidence,
    supported: rr.supported,
    abstained: rr.abstained,
    fallback_advice: rr.fallback_advice,
    fg: rr.fg,
    qa_gate: rr.qa_gate,
    provider: `cloud:${rr.provider}`,
    latency_t1_ms: ptrResp.latency_t1_ms,
    latency_rerank_ms: rr.latency_rerank_ms,
    latency_total_ms: Date.now() - t0,
    returned_tokens: rr.returned_tokens,
    query_request_id: rr._request_id || null,
    hits,
  };
}

export function formatRecallText(out) {
  const lines = [
    `tenax_recall: confidence=${out.confidence} supported=${out.supported} latency_ms=${Math.round(out.latency_total_ms)} tokens=${out.returned_tokens || 0} provider=${out.provider}`,
    `advice: ${out.fallback_advice || ""}`,
  ];
  for (const h of out.hits || []) {
    lines.push(
      `\n[${h.rank}] session=${h.session_id} project=${h.project} turn=${h.turn_idx} line=${h.line_no} speaker=${h.speaker} score=${Number(h.score).toFixed(3)}\nfile: ${h.file_path}\n${h.snippet}`
    );
  }
  return lines.join("\n");
}

export function readLocalSession(state, logDirs, args) {
  const explicitPath =
    typeof args.file_path === "string" ? args.file_path.trim() : "";
  const sid =
    typeof args.session_id === "string" ? args.session_id.trim() : "";
  const sessionPath =
    sid && Object.hasOwn(state.sessions, sid) ? state.sessions[sid] : "";
  const rawPath = explicitPath || sessionPath;
  if (!rawPath || typeof rawPath !== "string") {
    throw new Error("Unknown session_id or missing file_path");
  }
  const realPath = resolveAllowedLocalLogPath(rawPath, logDirs);
  if (!realPath) {
    throw new Error(
      "file_path is outside tracked session log directories or is not a regular .jsonl file"
    );
  }
  const center = Math.max(0, Number(args.turn_idx) || 0);
  const before = Math.min(20, Math.max(0, Number(args.before ?? 3)));
  const after = Math.min(20, Math.max(0, Number(args.after ?? 5)));
  const wanted = [];
  for (let i = Math.max(0, center - before); i <= center + after; i += 1) {
    wanted.push(i);
  }
  const tracked = Object.hasOwn(state.files, realPath)
    ? state.files[realPath]
    : null;
  const source = tracked?.source || "generic_jsonl";
  const loaded = readTurnsForPointers(realPath, source, wanted, false, tracked);
  const turns = wanted.map((idx) => loaded.byTurn.get(idx)).filter(Boolean);
  return {
    session_id: loaded.sessionId,
    file_path: realPath,
    project: loaded.project,
    total_turns: loaded.totalTurns,
    turns,
  };
}
