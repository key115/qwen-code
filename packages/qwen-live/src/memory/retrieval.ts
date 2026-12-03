/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
  type MemoryLogger,
} from './config.js';
import { searchVectors, type EmbeddingClient } from './embed.js';
import {
  charLength,
  renderSegmentBody,
  type DialogueSegmentRow,
  type EnvObservationRow,
  type RenderTurn,
} from './render.js';
import type { StoredVector } from './store.js';
import { queryTerms } from './tokenize.js';

// 【補足】このファイルの役割: omniretrieve ツール（tools.ts）による過去記憶の検索エンジン。
// 「全文検索（SQLite FTS5 の BM25）」と「ベクトル検索（embed.ts）」の 2 系統で候補を集め、スコアを融合する
// ハイブリッド検索（hybrid search）を行う。
// - searchDialogue(): 過去の会話セグメント（dialogue_segments）+ まだ保存前の直近ターンを検索
// - searchEnv(): 視覚観察メモ（stm_env）を検索
// 呼び出し元: memory/session.ts の MemorySession.performRetrieve()（モデルが omniretrieve を呼んだとき）。
// 結果は render.ts で描画され、プロンプトの <retrieved> セクションに入る。
// 検索語の分かち書き（中国語は jieba）は tokenize.ts の queryTerms() が行う。

// 【補足】検索結果と診断情報。T はジェネリクス（Java の <T> と同じ）で、会話か視覚観察かで行の型が変わる。
// bm25Hits / vectorHits / tailHits は各系統のヒット数、truncated は上限により結果を削ったかどうか。
export interface RetrievalResult<T = DialogueSegmentRow | EnvObservationRow> {
  segments: T[];
  usedVector: boolean;
  bm25Hits: number;
  vectorHits: number;
  tailHits: number;
  truncated: boolean;
}

// 【補足】Pick<T, K> は型 T から指定プロパティだけを抜き出した型。EmbeddingClient 全体ではなく、
// 検索に必要な 4 メンバーだけに依存させることで、テストで簡単なスタブを渡せるようにしている。
type QueryEmbedder = Pick<
  EmbeddingClient,
  'available' | 'embedQuery' | 'minSim' | 'vecLimit'
>;

interface SearchOptions {
  database: DatabaseSync;
  query: unknown;
  timeRange?: unknown;
  config?: MemoryConfig['retrieve'];
  embedder?: QueryEmbedder;
  vectors?: readonly StoredVector[];
  now?: Date;
  log?: MemoryLogger;
}

// 【補足】検索中の候補 1 件（セグメントまたは観察の ID）。両系統の情報を 1 つにまとめる。
// - bm25Rank / vectorRank: 各系統での順位（1 始まり）。その系統でヒットしなければ undefined
// - bm25Score: BM25 スコア（SQLite の bm25() は小さいほど良いので符号を反転して「大きいほど良い」にしたもの）
// - andHit: 全検索語を含む（AND 検索でもヒットした）か
interface Candidate {
  id: number;
  bm25Rank?: number;
  vectorRank?: number;
  similarity?: number;
  bm25Score?: number;
  andHit?: boolean;
}

// 【補足】ツール引数 time_range = [何日前から, 何日前まで] を Unix 秒の範囲 [fromEpoch, toEpoch] に変換する。
// 例: now が 8/10 12:00 で [14, 1] → 7/27 12:00 〜 8/9 12:00。
// モデルが順序を逆に書いても（[1, 14]）大きい方を「古い側」として扱い、swapped=true でログに残す。
// 形式が不正（2 要素の有限数でない）なら範囲なし（全期間）を返す。
export function resolveTimeRange(
  timeRange: unknown,
  now = new Date(),
): {
  fromEpoch?: number;
  toEpoch?: number;
  swapped: boolean;
} {
  if (
    !Array.isArray(timeRange) ||
    timeRange.length !== 2 ||
    timeRange.some(
      (value) => typeof value !== 'number' || !Number.isFinite(value),
    )
  )
    return { swapped: false };
  const [first, second] = timeRange as [number, number];
  const older = Math.max(first, second);
  const newer = Math.min(first, second);
  return {
    fromEpoch: Math.floor(now.getTime() / 1000 - older * 86400),
    toEpoch: Math.floor(now.getTime() / 1000 - newer * 86400),
    swapped: first < second,
  };
}

