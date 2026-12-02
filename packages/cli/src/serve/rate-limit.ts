/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` の HTTP デーモン用レート制限（rate limiting）を実装する。
// - トークンバケット（token bucket）方式で、クライアントキー × ティア（prompt / mutation / read）ごとに
//   リクエスト数を制限し、超過時は 429 と Retry-After ヘッダーを返す Express ミドルウェアを生成する。
// - 主な呼び出し元: packages/cli/src/serve/server.ts の createServeApp()（createRateLimiter /
//   setRateLimiter）、packages/cli/src/serve/server/rate-limiter-setup.ts の installRateLimiter()。
// - checkRate() は Express を経由しない ACP-over-HTTP / WebSocket 経路
//   （packages/cli/src/serve/acp-http/index.ts）からも呼ばれ、同じバケットを共有する。
// - getRateLimiter() は run-qwen-serve.ts でヒット数の取得などに使われる（routes/health.ts は
//   server.ts から渡される同名の依存関数経由で limiter を参照する）。
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { isLoopbackBind } from './loopback-binds.js';
import {
  CLIENT_ID_RE,
  MAX_CLIENT_ID_LENGTH,
} from './server/request-helpers.js';

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

// 【補足】ティア（tier）= レート制限の区分。プロンプト送信（高コストな LLM 呼び出し）、状態変更系（mutation）、
// 読み取り系（read）で上限を分ける。TypeScript の文字列リテラルのユニオン型で、Java の enum に近い役割。
export type RateLimitTier = 'prompt' | 'mutation' | 'read';

// 【補足】ティアごとの設定: windowMs（ミリ秒）の間に max 回まで許可する、という意味。
// 内部ではこれを「1 ミリ秒あたり max/windowMs トークン補充」というレートに変換して使う。
export interface RateLimitTierConfig {
  windowMs: number;
  max: number;
}

// 【補足】createRateLimiter() に渡す設定。
// - hostname: バインド先ホスト名。ループバック（127.0.0.1 等）かどうかでクライアントキーの作り方が変わる。
// - workspaceQualifiedAcpEnabled: /workspaces/<id>/acp パスをレート制限の対象外にするかどうか。
// - onLimitReached: 上限到達時のログ用コールバック（サンプリングされ、suppressed は抑制された件数）。
// - onError: ミドルウェア内部で例外が起きたときの通知先（例外時はリクエストを通す fail-open 設計）。
export interface RateLimitConfig {
  tiers: Record<RateLimitTier, RateLimitTierConfig>;
  hostname: string;
  workspaceQualifiedAcpEnabled?: boolean;
  onLimitReached?: (
    tier: RateLimitTier,
    key: string,
    suppressed: number,
  ) => void;
  onError?: (err: unknown, path: string) => void;
}

// 【補足】createRateLimiter() が返すインスタンスの公開 API。
// - middleware: Express に app.use() で登録するミドルウェア。
// - reset(): 全バケットと統計を消去（主にテスト用）。
// - setDraining(true): シャットダウン中（draining）は制限をすべて無効化してリクエストを素通しする。
// - dispose(): GC タイマーを止めてリソースを解放する。
// - getHitCounts(): ティアごとの 429 発生回数のスナップショット。
export interface RateLimiterInstance {
  middleware: RequestHandler;
  /** Check rate limit without Express req/res. Returns true if allowed. （Express の req/res を使わずにレート制限を判定する。許可なら true を返す） */
  checkRate(key: string, tier: RateLimitTier): boolean;
  reset(): void;
  setDraining(v: boolean): void;
  dispose(): void;
  getHitCounts(): Record<RateLimitTier, number>;
}

// ---------------------------------------------------------------------------
// Token Bucket
// トークンバケット
// ---------------------------------------------------------------------------

// 【補足】1 つのバケットの状態。tokens は残りトークン数（小数あり）、lastRefill は最後に補充計算した時刻（ms）。
interface TokenBucket {
  tokens: number;
  lastRefill: number;
}

// 【補足】定数の意味:
// - MAX_BUCKETS: 保持するクライアントキー数の上限。超えた新規キーは制限せず通す（メモリ枯渇防止を優先）。
// - GC_REQUEST_INTERVAL: 1000 リクエストごとに古いバケットを掃除する。
// - GC_TIMER_INTERVAL_MS: リクエストが無くても 5 分ごとにタイマーで掃除する。
// - WORKSPACE_QUALIFIED_ACP_PATH: /workspaces/<id>/acp 形式のパス（大文字小文字無視）。
const MAX_BUCKETS = 10_000;
const GC_REQUEST_INTERVAL = 1000;
const GC_TIMER_INTERVAL_MS = 5 * 60 * 1000;
const WORKSPACE_QUALIFIED_ACP_PATH = /^\/workspaces\/[^/]+\/acp$/i;

// ---------------------------------------------------------------------------
// Tier Resolution
// ティア判定
// ---------------------------------------------------------------------------

// 【補足】HTTP メソッドとパスから適用するティアを決める。null を返したリクエストはレート制限の対象外。
// 判定順序が重要で、上から順に「除外 → prompt → 特定 POST を read 扱い → その他の非 GET は mutation → 残りは read」。
function resolveTier(
  method: string,
  path: string,
  workspaceQualifiedAcpEnabled: boolean,
): RateLimitTier | null {
  // Strip trailing slash for consistent matching
  // 末尾スラッシュを取り除き、一貫したマッチングにする
  const p = path.endsWith('/') && path.length > 1 ? path.slice(0, -1) : path;

  // Exempt: OPTIONS, health, heartbeat, SSE events, ACP transport
  // 除外対象: OPTIONS（CORS プリフライト）、ヘルスチェック、ハートビート、SSE イベント購読、ACP トランスポート
  // 【補足】【推測】これらは長時間接続や定期ポーリングで頻繁に呼ばれるため、制限するとセッション維持が壊れる。
  // ACP トランスポートは acp-http/index.ts 側で、server.ts から渡された checkRate によりメッセージ単位で制限される。
  if (method === 'OPTIONS') return null;
  if ((method === 'GET' || method === 'HEAD') && p === '/health') return null;
  if (
    method === 'POST' &&
    p.startsWith('/session/') &&
    p.endsWith('/heartbeat')
  )
    return null;
  if (method === 'GET' && p.startsWith('/session/') && p.endsWith('/events'))
    return null;
  if (p === '/acp' || p.startsWith('/acp/')) return null;
  if (workspaceQualifiedAcpEnabled && WORKSPACE_QUALIFIED_ACP_PATH.test(p))
    return null;

  // Prompt tier
  // プロンプトティア
  if (method === 'POST' && p.startsWith('/session/') && p.endsWith('/prompt'))
    return 'prompt';

  // 【補足】catalog / live-state は POST だが副作用のない問い合わせなので read ティアとして扱う。
  if (method === 'POST' && /^\/sessions\/catalog$/i.test(p)) return 'read';
  if (method === 'POST' && /^\/sessions\/live-state$/i.test(p)) return 'read';

  // Mutation tier: all remaining non-GET/HEAD
  // 変更系（mutation）ティア: 残りのすべての非 GET/HEAD リクエスト
  if (method !== 'GET' && method !== 'HEAD') return 'mutation';

  // Read tier: all remaining GET/HEAD
  // 読み取り（read）ティア: 残りのすべての GET/HEAD リクエスト
  return 'read';
}

// ---------------------------------------------------------------------------
// Key Extraction
// キー抽出
// ---------------------------------------------------------------------------

function normalizeIp(raw: string): string {
  // Normalize IPv6-mapped IPv4 (::ffff:127.0.0.1 -> 127.0.0.1)
  // IPv6 にマップされた IPv4 アドレスを正規化する（::ffff:127.0.0.1 -> 127.0.0.1）
  if (raw.startsWith('::ffff:')) {
    return raw.slice(7);
  }
  return raw;
}

// 【補足】リクエストからレート制限用のクライアントキーを作る関数を返す（高階関数）。
// - X-Qwen-Client-Id ヘッダーが形式・長さ検証を通れば clientId として使う。
// - ループバックバインド時は全員が同じ IP になるため、IP は使わず "cid:<clientId>" か "anonymous" をキーにする。
// - それ以外は接続元 IP（+ clientId）をキーにする。X-Forwarded-For は信用しない（偽装対策）。
export function createKeyExtractor(hostname: string): (req: Request) => string {
  const loopback = isLoopbackBind(hostname);
  return (req: Request): string => {
    const raw = req.get('x-qwen-client-id');
    const clientId =
      raw && raw.length <= MAX_CLIENT_ID_LENGTH && CLIENT_ID_RE.test(raw)
        ? raw
        : undefined;

    if (loopback) {
      return clientId ? `cid:${clientId}` : 'anonymous';
    }

    const ip = normalizeIp(req.socket?.remoteAddress ?? 'unknown');
    return clientId ? `${ip}:${clientId}` : ip;
  };
}

// ---------------------------------------------------------------------------
// Sampled Logger
// サンプリング付きロガー
// ---------------------------------------------------------------------------

// 【補足】上限到達ログが大量に出ないよう、同一（ティア, キー）について 1 回目と 100 回ごとにだけ出力し、
// 間の件数は suppressed として次回の出力に含める。
interface SampledLogState {
  count: number;
  suppressed: number;
}

const LOG_SAMPLE_INTERVAL = 100;

interface SampledLogger {
  log(tier: RateLimitTier, key: string): void;
  clear(): void;
}

function createSampledLogger(
  onLog: (tier: RateLimitTier, key: string, suppressed: number) => void,
): SampledLogger {
  const state = new Map<string, SampledLogState>();

  return {
    log(tier: RateLimitTier, key: string) {
      const logKey = `${tier}:${key}`;
      let entry = state.get(logKey);
      if (!entry) {
        entry = { count: 0, suppressed: 0 };
        state.set(logKey, entry);
      }
      entry.count++;

      if (entry.count === 1 || entry.count % LOG_SAMPLE_INTERVAL === 0) {
        onLog(tier, key, entry.suppressed);
        entry.suppressed = 0;
      } else {
        entry.suppressed++;
      }
    },
    clear() {
      state.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Factory
// ファクトリー
// ---------------------------------------------------------------------------

// 【補足】レート制限器を生成する本体。状態（buckets, hitCounts など）はクロージャ内に閉じ込められ、
// 返されたオブジェクトのメソッドだけから操作できる（Java の private フィールドを持つクラスに相当）。
export function createRateLimiter(
  config: RateLimitConfig,
): RateLimiterInstance {
  // Defense-in-depth: reject invalid config even if CLI validation ran first.
  // 多層防御: CLI 側の検証が先に実行済みでも、不正な設定はここでも拒否する。
  for (const [tier, cfg] of Object.entries(config.tiers) as Array<
    [RateLimitTier, RateLimitTierConfig]
  >) {
    if (!Number.isFinite(cfg.max) || cfg.max <= 0) {
      throw new Error(
        `rate limit: ${tier}.max must be a positive number, got ${cfg.max}`,
      );
    }
    if (!Number.isFinite(cfg.windowMs) || cfg.windowMs <= 0) {
      throw new Error(
        `rate limit: ${tier}.windowMs must be a positive number, got ${cfg.windowMs}`,
      );
    }
  }

  // 【補足】buckets: クライアントキー → (ティア → バケット) の二段 Map。
  // rates: ティアごとの補充速度（トークン/ミリ秒）。
  const buckets = new Map<string, Map<RateLimitTier, TokenBucket>>();
  const keyExtractor = createKeyExtractor(config.hostname);
  const hitCounts: Record<RateLimitTier, number> = {
    prompt: 0,
    mutation: 0,
    read: 0,
  };
  const rates: Record<RateLimitTier, number> = {
    prompt: config.tiers.prompt.max / config.tiers.prompt.windowMs,
    mutation: config.tiers.mutation.max / config.tiers.mutation.windowMs,
    read: config.tiers.read.max / config.tiers.read.windowMs,
  };

  let draining = false;
  let requestCount = 0;

  const sampledLog = config.onLimitReached
    ? createSampledLogger(config.onLimitReached)
    : undefined;

  // GC: sweep stale buckets
  // GC: 古くなったバケットを掃除する
  // 【補足】あるキーの全ティアで最後の補充（＝最後の消費試行）から windowMs の 2 倍以上経過していれば
  // （＝バケットは満タンに戻っているはずなので）そのキーを削除する。
  function sweep(): void {
    const now = Date.now();
    for (const [key, tierMap] of buckets) {
      let allStale = true;
      for (const [tier, bucket] of tierMap) {
        if (now - bucket.lastRefill < config.tiers[tier].windowMs * 2) {
          allStale = false;
          break;
        }
      }
      if (allStale) {
        buckets.delete(key);
      }
    }
  }

  const gcTimer = setInterval(sweep, GC_TIMER_INTERVAL_MS);
  gcTimer.unref();
  // 【補足】unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。

  // Middleware — delegates to tryConsume for the shared bucket logic.
  // ミドルウェア — バケットの共通ロジックは tryConsume に委譲する。
  const middleware: RequestHandler = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    try {
      if (draining) {
        next();
        return;
      }

      const tier = resolveTier(
        req.method,
        req.path,
        config.workspaceQualifiedAcpEnabled === true,
      );
      if (tier === null) {
        next();
        return;
      }

      // GC sweep on request count
      // リクエスト数に応じた GC 掃除（1000 リクエストごと）
      requestCount++;
      if (requestCount % GC_REQUEST_INTERVAL === 0) {
        sweep();
      }

      const key = keyExtractor(req);
      if (tryConsume(key, tier)) {
        next();
      } else {
        const tierConfig = config.tiers[tier];
        const rate = rates[tier];
        const bucket = buckets.get(key)?.get(tier);
        // 【補足】トークンが 1 に回復するまでの時間を計算し、Retry-After（秒）と X-RateLimit-* ヘッダーで返す。
        const retryAfterMs = Math.ceil((1 - (bucket?.tokens ?? 0)) / rate);
        const retryAfterSec = Math.ceil(retryAfterMs / 1000);

        res.setHeader('Retry-After', String(retryAfterSec));
        res.setHeader('X-RateLimit-Limit', String(tierConfig.max));
        res.setHeader('X-RateLimit-Remaining', '0');
        res.setHeader(
          'X-RateLimit-Reset',
          String(Math.ceil((Date.now() + retryAfterMs) / 1000)),
        );
        res.status(429).json({
          error: 'Rate limit exceeded',
          code: 'rate_limit_exceeded',
          tier,
          retryAfterMs,
        });
      }
    } catch (err) {
      // 【補足】レート制限の内部エラーでサービス自体を止めないよう、例外時は通知だけしてリクエストを通す（fail-open）。
      config.onError?.(err, req.path);
      next();
    }
  };

  // 【補足】トークンを 1 つ消費できれば true（許可）。手順:
  // 1. draining 中なら常に許可。
  // 2. キーのバケット群が無ければ作る。ただし MAX_BUCKETS 到達時は onError で通知して許可（fail-open）。
  // 3. 前回からの経過時間 × レートでトークンを補充（上限 max）。
  // 4. 1 以上あれば 1 消費して許可、無ければ hitCounts を増やしログを出して拒否。
  function tryConsume(key: string, tier: RateLimitTier): boolean {
    if (draining) return true;
    const tierConfig = config.tiers[tier];
    const rate = rates[tier];
    const now = Date.now();
    let tierMap = buckets.get(key);
    if (!tierMap) {
      if (buckets.size >= MAX_BUCKETS) {
        config.onError?.(
          new Error(`rate limit bucket overflow: ${buckets.size} keys`),
          `tryConsume:${tier}`,
        );
        return true;
      }
      tierMap = new Map();
      buckets.set(key, tierMap);
    }
    let bucket = tierMap.get(tier);
    if (!bucket) {
      bucket = { tokens: tierConfig.max, lastRefill: now };
      tierMap.set(tier, bucket);
    }
    const elapsed = Math.max(0, now - bucket.lastRefill);
    bucket.tokens = Math.min(tierConfig.max, bucket.tokens + elapsed * rate);
    bucket.lastRefill = now;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    hitCounts[tier]++;
    if (sampledLog) sampledLog.log(tier, key);
    return false;
  }

  return {
    middleware,
    checkRate: tryConsume,
    reset() {
      buckets.clear();
      hitCounts.prompt = 0;
      hitCounts.mutation = 0;
      hitCounts.read = 0;
      requestCount = 0;
      sampledLog?.clear();
    },
    setDraining(v: boolean) {
      draining = v;
    },
    dispose() {
      clearInterval(gcTimer);
      buckets.clear();
      sampledLog?.clear();
    },
    getHitCounts() {
      return { ...hitCounts };
    },
  };
}

// 【補足】Express の app.locals に limiter を保存・取得するためのヘルパー。
// server.ts で setRateLimiter() し、run-qwen-serve.ts などで getRateLimiter() して統計を参照する。
const RATE_LIMITER_KEY = '_rateLimiter';

export function setRateLimiter(
  app: { locals: Record<string, unknown> },
  limiter: RateLimiterInstance,
): void {
  app.locals[RATE_LIMITER_KEY] = limiter;
}

export function getRateLimiter(app: {
  locals: Record<string, unknown>;
}): RateLimiterInstance | undefined {
  return app.locals[RATE_LIMITER_KEY] as RateLimiterInstance | undefined;
}
