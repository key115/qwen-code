/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import type { InputModalities } from '../core/contentGenerator.js';
import { normalize } from '../core/tokenLimits.js';
import { KIMI_K3_GENERATION } from './constants.js';
import bundledCatalog from './generated/model-registry.json' with { type: 'json' };

export interface ModelCatalogEntry {
  /** Context window: models.dev `limit.input`, else `limit.context`. （コンテキストウィンドウです。models.dev の `limit.input` を使い、なければ `limit.context` を使います。） */
  context?: number;
  /** Maximum output tokens: models.dev `limit.output`. （出力トークンの最大数です。models.dev の `limit.output` に対応します。） */
  output?: number;
  /** Non-text input modalities the model accepts. （モデルが受け付ける、テキスト以外の入力モダリティーです。） */
  modalities?: InputModalities;
}

export interface ModelCatalog {
  source: string;
  fetchedAt: string;
  projection: number;
  etag?: string;
  models: Record<string, ModelCatalogEntry>;
}

// Bump when projection rules change so older caches are fetched and reprojected.
// 2: entries are also committed under the other spelling of their version
//    (`qwen2-5-72b-instruct` <-> `qwen2.5-72b-instruct`), so a projection-1
//    cache must not keep winning and silently drop the aliases (#13209).
// 3: minor versions with a trailing vision `v` receive aliases too (#13414).
//
// 日本語
// 変換規則を変えたときに値を上げ、古いキャッシュを再取得して変換できるようにします。
// 2では、同じバージョンを表すもう一方の表記でも項目を登録します。
// 上の Qwen の例が該当します。変換バージョン1のキャッシュが優先され続けると、
// 別名が気付かれず落ちるため、古いキャッシュを使い続けないようにします（#13209）。
// 3では、末尾に vision の `v` が付いたマイナーバージョンにも別名を追加します（#13414）。
export const MODEL_CATALOG_PROJECTION_VERSION = 3;

/** `QWEN_CODE_MODELS_DEV=off` restores the regex-only model tables. （`QWEN_CODE_MODELS_DEV=off` で、正規表現だけのモデル表に戻します。） */
export const MODEL_CATALOG_ENV = 'QWEN_CODE_MODELS_DEV';
export const MODELS_DEV_URL = 'https://models.dev/api.json';
/** Replaces the models.dev URL, e.g. with a corporate mirror. （models.dev の URL を、社内ミラーなどに差し替えます。） */
export const MODEL_CATALOG_URL_ENV = 'QWEN_CODE_MODELS_DEV_URL';

const GENERIC_MODEL_KEYS = new Set([
  'auto',
  'fast',
  'free',
  'latest',
  'low',
  'max',
]);

export function isModelCatalogDisabled(): boolean {
  return process.env[MODEL_CATALOG_ENV] === 'off';
}

export function isModelCatalogKey(key: string): boolean {
  return (
    normalize(key) === key &&
    !/^\d+$/.test(key) &&
    !key.includes('@') &&
    !GENERIC_MODEL_KEYS.has(key) &&
    (key.length >= 5 || /^o\d+$/i.test(key))
  );
}

export function getModelCatalogCachePath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'model-registry.json');
}

/**
 * Modality keys the catalog understands. This is the single list: the
 * refresh projection writes exactly these (`toModalities`), so a new
 * `InputModalities` key fails tsc here at declaration time rather than
 * silently discarding entries at parse time.
 *
 * 日本語
 * カタログが対応するモダリティーのキーです。更新時の変換（`toModalities`）が、この一覧のキーだけを書き込みます。新しい `InputModalities` のキーが増えた場合は、解析時に項目を気付かれず落とす前に、ここで宣言時に tsc が失敗するようにします。
 */
export const CATALOG_MODALITIES: ReadonlyArray<keyof InputModalities> = [
  'image',
  'pdf',
  'audio',
  'video',
];

/**
 * Narrows a raw object key to one the catalog understands. Widening to
 * `readonly string[]` is what lets `includes` accept an arbitrary key, but it
 * also stops the result from narrowing — hence the predicate.
 *
 * 日本語
 * オブジェクトのキーを、カタログが対応するキーに型で絞り込みます。`readonly string[]` に型を広げると `includes` が任意のキーを受け取れますが、結果の型は絞り込まれなくなるため、この型述語を使います。
 */