// 【補足】時間範囲によるスコア倍率。time_range は「絞り込み」ではなく「重み付け」に使う
// （ツール説明にもある通り、範囲外の記憶も検索結果から消えない）。
// - 記憶の期間 [start, end] が範囲と重なる → timeRangeBoost（既定 2 倍）
// - 範囲を前後 timeEdgeDays（既定 2 日）広げると重なる → 中間値（既定 1.5 倍）
// - それ以外・範囲指定なし → 1 倍
function timeMultiplier(
  start: number,
  end: number,
  window: ReturnType<typeof resolveTimeRange>,
  config: MemoryConfig['retrieve'],
): number {
  if (window.fromEpoch === undefined || window.toEpoch === undefined) return 1;
  if (start <= window.toEpoch && end >= window.fromEpoch)
    return config.timeRangeBoost;
  const edge = config.timeEdgeDays * 86400;
  return edge > 0 &&
    start <= window.toEpoch + edge &&
    end >= window.fromEpoch - edge
    ? 1 + (config.timeRangeBoost - 1) / 2
    : 1;
}

function emptyResult<T>(): RetrievalResult<T> {
  return {
    segments: [],
    usedVector: false,
    bm25Hits: 0,
    vectorHits: 0,
    tailHits: 0,
    truncated: false,
  };
}

// 【補足】FTS5 の全文検索で候補を集める。
// 1. 各検索語を FTS5 のフレーズとしてダブルクォートで囲む（内部の " は "" にエスケープ）。
//    こうしないと検索語中の記号が FTS5 の演算子として解釈され、構文エラーや意図しない検索になる
// 2. OR 検索（どれかの語を含む）で bm25 の良い順に最大 ftsLimit 件取得し、順位とスコアを記録
// 3. ヒットが ftsAndTryThreshold（既定 20）件を超え、語が複数ある場合は AND 検索（全語を含む）も行い、
//    該当候補に andHit 印を付ける（後で andBoost 倍される）。ヒットが多すぎて OR だけでは絞れないときの補正
// テーブル名・列名を文字列連結しているが、値は kind から決まる固定値のみなので SQL インジェクションの心配はない。
// 検索語自体はプレースホルダ（?）で渡している。
function lexicalCandidates(
  database: DatabaseSync,
  terms: string[],
  config: MemoryConfig['retrieve'],
  kind: 'dialogue' | 'env',
): Map<number, Candidate> {
  const quoted = terms.map((term) => `"${term.replaceAll('"', '""')}"`);
  const table = kind === 'dialogue' ? 'dialogue_fts' : 'env_fts';
  const key = kind === 'dialogue' ? 'seg_id' : 'env_id';
  const rows = database
    .prepare(
      `SELECT ${key} AS id,bm25(${table}) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score,${key} LIMIT ?`,
    )
    .all(quoted.join(' OR '), config.ftsLimit);
  const candidates = new Map<number, Candidate>();
  rows.forEach((row, index) =>
    candidates.set(Number(row['id']), {
      id: Number(row['id']),
      bm25Rank: index + 1,
      bm25Score: -Number(row['score']),
    }),
  );
  if (rows.length > config.ftsAndTryThreshold && terms.length > 1) {
    const strict = database
      .prepare(
        `SELECT ${key} AS id FROM ${table} WHERE ${table} MATCH ? ORDER BY bm25(${table}) LIMIT ?`,
      )
      .all(quoted.join(' AND '), config.ftsLimit);
    for (const row of strict) {
      const candidate = candidates.get(Number(row['id']));
      if (candidate) candidate.andHit = true;
    }
  }
  return candidates;
}

// 【補足】ベクトル検索で候補を追加する（既存候補には vectorRank と similarity を書き足す）。
// 埋め込みが使えない・保存ベクトルが無い・クエリ埋め込みが失敗/タイムアウトした場合は何もせず
// usedVector=false を返す（全文検索の結果だけで続行する。会話の応答を遅らせないための設計）。
async function addVectorCandidates(
  options: SearchOptions,
  candidates: Map<number, Candidate>,
): Promise<{ usedVector: boolean; vectorHits: number }> {
  if (
    !options.embedder?.available ||
    !options.vectors?.length ||
    typeof options.query !== 'string'
  )
    return { usedVector: false, vectorHits: 0 };
  let query: Float32Array | null;
  try {
    query = await options.embedder.embedQuery(options.query);
  } catch {
    options.log?.('memory.embed.failed', { reason: 'query_failed' });
    return { usedVector: false, vectorHits: 0 };
  }
  if (!query) return { usedVector: false, vectorHits: 0 };
  const hits = searchVectors(
    options.vectors,
    query,
    options.embedder.minSim,
    options.embedder.vecLimit,
  );
  hits.forEach((hit, index) => {
    const candidate = candidates.get(hit.refId) ?? { id: hit.refId };
    candidate.vectorRank = index + 1;
    candidate.similarity = hit.similarity;
    candidates.set(hit.refId, candidate);
  });
  return { usedVector: true, vectorHits: hits.length };
}

