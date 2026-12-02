/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { InputModalities } from '../core/contentGenerator.js';
import {
  MIN_AUTO_DETECTED_CONTEXT_WINDOW,
  normalize,
} from '../core/tokenLimits.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  CATALOG_MODALITIES,
  getModelCatalogCachePath,
  isModelCatalogDisabled,
  isModelCatalogKey,
  MODEL_CATALOG_PROJECTION_VERSION,
  MODEL_CATALOG_URL_ENV,
  MODELS_DEV_URL,
  parseModelCatalog,
  versionSpellingAlias,
  type ModelCatalog,
  type ModelCatalogEntry,
} from './model-catalog.js';

const debugLogger = createDebugLogger('MODEL_CATALOG');

export { MODEL_CATALOG_URL_ENV, MODELS_DEV_URL } from './model-catalog.js';
/** `QWEN_CODE_MODELS_DEV_REFRESH=off` stops the once-a-day download; a downloaded cache still serves while it is newer than the bundled snapshot. （`QWEN_CODE_MODELS_DEV_REFRESH=off` で1日1回のダウンロードを停止します。ダウンロード済みのキャッシュが同梱スナップショットより新しければ、引き続きそのキャッシュを使用します。） */
export const MODEL_CATALOG_REFRESH_ENV = 'QWEN_CODE_MODELS_DEV_REFRESH';

const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

/**
 * models.dev providers whose token limits feed the catalog. Conflicting
 * normalized ids lose their limits so endpoint-specific values fall back to
 * existing tables. Pure mirrors are left out — they republish vendor models
 * under their own aliases and limits, and a mirror's hosted-inference numbers
 * otherwise veto the first-party vendor's (measured 2026-09-30 against the
 * live payload: modelscope's only contributions were four dated `-2507`
 * qwen3 snapshots recorded under the bare ids plus the `glm-4.6` veto, both
 * the harm this list exists to avoid). `volcengine` stays because it is the
 * first-party endpoint for the doubao/seed family — dropping it costs the
 * catalog all 16 of those keys. Modalities are not gated by this list: they
 * describe the weights, not the endpoint, so every provider that serves a
 * model contributes them (see trimModelsDevCatalog).
 *
 * 日本語
 * トークン上限の情報をカタログに取り込む models.dev のプロバイダーです。正規化後の ID に対する値が食い違ったら上限を除外し、エンドポイント固有の値の代わりに既存の表を使います。ベンダーのモデルを独自の別名や上限で再公開するだけのミラーは除きます。ミラーのホスト型推論の数値が、モデル提供元の値を打ち消してしまうためです。2026年9月30日の実データでは、modelscope が追加したのは、日付付き `-2507` の qwen3 スナップショット4件を接尾辞のない ID に登録した結果と、`glm-4.6` の上限の打ち消しだけでした。どちらもこの一覧が防ごうとする影響です。`volcengine` は doubao/seed 系列の提供元のエンドポイントなので残します。外すとカタログからこの系列のキー16件がすべて失われます。モダリティーはエンドポイントではなくモデルの重みの特性なので、この一覧の対象外です。提供するすべてのプロバイダーから取り込みます（trimModelsDevCatalog を参照）。
 */
export const MODELS_DEV_PROVIDERS: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'moonshotai',
  'zai',
  'minimax',
  'xai',
  'alibaba-cn',
  'alibaba',
  'volcengine',
];

interface ModelsDevModel {
  id: string;
  tool_call?: boolean;
  limit?: { context?: number; input?: number; output?: number };
  modalities?: { input?: string[]; output?: string[] };
}

export type ModelsDevApi = Record<
  string,
  { models?: Record<string, ModelsDevModel> } | undefined
>;

type Limits = Pick<ModelCatalogEntry, 'context' | 'output'>;

