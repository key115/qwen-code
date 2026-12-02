/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ハーネス（harness）チェックポイントの「ページング保存」。
// チェックポイント（HarnessCheckpointV1）は 1 ターン中のツール実行項目（tools.items）や
// ランタイムバインディング（runtime.bindings）を保持し、ツール呼び出しが増えるほど肥大化する。
// 1 件のイベント上限（MANAGED_SESSION_LIMITS.maxEventBytes）を超えないよう、
// 完了済み（settled かつ consumed）の古い項目を「履歴ページ」として別リソースに書き出し、
// 各ページが前のページを指す単方向連結リスト（previous）でつなぐ。ルート（アクティブな
// チェックポイント）には末尾部分と最新ページへの参照だけを残す。
// 主な利用箇所: managed-session-authority.ts（ManagedCheckpointHistory の生成）、
// original-receipt-checkpoint.ts / packages/cli/src/serve/workspace-recovery-session.ts
// （readHarnessCheckpoint で復元）、http-managed-session-store.ts と
// managed-session-resource-references.ts（参照リソースの収集＝GC 対象判定に使う）。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  encodeHarnessCheckpointV1,
  parseHarnessCheckpointObject,
  tryParseHarnessCheckpointV1,
  type HarnessCheckpointParseResult,
  type HarnessCheckpointV1,
  type HarnessRuntimeBinding,
  type HarnessToolItem,
} from './managed-harness-checkpoint.js';
import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  assertManagedSessionDurableRef,
  assertManagedSessionSequence,
  managedSessionKeysEqual,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';

// 【補足】保存形式の識別子と上限値。
// - CHECKPOINT_STORAGE_PROFILE: ページング形式ルートの storageProfile 値（無ければ従来のインライン形式）
// - CHECKPOINT_HISTORY_KIND: 履歴ページリソースの種別名
// - 1 ページは 48KiB / 各配列 32 件まで。ページ数 4096、履歴合計 64MiB が上限
export const CHECKPOINT_STORAGE_PROFILE = 'managed-checkpoint-paged/1';
export const CHECKPOINT_HISTORY_KIND = 'managed-checkpoint-history';
export const CHECKPOINT_HISTORY_PAGE_BYTES = 48 * 1024;
export const CHECKPOINT_HISTORY_PAGE_ITEMS = 32;
const MAX_HISTORY_PAGES = 4096;
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

// 【補足】履歴チェーンの要約。ref は最新ページ、toolCount/bindingCount はアーカイブ済みの累計件数。
// pageCount/byteLength は読み込み時（または書き出し時）に計算される実測値。
interface History {
  readonly ref: ManagedSessionDurableRef;
  readonly toolCount: number;
  readonly bindingCount: number;
  readonly pageCount: number;
  readonly byteLength: number;
}

// 【補足】保存可能な状態に準備されたチェックポイント。
// bytes: 実際に保存するバイト列（ページング形式ならルートのみ）、checkpoint: 論理的な全体状態、
// history: ページングしている場合のみ存在。
export interface PreparedHarnessCheckpoint {
  readonly bytes: Buffer;
  readonly checkpoint: HarnessCheckpointV1;
  readonly history?: History;
}

// 【補足】TypeScript のアサーション関数（`asserts condition`）。戻った後は condition が真だと
// コンパイラが型を絞り込む。偽なら ManagedSessionRecordError を投げる（Java の Preconditions に近い）。
function requireHistory(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition)
    throw new ManagedSessionRecordError(`Checkpoint history: ${message}`);
}

function object(value: unknown): Record<string, ManagedSessionJsonValue> {
  requireHistory(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'expected an object.',
  );
  return value as Record<string, ManagedSessionJsonValue>;
}

