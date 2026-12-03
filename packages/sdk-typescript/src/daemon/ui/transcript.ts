/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）から届く UI イベント（DaemonUiEvent）の列を、
// 画面に並べる「トランスクリプト（会話履歴）ブロック」の状態 DaemonTranscriptState に畳み込む
// リデューサー（reducer）。React の useReducer / Redux と同じく「旧状態 + イベント → 新状態」の純関数で、
// 旧状態は変更せずに新しいスナップショットを返す（イミュータブル更新）。
// - 主な入口: reduceDaemonTranscriptEvents()（イベント列の適用）、createDaemonTranscriptState()（初期状態）、
//   appendLocalUserTranscriptMessage()（送信直後のユーザー発言を楽観的に追加）。
// - 主な呼び出し元: 同ディレクトリの store.ts（イベント購読してストア状態を更新）、index.ts 経由で SDK 利用者
//   （Web UI / VS Code 拡張など）。ブロックの描画は render.ts 等が担当する。
// - ブロックの種類: user / assistant / thought（思考）/ tool / shell / permission（承認要求）/ status 等。
// - 長時間セッションでメモリが無限に増えないよう、ブロック数と推定バイト数で古いブロックを削る（trim）。
// - 性能のため Copy-on-Write（COW、書き込み時コピー）で、変更のない配列・索引は前スナップショットと共有する。

import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '../session-agents.js';
import type {
  DaemonPromptCancelledTranscriptBlock,
  DaemonResourceLink,
  DaemonShellTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonTextDeltaMeta,
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptReducerOptions,
  DaemonTranscriptState,
  DaemonUiEvent,
  DaemonUiStatusEvent,
  DaemonUiTextEvent,
  DaemonUnrecognizedDiagnostic,
  DaemonUnrecognizedDiagnosticReason,
  DaemonUserShellTranscriptBlock,
} from './types.js';
import {
  DAEMON_PLAN_TOOL_CALL_ID,
  isUnrecognizedDiagnosticReason,
} from './types.js';
import {
  createDaemonToolPreview,
  createDaemonToolResultPreview,
} from './toolPreview.js';
import { detachString, getFirstString, isRecord } from './utils.js';

// 【補足】保持するブロック数の既定上限。超えた分は古い順に削除される（maxBlocks オプションで変更可）。
const DEFAULT_MAX_BLOCKS = 1_000;
/**
 * Byte budget for retained transcript blocks. Blocks carry raw tool payloads
 * (up to the daemon's per-frame cap each), so the block-count window alone
 * does not bound memory; trimming evicts the oldest blocks until the running
 * estimate is back under this budget. The ceiling is therefore budget + one
 * worst-case block.
 *
 * 日本語
 * 保持するトランスクリプトブロックのバイト予算（既定 128 MiB）。ブロックはツールの生ペイロード
 * （1 つあたりデーモンの 1 フレーム上限まで）を抱えるため、ブロック数の上限だけではメモリを抑えきれない。
 * 削減処理（trim）は、推定バイト数の累計がこの予算を下回るまで最も古いブロックから追い出す。
 * したがって実際の上限は「予算 + 最悪ケースのブロック 1 つ分」となる。
 */
const DEFAULT_MAX_RETAINED_BYTES = 128 * 1024 * 1024;
/**
 * Cap for the `unrecognizedDiagnostics` sidechannel. Forward-compat noise
 * must stay inspectable without growing unboundedly in long sessions.
 *
 * 日本語
 * サイドチャネル `unrecognizedDiagnostics`（未知イベント等の診断情報）の件数上限。
 * 前方互換（forward-compat）のために生じるノイズは調査できるよう残したいが、
 * 長いセッションで際限なく増えてはならない。
 */
export const UNRECOGNIZED_DIAGNOSTICS_LIMIT = 50;
// 【補足】番兵（sentinel）値。trim でブロックが削除された後も「この toolCallId / requestId の
// ブロックは存在したが削除済み」と区別できるよう、索引の値をこの特別な ID に置き換える。
// これが無いと、削除後に届いた更新イベントで同じツールのブロックが新規に作り直されてしまう。
const TRIMMED_TOOL_BLOCK_ID = '__trimmed_tool_block__';
const TRIMMED_PERMISSION_BLOCK_ID = '__trimmed_permission_block__';

/**
 * True when a `toolBlockByCallId` entry is the trimmed-block sentinel (the
 * original block was evicted by retention trimming). Lets consumers merge a
 * pagination-resurrected real mapping without letting the stale sentinel win.
 *
 * 日本語
 * `toolBlockByCallId` のエントリが「削除済みブロック」の番兵なら true（元のブロックは保持量の削減で
 * 追い出された）。利用側が、ページング（過去履歴の読み込み）で復活した本物の対応付けをマージする際に、
 * 古い番兵の方が勝ってしまわないようにするために使う。
 */
export function isTrimmedToolBlockId(blockId: string | undefined): boolean {
  return blockId === TRIMMED_TOOL_BLOCK_ID;
}

/**
 * True when a `permissionBlockByRequestId` entry is the trimmed-block
 * sentinel (the original block was evicted by retention trimming). Lets
 * consumers merge a pagination-resurrected real mapping without letting the
 * stale sentinel win.
 *
 * 日本語
 * `permissionBlockByRequestId` のエントリが「削除済みブロック」の番兵なら true。
 * 用途は isTrimmedToolBlockId と同じく、ページングで復活した本物の対応付けを古い番兵より優先させるため。
 */
export function isTrimmedPermissionBlockId(
  blockId: string | undefined,
): boolean {
  return blockId === TRIMMED_PERMISSION_BLOCK_ID;
}
// 【補足】各種上限:
// - MAX_TEXT_BLOCK_LENGTH: 1 つのテキストブロックの最大文字数。超えたら TEXT_TRUNCATED_SUFFIX を付けて打ち切る。
// - MAX_PENDING_TOOL_NAMES: ブロック作成前に届いたツール名を一時保持する件数の上限。
// - MAX_CLONE_DEPTH: rawInput 等を複製する際の再帰深さ上限。
// truncationCallbacks は、状態オブジェクトごとに onTruncation コールバックを紐づける WeakMap。
// 状態本体にプロパティとして持たせない（シリアライズ対象にしない）ための工夫で、状態が GC されれば自動で消える。
const MAX_TEXT_BLOCK_LENGTH = 100_000;
const TEXT_TRUNCATED_SUFFIX = '\n[truncated]\n';
const MAX_PENDING_TOOL_NAMES = 256;
const MAX_CLONE_DEPTH = 16;
const truncationCallbacks = new WeakMap<
  DaemonTranscriptState,
  NonNullable<DaemonTranscriptReducerOptions['onTruncation']>
>();
type TimestampFormatOptions = {
  locale?: string;
  timeZone?: string;
  timeStyle?: 'short' | 'medium' | 'long' | 'full';
  dateStyle?: 'short' | 'medium' | 'long' | 'full';
};
// 【補足】Intl.DateTimeFormat の生成は比較的重いので、書式オプションごとにキャッシュして再利用する。
const timestampFormatterCache = new Map<string, Intl.DateTimeFormat>();

// 【補足】空のトランスクリプト状態を作る。store.ts などが最初に 1 回呼ぶ。
// 各 *ByCallId / *ByParent は「ID → ブロック ID」の索引で、イベントから対象ブロックを O(1) で引くために使う。
// onTruncation（打ち切り発生の通知コールバック）は状態本体ではなく truncationCallbacks に登録する。
export function createDaemonTranscriptState(
  opts: DaemonTranscriptReducerOptions = {},
): DaemonTranscriptState {
  const state: DaemonTranscriptState = {
    blocks: [],
    blockIndexById: createIndex(),
    toolBlockByCallId: createIndex(),
    pendingToolNameByCallId: createIndex(),
    trimmedToolNotificationByCallId: createIndex(),
    permissionBlockByRequestId: createIndex(),
    activeAssistantBlockByParent: createIndex(),
    activeThoughtBlockByParent: createIndex(),
    // PR-E sidechannel: track current tool / approval mode / progress
    // （PR-E のサイドチャネル: 実行中ツール / 承認モード / 進捗を追跡する）
    toolProgress: createIndex(),
    unrecognizedDiagnostics: [],
    awaitingResync: false,
    resyncRequiredCount: 0,
    nextOrdinal: 1,
    now: opts.now ?? Date.now(),
    maxBlocks: opts.maxBlocks ?? DEFAULT_MAX_BLOCKS,
    retainedBytes: 0,
    maxRetainedBytes: opts.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES,
    retainSubagentBlocks: opts.retainSubagentBlocks ?? true,
  };
  if (opts.onTruncation) truncationCallbacks.set(state, opts.onTruncation);
  return state;
}

/**
 * Tool statuses that count as "in-flight" — when one of these is set, the
 * tool block is considered active and `state.currentToolCallId` mirrors
 * its id. Closed list; daemon-side may emit other status values (e.g.,
 * future `'paused'`) — those are NOT treated as in-flight here.
 *
 * 日本語
 * 「実行中（in-flight）」とみなすツールの状態。これらのいずれかが設定されているとツールブロックは
 * アクティブ扱いとなり、`state.currentToolCallId` がその ID を反映する。閉じた一覧であり、
 * デーモン側が他の状態値（例: 将来の `'paused'`）を送ってきても、ここでは実行中として扱わない。
 */
const IN_FLIGHT_TOOL_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'confirming',
  'running',
  'in_progress',
]);

/**
 * Tool statuses that terminate the in-flight phase. Any other status
 * (including unknown future ones) keeps the tool considered in-flight,
 * which is the forward-compat-friendly default — the alternative would
 * silently mark unknown states as terminal.
 *
 * 日本語
 * 実行中フェーズを終わらせる（終端の）ツール状態。それ以外の状態（将来の未知の状態を含む）では
 * ツールは実行中のままとみなされる。これは前方互換に優しい既定値であり、逆にすると未知の状態を
 * 黙って終端扱いしてしまう。
 * 【補足】キャンセル伝播（propagateCancellationToInFlightTools）などで「まだ終わっていないツール」を
 * 判定するのに使われる。
 */
const TERMINAL_TOOL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'success',
  'failed',
  'error',
  'canceled',
  'cancelled',
]);
// 【補足】再同期待ち（awaitingResync）の間でも処理を通すイベント種別。
// それ以外のイベントは applyDaemonTranscriptEvent で破棄される（状態の整合性が保証できないため）。
const RESYNC_PASSTHROUGH_TYPES: ReadonlySet<string> = new Set([
  'session.state_resync_required',
  'assistant.done',
  'status',
  'debug',
  'error',
]);

// 【補足】ユーザーが送信したメッセージを、デーモンからのエコーを待たずにローカルで即座に
// ユーザーブロックとして追加する（楽観的更新）。画像・ファイル添付も同じブロックに載せる。
// 直前のアシスタント応答は finishAssistant で確定させ、以後の user.*.delta はこのブロックに合流する。
export function appendLocalUserTranscriptMessage(
  state: DaemonTranscriptState,
  text: string,
  opts: DaemonTranscriptReducerOptions & {
    images?: Array<{ data: string; mimeType: string }>;
    files?: Array<{
      name: string;
      mimeType: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
    }>;
    meta?: DaemonTextDeltaMeta;
  } = {},
): DaemonTranscriptState {
  const next = cloneTranscriptState(state, opts);
  finishAssistant(next);
  const block = createTextBlock(
    next,
    'user',
    text,
    undefined,
    undefined,
    opts.meta,
  );
  if (opts.images && opts.images.length > 0) {
    (block as DaemonTextTranscriptBlock).images = [...opts.images];
  }
  if (opts.files && opts.files.length > 0) {
    (block as DaemonTextTranscriptBlock).files = [...opts.files];
  }
  appendBlock(next, block);
  next.activeUserBlockId = block.id;
  return trimTranscriptState(next);
}

// Freeze retained COW collections at the dispatch boundary to catch consumers
// that mutate a shared snapshot (see reduceDaemonTranscriptEvents). This is a
// dev/CI safety net; the reducer's own ownership discipline does not depend on
// it, so skip the O(blocks) freeze in production. App bundlers statically
// replace `process.env.NODE_ENV`, folding the check to `false`. The `typeof
// process` guard keeps an unbundled browser consumer from throwing a
// ReferenceError —
// this module sits on the browser-hostile `daemon/ui` surface and Vite lib
// builds preserve `process.env.NODE_ENV` in their output — matching the
// existing SDK idiom (see ProcessTransport, cliPath).
//
// 日本語
// 共有スナップショットを書き換えてしまう利用側のバグを検出するため、ディスパッチ境界で
// 保持中の COW コレクションを凍結（Object.freeze）する（reduceDaemonTranscriptEvents 参照）。
// これは開発/CI 用の安全網であり、リデューサー自身の所有権の規律はこれに依存しないので、
// 本番では O(ブロック数) の凍結処理を省く。アプリのバンドラーは `process.env.NODE_ENV` を静的に
// 置換するため、この判定は `false` に畳み込まれる。`typeof process` のガードは、バンドルしない
// ブラウザ利用者で ReferenceError が出ないようにするため。このモジュールはブラウザと相性の悪い
// `daemon/ui` 側にあり、Vite のライブラリビルドは `process.env.NODE_ENV` を出力に残すので、
// 既存の SDK の慣例（ProcessTransport, cliPath 参照）に合わせている。
const FREEZE_TRANSCRIPT_COLLECTIONS =
  typeof process !== 'undefined' && process.env.NODE_ENV !== 'production';

// 【補足】このファイルのメイン API。イベント列をまとめて状態に適用し、新しい状態を返す。
// store.ts がデーモンからイベントを受け取るたび（バッチ単位）に呼ぶ。
// 手順:
//   1. イベントが無ければ同じ状態をそのまま返す（参照が同じなので UI の再描画も起きない）。
//   2. shareSideIndexes を判定: すべてがサブエージェント外のテキスト差分（ストリーミング中の
//      最頻ケース）で、かつブロック上限を超えない場合は、索引類のコピーを省略して共有する（高速化）。
//   3. cloneTranscriptState で浅いコピーを作り、各イベントを applyDaemonTranscriptEvent で適用。
//   4. trimTranscriptState で上限超過分の古いブロックを削る。
//   5. 開発時のみ、共有されうるコレクションを凍結して外部からの書き換えを検出する。
export function reduceDaemonTranscriptEvents(
  state: DaemonTranscriptState,
  events: readonly DaemonUiEvent[],
  opts: DaemonTranscriptReducerOptions = {},
): DaemonTranscriptState {
  if (events.length === 0) return state;
  const maxBlocks = opts.maxBlocks ?? state.maxBlocks;
  const shareSideIndexes =
    state.blocks.length + events.length <= maxBlocks &&
    events.every(
      (event) =>
        (event.type === 'assistant.text.delta' ||
          event.type === 'thought.text.delta') &&
        event.parentToolCallId === undefined,
    );
  const next = cloneTranscriptState(state, opts, shareSideIndexes);
  for (const event of events) applyDaemonTranscriptEvent(next, event);
  const result = trimTranscriptState(next, shareSideIndexes);
  // With lazy COW, these collections can be shared across snapshots. Freeze
  // them at the dispatch boundary so external in-place mutation throws in
  // strict mode instead of poisoning every snapshot sharing the reference.
  // （遅延 COW により、これらのコレクションは複数のスナップショット間で共有されうる。
  // ディスパッチ境界で凍結しておけば、外部による直接の書き換えは strict モードで例外になり、
  // 同じ参照を共有する全スナップショットを黙って汚染する事態を防げる。）
  if (FREEZE_TRANSCRIPT_COLLECTIONS) {
    Object.freeze(result.blocks);
    Object.freeze(result.blockIndexById);
    Object.freeze(result.toolBlockByCallId);
    Object.freeze(result.pendingToolNameByCallId);
    Object.freeze(result.activeAssistantBlockByParent);
    Object.freeze(result.activeThoughtBlockByParent);
    Object.freeze(result.trimmedToolNotificationByCallId);
    Object.freeze(result.permissionBlockByRequestId);
    for (const progress of Object.values(result.toolProgress)) {
      Object.freeze(progress);
    }
    Object.freeze(result.toolProgress);
  }
  return result;
}

// 【補足】オフライン表示（保存済み履歴の閲覧など、ライブ接続がない状態）用に状態を確定させる。
// ストリーミング中扱いのアシスタントブロックを閉じ、アクティブなユーザーブロックも解除する。
// 【推測】chat-record-transcript.ts などの履歴再構築の最後に使われる。
export function finalizeOfflineDaemonTranscriptState(
  state: DaemonTranscriptState,
): DaemonTranscriptState {
  const next = cloneTranscriptState(state, { now: 0 });
  finishAssistant(next);
  next.activeUserBlockId = undefined;
  Object.freeze(next.blocks);
  Object.freeze(next.blockIndexById);
  return next;
}

// 【補足】ブロック配列から「ブロック ID → 配列の添字」の索引を作り直す。
// ブロックの並べ替えや削除で添字がずれた後に使う。
export function rebuildDaemonTranscriptBlockIndex(
  blocks: readonly DaemonTranscriptBlock[],
): Record<string, number> {
  const blockIndexById = createIndex<number>();
  blocks.forEach((block, index) => {
    blockIndexById[block.id] = index;
  });
  return blockIndexById;
}

// 【補足】画像・ファイル・リソースリンクの添付イベントを載せるユーザーブロックを決める。
// 現在アクティブなユーザーブロックが同じ元レコード（sourceRecordIds）・同じプロンプトに属するなら
// それを再利用し、そうでなければ新しい空のユーザーブロックを作る。
// これにより「テキスト + 添付」が 1 つの発言としてまとまって表示される。
function userBlockForAttachment(
  next: DaemonTranscriptState,
  event: Extract<
    DaemonUiEvent,
    {
      type: 'user.image.delta' | 'user.file.delta' | 'user.resource_link.delta';
    }
  >,
): DaemonTextTranscriptBlock {
  const activeUserIndex = next.activeUserBlockId
    ? next.blockIndexById[next.activeUserBlockId]
    : undefined;
  const activeUser =
    activeUserIndex !== undefined ? next.blocks[activeUserIndex] : undefined;
  if (
    activeUser?.kind === 'user' &&
    stringArraysEqual(activeUser.sourceRecordIds, event.sourceRecordIds) &&
    (activeUser.promptId === undefined ||
      event.promptId === undefined ||
      activeUser.promptId === event.promptId)
  ) {
    const block = getWritableBlockById(next, activeUser.id);
    if (block?.kind === 'user') {
      if (block.promptId === undefined && event.promptId !== undefined) {
        const bytesBefore = estimateBlockBytes(block);
        block.promptId = event.promptId;
        next.retainedBytes += estimateBlockBytes(block) - bytesBefore;
      }
      return block;
    }
  }
  const block = createTextBlock(
    next,
    'user',
    '',
    event.eventId,
    event.serverTimestamp,
    event.meta,
    event.sourceRecordIds,
    event.promptId,
    event.segmentId,
  ) as DaemonTextTranscriptBlock;
  appendBlock(next, block);
  next.activeUserBlockId = block.id;
  return block;
}

