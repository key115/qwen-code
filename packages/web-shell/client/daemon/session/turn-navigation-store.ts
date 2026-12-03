/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話の「ターン単位ナビゲーション」と「過去履歴の閲覧・検索」を担う
// 外部ストア（React 外で状態を持ち、subscribe/getSnapshot で購読させる、useSyncExternalStore 向けの形）。
// - ターンインデックス（turn index）: daemon の getTurnIndexPage() から、各ターン（ユーザー発言単位）の
//   turnId・序数（ordinal）・ラベルをページ単位で取得し、メモリ予算内（ページ数・推定バイト数）でキャッシュする。
// - ターン位置の解決（locateOrdinal）: 指定ターンがライブウィンドウ（メモリ上の直近会話）にあれば live、
//   無ければ getTranscriptPage() で過去ページを取得し、transcript-page-table.ts のページテーブルに
//   アンカーとして登録して historical として返す。
// - 会話検索（scanConversation）: インデックスとトランスクリプトを先頭から順に読み、一致したメッセージを列挙する。
// - provisional（仮）ターン: 送信したが、まだインデックスに現れていないプロンプトを一時的に表示する。
// - 巨大セッション（413 transcript_too_large 等）では 'legacy' モードへ退避（フォールバック）する。
// 生成元: daemon/session/DaemonSessionProvider.tsx（createDaemonTurnNavigationStore）。
// 主な利用者: components/GlobalTurnNavigation.tsx、components/ConversationSearch.tsx、
// components/MessageList.tsx、hooks/useTranscriptViewport.ts。
// 【補足】非同期処理の競合対策として「エポック（世代番号）」を多用する。await の前に sessionEpoch /
// chainEpoch / selectionGeneration などを控えておき、await 後に値が変わっていれば結果を捨てる。
// これにより、セッション切替や巻き戻し（rewind）後に古い応答が状態を壊すのを防いでいる。

import type {
  DaemonEvent,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnIndexEntry,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_HISTORICAL_MAX_BYTES,
  WEB_SHELL_HISTORICAL_MAX_PAGES,
  WEB_SHELL_TURN_INDEX_MAX_BYTES,
  WEB_SHELL_TURN_INDEX_MAX_PAGES,
  WEB_SHELL_TURN_INDEX_PAGE_SIZE,
} from '../../constants/sessions.js';
import { extractHttpStatus } from './httpErrors.js';
import {
  HistoricalTranscriptPageTooLargeError,
  HistoricalTranscriptWindowFullError,
  HistoricalTranscriptPageTable,
  type HistoricalTranscriptPage,
  type HistoricalTranscriptRange,
  type HistoricalViewportRange,
  type MaterializedTranscriptPage,
  type TranscriptGapResolution,
} from './transcript-page-table.js';

// 【補足】ターンインデックスのページがキャッシュ予算（maxIndexPages / maxIndexBytes）に収まらないときの
// 内部エラー。捕捉側（loadOrdinal / handleIndexError）で 'too_large' フォールバックへ切り替える合図になる。
class TurnIndexPageTooLargeError extends Error {
  constructor() {
    super('Turn-index page exceeds the cache budget');
    this.name = 'TurnIndexPageTooLargeError';
  }
}

// 【補足】会話検索の 1 件のヒット。snapshot / revision は検索時点の識別子で、後で位置を解決する
// （locateViewportSearchHit）ときに「検索結果が古くなっていないか」の確認に使う。
// recordId=一致した永続化レコード、turnId/turnOrdinal=それが属するターン、liveBlockId=ライブウィンドウ上の
// 対応ブロック（あれば）、matchStart/matchEnd=snippet 内の一致範囲。
export interface ConversationSearchHit {
  sessionId: string;
  snapshot: string;
  revision: number;
  recordId: string;
  liveBlockId?: string;
  turnId: string;
  turnOrdinal: number;
  role: 'user' | 'assistant';
  snippet: string;
  matchStart: number;
  matchEnd: number;
}

// 【補足】検索結果全体。complete=最後まで走査できたか、truncated=ヒットが上限（200 件）を超えて省略されたか。
export interface ConversationSearchResult {
  hits: ConversationSearchHit[];
  messageCount: number;
  matchCount: number;
  complete: boolean;
  truncated: boolean;
}

// 【補足】検索オプション。onProgress はページを読むたびに途中結果を通知するコールバック、
// stopAfterMessages は走査するメッセージ数の上限。isCurrent()（継承元）が false になると検索を中止する。
export interface ConversationSearchOptions extends HistoryViewportRequest {
  onProgress?: (result: ConversationSearchResult) => void;
  stopAfterMessages?: number;
}

// 【補足】検索語に一致した位置の前後（前 60 文字・後ろ 140 文字）を切り出してスニペットを作る。
// 検索語は正規表現の特殊文字をエスケープしてから、大文字小文字を区別しない（i）Unicode（u）検索をする。
// 切り詰めた側には「…」を付け、matchStart/matchEnd はスニペット内での一致位置に補正する。
export function createConversationSearchSnippet(text: string, query: string) {
  if (!query) return undefined;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(escaped, 'iu').exec(text);
  if (!match) return undefined;
  const start = Math.max(0, match.index - 60);
  const prefix = start > 0 ? '…' : '';
  const end = Math.min(text.length, match.index + match[0].length + 140);
  return {
    snippet: prefix + text.slice(start, end) + (end < text.length ? '…' : ''),
    matchStart: prefix.length + match.index - start,
    matchEnd: prefix.length + match.index - start + match[0].length,
  };
}

// 【補足】キャッシュしたターンインデックスの 1 ページ。[start, end) の序数範囲のターンを持ち、
// snapshot はそのページを取得した時点の daemon 側スナップショット ID（同じスナップショットで続きを取得する）。
export interface DaemonTurnIndexPage {
  start: number;
  end: number;
  snapshot: string;
  turns: readonly DaemonSessionTurnIndexEntry[];
  retainedBytes: number;
}

// 【補足】送信・受理済みだが、まだ daemon のターンインデックスに載っていない「仮のターン」。
// インデックスに同じ promptId が現れたら reconcileProvisionals() で取り除かれる。
export interface DaemonProvisionalTurn {
  provisionalId: string;
  promptId: string;
  label: string;
  blockId?: string;
}

// 【補足】ターンが画面上のどこにあるか。view='live' ならライブウィンドウ内の blockId、
// 'historical' ならページテーブル内のレンジ（rangeId）とページ（pageId）上の blockId。
export interface DaemonTurnLocation {
  turnId: string;
  blockId: string;
  view: 'live' | 'historical';
  rangeId?: string;
  pageId?: string;
}

// 【補足】ユーザーが選択（ジャンプ）したターンの状態。loading=位置解決中、ready=解決済み、unavailable=失敗。
export interface DaemonSelectedTurnState {
  ordinal: number;
  turnId?: string;
  status: 'loading' | 'ready' | 'unavailable';
  location?: DaemonTurnLocation;
}

// 【補足】ナビゲーションのエラー。operation は失敗した処理（index=インデックス取得、locate=位置解決、
// older/newer=前後ページの追加読み込み）。retryable なら retry() で再試行できる。
export interface DaemonTurnNavigationError {
  operation: 'index' | 'locate' | 'older' | 'newer';
  message: string;
  retryable: boolean;
  rangeId?: string;
  ordinal?: number;
}

// 【補足】UI に公開する不変（immutable）スナップショット。publish() のたびに Object.freeze した新しい
// オブジェクトに差し替えるので、参照比較で変更を検知できる。
// mode: legacy=ターンナビ非対応/退避中、loading=初回取得中、ready=利用可能、degraded=初回取得に失敗。
// effectiveTurnCount = totalTurns（インデックス上の件数）+ provisional ターン数。
export interface DaemonTurnNavigationSnapshot {
  sessionId?: string;
  mode: 'legacy' | 'loading' | 'ready' | 'degraded';
  fallbackReason?: 'unsupported' | 'too_large' | 'initial_error';
  totalTurns: number;
  effectiveTurnCount: number;
  indexPages: ReadonlyMap<number, DaemonTurnIndexPage>;
  provisionalTurns: readonly DaemonProvisionalTurn[];
  historicalPages: ReadonlyMap<string, HistoricalTranscriptPage>;
  historicalRanges: readonly HistoricalTranscriptRange[];
  locations: ReadonlyMap<string, DaemonTurnLocation>;
  selected?: DaemonSelectedTurnState;
  error?: DaemonTurnNavigationError;
}

// 【補足】ストアが daemon と通信するための最小インターフェース（DaemonSessionProvider が実際の
// セッションクライアントを包んで渡す）。owner はクライアントの同一性判定用オブジェクトで、
// 再接続などで owner が変わると進行中の要求は無効として扱われる（isCurrentClient）。
// materializeTranscriptEvents は daemon イベント列を表示用ブロックに変換する。
export interface DaemonTurnNavigationClient {
  owner: object;
  getTurnIndexPage(
    options: DaemonSessionTurnIndexPageOptions,
  ): Promise<DaemonSessionTurnIndexPage>;
  getTranscriptPage(
    options: DaemonSessionTranscriptPageOptions,
  ): Promise<DaemonSessionTranscriptPage>;
  materializeTranscriptEvents(
    events: readonly DaemonEvent[],
    nextBlockOrdinal: number,
    excludedRecordIds: ReadonlySet<string>,
  ): MaterializedTranscriptPage;
}

export interface DaemonTurnNavigationSession {
  sessionId?: string;
  supported: boolean;
  client?: DaemonTurnNavigationClient;
}

export interface DaemonPromptAdmission {
  promptId: string;
  label: string;
  blockId?: string;
}

// 【補足】ターンナビゲーションの基本 API。
// - configure: 現在のセッション/クライアントを設定（Provider が接続状態の変化ごとに呼ぶ）
// - observeLiveBlocks: ライブウィンドウのブロック列を渡し、ターン → ブロックの対応表を更新
// - recordPromptAdmitted / recordPromptRemoved: プロンプトの受理・取り消しを provisional ターンに反映
// - handleSessionEvent: rewind やターン完了などのイベントでインデックスを更新
// - loadOrdinal / locateOrdinal: 序数でインデックスを取得 / 表示位置を解決
// - loadOlder / loadNewer / retry: 過去ページの前後読み込みと再試行
export interface DaemonTurnNavigationStore {
  getSnapshot(): DaemonTurnNavigationSnapshot;
  subscribe(listener: () => void): () => void;
  configure(session: DaemonTurnNavigationSession): void;
  observeLiveBlocks(blocks: readonly DaemonTranscriptBlock[]): void;
  recordPromptAdmitted(admission: DaemonPromptAdmission): void;
  recordPromptRemoved(promptId: string): void;
  handleSessionEvent(type: string): void;
  loadOrdinal(ordinal: number): Promise<void>;
  locateOrdinal(ordinal: number): Promise<DaemonTurnLocation>;
  refreshHead(): Promise<void>;
  loadOlder(rangeId: string): Promise<void>;
  loadNewer(rangeId: string): Promise<void>;
  retry(): Promise<void>;
}

// 【補足】履歴ビューポート（hooks/useTranscriptViewport.ts）向けのスナップショット。ページテーブルの
// 全ページ・全レンジ（アンカー型と逐次型の両方）を含む。revision はクライアント所有者の変更や
// チェーンのリセットで増え、検索結果などが古くなったかの判定に使う。
export interface DaemonHistoryViewportSnapshot {
  sessionId?: string;
  revision: number;
  connected: boolean;
  pages: ReadonlyMap<string, HistoricalTranscriptPage>;
  ranges: readonly HistoricalViewportRange[];
}

