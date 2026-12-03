/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  estimateDaemonTranscriptBlockBytes,
  type DaemonEvent,
  type DaemonSessionTranscriptPage,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: 会話トランスクリプトの「過去ページ」キャッシュ（ページテーブル）。
// ライブウィンドウ（直近のメモリ上の会話）より古い部分をユーザーが閲覧したとき、デーモンから
// ページ単位で取得した履歴を、メモリ予算（最大ページ数・最大保持バイト数）内で保持する。
// 主な呼び出し元: daemon/session/turn-navigation-store.ts（createPageTable() で生成し、ターンへのジャンプ時に
// admitAnchor、ライブ端から遡るスクロール時に admitBefore、前後の追加読み込みに beginBoundaryLoad →
// admitBoundary / failBoundaryLoad / cancelBoundaryLoad を呼ぶ）、hooks/useTranscriptViewport.ts（表示中ページのピン留め）。
// 主要な概念:
//   - ページ（HistoricalTranscriptPage）: 1 回の取得で得たブロック群。recordId（永続化された記録の ID）を持つ
//   - レンジ（range）: 連続したページの並び。2 種類ある
//       * アンカー型（HistoricalTranscriptRange）: 特定ターン（anchorTurnId）へジャンプして作ったもの
//       * 逐次型（SequentialHistoricalTranscriptRange）: ライブ端の記録（beforeRecordId）から遡って作ったもの
//   - 境界（TranscriptBoundary）: レンジの古い側（older）／新しい側（newer）の端が今どうなっているか
//       end: これ以上無い / live: ライブウィンドウに接続 / cached: 別のキャッシュ済みレンジに接続
//       loadable: 読み込み可能（要求を保持）/ loading: 読み込み中 / error: 失敗（retryable で再試行可否）
// 状態は不変（Object.freeze）のスナップショットとして差し替える。React の useSyncExternalStore 等から
// 参照の同一性で変更を検知できるようにするため【推測】。
// 失敗時は admit* の try/catch で直前のスナップショットと補助 Map を丸ごと復元する（トランザクション的なロールバック）。

// 【補足】凍結（frozen）された「次に読み込むための要求」。取得時点のスナップショット ID 等を保持し、
// 後から同じ条件で再要求できるようにする。
//   older: beforeRecordId より古い記録を要求 / cursor: デーモンが返した続きカーソルで要求 /
//   gap: anchorRecordId と afterRecordId の間の欠け（ギャップ）を要求（beforeAnchor はアンカーの手前までを意味する）
export type FrozenTranscriptBoundaryRequest =
  | { kind: 'older'; beforeRecordId: string; snapshot: string }
  | { kind: 'cursor'; cursor: string }
  | {
      kind: 'gap';
      anchorRecordId: string;
      afterRecordId: string;
      snapshot: string;
      beforeAnchor?: true;
    };

// 【補足】ギャップ回復の読み込み結果に付随する情報。excludedRecordIds は既知として除外する記録、
// fromAnchor はアンカー側から到達した（＝ギャップが閉じた）かどうか。
export interface TranscriptGapResolution {
  excludedRecordIds: readonly string[];
  fromAnchor: boolean;
}

// 【補足】レンジ端の状態（上記「境界」の説明を参照）。kind で判別する判別共用体。
export type TranscriptBoundary =
  | { kind: 'end' }
  | { kind: 'live' }
  | { kind: 'cached'; rangeId: string }
  | { kind: 'loadable'; request: FrozenTranscriptBoundaryRequest }
  | { kind: 'loading'; request: FrozenTranscriptBoundaryRequest }
  | {
      kind: 'error';
      request: FrozenTranscriptBoundaryRequest;
      retryable: boolean;
    };

// 【補足】キャッシュされた 1 ページ。
//   snapshot: 取得時のトランスクリプトスナップショット ID / recordIds: 含まれる記録 ID（挿入順を保持する Set）
//   first/lastRecordId: 最古・最新の記録 ID / retainedBytes: メモリ使用量の見積り
//   turnBlockById: ユーザーターンの記録 ID → ブロック ID（ターンへのジャンプ用）
//   newerRequest: このページの直後を読み込むための要求（ページ削除時に境界を復元するのに使う）
export interface HistoricalTranscriptPage {
  id: string;
  snapshot: string;
  blocks: readonly DaemonTranscriptBlock[];
  recordIds: ReadonlySet<string>;
  firstRecordId?: string;
  lastRecordId?: string;
  retainedBytes: number;
  turnBlockById: ReadonlyMap<string, string>;
  newerRequest?: FrozenTranscriptBoundaryRequest;
}

// 【補足】アンカー型レンジ（ターンへジャンプして作成）。anchorOrdinal はターンの通し番号。
export interface HistoricalTranscriptRange {
  id: string;
  anchorOrdinal: number;
  anchorTurnId: string;
  pageIds: readonly string[];
  older: TranscriptBoundary;
  newer: TranscriptBoundary;
}

// 【補足】逐次型レンジ（ライブ端から遡って作成）。newer 側は通常 'live'。
export interface SequentialHistoricalTranscriptRange {
  id: string;
  beforeRecordId: string;
  snapshot: string;
  pageIds: readonly string[];
  older: TranscriptBoundary;
  newer: TranscriptBoundary;
}

export type HistoricalViewportRange =
  | HistoricalTranscriptRange
  | SequentialHistoricalTranscriptRange;

// 【補足】外部に公開する読み取り専用スナップショット（ページ・レンジ・合計保持バイト数）。
export interface HistoricalTranscriptPageTableSnapshot {
  pages: ReadonlyMap<string, HistoricalTranscriptPage>;
  ranges: readonly HistoricalViewportRange[];
  retainedBytes: number;
}

// 【補足】生イベントをブロックに変換（materialize）した結果。encounteredRecordIds は除外分も含め
// 走査中に出会ったすべての記録 ID（ライブウィンドウとの接続判定に使う）。
export interface MaterializedTranscriptPage {
  blocks: readonly DaemonTranscriptBlock[];
  nextBlockOrdinal: number;
  encounteredRecordIds: readonly string[];
}

// 【補足】コンストラクタ引数。materialize はイベント→ブロック変換を外部（turn-navigation-store.ts 経由で
// クライアントの materializeTranscriptEvents）に委譲するコールバック（依存性注入）。
export interface HistoricalTranscriptPageTableOptions {
  maxPages: number;
  maxRetainedBytes: number;
  materialize(
    events: readonly DaemonEvent[],
    nextBlockOrdinal: number,
    excludedRecordIds: ReadonlySet<string>,
  ): MaterializedTranscriptPage;
}

// 【補足】取り込み（admit）の結果、UI がスクロールすべき位置（レンジ・ページ・ブロック）。
export interface AdmittedHistoricalTarget {
  rangeId: string;
  pageId: string;
  blockId: string;
}

// 【補足】1 ページだけで保持バイト予算を超える場合のエラー（再試行しても解決しない）。
export class HistoricalTranscriptPageTooLargeError extends Error {
  constructor() {
    super('Historical transcript page exceeds the cache budget');
    this.name = 'HistoricalTranscriptPageTooLargeError';
  }
}