function isCatalogModality(key: string): key is keyof InputModalities {
  return (CATALOG_MODALITIES as readonly string[]).includes(key);
}

/**
 * Keeps the fields that are valid instead of discarding the entry for one
 * that is not: an unrecognised modality key (e.g. written by a newer build
 * that knows more modalities) degrades that one field rather than taking the
 * model's context window and output limit down with it. Context/output stay
 * strict — a corrupt limit is worse than no limit.
 *
 * 日本語
 * 一部のフィールドが不正でも、項目全体を破棄せず有効な値を維持します。新しいビルドが対応モダリティーを追加した場合など、未知のモダリティーキーはそのフィールドに限って無視し、モデルのコンテキストウィンドウや出力上限は失われません。上限は破損値を使うより未指定の方が適切なので、引き続き厳密に検査します。
 */
function sanitizeEntry(value: unknown): ModelCatalogEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const { context, output, modalities } = value as ModelCatalogEntry;
  if (
    (context !== undefined &&
      !(Number.isSafeInteger(context) && context > 0)) ||
    (output !== undefined && !(Number.isSafeInteger(output) && output > 0))
  ) {
    return undefined;
  }
  const entry: ModelCatalogEntry = {
    ...(context !== undefined ? { context } : {}),
    ...(output !== undefined ? { output } : {}),
  };
  if (modalities !== undefined) {
    if (
      typeof modalities !== 'object' ||
      modalities === null ||
      Array.isArray(modalities)
    ) {
      return undefined;
    }
    const clean: InputModalities = {};
    for (const [key, flag] of Object.entries(modalities)) {
      if (isCatalogModality(key) && flag === true) {
        clean[key] = true;
      }
    }
    entry.modalities = clean;
  }
  return entry;
}

export function parseModelCatalog(raw: unknown): ModelCatalog | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const { source, fetchedAt, projection, etag, models } =
    raw as Partial<ModelCatalog>;
  if (typeof fetchedAt !== 'string' || !models || typeof models !== 'object') {
    return undefined;
  }
  const valid: Record<string, ModelCatalogEntry> = {};
  for (const [id, entry] of Object.entries(models)) {
    // '__proto__' would invoke the prototype setter instead of creating an
    // own property — the refresh path can legitimately write that key
    // (Object.fromEntries uses [[DefineOwnProperty]]), so tolerate it here.
    //
    // 日本語
    // '__proto__' への代入では、独自プロパティを作らずプロトタイプのセッターが呼ばれます。
    // 更新処理では正当にそのキーを書き込めます。Object.fromEntries は
    // [[DefineOwnProperty]] を使うため、ここでも対応します。
    if (id === '__proto__') {
      continue;
    }
    const sanitized = sanitizeEntry(entry);
    if (sanitized) {
      valid[id] = sanitized;
    }
  }
  return {
    source: typeof source === 'string' ? source : '',
    fetchedAt,
    projection:
      typeof projection === 'number' && Number.isSafeInteger(projection)
        ? projection
        : 0,
    ...(typeof etag === 'string' ? { etag } : {}),
    models: valid,
  };
}