// 【補足】イベント 1 件を状態 next に適用する（next は複製済みの書き込み可能な状態なので直接変更してよい）。
// event.type で分岐する巨大な switch で、各ケースが対応するヘルパー関数に処理を委ねる。
// DaemonUiEvent は type をタグにした判別可能ユニオン（discriminated union）なので、各 case 内では
// TypeScript が event の型を自動で絞り込む（Java の sealed interface + パターンマッチに近い）。
function applyDaemonTranscriptEvent(
  next: DaemonTranscriptState,
  event: DaemonUiEvent,
): void {
  if (event.eventId !== undefined) {
    next.lastEventId = Math.max(next.lastEventId ?? 0, event.eventId);
  }
  if (
    next.awaitingResync &&
    !RESYNC_PASSTHROUGH_TYPES.has(event.type) &&
    !(event.type === 'session.rewound' && event.replay !== undefined)
  ) {
    // Diagnostic for the "permanently frozen
    // transcript" case. Without this log, consumers debugging a stuck UI
    // had no signal that events were being dropped. The latch is
    // intentional — daemon's `state_resync_required` means the SSE ring
    // evicted past our cursor, and we cannot safely continue without an
    // explicit re-sync (typically via session reconnect with new id).
    // But silent drop made diagnosis difficult. Use console.warn (not
    // console.error) so it surfaces in DevTools but doesn't escalate as
    // an uncaught issue. Throttled at the call site is the consumer's
    // job — this fires once per dropped event.
    //
    // 日本語
    // 「トランスクリプトが永久に固まった」ケースのための診断ログ。このログが無いと、固まった UI を
    // 調査する利用者には、イベントが捨てられているという手がかりが何も無かった。このラッチ（一度立つと
    // 戻らないフラグ）は意図的なもの。デーモンの `state_resync_required` は SSE のリングバッファが
    // こちらのカーソル位置より古い分を追い出したことを意味し、明示的な再同期（通常は新しい ID での
    // セッション再接続）なしには安全に続行できない。ただし黙って捨てると診断が難しかった。
    // DevTools には出るが未捕捉の問題として扱われないよう console.error ではなく console.warn を使う。
    // 間引き（throttle）は呼び出し側＝利用者の責務で、ここでは捨てたイベント 1 件ごとに 1 回出す。
    if (typeof console !== 'undefined') {
      // eslint-disable-next-line no-console -- intentional diagnostic for awaitingResync silent-drop
      console.warn?.(
        `[daemon-ui] dropping event \`${event.type}\` while awaitingResync; ` +
          `state may be stale until session reconnect (lastResyncRequired: ${
            next.lastResyncRequired
              ? JSON.stringify(next.lastResyncRequired)
              : 'unknown'
          })`,
      );
    }
    return;
  }

  switch (event.type) {
    case 'user.shell.command':
      next.pendingUserShellCommand = {
        command: event.command,
        ...(event.cwd ? { cwd: event.cwd } : {}),
      };
      break;
    case 'user.text.delta':
      if (!next.activeUserBlockId) {
        next.lastFollowupSuggestion = undefined;
      }
      appendTextDelta(next, 'user', 'activeUserBlockId', event.text, event);
      break;
    case 'user.image.delta': {
      const block = userBlockForAttachment(next, event);
      // Measure the retained block before the write path clones it (same
      // pattern as upsertToolBlock) so merged attachments stay counted
      // against the byte budget.
      // （書き込み経路でブロックが複製される前に保持中ブロックのサイズを測る（upsertToolBlock と同じ方式）。
      // こうすることで、マージした添付分もバイト予算に正しく計上される。）
      const bytesBefore = estimateBlockBytes(block);
      if (event.meta) block.meta = { ...block.meta, ...event.meta };
      block.images = [
        ...(block.images ?? []),
        {
          data: event.data,
          mimeType: event.mimeType,
          ...(event.attachmentId ? { attachmentId: event.attachmentId } : {}),
        },
      ];
      next.retainedBytes += estimateBlockBytes(block) - bytesBefore;
      break;
    }
    case 'user.file.delta': {
      const fileBlock = userBlockForAttachment(next, event);
      const fileBytesBefore = estimateBlockBytes(fileBlock);
      if (event.meta) fileBlock.meta = { ...fileBlock.meta, ...event.meta };
      fileBlock.files = [
        ...(fileBlock.files ?? []),
        {
          name: event.name,
          mimeType: event.mimeType,
          attachmentId: event.attachmentId,
        },
      ];
      next.retainedBytes += estimateBlockBytes(fileBlock) - fileBytesBefore;
      break;
    }
    case 'user.resource_link.delta': {
      const block = userBlockForAttachment(next, event);
      const bytesBefore = estimateBlockBytes(block);
      if (event.meta) block.meta = { ...block.meta, ...event.meta };
      const links = block.resourceLinks ?? [];
      const index = links.findIndex(
        (link) => link.uri === event.resourceLink.uri,
      );
      const resourceLink = mergeResourceLink(links[index], event.resourceLink);
      block.resourceLinks =
        index < 0
          ? [...links, resourceLink]
          : links.map((link, position) =>
              position === index ? resourceLink : link,
            );
      block.updatedAt = next.now;
      if (event.eventId !== undefined) block.eventId = event.eventId;
      next.retainedBytes += estimateBlockBytes(block) - bytesBefore;
      break;
    }
    case 'assistant.text.delta':
      // 【補足】parentToolCallId 付き＝サブエージェント内部の出力。retainSubagentBlocks が false なら
      // メインのトランスクリプトには載せずに捨てる（thought / tool.update も同様）。
      if (event.parentToolCallId && !next.retainSubagentBlocks) break;
      appendTextDelta(
        next,
        'assistant',
        'activeAssistantBlockId',
        event.text,
        event,
      );
      break;
    case 'assistant.done':
      // 【補足】ターン終了。正常終了（end_turn）で分岐レコード ID（branchRecordId）があれば、
      // そのプロンプトの最後の表示中アシスタントブロックに紐づける（会話の分岐・巻き戻し機能で使う）。
      if (
        event.branchRecordId &&
        event.promptId &&
        event.reason === 'end_turn'
      ) {
        const assistant = getWritableBlockById(
          next,
          findFinalVisibleAssistantForPrompt(next, event.promptId),
        );
        if (assistant?.kind === 'assistant') {
          assistant.branchRecordId = event.branchRecordId;
          assistant.sourceRecordIds = unionStrings(
            assistant.sourceRecordIds,
            event.sourceRecordIds,
          );
        }
      }
      finishAssistant(next, event);
      // PR-E cancellation propagation: when the assistant turn ENDS
      // abnormally, any in-flight tool block whose status the daemon
      // never updated to a terminal state would otherwise spin forever.
      // Force them to 'cancelled' so renderers can clear spinners.
      //
      // Scope this to application-layer
      // terminations only. Transport-layer events (`stream_ended`,
      // `reconnected`) are NOT cancellations — the tool is still
      // running on the daemon side. Marking it cancelled here causes a
      // visible spinner-to-red flash when SSE replay later corrects
      // status back to `running`. Leave in-flight tools untouched for
      // those reasons; the post-reconnect `tool_call_update` stream
      // will deliver the real terminal status.
      //
      // 日本語
      // PR-E のキャンセル伝播: アシスタントのターンが異常終了したとき、デーモンが終端状態へ更新して
      // くれなかった実行中ツールブロックは、そのままではスピナーが永遠に回り続ける。
      // 描画側がスピナーを消せるよう、強制的に 'cancelled' にする。
      //
      // これはアプリケーション層の終了に限定する。トランスポート層のイベント（`stream_ended`、
      // `reconnected`）はキャンセルではなく、デーモン側ではツールはまだ実行中である。ここで
      // キャンセル扱いにすると、後で SSE の再送（replay）が状態を `running` に戻したときに、
      // スピナー→赤（失敗表示）→スピナーという目に見えるちらつきが起きる。そうした理由のときは
      // 実行中ツールに触れず、再接続後の `tool_call_update` ストリームが本当の終端状態を届けるのを待つ。
      if (event.reason === 'cancelled' || event.reason === 'error') {
        propagateCancellationToInFlightTools(next);
      }
      break;
    case 'assistant.usage':
      // 【補足】トークン使用量。サブエージェントのブロックを保持しない設定なら、使用量を親ツールブロックに集約する。
      if (isSubagentUsageDuplicate(next, event)) break;
      if (event.parentToolCallId && !next.retainSubagentBlocks) {
        applySubagentUsageToParentTool(next, event);
      } else {
        applyAssistantUsage(next, event);
      }
      break;
    case 'thought.text.delta':
      if (event.parentToolCallId && !next.retainSubagentBlocks) break;
      appendTextDelta(
        next,
        'thought',
        'activeThoughtBlockId',
        event.text,
        event,
      );
      break;
    case 'tool.update':
      if (event.parentToolCallId && !next.retainSubagentBlocks) {
        discardToolBlock(next, event.toolCallId);
        break;
      }
      upsertToolBlock(next, event);
      break;
    case 'shell.output':
      appendShellBlock(next, event);
      break;
    case 'user.shell.output':
      appendUserShellBlock(next, event);
      break;
    case 'permission.request':
      upsertPermissionBlock(next, event);
      break;
    case 'permission.resolved':
      resolvePermissionBlock(next, event);
      break;
    case 'model.changed':
      appendStatusBlock(
        next,
        'status',
        `Model switched: ${event.modelId}`,
        event,
      );
      break;
    case 'status':
    case 'debug':
      if (isUnrecognizedDiagnostic(event)) {
        appendUnrecognizedDiagnostic(next, event);
        break;
      }
      appendStatusBlock(next, event.type, event.text, event, {
        clearActiveText: event.clearActiveText,
      });
      break;
    case 'error':
      appendStatusBlock(next, event.type, event.text, event);
      break;
    // Session-meta / workspace / auth events do NOT push transcript blocks.
    // Renderers subscribe to the store and select them via separate
    // selectors (e.g., `selectApprovalMode`, `selectAvailableCommands`,
    // `selectAuthFlow`) — see `selectors.ts`. They are still observed by
    // the reducer so `lastEventId` advances monotonically, but the
    // chat-stream transcript stays focused on user/assistant/tool/shell/
    // permission content. PRs in the C/D series may opt some of these
    // into transcript projection as structured non-chat blocks.
    //
    // 日本語
    // セッションのメタ情報 / ワークスペース / 認証系のイベントはトランスクリプトにブロックを追加しない。
    // 描画側はストアを購読し、別のセレクター（例: `selectApprovalMode`、`selectAvailableCommands`、
    // `selectAuthFlow`。`selectors.ts` 参照）で取り出す。それでもリデューサーはこれらを受け取るので
    // `lastEventId` は単調に進むが、チャットのトランスクリプト自体は user / assistant / tool / shell /
    // permission の内容に集中させる。C/D 系の PR で、一部を構造化された非チャットブロックとして
    // トランスクリプトに投影するようにするかもしれない。
    case 'session.approval_mode.changed':
      // PR-E sidechannel: mirror the new approval mode onto state so
      // renderers don't have to walk events.
      // （PR-E サイドチャネル: 描画側がイベントをたどらなくて済むよう、新しい承認モードを状態に写す。）
      next.approvalMode = event.next;
      break;
    case 'session.metadata.changed':
    case 'session.artifact.changed':
    case 'session.source.changed':
    case 'session.sub_session_task.changed':
    case 'session.available_commands':
      // Intentional no-op against `blocks[]`.
      // （`blocks[]` に対しては意図的に何もしない。）
      break;
    case 'session.state_resync_required':
      handleStateResyncRequired(next, event);
      break;
    case 'prompt.cancelled':
      // Cross-client: a peer (or this client's own dropped connection)
      // cancelled the active prompt. Clear in-flight tool spinners the
      // same way an `assistant.done(cancelled)` would, so multi-client
      // UIs don't show a tool spinning forever after a peer cancel.
      // Idempotent — safe if the daemon also later emits terminal
      // tool_call_update frames.
      // （クライアント横断: 別クライアント（またはこのクライアント自身の切れた接続）が実行中の
      // プロンプトをキャンセルした。`assistant.done(cancelled)` と同じやり方で実行中ツールの
      // スピナーを消し、複数クライアントの UI で他者のキャンセル後もツールが回り続けないようにする。
      // 冪等なので、デーモンが後から終端の tool_call_update を送ってきても安全。）
      propagateCancellationToInFlightTools(next);
      if (event.reason !== 'forward_failed') {
        appendPromptCancelledBlock(next, event);
      }
      break;
    case 'followup.suggestion':
      // Sidechannel: latest assist hint replaces any prior one for the
      // session. No transcript block — adapters render the suggestion
      // as ghost-text in their input placeholder via the sidechannel
      // selector. Self-invalidated by the adapter on next sendPrompt
      // (no wire round-trip).
      // （サイドチャネル: 最新の補助ヒント（次の入力候補）が、そのセッションの以前のものを置き換える。
      // トランスクリプトブロックは作らず、アダプターがサイドチャネル用セレクター経由で入力欄の
      // プレースホルダーにゴーストテキストとして表示する。次の sendPrompt 時にアダプター自身が
      // 無効化する（通信の往復は不要）。）
      next.lastFollowupSuggestion = {
        suggestion: event.suggestion,
        promptId: event.promptId,
      };
      break;
    case 'session.replay_complete':
      // Sidechannel signal only — consumers read it off the event
      // stream (or `selectors`) to drop a catch-up indicator. No
      // transcript mutation.
      // （サイドチャネル用のシグナルのみ。利用側はイベントストリーム（または `selectors`）から読み取り、
      // 「追いつき中」表示を消すのに使う。トランスクリプトは変更しない。）
      break;
    case 'session.rewound':
      // 【補足】会話の巻き戻し（rewind）。2 通りある:
      //   (a) replay 付き: デーモンが巻き戻し後の履歴イベント列を丸ごと送ってくるので、
      //       現在のブロックを全削除 → replay を再適用 → 再同期待ちも解除、で作り直す。
      //       作り直し後、onTruncation コールバックで「履歴が置き換わった」ことを利用側に通知する。
      //   (b) replay 無し: 指定のユーザーターン番号以降のブロックをローカルで切り落とす。
      if (event.replay !== undefined) {
        const previousLength = next.blocks.length;
        const previousOldestRecordId = next.blocks.find(
          (block) => (block.sourceRecordIds?.length ?? 0) > 0,
        )?.sourceRecordIds?.[0];
        next.awaitingResync = false;
        next.lastResyncRequired = undefined;
        truncateTranscriptBeforeBlock(next, 0, false);
        for (const frame of event.replay)
          applyDaemonTranscriptEvent(next, frame);
        finishAssistant(next);
        next.activeUserBlockId = undefined;
        const callback = truncationCallbacks.get(next);
        // Retention and rewind notifications must observe the installed prefix.
        // （保持量の削減通知と巻き戻し通知は、再構築し終えた後の先頭部分を基準にしなければならない。）
        trimTranscriptState(next);
        if (previousLength > 0) {
          const oldestRetainedRecordId = next.blocks.find(
            (block) => (block.sourceRecordIds?.length ?? 0) > 0,
          )?.sourceRecordIds?.[0];
          callback?.({
            kind: 'blocks',
            oldestRetainedRecordId,
            evictedOldest: oldestRetainedRecordId !== previousOldestRecordId,
            replacedReplay: true,
            blockCount: next.blocks.length,
            retainedBytes: next.retainedBytes,
            maxBlocks: next.maxBlocks,
            maxRetainedBytes: next.maxRetainedBytes,
          });
        }
      } else {
        rewindTranscriptToUserTurn(next, event.targetTurnIndex);
      }
      break;
    case 'session.branched':
      appendStatusBlock(
        next,
        'status',
        `Branched conversation "${event.displayName}". You are now in the branch.`,
        event,
      );
      break;
    case 'workspace.memory.changed':
    case 'workspace.agent.changed':
    case 'workspace.tool.toggled':
    case 'workspace.settings.changed':
    case 'workspace.initialized':
    case 'workspace.mcp.budget_warning':
    case 'workspace.mcp.child_refused':
    case 'workspace.mcp.server_restarted':
    case 'workspace.mcp.server_restart_refused':
    case 'workspace.mcp.server_changed':
    case 'auth.device_flow.started':
    case 'auth.device_flow.throttled':
    case 'auth.device_flow.authorized':
    case 'auth.device_flow.failed':
    case 'auth.device_flow.cancelled':
      // Intentional no-op against `blocks[]`. Sidechannel state machines
      // (introduced in PR-A follow-ups) consume these via `selectors.ts`.
      // （`blocks[]` に対しては意図的に何もしない。サイドチャネルの状態機械（PR-A の後続 PR で導入）が
      // `selectors.ts` 経由でこれらを消費する。）
      break;
    default:
      // Forward compatibility: ignore UI events from a newer daemon SDK that
      // this reducer does not project yet. `lastEventId` was already advanced.
      // （前方互換: このリデューサーがまだ扱わない、新しいデーモン SDK からの UI イベントは無視する。
      // `lastEventId` は関数冒頭で既に進めてある。`void event;` は未使用警告を避けるための式。）
      void event;
  }
}

// 【補足】デーモンが「状態の再同期が必要」と通知してきたときの処理。
// SSE のイベントリングバッファから、こちらが未受信のイベントが既に消えてしまった（取りこぼし発生）場合に届く。
// 1. awaitingResync を立て、以後は RESYNC_PASSTHROUGH_TYPES 以外のイベントを捨てる（整合性が崩れるため）。
// 2. 実行中ツールをキャンセル扱いにしてスピナーを止める。
// 3. 取りこぼした ID 範囲をエラーブロックとして表示する。
// 解除は session.rewound（replay 付き）か、セッション再接続による状態作り直しで行われる。
function handleStateResyncRequired(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'session.state_resync_required' }>,
): void {
  state.awaitingResync = true;
  state.resyncRequiredCount += 1;
  state.lastResyncRequired = {
    reason: event.reason,
    lastDeliveredId: event.lastDeliveredId,
    earliestAvailableId: event.earliestAvailableId,
  };
  propagateCancellationToInFlightTools(state);
  appendStatusBlock(
    state,
    'error',
    `State resync required: ${formatMissedRange(event.lastDeliveredId, event.earliestAvailableId)}.`,
    event,
  );
}

/**
 * Format `missed daemon events X-Y` defensively. The naive formula
 * `lastDeliveredId+1 .. earliestAvailableId-1` produces inverted output
 * for `gap == 0` (next-id-is-next, no actual gap) and confusing
 * single-event range for `gap == 1`. Round all edge cases to natural
 * phrasing so the diagnostic stays readable.
 *
 * 日本語
 * `missed daemon events X-Y`（取りこぼしたデーモンイベントの範囲）を防御的に整形する。
 * 素朴な式 `lastDeliveredId+1 .. earliestAvailableId-1` だと、`gap == 0`（次の ID がそのまま次で、
 * 実際には欠落なし）のとき範囲が逆転し、`gap == 1` のときは 1 件だけの紛らわしい範囲になる。
 * 診断メッセージが読みやすいよう、すべての端のケースを自然な言い回しに丸める。
 * 【補足】例: (5, 6) → 欠落なし、(5, 7) → "missed 1 daemon event (id 6)"、(5, 10) → "missed daemon events 6-9"。
 */
export function formatMissedRange(
  lastDeliveredId: number,
  earliestAvailableId: number,
): string {
  const first = lastDeliveredId + 1;
  const last = earliestAvailableId - 1;
  if (last < first) return 'no events lost (resync requested without gap)';
  if (last === first) return `missed 1 daemon event (id ${first})`;
  return `missed daemon events ${first}-${last}`;
}

// 【補足】セレクター（selector）: 状態から描画に必要な部分を取り出す関数。Redux 由来の慣習。
// selectPendingPermissionBlocks は未解決（resolved 未設定）の承認要求ブロックだけを返す。
// `(block): block is ...` は型ガード（type predicate）で、filter の結果の型を permission ブロックに絞り込む。
export function selectTranscriptBlocks(
  state: DaemonTranscriptState,
): readonly DaemonTranscriptBlock[] {
  return state.blocks;
}

export function selectPendingPermissionBlocks(
  state: DaemonTranscriptState,
): ReadonlyArray<Extract<DaemonTranscriptBlock, { kind: 'permission' }>> {
  return state.blocks.filter(
    (block): block is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
      block.kind === 'permission' && block.resolved === undefined,
  );
}

// 【補足】ストリーミング中のアシスタント/思考ブロックを「確定」させる（streaming=false にする）。
// 描画側はこのフラグでカーソル点滅などのストリーミング表示を止める。
function finalizeStreamingTextBlock(
  state: DaemonTranscriptState,
  blockId: string | undefined,
  event?: DaemonUiEvent,
): void {
  const block = getWritableBlockById(state, blockId);
  if (block?.kind === 'assistant' || block?.kind === 'thought') {
    block.streaming = false;
    block.updatedAt = state.now;
    if (event?.eventId !== undefined) block.eventId = event.eventId;
    // Preserve the text event's own timestamp during history replay; later
    // finalize/status events can be much newer and would skew message times.
    // （履歴の再生中は、テキストイベント自身のタイムスタンプを保つ。後続の確定/ステータスイベントは
    // ずっと新しいことがあり、それを使うとメッセージの時刻がずれてしまう。）
    if (
      block.serverTimestamp === undefined &&
      event?.serverTimestamp !== undefined
    ) {
      block.serverTimestamp = event.serverTimestamp;
    }
  }
}