// 【補足】SQLite の行（値の型が不定）を DialogueSegmentRow 型に変換する。
function decodeSegment(row: Record<string, unknown>): DialogueSegmentRow {
  return {
    id: Number(row['id']),
    session_id: row['session_id'] === null ? null : String(row['session_id']),
    turn_from: Number(row['turn_from']),
    turn_to: Number(row['turn_to']),
    n_turns: Number(row['n_turns']),
    start_ts: String(row['start_ts']),
    end_ts: String(row['end_ts']),
    start_epoch: Number(row['start_epoch']),
    end_epoch: Number(row['end_epoch']),
    body: String(row['body']),
    cut_reason: String(row['cut_reason']),
    n_chars: Number(row['n_chars']),
  };
}

// 【補足】過去の会話を検索する。手順:
// 1. クエリを検索語に分割（空なら結果なし）
// 2. 全文検索とベクトル検索で候補を集める
// 3. 各候補のセグメントを読み込み、削除済みセッション（library_sessions.active=0）のものは除外する
// 4. RRF（Reciprocal Rank Fusion、相互順位融合）でスコア化:
//      score = 1/(rrfK + BM25順位) + 1/(rrfK + ベクトル順位)   （rrfK 既定 60、ヒットしなかった系統は 0）
//    スコアの尺度が違う 2 系統を「順位」だけで公平に合算できる定番手法。両方で上位なら高得点になる
//    さらに AND ヒットなら ×andBoost、時間範囲に合えば ×timeMultiplier
// 5. まだ DB に保存されていない直近ターン（tailTurns）に検索語が含まれれば、id=-1 の疑似セグメントとして追加
//    （スコアは「BM25 で 1 位だった」相当 = 1/(rrfK+1) に時間倍率を掛けたもの）
// 6. スコア降順に並べ、上位 topK 件を合計文字数 maxChars まで採用（1 件目は必ず採用）
export async function searchDialogue(
  options: SearchOptions & { tailTurns?: readonly RenderTurn[] },
): Promise<RetrievalResult<DialogueSegmentRow>> {
  const config = options.config ?? DEFAULT_MEMORY_CONFIG.retrieve;
  const result = emptyResult<DialogueSegmentRow>();
  const terms = queryTerms(options.query);
  if (!terms.length) return result;
  const candidates = lexicalCandidates(
    options.database,
    terms,
    config,
    'dialogue',
  );
  result.bm25Hits = candidates.size;
  // 【補足】Object.assign で usedVector / vectorHits を result に上書きコピーする。
  Object.assign(result, await addVectorCandidates(options, candidates));
  const window = resolveTimeRange(options.timeRange, options.now);
  if (window.swapped) options.log?.('memory.retrieve.time_range_swapped');
  const scored: DialogueSegmentRow[] = [];
  let inactive = 0;
  for (const candidate of candidates.values()) {
    const row = options.database
      .prepare(
        'SELECT s.*,COALESCE(l.active,1) AS session_active FROM dialogue_segments s LEFT JOIN library_sessions l ON l.session_id=s.session_id WHERE s.id=?',
      )
      .get(candidate.id);
    if (!row || !Number(row['session_active'])) {
      inactive++;
      continue;
    }
    const segment = decodeSegment(row);
    let score =
      (candidate.bm25Rank === undefined
        ? 0
        : 1 / (config.rrfK + candidate.bm25Rank)) +
      (candidate.vectorRank === undefined
        ? 0
        : 1 / (config.rrfK + candidate.vectorRank));
    if (candidate.andHit) score *= config.andBoost;
    score *= timeMultiplier(
      segment.start_epoch,
      segment.end_epoch,
      window,
      config,
    );
    scored.push({
      ...segment,
      score,
      similarity: candidate.similarity,
      from_tail: false,
    });
  }
  if (inactive)
    options.log?.('memory.retrieve.inactive_dropped', { count: inactive });
  // 【補足】直近ターンは FTS に入っていないので、単純な部分文字列一致（大文字小文字を無視）で判定する。
  const tail = options.tailTurns ?? [];
  const haystack = tail
    .map((turn) => `${turn.userText} ${turn.asstText}`)
    .join(' ')
    .toLocaleLowerCase();
  if (
    tail.length &&
    terms.some((term) => haystack.includes(term.toLocaleLowerCase()))
  ) {
    const first = tail[0]!;
    const last = tail[tail.length - 1]!;
    scored.push({
      id: -1,
      session_id: null,
      turn_from: first.turnIdx,
      turn_to: last.turnIdx,
      n_turns: tail.length,
      start_ts: first.userTs,
      end_ts: last.asstTs || last.userTs,
      start_epoch: first.userEpoch,
      end_epoch: last.asstEpoch || last.userEpoch,
      body: renderSegmentBody(tail),
      cut_reason: 'tail_buffer',
      from_tail: true,
      score:
        timeMultiplier(
          first.userEpoch,
          last.asstEpoch || last.userEpoch,
          window,
          config,
        ) /
        (config.rrfK + 1),
    });
    result.tailHits = 1;
  }
  scored.sort(
    (left, right) =>
      (right.score ?? 0) - (left.score ?? 0) || left.id - right.id,
  );
  let used = 0;
  for (const segment of scored.slice(0, config.topK)) {
    const length = charLength(segment.body);
    if (result.segments.length && used + length > config.maxChars) {
      result.truncated = true;
      break;
    }
    used += length;
    result.segments.push(segment);
  }
  if (scored.length > result.segments.length) result.truncated = true;
  return result;
}