function toLimits(model: ModelsDevModel): Limits | undefined {
  const limits: Limits = {};
  const context = model.limit?.input || model.limit?.context;
  if (
    context !== undefined &&
    Number.isSafeInteger(context) &&
    context >= MIN_AUTO_DETECTED_CONTEXT_WINDOW
  ) {
    limits.context = context;
  }
  if (
    model.limit?.output !== undefined &&
    Number.isSafeInteger(model.limit.output) &&
    model.limit.output > 0
  ) {
    limits.output = model.limit.output;
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

function toModalities(model: ModelsDevModel): InputModalities | undefined {
  // An absent input list means upstream said nothing; an input list with no
  // known key is a positive text-only declaration, which must survive as {}
  // so a future narrowing can tell the two apart (every allowlisted model on
  // models.dev declares the array).
  //
  // 日本語
  // 入力モダリティーの一覧がなければ、上流では何も宣言されていません。
  // 一覧はあるものの既知のキーがなければ、テキスト専用だと明示しているので、{} として保持します。
  // 後で対応範囲を絞る際に両者を区別するためです。
  // models.dev でこの許可リストに含まれるモデルはすべて、この配列を宣言しています。
  if (model.modalities?.input === undefined) {
    return undefined;
  }
  const modalities: InputModalities = {};
  for (const modality of CATALOG_MODALITIES) {
    if (model.modalities.input.includes(modality)) {
      modalities[modality] = true;
    }
  }
  return modalities;
}

function sortedModels(
  entries: Iterable<readonly [string, ModelCatalogEntry]>,
): Record<string, ModelCatalogEntry> {
  return Object.fromEntries(
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/**
 * Only models that can drive the agent loop are worth recording: they must
 * accept tool calls and answer in text. models.dev also lists embedding,
 * text-to-speech, image and video models whose limits mean something else
 * entirely — `gemini-embedding-001` reports an output limit of 1 and
 * `veo-3.1-generate` a context of 480 — and those numbers would then outrank
 * the family fallbacks that keep such ids harmless today.
 *
 * 日本語
 * カタログに記録するのは、ツールを呼び出せてテキストで応答できる、エージェントループを駆動可能なモデルです。models.dev には埋め込み、音声合成、画像、動画のモデルもあります。それらの上限は別の意味を持ち、たとえば `gemini-embedding-001` の出力上限は1、`veo-3.1-generate` のコンテキストは480と報告されています。取り込むと、これらの ID を今は適切に扱っている系列ごとのフォールバックよりも、これらの値が優先されてしまいます。
 */
function servesAgentTurns(model: ModelsDevModel): boolean {
  return (
    model.tool_call === true &&
    (model.modalities?.output ?? []).includes('text')
  );
}

/**
 * `toLimits` and the modality union below both build their keys in a fixed
 * order, so this compares whole entries by value.
 *
 * 日本語
 * `toLimits` と下のモダリティーの和集合処理は、どちらも固定順でキーを組み立てます。そのため項目全体を値で比較できます。
 */
function sameEntry(a: ModelCatalogEntry, b: ModelCatalogEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Projects a models.dev `api.json` payload onto the catalog shape: one entry
 * per normalized model id, committed under both spellings of its version, with
 * only the fields the limit and modality tables consume.
 *
 * Two ids can land on the same key, either because they normalize together
 * (`qwen3-max` and `qwen3-max-20260123`) or because several providers serve
 * the same model. Limits and modalities follow different trust rules:
 *
 * A context window or output limit is a property of the endpoint, not of the
 * weights — DashScope caps GLM-5 output at 16,384 while Z.ai allows 131,072,
 * and both numbers are correct for their own endpoint — so only allowlisted
 * providers contribute limits, and if any of them disagree the limits are
 * dropped rather than guessed: the catalog cannot tell which endpoint a
 * request will reach, so such models keep the answer the regex tables give
 * them today.
 *
 * Modalities describe the weights, so trusted first-party providers contribute
 * them. `thinkingmachines` is included for issue #8558 without trusting its
 * endpoint limits. Router claims are excluded because they can widen a
 * model's capabilities beyond what its owner reports.
 *
 * 日本語
 * models.dev の `api.json` をカタログの形に変換します。正規化済みモデル ID ごとに1件とし、バージョンの両方の表記で登録します。保持するのは上限表とモダリティー表が参照する項目だけです。
 * `qwen3-max` と `qwen3-max-20260123` のように同じ値に正規化されたり、複数のプロバイダーが同じモデルを提供したりすると、複数の ID が同じキーになります。上限とモダリティーの採用条件は異なります。
 * コンテキストウィンドウや出力上限は、モデルの重みではなくエンドポイントで決まります。DashScope の GLM-5 の出力上限は16,384、Z.ai は131,072であり、それぞれのエンドポイントではどちらも正しい値です。このため上限は許可リストにあるプロバイダーからだけ取り込み、値が食い違えば推測せず除外します。カタログはリクエストの接続先を判断できないので、該当モデルは従来どおり正規表現の表の値を使います。
 * モダリティーはモデルの重みによって決まるため、信頼できるモデル提供元の情報を取り込みます。#8558 に対応するため、`thinkingmachines` はモダリティーだけを採用し、エンドポイントの上限は採用しません。ルーターは提供元の公表より広い能力を報告し得るため、ルーターの申告は除外します。
 */
export function trimModelsDevCatalog(
  api: ModelsDevApi,
  fetchedAt: string,
  source: string = MODELS_DEV_URL,
): ModelCatalog {
  const limitCandidates = new Map<string, Limits[]>();
  const modalityCandidates = new Map<string, InputModalities[]>();
  for (const [provider, bucket] of Object.entries(api)) {
    const trustedForLimits = MODELS_DEV_PROVIDERS.includes(provider);
    const trustedForModalities =
      trustedForLimits || provider === 'thinkingmachines';
    for (const model of Object.values(bucket?.models ?? {})) {
      if (typeof model.id !== 'string' || !servesAgentTurns(model)) {
        continue;
      }
      const key = normalize(model.id);
      // Lookups key on normalize(user input), so a key that is not its own
      // normalized form is unreachable by its own spelling while a dated
      // alias still hits it (`deepseek-v3-0324` -> `deepseek-v3` ->
      // `deepseek`). Omit it so both spellings share the regex answer.
      //
      // 日本語
      // 検索キーはユーザー入力の正規化結果です。キーを正規化したときに別の表記になる場合は、
      // そのキーの表記そのものでは到達できません。一方で、日付付きの別名からは
      // 到達することがあります。上の DeepSeek の例が該当します。
      // 対象を除外し、両方の表記が正規表現の表で同じ結果になるようにします。
      if (!isModelCatalogKey(key)) {
        continue;
      }
      // DeepSeek models are text-only unless the id names a `vision` variant
      // (#10270); some upstream bare-model records overstate image support.
      // Key on the family root, not the hyphenated prefix: normalize() folds
      // bare-model records onto it (`deepseek-v3` -> `deepseek`), and the
      // root passes isModelCatalogKey, so a `deepseek-`-only guard would let
      // exactly the records it exists for through.
      //
      // 日本語
      // DeepSeek は、ID に `vision` の派生型が明示されていない限りテキスト専用です（#10270）。
      // 上流にある一部の接尾辞なしモデルのレコードは、画像対応を実際より広く報告しています。
      // ハイフン付きの接頭辞ではなく系列の根の名前をキーにします。
      // normalize() は接尾辞なしのモデルを根に正規化し、`deepseek-v3` は `deepseek` になります。
      // 根の名前も isModelCatalogKey を通るので、`deepseek-` だけを確認すると
      // 本来抑止するはずのレコードが通ってしまいます。
      const modalities =
        /^deepseek(?:-|$)/.test(key) && !key.includes('vision')
          ? undefined
          : toModalities(model);
      if (modalities && trustedForModalities) {
        const existing = modalityCandidates.get(key);
        if (existing) {
          existing.push(modalities);
        } else {
          modalityCandidates.set(key, [modalities]);
        }
      }
      if (trustedForLimits) {
        const limits = toLimits(model);
        if (limits) {
          const existing = limitCandidates.get(key);
          if (existing) {
            existing.push(limits);
          } else {
            limitCandidates.set(key, [limits]);
          }
        }
      }
    }
  }
  // Every key the projection considered, whether or not it ended up writing
  // one. Reserving all of them, rather than only the written ones, is what
  // keeps the alias pass below from resurrecting a key this loop dropped.
  //
  // 日本語
  // この変換処理で検討した全キーを、実際に書き込んだかどうかにかかわらず記録します。
  // 書き込んだキーだけでなくすべてを予約することで、
  // このループで除外したキーが下の別名処理で復活するのを防ぎます。
  const seen = new Set([
    ...limitCandidates.keys(),
    ...modalityCandidates.keys(),
  ]);
  const agreed: Array<readonly [string, ModelCatalogEntry]> = [];
  for (const key of seen) {
    const entry: ModelCatalogEntry = {};
    const limits = limitCandidates.get(key);
    if (
      limits &&
      limits.every((candidate) => sameEntry(candidate, limits[0]!))
    ) {
      Object.assign(entry, limits[0]);
    }
    const allModalities = modalityCandidates.get(key);
    if (allModalities) {
      // Union in CATALOG_MODALITIES order. `Object.assign` would order the keys
      // by provider iteration instead, so two spelling twins of one model —
      // which by construction arrive from different providers — could agree on
      // every fact yet serialize differently and be judged a disagreement by
      // the alias pass below, silently dropping the alias.
      //
      // 日本語
      // CATALOG_MODALITIES の順序で和集合を取ります。`Object.assign` を使うと
      // プロバイダーの走査順に並ぶため、別々のプロバイダーから届く
      // 同じモデルの表記違いで、
      // すべての値が同じでもシリアライズ結果が異なる場合があります。
      // 下の別名処理が差異と判定し、気付かないうちに別名を落としてしまいます。
      const present = new Set(allModalities.flatMap((m) => Object.keys(m)));
      const merged: InputModalities = {};
      for (const modality of CATALOG_MODALITIES) {
        if (present.has(modality)) {
          merged[modality] = true;
        }
      }
      // A declared-text-only record ({}) is kept only on entries that ship
      // limits: there it is fidelity the union can later narrow against. On
      // its own it carries no usable fact, so it must not create an entry —
      // otherwise every conflict-dropped or limit-less model would survive
      // as a bare `{}` marker.
      //
      // 日本語
      // テキスト専用の宣言（{}）を残すのは、上限も記録する項目です。
      // その項目では、後から和集合の判定で範囲を絞る際に利用できる情報になります。
      // 単体では利用できる情報がないので、新しい項目を作りません。
      // そうしないと、上限の衝突で除外されたモデルや上限未設定のモデルが
      // 空の `{}` だけの項目として残ります。
      if (Object.keys(merged).length > 0 || Object.keys(entry).length > 0) {
        entry.modalities = merged;
      }
    }
    if (Object.keys(entry).length > 0) {
      agreed.push([key, entry]);
    }
  }
  // Commit every entry under the other spelling of its version too, so the
  // dotted and dashed ids a vendor accepts both reach it (#13209).
  //
  // 日本語
  // 各項目を、同じバージョンを表すもう一方の表記でも登録します。
  // ベンダーが許容するドットとハイフンの両方の ID で到達できるようにします（#13209）。
  const aliasCandidates = new Map<string, ModelCatalogEntry[]>();
  for (const [key, entry] of agreed) {
    const alias = versionSpellingAlias(key);
    // A key the projection considered describes a model of its own: if it was
    // written it keeps its own numbers, and if it was dropped because its
    // allowlisted providers disagreed on limits then the veto stands — letting
    // a spelling twin write it would assert the very limits the disagreement
    // rule above refused to guess, on an entry the twin's endpoint never
    // published. An alias normalize() does not return unchanged is unreachable
    // by its own spelling (Claude's dotted minor is folded to dashes), so it
    // would be a dead key — the same class isModelCatalogKey keeps out of the
    // projection above.
    //
    // 日本語
    // 変換時に検討したキーはそれ自体が1つのモデルを表します。
    // 書き込んだ場合はそのモデル自身の値を保持し、許可リスト内のプロバイダーの上限が食い違って
    // 除外した場合は、その決定を維持します。別表記で書き込むと、
    // 上の不一致の判定で推測を避けたはずの上限を、
    // そのエンドポイントが公開していない項目に設定することになります。
    // normalize() で別の表記になる別名には、その元の表記で到達できません。
    // Claude のマイナーバージョンのドットはハイフンに変わります。
    // そのような別名は到達不能なキーです。上の変換で isModelCatalogKey が除外する
    // 項目と同じ扱いにします。
    if (!alias || seen.has(alias) || !isModelCatalogKey(alias)) {
      continue;
    }
    const existing = aliasCandidates.get(alias);
    if (existing) {
      existing.push(entry);
    } else {
      aliasCandidates.set(alias, [entry]);
    }
  }
  for (const [alias, candidates] of aliasCandidates) {
    // Two spellings claiming one alias with different numbers would let the
    // payload order decide what a user gets; drop it, as the provider and
    // alias disagreement rules above do.
    //
    // 日本語
    // 同じ別名を主張する2つの表記の値が異なると、データ内の順序でユーザーに返す値が決まります。
    // 上のプロバイダー間や別名間の不一致の規則と同様に、
    // その別名を落とします。
    if (candidates.every((candidate) => sameEntry(candidate, candidates[0]!))) {
      agreed.push([alias, candidates[0]!]);
    }
  }
  return {
    source,
    fetchedAt,
    projection: MODEL_CATALOG_PROJECTION_VERSION,
    models: sortedModels(agreed),
  };
}

async function readCacheFile(
  cachePath: string,
): Promise<ModelCatalog | undefined> {
  try {
    return parseModelCatalog(
      JSON.parse(await fs.promises.readFile(cachePath, 'utf8')),
    );
  } catch {
    return undefined;
  }
}

// The full upstream feed is several MiB; 200 KiB budgets only the projection.
//
// 日本語
// 上流データ全体は数 MiB あります。200 KiB の予算はカタログ用に絞ったデータの分です。
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;

/**
 * Reads a 200 body with a hard size ceiling, so a hostile or broken endpoint
 * cannot make the once-a-day refresh buffer an unbounded payload. A present
 * but non-JSON Content-Type is a gateway error page and fails here, one step
 * earlier than JSON.parse; a missing one is tolerated for bare mirrors.
 *
 * 日本語
 * HTTP 200 の本文をサイズの上限付きで読み、悪意あるエンドポイントや故障したエンドポイントが日次更新で無制限にデータをバッファーへ取り込まないようにします。Content-Type が指定されていて JSON 以外ならゲートウェイのエラーページとして、JSON.parse より前に失敗させます。簡素なミラーのため、Content-Type がない場合は許容します。
 */
async function readBoundedCatalogJson(
  response: Response,
): Promise<ModelsDevApi> {
  const contentType = response.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().includes('json')) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`unexpected catalog content type: ${contentType}`);
  }
  if (!response.body) {
    throw new Error('catalog response has no body');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > MAX_CATALOG_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(
        `catalog response exceeds the ${MAX_CATALOG_BYTES}-byte budget`,
      );
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelsDevApi;
}

/**
 * A payload missing any allowlisted provider is truncated or partial-mirror
 * data, not a catalog: it must never replace a complete snapshot or cache.
 * This is a coverage check, not an allowlist of who may appear — providers
 * outside MODELS_DEV_PROVIDERS (e.g. thinkingmachines) still contribute
 * modalities. Shared by the runtime refresh and the snapshot generator so
 * both paths reject the same payloads.
 *
 * 日本語
 * 許可リストのプロバイダーを欠くデータは、途中で切れたデータか部分的なミラーデータです。完全なスナップショットやキャッシュを置き換えてはいけません。ここではプロバイダーが揃っていることを確認し、掲載可能な提供元を限定するわけではありません。MODELS_DEV_PROVIDERS にない thinkingmachines などのプロバイダーもモダリティーを提供します。実行時の更新とスナップショット生成で共用し、両方が同じデータを拒否します。
 */
export function assertCatalogPayloadComplete(api: ModelsDevApi): void {
  const missingProvider = MODELS_DEV_PROVIDERS.find(
    (provider) => Object.keys(api[provider]?.models ?? {}).length === 0,
  );
  if (missingProvider) {
    throw new Error(`catalog is missing provider ${missingProvider}`);
  }
}

async function refreshRemote(url: string, cachePath: string): Promise<void> {
  const cached = await readCacheFile(cachePath);
  // Old projections and unusable entries must be fetched again, not re-stamped
  // by a 304 that only validates the unchanged upstream payload.
  //
  // 日本語
  // 古い変換結果や利用できない項目は再取得する必要があります。
  // 上流のデータが変わっていないことを示す 304 を受け取っただけで、取得時刻を更新してはいけません。
  const reusable =
    cached?.projection === MODEL_CATALOG_PROJECTION_VERSION &&
    cached.source === url &&
    Object.keys(cached.models).some(isModelCatalogKey)
      ? cached
      : undefined;
  if (reusable) {
    const ageMs = Date.now() - Date.parse(reusable.fetchedAt);
    // A negative or unreadable age means the stamp came from a different
    // clock; refetch — the re-stamp below uses the local clock, so a skewed
    // cache self-heals here instead of serving indefinitely.
    //
    // 日本語
    // 経過時間が負か読み取れない場合、取得時刻は異なる時計を基準にしています。
    // 下の取得時刻の更新がローカルの時計を使うので、再取得すれば時刻のずれたキャッシュが
    // 無期限に使われ続けず、ここで回復します。
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < REFRESH_INTERVAL_MS) {
      return;
    }
  }
  const headers: Record<string, string> = {};
  if (reusable?.etag) {
    headers['If-None-Match'] = reusable.etag;
  }
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const fetchedAt = new Date().toISOString();
  let next: ModelCatalog;
  if (response.status === 304 && reusable) {
    next = { ...reusable, fetchedAt };
  } else if (response.ok) {
    const api = await readBoundedCatalogJson(response);
    assertCatalogPayloadComplete(api);
    next = trimModelsDevCatalog(api, fetchedAt, url);
    // A 200 that projects to nothing is not a catalog (a renamed upstream
    // field or a gateway error body); keep the previous data instead of
    // shadowing the bundled snapshot with an empty one for a day.
    //
    // 日本語
    // 変換結果が空になる HTTP 200 の応答は、上流フィールドの名前変更やゲートウェイのエラー本文などであり、
    // 有効なカタログではありません。空の結果で同梱スナップショットを
    // 1日間隠さないよう、直前のデータを保持します。
    if (Object.keys(next.models).length === 0) {
      throw new Error(`no catalog entries projected from ${url}`);
    }
    const etag = response.headers.get('etag');
    if (etag) {
      next.etag = etag;
    }
  } else {
    // Release the socket: an unconsumed error body pins the connection.
    //
    // 日本語
    // ソケットを解放します。エラー本文を消費しないと、接続が保持されたままになります。
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
  await atomicWriteJSON(cachePath, next);
  debugLogger.debug(
    `Model catalog refreshed from ${url}: ${Object.keys(next.models).length} models`,
  );
}

let inFlight: Promise<void> | undefined;

/**
 * Best-effort background refresh. Call after installing the proxy dispatcher;
 * the selected catalog stays fixed for this process; the downloaded cache
 * is available to the next process.
 *
 * 日本語
 * 可能な範囲でバックグラウンド更新します。プロキシディスパッチャーを設定した後で呼び出してください。このプロセスでは選択済みのカタログを使い続け、新しくダウンロードしたキャッシュは次のプロセスで利用できます。
 */
export function refreshModelCatalog(): Promise<void> {
  if (
    isModelCatalogDisabled() ||
    process.env[MODEL_CATALOG_REFRESH_ENV] === 'off'
  ) {
    return Promise.resolve();
  }
  const url = process.env[MODEL_CATALOG_URL_ENV] || MODELS_DEV_URL;
  inFlight ??= refreshRemote(url, getModelCatalogCachePath())
    .catch((error: unknown) => {
      debugLogger.debug(
        `Model catalog refresh skipped: ${getErrorMessage(error)}`,
      );
    })
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
}