function clearActiveAssistant(
  state: DaemonTranscriptState,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(state, state.activeAssistantBlockId, event);
  state.activeAssistantBlockId = undefined;
}

/**
 * Fold a round's token usage onto the latest top-level assistant block in the
 * current user turn. A tool update finalizes the active text block before the
 * model stream's trailing usage frame arrives, so the active pointer alone is
 * not sufficient.
 * Subagent usage stays part of the spawning turn's total for compatibility.
 * Summary projections route it to the parent tool before calling this helper.
 *
 * A turn with no preceding top-level assistant text still drops the count
 * rather than crossing a user boundary or minting a stray empty block.
 *
 * 日本語
 * 1 ラウンド分のトークン使用量を、現在のユーザーターン内で最新のトップレベル（サブエージェントでない）
 * アシスタントブロックに加算する。モデルのストリーム末尾の使用量フレームが届く前に、ツール更新が
 * アクティブなテキストブロックを確定させてしまうため、アクティブブロックのポインタだけでは足りない。
 * サブエージェントの使用量は互換性のため、それを起動したターンの合計に含めたままにする。
 * 要約表示（サブエージェントブロックを保持しない設定）では、この関数を呼ぶ前に親ツールへ振り分ける。
 *
 * 先行するトップレベルのアシスタントテキストが無いターンでは、ユーザーの境界をまたいだり
 * 不要な空ブロックを作ったりせず、その使用量を捨てる。
 */
function applyAssistantUsage(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'assistant.usage' }>,
): void {
  const activeBlockId =
    state.activeAssistantBlockId ??
    (event.parentToolCallId
      ? undefined
      : latestTopLevelAssistantBlockIdInCurrentTurn(state));
  const block = getWritableBlockById(state, activeBlockId);
  if (!block || block.kind !== 'assistant') return;
  const prev = block.usage;
  block.usage = {
    inputTokens: (prev?.inputTokens ?? 0) + event.usage.inputTokens,
    outputTokens: (prev?.outputTokens ?? 0) + event.usage.outputTokens,
    cachedTokens: (prev?.cachedTokens ?? 0) + (event.usage.cachedTokens ?? 0),
  };
  block.updatedAt = state.now;
}

// 【補足】サブエージェントの使用量イベントが、既にツールブロックの executionSummary（実行サマリー）に
// 集計済みのものと重複しているかを判定する。履歴の再生時などに同じ使用量が二重計上されるのを防ぐ。
// 新しい順にブロックをさかのぼり、同じ元レコード ID を持つツールブロックを探す（トップレベルの
// ユーザーブロックに当たったら現在のターン外なので打ち切る）。
function isSubagentUsageDuplicate(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'assistant.usage' }>,
): boolean {
  if (!event.sourceRecordIds?.length) return false;
  const sourceRecordIds = new Set(event.sourceRecordIds);
  for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
    const block = state.blocks[i]!;
    if (block.kind === 'user' && !block.parentToolCallId) return false;
    if (
      block.kind !== 'tool' ||
      !block.sourceRecordIds?.some((id) => sourceRecordIds.has(id))
    ) {
      continue;
    }
    const rawOutput = isRecord(block.rawOutput) ? block.rawOutput : undefined;
    const summary =
      rawOutput && isRecord(rawOutput['executionSummary'])
        ? rawOutput['executionSummary']
        : undefined;
    // The same record and parent identify an aggregate already on the card,
    // even when merging live usage retained larger counts than this snapshot.
    // （同じレコードかつ同じ親であれば、カード上に既に集計値がある。ライブの使用量をマージした結果、
    // このスナップショットより大きな値が残っている場合でも重複とみなす。）
    if (summary && event.parentToolCallId === block.toolCallId) return true;
    return (
      summary?.['inputTokens'] === event.usage.inputTokens &&
      summary['outputTokens'] === event.usage.outputTokens &&
      (summary['cachedTokens'] ?? 0) === (event.usage.cachedTokens ?? 0)
    );
  }
  return false;
}

function latestTopLevelAssistantBlockIdInCurrentTurn(
  state: DaemonTranscriptState,
): string | undefined {
  for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
    const block = state.blocks[i]!;
    if (block.kind === 'user' && !block.parentToolCallId) return undefined;
    if (block.kind === 'assistant' && !block.parentToolCallId) return block.id;
  }
  return undefined;
}