// 【補足】視覚観察メモを検索する。会話検索との違い:
// - RRF ではなく、全文検索でヒットしたものは BM25 スコア、ベクトルだけでヒットしたものは類似度をスコアにし、
//   並べ替えでは「全文検索ヒットを常に優先」→ スコア → 新しい順 とする
// - 観察は intervalSec（既定 60 秒）ごとにほぼ同じ内容が記録されがちなので、既に選んだ観察と
//   envMinGapSec（既定 600 秒）以内に記録されたものは「同じ場面の重複」としてスキップする（clustered）
// - 期限切れ（active=0）の観察も除外する
// 最後に topK 件・合計 maxChars 文字までに絞る。
export async function searchEnv(
  options: SearchOptions,
): Promise<RetrievalResult<EnvObservationRow>> {
  const config = options.config ?? DEFAULT_MEMORY_CONFIG.retrieve;
  const result = emptyResult<EnvObservationRow>();
  const terms = queryTerms(options.query);
  if (!terms.length) return result;
  const candidates = lexicalCandidates(options.database, terms, config, 'env');
  result.bm25Hits = candidates.size;
  Object.assign(result, await addVectorCandidates(options, candidates));
  const window = resolveTimeRange(options.timeRange, options.now);
  if (window.swapped) options.log?.('memory.retrieve.time_range_swapped');
  const scored: Array<{ row: EnvObservationRow; lexical: boolean }> = [];
  let inactive = 0;
  for (const candidate of candidates.values()) {
    const record = options.database
      .prepare(
        'SELECT e.*,COALESCE(l.active,1) AS session_active FROM stm_env e LEFT JOIN library_sessions l ON l.session_id=e.src_session WHERE e.id=?',
      )
      .get(candidate.id);
    if (
      !record ||
      !Number(record['active']) ||
      !Number(record['session_active'])
    ) {
      inactive++;
      continue;
    }
    const lexical = candidate.bm25Rank !== undefined;
    let score = lexical
      ? (candidate.bm25Score ?? 0)
      : (candidate.similarity ?? 0);
    if (candidate.andHit) score *= config.andBoost;
    const stamp = Number(record['created_ts']);
    score *= timeMultiplier(stamp, stamp, window, config);
    scored.push({
      lexical,
      row: {
        id: candidate.id,
        content: String(record['content']),
        created_at: String(record['created_at']),
        created_ts: stamp,
        src_session:
          record['src_session'] === null ? null : String(record['src_session']),
        active: Number(record['active']),
        score,
        from_tail: false,
      },
    });
  }
  if (inactive)
    options.log?.('memory.retrieve.inactive_dropped', { count: inactive });
  scored.sort(
    (left, right) =>
      Number(right.lexical) - Number(left.lexical) ||
      (right.row.score ?? 0) - (left.row.score ?? 0) ||
      right.row.created_ts - left.row.created_ts ||
      right.row.id - left.row.id,
  );
  const chosen: EnvObservationRow[] = [];
  let clustered = 0;
  for (const { row } of scored) {
    if (
      config.envMinGapSec > 0 &&
      chosen.some(
        (other) =>
          Math.abs(row.created_ts - other.created_ts) < config.envMinGapSec,
      )
    ) {
      clustered++;
      continue;
    }
    chosen.push(row);
    if (chosen.length >= config.topK) break;
  }
  if (clustered)
    options.log?.('memory.retrieve.env_clustered', { count: clustered });
  let used = 0;
  for (const row of chosen) {
    const length = charLength(row.content);
    if (result.segments.length && used + length > config.maxChars) break;
    used += length;
    result.segments.push(row);
  }
  result.truncated = scored.length > result.segments.length;
  return result;
}