// 【補足】オブジェクトのキー集合が keys と完全一致するか検証する（余計なフィールドを許さない「閉じた」スキーマ）。
function closed(
  record: Record<string, unknown>,
  keys: readonly string[],
): void {
  requireHistory(
    Object.keys(record).length === keys.length &&
      keys.every((key) => key in record),
    'fields conflict.',
  );
}

function json(
  bytes: Buffer,
  limit: number,
): Record<string, ManagedSessionJsonValue> {
  return object(parseManagedSessionRecordJson(bytes.toString('utf8'), limit));
}

// 【補足】履歴ページへの永続参照（durable ref: kind/schemaVersion/byteLength/digest 等）を検証する。
function historyRef(value: ManagedSessionJsonValue): ManagedSessionDurableRef {
  const ref = assertManagedSessionDurableRef(value, 'checkpoint history');
  requireHistory(
    ref.kind === CHECKPOINT_HISTORY_KIND &&
      ref.schemaVersion === 1 &&
      ref.byteLength <= CHECKPOINT_HISTORY_PAGE_BYTES,
    'page reference conflicts.',
  );
  return ref;
}

// 【補足】バイト列がページング形式のルートか判定する。解析失敗時は false（インライン形式とみなす）。
export function isPagedHarnessCheckpoint(bytes: Buffer): boolean {
  try {
    return (
      json(bytes, MANAGED_SESSION_LIMITS.maxEventBytes)['storageProfile'] ===
      CHECKPOINT_STORAGE_PROFILE
    );
  } catch {
    return false;
  }
}

// 【補足】ページング形式ルートを、論理状態（state）と履歴要約（history）に分解する。
// 分割代入の残余（...state）で storageProfile と history を取り除いた残りが通常のチェックポイント部分。
function physicalRoot(bytes: Buffer): {
  state: Record<string, ManagedSessionJsonValue>;
  history: History;
} {
  const record = json(bytes, MANAGED_SESSION_LIMITS.maxEventBytes);
  requireHistory(
    record['storageProfile'] === CHECKPOINT_STORAGE_PROFILE,
    'storage profile is unsupported.',
  );
  const history = object(record['history']);
  closed(history, ['ref', 'toolCount', 'bindingCount']);
  const result = {
    ref: historyRef(history['ref']),
    toolCount: assertManagedSessionSequence(
      history['toolCount'],
      'history.toolCount',
    ),
    bindingCount: assertManagedSessionSequence(
      history['bindingCount'],
      'history.bindingCount',
    ),
    pageCount: 0,
    byteLength: 0,
  };
  requireHistory(result.toolCount > 0, 'empty archive.');
  const { storageProfile: _profile, history: _history, ...state } = record;
  return { state, history: result };
}

// 【補足】1 枚の履歴ページを解析・検証する。
// アーカイブされてよいのは完了済み（settled かつ consumed）のツール項目と、
// settled / committed 状態のバインディングだけで、実行中のものが入っていたらエラー。
// toolCount/bindingCount は「このページまでの累計件数」。
export function checkpointHistoryPage(bytes: Buffer) {
  const page = json(bytes, CHECKPOINT_HISTORY_PAGE_BYTES);
  closed(page, [
    'storageProfile',
    'sessionKey',
    'turnId',
    'promptId',
    'previous',
    'toolCount',
    'bindingCount',
    'items',
    'bindings',
  ]);
  requireHistory(
    page['storageProfile'] === `${CHECKPOINT_HISTORY_KIND}/1`,
    'page profile is unsupported.',
  );
  requireHistory(
    Array.isArray(page['items']) && Array.isArray(page['bindings']),
    'page arrays are missing.',
  );
  const items = page['items'];
  const bindings = page['bindings'];
  requireHistory(
    items.length <= CHECKPOINT_HISTORY_PAGE_ITEMS &&
      bindings.length <= CHECKPOINT_HISTORY_PAGE_ITEMS &&
      items.length + bindings.length > 0,
    'page item count conflicts.',
  );
  for (const item of items) {
    const tool = object(item);
    requireHistory(
      tool['state'] === 'settled' && tool['consumed'] === true,
      'unfinished or unconsumed tool was archived.',
    );
  }
  for (const item of bindings) {
    const binding = object(item);
    requireHistory(
      binding['state'] === 'settled' || binding['state'] === 'committed',
      'in-flight binding was archived.',
    );
  }
  return {
    sessionKey: page['sessionKey'],
    turnId: page['turnId'],
    promptId: page['promptId'],
    previous: page['previous'] === null ? null : historyRef(page['previous']),
    toolCount: assertManagedSessionSequence(
      page['toolCount'],
      'page.toolCount',
    ),
    bindingCount: assertManagedSessionSequence(
      page['bindingCount'],
      'page.bindingCount',
    ),
    items,
    bindings,
  };
}