// 【補足】サブエージェントのブロックを表示しない設定のとき、その使用量を親ツールブロック
// （サブエージェントを起動した Task ツール等）の rawOutput.executionSummary に加算する。
// rawOutput がまだ無ければ { type: 'task_execution', status: 'running' } を仮の土台として作る。
function applySubagentUsageToParentTool(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'assistant.usage' }>,
): void {
  if (!event.parentToolCallId) return;
  const block = getWritableBlockById(
    state,
    state.toolBlockByCallId[event.parentToolCallId],
  );
  if (block?.kind !== 'tool') return;
  const current = isRecord(block.rawOutput) ? block.rawOutput : undefined;
  const currentSummary = isRecord(current?.['executionSummary'])
    ? current['executionSummary']
    : undefined;
  const inputTokens =
    finiteNumber(currentSummary?.['inputTokens']) + event.usage.inputTokens;
  const outputTokens =
    finiteNumber(currentSummary?.['outputTokens']) + event.usage.outputTokens;
  const cachedTokens =
    finiteNumber(currentSummary?.['cachedTokens']) +
    (event.usage.cachedTokens ?? 0);
  block.rawOutput = {
    ...(current ?? { type: 'task_execution', status: 'running' }),
    executionSummary: {
      ...(currentSummary ?? {}),
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
  block.updatedAt = state.now;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function clearActiveThought(
  state: DaemonTranscriptState,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(state, state.activeThoughtBlockId, event);
  state.activeThoughtBlockId = undefined;
}

function clearActiveAssistantForParent(
  state: DaemonTranscriptState,
  parentToolCallId: string,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(
    state,
    state.activeAssistantBlockByParent[parentToolCallId],
    event,
  );
  delete state.activeAssistantBlockByParent[parentToolCallId];
}

function clearActiveThoughtForParent(
  state: DaemonTranscriptState,
  parentToolCallId: string,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(
    state,
    state.activeThoughtBlockByParent[parentToolCallId],
    event,
  );
  delete state.activeThoughtBlockByParent[parentToolCallId];
}

// Keyed (parentToolCallId) and scalar paths are independent, but replacing an
// active assistant/thought with another text kind must finalize the old block
// before clearing its active pointer.
//
// 日本語
// 親ツール ID（parentToolCallId）をキーにした経路と、スカラー（単一ポインタ）の経路は独立している。
// ただし、アクティブなアシスタント/思考ブロックを別種類のテキストで置き換えるときは、
// アクティブポインタを消す前に古いブロックを確定させなければならない。
//
// 【補足】ストリーミングで届くテキスト差分（delta）を既存ブロックに連結するか、新しいブロックを作るかを決める。
//   1. サブエージェント出力（parentToolCallId あり）なら親ごとの索引、そうでなければ state[activeKey] から
//      現在アクティブなブロックを探す。
//   2. 同じ種類で canMergeTextDelta が true なら、そのブロックにテキストを追記して終了。
//   3. 連結できなければ新しいブロックを作り、アクティブポインタを付け替え、他の種類のアクティブブロックを確定させる
//      （例: 思考 → 回答に切り替わったら思考ブロックのストリーミングを終える）。
function appendTextDelta(
  state: DaemonTranscriptState,
  kind: 'user' | 'assistant' | 'thought',
  activeKey:
    | 'activeUserBlockId'
    | 'activeAssistantBlockId'
    | 'activeThoughtBlockId',
  text: string,
  event: DaemonUiEvent,
): void {
  const parentId =
    kind !== 'user' && 'parentToolCallId' in event
      ? (event as DaemonUiTextEvent).parentToolCallId
      : undefined;

  const parentMap =
    parentId != null
      ? kind === 'assistant'
        ? state.activeAssistantBlockByParent
        : kind === 'thought'
          ? state.activeThoughtBlockByParent
          : undefined
      : undefined;

  const effectiveId =
    parentMap && parentId != null ? parentMap[parentId] : state[activeKey];

  const existing = getWritableBlockById(state, effectiveId);
  if (
    existing &&
    existing.kind === kind &&
    canMergeTextDelta(existing, event)
  ) {
    // 【補足】ユーザーブロックで別セグメント（segmentId が異なる）のテキストを連結するときは、
    // どちらの側にも改行が無ければ改行を挟んで、別々の入力がくっついて見えないようにする。
    const separator =
      kind === 'user' &&
      existing.text.length > 0 &&
      text.length > 0 &&
      existing.segmentId !== event.segmentId &&
      !existing.text.endsWith('\n') &&
      !text.startsWith('\n')
        ? '\n'
        : '';
    existing.text = appendBoundedText(state, existing, separator + text);
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    if (event.serverTimestamp !== undefined) {
      existing.serverTimestamp = event.serverTimestamp;
    }
    if ('meta' in event && event.meta) {
      existing.meta = { ...existing.meta, ...event.meta };
    }
    // The merge predicate admits deltas when one side omits `promptId`;
    // backfill so a late exact-promptId lookup (e.g. `assistant.done`
    // attaching the branch checkpoint) still matches the merged block.
    // （連結の判定条件は、片方が `promptId` を持たない差分も受け入れる。後から promptId の完全一致で
    // 検索する処理（例: `assistant.done` が分岐チェックポイントを付ける）が連結済みブロックにも
    // 当たるよう、ここで promptId を補完しておく。）
    if (existing.promptId === undefined && event.promptId !== undefined) {
      existing.promptId = event.promptId;
    }
    if (event.segmentId !== undefined) {
      existing.segmentId = event.segmentId;
    }
    if (kind === 'assistant' && event.branchRecordId) {
      existing.branchRecordId = event.branchRecordId;
    }
    if (kind !== 'user') existing.streaming = true;
    return;
  }
  if (existing?.kind === kind && kind !== 'user') {
    existing.streaming = false;
    existing.updatedAt = state.now;
  }

  const block = createTextBlock(
    state,
    kind,
    text,
    event.eventId,
    event.serverTimestamp,
    'meta' in event ? event.meta : undefined,
    event.sourceRecordIds,
    event.promptId,
    event.segmentId,
  );
  if (kind === 'assistant' && event.branchRecordId) {
    block.branchRecordId = event.branchRecordId;
  }
  if (kind !== 'user') block.streaming = true;
  if (kind === 'thought') block.collapsed = true;
  if (parentId != null) {
    (block as DaemonTextTranscriptBlock).parentToolCallId = parentId;
  }
  const eventAgent =
    'agent' in event ? (event as DaemonUiTextEvent).agent : undefined;
  if (eventAgent) {
    (block as DaemonTextTranscriptBlock).agent = eventAgent;
  }
  appendBlock(state, block);

  if (parentMap && parentId != null) {
    parentMap[parentId] = block.id;
  } else {
    state[activeKey] = block.id;
  }

  if (parentId != null) {
    if (kind === 'assistant') {
      clearActiveThoughtForParent(state, parentId);
    }
    if (kind === 'thought') {
      clearActiveAssistantForParent(state, parentId);
    }
  } else {
    if (kind !== 'user') state.activeUserBlockId = undefined;
    if (kind !== 'assistant') clearActiveAssistant(state);
    if (kind !== 'thought') clearActiveThought(state);
  }
}

// 【補足】テキスト差分 event を既存ブロック existing に連結してよいかを判定する。
// 連結しないのは、例えば次のような場合:
// - 「独立メッセージ」（meta.qwenDiscreteMessage）として 1 件ずつ別ブロックにすべきもの
// - promptId / segmentId / 元レコード ID が食い違う（別のプロンプトや別の発言）
// - スラッシュコマンド由来の出力と通常の出力の境目
// ただし、記録済みのユーザー発言同士（sourceRecordIds が双方にある）は一部の条件を緩めて連結を許す。
function canMergeTextDelta(
  existing: DaemonTranscriptBlock,
  event: DaemonUiEvent,
): boolean {
  if (
    existing.kind !== 'user' &&
    existing.kind !== 'assistant' &&
    existing.kind !== 'thought'
  ) {
    return false;
  }
  const sameRecordedUser =
    existing.kind === 'user' &&
    (existing.sourceRecordIds?.length ?? 0) > 0 &&
    (event.sourceRecordIds?.length ?? 0) > 0;
  if (!sameRecordedUser && existing.meta?.qwenDiscreteMessage === true) {
    return false;
  }
  if (
    existing.promptId !== undefined &&
    event.promptId !== undefined &&
    existing.promptId !== event.promptId
  )
    return false;
  if (!sameRecordedUser && existing.segmentId !== event.segmentId) {
    return false;
  }
  if (
    event.type === 'assistant.text.delta' &&
    (existing.meta?.source === 'slash_command') !==
      (event.meta?.source === 'slash_command')
  ) {
    return false;
  }
  if (!stringArraysEqual(existing.sourceRecordIds, event.sourceRecordIds)) {
    return false;
  }
  return (
    sameRecordedUser ||
    !('meta' in event) ||
    event.meta?.qwenDiscreteMessage !== true
  );
}

// 【補足】指定プロンプトに属する、トップレベルで空白以外のテキストを持つ最後のアシスタントブロックの ID を返す。
// assistant.done で分岐レコード ID（branchRecordId）を付ける対象を決めるのに使う。
function findFinalVisibleAssistantForPrompt(
  state: DaemonTranscriptState,
  promptId: string,
): string | undefined {
  for (let index = state.blocks.length - 1; index >= 0; index--) {
    const block = state.blocks[index];
    if (
      block?.kind === 'assistant' &&
      block.parentToolCallId === undefined &&
      block.promptId === promptId &&
      block.text.trim().length > 0
    ) {
      return block.id;
    }
  }
  return undefined;
}

// 【補足】トップレベルとサブエージェント（親ごと）の、すべてのアクティブなアシスタント/思考ブロックを確定させる。
// ターン終了時やユーザーの新しい入力時に呼ばれ、次のテキストが古いブロックに連結されないようにする。
function finishAssistant(
  state: DaemonTranscriptState,
  event?: DaemonUiEvent,
): void {
  clearActiveAssistant(state, event);

  for (const parentId of Object.keys(state.activeAssistantBlockByParent)) {
    clearActiveAssistantForParent(state, parentId, event);
  }
  for (const parentId of Object.keys(state.activeThoughtBlockByParent)) {
    clearActiveThoughtForParent(state, parentId, event);
  }
  clearActiveThought(state, event);
}

// 【補足】tool.update イベントでツールブロックを作成または更新する（upsert = update or insert）。
// ツール呼び出しは「開始 → 実行中 → 完了」と何度も更新イベントが届くので、toolCallId で既存ブロックを引いて
// 差分をマージしていく。主な分岐:
//   1. nameOnly: ツール名だけを伝えるライフサイクルフレーム。ブロックがまだ無ければ名前を一時保持して終わる。
//   2. 既存 ID が削除済み番兵: 新しい呼び出しとして作り直すべきなら作り直し、そうでなければ
//      「出力が削られた」旨のエラーブロックを 1 回だけ出す。
//   3. 既存ブロックあり: 各フィールドを上書き/マージし、入力・結果のプレビュー（toolPreview.ts）を再計算する。
//   4. 既存ブロック無し: 新規ブロックを作って追加する（この関数の後半）。
// 最後にバイト推定値の増減を state.retainedBytes に反映する（trim の判断材料）。
function upsertToolBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): void {
  if (event.nameOnly) {
    const namedId = state.toolBlockByCallId[event.toolCallId];
    const index =
      namedId !== undefined ? state.blockIndexById[namedId] : undefined;
    const named = index !== undefined ? state.blocks[index] : undefined;
    // A lifecycle frame can arrive before the block it names (mid-run attach:
    // the client never saw the create frame). Hold the name until the create
    // path can seed it, otherwise the card keeps the "unknown Tool" label.
    // #16301
    // （ライフサイクルフレームが、その名前を付けるべきブロックより先に届くことがある（実行途中での
    // 接続: クライアントが作成フレームを見ていない）。作成経路で名前を設定できるまで保持しておく。
    // そうしないとカードが "unknown Tool" の表示のままになる。#16301）
    if (named?.kind !== 'tool') {
      if (event.toolName) {
        rememberPendingToolName(state, event.toolCallId, event.toolName);
      }
      return;
    }
    // Every named block's `ended` frame is a no-op; returning before the
    // copy-on-write path keeps it from swapping identities and bumping the
    // store revision for nothing.
    // （名前が既にあるブロックへの `ended` フレームはすべて何もしない。Copy-on-Write の経路に入る前に
    // return することで、ブロックの同一性（参照）が入れ替わってストアのリビジョンが無駄に上がるのを防ぐ。）
    if (named.toolName !== undefined || !event.toolName) {
      return;
    }
    const writable = getWritableBlockById(state, namedId);
    if (writable?.kind === 'tool') {
      const bytesBefore = estimateBlockBytes(writable);
      writable.toolName = event.toolName;
      writable.updatedAt = state.now;
      state.retainedBytes += estimateBlockBytes(writable) - bytesBefore;
    }
    return;
  }
  // 【補足】サブエージェントのブロックを保持しない設定で、サブエージェント実行（task_execution）の出力なら、
  // 中身を要約に縮めて保持する（compactTaskExecutionOutput）。
  const compactTaskOutput =
    !state.retainSubagentBlocks &&
    isRecord(event.rawOutput) &&
    event.rawOutput['type'] === 'task_execution';
  let rawOutput = compactTaskExecutionOutput(
    event.rawOutput,
    state.retainSubagentBlocks,
  );
  const existingId = state.toolBlockByCallId[event.toolCallId];
  if (existingId === TRIMMED_TOOL_BLOCK_ID) {
    if (shouldRecreateTrimmedToolBlock(event)) {
      delete state.toolBlockByCallId[event.toolCallId];
      delete state.trimmedToolNotificationByCallId[event.toolCallId];
      return upsertToolBlock(state, event);
    }
    if (!state.trimmedToolNotificationByCallId[event.toolCallId]) {
      state.trimmedToolNotificationByCallId[event.toolCallId] = true;
      appendStatusBlock(
        state,
        'error',
        `Tool ${event.toolCallId} output trimmed (max blocks reached)`,
        event,
        { clearActiveText: false },
      );
    }
    return;
  }
  // Measure the block as currently retained BEFORE the write path clones it
  // (`getWritableBlockById` swaps in a COW clone, whose structure can estimate
  // slightly differently); the delta stays exact against what is actually
  // retained before and after.
  // （書き込み経路がブロックを複製する「前に」、現在保持しているブロックのサイズを測る
  // （`getWritableBlockById` は COW の複製に差し替えるが、その構造では推定値がわずかに変わりうる）。
  // こうすれば、実際に保持している前後の差分が正確に保たれる。）
  const retainedIndex =
    existingId !== undefined ? state.blockIndexById[existingId] : undefined;
  const retainedBefore =
    retainedIndex !== undefined ? state.blocks[retainedIndex] : undefined;
  const bytesBefore = retainedBefore ? estimateBlockBytes(retainedBefore) : 0;
  const existing = getWritableBlockById(state, existingId);
  if (existing?.kind === 'tool') {
    const promptId = event.backgroundTurn?.turnId ?? event.promptId;
    if (existing.promptId === undefined && promptId !== undefined) {
      existing.promptId = promptId;
    }
    if (event.startedAt !== undefined) existing.startedAt = event.startedAt;
    if (event.durationMs !== undefined) existing.durationMs = event.durationMs;
    if (event.subagentSessionReady !== undefined) {
      existing.subagentSessionReady =
        existing.subagentSessionReady === true || event.subagentSessionReady;
    }
    if (event.title !== undefined) existing.title = event.title;
    if (event.status !== undefined) existing.status = event.status;
    if (event.rawInput !== undefined) {
      existing.preview = createDaemonToolPreview(event.rawInput, {
        title: event.title,
        toolName: event.toolName,
        toolKind: event.toolKind,
      });
    }
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    if (event.details) existing.details = event.details;
    if (compactTaskOutput) delete existing.content;
    else if (event.content !== undefined) existing.content = event.content;
    if (event.locations !== undefined) existing.locations = event.locations;
    if (event.rawInput !== undefined) existing.rawInput = event.rawInput;
    if (rawOutput !== undefined) {
      if (
        compactTaskOutput &&
        isRecord(rawOutput) &&
        isRecord(existing.rawOutput)
      ) {
        // 【補足】要約モードでは、親ツールへ加算済みのライブ使用量（applySubagentUsageToParentTool）と、
        // デーモンが送ってきたサマリーのうち大きい方を採用する。単純に上書きすると、
        // ライブで積み上げた値が古いスナップショットで小さく戻ってしまうため。
        const prevSummary = isRecord(existing.rawOutput['executionSummary'])
          ? existing.rawOutput['executionSummary']
          : undefined;
        const nextSummary = isRecord(rawOutput['executionSummary'])
          ? rawOutput['executionSummary']
          : undefined;
        if (prevSummary && nextSummary) {
          const inputTokens = Math.max(
            finiteNumber(prevSummary['inputTokens']),
            finiteNumber(nextSummary['inputTokens']),
          );
          const outputTokens = Math.max(
            finiteNumber(prevSummary['outputTokens']),
            finiteNumber(nextSummary['outputTokens']),
          );
          rawOutput = {
            ...rawOutput,
            executionSummary: {
              ...nextSummary,
              inputTokens,
              outputTokens,
              cachedTokens: Math.max(
                finiteNumber(prevSummary['cachedTokens']),
                finiteNumber(nextSummary['cachedTokens']),
              ),
              totalTokens: Math.max(
                finiteNumber(prevSummary['totalTokens']),
                finiteNumber(nextSummary['totalTokens']),
                inputTokens + outputTokens,
              ),
            },
          };
        } else if (prevSummary) {
          rawOutput = {
            ...rawOutput,
            executionSummary: { ...prevSummary },
          };
        }
      }
      existing.rawOutput = rawOutput;
      if (isBackgroundToolOutput(rawOutput)) existing.background = true;
    }
    // 【補足】結果プレビューはイベントに同梱されていればそれを使い、無ければ toolPreview.ts で生成する。
    // 新しい出力が届いたのにプレビューが作れない場合は、古いプレビューが残らないよう削除する。
    const resultPreview =
      event.resultPreview ??
      createDaemonToolResultPreview(
        rawOutput ?? existing.rawOutput,
        event.content ?? existing.content,
        {
          toolName: event.toolName ?? existing.toolName,
          toolKind: event.toolKind ?? existing.toolKind,
        },
      );
    if (resultPreview) existing.resultPreview = resultPreview;
    else if (
      event.resultPreview !== undefined ||
      rawOutput !== undefined ||
      event.content !== undefined
    ) {
      delete existing.resultPreview;
    }
    existing.sourceRecordIds = unionStrings(
      existing.sourceRecordIds,
      event.sourceRecordIds,
    );
    if (event.toolName) existing.toolName = event.toolName;
    if (event.toolKind) existing.toolKind = event.toolKind;
    // PR-K subagent nesting — daemon may stamp parent context on later
    // updates (e.g., when SubAgentTracker first sees the call) AND the
    // parent block may also appear later than the child. Track two
    // resolutions independently:
    //   (a) parentToolCallId: adopt first non-empty stamp; never overwrite
    //   (b) parentBlockId: back-fill whenever the parent block becomes
    //       visible AND we don't yet have it, regardless of when (a)
    //       happened. This handles the out-of-order case where the child
    //       arrived with parent stamp before the parent block existed.
    //
    // 日本語
    // PR-K サブエージェントの入れ子: デーモンは後続の更新で親の情報を付けてくることがあり
    // （例: SubAgentTracker がその呼び出しを初めて認識したとき）、さらに親ブロックが子より後に
    // 現れることもある。そこで 2 つの解決を独立に追跡する:
    //   (a) parentToolCallId: 最初に来た空でない値を採用し、以後は上書きしない
    //   (b) parentBlockId: (a) がいつ起きたかに関係なく、親ブロックが見えるようになり、かつ
    //       まだ持っていなければ後から埋める。これにより、親ブロックが存在する前に子が親情報付きで
    //       届いた、という順序の入れ替わりにも対応できる。
    if (event.parentToolCallId && !existing.parentToolCallId) {
      existing.parentToolCallId = event.parentToolCallId;
    }
    if (existing.parentToolCallId && !existing.parentBlockId) {
      const candidateId = state.toolBlockByCallId[existing.parentToolCallId];
      if (candidateId && candidateId !== TRIMMED_TOOL_BLOCK_ID) {
        existing.parentBlockId = candidateId;
      }
    }
    if (event.subagentType && !existing.subagentType) {
      existing.subagentType = event.subagentType;
    }
    // Same first-wins adoption as subagentType: a replayed result frame
    // carries the identity its start frame never had — persistence keeps
    // it only on the closing task_execution display.
    // （subagentType と同じく「最初の値を採用」する。再生された結果フレームは、開始フレームが
    // 持っていなかったエージェント情報を持っている。永続化（記録）では、それを終了時の
    // task_execution 表示にしか残さないため。）
    if (event.agent && !existing.agent) {
      existing.agent = event.agent;
    }
    state.retainedBytes += estimateBlockBytes(existing) - bytesBefore;
    updateCurrentToolPointer(state, event.toolCallId, event.status);
    return;
  }

  // PR-K subagent nesting — resolve `parentBlockId` at create time when
  // the parent's tool block already exists in state. Falls back to
  // undefined when the parent hasn't been seen yet (out-of-order events);
  // selectors fall back to `parentToolCallId` lookup in that case.
  // （ここからは新規作成の経路。PR-K サブエージェントの入れ子: 親のツールブロックが既に状態に
  // あれば、作成時に `parentBlockId` を解決する。親がまだ見えていない（イベント順序の入れ替わり）
  // 場合は undefined とし、その場合セレクターは `parentToolCallId` での検索にフォールバックする。）
  const parentBlockId =
    event.parentToolCallId &&
    state.toolBlockByCallId[event.parentToolCallId] !== TRIMMED_TOOL_BLOCK_ID
      ? state.toolBlockByCallId[event.parentToolCallId]
      : undefined;
  const resultPreview =
    event.resultPreview ??
    createDaemonToolResultPreview(rawOutput, event.content, {
      toolName: event.toolName,
      toolKind: event.toolKind,
    });
  // A lifecycle frame that arrived before this create (mid-run attach) left
  // its name here; consume it exactly once so the card is named from the
  // start instead of showing "unknown Tool" until a later frame. #16301
  // （この作成より前に届いたライフサイクルフレーム（実行途中での接続時）が名前をここに残している。
  // ちょうど 1 回だけ消費し、後続フレームまで "unknown Tool" と表示されるのではなく、
  // 最初から名前付きのカードにする。#16301）
  const pendingToolName = state.pendingToolNameByCallId[event.toolCallId];
  if (pendingToolName !== undefined) {
    delete state.pendingToolNameByCallId[event.toolCallId];
  }
  const toolName = event.toolName ?? pendingToolName;
  // 【補足】`...(cond ? { key: value } : {})` はスプレッド構文で「条件が真のときだけプロパティを足す」定番の書き方。
  // undefined のプロパティ自体を作らないことで、JSON 化やバイト推定・比較が素直になる。
  const block: DaemonToolTranscriptBlock = {
    id: allocateBlockId(state, 'tool'),
    kind: 'tool',
    toolCallId: event.toolCallId,
    ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    title: event.title ?? toolName ?? event.toolKind ?? 'Tool',
    status: event.status ?? 'pending',
    preview: createDaemonToolPreview(event.rawInput, {
      title: event.title,
      toolName: event.toolName,
      toolKind: event.toolKind,
    }),
    ...(resultPreview ? { resultPreview } : {}),
    ...(isBackgroundToolOutput(rawOutput) ? { background: true } : {}),
    ...(event.subagentSessionReady !== undefined
      ? { subagentSessionReady: event.subagentSessionReady }
      : {}),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.promptId ? { promptId: event.promptId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.sourceRecordIds
      ? { sourceRecordIds: [...event.sourceRecordIds] }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event.details ? { details: event.details } : {}),
    ...(!compactTaskOutput && event.content !== undefined
      ? { content: event.content }
      : {}),
    ...(event.locations !== undefined ? { locations: event.locations } : {}),
    ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(toolName ? { toolName } : {}),
    ...(event.toolKind ? { toolKind: event.toolKind } : {}),
    ...(event.parentToolCallId
      ? { parentToolCallId: event.parentToolCallId }
      : {}),
    ...(event.subagentType ? { subagentType: event.subagentType } : {}),
    ...(event.agent ? { agent: event.agent } : {}),
    ...(parentBlockId ? { parentBlockId } : {}),
  };
  appendBlock(state, block);
  state.toolBlockByCallId[event.toolCallId] = block.id;
  // PR-K back-fill: if any previously created child block recorded this
  // tool call as its parent (child-before-parent ordering) but couldn't
  // resolve `parentBlockId` at the time, fill it in now. Cheap O(n) scan;
  // only walks the live block array (no trimmed entries). Skipped entirely
  // for the common case (top-level tool with no children waiting).
  // （PR-K の後埋め: 以前に作られた子ブロックがこのツール呼び出しを親として記録していながら、
  // その時点では `parentBlockId` を解決できなかった（子が親より先に来た）場合、ここで埋める。
  // 現存するブロック配列だけを走査する O(n) の軽い処理で、削除済みエントリは含まない。）
  // 【注意: 実装との差異】英語コメントは「よくあるケース（待っている子が無いトップレベルのツール）では
  // 丸ごと省略される」とあるが、実装に早期スキップの条件は無く、毎回全ブロックを走査している。
  for (const candidate of state.blocks) {
    if (
      candidate.kind === 'tool' &&
      candidate.parentToolCallId === event.toolCallId &&
      !candidate.parentBlockId
    ) {
      const writable = getWritableBlockById(state, candidate.id);
      if (writable?.kind === 'tool') {
        writable.parentBlockId = block.id;
      }
    }
  }
  // Pass the EFFECTIVE status — the block
  // was just created with `event.status ?? 'pending'`. If we pass
  // raw `event.status === undefined`, `updateCurrentToolPointer` early-
  // returns and the block sits as visually-pending but currentToolCallId
  // never points at it. Effective-status keeps the pointer in sync
  // with what was actually written to the block.
  // （「実効的な」状態を渡す。ブロックは `event.status ?? 'pending'` で作られたばかりである。
  // 生の `event.status === undefined` を渡すと `updateCurrentToolPointer` が早期 return し、
  // 見た目は pending なのに currentToolCallId がそのブロックを指さないままになる。
  // 実効状態を渡すことで、ポインタとブロックに実際に書いた値が一致する。）
  updateCurrentToolPointer(state, event.toolCallId, event.status ?? 'pending');
  clearActiveText(state, event.parentToolCallId);
}

// 【補足】ツール出力の status が 'background'（バックグラウンド実行に移ったツール）かどうか。
function isBackgroundToolOutput(value: unknown): boolean {
  return isRecord(value) && value['status'] === 'background';
}

/**
 * Park a late lifecycle name until its block is created. Bounded so a stream
 * of lifecycle frames for call ids that never materialise cannot grow the
 * snapshot without limit; the oldest entry is evicted first.
 *
 * 日本語
 * 遅れて届いたライフサイクルのツール名を、ブロックが作られるまで一時保管する。
 * 実体化しない呼び出し ID のライフサイクルフレームが大量に届いてもスナップショットが際限なく
 * 増えないよう件数に上限を設け、超えたら最も古いエントリから追い出す。
 * 【補足】Object.keys は文字列キーを挿入順で返すため、parked[0] が最も古いエントリになる。
 */
function rememberPendingToolName(
  state: DaemonTranscriptState,
  toolCallId: string,
  toolName: string,
): void {
  const pending = state.pendingToolNameByCallId;
  if (pending[toolCallId] === undefined) {
    const parked = Object.keys(pending);
    if (parked.length >= MAX_PENDING_TOOL_NAMES) {
      const oldest = parked[0];
      if (oldest !== undefined) delete pending[oldest];
    }
  }
  pending[toolCallId] = toolName;
}

// 【補足】ツールブロックを完全に取り除く。サブエージェントのブロックを保持しない設定で、
// サブエージェント内部のツール更新が届いたときに呼ばれる（作られていたブロックを消す）。
// ブロック配列を作り直すため、takeBlocksOwnership で COW の所有権を取ってから変更し、索引も再構築する。
function discardToolBlock(
  state: DaemonTranscriptState,
  toolCallId: string,
): void {
  const blockId = state.toolBlockByCallId[toolCallId];
  if (!blockId || blockId === TRIMMED_TOOL_BLOCK_ID) return;
  const droppedIndex = state.blockIndexById[blockId];
  const dropped =
    droppedIndex !== undefined ? state.blocks[droppedIndex] : undefined;
  takeBlocksOwnership(state);
  state.blocks = state.blocks.filter((block) => block.id !== blockId);
  if (dropped) {
    state.retainedBytes = Math.max(
      0,
      state.retainedBytes - estimateBlockBytes(dropped),
    );
  }
  state.blockIndexById = rebuildDaemonTranscriptBlockIndex(state.blocks);
  ownedBlocks.set(state, state.blocks);
  ownedBlockIndexes.set(state, state.blockIndexById);
  delete state.toolBlockByCallId[toolCallId];
  delete state.toolProgress[toolCallId];
  if (state.currentToolCallId === toolCallId) {
    state.currentToolCallId = undefined;
  }
}

/**
 * The task-display projection carries exactly these two `executionMode`
 * literals. Fail closed: any other value (corrupted recording, future runtime
 * mode) must fall back to the legacy argument/status heuristic instead of
 * forcing a classification. Both consumer-side whitelists — Web Shell's
 * `projectSubagentToolUpdate` and web-shell's `daemonToolBlockToToolCall` —
 * call this single guard so live-summary and recorded-transcript clients
 * accept the same literal set; when a third mode lands, extend it here once.
 *
 * 日本語
 * タスク表示（サブエージェント実行）の投影が持つ `executionMode` のリテラルは、ちょうどこの 2 つ。
 * フェイルクローズ（fail closed、不明なら安全側に倒す）: それ以外の値（壊れた記録、将来の実行モード）では
 * 分類を強制せず、従来の引数/状態ベースのヒューリスティックにフォールバックしなければならない。
 * 利用側の 2 つのホワイトリスト（Web Shell の `projectSubagentToolUpdate` と web-shell の
 * `daemonToolBlockToToolCall`）はどちらもこの単一のガードを呼ぶので、ライブ要約のクライアントと
 * 記録済みトランスクリプトのクライアントが同じリテラル集合を受け入れる。3 つ目のモードが追加されたら、
 * ここを 1 か所だけ拡張すればよい。
 * 【補足】戻り値型 `value is ...` は型ガードで、true のとき呼び出し側で value の型が絞り込まれる。
 */
export function isTaskExecutionMode(
  value: unknown,
): value is 'foreground' | 'background' {
  return value === 'foreground' || value === 'background';
}

// 【補足】サブエージェントのブロックを保持しない（要約表示の）場合、task_execution 出力から
// 表示に必要なキー（名前・説明・状態・使用量サマリー等）だけを残して他を捨てる。
// サブエージェントの全履歴のような大きなデータをメモリに抱え込まないための縮約。
function compactTaskExecutionOutput(
  rawOutput: unknown,
  retainSubagentBlocks: boolean,
): unknown {
  if (
    retainSubagentBlocks ||
    !isRecord(rawOutput) ||
    rawOutput['type'] !== 'task_execution'
  ) {
    return rawOutput;
  }
  const compact: Record<string, unknown> = { type: 'task_execution' };
  for (const key of [
    'subagentName',
    'subagentColor',
    'taskDescription',
    'status',
    'executionMode',
    'subagentSessionReady',
    'terminateReason',
    'tokenCount',
    'executionSummary',
    'skills',
  ]) {
    if (rawOutput[key] !== undefined) compact[key] = rawOutput[key];
  }
  return compact;
}

/**
 * PR-E: maintain `state.currentToolCallId`. Sets when tool enters in-flight
 * status; clears when tool enters terminal status; leaves untouched for
 * unknown statuses (forward-compat).
 *
 * 日本語
 * PR-E: `state.currentToolCallId`（現在実行中のツール）を維持する。ツールが実行中の状態に
 * 入ったら設定し、終端状態に入ったらクリアする（他に実行中のツールがあればそちらに移す）。
 * 未知の状態では何もしない（前方互換）。
 */
function updateCurrentToolPointer(
  state: DaemonTranscriptState,
  toolCallId: string,
  status: string | undefined,
): void {
  if (status === undefined) return;
  if (IN_FLIGHT_TOOL_STATUSES.has(status)) {
    state.currentToolCallId = toolCallId;
    return;
  }
  if (TERMINAL_TOOL_STATUSES.has(status)) {
    if (state.currentToolCallId === toolCallId) {
      state.currentToolCallId = findLatestInFlightToolCallId(state);
    }
    return;
  }
  // Unknown status (forward-compat): leave pointer as-is.
  // （未知の状態（前方互換）: ポインタはそのままにする。）
}

function findLatestInFlightToolCallId(
  state: DaemonTranscriptState,
): string | undefined {
  for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
    const block = state.blocks[index];
    if (block?.kind !== 'tool') continue;
    if (IN_FLIGHT_TOOL_STATUSES.has(block.status)) return block.toolCallId;
  }
  return undefined;
}

/**
 * PR-E cancellation propagation: walk every tool block whose status is
 * still in-flight and force it to `'cancelled'`. Triggered when
 * `assistant.done.reason === 'cancelled'` since the daemon does not
 * guarantee a terminal `tool_call_update` for every in-flight tool when
 * the parent prompt is cancelled.
 *
 * 日本語
 * PR-E のキャンセル伝播: 状態がまだ実行中のツールブロックをすべてたどり、強制的に `'cancelled'` にする。
 * 親プロンプトがキャンセルされたとき、デーモンは実行中のすべてのツールについて終端の
 * `tool_call_update` を送ることを保証しないため、`assistant.done.reason === 'cancelled'` で発動する。
 * 【補足】実際には 'error' による終了、prompt.cancelled、再同期要求（handleStateResyncRequired）からも呼ばれる。
 */
function propagateCancellationToInFlightTools(
  state: DaemonTranscriptState,
): void {
  // Skip trimmed sentinels up front. Without this filter
  // each cancellation walked the entire historical tool-call index (which
  // can hold up to `maxBlocks` trimmed sentinels in long sessions), even
  // though only 1-3 tools are typically in-flight. The `block.kind` check
  // would correctly reject sentinels later, but only after a redundant
  // index dereference.
  // （削除済みの番兵は最初に飛ばす。このフィルターが無いと、キャンセルのたびにツール呼び出しの
  // 履歴索引全体（長いセッションでは最大 `maxBlocks` 個の番兵を含みうる）を走査していた。
  // 実行中のツールは通常 1〜3 個しかないのに、である。`block.kind` の判定でも後で番兵は正しく
  // 弾かれるが、それは無駄な索引参照をした後になる。）
  for (const blockId of Object.values(state.toolBlockByCallId)) {
    if (blockId === TRIMMED_TOOL_BLOCK_ID) continue;
    const block = getWritableBlockById(state, blockId);
    if (!block || block.kind !== 'tool') continue;
    if (!IN_FLIGHT_TOOL_STATUSES.has(block.status)) continue;
    block.status = 'cancelled';
    block.updatedAt = state.now;
  }
  state.currentToolCallId = undefined;
}

// 【補足】シェル出力（shell.output）を追加する。直前のブロックが同じストリーム（stdout/stderr）・
// 同じセグメントのシェルブロックならテキストを連結し、そうでなければ新しいシェルブロックを作る。
// 連結時も appendBoundedText で MAX_TEXT_BLOCK_LENGTH を超えないよう打ち切る。
function appendShellBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'shell.output' }>,
): void {
  if (!event.text) return;
  const last = state.blocks[state.blocks.length - 1];
  if (
    last?.kind === 'shell' &&
    last.stream === event.stream &&
    last.segmentId === event.segmentId
  ) {
    const writable = getWritableBlockById(state, last.id);
    if (writable?.kind === 'shell') {
      writable.text = appendBoundedText(state, writable, event.text);
      writable.updatedAt = state.now;
      if (event.eventId !== undefined) writable.eventId = event.eventId;
    }
    return;
  }

  const blockId = allocateBlockId(state, 'shell');
  const block: DaemonShellTranscriptBlock = {
    id: blockId,
    kind: 'shell',
    text: truncateText(state, blockId, undefined, event.text),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event.stream ? { stream: event.stream } : {}),
  };
  appendBlock(state, block);
  clearActiveText(state);
}

