/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isPlainRecord } from '../../omni/policy/types.js';

/**
 * Startup normalization of `omni.memory` (memory design M §9). Raw
 * settings enter, a fully defaulted and validated
 * {@link NormalizedOmniMemoryConfig} leaves; any violation throws
 * {@link OmniMemoryConfigError} and MUST abort startup — mirroring the
 * `omni.processing` stance (S4): a mis-configured budget must fail loud,
 * not silently fall back.
 *
 * 日本語
 * 起動時に行う `omni.memory` 設定の正規化（メモリ設計 M §9）。生の設定値が入力され、
 * すべて既定値が補われ検証済みの {@link NormalizedOmniMemoryConfig} が出力される。違反があれば
 * {@link OmniMemoryConfigError} を投げ、起動を必ず中止しなければならない。これは `omni.processing`
 * の方針（S4）と同じで、誤った予算設定は黙って既定値に戻すのではなく、はっきり失敗させる。
 *
 * 【補足】このファイルの役割: ユーザー設定（settings.json の omni.memory）を検証・既定値補完する。
 * 呼び出し元: packages/core/src/config/config.ts（初期化時に動的 import して normalizeOmniMemoryConfig を呼ぶ）。
 * 結果は Config.getOmniMemoryConfig() として service.ts / recall.ts / omni 側から参照される。
 */

/** A configuration error in `omni.memory.*`. Startup-fatal. （`omni.memory.*` の設定エラー。起動時に致命的。） */
export class OmniMemoryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OmniMemoryConfigError';
  }
}

/** Entry kinds recall can surface (M §8). （リコールが提示できるエントリの種類。） */
// 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、次行の `(typeof X)[number]` で
// 要素のユニオン型 'metadata' | 'derived_media' | ... を導出している。Java の enum に近い使い方で、
// 値の一覧と型を 1 か所で定義できる。
export const OMNI_MEMORY_RECALL_KINDS = [
  'metadata',
  'derived_media',
  'policy_result',
  'execution',
] as const;
export type OmniMemoryRecallKind = (typeof OMNI_MEMORY_RECALL_KINDS)[number];

export interface NormalizedOmniMemoryCollection {
  /** Upper bound for `inlineText` persisted on an entry; longer text is
   * truncated (the promoted artifact keeps the full content).
   * （エントリに保存する `inlineText` の上限。これより長いテキストは切り詰める（昇格された成果物が全文を保持する）。） */
  maxInlineTextBytes: number;
}

// 【補足】sideQuery モード（メイン要求の前に別の小さな LLM 呼び出しで関連メモリを選ぶ）の設定。
export interface NormalizedOmniMemorySideQuery {
  /** Selector model; null = whatever the side-query runner picks by
   * default (the configured FAST model, falling back to the session
   * model) — NOT necessarily the session's active model.
   * （選択に使うモデル。null はサイドクエリ実行側の既定選択（設定された FAST モデル、なければセッションの
   * モデル）を意味する — 必ずしもセッションで現在使っているモデルとは限らない。） */
  model: string | null;
  timeoutMs: number;
  maxCandidateEntries: number;
  maxSelectedEntries: number;
  maxAttempts: number;
}

export interface NormalizedOmniMemoryRecall {
  /** Mutually exclusive exposure (M §8.1): 'active' registers the recall
   * tool; 'sideQuery' runs the passive selector before the main request.
   * （排他的な公開方式。'active' はリコールツールを登録し（モデルが自分で呼ぶ）、
   * 'sideQuery' はメイン要求の前に受動的な選択処理を実行する。） */
  mode: 'active' | 'sideQuery';
  maxEntries: number;
  maxTextChars: number;
  kinds: OmniMemoryRecallKind[];
  includeHistoricalVersions: boolean;
  active: { maxFilesPerCall: number };
  sideQuery: NormalizedOmniMemorySideQuery;
}

export interface NormalizedOmniMemoryConfig {
  collection: NormalizedOmniMemoryCollection;
  recall: NormalizedOmniMemoryRecall;
}

/** Structural view of the Config accessor (same pattern as
 * `OmniProcessingConfigView`): a config without the accessor — stub
 * configs, embedders skipping initialize — reads as "memory off".
 * （Config のアクセサーの構造的なビュー（`OmniProcessingConfigView` と同じパターン）。アクセサーを
 * 持たない Config — スタブ設定や initialize を省略する組み込み利用者 — は「メモリ無効」として扱う。）
 * 【補足】TypeScript は構造的型付け（structural typing）なので、Config クラス全体に依存せず
 * このメソッドを持つ任意のオブジェクトを受け取れる。Java の名前的型付けとの大きな違い。 */
export interface OmniMemoryConfigView {
  getOmniMemoryConfig?: () => NormalizedOmniMemoryConfig | undefined;
}

/** Raw inputs to normalization, as threaded from settings
 * (`omni.memory.collection` / `omni.memory.recall`).
 * （正規化への生の入力。設定（`omni.memory.collection` / `omni.memory.recall`）からそのまま渡される。） */