// 【補足】ピン留め・選択中のページを追い出さないと予算に収まらない場合のエラー。
// ユーザーが表示位置を動かせば再試行可能になる（メッセージもそう促している）。
export class HistoricalTranscriptWindowFullError extends Error {
  constructor() {
    super('Historical transcript window is full; move the selection and retry');
    this.name = 'HistoricalTranscriptWindowFullError';
  }
}

/**
 * Blank the retained HTML of a tool block's MCP App display. `html: ''` is
 * the documented degrade path — replay mounts the iframe only for non-empty
 * `html` and never re-fetches the `ui://` resource, so the document must be
 * dropped whole (never truncated); the block then renders its
 * `fallbackText`, or an explanation when that text is empty. Returns the block
 * unchanged when nothing was dropped.
 *
 * 日本語
 * ツールブロックの MCP App 表示で保持している HTML を空にする。`html: ''` は文書化された
 * 劣化（degrade）経路である。replay は `html` が空でないときだけ iframe をマウントし、`ui://` リソースを
 * 再取得することはないので、文書は（途中で切り詰めるのではなく）丸ごと捨てなければならない。
 * その後ブロックは `fallbackText` を表示し、そのテキストが空なら説明文を表示する。
 * 何も捨てなかった場合はブロックをそのまま返す。
 */
function dropMcpAppHtml(block: DaemonTranscriptBlock): DaemonTranscriptBlock {
  if (block.kind !== 'tool') return block;
  const rawOutput = block.rawOutput;
  if (
    typeof rawOutput !== 'object' ||
    rawOutput === null ||
    (rawOutput as Record<string, unknown>)['type'] !== 'mcp_app' ||
    (rawOutput as Record<string, unknown>)['html'] === '' ||
    typeof (rawOutput as Record<string, unknown>)['html'] !== 'string'
  ) {
    return block;
  }
  return {
    ...block,
    rawOutput: {
      ...(rawOutput as Record<string, unknown>),
      html: '',
      fallbackText:
        (rawOutput as Record<string, unknown>)['fallbackText'] ||
        'MCP App HTML omitted because the historical page exceeds its size limit.',
    },
  };
}

type BoundaryDirection = 'older' | 'newer';

// 【補足】初期状態の空スナップショット（共有するので freeze しておく）。
const EMPTY_SNAPSHOT: HistoricalTranscriptPageTableSnapshot = Object.freeze({
  pages: new Map(),
  ranges: Object.freeze([]),
  retainedBytes: 0,
});

// 【補足】ページテーブル本体。フィールドの役割:
//   rangeAccess / accessClock: レンジごとの最終アクセス時刻（論理クロック）。LRU 追い出しに使う
//   selectedRangeId / selectedPageId: 現在選択中（ジャンプ先）の位置。追い出し対象から除外する
//   liveRecordIds: ライブウィンドウに既に存在する記録 ID。重複表示を防ぐためページから除外する
//   viewportPins: ビューポート ID → 表示中ページ ID。画面に見えているページは追い出さない
//   cachedBoundaryRequests: 境界が 'cached'（他レンジへ接続）になったときの元の要求を
//     `${rangeId}:${direction}` キーで退避。接続先レンジが消えたら loadable に戻すのに使う
// 【補足】コンストラクタ引数の `private readonly options` は TypeScript のパラメータプロパティ
// （宣言と代入を同時に行う省略記法。Java でフィールド宣言＋this.options = options を書くのと同じ）。
export class HistoricalTranscriptPageTable {
  private snapshot = EMPTY_SNAPSHOT;
  private nextPageId = 1;
  private nextRangeId = 1;
  private nextBlockOrdinal = 1;
  private readonly rangeAccess = new Map<string, number>();
  private accessClock = 0;
  private selectedRangeId: string | undefined;
  private selectedPageId: string | undefined;
  private liveRecordIds = new Set<string>();
  private readonly viewportPins = new Map<string, string>();
  private readonly cachedBoundaryRequests = new Map<
    string,
    FrozenTranscriptBoundaryRequest
  >();

  constructor(private readonly options: HistoricalTranscriptPageTableOptions) {
    if (!Number.isInteger(options.maxPages) || options.maxPages < 1) {
      throw new RangeError(
        'Historical transcript maxPages must be a positive integer',
      );
    }
  }

  getSnapshot(): HistoricalTranscriptPageTableSnapshot {
    return this.snapshot;
  }

  // 【補足】全状態を初期化する（セッション切替時など）。
  reset(): void {
    this.snapshot = EMPTY_SNAPSHOT;
    this.nextPageId = 1;
    this.nextRangeId = 1;
    this.nextBlockOrdinal = 1;
    this.rangeAccess.clear();
    this.selectedRangeId = undefined;
    this.selectedPageId = undefined;
    this.liveRecordIds.clear();
    this.viewportPins.clear();
    this.cachedBoundaryRequests.clear();
  }

  // 【補足】ライブウィンドウにある記録 ID 一覧を更新する（turn-navigation-store.ts から呼ばれる）。
  setLiveRecordIds(recordIds: Iterable<string>): void {
    this.liveRecordIds = new Set(recordIds);
  }

  // 【補足】読み込み中（loading）の境界をすべて loadable に戻す。接続断などで進行中の読み込みを
  // 放棄するときに使う。何か変わったら true。
  releaseLoadingBoundaries(): boolean {
    let changed = false;
    const ranges = this.snapshot.ranges.map((range) => {
      const older = releaseBoundary(range.older);
      const newer = releaseBoundary(range.newer);
      if (older === range.older && newer === range.newer) return range;
      changed = true;
      return Object.freeze({ ...range, older, newer });
    });
    if (!changed) return false;
    this.snapshot = Object.freeze({
      ...this.snapshot,
      ranges: Object.freeze(ranges),
      retainedBytes: this.measureRetainedBytes(this.snapshot.pages, ranges),
    });
    return true;
  }

  // 【補足】アンカー型レンジのキャッシュから指定ターンを探し、見つかればそこを選択して位置を返す。
  findTurn(turnId: string): AdmittedHistoricalTarget | undefined {
    for (const range of this.snapshot.ranges) {
      if (!('anchorTurnId' in range)) continue;
      for (const pageId of range.pageIds) {
        const blockId = this.snapshot.pages
          .get(pageId)
          ?.turnBlockById.get(turnId);
        if (blockId) {
          this.select(range.id, pageId);
          return { rangeId: range.id, pageId, blockId };
        }
      }
    }
    return undefined;
  }

  // 【補足】レンジ・ページを選択状態にし、LRU のアクセス時刻を更新する。
  select(rangeId: string, pageId: string): void {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    if (!range?.pageIds.includes(pageId)) return;
    this.selectedRangeId = rangeId;
    this.selectedPageId = pageId;
    this.touch(rangeId);
  }

  clearSelection(): void {
    this.selectedRangeId = undefined;
    this.selectedPageId = undefined;
  }