// 【補足】ユーザーが直接実行したシェルコマンド（例: 入力欄で `!ls` のように実行したもの）の出力を追加する。
// 直前の user.shell.command で保存したコマンド文字列（pendingUserShellCommand）を新しいブロックに付け、
// 使い終わったらクリアする。新しいコマンドが保留中なら、直前のブロックとは連結しない。
function appendUserShellBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'user.shell.output' }>,
): void {
  if (!event.text) return;
  const last = state.blocks[state.blocks.length - 1];
  if (
    last?.kind === 'user_shell' &&
    last.stream === event.stream &&
    last.segmentId === event.segmentId &&
    !state.pendingUserShellCommand
  ) {
    const writable = getWritableBlockById(state, last.id);
    if (writable?.kind === 'user_shell') {
      writable.text = appendBoundedText(state, writable, event.text);
      writable.updatedAt = state.now;
      if (event.eventId !== undefined) writable.eventId = event.eventId;
    }
    return;
  }

  const pending = state.pendingUserShellCommand;
  const previous = last?.kind === 'user_shell' ? last : undefined;
  const blockId = allocateBlockId(state, 'user-shell');
  const block: DaemonUserShellTranscriptBlock = {
    id: blockId,
    kind: 'user_shell',
    text: truncateText(state, blockId, undefined, event.text),
    command: pending?.command ?? previous?.command ?? '',
    ...(pending?.cwd || previous?.cwd
      ? { cwd: pending?.cwd ?? previous?.cwd }
      : {}),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event.stream ? { stream: event.stream } : {}),
  };
  state.pendingUserShellCommand = undefined;
  appendBlock(state, block);
  clearActiveText(state);
}

// 【補足】ツール実行の承認要求（permission.request）ブロックを作成/更新する。requestId で既存ブロックを引く。
// ユーザーが「許可 / 拒否」などの選択肢（options）を選ぶ UI の元データになり、対象ツールの入力は
// toolPreview.ts でプレビュー化して見せる。削除済み番兵なら何もしない。
function upsertPermissionBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'permission.request' }>,
): void {
  const existingId = state.permissionBlockByRequestId[event.requestId];
  if (existingId === TRIMMED_PERMISSION_BLOCK_ID) return;
  const existing = getWritableBlockById(state, existingId);
  const preview = createDaemonToolPreview(event.toolCall, {
    title: event.title,
  });
  const toolIdentity = getPermissionToolIdentity(event.toolCall);
  if (existing?.kind === 'permission') {
    existing.title = event.title;
    existing.options = event.options.map((option) => ({ ...option }));
    existing.toolCall = event.toolCall;
    existing.preview = preview;
    if (toolIdentity.toolCallId) existing.toolCallId = toolIdentity.toolCallId;
    if (toolIdentity.toolName) existing.toolName = toolIdentity.toolName;
    if (toolIdentity.toolKind) existing.toolKind = toolIdentity.toolKind;
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    return;
  }

  const block: Extract<DaemonTranscriptBlock, { kind: 'permission' }> = {
    id: allocateBlockId(state, 'permission'),
    kind: 'permission',
    requestId: event.requestId,
    title: event.title,
    options: event.options.map((option) => ({ ...option })),
    preview,
    ...toolIdentity,
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    ...(event.toolCall !== undefined ? { toolCall: event.toolCall } : {}),
  };
  appendBlock(state, block);
  state.permissionBlockByRequestId[event.requestId] = block.id;
  clearActiveText(state);
}

function resolvePermissionBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'permission.resolved' }>,
): void {
  // Mirror the `upsertPermissionBlock` guard at
  // line ~544. When `maxBlocks` trimming has already evicted the original
  // permission request block, the index still carries the
  // `TRIMMED_PERMISSION_BLOCK_ID` sentinel for that requestId. Without
  // this guard, the `permission.resolved` event would (a) fail the
  // `getWritableBlockById` lookup (sentinel is not a real block id) and
  // (b) fall through to create a brand-new orphan resolution block, which
  // wastes a slot, accelerates further trimming, and violates the
  // trimmed-block contract.
  // The prior fix guarded only the sentinel.
  // After `pruneTrimmedPermissionIndexes` deletes a sentinel (long
  // sessions), a late `permission.resolved` for that requestId hits
  // `existingId === undefined`, bypasses the sentinel check, falls
  // through to the create branch, and produces an orphan resolution
  // block. Reject both sentinel AND undefined: an unknown requestId at
  // resolution time means either it was trimmed long ago OR the
  // daemon is buggy — in either case, do NOT manifest a new block.
  //
  // 日本語
  // 【補足】承認要求の解決（permission.resolved）を、対応する承認ブロックに記録する。
  // `upsertPermissionBlock` のガード（英語コメントの「~544 行目」は当時の行番号）と同じ判定をする。
  // `maxBlocks` による削減で元の承認要求ブロックが既に追い出されている場合、索引にはその requestId に
  // 対する `TRIMMED_PERMISSION_BLOCK_ID` 番兵が残っている。このガードが無いと `permission.resolved` は
  // (a) `getWritableBlockById` での検索に失敗し（番兵は本物のブロック ID ではない）、
  // (b) 新しい孤立した解決ブロックを作る分岐に落ちる。これは枠を無駄にし、さらなる削減を早め、
  // 削除済みブロックの約束事にも反する。
  // 以前の修正は番兵だけをガードしていた。`pruneTrimmedPermissionIndexes` が番兵を削除した後
  // （長いセッション）に、その requestId に対する遅れた `permission.resolved` が来ると
  // `existingId === undefined` となって番兵チェックをすり抜け、作成分岐に落ちて孤立ブロックができる。
  // そこで番兵と undefined の両方を拒否する: 解決時点で未知の requestId は、ずっと前に削除されたか、
  // デーモンのバグかのどちらかであり、いずれにせよ新しいブロックを作ってはならない。
  // 【注意: 実装との差異】このガードにより existingId は常に実在 ID なので、下の「新規の解決ブロックを作る」
  // 経路に到達するのは、索引が指すブロックが permission 以外だった場合などに限られる。
  const existingId = state.permissionBlockByRequestId[event.requestId];
  if (existingId === undefined || existingId === TRIMMED_PERMISSION_BLOCK_ID) {
    return;
  }
  const existing = getWritableBlockById(state, existingId);
  if (existing?.kind === 'permission') {
    existing.resolved = event.outcome;
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    return;
  }
  const block: Extract<DaemonTranscriptBlock, { kind: 'permission' }> = {
    id: allocateBlockId(state, 'permission'),
    kind: 'permission',
    requestId: event.requestId,
    title: `Permission resolved: ${event.requestId}`,
    options: [],
    preview: { kind: 'generic', summary: event.outcome },
    resolved: event.outcome,
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
  };
  appendBlock(state, block);
  state.permissionBlockByRequestId[event.requestId] = block.id;
  clearActiveText(state);
}

// 【補足】「認識できなかったイベント」の診断用 debug イベントの型。`&` は交差型（intersection type）で、
// DaemonUiStatusEvent に「type が 'debug' で debugReason を必ず持つ」という制約を重ねている。
// isUnrecognizedDiagnostic はその型ガード。
type UnrecognizedDiagnosticEvent = DaemonUiStatusEvent & {
  type: 'debug';
  debugReason: DaemonUnrecognizedDiagnosticReason;
};

function isUnrecognizedDiagnostic(
  event: DaemonUiStatusEvent,
): event is UnrecognizedDiagnosticEvent {
  return (
    event.type === 'debug' && isUnrecognizedDiagnosticReason(event.debugReason)
  );
}

/**
 * Route forward-compatibility noise to the bounded `unrecognizedDiagnostics`
 * sidechannel instead of `blocks[]`. Appending it as a status block would
 * run the default `clearActiveText`, finalizing the streaming assistant/
 * thought block so a following `assistant.usage` frame is dropped, and each
 * block would consume the `maxBlocks` budget — repeated noise then evicts
 * real conversation content in `trimTranscriptState`. Renderer-side
 * filtering runs strictly after these mutations, so hiding the block later
 * cannot prevent either symptom. `malformed_payload` diagnostics and
 * client-dispatched debug events keep their block semantics.
 *
 * 日本語
 * 前方互換に伴うノイズを、`blocks[]` ではなく件数上限付きのサイドチャネル `unrecognizedDiagnostics` に
 * 振り分ける。ステータスブロックとして追加すると、既定の `clearActiveText` が走ってストリーミング中の
 * アシスタント/思考ブロックが確定され、続く `assistant.usage` フレームが捨てられてしまう。さらに各ブロックが
 * `maxBlocks` の予算を消費するので、ノイズが繰り返されると `trimTranscriptState` で本物の会話内容が
 * 追い出される。描画側のフィルタリングはこれらの変更の後に走るので、後からブロックを隠しても
 * どちらの症状も防げない。`malformed_payload` の診断と、クライアントが送出した debug イベントは
 * 従来どおりブロックとして扱う。
 */
function appendUnrecognizedDiagnostic(
  state: DaemonTranscriptState,
  event: UnrecognizedDiagnosticEvent,
): void {
  // The replaced `appendStatusBlock` path also reset the user pointer
  // (its non-user block append runs `state.activeUserBlockId = undefined`).
  // Keep that reset: diagnostics carry no association with the active user
  // block, and a stale pointer lets a later mergeable `user.text.delta`
  // with no promptId stamp (e.g. a peer client's `$ <cmd>` echo) append
  // onto an earlier user block, collapsing two turns into one and skewing
  // `rewindTranscriptToUserTurn`'s turn indexing. The streaming
  // assistant/thought pointer stays untouched — that is the whole point of
  // the sidechannel (see the doc above).
  // （置き換え前の `appendStatusBlock` 経路は、ユーザーポインタもリセットしていた（ユーザー以外の
  // ブロック追加で `state.activeUserBlockId = undefined` が走る）。このリセットは残す: 診断はアクティブな
  // ユーザーブロックと関係が無く、古いポインタが残ると、promptId の無い連結可能な `user.text.delta`
  // （例: 別クライアントの `$ <cmd>` エコー）が以前のユーザーブロックに追記され、2 つのターンが 1 つに
  // つぶれて `rewindTranscriptToUserTurn` のターン番号がずれる。ストリーミング中のアシスタント/思考の
  // ポインタには触れない。それこそがサイドチャネルの目的だからである（上の説明参照）。）
  state.activeUserBlockId = undefined;
  // The replaced `appendStatusBlock` path capped exactly these diagnostics at
  // `MAX_TEXT_BLOCK_LENGTH`; a single SSE frame can carry ~16M code units and
  // up to `UNRECOGNIZED_DIAGNOSTICS_LIMIT` entries persist, so the cap stays.
  // Shares `truncateTextAtLimit` with the block path; the only delta is the
  // truncation report, which has no block id to report under.
  // （置き換え前の `appendStatusBlock` 経路は、まさにこれらの診断を `MAX_TEXT_BLOCK_LENGTH` で
  // 打ち切っていた。1 つの SSE フレームは約 1,600 万コード単位を運べ、最大 `UNRECOGNIZED_DIAGNOSTICS_LIMIT`
  // 件が保持されるので、この上限は残す。ブロック経路と `truncateTextAtLimit` を共有しており、違いは
  // 打ち切りの報告だけ（報告先のブロック ID が無いため報告しない）。）
  const diagnostic: DaemonUnrecognizedDiagnostic = {
    debugReason: event.debugReason,
    text: truncateTextAtLimit(event.text),
    clientReceivedAt: state.now,
    ...(event.promptId !== undefined ? { promptId: event.promptId } : {}),
    ...(event.sourceRecordIds !== undefined
      ? { sourceRecordIds: event.sourceRecordIds }
      : {}),
    ...(event.branchRecordId !== undefined
      ? { branchRecordId: event.branchRecordId }
      : {}),
    ...(event.originatorClientId !== undefined
      ? { originatorClientId: event.originatorClientId }
      : {}),
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
  };
  // 【補足】新しい配列を作って末尾に追加し、上限を超えたら古いものを捨てて最新 N 件だけ残す（イミュータブル更新）。
  const diagnostics = [...state.unrecognizedDiagnostics, diagnostic];
  state.unrecognizedDiagnostics =
    diagnostics.length > UNRECOGNIZED_DIAGNOSTICS_LIMIT
      ? diagnostics.slice(-UNRECOGNIZED_DIAGNOSTICS_LIMIT)
      : diagnostics;
}

// 【補足】ステータス / エラー / デバッグのメッセージブロックを追加する（モデル切り替え通知、再同期エラーなど）。
// ローカルコマンド（promptId が 'local-command:' で始まる）由来なら、ブロック ID にその promptId を前置する
// 【推測】ローカルコマンドの出力をまとめて識別・置換できるようにするため。
// error イベントならエラーコードや種類、status/debug なら source / data などを、イベントの種類に応じて写す。
function appendStatusBlock(
  state: DaemonTranscriptState,
  kind: 'status' | 'error' | 'debug',
  text: string,
  event?: DaemonUiEvent,
  opts: { clearActiveText?: boolean } = {},
): void {
  const allocated = allocateBlockId(state, kind);
  const blockId = event?.promptId?.startsWith('local-command:')
    ? `${event.promptId}:${allocated}`
    : allocated;
  const block: DaemonStatusTranscriptBlock = {
    id: blockId,
    kind,
    text: truncateText(state, blockId, undefined, text),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event?.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event?.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event?.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event?.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event?.type === 'error' && event.code ? { code: event.code } : {}),
    ...(event?.promptId ? { promptId: event.promptId } : {}),
    ...(event?.type === 'error' && event.errorKind
      ? { errorKind: event.errorKind }
      : {}),
    ...(event?.type === 'error' && event.loop ? { loop: event.loop } : {}),
    ...(event?.type === 'error' && event.source
      ? { source: event.source }
      : {}),
    ...((event?.type === 'status' || event?.type === 'debug') && event.source
      ? { source: event.source }
      : {}),
    ...((event?.type === 'status' ||
      event?.type === 'debug' ||
      event?.type === 'error') &&
    event.data !== undefined
      ? { data: event.data }
      : {}),
    ...((event?.type === 'status' || event?.type === 'debug') &&
    event.debugReason
      ? { debugReason: event.debugReason }
      : {}),
    ...(event?.type === 'session.branched'
      ? {
          source: 'session_branched',
          data: {
            sourceSessionId: event.sourceSessionId,
            newSessionId: event.newSessionId,
            displayName: event.displayName,
          },
        }
      : {}),
  };
  appendBlock(state, block);
  if (opts.clearActiveText !== false) clearActiveText(state);
  // Opt-out only protects the streaming assistant/thought block; the user
  // pointer must still reset, otherwise a later mergeable user.text.delta
  // (e.g. a peer client's prompt echo) appends onto the command echo block.
  // （clearActiveText を無効化するオプションは、ストリーミング中のアシスタント/思考ブロックを守るためだけのもの。
  // ユーザーポインタは必ずリセットする。さもないと後続の連結可能な user.text.delta（例: 別クライアントの
  // プロンプトのエコー）がコマンドのエコーブロックに追記されてしまう。）
  else state.activeUserBlockId = undefined;
}

// 【補足】「プロンプトがキャンセルされた」ことを示すブロックを追加する。同じ promptId のブロックが既にあれば
// 新規作成せず、経過時間（elapsedMs）などを後から届いた値で更新するだけにする（重複表示の防止）。
function appendPromptCancelledBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'prompt.cancelled' }>,
): void {
  const existing = event.promptId
    ? state.blocks.find(
        (block) =>
          block.kind === 'prompt_cancelled' &&
          block.promptId === event.promptId,
      )
    : undefined;
  if (existing) {
    if (event.elapsedMs === undefined) return;
    const block = getWritableBlockById(state, existing.id);
    if (block?.kind !== 'prompt_cancelled') return;
    const bytesBefore = estimateBlockBytes(block);
    block.elapsedMs = event.elapsedMs;
    if (event.serverTimestamp !== undefined) {
      block.serverTimestamp = event.serverTimestamp;
    }
    if (event.sourceRecordIds) block.sourceRecordIds = event.sourceRecordIds;
    block.updatedAt = state.now;
    state.retainedBytes += estimateBlockBytes(block) - bytesBefore;
    return;
  }
  const block: DaemonPromptCancelledTranscriptBlock = {
    id: allocateBlockId(state, 'prompt_cancelled'),
    kind: 'prompt_cancelled',
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.promptId ? { promptId: event.promptId } : {}),
    ...(event.elapsedMs !== undefined ? { elapsedMs: event.elapsedMs } : {}),
    ...(event.sourceRecordIds
      ? { sourceRecordIds: event.sourceRecordIds }
      : {}),
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
  };
  appendBlock(state, block);
  clearActiveText(state);
}

// 【補足】user / assistant / thought のテキストブロックを新規生成する（まだ state には追加しない。
// 追加は呼び出し側が appendBlock で行う）。ローカルコマンド由来なら ID にそのコマンド ID を前置する。
// 本文は truncateText で上限文字数に収める。
function createTextBlock(
  state: DaemonTranscriptState,
  kind: 'user' | 'assistant' | 'thought',
  text: string,
  eventId?: number,
  serverTimestamp?: number,
  meta?: Record<string, unknown>,
  sourceRecordIds?: readonly string[],
  promptId?: string,
  segmentId?: string,
): DaemonTextTranscriptBlock {
  const allocated = allocateBlockId(state, kind);
  const localCommandId =
    typeof meta?.['localCommandId'] === 'string'
      ? meta['localCommandId']
      : promptId?.startsWith('local-command:')
        ? promptId
        : undefined;
  const blockId = localCommandId ? `${localCommandId}:${allocated}` : allocated;
  return {
    id: blockId,
    kind,
    text: truncateText(state, blockId, sourceRecordIds, text),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(eventId !== undefined ? { eventId } : {}),
    ...(serverTimestamp !== undefined ? { serverTimestamp } : {}),
    ...(sourceRecordIds ? { sourceRecordIds: [...sourceRecordIds] } : {}),
    ...(segmentId ? { segmentId } : {}),
    ...(promptId ? { promptId } : {}),
    ...(meta ? { meta: { ...meta } } : {}),
  };
}