/** Physical references, including archived outcome refs; admission decides which old pages to reuse. （物理的な参照を含む本体を返す。アーカイブ済みの結果参照も含み、どの古いページを再利用するかは受け入れ側（admission）が判断する） */
// 【補足】呼び出し元（managed-session-resource-references.ts 等）はこの JSON から
// 参照されているリソース（ページ・成果物）を収集する。
export function checkpointStorageBody(bytes: Buffer): ManagedSessionJsonValue {
  return isPagedHarnessCheckpoint(bytes)
    ? json(bytes, MANAGED_SESSION_LIMITS.maxEventBytes)
    : (parseHarnessCheckpointObject(
        json(bytes, MANAGED_SESSION_LIMITS.maxEventBytes),
      ) as unknown as ManagedSessionJsonValue);
}

// 【補足】リソースを読み、参照に記録された長さと SHA-256 ダイジェストが一致するか検証する（改ざん・破損検出）。
async function verifiedRead(
  resources: Pick<ManagedSessionResourceStore, 'read'>,
  ref: ManagedSessionDurableRef,
): Promise<Buffer> {
  const bytes = await resources.read(ref);
  requireHistory(
    bytes.byteLength === ref.byteLength &&
      createHash('sha256').update(bytes).digest('hex') === ref.digest,
    'resource length or digest conflicts.',
  );
  return bytes;
}