  // 【補足】ビューポートが表示中のページをピン留め（pageId 省略で解除）する。
  // hooks/useTranscriptViewport.ts からスクロールに応じて呼ばれる。
  setViewportAnchor(viewportId: string, pageId?: string): void {
    if (pageId === undefined) {
      this.viewportPins.delete(viewportId);
    } else if (this.snapshot.pages.has(pageId)) {
      this.viewportPins.set(viewportId, pageId);
    }
  }

  // 【補足】ライブ端の記録 beforeRecordId より古いページを取り込み、逐次型レンジを作る。
  // 手順:
  //   1. 同じ beforeRecordId で live に接続済みのレンジがあれば、その末尾ブロックを返す（再利用）
  //   2. イベントをブロックに変換し、ライブと重複するブロックを除く。空なら undefined
  //   3. ページの直後（ライブ端までのギャップ）を埋める要求を newerRequest として付け、予算に収める
  //   4. 記録が重複する既存の逐次型レンジは置き換える（ただし画面にピン留めされていればエラー）
  //   5. 新レンジを追加して追い出し（evict）を実行。例外時はスナップショット等を復元して再スロー
  admitBefore(
    beforeRecordId: string,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
  ): AdmittedHistoricalTarget | undefined {
    const existing = this.snapshot.ranges.find(
      (range) =>
        'beforeRecordId' in range &&
        range.beforeRecordId === beforeRecordId &&
        range.newer.kind === 'live',
    );
    if (existing) {
      const page = this.snapshot.pages.get(existing.pageIds.at(-1)!);
      if (page)
        return {
          rangeId: existing.id,
          pageId: page.id,
          blockId: page.blocks.at(-1)!.id,
        };
    }
    assertContinuationCursor(response);
    const materialized = this.materializePage(
      snapshot,
      response.events,
      this.liveRecordIds,
    );
    const blocks = filterOverlappingBlocks(
      materialized.page.blocks,
      this.liveRecordIds,
    );
    if (blocks.length === 0) return undefined;
    const filteredPage = this.pageFromBlocks(
      materialized.page.id,
      snapshot,
      blocks,
    );
    if (!filteredPage.firstRecordId || !filteredPage.lastRecordId) {
      throw new Error('Historical page has no persisted boundary');
    }
    const page = this.fitPageWithinBudget(
      this.withNewerRequest(filteredPage, {
        kind: 'gap',
        anchorRecordId: beforeRecordId,
        afterRecordId: filteredPage.lastRecordId,
        snapshot,
      }),
    );
    const rangeId = `history-range-${this.nextRangeId++}`;
    const range: SequentialHistoricalTranscriptRange = Object.freeze({
      id: rangeId,
      beforeRecordId,
      snapshot,
      pageIds: Object.freeze([page.id]),
      older: this.nextBoundary('older', snapshot, page, response),
      newer: { kind: 'live' as const },
    });
    const previous = this.snapshot;
    const previousRequests = new Map(this.cachedBoundaryRequests);
    const previousAccess = new Map(this.rangeAccess);
    const pages = new Map(previous.pages);
    let ranges = [...previous.ranges];
    try {
      for (const cached of previous.ranges) {
        if ('anchorTurnId' in cached) continue;
        if (
          !cached.pageIds.some((id) =>
            [...(pages.get(id)?.recordIds ?? [])].some((id) =>
              page.recordIds.has(id),
            ),
          )
        )
          continue;
        if (
          cached.pageIds.some((id) =>
            [...this.viewportPins.values()].includes(id),
          )
        ) {
          throw new HistoricalTranscriptWindowFullError();
        }
        ranges = this.restoreCachedBoundaries(
          ranges.filter((r) => r.id !== cached.id),
          cached.id,
        );
        for (const id of cached.pageIds) pages.delete(id);
        this.rangeAccess.delete(cached.id);
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(cached.id, 'older'),
        );
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(cached.id, 'newer'),
        );
      }
      pages.set(page.id, page);
      this.snapshot = {
        pages,
        ranges: Object.freeze([...ranges, range]),
        retainedBytes: 0,
      };
      this.evict(rangeId, page.id);
      return { rangeId, pageId: page.id, blockId: blocks.at(-1)!.id };
    } catch (error) {
      this.snapshot = previous;
      this.cachedBoundaryRequests.clear();
      for (const [key, value] of previousRequests)
        this.cachedBoundaryRequests.set(key, value);
      this.rangeAccess.clear();
      for (const [key, value] of previousAccess)
        this.rangeAccess.set(key, value);
      throw error;
    }
  }

  // 【補足】指定ターン（turnId）を含むページを取り込み、アンカー型レンジを作る公開メソッド。
  // 実処理は admitAnchorPage に任せ、例外時は状態（スナップショット・補助 Map・選択位置）を復元する。
  admitAnchor(
    ordinal: number,
    turnId: string,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    targetRecordId?: string,
  ): AdmittedHistoricalTarget {
    const previous = this.snapshot;
    const requests = new Map(this.cachedBoundaryRequests);
    const access = new Map(this.rangeAccess);
    const selectedRange = this.selectedRangeId;
    const selectedPage = this.selectedPageId;
    try {
      return this.admitAnchorPage(
        ordinal,
        turnId,
        snapshot,
        response,
        targetRecordId,
      );
    } catch (error) {
      this.snapshot = previous;
      this.cachedBoundaryRequests.clear();
      for (const [key, value] of requests)
        this.cachedBoundaryRequests.set(key, value);
      this.rangeAccess.clear();
      for (const [key, value] of access) this.rangeAccess.set(key, value);
      this.selectedRangeId = selectedRange;
      this.selectedPageId = selectedPage;
      throw error;
    }
  }

  // 【補足】admitAnchor の本体。
  //   1. 応答が目的のターンを含むか検証。既にキャッシュにあればそれを返す
  //   2. ページを変換し、ライブ部分に到達したか（reachedLive）を判定
  //   3. older 境界: さらに古い記録があれば loadable、無ければ end
  //      newer 境界: ライブに到達していれば live、続きがあれば cursor で loadable、無ければ end
  //   4. 1 ページで予算を超えるなら PageTooLarge。記録が重なる既存アンカー型レンジは置き換える
  //   5. 選択状態にして追い出しを実行
  private admitAnchorPage(
    ordinal: number,
    turnId: string,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    targetRecordId?: string,
  ): AdmittedHistoricalTarget {
    assertContinuationCursor(response);
    if (response.targetRecordId !== turnId) {
      throw new Error(
        'Anchored transcript response did not contain its target',
      );
    }
    const cached = this.findTurn(turnId);
    if (
      cached &&
      (!targetRecordId ||
        this.snapshot.pages.get(cached.pageId)?.recordIds.has(targetRecordId))
    )
      return cached;

    // Exact-message navigation may need pages after a live user turn. Keep
    // that turn as the historical anchor while searching for its record.
    // 特定メッセージへの正確なナビゲーションでは、ライブのユーザーターンより後のページが必要になる
    // ことがある。その記録を探す間、そのターンを履歴側のアンカーとして保持する（既知 ID から除外する）。
    const knownRecordIds = targetRecordId
      ? new Set([...this.liveRecordIds].filter((id) => id !== turnId))
      : this.liveRecordIds;
    const materialized = this.materializePage(
      snapshot,
      response.events,
      knownRecordIds,
    );
    const reachedLive = [...materialized.encounteredRecordIds].some(
      (recordId) => this.liveRecordIds.has(recordId),
    );
    const filteredBlocks = filterOverlappingBlocks(
      materialized.page.blocks,
      knownRecordIds,
    );
    const filteredPage =
      filteredBlocks.length === materialized.page.blocks.length
        ? materialized.page
        : this.pageFromBlocks(materialized.page.id, snapshot, filteredBlocks);
    const page = this.fitPageWithinBudget(
      this.withNewerRequest(filteredPage, forwardRequest(response)),
    );
    const blockId =
      page.turnBlockById.get(turnId) ??
      (targetRecordId
        ? page.blocks.find((block) =>
            block.sourceRecordIds?.includes(targetRecordId),
          )?.id
        : undefined);
    if (!blockId) {
      throw new Error('Anchored transcript target could not be materialized');
    }

    const rangeId = `history-range-${this.nextRangeId++}`;
    const older: TranscriptBoundary =
      response.hasOlder && page.firstRecordId
        ? {
            kind: 'loadable',
            request: {
              kind: 'older',
              beforeRecordId: page.firstRecordId,
              snapshot,
            },
          }
        : { kind: 'end' };
    const newer: TranscriptBoundary =
      reachedLive && (!targetRecordId || !response.hasMore)
        ? { kind: 'live' }
        : response.hasMore && response.nextCursor
          ? {
              kind: 'loadable',
              request: { kind: 'cursor', cursor: response.nextCursor },
            }
          : { kind: 'end' };
    const range: HistoricalTranscriptRange = Object.freeze({
      id: rangeId,
      anchorOrdinal: ordinal,
      anchorTurnId: turnId,
      pageIds: Object.freeze([page.id]),
      older,
      newer,
    });
    if (
      this.measureRetainedBytes(new Map([[page.id, page]]), [range]) >
      this.options.maxRetainedBytes
    ) {
      throw new HistoricalTranscriptPageTooLargeError();
    }
    const pages = new Map(this.snapshot.pages);
    let retainedRanges = [...this.snapshot.ranges];
    for (const cachedRange of this.snapshot.ranges) {
      if (!('anchorTurnId' in cachedRange)) continue;
      if (
        !cachedRange.pageIds.some((pageId) =>
          [...(pages.get(pageId)?.recordIds ?? [])].some((recordId) =>
            page.recordIds.has(recordId),
          ),
        )
      ) {
        continue;
      }
      // A cursor after this anchor cannot recover records deduplicated into
      // another range. Replace overlapping ranges instead of creating a gap.
      // このアンカーより後のカーソルでは、別のレンジに重複排除された記録を取り戻せない。
      // ギャップを作るのではなく、重なっているレンジを置き換える。
      if (
        cachedRange.pageIds.some((id) =>
          [...this.viewportPins.values()].includes(id),
        )
      ) {
        throw new HistoricalTranscriptWindowFullError();
      }
      retainedRanges = this.restoreCachedBoundaries(
        retainedRanges.filter((item) => item.id !== cachedRange.id),
        cachedRange.id,
      );
      for (const pageId of cachedRange.pageIds) pages.delete(pageId);
      this.rangeAccess.delete(cachedRange.id);
      this.cachedBoundaryRequests.delete(
        this.boundaryKey(cachedRange.id, 'older'),
      );
      this.cachedBoundaryRequests.delete(
        this.boundaryKey(cachedRange.id, 'newer'),
      );
    }
    pages.set(page.id, page);
    const ranges = Object.freeze([...retainedRanges, range]);
    this.snapshot = Object.freeze({
      pages,
      ranges,
      retainedBytes: this.measureRetainedBytes(pages, ranges),
    });
    this.select(rangeId, page.id);
    this.evict(rangeId, page.id);
    return { rangeId, pageId: page.id, blockId };
  }

  // 【補足】レンジの片側の境界の読み込みを開始する。loadable / 再試行可能な error のときだけ
  // loading に変えて要求を返す（呼び出し側はこの要求でデーモンにページを取りに行く）。それ以外は undefined。
  beginBoundaryLoad(
    rangeId: string,
    direction: BoundaryDirection,
  ): FrozenTranscriptBoundaryRequest | undefined {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    const boundary = range?.[direction];
    if (!range || (boundary?.kind === 'error' && !boundary.retryable)) {
      return undefined;
    }
    if (boundary?.kind !== 'loadable' && boundary?.kind !== 'error') {
      return undefined;
    }
    const request = boundary.request;
    this.replaceRange(rangeId, {
      ...range,
      [direction]: { kind: 'loading', request },
    });
    return request;
  }

  // 【補足】ライブ接続（newer='live'）だったレンジの newer 側を、ライブ端との間のギャップ読み込み可能な状態に戻す。
  // turn-navigation-store.ts が newer 方向の読み込み時、ライブ端の記録 ID がレンジ作成時から変わって
  // レンジとライブの間に隙間ができていると判断した場合に呼び、直後にその newer 境界を読み込む。
  // 各ページの newerRequest もギャップ要求に付け替え、予算を超えるなら WindowFull を投げる。
  reopenLiveBoundary(
    rangeId: string,
    beforeRecordId: string,
    snapshot: string,
  ): void {
    const range = this.snapshot.ranges.find((range) => range.id === rangeId);
    if (!range || range.newer.kind !== 'live') return;
    const edge = this.snapshot.pages.get(range.pageIds.at(-1)!);
    if (!edge?.lastRecordId)
      throw new Error('Historical page has no retained edge');
    const nextRange: HistoricalViewportRange = {
      ...range,
      ...('beforeRecordId' in range ? { beforeRecordId, snapshot } : {}),
      newer: {
        kind: 'loadable',
        request: {
          kind: 'gap',
          beforeAnchor: true,
          anchorRecordId: beforeRecordId,
          afterRecordId: edge.lastRecordId,
          snapshot,
        },
      },
    };
    const pages = new Map(this.snapshot.pages);
    for (const id of range.pageIds) {
      const page = pages.get(id)!;
      if (!page.lastRecordId) continue;
      const { newerRequest, ...rest } = page;
      pages.set(
        id,
        this.withNewerRequest(
          {
            ...rest,
            retainedBytes: page.retainedBytes - requestBytes(newerRequest),
          },
          {
            kind: 'gap',
            beforeAnchor: true,
            anchorRecordId: beforeRecordId,
            afterRecordId: page.lastRecordId,
            snapshot,
          },
        ),
      );
    }
    const ranges = this.snapshot.ranges.map((range) =>
      range.id === rangeId ? Object.freeze(nextRange) : range,
    );
    const retainedBytes = this.measureRetainedBytes(pages, ranges);
    if (retainedBytes > this.options.maxRetainedBytes)
      throw new HistoricalTranscriptWindowFullError();
    this.snapshot = Object.freeze({
      pages,
      ranges: Object.freeze(ranges),
      retainedBytes,
    });
  }

  // 【補足】読み込み失敗を記録する（loading → error）。
  failBoundaryLoad(
    rangeId: string,
    direction: BoundaryDirection,
    request: FrozenTranscriptBoundaryRequest,
    retryable: boolean,
  ): void {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    if (!range || range[direction].kind !== 'loading') return;
    this.replaceRange(rangeId, {
      ...range,
      [direction]: { kind: 'error', request, retryable },
    });
  }

  // 【補足】読み込みのキャンセル（loading → loadable）。要求オブジェクトが一致するときだけ戻す
  // （別の新しい読み込みを誤って取り消さないため）。
  cancelBoundaryLoad(
    rangeId: string,
    direction: BoundaryDirection,
    request: FrozenTranscriptBoundaryRequest,
  ): void {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    const boundary = range?.[direction];
    if (range && boundary?.kind === 'loading' && boundary.request === request) {
      this.replaceRange(rangeId, {
        ...range,
        [direction]: { kind: 'loadable', request },
      });
    }
  }

  // 【補足】境界の読み込み結果（older / newer 方向のページ）をレンジに取り込む公開メソッド。
  // 実処理は admitBoundaryPage。例外時は状態を復元して再スローする。
  admitBoundary(
    rangeId: string,
    direction: BoundaryDirection,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    recovery?: TranscriptGapResolution,
  ): void {
    const previousSnapshot = this.snapshot;
    const previousCachedBoundaryRequests = new Map(this.cachedBoundaryRequests);
    const previousRangeAccess = new Map(this.rangeAccess);
    try {
      this.admitBoundaryPage(rangeId, direction, snapshot, response, recovery);
    } catch (error) {
      this.snapshot = previousSnapshot;
      this.cachedBoundaryRequests.clear();
      for (const [key, request] of previousCachedBoundaryRequests) {
        this.cachedBoundaryRequests.set(key, request);
      }
      this.rangeAccess.clear();
      for (const [key, access] of previousRangeAccess) {
        this.rangeAccess.set(key, access);
      }
      throw error;
    }
  }

  // 【補足】admitBoundary の本体。主な判定:
  //   - 既知の記録（同種レンジの全記録＋ライブ＋recovery の除外分）と重複するブロックは捨てる
  //   - newer 方向でライブに到達 → 境界を live にする
  //   - 読み込んだ範囲が別のキャッシュ済みレンジの端と重なる → 境界を cached（そのレンジに接続）にする
  //   - 逐次型（またはアンカー手前のギャップ）で、アンカー側から到達した → 終端（sequentialTerminal）として live
  //   - ブロックが 0 件なら finishBoundaryWithoutPage で境界だけ更新
  //   - それ以外はページを追加（older なら先頭、newer なら末尾）して次の境界を算出
  // 最後に、選択中／ピン留め中のページを残すよう evict で予算内に収める。
  private admitBoundaryPage(
    rangeId: string,
    direction: BoundaryDirection,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    recovery?: TranscriptGapResolution,
  ): void {
    assertContinuationCursor(response);
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    if (!range || range[direction].kind !== 'loading') return;
    const admittedRequest = range[direction].request;
    const knownRecordIds = this.allRecordIds(range);
    for (const recordId of recovery?.excludedRecordIds ?? []) {
      knownRecordIds.add(recordId);
    }
    const materialized = this.materializePage(
      snapshot,
      response.events,
      knownRecordIds,
    );
    const page = materialized.page;
    const reachedLive =
      direction === 'newer' &&
      [...materialized.encounteredRecordIds].some((recordId) =>
        this.liveRecordIds.has(recordId),
      );
    const cachedRangeId = this.findOverlappingRange(
      materialized.encounteredRecordIds,
      rangeId,
      direction,
    );
    const blocks = filterOverlappingBlocks(page.blocks, knownRecordIds);
    const filteredPage =
      blocks.length === page.blocks.length
        ? page
        : this.pageFromBlocks(page.id, snapshot, blocks);
    const sequentialTerminal =
      ('beforeRecordId' in range ||
        (admittedRequest.kind === 'gap' &&
          admittedRequest.beforeAnchor === true)) &&
      recovery?.fromAnchor === true;
    const newerRequest =
      (direction === 'older' || (recovery && !recovery.fromAnchor)) &&
      filteredPage.lastRecordId
        ? {
            kind: 'gap' as const,
            ...(admittedRequest.kind === 'gap' && admittedRequest.beforeAnchor
              ? { beforeAnchor: true as const }
              : {}),
            anchorRecordId:
              admittedRequest.kind === 'gap'
                ? admittedRequest.anchorRecordId
                : 'anchorTurnId' in range
                  ? range.anchorTurnId
                  : range.beforeRecordId,
            afterRecordId: filteredPage.lastRecordId,
            snapshot: 'beforeRecordId' in range ? range.snapshot : snapshot,
          }
        : sequentialTerminal
          ? undefined
          : forwardRequest(response);
    const pageWithRequest = this.withNewerRequest(filteredPage, newerRequest);
    if (pageWithRequest.blocks.length === 0) {
      if (recovery && !recovery.fromAnchor && !reachedLive && !cachedRangeId) {
        throw new Error('Gap recovery did not materialize newer records');
      }
      this.finishBoundaryWithoutPage(
        range,
        direction,
        response,
        reachedLive || sequentialTerminal,
        cachedRangeId,
      );
      const activeRangeId =
        'beforeRecordId' in range ? rangeId : (this.selectedRangeId ?? rangeId);
      const activeRange = this.snapshot.ranges.find(
        (item) => item.id === activeRangeId,
      );
      this.evict(
        activeRangeId,
        (activeRangeId === this.selectedRangeId
          ? this.selectedPageId
          : undefined) ??
          activeRange?.pageIds[0] ??
          range.pageIds[0]!,
        activeRangeId === rangeId
          ? { direction, request: admittedRequest }
          : undefined,
      );
      return;
    }

    const admittedPage = this.fitPageWithinBudget(pageWithRequest);
    const pages = new Map(this.snapshot.pages);
    pages.set(admittedPage.id, admittedPage);
    const pageIds =
      direction === 'older'
        ? [admittedPage.id, ...range.pageIds]
        : [...range.pageIds, admittedPage.id];
    const boundary =
      reachedLive || sequentialTerminal
        ? ({ kind: 'live' } as const)
        : cachedRangeId
          ? this.cachedBoundary(
              rangeId,
              direction,
              cachedRangeId,
              admittedRequest,
            )
          : direction === 'newer'
            ? requestBoundary(newerRequest)
            : this.nextBoundary(direction, snapshot, admittedPage, response);
    const nextRange = Object.freeze({
      ...range,
      pageIds: Object.freeze(pageIds),
      [direction]: boundary,
    });
    const ranges = Object.freeze(
      this.restoreCachedBoundaries(this.snapshot.ranges, rangeId).map((item) =>
        item.id === rangeId ? nextRange : item,
      ),
    );
    this.snapshot = Object.freeze({
      pages,
      ranges,
      retainedBytes: this.measureRetainedBytes(pages, ranges),
    });
    this.touch(rangeId);
    const activeRangeId =
      'beforeRecordId' in range ? rangeId : (this.selectedRangeId ?? rangeId);
    const activeRange = this.snapshot.ranges.find(
      (item) => item.id === activeRangeId,
    );
    this.evict(
      activeRangeId,
      (activeRangeId === this.selectedRangeId
        ? this.selectedPageId
        : undefined) ??
        [...this.viewportPins.values()].find((id) =>
          range.pageIds.includes(id),
        ) ??
        activeRange?.pageIds[0] ??
        range.pageIds[0]!,
      activeRangeId === rangeId
        ? { direction, request: admittedRequest, pageId: admittedPage.id }
        : undefined,
    );
  }

  // 【補足】options.materialize でイベントをブロックに変換し、ページ ID を採番してブロック ID に
  // `${pageId}:` 接頭辞を付ける（ページ間・ライブとの ID 衝突を防ぐ）。親ブロック参照も同様に書き換える。
  private materializePage(
    snapshot: string,
    events: readonly DaemonEvent[],
    excludedRecordIds: ReadonlySet<string>,
  ): {
    page: HistoricalTranscriptPage;
    encounteredRecordIds: ReadonlySet<string>;
  } {
    const result = this.options.materialize(
      events,
      this.nextBlockOrdinal,
      excludedRecordIds,
    );
    this.nextBlockOrdinal = Math.max(
      this.nextBlockOrdinal,
      result.nextBlockOrdinal,
    );
    const pageId = `history-page-${this.nextPageId++}`;
    const page = this.pageFromBlocks(
      pageId,
      snapshot,
      result.blocks.map((block) => ({
        ...block,
        id: `${pageId}:${block.id}`,
        ...(block.kind === 'tool' && block.parentBlockId
          ? { parentBlockId: `${pageId}:${block.parentBlockId}` }
          : {}),
      })),
    );
    return {
      page,
      encounteredRecordIds: new Set(result.encounteredRecordIds),
    };
  }

  // 【補足】ブロック配列からページを組み立て、記録 ID 集合・ターン索引・保持バイト見積りを計算する。
  // 見積りは固定オーバーヘッド＋文字列長×2（JS の文字列は UTF-16 なので 1 文字 2 バイト）＋ブロックごとの推定値。
  private pageFromBlocks(
    id: string,
    snapshot: string,
    blocks: readonly DaemonTranscriptBlock[],
  ): HistoricalTranscriptPage {
    const recordIds = new Set<string>();
    const turnBlockById = new Map<string, string>();
    let retainedBytes = 160 + id.length * 2 + snapshot.length * 2;
    for (const block of blocks) {
      retainedBytes += estimateDaemonTranscriptBlockBytes(block);
      for (const recordId of block.sourceRecordIds ?? []) {
        recordIds.add(recordId);
        if (block.kind === 'user') turnBlockById.set(recordId, block.id);
      }
    }
    retainedBytes += recordIds.size * 48 + turnBlockById.size * 48;
    const orderedIds = [...recordIds];
    return Object.freeze({
      id,
      snapshot,
      blocks: Object.freeze([...blocks]),
      recordIds,
      firstRecordId: orderedIds[0],
      lastRecordId: orderedIds.at(-1),
      retainedBytes,
      turnBlockById,
    });
  }

  /**
   * Return the page when it fits the budget. When it does not, degrade
   * per document before failing per page: retained MCP App HTML is the one
   * payload whose loss renderers absorb via `fallbackText`, and a single
   * 4 MiB App document is estimated at twice its size (UTF-16 code units
   * times two), so two of them would otherwise push a whole page — up to
   * `WEB_SHELL_HISTORY_PAGE_SIZE` records — into a permanent, non-retryable
   * `unavailable`. Only a page with nothing left to degrade fails closed.
   *
   * 日本語
   * ページが予算内に収まればそのまま返す。収まらない場合は、ページ単位で失敗させる前に文書単位で劣化させる。
   * 保持された MCP App の HTML は、失われてもレンダラーが `fallbackText` で吸収できる唯一のペイロードである。
   * また 4 MiB の App 文書 1 つはサイズの 2 倍（UTF-16 コード単位 × 2）と見積もられるため、
   * それが 2 つあるだけで、ページ全体（最大 `WEB_SHELL_HISTORY_PAGE_SIZE` 件の記録）が恒久的かつ
   * 再試行不能な `unavailable` に追いやられてしまう。劣化させるものが何も残っていないページだけが
   * 安全側に失敗（fail closed）する。
   */
  private fitPageWithinBudget(
    page: HistoricalTranscriptPage,
  ): HistoricalTranscriptPage {
    if (page.retainedBytes <= this.options.maxRetainedBytes) return page;
    const blocks = page.blocks.map(dropMcpAppHtml);
    if (blocks.every((block, index) => block === page.blocks[index])) {
      throw new HistoricalTranscriptPageTooLargeError();
    }
    const degraded = this.withNewerRequest(
      this.pageFromBlocks(page.id, page.snapshot, blocks),
      page.newerRequest,
    );
    if (degraded.retainedBytes > this.options.maxRetainedBytes) {
      throw new HistoricalTranscriptPageTooLargeError();
    }
    return degraded;
  }

  // 【補足】ページに newerRequest を付け、その分の保持バイトを加算した新しいページを返す。
  private withNewerRequest(
    page: HistoricalTranscriptPage,
    newerRequest: FrozenTranscriptBoundaryRequest | undefined,
  ): HistoricalTranscriptPage {
    return Object.freeze({
      ...page,
      ...(newerRequest ? { newerRequest } : {}),
      retainedBytes: page.retainedBytes + requestBytes(newerRequest),
    });
  }

  // 【補足】取り込んだページと応答から、その方向の次の境界を決める。
  // older: 続きがあれば最古の記録 ID より前を要求（記録 ID が無ければカーソル）、無ければ end。
  // newer: 続きとカーソルがあれば cursor 要求、無ければ end。
  private nextBoundary(
    direction: BoundaryDirection,
    snapshot: string,
    page: HistoricalTranscriptPage,
    response: DaemonSessionTranscriptPage,
  ): TranscriptBoundary {
    assertContinuationCursor(response);
    if (direction === 'older') {
      if (!response.hasMore) return { kind: 'end' };
      return page.firstRecordId
        ? {
            kind: 'loadable',
            request: {
              kind: 'older',
              beforeRecordId: page.firstRecordId,
              snapshot,
            },
          }
        : {
            kind: 'loadable',
            request: { kind: 'cursor', cursor: response.nextCursor },
          };
    }
    return response.hasMore && response.nextCursor
      ? {
          kind: 'loadable',
          request: { kind: 'cursor', cursor: response.nextCursor },
        }
      : { kind: 'end' };
  }

  // 【補足】新しいブロックが 0 件だった読み込みの後始末。境界を live / cached / loadable(cursor) / end のいずれかにする。
  private finishBoundaryWithoutPage(
    range: HistoricalViewportRange,
    direction: BoundaryDirection,
    response: DaemonSessionTranscriptPage,
    reachedLive: boolean,
    cachedRangeId: string | undefined,
  ): void {
    assertContinuationCursor(response);
    const current = range[direction];
    if (current.kind !== 'loading') return;
    const terminal: TranscriptBoundary = reachedLive
      ? { kind: 'live' }
      : cachedRangeId
        ? this.cachedBoundary(
            range.id,
            direction,
            cachedRangeId,
            current.request,
          )
        : response.hasMore
          ? {
              kind: 'loadable',
              request: { kind: 'cursor', cursor: response.nextCursor },
            }
          : { kind: 'end' };
    this.replaceRange(range.id, { ...range, [direction]: terminal });
  }

  // 【補足】ライブの記録 ID と、origin と同じ種類（アンカー型同士／逐次型同士）の全レンジの記録 ID を集める。
  private allRecordIds(origin: HistoricalViewportRange): Set<string> {
    const ids = new Set(this.liveRecordIds);
    for (const range of this.snapshot.ranges) {
      if ('anchorTurnId' in range !== 'anchorTurnId' in origin) continue;
      for (const pageId of range.pageIds) {
        const page = this.snapshot.pages.get(pageId)!;
        for (const id of page.recordIds) {
          ids.add(id);
        }
      }
    }
    return ids;
  }

  // 【補足】今回出会った記録列が、同種の別レンジの「こちら側の端」に到達していて、かつ
  // 端から先（older なら端まで、newer なら端以降）の記録がすべてそのレンジに含まれているなら、
  // そのレンジ ID を返す（＝既にキャッシュ済みの範囲に繋がったので、境界を cached にできる）。
  private findOverlappingRange(
    recordIds: ReadonlySet<string>,
    excludedRangeId: string,
    direction: BoundaryDirection,
  ): string | undefined {
    const encountered = [...recordIds];
    const origin = this.snapshot.ranges.find(
      (range) => range.id === excludedRangeId,
    )!;
    for (const range of this.snapshot.ranges) {
      if (range.id === excludedRangeId) continue;
      if ('anchorTurnId' in range !== 'anchorTurnId' in origin) continue;
      const edgePageId =
        direction === 'older' ? range.pageIds.at(-1) : range.pageIds[0];
      const edgePage = edgePageId
        ? this.snapshot.pages.get(edgePageId)
        : undefined;
      const edgeRecordId =
        direction === 'older'
          ? edgePage?.lastRecordId
          : edgePage?.firstRecordId;
      if (!edgeRecordId) continue;
      const edgeIndex = encountered.indexOf(edgeRecordId);
      if (edgeIndex < 0) continue;
      const rangeRecordIds = new Set<string>();
      for (const pageId of range.pageIds) {
        for (const recordId of this.snapshot.pages.get(pageId)?.recordIds ??
          []) {
          rangeRecordIds.add(recordId);
        }
      }
      const overlapBand =
        direction === 'older'
          ? encountered.slice(0, edgeIndex + 1)
          : encountered.slice(edgeIndex);
      if (overlapBand.every((recordId) => rangeRecordIds.has(recordId))) {
        return range.id;
      }
    }
    return undefined;
  }

  // 【補足】境界を cached（別レンジへ接続）にし、元の要求を退避しておく。
  private cachedBoundary(
    rangeId: string,
    direction: BoundaryDirection,
    cachedRangeId: string,
    request: FrozenTranscriptBoundaryRequest,
  ): TranscriptBoundary {
    this.cachedBoundaryRequests.set(
      this.boundaryKey(rangeId, direction),
      request,
    );
    return { kind: 'cached', rangeId: cachedRangeId };
  }

  private boundaryKey(rangeId: string, direction: BoundaryDirection): string {
    return `${rangeId}:${direction}`;
  }

  // 【補足】1 つのレンジを差し替えた新しいスナップショットを作り、アクセス時刻を更新する。
  private replaceRange(rangeId: string, next: HistoricalViewportRange): void {
    const ranges = Object.freeze(
      this.snapshot.ranges.map((range) =>
        range.id === rangeId ? Object.freeze(next) : range,
      ),
    );
    this.snapshot = Object.freeze({
      ...this.snapshot,
      ranges,
      retainedBytes: this.measureRetainedBytes(this.snapshot.pages, ranges),
    });
    this.touch(rangeId);
  }

  private touch(rangeId: string): void {
    this.rangeAccess.set(rangeId, ++this.accessClock);
  }

  // 【補足】予算（最大ページ数・最大保持バイト）を超えている間、追い出しを繰り返す。
  //   1. まず、アクティブでも選択中でもピン留め中でもないレンジを、最終アクセスが古い順（LRU）に丸ごと削除
  //   2. 削除できるレンジが無ければ、アクティブレンジの端のページを 1 枚ずつ削る。
  //      今読み込んだ方向の反対側の端を優先し、対象・選択中・ピン留め中・今取り込んだページは削らない
  //   3. 削ったら、その側の境界を loadable に戻す（先頭を削った→older を再要求可能に、
  //      末尾を削った→新しい末尾ページの newerRequest で newer を再要求可能に）
  //   4. それでも収まらなければ HistoricalTranscriptWindowFullError（取り込み中の境界は loading に戻して投げる）
  private evict(
    activeRangeId: string,
    targetPageId: string,
    admittedBoundary?: {
      direction: BoundaryDirection;
      request: FrozenTranscriptBoundaryRequest;
      pageId?: string;
    },
  ): void {
    const pages = new Map(this.snapshot.pages);
    let ranges = [...this.snapshot.ranges];
    const overBudget = () =>
      pages.size > this.options.maxPages ||
      this.measureRetainedBytes(pages, ranges) > this.options.maxRetainedBytes;

    while (overBudget()) {
      const inactive = ranges
        .filter(
          (range) =>
            range.id !== activeRangeId &&
            range.id !== this.selectedRangeId &&
            !range.pageIds.some((id) =>
              [...this.viewportPins.values()].includes(id),
            ),
        )
        .sort(
          (left, right) =>
            (this.rangeAccess.get(left.id) ?? 0) -
            (this.rangeAccess.get(right.id) ?? 0),
        )[0];
      if (inactive) {
        ranges = ranges.filter((range) => range.id !== inactive.id);
        ranges = this.restoreCachedBoundaries(ranges, inactive.id);
        for (const pageId of inactive.pageIds) {
          pages.delete(pageId);
        }
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(inactive.id, 'older'),
        );
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(inactive.id, 'newer'),
        );
        this.rangeAccess.delete(inactive.id);
        continue;
      }
      const active = ranges.find((range) => range.id === activeRangeId);
      if (!active || active.pageIds.length <= 1) {
        if (active && admittedBoundary) {
          this.cachedBoundaryRequests.delete(
            this.boundaryKey(active.id, admittedBoundary.direction),
          );
          ranges = ranges.map((range) =>
            range.id === active.id
              ? Object.freeze({
                  ...range,
                  [admittedBoundary.direction]: {
                    kind: 'loading' as const,
                    request: admittedBoundary.request,
                  },
                })
              : range,
          );
          this.snapshot = Object.freeze({
            pages,
            ranges: Object.freeze(ranges),
            retainedBytes: this.measureRetainedBytes(pages, ranges),
          });
          throw new HistoricalTranscriptWindowFullError();
        }
        if (overBudget()) throw new HistoricalTranscriptWindowFullError();
        break;
      }
      const edges =
        admittedBoundary?.direction === 'older'
          ? [active.pageIds.at(-1), active.pageIds[0]]
          : [active.pageIds[0], active.pageIds.at(-1)];
      const removable = edges.find(
        (pageId) =>
          pageId !== targetPageId &&
          pageId !== this.selectedPageId &&
          pageId !== admittedBoundary?.pageId &&
          ![...this.viewportPins.values()].includes(pageId!),
      );
      if (!removable) throw new HistoricalTranscriptWindowFullError();
      const removedFirst = removable === active.pageIds[0];
      pages.delete(removable);
      const pageIds = active.pageIds.filter((pageId) => pageId !== removable);
      const firstPage = pageIds[0] ? pages.get(pageIds[0]) : undefined;
      const lastPage = pages.get(pageIds.at(-1)!);
      if (!removedFirst && !lastPage?.newerRequest) {
        throw new HistoricalTranscriptWindowFullError();
      }
      if (removedFirst) {
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(active.id, 'older'),
        );
      } else {
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(active.id, 'newer'),
        );
      }
      ranges = this.restoreCachedBoundaries(ranges, active.id);
      ranges = ranges.map((range) =>
        range.id === active.id
          ? Object.freeze({
              ...range,
              pageIds: Object.freeze(pageIds),
              ...(removedFirst && firstPage?.firstRecordId
                ? {
                    older: {
                      kind: 'loadable' as const,
                      request: {
                        kind: 'older' as const,
                        beforeRecordId: firstPage.firstRecordId,
                        snapshot: firstPage.snapshot,
                      },
                    },
                  }
                : removedFirst && admittedBoundary?.direction === 'older'
                  ? {
                      older: {
                        kind: 'loadable' as const,
                        request: admittedBoundary.request,
                      },
                    }
                  : !removedFirst
                    ? {
                        newer: requestBoundary(lastPage?.newerRequest),
                      }
                    : {}),
            })
          : range,
      );
    }
    this.snapshot = Object.freeze({
      pages,
      ranges: Object.freeze(ranges),
      retainedBytes: this.measureRetainedBytes(pages, ranges),
    });
  }

  // 【補足】ページ・レンジ・境界の保持バイトを合計した見積りを返す（実測ではなく概算）。
  private measureRetainedBytes(
    pages: ReadonlyMap<string, HistoricalTranscriptPage>,
    ranges: readonly HistoricalViewportRange[],
  ): number {
    let bytes = 128;
    for (const page of pages.values()) bytes += page.retainedBytes;
    for (const range of ranges) {
      bytes +=
        128 +
        range.id.length * 2 +
        ('anchorTurnId' in range
          ? range.anchorTurnId.length
          : range.beforeRecordId.length + range.snapshot.length) *
          2 +
        range.pageIds.length * 24;
      bytes += this.measureBoundaryBytes(range.id, 'older', range.older);
      bytes += this.measureBoundaryBytes(range.id, 'newer', range.newer);
    }
    return bytes;
  }

  private measureBoundaryBytes(
    rangeId: string,
    direction: BoundaryDirection,
    boundary: TranscriptBoundary,
  ): number {
    if (boundary.kind === 'end' || boundary.kind === 'live') return 24;
    if (boundary.kind === 'cached') {
      const request = this.cachedBoundaryRequests.get(
        this.boundaryKey(rangeId, direction),
      );
      return 48 + boundary.rangeId.length * 2 + requestBytes(request);
    }
    return 48 + requestBytes(boundary.request);
  }

  // 【補足】削除されるレンジ（removedRangeId）に cached で接続していた他レンジの境界を、
  // 退避しておいた要求で loadable に戻す。退避が無ければ不整合として例外。
  private restoreCachedBoundaries(
    ranges: readonly HistoricalViewportRange[],
    removedRangeId: string,
  ): HistoricalViewportRange[] {
    return ranges.map((range) => {
      const older = this.restoreCachedBoundary(range, 'older', removedRangeId);
      const newer = this.restoreCachedBoundary(range, 'newer', removedRangeId);
      return older === range.older && newer === range.newer
        ? range
        : Object.freeze({ ...range, older, newer });
    });
  }

  private restoreCachedBoundary(
    range: HistoricalViewportRange,
    direction: BoundaryDirection,
    removedRangeId: string,
  ): TranscriptBoundary {
    const boundary = range[direction];
    if (boundary.kind !== 'cached' || boundary.rangeId !== removedRangeId) {
      return boundary;
    }
    const key = this.boundaryKey(range.id, direction);
    const request = this.cachedBoundaryRequests.get(key);
    this.cachedBoundaryRequests.delete(key);
    if (!request) {
      throw new Error('Cached transcript boundary lost its request');
    }
    return { kind: 'loadable', request };
  }
}