// 【補足】状態の「浅いコピー」を作る。リデューサーは旧状態を変更しないため、まずこれで新しい状態を作ってから
// そちらを書き換える。ただし全部をコピーすると重いので:
// - blocks / blockIndexById は参照を共有し、最初に書き換えるときにだけコピーする（遅延 COW）。
// - 各索引は shareSideIndexes が true なら共有、false なら 1 段コピーする。
// - lastFollowupSuggestion / unrecognizedDiagnostics は常に「置き換え」で更新されるので参照を共有する。
// 参照が変わらない部分は React の useSyncExternalStore や WeakMap キャッシュで「変化なし」と判定でき、
// 無駄な再描画・再計算を避けられる。
function cloneTranscriptState(
  state: DaemonTranscriptState,
  opts: DaemonTranscriptReducerOptions,
  shareSideIndexes = false,
): DaemonTranscriptState {
  const next: DaemonTranscriptState = {
    ...state,
    now: opts.now ?? Date.now(),
    maxBlocks: opts.maxBlocks ?? state.maxBlocks,
    maxRetainedBytes: opts.maxRetainedBytes ?? state.maxRetainedBytes,
    retainSubagentBlocks:
      opts.retainSubagentBlocks ?? state.retainSubagentBlocks,
    // Lazy copy-on-write for
    // `blocks` + `blockIndexById`. Eager `[...state.blocks]` defeated the
    // `sortedBlocksCache` / `childrenIndexCache` WeakMaps — every dispatch
    // (even sidechannel-only events that don't touch blocks) produced a
    // fresh `blocks` reference, so the caches never hit. Now share the
    // reference; `takeBlocksOwnership` below copies just-in-time at the
    // first mutation. Identical behavior; the only observable diff is
    // that snapshots for non-block-mutating events keep the same
    // `state.blocks` identity, which is exactly what `useSyncExternalStore`
    // consumers + the WeakMap caches want.
    //
    // 日本語
    // `blocks` + `blockIndexById` の遅延 Copy-on-Write。以前のように即座に `[...state.blocks]` で
    // コピーすると、`sortedBlocksCache` / `childrenIndexCache` の WeakMap キャッシュが無意味になっていた。
    // どのディスパッチも（ブロックに触れないサイドチャネルだけのイベントでさえ）新しい `blocks` 参照を
    // 生んでいたので、キャッシュが一度も当たらなかった。現在は参照を共有し、下の `takeBlocksOwnership` が
    // 最初の変更の直前にコピーする。挙動は同じで、目に見える違いは、ブロックを変更しないイベントの
    // スナップショットが同じ `state.blocks` の同一性を保つ点だけ。これはまさに `useSyncExternalStore` の
    // 利用者と WeakMap キャッシュが望むことである。
    blocks: state.blocks,
    blockIndexById: state.blockIndexById,
    // Top-level streamed text cannot mutate these side indexes. Sharing them
    // avoids work proportional to historical tool count on every delta.
    // （トップレベルのストリーミングテキストはこれらの副索引を変更し得ない。共有することで、
    // テキスト差分のたびに過去のツール数に比例するコピー処理が走るのを避ける。）
    toolBlockByCallId: shareSideIndexes
      ? state.toolBlockByCallId
      : createIndex(state.toolBlockByCallId),
    pendingToolNameByCallId: shareSideIndexes
      ? state.pendingToolNameByCallId
      : createIndex(state.pendingToolNameByCallId),
    activeAssistantBlockByParent: shareSideIndexes
      ? state.activeAssistantBlockByParent
      : createIndex(state.activeAssistantBlockByParent),
    activeThoughtBlockByParent: shareSideIndexes
      ? state.activeThoughtBlockByParent
      : createIndex(state.activeThoughtBlockByParent),
    trimmedToolNotificationByCallId: shareSideIndexes
      ? state.trimmedToolNotificationByCallId
      : createIndex(state.trimmedToolNotificationByCallId),
    permissionBlockByRequestId: shareSideIndexes
      ? state.permissionBlockByRequestId
      : createIndex(state.permissionBlockByRequestId),
    // Other reducer events may mutate the inner progress records, so those
    // paths still deep-clone them before applying updates.
    // （他のリデューサーイベントは内側の進捗レコードを変更しうるので、その経路では更新前に
    // 中身まで（1 段深く）複製する。）
    toolProgress: shareSideIndexes
      ? state.toolProgress
      : createIndex(
          Object.fromEntries(
            Object.entries(state.toolProgress).map(([k, v]) => [k, { ...v }]),
          ),
        ),
    lastResyncRequired:
      state.lastResyncRequired !== undefined
        ? { ...state.lastResyncRequired }
        : undefined,
    // Share the reference — the reducer assigns a new object when
    // updating (never mutates in-place), so reference stability across
    // unrelated dispatches lets `useSyncExternalStore` subscribers
    // (e.g. `useDaemonFollowupSuggestion`) skip re-renders for events
    // that don't touch the suggestion.
    // （参照を共有する。リデューサーは更新時に新しいオブジェクトを代入し、決してその場で書き換えないので、
    // 無関係なディスパッチをまたいで参照が安定する。これにより `useSyncExternalStore` の購読者
    // （例: `useDaemonFollowupSuggestion`）は、提案に触れないイベントでの再描画を省ける。）
    lastFollowupSuggestion: state.lastFollowupSuggestion,
    // Same reference-stability contract: the reducer replaces the whole
    // array when appending, never mutates it in-place.
    // （同じく参照を安定させる約束: リデューサーは追加時に配列全体を置き換え、その場では書き換えない。）
    unrecognizedDiagnostics: state.unrecognizedDiagnostics,
  };
  const onTruncation = opts.onTruncation ?? truncationCallbacks.get(state);
  if (onTruncation) truncationCallbacks.set(next, onTruncation);
  return next;
}

// 【補足】2 つのブロックが同じ永続化レコード（sourceRecordIds の要素）を共有しているか。
// 1 つの記録レコードが複数ブロックに展開されるため、trim の切れ目がレコードの途中にならないよう判定に使う。
function sharesSourceRecordId(
  a: DaemonTranscriptBlock,
  b: DaemonTranscriptBlock,
): boolean {
  const aIds = a.sourceRecordIds;
  const bIds = b.sourceRecordIds;
  if (!aIds?.length || !bIds?.length) return false;
  const set = new Set(aIds);
  return bIds.some((recordId) => set.has(recordId));
}

// 【補足】ブロック数（maxBlocks）とバイト予算（maxRetainedBytes）を超えた分の古いブロックを削る。
// 毎回のリデュースの最後に呼ばれる。手順:
//   1. 上限内なら何もしない。
//   2. 記録に紐づかない一時的な Mod ログ（status/mod_log）を優先して捨てる。
//   3. 件数上限から削除数 removeCount を求め、さらにバイト予算を下回るまで古い方から増やす（最後の 1 件は必ず残す）。
//   4. 切れ目が同じ記録レコードの途中に来ないよう、前方へずらす。それができなければ後方へ戻す。
//   5. ブロック配列と索引を作り直し、消えたツール/承認ブロックの索引は番兵に置き換える。
//   6. 消えたブロックを指すアクティブポインタや parentBlockId を外す。
//   7. onTruncation コールバックで利用側（ページング処理など）に、残った最古レコード等を通知する。
function trimTranscriptState(
  state: DaemonTranscriptState,
  sideIndexesShared = false,
): DaemonTranscriptState {
  const overByteBudget = state.retainedBytes > state.maxRetainedBytes;
  if (state.blocks.length <= state.maxBlocks && !overByteBudget) return state;
  // Count-based floor: keep at most the last `maxBlocks` blocks. Keep at least
  // one block: a non-positive, non-finite, or fractional maxBlocks is a
  // degenerate input that must not evict the whole window nor leave removeCount
  // fractional (the record snap below indexes blocks[removeCount] and would
  // read one past the end of the block array).
  // （件数ベースの下限: 最大でも最後の `maxBlocks` 個だけ残す。最低 1 ブロックは残す。0 以下・非有限・
  // 小数の maxBlocks は異常な入力であり、ウィンドウ全体を追い出したり removeCount を小数にしたりしては
  // ならない（下のレコード境界合わせは blocks[removeCount] を参照するので、配列の末尾を 1 つ越えて読んでしまう）。）
  const effectiveMaxBlocks = Math.max(
    1,
    Math.floor(Number.isFinite(state.maxBlocks) ? state.maxBlocks : 1),
  );
  let bytes = state.retainedBytes;
  let remainingCount = state.blocks.length;
  const droppedModLogs = new Set<string>();
  // Replayed Mod logs can follow a persisted page. Drop these ephemeral rows
  // before trimming the record-bearing prefix that anchors older history.
  // （再生された Mod ログは、永続化済みのページの後に続くことがある。古い履歴の起点となる
  // 「記録を持つ先頭部分」を削る前に、これらの一時的な行を先に捨てる。）
  for (const block of state.blocks) {
    if (
      remainingCount <= 1 ||
      (remainingCount <= effectiveMaxBlocks && bytes <= state.maxRetainedBytes)
    ) {
      break;
    }
    if (
      block.kind === 'status' &&
      block.source === 'mod_log' &&
      !block.sourceRecordIds?.length
    ) {
      droppedModLogs.add(block.id);
      remainingCount -= 1;
      bytes -= estimateBlockBytes(block);
    }
  }
  const retainedBlocks =
    droppedModLogs.size > 0
      ? state.blocks.filter((block) => !droppedModLogs.has(block.id))
      : state.blocks;
  let removeCount = Math.max(0, retainedBlocks.length - effectiveMaxBlocks);
  for (let i = 0; i < removeCount; i += 1) {
    bytes -= estimateBlockBytes(retainedBlocks[i]!);
  }
  // Byte budget: keep evicting oldest blocks until the retained estimate is
  // back under the budget. The last block always survives, so the ceiling is
  // budget + one worst-case block rather than strictly the budget.
  // （バイト予算: 保持量の推定値が予算を下回るまで、最も古いブロックを追い出し続ける。最後のブロックは
  // 必ず残るので、上限は厳密な予算ではなく「予算 + 最悪ケースのブロック 1 つ分」になる。）
  while (
    removeCount < retainedBlocks.length - 1 &&
    bytes > state.maxRetainedBytes
  ) {
    bytes -= estimateBlockBytes(retainedBlocks[removeCount]!);
    removeCount += 1;
  }
  // Snap the cut to record boundaries: one persisted record fans out into
  // several blocks sharing a sourceRecordIds entry, and trimming is
  // block-granular, so the boundary can land mid-record. A partially evicted
  // record is unrecoverable from both directions — exclusive-before
  // pagination anchored at the shared record never returns the evicted
  // sibling blocks, and the recordId dedup filter drops any later page that
  // still advertises the recordId. Advance the cut until it no longer lands
  // inside a record, keeping the at-least-one-block floor.
  //
  // 日本語
  // 切れ目をレコード境界に合わせる: 1 つの永続化レコードは同じ sourceRecordIds を持つ複数ブロックに
  // 展開されるが、削減はブロック単位なので、境界がレコードの途中に来ることがある。一部だけ追い出された
  // レコードはどちらの方向からも復元できない。共有レコードを起点とする「それより前（起点を含まない）」の
  // ページングは追い出された兄弟ブロックを返さず、recordId の重複除去フィルターは、その recordId を
  // まだ含む後続ページを捨ててしまうからである。切れ目がレコード内に来なくなるまで前へ進める
  // （最低 1 ブロックは残す下限は保つ）。
  while (
    removeCount > 0 &&
    removeCount < retainedBlocks.length - 1 &&
    sharesSourceRecordId(
      retainedBlocks[removeCount - 1]!,
      retainedBlocks[removeCount]!,
    )
  ) {
    bytes -= estimateBlockBytes(retainedBlocks[removeCount]!);
    removeCount += 1;
  }
  // The forward snap can be pinned by the floor: the byte loop evicts down to
  // the last block and the snap's `removeCount < len - 1` bound stops there even
  // when the evicted tail shares a record with the surviving block — a
  // mid-record cut the snap detects but cannot fix by advancing. Back the cut
  // off the floor instead, re-retaining siblings while the boundary pair still
  // shares a record so the record stays whole. A single record can fan out into
  // several contiguous blocks, so this loops; when nothing is left to evict the
  // `removeCount === 0` guard below keeps the whole window rather than cutting
  // mid-record. This trades at most one extra retained record against the
  // budget, extending the "budget + one worst-case block" ceiling the byte loop
  // above already documents.
  //
  // 日本語
  // 前方への境界合わせは下限で止められることがある: バイトのループが最後のブロックまで追い出し、
  // 境界合わせの `removeCount < len - 1` という条件がそこで止まる。たとえ追い出した末尾が残るブロックと
  // レコードを共有していても、である（境界合わせが検出はできても前進では直せない、レコード途中の切断）。
  // その場合は逆に切れ目を後ろへ戻し、境界の 2 ブロックがレコードを共有している間は兄弟ブロックを
  // 保持し直してレコードを丸ごと残す。1 つのレコードは連続する複数ブロックに展開されうるのでループする。
  // 追い出せるものが無くなったら、下の `removeCount === 0` のガードがレコード途中で切らずに
  // ウィンドウ全体を残す。これは予算に対して最大でレコード 1 つ分を余分に保持する代わりのトレードオフで、
  // 上のバイトのループが既に述べている「予算 + 最悪ケースのブロック 1 つ分」の上限を少し広げる。
  while (
    removeCount > 0 &&
    sharesSourceRecordId(
      retainedBlocks[removeCount - 1]!,
      retainedBlocks[removeCount]!,
    )
  ) {
    removeCount -= 1;
    bytes += estimateBlockBytes(retainedBlocks[removeCount]!);
  }
  // Nothing evictable (e.g. one oversized block): skip the callback and
  // rebuild so the snapshot remains stable.
  // （追い出せるものが無い（例: 巨大なブロック 1 つだけ）: コールバックと再構築を省き、スナップショットを安定させる。）
  if (removeCount === 0 && droppedModLogs.size === 0) return state;
  state.retainedBytes = Math.max(0, bytes);
  const blocks =
    removeCount > 0 ? retainedBlocks.slice(removeCount) : retainedBlocks;
  const keptIds = new Set(blocks.map((block) => block.id));
  state.blocks = blocks;
  state.blockIndexById = rebuildDaemonTranscriptBlockIndex(blocks);
  // Trim replaces both collections with fresh objects; register ownership so
  // future appends in the same dispatch don't copy them again.
  // （削減で両方のコレクションを新しいオブジェクトに置き換えたので、所有権を登録しておく。
  // 同じディスパッチ内の後続の追加で再びコピーしないようにするため。）
  ownedBlocks.set(state, state.blocks);
  ownedBlockIndexes.set(state, state.blockIndexById);
  // 【補足】副索引を前スナップショットと共有している場合（テキスト差分だけのバッチ）は、
  // この後で書き換えるので、ここで自分専用にコピーしておく（共有先を汚さないため）。
  if (sideIndexesShared) {
    state.toolBlockByCallId = createIndex(state.toolBlockByCallId);
    state.activeAssistantBlockByParent = createIndex(
      state.activeAssistantBlockByParent,
    );
    state.activeThoughtBlockByParent = createIndex(
      state.activeThoughtBlockByParent,
    );
    state.trimmedToolNotificationByCallId = createIndex(
      state.trimmedToolNotificationByCallId,
    );
    state.permissionBlockByRequestId = createIndex(
      state.permissionBlockByRequestId,
    );
  }
  for (const [toolCallId, blockId] of Object.entries(state.toolBlockByCallId)) {
    if (!keptIds.has(blockId)) {
      state.toolBlockByCallId[toolCallId] = TRIMMED_TOOL_BLOCK_ID;
    }
  }
  pruneTrimmedToolIndexes(state);
  for (const [toolCallId] of Object.entries(
    state.trimmedToolNotificationByCallId,
  )) {
    if (state.toolBlockByCallId[toolCallId] !== TRIMMED_TOOL_BLOCK_ID) {
      delete state.trimmedToolNotificationByCallId[toolCallId];
    }
  }
  for (const [requestId, blockId] of Object.entries(
    state.permissionBlockByRequestId,
  )) {
    if (!keptIds.has(blockId)) {
      state.permissionBlockByRequestId[requestId] = TRIMMED_PERMISSION_BLOCK_ID;
    }
  }
  pruneTrimmedPermissionIndexes(state);
  // PR-K: tool blocks that survived trimming may still reference a
  // `parentBlockId` whose parent was just trimmed. The dangling id no
  // longer resolves via `blockIndexById`. Null it to give renderers a
  // clear "parent gone" signal. `parentToolCallId` stays — selectors keyed
  // on tool call id (not block id) survive trimming, and a downstream
  // re-fetch could resurrect the relationship if the parent ever
  // re-enters state via replay.
  // （PR-K: 削減を生き延びたツールブロックが、たった今削除された親の `parentBlockId` を参照していることがある。
  // その宙に浮いた ID はもう `blockIndexById` で引けないので、空にして描画側に「親が消えた」ことを明確に伝える。
  // `parentToolCallId` は残す。（ブロック ID ではなく）ツール呼び出し ID をキーにしたセレクターは削減後も
  // 機能し、親が再生などで再び状態に入ってくれば、後続の再取得で関係を復元できるため。）
  for (const block of state.blocks) {
    if (block.kind !== 'tool') continue;
    if (block.parentBlockId && !keptIds.has(block.parentBlockId)) {
      const writable = getWritableBlockById(state, block.id);
      if (writable?.kind === 'tool') {
        writable.parentBlockId = undefined;
      }
    }
  }
  if (!keptIds.has(state.activeUserBlockId ?? '')) {
    state.activeUserBlockId = undefined;
  }
  if (!keptIds.has(state.activeAssistantBlockId ?? '')) {
    state.activeAssistantBlockId = undefined;
  }
  if (!keptIds.has(state.activeThoughtBlockId ?? '')) {
    state.activeThoughtBlockId = undefined;
  }
  for (const [parentId, blockId] of Object.entries(
    state.activeAssistantBlockByParent,
  )) {
    if (!keptIds.has(blockId)) {
      delete state.activeAssistantBlockByParent[parentId];
    }
  }
  for (const [parentId, blockId] of Object.entries(
    state.activeThoughtBlockByParent,
  )) {
    if (!keptIds.has(blockId)) {
      delete state.activeThoughtBlockByParent[parentId];
    }
  }
  // Fired after the mutation completes so listeners observe the post-trim
  // window (e.g. re-anchoring an exclusive pagination anchor to the oldest
  // retained record — the evicted anchor can never be re-fetched).
  // （変更が完了した後に発火させ、リスナーが削減後のウィンドウを観測できるようにする
  // （例: 「それより前」方式のページングの起点を、保持されている最古のレコードに付け替える。
  // 追い出された起点は二度と再取得できないため）。）
  const oldestRetainedBlock = state.blocks.find(
    (block) => (block.sourceRecordIds?.length ?? 0) > 0,
  );
  truncationCallbacks.get(state)?.({
    kind: 'blocks',
    oldestRetainedRecordId: oldestRetainedBlock?.sourceRecordIds?.[0],
    evictedOldest: removeCount > 0,
    blockCount: state.blocks.length,
    retainedBytes: state.retainedBytes,
    maxBlocks: state.maxBlocks,
    maxRetainedBytes: state.maxRetainedBytes,
  });
  return state;
}

// 【補足】削除済み番兵になっているツールでも、プラン（TODO 計画）の更新だけはブロックを作り直す。
// プランは常に最新状態を表示し続けたい特別なツールで、削られたまま更新が見えなくなると困るため。
function shouldRecreateTrimmedToolBlock(
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): boolean {
  return (
    event.toolCallId === DAEMON_PLAN_TOOL_CALL_ID ||
    event.toolKind === 'updated_plan'
  );
}

/**
 * Lazy copy-on-write for `state.blocks`.
 *
 * `cloneTranscriptState` shares the parent's `blocks` reference (not
 * eager-copies) so non-block-mutating events keep the same array
 * identity — enabling the `sortedBlocksCache` / `childrenIndexCache`
 * WeakMaps to actually hit across dispatches. The first call to this
 * helper within a given reducer pass converts the shared reference into
 * an owned copy; subsequent calls in the same dispatch are no-ops
 * (already owned).
 *
 * Ownership is tracked via the module-level `ownedBlocks` WeakMap keyed
 * on the state object. The WeakMap value matches `state.blocks` once
 * the state has taken ownership of that array.
 *
 * 日本語
 * `state.blocks` の遅延 Copy-on-Write。
 *
 * `cloneTranscriptState` は親状態の `blocks` 参照を（即座にコピーせず）共有するので、ブロックを
 * 変更しないイベントでは配列の同一性が保たれ、`sortedBlocksCache` / `childrenIndexCache` の WeakMap が
 * ディスパッチをまたいで実際にヒットする。1 回のリデュース処理内でこのヘルパーを最初に呼ぶと、
 * 共有参照が自分専用のコピーに変わり、同じディスパッチ内の以降の呼び出しは何もしない（所有済み）。
 *
 * 所有権はモジュールレベルの WeakMap `ownedBlocks`（状態オブジェクトをキーとする）で追跡する。
 * 状態がその配列の所有権を取ると、WeakMap の値が `state.blocks` と一致する。
 * 【補足】ownedBlockIndexes は blockIndexById について同じことを行う。
 */