// 【補足】チェックポイント参照から論理的な全体状態を復元する。
// 1. ルートを検証付きで読み、インライン形式ならそのまま解析して返す。
// 2. ページング形式なら最新ページから previous をたどって全ページを読む。
//    循環・ページ数・総バイト数・所属セッション/ターン・累計件数の整合性を毎回検証する。
// 3. ページを古い順に並べ直し、アーカイブ済み項目 + ルートに残るアクティブ項目を連結して
//    完全なチェックポイントを組み立てる。
async function load(
  resources: Pick<ManagedSessionResourceStore, 'read'>,
  ref: ManagedSessionDurableRef,
): Promise<PreparedHarnessCheckpoint> {
  requireHistory(
    ref.kind === 'managed-checkpoint' && ref.schemaVersion === 1,
    'checkpoint reference conflicts.',
  );
  const bytes = await verifiedRead(resources, ref);
  if (!isPagedHarnessCheckpoint(bytes)) {
    const parsed = tryParseHarnessCheckpointV1(bytes);
    requireHistory(
      parsed.ok,
      parsed.ok ? '' : (parsed.message ?? 'invalid inline checkpoint.'),
    );
    return { bytes, checkpoint: parsed.checkpoint };
  }
  const root = physicalRoot(bytes);
  const identity = object(root.state['identity']);
  const pages: Array<ReturnType<typeof checkpointHistoryPage>> = [];
  const visited = new Set<string>();
  let next: ManagedSessionDurableRef | null = root.history.ref;
  let toolCount = root.history.toolCount;
  let bindingCount = root.history.bindingCount;
  let totalBytes = 0;
  while (next !== null) {
    requireHistory(
      !visited.has(next.resourceId) && visited.size < MAX_HISTORY_PAGES,
      'page cycle or capacity exceeded.',
    );
    visited.add(next.resourceId);
    const part = await verifiedRead(resources, next);
    totalBytes += part.byteLength;
    requireHistory(
      totalBytes <= MAX_HISTORY_BYTES,
      'decoded history capacity exceeded.',
    );
    const page = checkpointHistoryPage(part);
    requireHistory(
      isDeepStrictEqual(page.sessionKey, identity['sessionKey']) &&
        page.turnId === identity['turnId'] &&
        page.promptId === identity['promptId'],
      'page belongs to another Session or Turn.',
    );
    requireHistory(
      page.toolCount === toolCount && page.bindingCount === bindingCount,
      'page counts conflict.',
    );
    toolCount -= page.items.length;
    bindingCount -= page.bindings.length;
    requireHistory(
      toolCount >= 0 &&
        bindingCount >= 0 &&
        (page.previous !== null || toolCount + bindingCount === 0),
      'page coverage conflicts.',
    );
    pages.push(page);
    next = page.previous;
  }
  requireHistory(
    toolCount === 0 && bindingCount === 0,
    'history is incomplete.',
  );
  const tools = object(root.state['tools']);
  const runtime =
    root.state['runtime'] === null ? null : object(root.state['runtime']);
  requireHistory(
    Array.isArray(tools['items']) &&
      (runtime === null || Array.isArray(runtime['bindings'])),
    'active arrays conflict.',
  );
  pages.reverse();
  const items = pages.flatMap((page) => page.items);
  const bindings = pages.flatMap((page) => page.bindings);
  const checkpoint = parseHarnessCheckpointObject({
    ...root.state,
    tools: { ...tools, items: [...items, ...tools['items']] },
    runtime:
      runtime === null
        ? null
        : {
            ...runtime,
            bindings: [
              ...bindings,
              ...(runtime['bindings'] as ManagedSessionJsonValue[]),
            ],
          },
  });
  requireHistory(
    root.history.bindingCount === 0 || runtime !== null,
    'archived bindings lost their group.',
  );
  return {
    bytes,
    checkpoint,
    history: {
      ...root.history,
      pageCount: pages.length,
      byteLength: totalBytes,
    },
  };
}

// 【補足】キャッシュを使わずにチェックポイントを読む公開関数（復元処理向け）。
export async function readHarnessCheckpoint(
  resources: Pick<ManagedSessionResourceStore, 'read'>,
  ref: ManagedSessionDurableRef,
): Promise<HarnessCheckpointV1> {
  return (await load(resources, ref)).checkpoint;
}

/** One committed basis only; uncertain writes never advance this cache. （確定済みの基準を 1 つだけ保持する。結果が不確かな書き込みではこのキャッシュを進めない） */
// 【補足】チェックポイントの読み書きを仲介するクラス。直近に確定したチェックポイント（committed）を
// キャッシュし、同じ参照の再読込を省く。prepare() で次の保存用バイト列を作り、必要なら
// 履歴ページを publish する。呼び出し元（managed-session-authority.ts）はチェックポイントの
// コミットが確定してから remember() でキャッシュを更新する。
export class ManagedCheckpointHistory {
  private committed?: PreparedHarnessCheckpoint & {
    readonly ref: ManagedSessionDurableRef;
  };

  constructor(private readonly resources: ManagedSessionResourceStore) {}

  async read(
    ref: ManagedSessionDurableRef,
  ): Promise<PreparedHarnessCheckpoint> {
    if (this.committed && isDeepStrictEqual(this.committed.ref, ref))
      return this.committed;
    return load(this.resources, ref);
  }