export interface RawOmniMemorySettings {
  collection?: unknown;
  recall?: unknown;
}

/** M §9 defaults. （M §9 で定める既定値。） */
export const DEFAULT_OMNI_MEMORY_CONFIG: NormalizedOmniMemoryConfig = {
  collection: { maxInlineTextBytes: 65536 },
  recall: {
    mode: 'active',
    maxEntries: 12,
    maxTextChars: 24000,
    kinds: [...OMNI_MEMORY_RECALL_KINDS],
    includeHistoricalVersions: false,
    active: { maxFilesPerCall: 8 },
    sideQuery: {
      model: null,
      timeoutMs: 30000,
      maxCandidateEntries: 100,
      maxSelectedEntries: 12,
      maxAttempts: 1,
    },
  },
};

// 【補足】各階層で許可するキーの集合。未知のキー（タイプミス等）は requireRecord で即エラーにする。
const ROOT_KEYS = new Set(['collection', 'recall']);
const COLLECTION_KEYS = new Set(['maxInlineTextBytes']);
const RECALL_KEYS = new Set([
  'mode',
  'maxEntries',
  'maxTextChars',
  'kinds',
  'includeHistoricalVersions',
  'active',
  'sideQuery',
]);
const ACTIVE_KEYS = new Set(['maxFilesPerCall']);
const SIDE_QUERY_KEYS = new Set([
  'model',
  'timeoutMs',
  'maxCandidateEntries',
  'maxSelectedEntries',
  'maxAttempts',
]);

// 【補足】戻り値型 `never` は「決して正常に戻らない」ことを表す。これにより呼び出し後のコードでは
// 型の絞り込み（例: isPlainRecord が false の分岐を抜けた後は Record 型）が効く。
function fail(message: string): never {
  throw new OmniMemoryConfigError(message);
}

function requireRecord(
  value: unknown,
  where: string,
  allowedKeys: Set<string>,
): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    fail(`${where}: must be an object (got ${JSON.stringify(value)})`);
  }
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      fail(
        `${where}: unknown key "${key}" (allowed: ${[...allowedKeys].join(', ')})`,
      );
    }
  }
  return value;
}

function positiveInteger(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    fail(`${where}: must be a positive integer (got ${JSON.stringify(value)})`);
  }
  return value;
}

function requireBoolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') {
    fail(`${where}: must be a boolean (got ${JSON.stringify(value)})`);
  }
  return value;
}

