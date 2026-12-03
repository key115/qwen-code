/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live の「記憶（memory）」機能の設定型 MemoryConfig、その既定値、
// および config.json の `memory` セクションを検証・マージする resolveMemoryConfig() を提供する。
// - resolveMemoryConfig(): packages/qwen-live/src/config.ts の loadConfig() と、
//   memory/service.ts の persistMemoryPreferences() から呼ばれる。
// - initialMemoryConfig(): packages/qwen-live/src/init.ts（初期セットアップで config.json を作るとき）から呼ばれる。
// - deriveMemoryBaseUrl(): packages/qwen-live/src/daemon.ts が Realtime の WebSocket エンドポイントから
//   記憶用 LLM（OpenAI 互換 chat/completions・embeddings）の HTTP ベース URL を導出するのに使う。
// 記憶機能の全体像: 会話を SQLite（node:sqlite）に記録し（recorder/session）、セッション終了後に LLM で
// 長期記憶へ統合（updater）し、次のセッションの冒頭でプロンプトに差し込む（preload/render）。
// 会話中は検索ツール（tools/retrieval）で過去の会話や画面観察（observer）を引ける。

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

// 【補足】記憶用 LLM への接続情報。apiKey が無い場合は Authorization ヘッダーを付けない。
export interface MemoryConnection {
  baseUrl: string;
  apiKey?: string;
}

// 【補足】記憶モジュール全体で使う構造化ログ関数の型。event は 'memory.retrieve.failed' のような
// ドット区切りのイベント名、details は付随情報（秘匿情報を入れない方針）。
export type MemoryLogger = (
  event: string,
  details?: Record<string, unknown>,
) => void;

// 【補足】記憶機能の全設定。サブセクションの意味:
// - retrieve: 過去会話検索（全文検索 FTS + ベクトル検索の融合）とエンベディングの設定
// - preload: セッション開始時に差し込む長期記憶（LTM）・短期記憶（STM）の選択と文字数上限
// - updater: セッション終了後に会話を要約して LTM/STM を更新する LLM の設定
// - observer: 画面（または カメラ）を定期的に観察して環境メモ（stm_env）を残す LLM の設定
// - wm: ワーキングメモリ（会話中にモデル自身が更新するメモ）の件数・文字数上限
// - segment: 会話ターンを検索単位の「セグメント」に区切る規則
export interface MemoryConfig {
  enabled: boolean;
  dir: string;
  defaultId: string;
  retrieve: {
    topK: number;
    maxChars: number;
    retrievedMaxChars: number;
    useVector: boolean;
    model: string;
    timeoutMs: number;
    backfillTimeoutMs: number;
    cacheSize: number;
    minSim: number;
    vecLimit: number;
    ftsLimit: number;
    ftsAndTryThreshold: number;
    andBoost: number;
    timeRangeBoost: number;
    timeEdgeDays: number;
    rrfK: number;
    envMinGapSec: number;
  };
  preload: {
    ltmMaxPerField: number;
    ltmMaxChars: number;
    stmUpcomingGraceDays: number;
    stmMaxAgeDays: number;
    recencyLambda: number;
    upcomingWeight: number;
    ongoingWeight: number;
    urgentBoost: number;
    urgentDays: number;
    stmMaxItems: number;
    stmMaxChars: number;
  };
  updater: {
    enabled: boolean;
    model: string;
    baseUrl: string;
    apiKeyEnv: string;
    timeoutMs: number;
    temperature: number;
    maxTokens: number;
    maxWmEntries: number;
    shutdownWaitSec: number;
  };
  observer: {
    enabled: boolean;
    model: string;
    baseUrl: string;
    apiKeyEnv: string;
    intervalSec: number;
    timeoutMs: number;
    temperature: number;
    maxTokens: number;
    maxContentChars: number;
    maxFrameAgeSec: number;
  };
  wm: { maxEntries: number; maxEntryChars: number };
  segment: {
    maxTurns: number;
    minTurnsBeforeGapCut: number;
    maxChars: number;
    silenceGapSec: number;
  };
}