  // 【補足】read() と違い、データ不正（ManagedSessionRecordError）を例外ではなく
  // { ok: false, reason: 'invalid' } の結果オブジェクトで返す。成功時はキャッシュする。
  async tryRead(
    ref: ManagedSessionDurableRef,
  ): Promise<HarnessCheckpointParseResult> {
    if (this.committed && isDeepStrictEqual(this.committed.ref, ref))
      return { ok: true, checkpoint: this.committed.checkpoint };
    const bytes = await verifiedRead(this.resources, ref);
    if (!isPagedHarnessCheckpoint(bytes)) {
      const parsed = tryParseHarnessCheckpointV1(bytes);
      if (parsed.ok)
        this.remember(ref, { bytes, checkpoint: parsed.checkpoint });
      return parsed;
    }
    try {
      const prepared = await load(this.resources, ref);
      this.remember(ref, prepared);
      return { ok: true, checkpoint: prepared.checkpoint };
    } catch (error) {
      if (!(error instanceof ManagedSessionRecordError)) throw error;
      return { ok: false, reason: 'invalid', message: error.message };
    }
  }

  remember(
    ref: ManagedSessionDurableRef,
    prepared: PreparedHarnessCheckpoint,
  ): void {
    this.committed = { ...prepared, ref };
  }