const ownedBlocks = new WeakMap<
  DaemonTranscriptState,
  readonly DaemonTranscriptBlock[]
>();
const ownedBlockIndexes = new WeakMap<
  DaemonTranscriptState,
  Readonly<Record<string, number>>
>();

function takeBlocksOwnership(state: DaemonTranscriptState): void {
  if (ownedBlocks.get(state) === state.blocks) return;
  state.blocks = [...state.blocks];
  ownedBlocks.set(state, state.blocks);
}

function takeBlockIndexOwnership(state: DaemonTranscriptState): void {
  if (ownedBlockIndexes.get(state) === state.blockIndexById) return;
  state.blockIndexById = createIndex(state.blockIndexById);
  ownedBlockIndexes.set(state, state.blockIndexById);
}

/**
 * Whether a transcript block is a user turn a rewind may target.
 *
 * The SDK's legacy ordinal traversal excludes background notifications and
 * injected mid-turn messages. Prompt-ID lookup uses the same classification
 * to ignore injected rows that share their owner's identity.
 *
 * 日本語
 * トランスクリプトのブロックが、巻き戻し（rewind）の対象にできるユーザーターンかどうか。
 *
 * SDK の従来の序数（何番目のターンか）によるたどり方は、バックグラウンド通知と、ターン途中で
 * 注入されたメッセージを除外する。プロンプト ID による検索も同じ分類を使い、持ち主と同じ ID を持つ
 * 注入行を無視する。
 * 【補足】エージェント間で送られたメッセージ（sentTo 付きのメタ情報）も、ユーザー自身の発言ではないので除外する。
 */
export function isDaemonRewindUserBlock(
  block: DaemonTranscriptBlock | undefined,
): boolean {
  if (block?.kind !== 'user') return false;
  const meta = block.meta;
  const source = meta?.['source'];
  return (
    source !== 'background_notification' &&
    source !== 'mid_turn_message_injected' &&
    parseQwenAgentMessageMeta(meta?.[QWEN_AGENT_MESSAGE_META_KEY])?.sentTo ===
      undefined
  );
}

export function findDaemonRewindUserBlock(
  blocks: readonly DaemonTranscriptBlock[],
  promptId: string,
): DaemonTextTranscriptBlock | undefined {
  // Injected mid-turn rows may share their owner's prompt ID.
  // （ターン途中で注入された行は、持ち主と同じプロンプト ID を持つことがある。）
  // 【補足】promptId から巻き戻し対象のユーザーブロックを探す。候補がちょうど 1 つのときだけ返し、
  // 0 個や複数（曖昧）なら undefined にして誤ったターンへ巻き戻すのを防ぐ。
  const matches = blocks.filter(
    (block): block is DaemonTextTranscriptBlock =>
      block.kind === 'user' &&
      isDaemonRewindUserBlock(block) &&
      block.promptId === promptId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// Applies a legacy daemon rewind event to this in-memory transcript only.
// （従来形式（replay 無し）のデーモンの巻き戻しイベントを、このメモリ上のトランスクリプトにだけ適用する。）
// 【補足】先頭から数えて targetTurnIndex 番目（0 始まり）のユーザーターンを探し、そのブロック以降を切り落とす。
// 指定番号がターン数以上なら、最後のユーザーターン以降を切り落とす。
function rewindTranscriptToUserTurn(
  state: DaemonTranscriptState,
  targetTurnIndex: number,
): void {
  let userTurnIndex = 0;
  let lastUserIndex = -1;

  for (let index = 0; index < state.blocks.length; index += 1) {
    const block = state.blocks[index];
    // Same rule as the renderer, or a legacy turn index resolves onto the
    // injected row that does not occupy an ordinal.
    // （描画側と同じ規則を使う。さもないと従来のターン番号が、番号を占めない注入行に解決されてしまう。）
    if (!isDaemonRewindUserBlock(block)) {
      continue;
    }
    lastUserIndex = index;
    if (userTurnIndex === targetTurnIndex) {
      truncateTranscriptBeforeBlock(state, index);
      return;
    }
    userTurnIndex += 1;
  }

  if (lastUserIndex >= 0 && targetTurnIndex >= userTurnIndex) {
    truncateTranscriptBeforeBlock(state, lastUserIndex);
  }
}

// 【補足】blockIndex 番目以降のブロックをすべて削除し（＝それより前だけ残す）、索引を作り直す。
// 巻き戻しで使われる。notify が true なら onTruncation で利用側に通知する（replay での全置換時は false）。
function truncateTranscriptBeforeBlock(
  state: DaemonTranscriptState,
  blockIndex: number,
  notify = true,
): void {
  takeBlocksOwnership(state);
  const originalLength = state.blocks.length;
  let droppedBytes = 0;
  for (let index = blockIndex; index < state.blocks.length; index += 1) {
    const block = state.blocks[index];
    if (block) droppedBytes += estimateBlockBytes(block);
  }
  state.blocks = state.blocks.slice(0, blockIndex);
  state.retainedBytes = Math.max(0, state.retainedBytes - droppedBytes);
  ownedBlocks.set(state, state.blocks);
  rebuildTranscriptIndexes(state);
  ownedBlockIndexes.set(state, state.blockIndexById);
  if (notify && state.blocks.length < originalLength) {
    // A rewind frees retention capacity just like an eviction does. Fire the
    // same 'blocks' truncation signal so consumers reconciling a pagination
    // capacity latch on freed capacity observe rewinds too. `evictedOldest`
    // is false: a rewind drops the NEWEST blocks, so the oldest pagination
    // anchor stays valid and must not be re-anchored.
    // （巻き戻しも、追い出しと同様に保持容量を空ける。同じ 'blocks' の打ち切りシグナルを発火させ、
    // 「空き容量」でページングの容量ラッチを調整している利用者が巻き戻しも観測できるようにする。
    // `evictedOldest` は false: 巻き戻しは「最新」のブロックを落とすので、最古のページング起点は
    // 有効なままで、付け替えてはならない。）
    const oldestRetainedBlock = state.blocks.find(
      (block) => (block.sourceRecordIds?.length ?? 0) > 0,
    );
    truncationCallbacks.get(state)?.({
      kind: 'blocks',
      oldestRetainedRecordId: oldestRetainedBlock?.sourceRecordIds?.[0],
      evictedOldest: false,
      blockCount: state.blocks.length,
      retainedBytes: state.retainedBytes,
      maxBlocks: state.maxBlocks,
      maxRetainedBytes: state.maxRetainedBytes,
    });
  }
}

// 【補足】残っているブロックから各索引を作り直し、アクティブポインタや一時状態をすべてリセットする。
// 削除されたツールの進捗（toolProgress）も掃除する。巻き戻し後に「何も進行中でない」状態にするため。
function rebuildTranscriptIndexes(state: DaemonTranscriptState): void {
  state.blockIndexById = rebuildDaemonTranscriptBlockIndex(state.blocks);
  state.toolBlockByCallId = createIndex();
  state.pendingToolNameByCallId = createIndex();
  state.permissionBlockByRequestId = createIndex();
  state.trimmedToolNotificationByCallId = createIndex();
  state.activeUserBlockId = undefined;
  state.activeAssistantBlockId = undefined;
  state.activeThoughtBlockId = undefined;
  state.activeAssistantBlockByParent = createIndex();
  state.activeThoughtBlockByParent = createIndex();
  state.currentToolCallId = undefined;
  state.pendingUserShellCommand = undefined;
  state.lastFollowupSuggestion = undefined;
  const liveToolCallIds = new Set<string>();
  for (const block of state.blocks) {
    if (block.kind === 'tool') {
      state.toolBlockByCallId[block.toolCallId] = block.id;
      liveToolCallIds.add(block.toolCallId);
    } else if (block.kind === 'permission') {
      state.permissionBlockByRequestId[block.requestId] = block.id;
    }
  }

  for (const toolCallId of Object.keys(state.toolProgress)) {
    if (!liveToolCallIds.has(toolCallId)) {
      delete state.toolProgress[toolCallId];
    }
  }
}

// 【補足】ブロックを末尾に追加する。共有中の配列・索引を壊さないよう、先に所有権を取って（必要ならコピーして）から
// push し、索引とバイト推定値も更新する。`as DaemonTranscriptBlock[]` は readonly 型を外すための型アサーション。
function appendBlock(
  state: DaemonTranscriptState,
  block: DaemonTranscriptBlock,
): void {
  takeBlocksOwnership(state);
  takeBlockIndexOwnership(state);
  (state.blockIndexById as Record<string, number>)[block.id] =
    state.blocks.length;
  (state.blocks as DaemonTranscriptBlock[]).push(block);
  state.retainedBytes += estimateBlockBytes(block);
}

// 【補足】ID から「書き換えてよい」ブロックを取得する。元のブロックは前のスナップショットと共有されているので、
// 複製（cloneBlockForWrite）を作って配列の同じ位置に差し替え、その複製を返す。呼び出し側はそれを直接変更してよい。
// これにより、旧スナップショットを参照している UI に影響を与えずに更新できる（イミュータブル更新の核心部分）。
// 注意: 呼ぶたびに複製するので、同一ディスパッチ内で同じブロックを何度も取るとそのたびにコピーが走る。
function getWritableBlockById(
  state: DaemonTranscriptState,
  blockId: string | undefined,
): DaemonTranscriptBlock | undefined {
  if (!blockId) return undefined;
  const index = state.blockIndexById[blockId];
  if (index === undefined) return undefined;
  const block = state.blocks[index];
  if (!block || block.id !== blockId) return undefined;
  const cloned = cloneBlockForWrite(block);
  // Lazy COW: this writes to `state.blocks[index]`. Without ownership,
  // we'd mutate the parent state's array. Take ownership first.
  // （遅延 COW: ここで `state.blocks[index]` に書き込む。所有権が無いと親状態の配列を書き換えてしまうので、先に所有権を取る。）
  takeBlocksOwnership(state);
  (state.blocks as DaemonTranscriptBlock[])[index] = cloned;
  return cloned;
}

// 【補足】書き込み用にブロックを複製する。基本はスプレッドによる浅いコピーだが、permission / tool ブロックの
// 入れ子オブジェクト（プレビュー・生入力/出力など）は後でその場で変更されうるため、cloneJsonLike で中まで複製する。
function cloneBlockForWrite(
  block: DaemonTranscriptBlock,
): DaemonTranscriptBlock {
  if (block.kind === 'permission') {
    return {
      ...block,
      options: block.options.map((option) => cloneJsonLike(option)),
      toolCall: cloneJsonLike(block.toolCall),
      preview: cloneJsonLike(block.preview),
    };
  }
  if (block.kind === 'tool') {
    return {
      ...block,
      preview: cloneJsonLike(block.preview),
      resultPreview: cloneJsonLike(block.resultPreview),
      content: cloneJsonLike(block.content),
      locations: cloneJsonLike(block.locations),
      rawInput: cloneJsonLike(block.rawInput),
      rawOutput: cloneJsonLike(block.rawOutput),
    };
  }
  if (block.kind === 'user' && block.resourceLinks) {
    return { ...block, resourceLinks: cloneJsonLike(block.resourceLinks) };
  }
  return { ...block };
}

// 【補足】同じ URI のリソースリンクが再度届いたときのマージ規則。
// - 基本は既存（existing）の値を優先する（`{ ...incoming, ...existing }`）。
// - ただし既存側が null/undefined の項目は、新しく届いた値で埋める。
// - annotations / _meta はオブジェクト同士を 1 段だけマージし、既存側で null の項目は新しい値を残す。
function mergeResourceLink(
  existing: DaemonResourceLink | undefined,
  incoming: DaemonResourceLink,
): DaemonResourceLink {
  if (!existing) return cloneJsonLike(incoming);
  const merged = { ...incoming, ...existing };
  for (const key of [
    'mimeType',
    'size',
    'description',
    'title',
    'annotations',
    '_meta',
  ] as const) {
    if (existing[key] == null && incoming[key] !== undefined) {
      Object.assign(merged, { [key]: incoming[key] });
    }
  }
  for (const key of ['annotations', '_meta'] as const) {
    const previous = existing[key];
    const next = incoming[key];
    if (previous && next) {
      Object.assign(merged, {
        [key]: {
          ...next,
          ...Object.fromEntries(
            Object.entries(previous).filter(
              ([field, value]) => value != null || !(field in next),
            ),
          ),
        },
      });
    }
  }
  return cloneJsonLike(merged);
}

// 【補足】ブロック ID を「接頭辞-連番」（例: tool-12）で払い出す。連番は状態ごとに単調増加する。
function allocateBlockId(state: DaemonTranscriptState, prefix: string): string {
  const id = `${prefix}-${state.nextOrdinal}`;
  state.nextOrdinal += 1;
  return id;
}

// 【補足】承認要求に含まれる toolCall から、ツール呼び出し ID・ツール名・種類を取り出す。
// ツール名は _meta.toolName を優先する（ACP の toolCall 本体の name は表示用タイトルの場合があるため【推測】）。
function getPermissionToolIdentity(toolCall: unknown): {
  toolCallId?: string;
  toolName?: string;
  toolKind?: string;
} {
  if (!isRecord(toolCall)) return {};
  const meta = isRecord(toolCall['_meta']) ? toolCall['_meta'] : undefined;
  const toolCallId = getFirstString(toolCall, ['toolCallId', 'id']);
  const toolName =
    getFirstString(meta, ['toolName']) ??
    getFirstString(toolCall, ['toolName', 'name']);
  const toolKind = getFirstString(toolCall, ['kind']);
  const identity: {
    toolCallId?: string;
    toolName?: string;
    toolKind?: string;
  } = {};
  if (toolCallId) identity.toolCallId = toolCallId;
  if (toolName) identity.toolName = toolName;
  if (toolKind) identity.toolKind = toolKind;
  return identity;
}

// 【補足】非テキストのブロック（ツール・シェル・承認・ステータス等）を追加した後に呼び、
// アクティブなテキストブロックを閉じる。これにより、後続のテキスト差分は直前のテキストブロックに連結されず、
// ツールカードの「後ろ」に新しいブロックとして表示される（表示順を保つため）。
// サブエージェント内なら、その親に属するアクティブブロックだけを閉じる。
function clearActiveText(
  state: DaemonTranscriptState,
  parentToolCallId?: string,
): void {
  if (parentToolCallId) {
    clearActiveAssistantForParent(state, parentToolCallId);
    clearActiveThoughtForParent(state, parentToolCallId);
  } else {
    finishAssistant(state);
    state.activeUserBlockId = undefined;
  }
}

// 【補足】既存ブロックのテキストに追記した結果を、上限文字数内に収めて返す。既に上限に達していれば追記を捨て、
// 打ち切りを通知する。保持バイト数は UTF-16 の 1 コード単位 = 2 バイトとして増分を加算する。
function appendBoundedText(
  state: DaemonTranscriptState,
  block: DaemonTranscriptBlock,
  text: string,
): string {
  const existing = 'text' in block ? block.text : '';
  let next: string;
  if (existing.length >= MAX_TEXT_BLOCK_LENGTH) {
    if (text) reportTextTruncation(state, block.id, block.sourceRecordIds);
    next = existing;
  } else {
    next = truncateText(
      state,
      block.id,
      block.sourceRecordIds,
      existing + text,
    );
  }
  state.retainedBytes += (next.length - existing.length) * 2;
  return next;
}

function truncateTextAtLimit(text: string): string {
  if (text.length <= MAX_TEXT_BLOCK_LENGTH) return text;
  const keepLength = Math.max(
    0,
    MAX_TEXT_BLOCK_LENGTH - TEXT_TRUNCATED_SUFFIX.length,
  );
  // detach: a bare slice would keep the oversized parent string's backing
  // store alive for as long as the block is retained.
  // （detach する: 単なる slice だと、ブロックが保持されている間ずっと、巨大な元文字列の内部バッファが
  // 解放されずに残ってしまう（V8 などの JS エンジンは slice 結果を元文字列への参照として持つことがあるため）。）
  return `${detachString(text.slice(0, keepLength))}${TEXT_TRUNCATED_SUFFIX}`;
}

// 【補足】上限を超えるテキストを打ち切り、onTruncation で 'text' 種別の通知を送る。
// reportTextTruncation がその通知本体（利用側は「全文を取得し直す」等の対応ができる【推測】）。
function truncateText(
  state: DaemonTranscriptState,
  blockId: string,
  sourceRecordIds: readonly string[] | undefined,
  text: string,
): string {
  if (text.length <= MAX_TEXT_BLOCK_LENGTH) return text;
  reportTextTruncation(state, blockId, sourceRecordIds);
  return truncateTextAtLimit(text);
}

function reportTextTruncation(
  state: DaemonTranscriptState,
  blockId: string,
  sourceRecordIds?: readonly string[],
): void {
  truncationCallbacks.get(state)?.({
    kind: 'text',
    blockId,
    sourceRecordIds,
  });
}

/**
 * Cheap structural size estimate of a retained value (bytes). Strings count
 * as 2 bytes per UTF-16 code unit; records/arrays add a small per-entry
 * overhead. Deliberately approximate: it drives the retention byte budget,
 * not billing. The walk is bounded by the same depth cap as cloning.
 *
 * 日本語
 * 保持している値の構造的なサイズ（バイト）を安価に推定する。文字列は UTF-16 の 1 コード単位あたり
 * 2 バイト、レコード/配列は要素ごとに小さなオーバーヘッドを加える。意図的に概算であり、保持量の
 * バイト予算の判断に使うもので、課金計算用ではない。走査の深さは複製と同じ上限で制限される。
 */
function estimateRetainedBytes(value: unknown, depth = 0): number {
  if (depth > MAX_CLONE_DEPTH) return 0;
  if (typeof value === 'string') return value.length * 2;
  if (typeof value === 'number' || typeof value === 'boolean') return 16;
  // Binary payloads (Blob/File, ArrayBuffer, typed-array/DataView views) carry
  // their content in non-enumerable internal slots, so the record walk below
  // would only charge the fixed object overhead for them. Charge by real binary
  // size instead, or media-heavy transcripts never trip the budget — the OOM
  // class this budget exists to stop.
  // （バイナリのペイロード（Blob/File、ArrayBuffer、型付き配列/DataView のビュー）は中身を列挙できない
  // 内部スロットに持つため、下のレコード走査では固定のオブジェクトオーバーヘッドしか計上されない。
  // 代わりに実際のバイナリサイズで計上する。さもないと画像などメディアの多いトランスクリプトが予算に
  // 引っかからず、この予算が防ぐべきメモリ不足（OOM）を招いてしまう。）
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value.size;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (Array.isArray(value)) {
    let total = 32;
    for (const entry of value) {
      total += estimateRetainedBytes(entry, depth + 1);
    }
    return total;
  }
  if (isRecord(value)) {
    let total = 64;
    for (const [key, entry] of Object.entries(value)) {
      total += key.length * 2 + estimateRetainedBytes(entry, depth + 1);
    }
    return total;
  }
  return 0;
}

export function estimateDaemonTranscriptBlockBytes(
  block: DaemonTranscriptBlock,
): number {
  return estimateRetainedBytes(block);
}

const estimateBlockBytes = estimateDaemonTranscriptBlockBytes;

// 【補足】索引用のオブジェクトを作る。Object.create(null) でプロトタイプを持たない「素の辞書」にすることで、
// キーが 'constructor' や '__proto__' のような ID でも Object.prototype のプロパティと衝突しない
// （Java の HashMap に近い振る舞いにするため）。source があれば中身をコピーする。
function createIndex<T>(
  source?: Readonly<Record<string, T>>,
): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, source);
}

function stringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function unionStrings(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!left && !right) return undefined;
  return [...new Set([...(left ?? []), ...(right ?? [])])];
}

// 【補足】ツール索引に残る「削除済み番兵」が maxBlocks 件を超えたら、古いものから索引ごと削除する。
// 番兵は削除後の遅延更新を正しく扱うために残すが、無限に溜まると長いセッションでメモリが増え続けるため。
function pruneTrimmedToolIndexes(state: DaemonTranscriptState): void {
  const maxTrimmedEntries = Math.max(0, state.maxBlocks);
  const trimmedToolCallIds = Object.entries(state.toolBlockByCallId)
    .filter(([, blockId]) => blockId === TRIMMED_TOOL_BLOCK_ID)
    .map(([toolCallId]) => toolCallId);
  const overflow = trimmedToolCallIds.length - maxTrimmedEntries;
  if (overflow <= 0) return;
  for (const toolCallId of trimmedToolCallIds.slice(0, overflow)) {
    delete state.toolBlockByCallId[toolCallId];
    delete state.trimmedToolNotificationByCallId[toolCallId];
  }
}