// 【補足】既定値。mergeMemoryConfig() はこのオブジェクトの「キーと値の型」をスキーマとして使うため、
// ここに無いキーは config.json に書くと unknown key エラーになる。
export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  enabled: true,
  dir: '',
  defaultId: 'default',
  retrieve: {
    topK: 3,
    maxChars: 5000,
    retrievedMaxChars: 6000,
    useVector: true,
    model: 'text-embedding-v4',
    timeoutMs: 400,
    backfillTimeoutMs: 10000,
    cacheSize: 1000,
    minSim: 0.4,
    vecLimit: 50,
    ftsLimit: 50,
    ftsAndTryThreshold: 20,
    andBoost: 1.2,
    timeRangeBoost: 2,
    timeEdgeDays: 2,
    rrfK: 60,
    envMinGapSec: 600,
  },
  preload: {
    ltmMaxPerField: 6,
    ltmMaxChars: 800,
    stmUpcomingGraceDays: 2,
    stmMaxAgeDays: 90,
    recencyLambda: 0.05,
    upcomingWeight: 1.5,
    ongoingWeight: 1,
    urgentBoost: 1.5,
    urgentDays: 3,
    stmMaxItems: 20,
    stmMaxChars: 1200,
  },
  updater: {
    enabled: true,
    model: 'qwen3.7-plus',
    baseUrl: '',
    apiKeyEnv: '',
    timeoutMs: 120000,
    temperature: 0,
    maxTokens: 2048,
    maxWmEntries: 64,
    shutdownWaitSec: 2,
  },
  observer: {
    enabled: false,
    model: 'qwen3.7-plus',
    baseUrl: '',
    apiKeyEnv: '',
    intervalSec: 60,
    timeoutMs: 60000,
    temperature: 0,
    maxTokens: 400,
    maxContentChars: 400,
    maxFrameAgeSec: 15,
  },
  wm: { maxEntries: 128, maxEntryChars: 200 },
  segment: {
    maxTurns: 4,
    minTurnsBeforeGapCut: 2,
    maxChars: 1000,
    silenceGapSec: 60,
  },
};

// 【補足】init（初期セットアップ）が config.json に書き出す memory セクションを作る。
// observer.model を分割代入で取り除いている（`{ model: _model, ...observer }`）のは、
// observer.model 未指定時に updater.model を引き継ぐ resolveMemoryConfig() の挙動を活かすため。
export function initialMemoryConfig(enabled: boolean, model = 'qwen3.7-plus') {
  const defaults = structuredClone(DEFAULT_MEMORY_CONFIG);
  const { model: _model, ...observer } = defaults.observer;
  return {
    ...defaults,
    enabled,
    updater: { ...defaults.updater, model },
    observer,
  };
}