  // 【補足】チェックポイントを保存用に準備する。
  // 1. 前回のチェックポイント（previousRef）が同じセッション/ターンで履歴を持っていれば引き継ぎ、
  //    アーカイブ済みの先頭部分が改変されていないことを確認する。before_model フェーズ（新しい
  //    モデル呼び出し前）では引き継がない。
  // 2. 先頭から連続する「settled かつ consumed」のツール項目数（eligible）を数え、直近 1 ページ分
  //    （32 件）は残したうえで 32 件単位に切り下げた数をアーカイブ目標（toolTarget）とする。
  // 3. アーカイブ対象ツールに属し、dispatch 中でないバインディングも目標（bindingTarget）とする。
  // 4. 目標に達するまで、48KiB に収まる範囲で項目を詰めたページを作って publish し、チェーンを延ばす。
  // 5. 履歴が無ければ通常のインライン形式、あれば末尾部分＋履歴参照のルートを返す。
  async prepare(
    checkpoint: HarnessCheckpointV1,
    previousRef?: ManagedSessionDurableRef,
  ): Promise<PreparedHarnessCheckpoint> {
    const state = parseHarnessCheckpointObject(
      checkpoint as unknown as ManagedSessionJsonValue,
    );
    const items = state.tools?.items ?? [];
    const bindings = state.runtime?.bindings ?? [];
    let history: History | undefined;
    if (previousRef && state.continuation.phase !== 'before_model') {
      const previous = await this.read(previousRef);
      if (
        previous.history &&
        managedSessionKeysEqual(
          previous.checkpoint.identity.sessionKey,
          state.identity.sessionKey,
        ) &&
        previous.checkpoint.identity.turnId === state.identity.turnId &&
        previous.checkpoint.identity.promptId === state.identity.promptId
      ) {
        history = previous.history;
        requireHistory(
          isDeepStrictEqual(
            items.slice(0, history.toolCount),
            previous.checkpoint.tools?.items.slice(0, history.toolCount),
          ) &&
            isDeepStrictEqual(
              bindings.slice(0, history.bindingCount),
              previous.checkpoint.runtime?.bindings.slice(
                0,
                history.bindingCount,
              ) ?? [],
            ),
          'committed prefix was changed.',
        );
      }
    }
    let eligible = 0;
    while (
      eligible < items.length &&
      items[eligible].state === 'settled' &&
      items[eligible].consumed
    )
      eligible++;
    const toolTarget = Math.max(
      history?.toolCount ?? 0,
      Math.floor(
        Math.max(0, eligible - CHECKPOINT_HISTORY_PAGE_ITEMS) /
          CHECKPOINT_HISTORY_PAGE_ITEMS,
      ) * CHECKPOINT_HISTORY_PAGE_ITEMS,
    );
    const archivedIds = new Set(
      items.slice(0, toolTarget).map((item) => item.executionCallId),
    );
    let bindingTarget = 0;
    while (
      bindingTarget < bindings.length &&
      bindings[bindingTarget].state !== 'dispatch' &&
      archivedIds.has(bindings[bindingTarget].executionCallId)
    )
      bindingTarget++;
    let toolCount = history?.toolCount ?? 0;
    let bindingCount = history?.bindingCount ?? 0;
    requireHistory(
      eligible >= toolCount && bindingTarget >= bindingCount,
      'committed history became unfinished.',
    );
    while (toolCount < toolTarget || bindingCount < bindingTarget) {
      const pageItems: HarnessToolItem[] = [];
      const pageBindings: HarnessRuntimeBinding[] = [];
      // 【補足】body/fits はクロージャで、pageItems/pageBindings に 1 件ずつ足しながら
      // ページの JSON サイズが上限内か試し、超えたら戻す（貪欲法）。
      const body = () => ({
        storageProfile: `${CHECKPOINT_HISTORY_KIND}/1`,
        sessionKey: state.identity.sessionKey,
        turnId: state.identity.turnId,
        promptId: state.identity.promptId,
        previous: history?.ref ?? null,
        toolCount: toolCount + pageItems.length,
        bindingCount: bindingCount + pageBindings.length,
        items: pageItems,
        bindings: pageBindings,
      });
      const fits = () =>
        Buffer.byteLength(JSON.stringify(body()), 'utf8') <=
        CHECKPOINT_HISTORY_PAGE_BYTES;
      while (
        toolCount + pageItems.length < toolTarget &&
        pageItems.length < CHECKPOINT_HISTORY_PAGE_ITEMS
      ) {
        pageItems.push(items[toolCount + pageItems.length]);
        if (!fits()) {
          pageItems.pop();
          break;
        }
      }
      while (
        bindingCount + pageBindings.length < bindingTarget &&
        pageBindings.length < CHECKPOINT_HISTORY_PAGE_ITEMS
      ) {
        pageBindings.push(bindings[bindingCount + pageBindings.length]);
        if (!fits()) {
          pageBindings.pop();
          break;
        }
      }
      requireHistory(
        pageItems.length + pageBindings.length > 0,
        'one history entry exceeds the page budget.',
      );
      const bytes = Buffer.from(JSON.stringify(body()), 'utf8');
      const pageCount = (history?.pageCount ?? 0) + 1;
      const byteLength = (history?.byteLength ?? 0) + bytes.byteLength;
      requireHistory(
        pageCount <= MAX_HISTORY_PAGES && byteLength <= MAX_HISTORY_BYTES,
        'decoded history capacity exceeded.',
      );
      const ref = await this.resources.publish(CHECKPOINT_HISTORY_KIND, bytes);
      toolCount += pageItems.length;
      bindingCount += pageBindings.length;
      history = { ref, toolCount, bindingCount, pageCount, byteLength };
    }
    if (!history)
      return { bytes: encodeHarnessCheckpointV1(state), checkpoint: state };
    const tail: HarnessCheckpointV1 = {
      ...state,
      tools: state.tools && { ...state.tools, items: items.slice(toolCount) },
      runtime: state.runtime && {
        ...state.runtime,
        bindings: bindings.slice(bindingCount),
      },
    };
    const bytes = Buffer.from(
      JSON.stringify({
        ...JSON.parse(encodeHarnessCheckpointV1(tail).toString('utf8')),
        storageProfile: CHECKPOINT_STORAGE_PROFILE,
        history: {
          ref: history.ref,
          toolCount: history.toolCount,
          bindingCount: history.bindingCount,
        },
      }),
      'utf8',
    );
    requireHistory(
      bytes.byteLength <= MANAGED_SESSION_LIMITS.maxEventBytes,
      'active checkpoint exceeds its physical budget.',
    );
    return { bytes, checkpoint: state, history };
  }
}