let loaded: ModelCatalog | undefined;
function readCache(cachePath: string): ModelCatalog | undefined {
  try {
    return parseModelCatalog(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * A minor version is at most two digits, so a run of three or more is a release
 * date rather than a version: models.dev publishes dated ids such as
 * `grok-4.20-0309-non-reasoning`, whose last dash-then-digits boundary is the
 * date. Respelling that boundary commits a spelling no vendor or mirror
 * publishes, so a date fails closed instead. A leading zero is not part of the
 * test — `doubao-seed-2.0-code` is a real dotted minor.
 *
 * 日本語
 * マイナーバージョンは最大2桁のため、3桁以上の連続した数字はバージョンではなくリリース日として扱います。たとえば models.dev の `grok-4.20-0309-non-reasoning` では、最後のハイフンと数字の組は日付です。その区切りを書き換えるとベンダーやミラーが公開していない別名を登録するため、日付の場合は別名を作りません。先頭がゼロであること自体は判定に使いません。`doubao-seed-2.0-code` のドット以降は正当なマイナーバージョンです。
 */
function isMinorVersionRun(run: string): boolean {
  return run.length <= 2;
}

/**
 * The same version with its minor separator respelled: `qwen2-5-72b-instruct`
 * <-> `qwen2.5-72b-instruct`, `glm-5.3-flash` <-> `glm-5-3-flash`. Vendors and
 * the proxies in front of them accept either spelling, and `normalize()` folds
 * the dotted minor to dashes for Claude only, so every other family reaches the
 * catalog with whichever spelling the user typed. models.dev publishes one
 * spelling per provider — `alibaba` lists `qwen2-5-72b-instruct`, `zai` lists
 * `glm-5.3-flash` — so keying an entry by `normalize(model.id)` alone left the
 * other spelling to fall through to the family regex rows (#13209):
 * `tokenLimit('qwen2.5-72b-instruct')` answered 262,144 instead of the
 * catalog's own 131,072, and the vision twin degraded to text-only.
 *
 * Only a version boundary is respelled. The key must not end in a release date,
 * the digit run before the separator has to be the last one in the prefix, the
 * run after it has to be a whole segment, and that run has to be short enough
 * to be a minor version, so neither a size suffix (`gemma-4-26b-a4b-it`) nor a
 * release date (`grok-4.20-0309-non-reasoning`, `gpt-4o-2024-11-20`) gets an
 * alias. Returns undefined when the key carries no version to respell.
 *
 * 日本語
 * 上の例のように、同じバージョンのマイナー番号の区切り文字だけを変えた表記です。ベンダーとその前段のプロキシは両方の表記を受け付けます。`normalize()` がドットをハイフンに揃えるのは Claude だけなので、他の系列ではユーザーが入力した表記でカタログを検索します。models.dev が各プロバイダーで公開する表記は1つだけです。たとえば `alibaba` は `qwen2-5-72b-instruct`、`zai` は `glm-5.3-flash` を掲載します。`normalize(model.id)` だけをキーにすると、もう一方の表記は系列別の正規表現にフォールバックしていました（#13209）。`tokenLimit('qwen2.5-72b-instruct')` はカタログの131,072に対して262,144を返し、画像対応モデルの別表記はテキスト専用になりました。
 * 書き換えるのはバージョンの区切りだけです。キー末尾がリリース日の形式ではなく、区切りの前の数字列が接頭部分で最後に現れる数字列で、後の数字列が1区間全体を占め、マイナーバージョンとして短い必要があります。例のようなサイズを表す接尾辞やリリース日には別名を付けません。書き換えられるバージョンがキーに含まれなければ undefined を返します。
 */
export function versionSpellingAlias(key: string): string | undefined {
  // A full `-YYYY-MM-DD` date ends in a one- or two-digit day, which the
  // run-length test below reads as a minor version. Respelling it would commit
  // a key no vendor publishes, so a dated id keeps its regex answer.
  //
  // 日本語
  // `-YYYY-MM-DD` 形式の日付は、1桁または2桁の日で終わります。
  // 下の桁数による判定は日をマイナーバージョンと解釈します。書き換えると
  // ベンダーが公開しないキーを登録するため、日付付き ID には正規表現の結果を使います。
  if (/-\d{4}-\d{1,2}-\d{1,2}$/.test(key)) {
    return undefined;
  }
  const dotted = /^(.*\d)-(\d+)(?=v?(?:-|$))/.exec(key);
  if (dotted) {
    // A date run returns here instead of falling through to the dashed branch
    // below: that branch respells the *other* boundary of the same id, so
    // falling through would commit a second key no vendor publishes
    // (`grok-4.20-0309-non-reasoning` -> `grok-4-20-0309-non-reasoning`). A
    // dated id keeps its regex answer under both spellings.
    //
    // 日本語
    // 日付の数字列ではここで処理を終え、下のハイフン表記の分岐に進みません。
    // そちらの分岐は同じ ID のもう一方の境界を書き換えるため、
    // 処理を続けると、ベンダーの公開していない2つ目のキーまで登録します。
    // 日付付き ID は、両方の表記で正規表現による結果を維持します。
    return isMinorVersionRun(dotted[2])
      ? `${dotted[1]}.${dotted[2]}${key.slice(dotted[0].length)}`
      : undefined;
  }
  const dashed = /^(.*\d)\.(\d+)(?=v?(?:-|$))/.exec(key);
  return dashed && isMinorVersionRun(dashed[2])
    ? `${dashed[1]}-${dashed[2]}${key.slice(dashed[0].length)}`
    : undefined;
}

/**
 * Both catalog keys one model can be stored under, since the projection
 * commits every entry under each spelling of its version. Key-specific
 * adjustments have to walk this list rather than the single id they are
 * written against, or they reach one spelling and leave its twin answering
 * models.dev's unadjusted numbers.
 *
 * 日本語
 * 変換時に同じバージョンの各表記で項目を登録するため、モデルが格納され得るカタログキーは2つあります。キーごとの補正は、記述した ID だけでなくこの一覧全体を対象にする必要があります。1つだけ補正すると、もう一方が models.dev の未補正の値を返します。
 */
function versionSpellings(key: string): string[] {
  const alias = versionSpellingAlias(key);
  return alias ? [key, alias] : [key];
}

/**
 * Client-owned context windows. models.dev's `limit.input` is the source of
 * truth for input limits, but for these ids it is bucketed above the window
 * the curated table in `tokenLimits.ts` *and* the provider presets declare,
 * so the declared window wins. Only ids the resolved catalog actually
 * carries are corrected.
 *
 * 日本語
 * クライアント側で決めるコンテキストウィンドウです。通常は models.dev の `limit.input` を入力上限の基準にします。ここに挙げる ID では `tokenLimits.ts` の手動管理の表とプロバイダーのプリセットが示す値より大きい区分に丸められているため、宣言されたウィンドウを優先します。実際に解決済みのカタログに含まれる ID のみ補正します。
 */
const CATALOG_CONTEXT_CORRECTIONS: Readonly<Record<string, number>> = {
  // Sonnet 4.5's retired 1M beta must not override the default API limit.
  // https://platform.claude.com/docs/en/build-with-claude/context-windows
  //
  // 日本語
  // Sonnet 4.5 で終了済みの100万トークンのベータ版で、既定の API 上限を上書きしてはいけません。
  'claude-sonnet-4-5': 200_000,
  // models.dev rounds the vendor-declared window of these ids up to the next
  // binary size: 1,048,576 for the 1M ids, 204,800 for the MiniMax-M2.5 and
  // GLM-4.7 rounds. The over-stated window is larger than anything the
  // curated row or the presets declare, so compaction thresholds computed
  // from it fire too late and the request 400s at the vendor.
  //
  // 日本語
  // models.dev は、これらの ID のベンダー宣言のウィンドウを
  // 次の2進単位へ切り上げます。100万トークンの ID では1,048,576、MiniMax-M2.5 と
  // GLM-4.7 の系列では204,800です。その値は手動管理の表やプリセットの
  // 宣言より大きいため、そこから計算したコンテキスト圧縮のしきい値への到達が遅れ、
  // ベンダーへのリクエストで400エラーが発生します。
  'qwen3-coder-plus': 1_000_000,
  // The K3 generation's 256K variant is catalogued beside the 1M tiers; it
  // must keep its own window under both a missing and an over-stated entry.
  //
  // 日本語
  // K3 世代の256K版は1Mの各レベルと並んでカタログに登録されます。
  // カタログの項目がなくても過大でも、このモデル自身のウィンドウを保持します。
  'k3-256k': 262_144,
  'minimax-m2.5': 196_608,
  'minimax-m2.5-highspeed': 196_608,
  'glm-4.7': 202_752,
};

/**
 * The same correction for a whole generation, matched rather than enumerated:
 * models.dev lists each Kimi K3 sub-version under both its dotted and dashed
 * spellings (`kimi-k3.1-pro-highspeed`, `kimi-k3-1-pro-highspeed`) and keeps
 * adding tiers, so an id-by-id table would leave the next one over-stated.
 * The shared pattern excludes `k3-256k`, which keeps the window corrected
 * for it in the table above.
 *
 * 日本語
 * ID を列挙せずパターンで照合し、世代全体に同じ補正を適用します。models.dev は Kimi K3 の各小バージョンをドットとハイフンの両表記（`kimi-k3.1-pro-highspeed`、`kimi-k3-1-pro-highspeed`）で掲載し、新しいレベルも追加し続けます。ID ごとの表では次の追加を補正できません。共通パターンから `k3-256k` を除き、上の表で補正したウィンドウを保持します。
 */
const CATALOG_CONTEXT_GENERATION_CORRECTIONS: ReadonlyArray<[RegExp, number]> =
  [[KIMI_K3_GENERATION, 1_000_000]];

/**
 * The refreshed cache wins only when it is newer than the snapshot bundled
 * with this build, so upgrading the CLI never serves stale cached data.
 *
 * 日本語
 * 更新したキャッシュは、このビルドに同梱したスナップショットより新しい場合にだけ優先します。CLI の更新後も、古いキャッシュを使い続けません。
 */
export function loadModelCatalog(): ModelCatalog {
  if (!loaded) {
    const bundled = bundledCatalog as ModelCatalog;
    const cached = readCache(getModelCatalogCachePath());
    const source = process.env[MODEL_CATALOG_URL_ENV] || MODELS_DEV_URL;
    // A cache written before the projection's guards can hold keys no
    // normalized spelling reaches (deepseek-v3 did) or no usable entries at
    // all; neither may displace the bundled snapshot.
    //
    // 日本語
    // 変換処理の検査が導入される前のキャッシュには、どの正規化済み表記からも到達できないキー
    // （以前の deepseek-v3 など）が含まれたり、利用できる項目が1つもなかったりします。
    // どちらも同梱スナップショットを置き換えてはいけません。
    const usableEntries = Object.entries(cached?.models ?? {}).filter(([key]) =>
      isModelCatalogKey(key),
    );
    const usable =
      cached &&
      cached.projection === MODEL_CATALOG_PROJECTION_VERSION &&
      cached.source === source &&
      usableEntries.length > 0
        ? { ...cached, models: Object.fromEntries(usableEntries) }
        : undefined;
    let base =
      usable && usable.fetchedAt > bundled.fetchedAt ? usable : bundled;
    const models = { ...base.models };
    let corrected = false;
    for (const [id, context] of Object.entries(CATALOG_CONTEXT_CORRECTIONS)) {
      for (const key of versionSpellings(id)) {
        const entry = models[key];
        if (entry) {
          models[key] = { ...entry, context };
          corrected = true;
        }
      }
    }
    for (const [pattern, context] of CATALOG_CONTEXT_GENERATION_CORRECTIONS) {
      for (const [key, entry] of Object.entries(models)) {
        if (pattern.test(key)) {
          models[key] = { ...entry, context };
          corrected = true;
        }
      }
    }
    if (corrected) {
      base = { ...base, models };
    }
    loaded = base;
  }
  return loaded;
}

export function invalidateModelCatalog(): void {
  loaded = undefined;
}

/** DashScope's pdf carve-out binds the model, so it binds both spellings. （DashScope の PDF の例外はモデル単位なので、両方の表記に適用します。） */
const PDF_CARVE_OUT_IDS = new Set([
  ...versionSpellings('qwen3.8-max'),
  ...versionSpellings('qwen4-max'),
]);

/**
 * `model` must already be normalized (`normalize()` in tokenLimits.ts) so
 * the catalog keys and the regex tables see the same id.
 *
 * 日本語
 * カタログのキーと正規表現の表で同じ ID を使うため、`model` は tokenLimits.ts の `normalize()` で正規化済みである必要があります。
 */
export function lookupModelCatalog(
  model: string,
): ModelCatalogEntry | undefined {
  if (isModelCatalogDisabled()) {
    return undefined;
  }
  const entry = loadModelCatalog().models[model];
  // DashScope PDF support depends on endpoint and protocol (not Responses).
  // Keep it opt-in through explicit model configuration until scoped lookup.
  //
  // 日本語
  // DashScope の PDF 対応はエンドポイントとプロトコルによって異なり、Responses には適用されません。
  // 適用範囲に応じて検索できるまでは、モデル設定で明示的に有効化する方式にします。
  if (PDF_CARVE_OUT_IDS.has(model) && entry?.modalities?.pdf) {
    const modalities = { ...entry.modalities };
    delete modalities.pdf;
    return { ...entry, modalities };
  }
  return entry;
}