// 【補足】要求がまだ有効か（ユーザーが別の操作をしていないか）を呼び出し側が答えるコールバック。
// 非同期処理の各 await の後で確認し、false なら結果を捨てる。
export interface HistoryViewportRequest {
  isCurrent(): boolean;
}

// 【補足】DaemonTurnNavigationStore に、会話検索と履歴ビューポート操作を加えた拡張インターフェース。
// createDaemonTurnNavigationStore() は実際にはこちらを返す。
export interface DaemonHistoryNavigationStore
  extends DaemonTurnNavigationStore {
  scanConversation(
    query: string,
    options: ConversationSearchOptions,
  ): Promise<ConversationSearchResult>;
  resolveMessageRecord(
    recordId: string,
    request: HistoryViewportRequest,
  ): Promise<ConversationSearchHit | undefined>;
  locateViewportSearchHit(
    hit: ConversationSearchHit,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation>;
  locateViewportOrdinal(
    ordinal: number,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation>;
  getViewportSnapshot(): DaemonHistoryViewportSnapshot;
  captureLiveBoundary(): LiveHistoryBoundary;
  hasLiveOverlap(rangeId: string): boolean;
  openBeforeLive(
    beforeRecordId: string,
    request: HistoryViewportRequest,
  ): Promise<string>;
  setViewportAnchor(viewportId: string, pageId?: string): void;
  loadViewportBoundary(
    rangeId: string,
    direction: 'older' | 'newer',
    request: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void>;
}

// 【補足】ストア生成オプション。省略時は constants/sessions.ts の WEB_SHELL_* 定数を使う。
// captureLiveBoundary はライブウィンドウの最古レコード（beforeRecordId）と、そこから永続履歴を
// 遡れるか（reachable）を Provider 側から教えてもらうためのコールバック。
export interface CreateDaemonTurnNavigationStoreOptions {
  captureLiveBoundary?: () => LiveHistoryBoundary;
  indexPageSize?: number;
  maxIndexPages?: number;
  maxIndexBytes?: number;
  maxHistoricalPages?: number;
  maxHistoricalBytes?: number;
}

export interface LiveHistoryBoundary extends HistoryViewportRequest {
  beforeRecordId?: string;
  reachable: boolean;
}

// 【補足】初期（セッション未設定）状態の共有スナップショット。`Map<never, never>` は要素を入れられない
// 空 Map の型で、どの Map 型にも代入できるので空の既定値として使い回せる。
const EMPTY_MAP = new Map<never, never>();
const EMPTY_SNAPSHOT: DaemonTurnNavigationSnapshot = Object.freeze({
  mode: 'legacy',
  fallbackReason: 'unsupported',
  totalTurns: 0,
  effectiveTurnCount: 0,
  indexPages: EMPTY_MAP,
  provisionalTurns: Object.freeze([]),
  historicalPages: EMPTY_MAP,
  historicalRanges: Object.freeze([]),
  locations: EMPTY_MAP,
});

// 【補足】内部用のインデックスページ。accessedAt は LRU（最も長く使われていないものから追い出す）
// 方式の追い出しに使う論理時刻。公開時は publicIndexPage() で取り除く。
interface InternalIndexPage extends DaemonTurnIndexPage {
  accessedAt: number;
}

// 【補足】ストア本体のファクトリ関数。クラスではなくクロージャで状態（let 変数群）を閉じ込め、
// 最後に公開メソッドをまとめたオブジェクトを返す（Java ならフィールドを private にしたクラスに相当）。
export function createDaemonTurnNavigationStore(
  options: CreateDaemonTurnNavigationStoreOptions = {},
): DaemonHistoryNavigationStore {
  const indexPageSize = options.indexPageSize ?? WEB_SHELL_TURN_INDEX_PAGE_SIZE;
  const maxIndexPages = options.maxIndexPages ?? WEB_SHELL_TURN_INDEX_MAX_PAGES;
  const maxIndexBytes = options.maxIndexBytes ?? WEB_SHELL_TURN_INDEX_MAX_BYTES;
  // 【補足】内部状態の主なもの:
  // - sessionEpoch: セッション切替・クライアント切断/交代で増える世代番号
  // - chainEpoch: インデックスの連続性（チェーン）が壊れた（rewind 等）ときに増える世代番号
  // - selectionGeneration: ターン選択のたびに増え、古い選択要求の結果を捨てるのに使う
  // - pages: 序数の開始位置 → インデックスページ
  // - liveLocations: ライブブロックの sourceRecordIds から作った turnId → 位置
  // - livePromptAliases: promptId 経由で対応付けた turnId → ライブ位置（記録 ID がまだ無いブロック用）
  // - headRequest / headDirty: 最新インデックス取得の多重実行防止と「実行中に再取得要求が来た」印
  // - tooLarge: 巨大セッションと判定され legacy へ退避したか
  // - pageTable: 過去トランスクリプトページのキャッシュ（transcript-page-table.ts）
  const listeners = new Set<() => void>();
  let snapshot = EMPTY_SNAPSHOT;
  let sessionId: string | undefined;
  let client: DaemonTurnNavigationClient | undefined;
  let clientOwner: object | undefined;
  let clientWasConnected = false;
  let sessionEpoch = 0;
  let chainEpoch = 0;
  let selectionGeneration = 0;
  let accessClock = 0;
  let pages = new Map<number, InternalIndexPage>();
  let provisionals: DaemonProvisionalTurn[] = [];
  const removedPromptIds = new Set<string>();
  let liveLocations = new Map<string, DaemonTurnLocation>();
  let livePromptAliases = new Map<string, DaemonTurnLocation>();
  let liveRecordIds = new Set<string>();
  let liveBlockIdByPromptId = new Map<string, string>();
  let lastLiveBlocks: readonly DaemonTranscriptBlock[] | undefined;
  const boundaryLoads = new Map<string, Promise<void>>();
  let headRequest: Promise<void> | undefined;
  let headReadGeneration = 0;
  let ownerRevision = 0;
  let headDirty = false;
  let headRetryPending = false;
  let tooLarge = false;
  let pageTable = createPageTable();
  let viewportSnapshot: DaemonHistoryViewportSnapshot = Object.freeze({
    revision: 0,
    connected: false,
    pages: EMPTY_MAP,
    ranges: Object.freeze([]),
  });

  // 【補足】過去ページのキャッシュを生成する。materialize は「その時点の」client を使うクロージャで、
  // クライアントが無い（切断中）ときに呼ばれたら例外にする。
  function createPageTable(): HistoricalTranscriptPageTable {
    return new HistoricalTranscriptPageTable({
      maxPages: options.maxHistoricalPages ?? WEB_SHELL_HISTORICAL_MAX_PAGES,
      maxRetainedBytes:
        options.maxHistoricalBytes ?? WEB_SHELL_HISTORICAL_MAX_BYTES,
      materialize(events, nextBlockOrdinal, excludedRecordIds) {
        if (!client)
          throw new Error('Session navigation client is unavailable');
        return client.materializeTranscriptEvents(
          events,
          nextBlockOrdinal,
          excludedRecordIds,
        );
      },
    });
  }

  function isCurrentClient(candidate: DaemonTurnNavigationClient): boolean {
    return client?.owner === candidate.owner;
  }

  // 【補足】状態を確定して新しいスナップショットを作り、購読者へ通知する（唯一の通知経路）。
  // `Partial<T>` は T の全プロパティを省略可能にした型で、変更したい項目だけを渡せる。手順:
  // 1. 選択が historical でなければページテーブルの選択を解除する。
  // 2. アンカー型レンジ（'anchorTurnId' を持つもの）とそのページだけを旧来の historicalPages として抽出し、
  //    内容が同じなら前回の Map を再利用する（参照を保って不要な再描画を避ける）。
  // 3. 前後読み込みエラーのうち、該当レンジの境界がもう error でないものは消す。
  // 4. インデックスに載っている turnId について、ライブ位置 → プロンプト別名 → 過去ページの順で位置表を作る。
  // 5. snapshot と viewportSnapshot を凍結（freeze）して差し替え、リスナーを呼ぶ。
  function publish(update: Partial<DaemonTurnNavigationSnapshot> = {}): void {
    const selected = 'selected' in update ? update.selected : snapshot.selected;
    if (selected?.location?.view !== 'historical') pageTable.clearSelection();
    const table = pageTable.getSnapshot();
    // 【補足】`(range): range is X => ...` はユーザー定義型ガード（type guard）。filter の結果の型を
    // HistoricalTranscriptRange[] に絞り込める（Java の instanceof＋キャストを型レベルで表す感覚）。
    const legacyRanges = table.ranges.filter(
      (range): range is HistoricalTranscriptRange => 'anchorTurnId' in range,
    );
    const legacyPageIds = new Set(
      legacyRanges.flatMap((range) => range.pageIds),
    );
    const legacyPages = new Map(
      [...table.pages].filter(([id]) => legacyPageIds.has(id)),
    );
    const historicalPages =
      legacyPages.size === snapshot.historicalPages.size &&
      [...legacyPages].every(
        ([id, page]) => snapshot.historicalPages.get(id) === page,
      )
        ? snapshot.historicalPages
        : legacyPages;
    const error = 'error' in update ? update.error : snapshot.error;
    const boundaryOperation =
      error?.operation === 'older' || error?.operation === 'newer'
        ? error.operation
        : undefined;
    const obsoleteBoundaryError =
      boundaryOperation !== undefined &&
      !table.ranges.some(
        (range) =>
          range.id === error?.rangeId &&
          range[boundaryOperation].kind === 'error',
      );
    const indexedTurnIds = new Set(
      [...indexedEntries(pages).values()].map((entry) => entry.turnId),
    );
    const locations = new Map<string, DaemonTurnLocation>();
    for (const [turnId, location] of liveLocations) {
      if (indexedTurnIds.has(turnId)) locations.set(turnId, location);
    }
    for (const [turnId, location] of livePromptAliases) {
      if (indexedTurnIds.has(turnId) && !locations.has(turnId)) {
        locations.set(turnId, location);
      }
    }
    for (const range of legacyRanges) {
      for (const pageId of range.pageIds) {
        const page = table.pages.get(pageId);
        if (!page) continue;
        for (const [turnId, blockId] of page.turnBlockById) {
          if (indexedTurnIds.has(turnId) && !locations.has(turnId)) {
            locations.set(turnId, {
              turnId,
              blockId,
              view: 'historical',
              rangeId: range.id,
              pageId,
            });
          }
        }
      }
    }
    snapshot = Object.freeze({
      ...snapshot,
      ...update,
      error: obsoleteBoundaryError ? undefined : error,
      sessionId,
      indexPages: new Map(
        [...pages.entries()].map(([start, page]) => [
          start,
          publicIndexPage(page),
        ]),
      ),
      provisionalTurns: Object.freeze([...provisionals]),
      effectiveTurnCount:
        (update.totalTurns ?? snapshot.totalTurns) + provisionals.length,
      historicalPages,
      historicalRanges: Object.freeze(legacyRanges),
      locations,
    });
    viewportSnapshot = Object.freeze({
      sessionId,
      revision: ownerRevision + chainEpoch,
      connected: client !== undefined,
      pages: table.pages,
      ranges: table.ranges,
    });
    for (const listener of listeners) listener();
  }

  // 【補足】別セッションへ切り替わったときの全リセット。全世代番号を進め、キャッシュを捨てる
  // （ここでは publish せず、呼び出し側の configure が必要に応じて publish する）。
  function resetForSession(nextSessionId?: string): void {
    sessionId = nextSessionId;
    sessionEpoch += 1;
    chainEpoch += 1;
    selectionGeneration += 1;
    client = undefined;
    clientOwner = undefined;
    clientWasConnected = false;
    pages = new Map();
    provisionals = [];
    removedPromptIds.clear();
    liveLocations = new Map();
    livePromptAliases = new Map();
    liveBlockIdByPromptId = new Map();
    liveRecordIds = new Set();
    lastLiveBlocks = undefined;
    headRequest = undefined;
    headDirty = false;
    headRetryPending = false;
    tooLarge = false;
    pageTable = createPageTable();
    snapshot = Object.freeze({
      ...EMPTY_SNAPSHOT,
      sessionId: nextSessionId,
    });
  }

  // 【補足】同じセッションのまま、インデックスの連続性が失われたとき（rewind・メッセージ削除・
  // 互換性の無い先頭ページ）に、インデックスと過去ページのキャッシュだけを捨てる。
  function resetChain(): void {
    chainEpoch += 1;
    selectionGeneration += 1;
    pages = new Map();
    provisionals = [];
    removedPromptIds.clear();
    livePromptAliases = new Map();
    headRetryPending = false;
    pageTable.reset();
    syncLiveRecordIds();
    snapshot = Object.freeze({
      ...snapshot,
      totalTurns: 0,
      effectiveTurnCount: 0,
      indexPages: new Map(),
      historicalPages: new Map(),
      historicalRanges: Object.freeze([]),
      locations: new Map(),
      selected: undefined,
      error: undefined,
    });
  }

  // 【補足】DaemonSessionProvider から接続状態が変わるたびに呼ばれる。分岐は次の 4 通り:
  // 1. セッション無し / daemon がターンナビ非対応 → 'legacy'（unsupported）にして終了。
  // 2. 巨大セッションとして退避済み（tooLarge）→ クライアントだけ更新し 'legacy'（too_large）のまま。
  // 3. クライアント無し（切断中）→ 進行中の要求を無効化（世代を進める）し、選択とエラーを消す。
  // 4. クライアントあり → 所有者が変わった、または再接続した場合に最新インデックスを取り直す（refreshHead）。
  function configure(next: DaemonTurnNavigationSession): void {
    const sessionChanged = next.sessionId !== sessionId;
    if (sessionChanged) resetForSession(next.sessionId);
    if (!next.sessionId || !next.supported) {
      if (
        !sessionChanged &&
        (client !== undefined ||
          snapshot.mode !== 'legacy' ||
          snapshot.fallbackReason !== 'unsupported')
      ) {
        sessionEpoch += 1;
        chainEpoch += 1;
        selectionGeneration += 1;
        headRequest = undefined;
        headDirty = false;
      }
      client = undefined;
      clientOwner = undefined;
      clientWasConnected = false;
      provisionals = [];
      removedPromptIds.clear();
      livePromptAliases = new Map();
      if (
        snapshot.mode !== 'legacy' ||
        snapshot.fallbackReason !== 'unsupported' ||
        sessionChanged
      ) {
        pages = new Map();
        pageTable.reset();
        pageTable.setLiveRecordIds(liveRecordIds);
        publish({
          mode: 'legacy',
          fallbackReason: 'unsupported',
          totalTurns: 0,
          selected: undefined,
          error: undefined,
        });
      }
      return;
    }
    if (tooLarge) {
      client = next.client;
      clientOwner = next.client?.owner;
      clientWasConnected = next.client !== undefined;
      if (snapshot.fallbackReason !== 'too_large') {
        publish({
          mode: 'legacy',
          fallbackReason: 'too_large',
          totalTurns: 0,
          selected: undefined,
          error: undefined,
        });
      }
      return;
    }
    if (!next.client) {
      const disconnected = client !== undefined;
      let releasedBoundary = false;
      if (client) {
        sessionEpoch += 1;
        selectionGeneration += 1;
        headRequest = undefined;
        headDirty = false;
        releasedBoundary = pageTable.releaseLoadingBoundaries();
      }
      client = undefined;
      clientWasConnected = false;
      if (
        sessionChanged ||
        disconnected ||
        releasedBoundary ||
        snapshot.selected?.status === 'loading'
      ) {
        publish({
          ...(sessionChanged
            ? {
                mode: 'loading' as const,
                fallbackReason: undefined,
                totalTurns: 0,
              }
            : {}),
          selected: undefined,
          error: undefined,
        });
      }
      return;
    }
    const ownerChanged = clientOwner !== next.client.owner;
    if (ownerChanged && clientOwner !== undefined) {
      ownerRevision += 1;
      sessionEpoch += 1;
      selectionGeneration += 1;
      headRequest = undefined;
      headDirty = false;
      if (
        pageTable.releaseLoadingBoundaries() ||
        snapshot.selected?.status === 'loading'
      ) {
        publish({ selected: undefined, error: undefined });
      }
    }
    const shouldRefresh = ownerChanged || !clientWasConnected;
    client = next.client;
    clientOwner = next.client.owner;
    clientWasConnected = true;
    if (shouldRefresh) publish();
    if (!shouldRefresh || snapshot.fallbackReason === 'too_large') return;
    if (pages.size === 0)
      publish({ mode: 'loading', fallbackReason: undefined });
    void refreshHead();
  }

  // 【補足】ライブウィンドウのブロック列が変わるたびに呼ばれ、ターン → ライブ上の位置の対応を作り直す。
  // 1. 各ブロックの sourceRecordIds（永続化レコード ID）を集め、ユーザーブロックは turnId → blockId に登録。
  // 2. promptId → blockId の表から、インデックス済みターンのプロンプト別名（livePromptAliases）を更新。
  // 3. provisional ターンの blockId を、存在するブロックに付け替える。
  // 4. 何も変わっていなければ publish せずに終わる（同一配列参照なら最初に即 return）。
  function observeLiveBlocks(blocks: readonly DaemonTranscriptBlock[]): void {
    if (blocks === lastLiveBlocks) return;
    lastLiveBlocks = blocks;
    const next = new Map<string, DaemonTurnLocation>();
    const blockIds = new Set<string>();
    const blockIdByPromptId = new Map<string, string>();
    const nextLiveRecordIds = new Set<string>();
    for (const block of blocks) {
      for (const recordId of block.sourceRecordIds ?? []) {
        nextLiveRecordIds.add(recordId);
      }
      if (block.kind !== 'user') continue;
      blockIds.add(block.id);
      const promptId = block.promptId ?? block.meta?.['promptId'];
      if (typeof promptId === 'string')
        blockIdByPromptId.set(promptId, block.id);
      for (const turnId of block.sourceRecordIds ?? []) {
        next.set(turnId, { turnId, blockId: block.id, view: 'live' });
      }
    }
    liveRecordIds = nextLiveRecordIds;
    liveBlockIdByPromptId = blockIdByPromptId;
    const nextLivePromptAliases = new Map(
      [...livePromptAliases].filter(
        ([turnId, location]) =>
          !next.has(turnId) && blockIds.has(location.blockId),
      ),
    );
    for (const entry of indexedEntries(pages).values()) {
      const blockId = blockIdByPromptId.get(entry.promptId ?? '');
      if (blockId && !next.has(entry.turnId)) {
        nextLivePromptAliases.set(entry.turnId, {
          turnId: entry.turnId,
          blockId,
          view: 'live',
        });
      }
    }
    const nextProvisionals = provisionals.map((provisional) => {
      const exactBlockId = blockIdByPromptId.get(provisional.promptId);
      const blockId = blockIds.has(provisional.blockId ?? '')
        ? provisional.blockId
        : exactBlockId;
      if (blockId === provisional.blockId) return provisional;
      // 【補足】分割代入（destructuring）と残余（rest）構文で、blockId だけを除いたコピーを作っている。
      const { blockId: _blockId, ...withoutBlockId } = provisional;
      return Object.freeze({
        ...withoutBlockId,
        ...(blockId ? { blockId } : {}),
      });
    });
    const provisionalsChanged = nextProvisionals.some(
      (provisional, index) => provisional !== provisionals[index],
    );
    if (
      !provisionalsChanged &&
      locationsEqual(liveLocations, next) &&
      locationsEqual(livePromptAliases, nextLivePromptAliases)
    ) {
      syncLiveRecordIds();
      return;
    }
    liveLocations = next;
    livePromptAliases = nextLivePromptAliases;
    provisionals = nextProvisionals;
    reconcileProvisionals();
    syncLiveRecordIds();
    publish();
  }

  // 【補足】プロンプトが daemon に受理されたことを記録する。
  // - すでにインデックスに同じ promptId のターンがあれば、ライブ上のブロックへの別名だけ張る。
  // - legacy モード、既に provisional がある、同じブロックに対応するターンがある場合は何もしない。
  // - それ以外は provisional ターンとして追加する。provisional がインデックス 1 ページ分を超えたら
  //   異常に多いとみなして too_large フォールバックへ切り替える。
  function recordPromptAdmitted(admission: DaemonPromptAdmission): void {
    if (removedPromptIds.has(admission.promptId)) return;
    const blockId =
      admission.blockId ?? liveBlockIdByPromptId.get(admission.promptId);
    const entries = [...indexedEntries(pages).values()];
    const promptEntry = entries.find(
      (entry) => entry.promptId === admission.promptId,
    );
    if (promptEntry) {
      if (
        blockId &&
        !liveLocations.has(promptEntry.turnId) &&
        livePromptAliases.get(promptEntry.turnId)?.blockId !== blockId
      ) {
        livePromptAliases.set(promptEntry.turnId, {
          turnId: promptEntry.turnId,
          blockId,
          view: 'live',
        });
        syncLiveRecordIds();
        publish();
      }
      return;
    }
    if (
      snapshot.mode === 'legacy' ||
      provisionals.some((turn) => turn.promptId === admission.promptId) ||
      entries.some(
        (entry) =>
          blockId !== undefined &&
          findLiveLocation(entry.turnId)?.blockId === blockId,
      )
    ) {
      return;
    }
    if (provisionals.length >= indexPageSize) {
      enterTooLargeFallback();
      return;
    }
    provisionals = [
      ...provisionals,
      Object.freeze({
        provisionalId: `live:${admission.promptId}`,
        promptId: admission.promptId,
        label: compactLabel(admission.label),
        ...(blockId ? { blockId } : {}),
      }),
    ];
    publish();
  }

  // 【補足】キューから取り消されたプロンプトを provisional から外す。removedPromptIds は、取り消し後に
  // 遅れて届いた受理通知で復活させないための記録で、件数上限を超えたら古いものから捨てる。
  function recordPromptRemoved(promptId: string): void {
    if (snapshot.mode === 'legacy') return;
    removedPromptIds.add(promptId);
    while (removedPromptIds.size > WEB_SHELL_TURN_INDEX_PAGE_SIZE) {
      removedPromptIds.delete(removedPromptIds.values().next().value!);
    }
    const next = provisionals.filter((turn) => turn.promptId !== promptId);
    if (next.length === provisionals.length) return;
    provisionals = next;
    publish();
  }

  // 【補足】セッションイベントへの反応。巻き戻し（rewind）やメッセージ削除では履歴が変わるので
  // ライブ対応表とチェーンを全部捨てて取り直す。ターン完了/エラー/再生完了では新しいターンが
  // 増えている可能性があるので最新インデックスだけ取り直す。
  function handleSessionEvent(type: string): void {
    if (
      type === 'session_rewound' ||
      type === 'session.rewound' ||
      type === 'session_messages_deleted'
    ) {
      liveLocations = new Map();
      livePromptAliases = new Map();
      liveRecordIds = new Set();
      liveBlockIdByPromptId = new Map();
      lastLiveBlocks = undefined;
      resetChain();
      if (tooLarge) {
        publish({ mode: 'legacy', fallbackReason: 'too_large' });
        return;
      }
      publish({ mode: client ? 'loading' : snapshot.mode });
      void refreshHead();
      return;
    }
    if (
      type === 'turn_complete' ||
      type === 'turn_error' ||
      type === 'replay_complete' ||
      type === 'session.replay_complete'
    ) {
      void refreshHead();
    }
  }

  // 【補足】最新（末尾）のインデックスページを取得して取り込む。
  // - 実行中の要求があれば新たに投げず headDirty を立てて同じ Promise を返す（多重実行の合流）。
  // - do-while で、実行中に再要求（headDirty）が来ていればもう一度取得する。
  // - await の前後で世代番号・読み取り世代・クライアントを比べ、変わっていれば結果を捨てる。
  // - finally で headRequest を外し、なお dirty なら次の取得を起動する。
  async function refreshHead(): Promise<void> {
    if (!client || !sessionId || snapshot.mode === 'legacy' || tooLarge) return;
    if (headRequest) {
      headDirty = true;
      return headRequest;
    }
    const request = async () => {
      do {
        headDirty = false;
        const activeClient: DaemonTurnNavigationClient | undefined = client;
        if (!activeClient) return;
        const capturedSession = sessionEpoch;
        const capturedChain = chainEpoch;
        const readGeneration = ++headReadGeneration;
        try {
          const response = await activeClient.getTurnIndexPage({
            limit: indexPageSize,
          });
          if (
            capturedSession !== sessionEpoch ||
            capturedChain !== chainEpoch ||
            readGeneration !== headReadGeneration ||
            !isCurrentClient(activeClient)
          ) {
            return;
          }
          admitHead(response);
        } catch (error) {
          if (
            capturedSession !== sessionEpoch ||
            capturedChain !== chainEpoch ||
            readGeneration !== headReadGeneration ||
            !isCurrentClient(activeClient)
          ) {
            return;
          }
          handleIndexError(error);
          if (tooLarge) return;
        }
      } while (headDirty);
    };
    const trackedRequest = request().finally(() => {
      if (headRequest !== trackedRequest) return;
      headRequest = undefined;
      if (headDirty) void refreshHead();
    });
    headRequest = trackedRequest;
    return headRequest;
  }

  // 【補足】指定序数のターンを含むインデックスページを読み込む（既にあれば何もしない）。
  // ページ開始位置は ordinal をページサイズで切り捨てた値。取得は先頭ページと同じ snapshot を指定し、
  // 一貫した時点のインデックスを読む。失敗時は too_large ならフォールバック、それ以外はエラーを公開し、
  // 409（スナップショットが古い等）なら最新インデックスを取り直す。例外は呼び出し元へ再 throw する。
  async function loadOrdinal(
    ordinal: number,
    generation = selectionGeneration,
  ): Promise<void> {
    assertOrdinal(ordinal);
    if (findIndexEntry(ordinal)) return;
    const head = newestPage();
    const activeClient = client;
    if (
      !head ||
      !activeClient ||
      !sessionId ||
      ordinal >= snapshot.totalTurns
    ) {
      throw new Error('Turn ordinal is unavailable');
    }
    const capturedSession = sessionEpoch;
    const capturedChain = chainEpoch;
    const expectedTotalTurns = snapshot.totalTurns;
    const start = Math.floor(ordinal / indexPageSize) * indexPageSize;
    try {
      const response = await activeClient.getTurnIndexPage({
        snapshot: head.snapshot,
        start,
        limit: indexPageSize,
      });
      if (
        capturedSession !== sessionEpoch ||
        capturedChain !== chainEpoch ||
        !isCurrentClient(activeClient)
      ) {
        return;
      }
      admitIndexPage(
        response,
        head.snapshot,
        start,
        expectedTotalTurns,
        ordinal,
      );
      publish(
        snapshot.error?.operation === 'index' &&
          snapshot.error.ordinal === ordinal
          ? { error: undefined }
          : {},
      );
    } catch (error) {
      if (
        capturedSession !== sessionEpoch ||
        capturedChain !== chainEpoch ||
        !isCurrentClient(activeClient)
      ) {
        return;
      }
      if (
        isTranscriptTooLarge(error) ||
        error instanceof TurnIndexPageTooLargeError
      ) {
        enterTooLargeFallback();
      } else if (generation === selectionGeneration) {
        publish({
          error: navigationError(
            'index',
            error,
            isRetryable(error),
            undefined,
            ordinal,
          ),
        });
        if (extractHttpStatus(error) === 409) void refreshHead();
      }
      throw error;
    }
  }

  // 【補足】会話全体を先頭から走査して検索する（components/ConversationSearch.tsx から呼ばれる）。
  // targetRecordId を渡すと「そのレコードを含むメッセージ」を探すモードになり、resolveMessageRecord が使う。
  // 手順:
  // 1. ライブウィンドウのユーザー/アシスタントブロックを集め、レコード ID 別・promptId 別の索引を作る
  //    （ライブ側にしか無いメッセージや、記録 ID がまだ付いていないブロックを後で数え・対応付けるため）。
  // 2. 最新インデックスを読み、検索中はその snapshot に固定して序数 0 から読み直す。
  // 3. 最初のターンからトランスクリプトページをカーソルで順に取得し、ブロックに変換（materialize）する。
  // 4. レコード ID がインデックスの次のターン ID に達するたびに「現在のターン」を進める。
  // 5. 各メッセージで一致を調べ、ヒットを最大 200 件まで記録（超えたら truncated）。ページごとに onProgress。
  // 6. 最後のページまで読んだら、履歴に現れなかったライブ側メッセージ数を足して complete=true で返す。
  // 各 await の後に check() で要求が有効かを確認し、無効なら例外で中断する。
  async function scanConversation(
    query: string,
    request: ConversationSearchOptions,
    targetRecordId?: string,
  ): Promise<ConversationSearchResult> {
    const result: ConversationSearchResult = {
      hits: [],
      messageCount: 0,
      matchCount: 0,
      complete: false,
      truncated: false,
    };
    const activeClient = client;
    const activeSessionId = sessionId;
    if (!activeClient || !activeSessionId || snapshot.mode === 'legacy')
      return result;
    const remainingLive = new Set(
      (lastLiveBlocks ?? []).filter(
        (block) => block.kind === 'user' || block.kind === 'assistant',
      ),
    );
    const liveByRecord = new Map<string, DaemonTranscriptBlock[]>();
    const liveByBlockId = new Map(
      [...remainingLive].map((block) => [block.id, block]),
    );
    const unstampedByPrompt = new Map<string, DaemonTranscriptBlock[]>();
    const promptKey = (block: DaemonTranscriptBlock, promptId?: string) => {
      if (block.kind !== 'user' && block.kind !== 'assistant') return undefined;
      const id = block.promptId ?? block.meta?.['promptId'] ?? promptId;
      return typeof id === 'string' ? `${block.kind}:${id}` : undefined;
    };
    for (const block of remainingLive) {
      for (const id of block.sourceRecordIds ?? [])
        liveByRecord.set(id, [...(liveByRecord.get(id) ?? []), block]);
      const key = promptKey(block);
      if (!block.sourceRecordIds?.length && key)
        unstampedByPrompt.set(key, [
          ...(unstampedByPrompt.get(key) ?? []),
          block,
        ]);
    }
    const retainedTextLimit = Math.max(
      60,
      query.length,
      ...[...remainingLive].map((block) =>
        block.kind === 'user' || block.kind === 'assistant'
          ? block.text.length
          : 0,
      ),
    );
    const revision = viewportSnapshot.revision;
    const current = () =>
      request.isCurrent() &&
      viewportSnapshot.revision === revision &&
      isCurrentClient(activeClient);
    const check = () => {
      if (!current()) throw new Error('Conversation search cancelled');
    };
    check();
    const readIndex = async (snapshot?: string, start?: number) => {
      const page = await activeClient.getTurnIndexPage({
        limit: indexPageSize,
        ...(snapshot === undefined ? {} : { snapshot, start }),
      });
      check();
      validateIndexResponse(page, activeSessionId, snapshot, indexPageSize);
      return page;
    };
    let index = await readIndex();
    const searchSnapshot = index.snapshot;
    if (index.totalTurns === 0)
      return { ...result, messageCount: remainingLive.size, complete: true };
    if (index.start !== 0) index = await readIndex(searchSnapshot, 0);
    let indexOffset = 0;
    let nextTurn = index.turns[indexOffset];
    if (!nextTurn || nextTurn.ordinal !== 0)
      throw new Error('Conversation search index is incomplete');
    let currentTurn: DaemonSessionTurnIndexEntry | undefined;
    let page = await activeClient.getTranscriptPage({
      atRecordId: nextTurn.turnId,
      snapshot: searchSnapshot,
      limit: WEB_SHELL_HISTORY_PAGE_SIZE,
    });
    let lastRecordId: string | undefined;
    let lastMatchedRecordId: string | undefined;
    let lastEchoBlockId: string | undefined;
    let previousText = '';
    let messageTextLength = 0;
    let previousCursor: string | undefined;
    while (true) {
      check();
      validateHistoricalResponse(page, activeSessionId);
      const materialized = activeClient.materializeTranscriptEvents(
        page.events,
        1,
        new Set(),
      );
      const recordTurns = new Map<string, DaemonSessionTurnIndexEntry>();
      for (const recordId of materialized.encounteredRecordIds) {
        check();
        if (nextTurn && recordId === nextTurn.turnId) {
          currentTurn = nextTurn;
          indexOffset += 1;
          if (
            indexOffset >= index.turns.length &&
            currentTurn.ordinal + 1 < index.totalTurns
          ) {
            index = await readIndex(searchSnapshot, currentTurn.ordinal + 1);
            if (index.start !== currentTurn.ordinal + 1 || !index.turns.length)
              throw new Error('Conversation search index did not advance');
            indexOffset = 0;
          }
          nextTurn = index.turns[indexOffset];
        }
        if (currentTurn) recordTurns.set(recordId, currentTurn);
      }
      for (const block of materialized.blocks) {
        check();
        const ids = block.sourceRecordIds ?? [];
        const messageTurn = ids.map((id) => recordTurns.get(id)).find(Boolean);
        if (
          (block.kind !== 'user' && block.kind !== 'assistant') ||
          !ids.length
        )
          continue;
        // 同一持久化消息可能投影为相邻块；只计一次，避免跨页重复结果。
        // 日本語
        // 同じ永続化メッセージが隣接する複数ブロックとして表示されることがあるので、1 回だけ数え、
        // ページをまたいだ重複ヒットを避ける。
        // 【補足】`ids[0]!` の `!` は非 null アサーション（non-null assertion）。直前で ids.length を
        // 確認済みなので undefined ではないとコンパイラに伝えている。
        const recordId = ids[0]!;
        const sameMessage = recordId === lastRecordId;
        const text = sameMessage ? previousText + block.text : block.text;
        messageTextLength =
          (sameMessage ? messageTextLength : 0) + block.text.length;
        previousText = text.slice(-retainedTextLimit);
        if (!sameMessage) lastEchoBlockId = undefined;
        let matchedLive = false;
        for (const id of ids) {
          for (const live of liveByRecord.get(id) ?? [])
            matchedLive = remainingLive.delete(live) || matchedLive;
        }
        // 【補足】echo は「履歴上のこのメッセージに対応するライブ側ブロック」。レコード ID で一致しない
        // 場合でも、プロンプト別名・provisional の blockId、または promptId と本文の完全一致で対応付ける。
        // 見つかればヒットに liveBlockId として付け、ライブ側で表示位置を特定できるようにする。
        let echo: DaemonTranscriptBlock | undefined;
        if (
          !sameMessage &&
          !matchedLive &&
          block.kind === 'user' &&
          messageTurn
        ) {
          const blockId =
            livePromptAliases.get(messageTurn.turnId)?.blockId ??
            provisionals.find((turn) => turn.promptId === messageTurn.promptId)
              ?.blockId;
          const candidate = blockId ? liveByBlockId.get(blockId) : undefined;
          if (candidate?.kind === 'user' && remainingLive.has(candidate))
            echo = candidate;
        }
        if (!matchedLive && !echo && !lastEchoBlockId) {
          const key = promptKey(block, messageTurn?.promptId);
          const candidates = key ? unstampedByPrompt.get(key) : undefined;
          const index = candidates?.findIndex(
            (candidate) =>
              remainingLive.has(candidate) &&
              (candidate.kind === 'user' || candidate.kind === 'assistant') &&
              candidate.text.length === messageTextLength &&
              candidate.text === text,
          );
          if (index !== undefined && index >= 0)
            echo = candidates?.splice(index, 1)[0];
        }
        if (echo) {
          remainingLive.delete(echo);
          lastEchoBlockId = echo.id;
          const previousHit = result.hits.at(-1);
          if (sameMessage && previousHit?.recordId === recordId)
            previousHit.liveBlockId = echo.id;
        }
        if (!sameMessage) result.messageCount += 1;
        lastRecordId = ids.at(-1);
        const match = targetRecordId
          ? ids.includes(targetRecordId)
            ? { snippet: '', matchStart: 0, matchEnd: 0 }
            : undefined
          : createConversationSearchSnippet(text, query);
        if (match && messageTurn && recordId !== lastMatchedRecordId) {
          lastMatchedRecordId = recordId;
          result.matchCount += 1;
          if (result.hits.length < 200)
            result.hits.push({
              sessionId: activeSessionId,
              snapshot: searchSnapshot,
              revision,
              recordId: targetRecordId ?? recordId,
              ...(lastEchoBlockId ? { liveBlockId: lastEchoBlockId } : {}),
              turnId: messageTurn.turnId,
              turnOrdinal: messageTurn.ordinal,
              role: block.kind,
              ...match,
            });
          else result.truncated = true;
          if (targetRecordId) return result;
        }
        if (
          request.stopAfterMessages !== undefined &&
          result.messageCount >= request.stopAfterMessages
        ) {
          return result;
        }
      }
      request.onProgress?.({ ...result, hits: [...result.hits] });
      check();
      if (!page.hasMore) {
        if (nextTurn)
          throw new Error(
            'Conversation search transcript omitted navigation turns',
          );
        return {
          ...result,
          messageCount: result.messageCount + remainingLive.size,
          complete: true,
        };
      }
      if (!page.nextCursor || page.nextCursor === previousCursor)
        throw new Error('Conversation search history did not advance');
      previousCursor = page.nextCursor;
      page = await activeClient.getTranscriptPage({
        cursor: page.nextCursor,
        limit: WEB_SHELL_HISTORY_PAGE_SIZE,
      });
    }
  }

  // 【補足】検索ヒットの表示位置を解決する。まず walkViewportSearchHit()（ターンへジャンプしてから
  // 新しい側へ順にページを読み進める方式）を試し、ページテーブルの窓が満杯
  // （HistoricalTranscriptWindowFullError）になった場合だけ、ターン位置から直接ページを読み進めて
  // 目的レコードを含むページを 1 枚アンカーとして登録する方式に切り替える。
  async function locateViewportSearchHit(
    hit: ConversationSearchHit,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation> {
    const activeClient = client;
    const capturedSession = sessionEpoch;
    try {
      return await walkViewportSearchHit(hit, request, () => {});
    } catch (error) {
      if (!(error instanceof HistoricalTranscriptWindowFullError)) throw error;
    }
    const entry = findIndexEntry(hit.turnOrdinal);
    const valid = () =>
      request.isCurrent() &&
      hit.sessionId === sessionId &&
      hit.revision === viewportSnapshot.revision &&
      capturedSession === sessionEpoch &&
      activeClient !== undefined &&
      isCurrentClient(activeClient);
    if (!valid() || !activeClient || entry?.entry.turnId !== hit.turnId)
      throw new Error('Conversation search result expired');
    let response = await activeClient.getTranscriptPage({
      atRecordId: hit.turnId,
      snapshot: entry.page.snapshot,
      limit: WEB_SHELL_HISTORY_PAGE_SIZE,
    });
    let previousCursor: string | undefined;
    while (valid()) {
      validateHistoricalResponse(response, sessionId);
      if (!previousCursor && response.targetRecordId !== hit.turnId)
        throw new Error(
          'Anchored transcript response did not contain its target',
        );
      const liveBlock = lastLiveBlocks?.find((block) =>
        block.sourceRecordIds?.includes(hit.recordId),
      );
      if (liveBlock) {
        const location: DaemonTurnLocation = {
          turnId: hit.turnId,
          blockId: liveBlock.id,
          view: 'live',
        };
        publish({
          selected: {
            ordinal: hit.turnOrdinal,
            turnId: hit.turnId,
            status: 'ready',
            location,
          },
          ...(snapshot.error?.operation === 'locate'
            ? { error: undefined }
            : {}),
        });
        return location;
      }
      const materialized = activeClient.materializeTranscriptEvents(
        response.events,
        1,
        new Set(),
      );
      if (
        materialized.blocks.some((block) =>
          block.sourceRecordIds?.includes(hit.recordId),
        )
      ) {
        // Keep the reading pin through every await. Only the final, exact page
        // replaces it; failed admission rolls back before the caller re-pins.
        // 日本語
        // すべての await の間、読書中の位置のピン留め（reading pin）は保持したままにする。それを置き換える
        // のは最後に見つかった正確なページだけで、登録（admission）に失敗した場合は、呼び出し側が
        // ピンを付け直す前にロールバックされる。
        releaseAnchor();
        if (!valid()) throw new Error('Conversation search result expired');
        const target = pageTable.admitAnchor(
          hit.turnOrdinal,
          hit.turnId,
          entry.page.snapshot,
          {
            ...response,
            targetRecordId: hit.turnId,
            hasOlder: Boolean(previousCursor) || response.hasOlder,
          },
          hit.recordId,
        );
        const blockId = pageTable
          .getSnapshot()
          .pages.get(target.pageId)!
          .blocks.find((block) =>
            block.sourceRecordIds?.includes(hit.recordId),
          )!.id;
        const location: DaemonTurnLocation = {
          ...target,
          blockId,
          turnId: hit.turnId,
          view: 'historical',
        };
        publish({
          selected: {
            ordinal: hit.turnOrdinal,
            turnId: hit.turnId,
            status: 'ready',
            location,
          },
          ...(snapshot.error?.operation === 'locate'
            ? { error: undefined }
            : {}),
        });
        return location;
      }
      if (
        !response.hasMore ||
        !response.nextCursor ||
        response.nextCursor === previousCursor
      )
        throw new Error('Conversation search message is unavailable');
      previousCursor = response.nextCursor;
      response = await activeClient.getTranscriptPage({
        cursor: previousCursor,
        limit: WEB_SHELL_HISTORY_PAGE_SIZE,
      });
    }
    throw new Error('Conversation search result expired');
  }

  // 【補足】検索ヒットの通常の位置解決。
  // 1. ヒットのターンへ locateOrdinal() でジャンプする（ライブ or 過去ページのアンカー）。
  // 2. ループ: ライブブロック → ページテーブル内の全ページの順にヒットのレコードを探す。
  // 3. 見つからなければ、レンジの新しい側の境界をたどる（cached なら隣のレンジへ、loading なら完了を待つ、
  //    loadable/live/再試行可能な error なら loadViewportBoundary で追加読み込み）。
  // 4. 進めなくなったら「メッセージが見つからない」として例外。
  async function walkViewportSearchHit(
    hit: ConversationSearchHit,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation> {
    const activeClient = client;
    const capturedSession = sessionEpoch;
    const finishLiveLocation = (location: DaemonTurnLocation) => {
      publish({
        selected: {
          ordinal: hit.turnOrdinal,
          turnId: hit.turnId,
          status: 'ready',
          location,
        },
        ...(snapshot.error?.operation === 'locate' ? { error: undefined } : {}),
      });
      return location;
    };
    const valid = () =>
      request.isCurrent() &&
      hit.sessionId === sessionId &&
      hit.revision === viewportSnapshot.revision &&
      capturedSession === sessionEpoch &&
      activeClient !== undefined &&
      isCurrentClient(activeClient);
    if (!valid()) throw new Error('Conversation search result expired');
    await loadOrdinal(hit.turnOrdinal);
    if (
      !valid() ||
      findIndexEntry(hit.turnOrdinal)?.entry.turnId !== hit.turnId
    )
      throw new Error('Conversation search result expired');
    const location = await locateOrdinal(
      hit.turnOrdinal,
      { isCurrent: valid },
      releaseAnchor,
      hit.recordId === hit.turnId ? undefined : hit.recordId,
    );
    let rangeId = location.rangeId;
    while (valid()) {
      const liveBlock = lastLiveBlocks?.find((block) =>
        block.sourceRecordIds?.includes(hit.recordId),
      );
      if (liveBlock)
        return finishLiveLocation({
          turnId: hit.turnId,
          blockId: liveBlock.id,
          view: 'live',
        });
      const table = pageTable.getSnapshot();
      for (const range of table.ranges) {
        for (const pageId of range.pageIds) {
          const block = table.pages
            .get(pageId)
            ?.blocks.find((item) =>
              item.sourceRecordIds?.includes(hit.recordId),
            );
          if (block)
            return {
              turnId: hit.turnId,
              blockId: block.id,
              view: 'historical',
              rangeId: range.id,
              pageId,
            };
        }
      }
      if (location.view === 'live') {
        const alias = livePromptAliases.get(hit.turnId);
        if (hit.role === 'user' && hit.recordId === hit.turnId && alias)
          return finishLiveLocation(alias);
        break;
      }
      if (!rangeId) break;
      const range = table.ranges.find((item) => item.id === rangeId);
      if (
        !range ||
        (range.newer.kind !== 'loadable' &&
          range.newer.kind !== 'cached' &&
          range.newer.kind !== 'live' &&
          range.newer.kind !== 'loading' &&
          !(range.newer.kind === 'error' && range.newer.retryable))
      )
        break;
      if (range.newer.kind === 'cached') {
        rangeId = range.newer.rangeId;
        continue;
      }
      if (range.newer.kind === 'loading') {
        const pending = boundaryLoads.get(
          `${sessionEpoch}:${chainEpoch}:${range.id}:newer`,
        );
        if (!pending) break;
        await pending;
        continue;
      }
      const edge = range.pageIds.at(-1);
      releaseAnchor();
      if (edge) pageTable.select(range.id, edge);
      await loadViewportBoundary(
        range.id,
        'newer',
        { isCurrent: valid },
        releaseAnchor,
      );
      if (
        pageTable
          .getSnapshot()
          .ranges.find((item) => item.id === range.id)
          ?.pageIds.at(-1) === edge
      )
        break;
    }
    throw new Error('Conversation search message is unavailable');
  }

  // 【補足】序数で指定したターンの表示位置を解決する（GlobalTurnNavigation のジャンプ等から呼ばれる）。
  // 1. 選択世代を進めて selected を loading で公開し、インデックスを loadOrdinal で用意する。
  // 2. 既知の位置（locations）があれば、それを選択して返す（過去ページならページテーブル側も選択）。
  // 3. 無ければ、そのターンを起点（atRecordId）にトランスクリプトページを取得し、部分的な応答は失敗扱い。
  // 4. ライブ側に対応があれば live を返し、無ければ pageTable.admitAnchor() でアンカーレンジを作り historical を返す。
  // 失敗時: 要求が無効になっていれば選択を消し、有効なら unavailable とエラーを公開する。409 や
  // invalid_turn_anchor（インデックスが古い）の場合は最新インデックスを取り直す。
  async function locateOrdinal(
    ordinal: number,
    request?: HistoryViewportRequest,
    releaseAnchor?: () => void,
    targetRecordId?: string,
  ): Promise<DaemonTurnLocation> {
    assertOrdinal(ordinal);
    const generation = ++selectionGeneration;
    publish({
      selected: { ordinal, status: 'loading' },
      ...(snapshot.error?.operation === 'locate' ||
      (snapshot.error?.operation === 'index' &&
        snapshot.error.ordinal !== undefined)
        ? { error: undefined }
        : {}),
    });
    try {
      await loadOrdinal(ordinal, generation);
      if (generation !== selectionGeneration || request?.isCurrent() === false)
        throw new Error('Selection changed');
      const entryWithSnapshot = findIndexEntry(ordinal);
      if (!entryWithSnapshot) throw new Error('Turn metadata is unavailable');
      const existing = snapshot.locations.get(entryWithSnapshot.entry.turnId);
      if (
        existing &&
        (existing.view !== 'live' ||
          !targetRecordId ||
          lastLiveBlocks?.some((block) =>
            block.sourceRecordIds?.includes(targetRecordId),
          ))
      ) {
        if (
          existing.view === 'historical' &&
          existing.rangeId &&
          existing.pageId
        ) {
          pageTable.select(existing.rangeId, existing.pageId);
        }
        publish({
          selected: {
            ordinal,
            turnId: entryWithSnapshot.entry.turnId,
            status: 'ready',
            location: existing,
          },
        });
        return existing;
      }
      const activeClient = client;
      if (!activeClient) throw new Error('Session navigation is unavailable');
      const capturedSession = sessionEpoch;
      const capturedChain = chainEpoch;
      const response = await activeClient.getTranscriptPage({
        atRecordId: entryWithSnapshot.entry.turnId,
        snapshot: entryWithSnapshot.page.snapshot,
        limit: WEB_SHELL_HISTORY_PAGE_SIZE,
      });
      if (
        generation !== selectionGeneration ||
        request?.isCurrent() === false ||
        capturedSession !== sessionEpoch ||
        capturedChain !== chainEpoch ||
        !isCurrentClient(activeClient)
      ) {
        throw new Error('Selection changed');
      }
      validateTranscriptResponse(response, sessionId);
      if (response.partial || response.replayError) {
        throw new Error(
          response.replayError ?? 'Historical transcript page was partial',
        );
      }
      const live = findLiveLocation(entryWithSnapshot.entry.turnId);
      if (live && !targetRecordId) {
        publish({
          selected: {
            ordinal,
            turnId: entryWithSnapshot.entry.turnId,
            status: 'ready',
            location: live,
          },
          ...(snapshot.error?.operation === 'locate'
            ? { error: undefined }
            : {}),
        });
        return live;
      }
      releaseAnchor?.();
      const target = pageTable.admitAnchor(
        ordinal,
        entryWithSnapshot.entry.turnId,
        entryWithSnapshot.page.snapshot,
        response,
        targetRecordId,
      );
      const location: DaemonTurnLocation = {
        turnId: entryWithSnapshot.entry.turnId,
        blockId: target.blockId,
        view: 'historical',
        rangeId: target.rangeId,
        pageId: target.pageId,
      };
      publish({
        selected: {
          ordinal,
          turnId: entryWithSnapshot.entry.turnId,
          status: 'ready',
          location,
        },
        ...(snapshot.error?.operation === 'locate' ? { error: undefined } : {}),
      });
      return location;
    } catch (error) {
      if (
        generation === selectionGeneration &&
        request?.isCurrent() === false
      ) {
        publish({ selected: undefined });
      }
      if (
        generation === selectionGeneration &&
        request?.isCurrent() !== false
      ) {
        if (isTranscriptTooLarge(error)) {
          enterTooLargeFallback();
        } else {
          publish({
            selected: { ordinal, status: 'unavailable' },
            error: navigationError('locate', error),
          });
          if (
            extractHttpStatus(error) === 409 ||
            getErrorCode(error) === 'invalid_turn_anchor'
          ) {
            void refreshHead();
          }
        }
      }
      throw error;
    }
  }

  // 【補足】レンジの前後境界の読み込み。同じ（世代・レンジ・方向）の要求が実行中ならその Promise を
  // 共有して重複リクエストを避け、完了したら Map から外す（single-flight パターン）。
  function loadBoundary(
    rangeId: string,
    direction: 'older' | 'newer',
    viewportRequest?: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void> {
    const key = `${sessionEpoch}:${chainEpoch}:${rangeId}:${direction}`;
    const pending = boundaryLoads.get(key);
    if (pending) return pending;
    const load = performBoundaryLoad(
      rangeId,
      direction,
      viewportRequest,
      beforeAdmit,
    ).finally(() => {
      if (boundaryLoads.get(key) === load) boundaryLoads.delete(key);
    });
    boundaryLoads.set(key, load);
    return load;
  }

  // 【補足】境界読み込みの本体。pageTable.beginBoundaryLoad() が返す要求の種類で分岐する:
  // - 'older': beforeRecordId より前のページを取得。
  // - 'cursor'（newer）: 前回のカーソルから続きのページを取得。
  // - 'gap': 追い出し等で途切れた区間の復旧。アンカーから取得し、既に保持している最後のレコード
  //   （afterRecordId）が見つかるまで、さらに古い側へページを遡る。見つかったら重複部分を
  //   excludedRecordIds として除外する情報（recovery）を作る。
  // 取得後、境界がまだ同じ読み込み要求のままか（isCurrentBoundary）を確認してから admitBoundary で登録する。
  // 失敗時は too_large なら退避、それ以外は境界を error（再試行可否つき）にする。ビューポート要求で窓が
  // 満杯になった場合は読み込みを取り消して例外を呼び出し側へ返す。
  async function performBoundaryLoad(
    rangeId: string,
    direction: 'older' | 'newer',
    viewportRequest?: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void> {
    const activeClient = client;
    if (!activeClient || (viewportRequest && !viewportRequest.isCurrent()))
      return;
    const request = pageTable.beginBoundaryLoad(rangeId, direction);
    if (!request) return;
    const clearBoundaryError = () =>
      snapshot.error?.operation === direction &&
      snapshot.error.rangeId === rangeId
        ? { error: undefined }
        : {};
    publish(clearBoundaryError());
    const capturedSession = sessionEpoch;
    const capturedChain = chainEpoch;
    const isCurrentBoundary = () => {
      const boundary = pageTable
        .getSnapshot()
        .ranges.find((item) => item.id === rangeId)?.[direction];
      return (
        capturedSession === sessionEpoch &&
        capturedChain === chainEpoch &&
        isCurrentClient(activeClient) &&
        boundary?.kind === 'loading' &&
        boundary.request === request &&
        (viewportRequest?.isCurrent() ?? true)
      );
    };
    try {
      let response: DaemonSessionTranscriptPage;
      let recovery: TranscriptGapResolution | undefined;
      if (request.kind === 'gap') {
        const origin = pageTable
          .getSnapshot()
          .ranges.find((range) => range.id === rangeId);
        if (!origin) return;
        const beforeAnchor = 'beforeRecordId' in origin || request.beforeAnchor;
        response = await activeClient.getTranscriptPage({
          ...(beforeAnchor
            ? { beforeRecordId: request.anchorRecordId }
            : { atRecordId: request.anchorRecordId }),
          snapshot: request.snapshot,
          limit: WEB_SHELL_HISTORY_PAGE_SIZE,
        });
        let fromAnchor = true;
        let newerCandidate: DaemonSessionTranscriptPage | undefined;
        let candidateFromAnchor = false;
        let previousFirstRecordId: string | undefined;
        while (true) {
          if (!isCurrentBoundary()) return;
          validateHistoricalResponse(response, sessionId);
          if (
            fromAnchor &&
            !beforeAnchor &&
            'anchorTurnId' in origin &&
            response.targetRecordId !== request.anchorRecordId
          ) {
            throw new Error('Gap recovery response did not contain its anchor');
          }
          const recordIds = activeClient.materializeTranscriptEvents(
            response.events,
            1,
            new Set(),
          ).encounteredRecordIds;
          const edge = recordIds.indexOf(request.afterRecordId);
          if (edge >= 0) {
            if (edge < recordIds.length - 1) {
              recovery = {
                excludedRecordIds: recordIds.slice(0, edge + 1),
                fromAnchor,
              };
            } else if (newerCandidate) {
              response = newerCandidate;
              recovery = {
                excludedRecordIds: [],
                fromAnchor: candidateFromAnchor,
              };
            } else {
              recovery = { excludedRecordIds: recordIds, fromAnchor };
            }
            break;
          }
          const firstRecordId = recordIds[0];
          if (!firstRecordId || firstRecordId === previousFirstRecordId) {
            throw new Error(
              'Gap recovery did not advance to the retained record',
            );
          }
          previousFirstRecordId = firstRecordId;
          newerCandidate = response;
          candidateFromAnchor = fromAnchor;
          response = await activeClient.getTranscriptPage({
            beforeRecordId: firstRecordId,
            snapshot: request.snapshot,
            limit: WEB_SHELL_HISTORY_PAGE_SIZE,
          });
          fromAnchor = false;
        }
      } else {
        response = await activeClient.getTranscriptPage(
          request.kind === 'older'
            ? {
                beforeRecordId: request.beforeRecordId,
                snapshot: request.snapshot,
                limit: WEB_SHELL_HISTORY_PAGE_SIZE,
              }
            : { cursor: request.cursor, limit: WEB_SHELL_HISTORY_PAGE_SIZE },
        );
      }
      if (!isCurrentBoundary()) return;
      const table = pageTable.getSnapshot();
      const currentRange = table.ranges.find((item) => item.id === rangeId);
      if (!currentRange || currentRange[direction].kind !== 'loading') return;
      validateHistoricalResponse(response, sessionId);
      const firstPageId = currentRange.pageIds[0];
      const rangeSnapshot = firstPageId
        ? table.pages.get(firstPageId)?.snapshot
        : undefined;
      if (!rangeSnapshot) return;
      beforeAdmit?.();
      if (!isCurrentBoundary()) return;
      pageTable.admitBoundary(
        rangeId,
        direction,
        request.kind !== 'cursor' ? request.snapshot : rangeSnapshot,
        response,
        recovery,
      );
      publish(clearBoundaryError());
    } catch (error) {
      if (!isCurrentBoundary()) return;
      const currentRange = pageTable
        .getSnapshot()
        .ranges.find((item) => item.id === rangeId);
      if (!currentRange || currentRange[direction].kind !== 'loading') return;
      if (
        viewportRequest &&
        error instanceof HistoricalTranscriptWindowFullError
      ) {
        pageTable.cancelBoundaryLoad(rangeId, direction, request);
        publish(clearBoundaryError());
        throw error;
      }
      if (isTranscriptTooLarge(error)) {
        enterTooLargeFallback();
      } else {
        const retryable = isRetryable(error);
        pageTable.failBoundaryLoad(rangeId, direction, request, retryable);
        publish({
          error: navigationError(direction, error, retryable, rangeId),
        });
        if (extractHttpStatus(error) === 409) void refreshHead();
      }
      throw error;
    } finally {
      // 【補足】途中でビューポート要求が無効になった場合は、境界を loading のまま残さないよう取り消す。
      if (
        viewportRequest &&
        !viewportRequest.isCurrent() &&
        capturedSession === sessionEpoch &&
        capturedChain === chainEpoch
      ) {
        pageTable.cancelBoundaryLoad(rangeId, direction, request);
        publish();
      }
    }
  }

  // 【補足】ライブウィンドウの最古レコード（beforeRecordId）より前の履歴を開き、新しく作られた
  // 逐次型レンジの ID を返す（ライブ端から上へスクロールしたときに使う）。最新インデックスの snapshot を
  // 取り直してから、pageTable.admitBefore() が受け入れるまでカーソルでページを読み進める。
  async function openBeforeLive(
    beforeRecordId: string,
    request: HistoryViewportRequest,
  ): Promise<string> {
    const activeClient = client;
    if (!activeClient || snapshot.mode === 'legacy' || !beforeRecordId) {
      throw new Error('Session history is unavailable');
    }
    const epoch = sessionEpoch;
    const chain = chainEpoch;
    const current = () =>
      epoch === sessionEpoch &&
      chain === chainEpoch &&
      isCurrentClient(activeClient) &&
      request.isCurrent();
    const head = await readFreshHead(activeClient, current);
    let response = await activeClient.getTranscriptPage({
      beforeRecordId,
      snapshot: head.snapshot,
      limit: WEB_SHELL_HISTORY_PAGE_SIZE,
    });
    let previousCursor: string | undefined;
    while (current()) {
      validateHistoricalResponse(response, sessionId);
      const target = pageTable.admitBefore(
        beforeRecordId,
        head.snapshot,
        response,
      );
      if (target) {
        publish();
        return target.rangeId;
      }
      if (
        !response.hasMore ||
        !response.nextCursor ||
        response.nextCursor === previousCursor
      ) {
        throw new Error('Earlier history could not be displayed');
      }
      previousCursor = response.nextCursor;
      response = await activeClient.getTranscriptPage({
        cursor: response.nextCursor,
        limit: WEB_SHELL_HISTORY_PAGE_SIZE,
      });
    }
    throw new Error('History view changed');
  }

  // 【補足】実行中の refreshHead() の完了を待ってから、改めて最新インデックスを取得・取り込み、
  // その応答（snapshot を含む）を返す。読み取り世代（headReadGeneration）で、後発の取得に追い越された
  // 古い応答を捨てる。
  async function readFreshHead(
    activeClient: DaemonTurnNavigationClient,
    current: () => boolean,
  ): Promise<DaemonSessionTurnIndexPage> {
    await headRequest;
    if (!current()) throw new Error('History view changed');
    const generation = ++headReadGeneration;
    try {
      const head = await activeClient.getTurnIndexPage({
        limit: indexPageSize,
      });
      if (!current() || generation !== headReadGeneration)
        throw new Error('History view changed');
      admitHead(head);
      if (!current()) throw new Error('History view changed');
      return head;
    } catch (error) {
      if (current() && generation === headReadGeneration)
        handleIndexError(error);
      throw error;
    }
  }

  // 【補足】ビューポートからの境界読み込み。通常は loadBoundary に委ねるが、新しい側の境界が 'live'
  // （ライブウィンドウに接続済み）の場合は特別扱い: ライブウィンドウの最古位置が変わっていて、まだ重なって
  // いなければ、最新 snapshot で境界を開き直し（reopenLiveBoundary）、その隙間を読み込む。
  async function loadViewportBoundary(
    rangeId: string,
    direction: 'older' | 'newer',
    request: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void> {
    const range = pageTable
      .getSnapshot()
      .ranges.find((range) => range.id === rangeId);
    if (!range || !request.isCurrent()) return;
    if (direction !== 'newer' || range.newer.kind !== 'live') {
      return loadBoundary(rangeId, direction, request, beforeAdmit);
    }
    const boundary = options.captureLiveBoundary?.();
    const activeClient = client;
    if (
      !activeClient ||
      !boundary?.reachable ||
      !boundary.beforeRecordId ||
      hasLiveOverlap(range.id) ||
      ('beforeRecordId' in range &&
        boundary.beforeRecordId === range.beforeRecordId)
    )
      return;
    const revision = viewportSnapshot.revision;
    const current = () =>
      request.isCurrent() &&
      boundary.isCurrent() &&
      viewportSnapshot.revision === revision &&
      isCurrentClient(activeClient);
    const head = await readFreshHead(activeClient, current);
    pageTable.reopenLiveBoundary(
      rangeId,
      boundary.beforeRecordId,
      head.snapshot,
    );
    publish();
    return loadBoundary(
      rangeId,
      direction,
      { isCurrent: current },
      beforeAdmit,
    );
  }

  // 【補足】レンジの最新側の最後のレコードが、既にライブウィンドウに含まれているか（＝過去ページと
  // ライブ表示がつながったか）を判定する。
  function hasLiveOverlap(rangeId: string): boolean {
    const table = pageTable.getSnapshot();
    const range = table.ranges.find((range) => range.id === rangeId);
    const edge = range
      ? table.pages.get(range.pageIds.at(-1)!)?.lastRecordId
      : undefined;
    return edge !== undefined && liveRecordIds.has(edge);
  }

  // 【補足】UI の「再試行」から呼ばれる。保留中の先頭インデックス再取得を先に行い、その後エラーの
  // operation に応じて、インデックス取得・位置解決・前後読み込みのいずれかをやり直す。operation が
  // 無い場合は、再試行可能なエラー状態の境界を 1 つ探して読み込み直す。
  async function retry(): Promise<void> {
    const retriedHead = headRetryPending;
    if (retriedHead) await refreshHead();
    if (snapshot.error && !snapshot.error.retryable) return;
    const operation = snapshot.error?.operation;
    if (operation === 'index') {
      const ordinal = snapshot.error?.ordinal;
      if (ordinal !== undefined) return loadOrdinal(ordinal);
      if (!retriedHead) return refreshHead();
      return;
    }
    if (operation === 'locate' || snapshot.selected?.status === 'unavailable') {
      if (!snapshot.selected) return;
      await locateOrdinal(snapshot.selected.ordinal);
      return;
    }
    const rangeId = snapshot.error?.rangeId;
    const ranges = pageTable.getSnapshot().ranges;
    if (operation === 'older' || operation === 'newer') {
      const range = ranges.find(
        (item) =>
          (rangeId === undefined || item.id === rangeId) &&
          item[operation].kind === 'error',
      );
      if (range) await loadBoundary(range.id, operation);
      return;
    }
    for (const range of ranges) {
      if (range.older.kind === 'error' && range.older.retryable) {
        await loadBoundary(range.id, 'older');
        return;
      }
      if (range.newer.kind === 'error' && range.newer.retryable) {
        await loadBoundary(range.id, 'newer');
        return;
      }
    }
  }

  // 【補足】最新インデックスページを取り込む。応答は末尾ページ（start + 件数 = totalTurns）でなければならない。
  // 既存キャッシュとの互換性を検査し（総数が減っていない、重なる序数の turnId が一致する、同じ turnId の
  // 序数が変わっていない）、互換でなければ履歴が書き換わったとみなして resetChain() する。
  // その後、新しい先頭ページより前のページだけ残して差し替え、provisional を突き合わせ、予算超過分を追い出す。
  function admitHead(response: DaemonSessionTurnIndexPage): void {
    validateIndexResponse(response, sessionId, undefined, indexPageSize);
    if (response.start + response.turns.length !== response.totalTurns) {
      throw new Error('Turn-index head did not contain the newest page');
    }
    const nextHead = makeIndexPage(response);
    const oldEntries = indexedEntries(pages);
    const oldOrdinalsByTurnId = new Map(
      [...oldEntries].map(([ordinal, entry]) => [entry.turnId, ordinal]),
    );
    const shared = response.turns.filter((turn) =>
      oldEntries.has(turn.ordinal),
    );
    const compatible =
      snapshot.totalTurns === 0 ||
      (response.totalTurns >= snapshot.totalTurns &&
        shared.length > 0 &&
        shared.every(
          (turn) => oldEntries.get(turn.ordinal)?.turnId === turn.turnId,
        ) &&
        response.turns.every(
          (turn) =>
            oldOrdinalsByTurnId.get(turn.turnId) === undefined ||
            oldOrdinalsByTurnId.get(turn.turnId) === turn.ordinal,
        ));
    if (!compatible) resetChain();
    const retained = new Map<number, InternalIndexPage>();
    for (const [start, page] of pages) {
      if (page.end <= nextHead.start) retained.set(start, page);
    }
    retained.set(nextHead.start, nextHead);
    pages = retained;
    reconcileProvisionals(response.turns);
    evictIndexPages(nextHead.start);
    headRetryPending = false;
    publish({
      mode: 'ready',
      fallbackReason: undefined,
      totalTurns: response.totalTurns,
      ...(snapshot.error?.operation === 'index' ? { error: undefined } : {}),
    });
  }

  // 【補足】loadOrdinal で取得した途中のインデックスページを取り込む。同じ snapshot で取得しているので、
  // 開始位置・総数・既知のターンとの対応が一致しなければ「固定したはずのページが変わった」として例外にする。
  function admitIndexPage(
    response: DaemonSessionTurnIndexPage,
    expectedSnapshot: string,
    expectedStart: number,
    expectedTotalTurns: number,
    expectedOrdinal: number,
  ): void {
    validateIndexResponse(response, sessionId, expectedSnapshot, indexPageSize);
    const knownEntries = indexedEntries(pages);
    const knownOrdinalsByTurnId = new Map(
      [...knownEntries].map(([ordinal, entry]) => [entry.turnId, ordinal]),
    );
    if (
      response.start !== expectedStart ||
      response.totalTurns !== expectedTotalTurns ||
      expectedOrdinal < response.start ||
      expectedOrdinal >= response.start + response.turns.length ||
      response.turns.some(
        (turn) =>
          (knownEntries.get(turn.ordinal) !== undefined &&
            knownEntries.get(turn.ordinal)?.turnId !== turn.turnId) ||
          (knownOrdinalsByTurnId.get(turn.turnId) !== undefined &&
            knownOrdinalsByTurnId.get(turn.turnId) !== turn.ordinal),
      )
    ) {
      throw new Error('Frozen turn-index page changed');
    }
    const page = makeIndexPage(response);
    pages.set(page.start, page);
    reconcileProvisionals(response.turns);
    evictIndexPages(newestPage()?.start);
  }

  // 【補足】応答から凍結済みの内部ページを作る。1 ページだけで予算を超える場合は TurnIndexPageTooLargeError。
  function makeIndexPage(
    response: DaemonSessionTurnIndexPage,
  ): InternalIndexPage {
    const page = {
      start: response.start,
      end: response.start + response.turns.length,
      snapshot: response.snapshot,
      turns: Object.freeze(
        response.turns.map((turn) => Object.freeze({ ...turn })),
      ),
      retainedBytes: estimateIndexPageBytes(response),
      accessedAt: ++accessClock,
    };
    if (maxIndexPages < 1 || page.retainedBytes > maxIndexBytes) {
      throw new TurnIndexPageTooLargeError();
    }
    return page;
  }

  // 【補足】インデックスのターンと provisional / ライブブロックを突き合わせる。
  // - promptId でライブブロックに対応するターンにはプロンプト別名を張る。
  // - インデックスに同じ promptId が現れた provisional は（blockId を別名へ引き継いで）取り除く。
  // - インデックス済みターンのライブブロックと同じ blockId を持つ provisional も重複なので取り除く。
  function reconcileProvisionals(
    newEntries: readonly DaemonSessionTurnIndexEntry[] = [],
  ): void {
    const entries = [...indexedEntries(pages).values(), ...newEntries];
    for (const entry of entries) {
      const blockId = liveBlockIdByPromptId.get(entry.promptId ?? '');
      if (blockId && !liveLocations.has(entry.turnId)) {
        livePromptAliases.set(entry.turnId, {
          turnId: entry.turnId,
          blockId,
          view: 'live',
        });
      }
    }
    provisionals = provisionals.filter((provisional) => {
      const promptEntry = entries.find(
        (entry) => entry.promptId === provisional.promptId,
      );
      if (promptEntry) {
        if (provisional.blockId) {
          livePromptAliases.set(promptEntry.turnId, {
            turnId: promptEntry.turnId,
            blockId: provisional.blockId,
            view: 'live',
          });
        }
        return false;
      }
      return entries.every((entry) => {
        const blockId = liveLocations.get(entry.turnId)?.blockId;
        return !blockId || blockId !== provisional.blockId;
      });
    });
    syncLiveRecordIds();
  }

  // 【補足】ライブウィンドウにあるレコード ID（とプロンプト別名のターン ID）をページテーブルへ伝える。
  // ページテーブル側はこれを使い、過去ページとライブ表示の重複や接続を判定する。
  function syncLiveRecordIds(): void {
    pageTable.setLiveRecordIds([...liveRecordIds, ...livePromptAliases.keys()]);
  }

  // 【補足】インデックスページの追い出し（LRU）。先頭ページ（pinnedHeadStart）と、選択中のターンを含む
  // ページは追い出さない。それでも予算に収まらなければ TurnIndexPageTooLargeError を投げる。
  function evictIndexPages(pinnedHeadStart?: number): void {
    const selectedOrdinal = snapshot.selected?.ordinal;
    const retainedBytes = () =>
      [...pages.values()].reduce(
        (total, page) => total + page.retainedBytes,
        0,
      );
    while (pages.size > maxIndexPages || retainedBytes() > maxIndexBytes) {
      const candidate = [...pages.values()]
        .filter(
          (page) =>
            page.start !== pinnedHeadStart &&
            (selectedOrdinal === undefined ||
              selectedOrdinal < page.start ||
              selectedOrdinal >= page.end),
        )
        .sort((left, right) => left.accessedAt - right.accessedAt)[0];
      if (!candidate) break;
      pages.delete(candidate.start);
    }
    if (pages.size > maxIndexPages || retainedBytes() > maxIndexBytes) {
      throw new TurnIndexPageTooLargeError();
    }
  }

  // 【補足】先頭インデックス取得の失敗処理。巨大セッションなら退避。それ以外は再試行可否を覚え、
  // キャッシュが残っていれば ready のまま、何も無ければ degraded（initial_error）としてエラーを公開する。
  function handleIndexError(error: unknown): void {
    if (
      isTranscriptTooLarge(error) ||
      error instanceof TurnIndexPageTooLargeError
    ) {
      enterTooLargeFallback();
      return;
    }
    headRetryPending = isRetryable(error);
    publish({
      mode: pages.size > 0 ? 'ready' : 'degraded',
      ...(pages.size === 0 ? { fallbackReason: 'initial_error' as const } : {}),
      ...(!snapshot.error || snapshot.error.operation === 'index'
        ? { error: navigationError('index', error) }
        : {}),
    });
  }

  // 【補足】巨大セッション用の退避。以後このセッションではターンナビを使わず（tooLarge は
  // resetForSession まで解除されない）、キャッシュを全部捨てて legacy（too_large）を公開する。
  function enterTooLargeFallback(): void {
    tooLarge = true;
    headRetryPending = false;
    chainEpoch += 1;
    selectionGeneration += 1;
    pages = new Map();
    provisionals = [];
    removedPromptIds.clear();
    livePromptAliases = new Map();
    pageTable.reset();
    publish({
      mode: 'legacy',
      fallbackReason: 'too_large',
      totalTurns: 0,
      selected: undefined,
      error: undefined,
    });
  }

  function newestPage(): InternalIndexPage | undefined {
    return [...pages.values()].sort((left, right) => right.end - left.end)[0];
  }

  // 【補足】序数からインデックスエントリとそのページを探す。見つかったページは LRU 用に accessedAt を更新する。
  function findIndexEntry(
    ordinal: number,
  ):
    | { entry: DaemonSessionTurnIndexEntry; page: InternalIndexPage }
    | undefined {
    for (const page of pages.values()) {
      const entry = page.turns.find((turn) => turn.ordinal === ordinal);
      if (entry) {
        page.accessedAt = ++accessClock;
        return { entry, page };
      }
    }
    return undefined;
  }

  function findLiveLocation(turnId: string): DaemonTurnLocation | undefined {
    return liveLocations.get(turnId) ?? livePromptAliases.get(turnId);
  }

  // 【補足】公開 API。locateViewportOrdinal は locateOrdinal の別名、resolveMessageRecord は
  // scanConversation をレコード指定モードで呼ぶ薄いラッパー。
  return {
    getSnapshot: () => snapshot,
    getViewportSnapshot: () => viewportSnapshot,
    hasLiveOverlap,
    captureLiveBoundary: () =>
      options.captureLiveBoundary?.() ?? {
        reachable: false,
        isCurrent: () => false,
      },
    openBeforeLive,
    setViewportAnchor: (viewportId, pageId) => {
      pageTable.setViewportAnchor(viewportId, pageId);
      if (pageId) pageTable.clearSelection();
    },
    loadViewportBoundary,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    configure,
    observeLiveBlocks,
    recordPromptAdmitted,
    recordPromptRemoved,
    handleSessionEvent,
    loadOrdinal,
    locateOrdinal,
    locateViewportOrdinal: locateOrdinal,
    scanConversation,
    resolveMessageRecord: async (recordId, request) =>
      (await scanConversation('', request, recordId)).hits[0],
    locateViewportSearchHit,
    refreshHead,
    loadOlder: (rangeId) => loadBoundary(rangeId, 'older'),
    loadNewer: (rangeId) => loadBoundary(rangeId, 'newer'),
    retry,
  };
}

function publicIndexPage(page: InternalIndexPage): DaemonTurnIndexPage {
  const { accessedAt: _accessedAt, ...value } = page;
  return Object.freeze(value);
}

function indexedEntries(
  pages: ReadonlyMap<number, InternalIndexPage>,
): Map<number, DaemonSessionTurnIndexEntry> {
  const entries = new Map<number, DaemonSessionTurnIndexEntry>();
  for (const page of pages.values()) {
    for (const turn of page.turns) entries.set(turn.ordinal, turn);
  }
  return entries;
}

// 【補足】daemon から来たインデックス応答の妥当性検査（信頼しすぎない防御的チェック）。
// セッション ID・snapshot の一致、start/totalTurns が非負整数、範囲内、ページサイズ以下、turnId の重複無し、
// 序数が start から連番、を満たさなければ例外にする。
function validateIndexResponse(
  response: DaemonSessionTurnIndexPage,
  sessionId: string | undefined,
  expectedSnapshot: string | undefined,
  maxPageSize: number,
): void {
  if (
    !sessionId ||
    response.sessionId !== sessionId ||
    (expectedSnapshot !== undefined &&
      response.snapshot !== expectedSnapshot) ||
    response.snapshot.length === 0 ||
    !Number.isInteger(response.start) ||
    response.start < 0 ||
    !Number.isInteger(response.totalTurns) ||
    response.totalTurns < 0 ||
    response.start + response.turns.length > response.totalTurns ||
    response.turns.length > maxPageSize ||
    new Set(response.turns.map((turn) => turn.turnId)).size !==
      response.turns.length ||
    response.turns.some(
      (turn, index) =>
        turn.ordinal !== response.start + index || turn.turnId.length === 0,
    )
  ) {
    throw new Error('Invalid turn-index response');
  }
}

function validateTranscriptResponse(
  response: DaemonSessionTranscriptPage,
  sessionId: string | undefined,
): void {
  if (
    !sessionId ||
    response.sessionId !== sessionId ||
    (response.hasMore && !response.nextCursor)
  ) {
    throw new Error('Invalid transcript page response');
  }
}

// 【補足】インデックスページのメモリ使用量のおおまかな見積もり。JS の文字列は UTF-16 なので
// 1 文字 2 バイトで数え、オブジェクトの固定オーバーヘッドを定数（128 / 96）で加算している。
function estimateIndexPageBytes(response: DaemonSessionTurnIndexPage): number {
  let bytes = 128 + response.snapshot.length * 2;
  for (const turn of response.turns) {
    bytes +=
      96 +
      turn.turnId.length * 2 +
      turn.label.length * 2 +
      (turn.promptId?.length ?? 0) * 2 +
      (turn.timestamp?.length ?? 0) * 2 +
      (turn.detail?.length ?? 0) * 2;
  }
  return bytes;
}

function locationsEqual(
  left: ReadonlyMap<string, DaemonTurnLocation>,
  right: ReadonlyMap<string, DaemonTurnLocation>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    const other = right.get(key);
    if (!other || other.blockId !== value.blockId) return false;
  }
  return true;
}

function assertOrdinal(ordinal: number): void {
  if (!Number.isInteger(ordinal) || ordinal < 0) {
    throw new Error('Turn ordinal must be a non-negative integer');
  }
}

// 【補足】provisional ターンのラベルを 1 行に詰め、160 文字（コードポイント単位）を超えたら「…」で切る。
// Array.from で分割するのは、絵文字などのサロゲートペアを途中で切らないため。
function compactLabel(label: string): string {
  const compacted = label.replace(/\s+/gu, ' ').trim();
  const codePoints = Array.from(compacted);
  return codePoints.length <= 160
    ? compacted
    : `${codePoints.slice(0, 159).join('')}…`;
}

function navigationError(
  operation: DaemonTurnNavigationError['operation'],
  error: unknown,
  retryable = isRetryable(error),
  rangeId?: string,
  ordinal?: number,
): DaemonTurnNavigationError {
  return Object.freeze({
    operation,
    message: error instanceof Error ? error.message : String(error),
    retryable,
    ...(rangeId ? { rangeId } : {}),
    ...(ordinal !== undefined ? { ordinal } : {}),
  });
}

// 【補足】再試行してよいエラーか。サイズ超過エラーは不可。HTTP ステータスが無い（通信エラー等）、
// 408（タイムアウト）、409（競合）、429（レート制限）、5xx（サーバーエラー）は再試行可能とする。
function isRetryable(error: unknown): boolean {
  if (
    error instanceof HistoricalTranscriptPageTooLargeError ||
    error instanceof TurnIndexPageTooLargeError
  ) {
    return false;
  }
  const status = extractHttpStatus(error);
  return (
    status === undefined ||
    status === 408 ||
    status === 409 ||
    status === 429 ||
    status >= 500
  );
}

function validateHistoricalResponse(
  response: DaemonSessionTranscriptPage,
  sessionId: string | undefined,
): void {
  validateTranscriptResponse(response, sessionId);
  if (response.partial || response.replayError) {
    throw new Error(
      response.replayError ?? 'Historical transcript page was partial',
    );
  }
}

// 【補足】daemon が「トランスクリプトが大きすぎる」（HTTP 413 + code 'transcript_too_large'）と返したか。
// true なら too_large フォールバックの対象。
function isTranscriptTooLarge(error: unknown): boolean {
  return (
    extractHttpStatus(error) === 413 &&
    getErrorCode(error) === 'transcript_too_large'
  );
}

// 【補足】エラーオブジェクトの body.code を安全に取り出す。`'body' in error` などの in 演算子による
// 絞り込みで、unknown 型から段階的に型を確かめている（Java の instanceof チェックの連鎖に近い）。
function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const body = 'body' in error ? error.body : undefined;
  if (typeof body !== 'object' || body === null || !('code' in body)) {
    return undefined;
  }
  return typeof body.code === 'string' ? body.code : undefined;
}