// 【補足】数値設定の検証ルール [最小値, 最大値, 整数のみか]。ラベル付きタプル型（labeled tuple）で、
// 実体はただの配列。キーは 'retrieve.topK' のようなドット区切りパス。
type NumericRule = readonly [
  minimum: number,
  maximum: number,
  integer?: boolean,
];
const NUMBER_RULES: Record<string, NumericRule> = {
  'retrieve.topK': [1, 20, true],
  'retrieve.maxChars': [100, 100000, true],
  'retrieve.retrievedMaxChars': [100, 100000, true],
  'retrieve.timeoutMs': [50, 60000, true],
  'retrieve.backfillTimeoutMs': [50, 120000, true],
  'retrieve.cacheSize': [1, 1000000, true],
  'retrieve.minSim': [0, 1],
  'retrieve.vecLimit': [1, 1000, true],
  'retrieve.ftsLimit': [1, 1000, true],
  'retrieve.ftsAndTryThreshold': [1, 1000, true],
  'retrieve.andBoost': [1, 10],
  'retrieve.timeRangeBoost': [1, 100],
  'retrieve.timeEdgeDays': [0, 365, true],
  'retrieve.rrfK': [1, 10000, true],
  'retrieve.envMinGapSec': [0, 86400],
  'preload.ltmMaxPerField': [1, 64, true],
  'preload.ltmMaxChars': [1, 100000, true],
  'preload.stmUpcomingGraceDays': [0, 365, true],
  'preload.stmMaxAgeDays': [1, 3650, true],
  'preload.recencyLambda': [0, 100000],
  'preload.upcomingWeight': [0, 100000],
  'preload.ongoingWeight': [0, 100000],
  'preload.urgentBoost': [0, 100000],
  'preload.urgentDays': [0, 365, true],
  'preload.stmMaxItems': [1, 1000, true],
  'preload.stmMaxChars': [1, 100000, true],
  'updater.timeoutMs': [1000, 600000, true],
  'updater.temperature': [0, 2],
  'updater.maxTokens': [256, 32768, true],
  'updater.maxWmEntries': [1, 4096, true],
  'updater.shutdownWaitSec': [0, 60],
  'observer.intervalSec': [0, 3600],
  'observer.timeoutMs': [1000, 600000, true],
  'observer.temperature': [0, 2],
  'observer.maxTokens': [64, 32768, true],
  'observer.maxContentChars': [20, 4096, true],
  'observer.maxFrameAgeSec': [0, 3600],
  'wm.maxEntries': [1, 4096, true],
  'wm.maxEntryChars': [1, 4000, true],
  'segment.maxTurns': [1, 64, true],
  'segment.minTurnsBeforeGapCut': [1, 64, true],
  'segment.maxChars': [50, 100000, true],
  'segment.silenceGapSec': [0, 86400, true],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】既定値（defaults）をスキーマとして raw（ユーザー設定）を再帰的に検証・マージする。
// - 未知のキー、null、型違い、数値の範囲外、制御文字入りの文字列はすべて例外（config ミスを早期に検出）。
// - 値が無いキーは既定値で補う（`raw[key] ?? fallback`）。
// - 文字列は trim し、dir / baseUrl / apiKeyEnv 以外は空文字を禁止する。
// - invalid() の戻り値型 never は「必ず例外を投げて戻らない」ことを表す（Java には無い型）。
// - 数値キーに対応する NUMBER_RULES が無いのは実装ミスなので、設定エラーとは別の例外にしている。
function mergeMemoryConfig(
  defaults: Record<string, unknown>,
  raw: unknown,
  path: string,
  configPath: string,
): Record<string, unknown> {
  if (raw === undefined) return structuredClone(defaults);
  const invalid = (key: string, detail: string): never => {
    throw new Error(
      `Invalid "memory${key ? '.' + key : ''}" in ${configPath}: ${detail}`,
    );
  };
  if (!isRecord(raw)) return invalid(path, 'expected an object');
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(defaults, key))
      invalid(path, `unknown key ${JSON.stringify(key)}`);
  }
  for (const [key, fallback] of Object.entries(defaults)) {
    const keyPath = path ? `${path}.${key}` : key;
    const value = raw[key] ?? fallback;
    if (raw[key] === null) invalid(keyPath, 'null is not supported');
    if (isRecord(fallback)) {
      result[key] = mergeMemoryConfig(fallback, raw[key], keyPath, configPath);
    } else if (typeof fallback === 'boolean') {
      if (typeof value !== 'boolean') invalid(keyPath, 'expected a boolean');
      result[key] = value;
    } else if (typeof fallback === 'number') {
      const rule = NUMBER_RULES[keyPath];
      if (!rule) throw new Error(`Missing memory validation rule: ${keyPath}`);
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < rule[0] ||
        value > rule[1] ||
        (rule[2] && !Number.isInteger(value))
      ) {
        invalid(
          keyPath,
          `expected ${rule[2] ? 'an integer' : 'a number'} from ${rule[0]} to ${rule[1]}`,
        );
      }
      result[key] = value;
    } else {
      if (typeof value !== 'string' || /\p{C}/u.test(value))
        return invalid(keyPath, 'expected text without control characters');
      const text = value.trim();
      if (!text && key !== 'dir' && key !== 'baseUrl' && key !== 'apiKeyEnv')
        invalid(keyPath, 'must not be empty');
      if ((key === 'model' || key === 'apiKeyEnv') && text.length > 256)
        invalid(keyPath, 'text is too long');
      result[key] = text;
    }
  }
  return result;
}