// 【補足】既知の記録 ID を 1 つでも含むブロックを除く（同じ内容を 2 回表示しないため）。
function filterOverlappingBlocks(
  blocks: readonly DaemonTranscriptBlock[],
  knownRecordIds: ReadonlySet<string>,
): DaemonTranscriptBlock[] {
  return blocks.filter(
    (block) =>
      !block.sourceRecordIds?.some((recordId) => knownRecordIds.has(recordId)),
  );
}

// 【補足】境界要求 1 件の保持バイト見積り。
function requestBytes(
  request: FrozenTranscriptBoundaryRequest | undefined,
): number {
  if (!request) return 0;
  if (request.kind === 'gap') {
    return (
      80 +
      (request.beforeAnchor ? 16 : 0) +
      2 *
        (request.anchorRecordId.length +
          request.afterRecordId.length +
          request.snapshot.length)
    );
  }
  return request.kind === 'older'
    ? 64 + request.beforeRecordId.length * 2 + request.snapshot.length * 2
    : 48 + request.cursor.length * 2;
}

// 【補足】応答に続きがあれば、その続きを読むための cursor 要求を作る。
function forwardRequest(
  response: DaemonSessionTranscriptPage,
): FrozenTranscriptBoundaryRequest | undefined {
  return response.hasMore && response.nextCursor
    ? { kind: 'cursor', cursor: response.nextCursor }
    : undefined;
}

function requestBoundary(
  request: FrozenTranscriptBoundaryRequest | undefined,
): TranscriptBoundary {
  return request ? { kind: 'loadable', request } : { kind: 'end' };
}

function releaseBoundary(boundary: TranscriptBoundary): TranscriptBoundary {
  return boundary.kind === 'loading'
    ? { kind: 'loadable', request: boundary.request }
    : boundary;
}

// 【補足】アサーション関数（`asserts response is ...`）。hasMore=true なのに nextCursor が無い応答を
// 例外で弾く。呼び出し後は TypeScript が「hasMore=true なら nextCursor は string」と型を絞り込む。
function assertContinuationCursor(
  response: DaemonSessionTranscriptPage,
): asserts response is DaemonSessionTranscriptPage &
  ({ hasMore: false } | { hasMore: true; nextCursor: string }) {
  if (response.hasMore && !response.nextCursor) {
    throw new Error('Transcript continuation response omitted its cursor');
  }
}