function normalizeKinds(value: unknown, where: string): OmniMemoryRecallKind[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${where}: must be a non-empty array of entry kinds`);
  }
  const known = new Set<string>(OMNI_MEMORY_RECALL_KINDS);
  const seen = new Set<OmniMemoryRecallKind>();
  for (const kind of value) {
    if (typeof kind !== 'string' || !known.has(kind)) {
      fail(
        `${where}: unknown entry kind ${JSON.stringify(kind)} ` +
          `(allowed: ${OMNI_MEMORY_RECALL_KINDS.join(', ')})`,
      );
    }
    if (seen.has(kind as OmniMemoryRecallKind)) {
      fail(`${where}: duplicate entry kind "${kind}"`);
    }
    seen.add(kind as OmniMemoryRecallKind);
  }
  return [...seen];
}

/**
 * Normalize `omni.memory`. Scalars default per-key; the `kinds` array
 * replaces wholesale when present (never element-merged — M §9). Invalid
 * configuration is startup-fatal.
 *
 * 日本語
 * `omni.memory` を正規化する。スカラー値はキーごとに既定値を補う。`kinds` 配列は指定があれば
 * 丸ごと置き換える（要素単位のマージはしない — M §9）。不正な設定は起動時に致命的エラーとなる。
 * 【補足】処理の流れ: ルートのキー検証 → collection → recall（mode / 数値 / kinds / active / sideQuery）
 * → フィールド間の大小関係の検証 → 結果を返す。既定値オブジェクトは共有なので、スプレッド構文で
 * 浅いコピーを作ってから上書きし、DEFAULT_OMNI_MEMORY_CONFIG 自体を書き換えないようにしている。
 */
export function normalizeOmniMemoryConfig(
  raw: RawOmniMemorySettings | undefined,
): NormalizedOmniMemoryConfig {
  const defaults = DEFAULT_OMNI_MEMORY_CONFIG;

  // Reject unknown ROOT keys too (same stance as every nested level, and as
  // the sibling `omni.processing` normalizer): a typo'd or renamed section
  // would otherwise silently discard the whole configuration — the session
  // would run default `active` mode while the user believes sideQuery is
  // configured, which is exactly the silent fallback this module forbids.
  //
  // 日本語
  // ルート階層の未知キーも拒否する（入れ子のすべての階層、および兄弟の `omni.processing` 正規化と
  // 同じ方針）。そうしないと、タイプミスや名前変更されたセクションが設定全体を黙って捨ててしまう —
  // ユーザーは sideQuery を設定したつもりでも、セッションは既定の `active` モードで動く。これはまさに
  // このモジュールが禁じている「黙ったフォールバック」である。
  if (raw !== undefined) {
    requireRecord(raw, 'omni.memory', ROOT_KEYS);
  }

  let maxInlineTextBytes = defaults.collection.maxInlineTextBytes;
  if (raw?.collection !== undefined) {
    const collection = requireRecord(
      raw.collection,
      'omni.memory.collection',
      COLLECTION_KEYS,
    );
    if (collection['maxInlineTextBytes'] !== undefined) {
      maxInlineTextBytes = positiveInteger(
        collection['maxInlineTextBytes'],
        'omni.memory.collection.maxInlineTextBytes',
      );
    }
  }

  const recall = { ...defaults.recall };
  recall.kinds = [...defaults.recall.kinds];
  recall.active = { ...defaults.recall.active };
  recall.sideQuery = { ...defaults.recall.sideQuery };

  if (raw?.recall !== undefined) {
    const rawRecall = requireRecord(
      raw.recall,
      'omni.memory.recall',
      RECALL_KEYS,
    );

    if (rawRecall['mode'] !== undefined) {
      const mode = rawRecall['mode'];
      if (mode !== 'active' && mode !== 'sideQuery') {
        fail(
          `omni.memory.recall.mode: must be "active" or "sideQuery" ` +
            `(got ${JSON.stringify(mode)})`,
        );
      }
      recall.mode = mode;
    }
    if (rawRecall['maxEntries'] !== undefined) {
      recall.maxEntries = positiveInteger(
        rawRecall['maxEntries'],
        'omni.memory.recall.maxEntries',
      );
    }
    if (rawRecall['maxTextChars'] !== undefined) {
      recall.maxTextChars = positiveInteger(
        rawRecall['maxTextChars'],
        'omni.memory.recall.maxTextChars',
      );
    }
    if (rawRecall['kinds'] !== undefined) {
      recall.kinds = normalizeKinds(
        rawRecall['kinds'],
        'omni.memory.recall.kinds',
      );
    }
    if (rawRecall['includeHistoricalVersions'] !== undefined) {
      recall.includeHistoricalVersions = requireBoolean(
        rawRecall['includeHistoricalVersions'],
        'omni.memory.recall.includeHistoricalVersions',
      );
    }

    if (rawRecall['active'] !== undefined) {
      const active = requireRecord(
        rawRecall['active'],
        'omni.memory.recall.active',
        ACTIVE_KEYS,
      );
      if (active['maxFilesPerCall'] !== undefined) {
        recall.active.maxFilesPerCall = positiveInteger(
          active['maxFilesPerCall'],
          'omni.memory.recall.active.maxFilesPerCall',
        );
      }
    }

    if (rawRecall['sideQuery'] !== undefined) {
      const sq = requireRecord(
        rawRecall['sideQuery'],
        'omni.memory.recall.sideQuery',
        SIDE_QUERY_KEYS,
      );
      if (sq['model'] !== undefined) {
        const model = sq['model'];
        if (model !== null && (typeof model !== 'string' || model === '')) {
          fail(
            `omni.memory.recall.sideQuery.model: must be null or a ` +
              `non-empty string (got ${JSON.stringify(model)})`,
          );
        }
        recall.sideQuery.model = model;
      }
      for (const key of [
        'timeoutMs',
        'maxCandidateEntries',
        'maxSelectedEntries',
        'maxAttempts',
      ] as const) {
        if (sq[key] !== undefined) {
          recall.sideQuery[key] = positiveInteger(
            sq[key],
            `omni.memory.recall.sideQuery.${key}`,
          );
        }
      }
    }
  }

  // Cross-field budget ordering (M §9): a selector may never pick more
  // than recall returns, and recall may never return more than the
  // selector was shown.
  //
  // 日本語
  // フィールド間の予算の大小関係（M §9）: 選択器はリコールが返す件数より多くは選べず、
  // リコールは選択器に提示した候補数より多くは返せない。
  // 【補足】つまり maxSelectedEntries ≤ maxEntries ≤ maxCandidateEntries を強制する。
  if (recall.sideQuery.maxSelectedEntries > recall.maxEntries) {
    fail(
      `omni.memory.recall.sideQuery.maxSelectedEntries ` +
        `(${recall.sideQuery.maxSelectedEntries}) must not exceed ` +
        `omni.memory.recall.maxEntries (${recall.maxEntries})`,
    );
  }
  if (recall.maxEntries > recall.sideQuery.maxCandidateEntries) {
    fail(
      `omni.memory.recall.maxEntries (${recall.maxEntries}) must not ` +
        `exceed omni.memory.recall.sideQuery.maxCandidateEntries ` +
        `(${recall.sideQuery.maxCandidateEntries})`,
    );
  }

  return { collection: { maxInlineTextBytes }, recall };
}