// 【補足】config.json の memory セクションを最終的な MemoryConfig に解決する。手順:
// 1. mergeMemoryConfig() で既定値とマージ・検証（`as unknown as` は型を強制的に読み替える二段キャスト）。
// 2. defaultId がライブラリ ID として安全な形式（英数字・_・-、64 文字まで）か確認。
// 3. observer.model 未指定なら updater.model を使う。
// 4. updater/observer の baseUrl・apiKeyEnv の妥当性と組み合わせ（apiKeyEnv には baseUrl が必須）を確認。
// 5. 項目間の大小関係（maxChars <= retrievedMaxChars など）を確認。
// 6. dir を絶対パスに解決（~/ はホーム、相対パスは dataDir 基準、空なら <dataDir>/memories）。
export function resolveMemoryConfig(
  raw: unknown,
  dataDir: string,
  configPath: string,
): MemoryConfig {
  const config = mergeMemoryConfig(
    DEFAULT_MEMORY_CONFIG as unknown as Record<string, unknown>,
    raw,
    '',
    configPath,
  ) as unknown as MemoryConfig;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(config.defaultId))
    throw new Error('memory.defaultId must be a safe library id');
  const rawObserver =
    isRecord(raw) && isRecord(raw['observer']) ? raw['observer'] : {};
  if (rawObserver['model'] === undefined)
    config.observer.model = config.updater.model;
  for (const settings of [config.updater, config.observer]) {
    if (settings.baseUrl) validateMemoryBaseUrl(settings.baseUrl);
    if (
      settings.apiKeyEnv &&
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(settings.apiKeyEnv)
    )
      throw new Error('memory apiKeyEnv must name an environment variable');
    if (settings.apiKeyEnv && !settings.baseUrl)
      throw new Error('memory apiKeyEnv requires baseUrl');
  }
  if (config.retrieve.maxChars > config.retrieve.retrievedMaxChars)
    throw new Error(
      'memory.retrieve.maxChars must not exceed retrievedMaxChars',
    );
  if (config.retrieve.backfillTimeoutMs < config.retrieve.timeoutMs)
    throw new Error(
      'memory.retrieve.backfillTimeoutMs must not be below timeoutMs',
    );
  if (config.segment.minTurnsBeforeGapCut > config.segment.maxTurns)
    throw new Error(
      'memory.segment.minTurnsBeforeGapCut must not exceed maxTurns',
    );
  const directory = config.dir.startsWith('~/')
    ? join(homedir(), config.dir.slice(2))
    : config.dir;
  config.dir = directory
    ? isAbsolute(directory)
      ? directory
      : resolve(dataDir, directory)
    : join(dataDir, 'memories');
  return config;
}

// 【補足】記憶用エンドポイント URL の検証。http/https 以外や、URL に埋め込まれた認証情報・クエリ・
// フラグメントを拒否する（API キーが URL 経由でログ等に漏れるのを防ぐ）。末尾の / を除いて返す。
export function validateMemoryBaseUrl(value: string): string {
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Memory endpoint must be an HTTP(S) URL without embedded credentials, query or fragment',
    );
  }
  return url.toString().replace(/\/$/u, '');
}

// 【補足】Realtime の WebSocket エンドポイント（wss://…）から、同じホストの OpenAI 互換 HTTP エンドポイント
// （https://…/compatible-mode/v1）を導出する。例:
//   wss://dashscope.aliyuncs.com/api-ws/v1/realtime → https://dashscope.aliyuncs.com/compatible-mode/v1
// パスに /compatible-mode/v1 が既に含まれていればその手前までを残す。
export function deriveMemoryBaseUrl(realtimeEndpoint: string): string {
  const url = new URL(realtimeEndpoint);
  if (url.protocol === 'wss:') url.protocol = 'https:';
  if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.username || url.password)
    throw new Error('Memory endpoint cannot contain credentials');
  url.search = '';
  url.hash = '';
  const compatible = url.pathname.indexOf('/compatible-mode/v1');
  url.pathname =
    compatible >= 0
      ? url.pathname.slice(0, compatible) + '/compatible-mode/v1'
      : '/compatible-mode/v1';
  return validateMemoryBaseUrl(url.toString());
}