/**
 * Mirror `pruneTrimmedToolIndexes` for the
 * permission index. In long sessions where many permission requests are
 * trimmed out, `permissionBlockByRequestId` would grow unboundedly
 * because the trimmed sentinel `TRIMMED_PERMISSION_BLOCK_ID` is written
 * by `trimTranscriptState` but never deleted. Cap to `maxBlocks` worth
 * of trimmed entries — beyond that, the historical record of
 * "this requestId was once seen" stops being useful (any later resolved
 * event will fall through and we'd still rather drop it than orphan).
 *
 * 日本語
 * 承認要求の索引について `pruneTrimmedToolIndexes` と同じことを行う。多数の承認要求が削減される長い
 * セッションでは、削除済み番兵 `TRIMMED_PERMISSION_BLOCK_ID` が `trimTranscriptState` によって書き込まれる
 * だけで決して消されないため、`permissionBlockByRequestId` が際限なく増えてしまう。削除済みエントリは
 * `maxBlocks` 件分までに制限する。それを超えると「この requestId をかつて見た」という履歴は役に立たなく
 * なる（後で解決イベントが来ても素通りするが、孤立ブロックを作るよりは捨てる方がよい）。
 */
function pruneTrimmedPermissionIndexes(state: DaemonTranscriptState): void {
  const maxTrimmedEntries = Math.max(0, state.maxBlocks);
  const trimmedRequestIds = Object.entries(state.permissionBlockByRequestId)
    .filter(([, blockId]) => blockId === TRIMMED_PERMISSION_BLOCK_ID)
    .map(([requestId]) => requestId);
  const overflow = trimmedRequestIds.length - maxTrimmedEntries;
  if (overflow <= 0) return;
  for (const requestId of trimmedRequestIds.slice(0, overflow)) {
    delete state.permissionBlockByRequestId[requestId];
  }
}

// 【補足】配列とプレーンオブジェクトを再帰的に複製する簡易ディープコピー（深さ上限あり）。
// 文字列・数値などのプリミティブや Blob などはそのまま返す（不変または共有して問題ないため）。
function cloneJsonLike<T>(value: T, depth = 0): T {
  if (depth > MAX_CLONE_DEPTH) return value;
  if (Array.isArray(value)) {
    return value.map((entry) => cloneJsonLike(entry, depth + 1)) as T;
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        cloneJsonLike(entry, depth + 1),
      ]),
    ) as T;
  }
  return value;
}

/* ──────────────────────────────────────────────────────────────────────────
 * PR-B helpers: timestamp ordering + formatting
 * ──────────────────────────────────────────────────────────────────────── */

// 【補足】ここから PR-B で追加された補助関数: タイムスタンプによる並べ替えと書式化。

/**
 * Return transcript blocks sorted by **daemon-authoritative** ordering. Use
 * this instead of `state.blocks` when displaying a long session where event
 * id 5 may arrive AFTER event id 7 (typical in SSE replay-after-reconnect).
 *
 * Ordering precedence:
 *   1. `eventId` (daemon-monotonic SSE cursor) — primary key
 *   2. `serverTimestamp` (daemon wall clock) — fallback for synthetic frames
 *   3. `clientReceivedAt` (local clock) — last resort
 *
 * Returns a new array — callers can rely on referential stability of
 * untouched blocks (structural sharing in the reducer) but the array
 * itself is fresh.
 *
 * 日本語
 * トランスクリプトのブロックを **デーモンを正とする** 順序で並べ替えて返す。SSE の再接続後の再送などで
 * イベント ID 5 が ID 7 より後に届きうる長いセッションを表示するときは、`state.blocks` の代わりにこれを使う。
 *
 * 順序の優先度:
 *   1. `eventId`（デーモン側で単調増加する SSE カーソル）— 主キー
 *   2. `serverTimestamp`（デーモンの壁時計）— 合成フレーム用のフォールバック
 *   3. `clientReceivedAt`（ローカルの時計）— 最後の手段
 *
 * 新しい配列を返す。変更されていないブロックの参照の安定性（リデューサーの構造共有）には頼れるが、
 * 配列自体は新しいものになる。
 */
/**
 * Memoize by `state.blocks` array reference. The reducer
 * already preserves the same array reference for non-block-mutating events
 * (approval_mode change, session metadata, status, etc.), so this WeakMap
 * cache returns the same sorted array across renders that don't touch
 * `blocks`. Frees React `useSyncExternalStore`-style consumers from the
 * O(n log n) re-sort on every dispatch.
 *
 * 日本語
 * `state.blocks` 配列の参照をキーにメモ化する。リデューサーはブロックを変更しないイベント
 * （承認モードの変更、セッションのメタ情報、ステータス等）では同じ配列参照を保つので、この WeakMap
 * キャッシュは `blocks` に触れない描画をまたいで同じ並べ替え済み配列を返す。これにより React の
 * `useSyncExternalStore` 的な利用者が、ディスパッチのたびに O(n log n) の再ソートをせずに済む。
 * 【補足】WeakMap のキーは弱参照なので、古いスナップショットの配列が GC されればキャッシュも自動で消える。
 */
const sortedBlocksCache = new WeakMap<
  readonly DaemonTranscriptBlock[],
  readonly DaemonTranscriptBlock[]
>();

export function selectTranscriptBlocksOrderedByEventId(
  state: DaemonTranscriptState,
): readonly DaemonTranscriptBlock[] {
  const cached = sortedBlocksCache.get(state.blocks);
  if (cached) return cached;
  const orderKeyByBlockId = buildEventOrderKeys(state.blocks);
  const sorted = [...state.blocks].sort((a, b) =>
    compareBlocksByEventOrder(a, b, orderKeyByBlockId),
  );
  sortedBlocksCache.set(state.blocks, sorted);
  return sorted;
}

/* ──────────────────────────────────────────────────────────────────────────
 * PR-E selectors — sidechannel state queries
 * ──────────────────────────────────────────────────────────────────────── */

// 【補足】ここから PR-E のセレクター: ブロック以外のサイドチャネル状態（実行中ツール・承認モード等）の問い合わせ。

/**
 * Return the currently-running tool block, or `undefined` when no tool is
 * in flight. Used by UI to render a "正在运行 X" header without scanning
 * `blocks[]`.
 *
 * 日本語
 * 現在実行中のツールブロックを返す。実行中のツールが無ければ `undefined`。UI が `blocks[]` を走査せずに
 * 「X を実行中（正在运行 X）」のようなヘッダーを表示するために使う。
 */
export function selectCurrentTool(
  state: DaemonTranscriptState,
): Extract<DaemonTranscriptBlock, { kind: 'tool' }> | undefined {
  const id = state.currentToolCallId;
  if (!id) return undefined;
  const blockId = state.toolBlockByCallId[id];
  if (!blockId || blockId === TRIMMED_TOOL_BLOCK_ID) return undefined;
  const index = state.blockIndexById[blockId];
  if (index === undefined) return undefined;
  const block = state.blocks[index];
  return block?.kind === 'tool' ? block : undefined;
}

/**
 * Approval mode currently active for the session, mirrored from
 * `session.approval_mode.changed` events. `undefined` until the daemon
 * emits at least one change event.
 *
 * 日本語
 * セッションで現在有効な承認モード（ツール実行を自動承認するか等）。`session.approval_mode.changed`
 * イベントから写したもので、デーモンが変更イベントを 1 回以上送るまでは `undefined`。
 */
export function selectApprovalMode(
  state: DaemonTranscriptState,
): string | undefined {
  return state.approvalMode;
}

/**
 * Most recent follow-up suggestion observed for the session, mirrored
 * from `followup.suggestion` events. Adapters render the `suggestion`
 * as ghost-text in their input placeholder. Returns `undefined` until
 * the daemon emits at least one suggestion, or after the consumer
 * clears it via `clearFollowupSuggestion` (typically on sendPrompt).
 *
 * 日本語
 * セッションで観測された最新のフォローアップ提案（次に入力しそうな内容）。`followup.suggestion` イベントから
 * 写したもの。アダプターは `suggestion` を入力欄のプレースホルダーにゴーストテキストとして表示する。
 * デーモンが提案を 1 回以上送るまで、または利用側が `clearFollowupSuggestion` で消した後
 * （通常は sendPrompt 時）は `undefined` を返す。
 */
export function selectLastFollowupSuggestion(
  state: DaemonTranscriptState,
): { suggestion: string; promptId: string } | undefined {
  return state.lastFollowupSuggestion;
}

/**
 * Forward-compatibility diagnostics mirrored from normalizer-classified
 * `unrecognized_event` / `unrecognized_session_update` debug events. These
 * live outside `blocks[]` (see `appendUnrecognizedDiagnostic`), so developer
 * tooling can still inspect them after renderers hide them. Bounded by
 * `UNRECOGNIZED_DIAGNOSTICS_LIMIT`, newest last.
 *
 * 日本語
 * ノーマライザーが分類した `unrecognized_event` / `unrecognized_session_update` の debug イベントから
 * 写した前方互換の診断情報。これらは `blocks[]` の外に置かれる（`appendUnrecognizedDiagnostic` 参照）ので、
 * 描画側が非表示にした後も開発者ツールから調べられる。件数は `UNRECOGNIZED_DIAGNOSTICS_LIMIT` までで、最新が末尾。
 */
export function selectUnrecognizedDiagnostics(
  state: DaemonTranscriptState,
): readonly DaemonUnrecognizedDiagnostic[] {
  return state.unrecognizedDiagnostics;
}

/**
 * Per-tool progress query. Returns `undefined` if no progress has been
 * recorded for the given toolCallId. The shape `{ ratio?, step? }` matches
 * the eventual `tool.progress` event payload (daemon-side emission
 * pending — SDK is ready to consume).
 *
 * @alpha The daemon does not emit `tool.progress` yet, so this selector is
 * provisional until that event lands.
 *
 * 日本語
 * ツールごとの進捗の問い合わせ。指定の toolCallId について進捗が記録されていなければ `undefined`。
 * 形 `{ ratio?, step? }`（進捗率と現在のステップ名）は、将来の `tool.progress` イベントのペイロードに
 * 合わせてある（デーモン側の送出は未実装で、SDK 側は受け取る準備ができている）。
 *
 * @alpha デーモンはまだ `tool.progress` を送らないので、このセレクターはそのイベントが入るまで暫定。
 */
export function selectToolProgress(
  state: DaemonTranscriptState,
  toolCallId: string,
): { ratio?: number; step?: string } | undefined {
  return state.toolProgress[toolCallId];
}

/**
 * PR-K (post-rebase): return the **direct** child tool blocks of a given
 * sub-agent delegation, identified by the parent tool call id (the
 * `toolCallId` of the `Task`-equivalent tool the main agent called).
 *
 * Renderers use this to draw a nested view: render the parent tool block
 * as a folder header and the children as indented descendants. To walk
 * transitive descendants (nested sub-agents), call recursively on each
 * child's `toolCallId`.
 *
 * Returns an empty array when the parent has no recorded children, e.g.,
 * the daemon hasn't seen any sub-agent activity yet or the children were
 * already trimmed by `maxBlocks`. Blocks are returned in insertion order
 * (i.e., the order the reducer accumulated them).
 *
 * Daemon does not emit cycles, but a hypothetical buggy emit (A→B, B→A)
 * would surface as mutual children here; renderers walking parents must
 * detect cycles defensively.
 *
 * 日本語
 * PR-K（リベース後）: 指定したサブエージェント委譲の **直接の** 子ツールブロックを返す。委譲は親の
 * ツール呼び出し ID（メインエージェントが呼んだ `Task` 相当ツールの `toolCallId`）で指定する。
 *
 * 描画側はこれで入れ子の表示を作る: 親ツールブロックをフォルダーの見出しのように描き、子をインデントした
 * 子孫として描く。間接的な子孫（入れ子のサブエージェント）までたどるには、各子の `toolCallId` で再帰的に呼ぶ。
 *
 * 親に記録済みの子が無ければ空配列を返す（例: デーモンがまだサブエージェントの活動を見ていない、
 * あるいは子が既に `maxBlocks` で削られた）。ブロックは挿入順（リデューサーが蓄積した順）で返る。
 *
 * デーモンは循環を送らないが、仮にバグで (A→B, B→A) が送られると、ここでは相互に子として現れる。
 * 親をたどる描画側は、防御的に循環を検出しなければならない。
 */
/**
 * Memoized reverse index. The naive `state.blocks.filter`
 * was O(n) per call; in a render tree with m parent blocks each querying
 * their children, total work was O(n*m). Now we build a single
 * `Map<parentToolCallId, DaemonToolTranscriptBlock[]>` lazily per
 * `state.blocks` reference (via WeakMap) — each lookup becomes O(1)
 * after the first call for a given snapshot.
 *
 * 日本語
 * メモ化した逆引き索引。素朴な `state.blocks.filter` は 1 回の呼び出しが O(n) で、m 個の親ブロックが
 * それぞれ子を問い合わせる描画ツリーでは合計 O(n*m) になっていた。現在は `state.blocks` の参照ごとに
 * （WeakMap 経由で）`Map<parentToolCallId, DaemonToolTranscriptBlock[]>` を 1 つだけ遅延構築するので、
 * 同じスナップショットでは初回以降の検索が O(1) になる。
 */
const childrenIndexCache = new WeakMap<
  readonly DaemonTranscriptBlock[],
  Map<string, readonly DaemonToolTranscriptBlock[]>
>();

const EMPTY_CHILD_LIST: readonly DaemonToolTranscriptBlock[] = Object.freeze(
  [],
);

function getOrBuildChildrenIndex(
  blocks: readonly DaemonTranscriptBlock[],
): Map<string, readonly DaemonToolTranscriptBlock[]> {
  const cached = childrenIndexCache.get(blocks);
  if (cached) return cached;
  const mutable = new Map<string, DaemonToolTranscriptBlock[]>();
  for (const block of blocks) {
    if (block.kind !== 'tool' || !block.parentToolCallId) continue;
    const list = mutable.get(block.parentToolCallId);
    if (list) list.push(block);
    else mutable.set(block.parentToolCallId, [block]);
  }
  // Freeze each child list at build time so
  // consumers can hold the cached reference across renders (React.memo /
  // useMemo identity remains stable) without risk of in-place mutation
  // corrupting other consumers sharing the same `state.blocks`
  // snapshot. Supersedes the earlier "[...cached]" shallow copy from
  // glm-5.1 — that defended against mutation but defeated identity
  // stability; freezing achieves both.
  // （構築時に各子リストを凍結し、利用側がキャッシュされた参照を描画をまたいで保持できるようにする
  // （React.memo / useMemo の同一性が安定する）。同じ `state.blocks` スナップショットを共有する他の利用者を、
  // その場での書き換えで壊す危険もない。以前の（glm-5.1 による）"[...cached]" という浅いコピーは
  // 書き換えは防げたが同一性の安定を損なっていた。凍結なら両方を満たせるので置き換えた。）
  const frozen = new Map<string, readonly DaemonToolTranscriptBlock[]>();
  for (const [parentId, list] of mutable) {
    frozen.set(parentId, Object.freeze(list));
  }
  childrenIndexCache.set(blocks, frozen);
  return frozen;
}

export function selectSubagentChildBlocks(
  state: DaemonTranscriptState,
  parentToolCallId: string,
): readonly DaemonToolTranscriptBlock[] {
  return (
    getOrBuildChildrenIndex(state.blocks).get(parentToolCallId) ??
    EMPTY_CHILD_LIST
  );
}

/**
 * Return whether a given tool block was invoked inside a sub-agent
 * delegation (has `parentToolCallId` set). Convenience for renderers
 * dispatching on flat-vs-nested rendering.
 *
 * 日本語
 * 指定のツールブロックがサブエージェント委譲の内部で呼ばれたもの（`parentToolCallId` が設定済み）かを返す。
 * 平坦な表示と入れ子の表示を切り替える描画側のための便利関数。
 */
export function isSubagentChildBlock(
  block: DaemonTranscriptBlock,
): block is DaemonToolTranscriptBlock {
  return block.kind === 'tool' && block.parentToolCallId !== undefined;
}

function compareBlocksByEventOrder(
  a: DaemonTranscriptBlock,
  b: DaemonTranscriptBlock,
  orderKeyByBlockId: ReadonlyMap<string, number>,
): number {
  const orderDelta =
    (orderKeyByBlockId.get(a.id) ?? 0) - (orderKeyByBlockId.get(b.id) ?? 0);
  if (orderDelta !== 0) return orderDelta;
  if (a.serverTimestamp !== undefined && b.serverTimestamp !== undefined) {
    return a.serverTimestamp - b.serverTimestamp;
  }
  // Last resort: client clock at the moment of receipt.
  // （最後の手段: 受信した瞬間のクライアントの時計。）
  return a.clientReceivedAt - b.clientReceivedAt;
}

// 【補足】各ブロックの並べ替えキーを作る。eventId を持つブロックはその値をキーにする。
// eventId を持たないブロック（ローカルで作ったものなど）は、直前の eventId + 0.5 に配列内位置の微小値を足し、
// 「直前のデーモンイベントの直後」に、元の配列順を保ったまま並ぶようにする。
// 例: eventId 7 のブロックの後ろにあるローカルブロック → 7.5 + index/1e6。
function buildEventOrderKeys(
  blocks: readonly DaemonTranscriptBlock[],
): ReadonlyMap<string, number> {
  const orderKeyByBlockId = new Map<string, number>();
  let lastDaemonEventId: number | undefined;
  blocks.forEach((block, index) => {
    if (block.eventId !== undefined) {
      lastDaemonEventId = block.eventId;
      orderKeyByBlockId.set(block.id, block.eventId);
      return;
    }
    const syntheticBase =
      lastDaemonEventId === undefined
        ? Number.MIN_SAFE_INTEGER
        : lastDaemonEventId + 0.5;
    orderKeyByBlockId.set(block.id, syntheticBase + index / 1_000_000);
  });
  return orderKeyByBlockId;
}

/**
 * Format the most authoritative timestamp on a block as a localized
 * string. Prefers `serverTimestamp` (cross-client consistent), falls back
 * to `clientReceivedAt` (always set, but client-clock).
 *
 * Returns `''` if the block has neither — defensive against future block
 * types that may not carry timestamps.
 *
 * 日本語
 * ブロックが持つ最も信頼できるタイムスタンプを、ロケールに応じた文字列に整形する。
 * `serverTimestamp`（クライアント間で一貫）を優先し、無ければ `clientReceivedAt`（常に設定されるが
 * クライアントの時計）にフォールバックする。
 * どちらも無ければ `''` を返す（将来タイムスタンプを持たないブロック種別が出てきた場合への防御）。
 *
 * @example
 *   formatBlockTimestamp(block) // "2026-05-20 14:32:18"
 *   formatBlockTimestamp(block, { locale: 'zh-CN', timeStyle: 'short' })
 */
export function formatBlockTimestamp(
  block: DaemonTranscriptBlock,
  opts: TimestampFormatOptions = {},
): string {
  const ts = block.serverTimestamp ?? block.clientReceivedAt;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
  return getTimestampFormatter(opts).format(new Date(ts));
}

// 【補足】書式オプションを JSON 文字列化したものをキーに、Intl.DateTimeFormat をキャッシュから取得（無ければ生成）する。
function getTimestampFormatter(
  opts: TimestampFormatOptions,
): Intl.DateTimeFormat {
  const key = JSON.stringify([
    opts.locale ?? '',
    opts.timeZone ?? '',
    opts.dateStyle ?? 'short',
    opts.timeStyle ?? 'medium',
  ]);
  const cached = timestampFormatterCache.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(opts.locale, {
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
    dateStyle: opts.dateStyle ?? 'short',
    timeStyle: opts.timeStyle ?? 'medium',
  });
  timestampFormatterCache.set(key, formatter);
  return formatter;
}
