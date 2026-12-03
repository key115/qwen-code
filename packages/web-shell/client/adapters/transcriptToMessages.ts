/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readReportedArtifacts } from './reported-artifacts.js';
import {
  splitInsightSegments,
  type ParsedInsight,
} from '@qwen-code/qwen-code-core/utils/insight-segments.js';
import { isAskUserQuestionToolName } from '../constants/toolNames.js';
import {
  isTaskExecutionMode,
  parseDaemonBackgroundTurn,
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonBackgroundTurn,
  DaemonLoopStop,
  QwenAgentMessageMeta,
  DaemonTranscriptBlock,
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonShellTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonUserShellTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonMessage,
  DaemonMessageToolCall,
  DaemonMessageToolCallContent,
  DaemonMessageToolCallStatus,
  DaemonMessageToolKind,
  DaemonMessageTodoItem,
  DaemonUserMessage,
} from './messageTypes.js';
import {
  isActiveToolStatus,
  isSubAgentToolCall,
  projectTerminalBackgroundAgentTool,
  resolveToolCallName,
} from './toolClassification.js';
import { parseTodoItemsFromEntries } from '../utils/todos.js';
import {
  parseContextCompressionMeta,
  type ContextCompressionMeta,
} from '../utils/contextCompression.js';

// 【補足】このファイルの役割: daemon のトランスクリプトブロック列（DaemonTranscriptBlock[]：会話履歴の生データ）を、
// 画面表示用のメッセージ配列（DaemonMessage[]、messageTypes.ts）へ変換する中核のアダプター。
// 公開関数 transcriptBlocksToDaemonMessages() は localizedMessages.ts の
// transcriptBlocksToLocalizedMessages() から呼ばれ、MessageList.tsx / WebShellTranscript.tsx 等が描画する。
// 主な仕事:
//   1. ブロック種別（user / assistant / thinking / tool / shell / status / debug / permission …）ごとの変換
//   2. 連続するアシスタント本文・思考・ツール呼び出しの結合（ストリーミングで細切れに届くため）
//   3. サブエージェントの出力を親ツールカードの中へ入れ子にする
//   4. バックグラウンドタスクの完了通知を元のツール呼び出しに反映する
//   5. 開発者向けノイズ（未知イベントの JSON ダンプ等）の非表示
// 入力は daemon からの外部データなので、unknown を getRecord()/getString() で安全に読み出す箇所が多い。

// 【補足】権限要求ブロックから拾ったツール情報（タイトル・引数）。対応するツール呼び出し表示の補完に使う。
interface PermissionToolInfo {
  title?: string;
  args?: Record<string, unknown>;
}

type DaemonPermissionTranscriptBlock = Extract<
  DaemonTranscriptBlock,
  { kind: 'permission' }
>;

type ExtendedDaemonTextTranscriptBlock = DaemonTextTranscriptBlock & {
  meta?: {
    source?: unknown;
  };
};

// 【補足】変換時に埋め込む表示文言。i18n はこのファイルの外（localizedMessages.ts）で行い、翻訳済み文字列を受け取る。
interface TranscriptMessageLabels {
  promptCancelled?: string;
  branchSuccess?: (name: string) => string;
  modelStreamInterrupted?: string;
  loopDetected?: string;
  /** Text for a loop stop whose cause is known; undefined falls back. （原因が分かっているループ停止の文言。undefined なら汎用文言にフォールバック） */
  loopDetectedFor?: (loop: DaemonLoopStop) => string | undefined;
}

// 【補足】includeSourceIdentity: メッセージに元ブロック ID（sourceBlockIds 等）を残すか。
// safeToolProjection: ツールの出力を安全側に投影する（読み取り専用表示などで使う）。
interface TranscriptMessageOptions {
  labels?: TranscriptMessageLabels;
  includeSourceIdentity?: boolean;
  safeToolProjection?: boolean;
}

// 【補足】バックグラウンドエージェントの最新状態。awaitingProcessing は「完了通知は来たが、
// メインエージェントがまだその結果を処理するターンを始めていない」状態を表す。
interface BackgroundAgentTaskUpdate {
  status: string;
  awaitingProcessing: boolean;
  endTime: number;
}

/**
 * The session agent behind a user or assistant block: its live / replayed
 * `_meta.qwenAgentMessage`, or, in an exported transcript (which carries no
 * `meta`), the block's `author`. The exported form keeps only the name, which
 * is enough to render the reply as the agent's own message.
 *
 * 日本語
 * ユーザー/アシスタントブロックの背後にいるセッションエージェント情報を返す。ライブ/リプレイでは
 * `_meta.qwenAgentMessage` から、エクスポートされたトランスクリプト（`meta` を持たない）ではブロックの
 * `author` から得る。エクスポート形式は名前しか持たないが、返信を「そのエージェント自身のメッセージ」として
 * 描画するにはそれで十分。
 */
function agentMessageOfBlock(
  block: DaemonTextTranscriptBlock,
  meta: Record<string, unknown> | undefined,
): QwenAgentMessageMeta | undefined {
  const live = parseQwenAgentMessageMeta(meta?.[QWEN_AGENT_MESSAGE_META_KEY]);
  if (live) return live;
  if (block.kind !== 'user' && block.kind !== 'assistant') return undefined;
  const author = getRecord((block as { author?: unknown }).author);
  const name = getString(author, 'name')?.trim();
  if (!name) return undefined;
  return {
    kind: block.kind === 'assistant' ? 'agent_message' : 'agent_mention',
    author: { agentId: '', name },
  };
}

/**
 * 【補足】ブロック列を 1 回走査して、バックグラウンドタスク関連の情報を集める（変換本体の前処理）。
 * 戻り値:
 *   - agentUpdates: ツール呼び出し ID（toolUseId）→ バックグラウンドエージェントの最新状態
 *   - tasksByExecution: バックグラウンドターン ID → そのターンを起こしたタスク情報
 *     （「バックグラウンドタスク完了を受けてメインエージェントが自動で始めたターン」の紐付け）
 *   - lastConsumedTaskIndex: タスク ID → そのタスクを最後に消費したブロックの位置
 *   - automaticTaskIds: 自動ターンを起こしたタスク ID の集合
 * 背景: バックグラウンドで動くサブエージェントやシェルは、完了すると daemon から
 * 'background_task_completed' / 'background_notification' の通知ブロックとして結果が届く。
 * 画面ではそれを元の起動カードの状態（完了/失敗）に反映し、通知自体は重複表示しないようにする。
 */
function collectBackgroundTaskUpdates(
  blocks: readonly DaemonTranscriptBlock[],
) {
  const agentUpdates = new Map<string, BackgroundAgentTaskUpdate>();
  const latestTasks = new Map<string, Record<string, unknown>>();
  const tasksByExecution = new Map<
    string,
    Record<string, unknown> | undefined
  >();
  const lastConsumedTaskIndex = new Map<string, number>();
  const automaticTaskIds = new Set<string>();
  for (const [index, block] of blocks.entries()) {
    const meta = getRecord((block as ExtendedDaemonTextTranscriptBlock).meta);
    const source = block.kind === 'status' ? block.source : meta?.['source'];
    const completed = source === 'background_task_completed';
    const task = getRecord(
      block.kind === 'status' ? block.data : meta?.['backgroundTask'],
    );
    const taskId = getString(task, 'taskId');
    if (task && taskId && (completed || source === 'background_notification')) {
      latestTasks.set(taskId, task);
      if (!completed) lastConsumedTaskIndex.set(taskId, index);
      const toolUseId = getString(task, 'toolUseId');
      const status = getString(task, 'status');
      if (
        task['kind'] === 'agent' &&
        toolUseId &&
        status &&
        (block.kind === 'status' || meta?.['qwenDiscreteMessage'] === true)
      ) {
        agentUpdates.set(toolUseId, {
          status,
          awaitingProcessing: completed,
          endTime:
            (!completed ? agentUpdates.get(toolUseId)?.endTime : undefined) ??
            block.serverTimestamp ??
            block.clientReceivedAt,
        });
      }
    }
    const turn = parseDaemonBackgroundTurn(
      block.backgroundTurn ?? meta?.['backgroundTurn'],
    );
    if (
      !turn ||
      completed ||
      ('parentToolCallId' in block && block.parentToolCallId)
    )
      continue;
    if (tasksByExecution.has(turn.turnId)) {
      // A paginated transcript can keep the turn and its notification after
      // the earlier completion block has scrolled out of the window.
      // ページング（一部だけ読み込む）されたトランスクリプトでは、前の完了ブロックが表示範囲外に
      // 出ていても、ターンとその通知は残っていることがある。その場合は通知側のタスク情報で補う。
      if (
        source === 'background_notification' &&
        taskId === turn.taskId &&
        task?.['fromSession']
      ) {
        tasksByExecution.set(turn.turnId, task);
      }
      continue;
    }
    lastConsumedTaskIndex.set(turn.taskId, index);
    automaticTaskIds.add(turn.taskId);
    const result = latestTasks.get(turn.taskId);
    tasksByExecution.set(turn.turnId, result);
    const agentUpdate = agentUpdates.get(
      turn.toolUseId ?? getString(result, 'toolUseId') ?? '',
    );
    if (agentUpdate) agentUpdate.awaitingProcessing = false;
  }
  return {
    agentUpdates,
    tasksByExecution,
    lastConsumedTaskIndex,
    automaticTaskIds,
  };
}

function isIgnoredWebShellStatus(text: string): boolean {
  // `model.changed` projects to a `status` block, not a `debug` one, so this
  // stays text-keyed. The Web Shell renders its own richer model-switch
  // summary (dispatched as a client-side `debug` event) instead.
  // `model.changed` は `debug` ではなく `status` ブロックに投影されるため、ここはテキストで判定するしかない。
  // Web Shell は代わりに、より詳しいモデル切替の要約を（クライアント側の `debug` イベントとして）自前で表示する。
  return text.startsWith('Model switched: ');
}

/**
 * Whole shape of the legacy top-level projection — `<event-type>
 * (unrecognized daemon event): <payload>` — anchored at the start. Matching
 * the marker anywhere in the text would hide any block that merely quotes it,
 * such as a malformed payload carrying an upstream peer's message.
 *
 * The payload is deliberately unconstrained. `DaemonEvent.data` is `unknown`
 * and `stringifyJson` returns strings verbatim, serializes primitives as
 * `42` / `true` / `null`, and yields `''` for `undefined` — so keying on a
 * leading `{` would let every non-object payload slip through. The event-type
 * prefix plus the fixed phrase is specific enough on its own.
 *
 * 日本語
 * 旧形式のトップレベル投影 `<event-type> (unrecognized daemon event): <payload>` の全体形状を、
 * 先頭に固定（アンカー）してマッチさせる正規表現。マーカー文字列を本文中のどこでもマッチさせると、
 * それを引用しているだけのブロック（上流の相手のメッセージを運ぶ壊れたペイロード等）まで隠してしまう。
 *
 * ペイロード部分はあえて制約しない。`DaemonEvent.data` は `unknown` で、`stringifyJson` は文字列を
 * そのまま返し、プリミティブは `42` / `true` / `null` に、`undefined` は `''` にする。そのため先頭の `{`
 * を条件にすると、オブジェクト以外のペイロードがすべてすり抜けてしまう。イベント種別の接頭辞と固定句だけで
 * 十分に特定できる。
 */
const LEGACY_UNRECOGNIZED_EVENT_PATTERN =
  /^[A-Za-z0-9_.-]+ \(unrecognized daemon event\): /;

/**
 * The legacy `session_update` projection is `<kind>: <json>` — no marker to
 * key on, so those blocks can only be matched by kind name. Deliberately
 * scoped to the kinds known to have leaked into transcripts before the
 * normalizer suppressed them at the source: `usage_update` (#8790, the
 * original spam report) and `a2ui`, whose command JSON the bridge splits out
 * of the tool frame precisely to keep it out of transcripts. Anchored, and
 * requiring the `: {` shape, so prose starting with the word still renders.
 *
 * 日本語
 * 旧形式の `session_update` 投影は `<kind>: <json>` という形で、目印になるマーカーが無いため種類名でしか
 * 判定できない。対象は、正規化処理（normalizer）が発生源で抑止するようになる前にトランスクリプトへ漏れていた
 * ことが分かっている種類に意図的に限定している: `usage_update`（#8790、元々のスパム報告）と `a2ui`
 * （ブリッジがわざわざツールフレームから分離してトランスクリプトに出さないようにしているコマンド JSON）。
 * 先頭固定かつ `: {` の形を必須にしているので、その単語で始まる普通の文章は表示される。
 */
const LEGACY_SUPPRESSED_SESSION_UPDATE_PREFIXES = [
  'usage_update: {',
  'a2ui: {',
];

/**
 * Daemon frames the normalizer had no case for are developer diagnostics —
 * a raw JSON dump of an event this client does not understand. They routinely
 * appear whenever the daemon ships a new event kind ahead of the UI, and
 * rendering them drops unreadable JSON into the middle of the conversation.
 *
 * Keyed on the normalizer's `debugReason` rather than the block text. The
 * SDK names reasons by category: `unrecognized_*` is forward-compat noise,
 * hidden here by prefix so a reason a newer SDK adds is covered without a
 * Web Shell change. Everything else deliberately stays visible — `malformed_*`
 * means a frame this client *does* know arrived broken and is worth
 * surfacing, and client-dispatched debug blocks (e.g. the model-switch
 * summary) carry no `debugReason` at all.
 *
 * `WebShellTranscript` is a public entry point that takes already-projected
 * blocks from its caller, so blocks projected — or persisted — by an SDK older
 * than `debugReason` still arrive here with no reason at all. Those are
 * matched by shape instead, and only ever by shape: text matching is a
 * compatibility shim, so it is scoped to `debug` blocks (this helper is also
 * called for `status`, which never carried these projections) and anchored to
 * the whole projection, never a substring. A block that merely quotes a
 * marker — a malformed payload relaying an upstream message, a
 * client-dispatched summary, an ordinary status line — keeps rendering.
 *
 * Legacy `session_update` blocks have no marker, so they are matched by kind
 * name instead — see the prefix list above. That list is closed on purpose: a
 * generic `<word>: {` rule would swallow legitimate diagnostics. An old block
 * for some other unrecognized session-update kind therefore still renders;
 * new projections carry the reason and are covered.
 *
 * 日本語
 * 正規化処理が対応していない daemon フレームは開発者向けの診断情報（このクライアントが理解できない
 * イベントの生 JSON ダンプ）である。daemon が UI より先に新しいイベント種別を出荷すると日常的に現れ、
 * 表示すると会話の途中に読めない JSON が紛れ込む。
 *
 * ブロックのテキストではなく、正規化処理が付ける `debugReason` で判定する。SDK は理由をカテゴリ名で付けており、
 * `unrecognized_*` は前方互換のノイズなので接頭辞で隠す。こうすれば新しい SDK が追加した理由も Web Shell を
 * 変更せずにカバーできる。それ以外は意図的に表示したままにする。`malformed_*` は「このクライアントが
 * 知っているフレームが壊れて届いた」ことを意味し表示する価値があり、クライアント側で出す debug ブロック
 * （モデル切替の要約など）はそもそも `debugReason` を持たない。
 *
 * `WebShellTranscript` は呼び出し側から投影済みのブロックを受け取る公開エントリなので、`debugReason` 導入前の
 * 古い SDK で投影（あるいは永続化）されたブロックは理由なしでここに届く。それらは形状で、しかも形状だけで
 * 判定する。テキスト照合は互換用の継ぎはぎなので、`debug` ブロックに限定し（このヘルパーは `status` にも
 * 呼ばれるが、status にこれらの投影が載ったことはない）、部分一致ではなく投影全体にアンカーする。
 * マーカーを引用しているだけのブロック（上流メッセージを中継する壊れたペイロード、クライアント側の要約、
 * 普通の status 行）は表示され続ける。
 *
 * 旧形式の `session_update` ブロックにはマーカーが無いので、種類名で判定する（上の接頭辞リスト参照）。
 * このリストは意図的に閉じている。汎用的な `<word>: {` ルールにすると正当な診断情報まで飲み込んでしまう。
 * そのため、それ以外の未知の session-update 種別の古いブロックは今も表示される。新しい投影は理由を持つのでカバーされる。
 */
function isUnrecognizedDaemonDebug(
  block: DaemonStatusTranscriptBlock,
): boolean {
  if (block.debugReason !== undefined) {
    return block.debugReason.startsWith('unrecognized_');
  }
  // Only `debug` blocks ever carried an unrecognized projection; a `status`
  // block matching one of these shapes is real content.
  // 未知イベントの投影を運んだことがあるのは `debug` ブロックだけ。これらの形に一致する `status` ブロックは
  // 本物の内容である。
  if (block.kind !== 'debug') return false;
  return (
    LEGACY_UNRECOGNIZED_EVENT_PATTERN.test(block.text) ||
    LEGACY_SUPPRESSED_SESSION_UPDATE_PREFIXES.some((prefix) =>
      block.text.startsWith(prefix),
    )
  );
}

// Resubmitting a prompt the daemon stopped for loop protection tends to
// re-loop, so no retry affordance is offered for these turn errors.
// daemon がループ防止のために止めたプロンプトを再送すると、またループしがちなので、
// このターンエラーには「再試行」ボタンを出さない。
export function isRetryableTurnErrorKind(
  errorKind: string | undefined,
): boolean {
  return errorKind !== 'loop_detected';
}

// 【補足】エラー status ブロックの表示文言を決める。ループ検出・モデルのストリーム中断は
// 翻訳済みの分かりやすい文言に置き換え、それ以外は daemon のテキストをそのまま出す。
function getErrorDisplayText(
  block: DaemonStatusTranscriptBlock,
  labels?: TranscriptMessageLabels,
): string {
  if (block.errorKind === 'loop_detected') {
    return (
      (block.loop ? labels?.loopDetectedFor?.(block.loop) : undefined) ??
      labels?.loopDetected ??
      block.text
    );
  }
  if (
    block.errorKind === 'model_stream_interrupted' ||
    // Older daemons emit this turn_error before they know about errorKind.
    // errorKind を知らない古い daemon は、この turn_error（本文 'terminated'）を出す。
    (block.source === 'turn_error' &&
      block.text.trim().toLowerCase() === 'terminated')
  ) {
    return labels?.modelStreamInterrupted ?? block.text;
  }
  return block.text;
}

// 【補足】システムメッセージの data に errorKind を埋め込む（UI が再試行可否などを判断するため）。
// data がオブジェクトでなければ { value: data } に包んでから付与する。
function getErrorMessageData(
  data: unknown,
  errorKind: DaemonStatusTranscriptBlock['errorKind'],
): { data?: unknown } {
  if (data === undefined) return {};
  if (!errorKind) return { data };
  return {
    data: {
      ...(getRecord(data) ?? { value: data }),
      errorKind,
    },
  };
}

// 【補足】セッション分岐（branch）成功時の表示名。displayName が無ければ新セッション ID の先頭 8 文字を使う。
function getSessionBranchDisplayName(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const branchData = data as {
    displayName?: unknown;
    newSessionId?: unknown;
  };
  if (typeof branchData.displayName === 'string' && branchData.displayName) {
    return branchData.displayName;
  }
  return typeof branchData.newSessionId === 'string'
    ? branchData.newSessionId.slice(0, 8)
    : null;
}

/**
 * Extract image content blocks from mid-turn injected message items.
 * Returns an array of {data, mimeType} objects for rendering in the transcript.
 *
 * 日本語
 * ターンの途中に差し込まれた（mid-turn injected）メッセージ項目から画像ブロックを取り出す。
 * トランスクリプトに描画するための {data, mimeType} の配列を返す。
 * 【補足】「ターン途中の差し込み」とは、エージェントが作業中にユーザーが追加で送ったメッセージを、
 * 次のモデル呼び出しに混ぜ込む機能【推測】。
 */
function getMidTurnInjectedImages(
  data: unknown,
):
  | Array<{ data: string; mimeType: string; attachmentId?: string }>
  | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) return undefined;

  const images: Array<{
    data: string;
    mimeType: string;
    attachmentId?: string;
  }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const type = (block as { type?: unknown }).type;
      const blockData = (block as { data?: unknown }).data;
      const mimeType = (block as { mimeType?: unknown }).mimeType;

      if (
        type === 'image' &&
        typeof blockData === 'string' &&
        typeof mimeType === 'string'
      ) {
        const record = block as Record<string, unknown>;
        images.push({
          data: blockData,
          mimeType,
          ...(typeof record['attachmentId'] === 'string'
            ? { attachmentId: record['attachmentId'] }
            : {}),
        });
      }
    }
  }

  return images.length > 0 ? images : undefined;
}

// 【補足】同様に、差し込みメッセージから添付ファイル（type: 'resource' かつ attachmentId 付き）を取り出す。
// 名前が無いので attachmentId を表示名に流用し、MIME 不明なら application/octet-stream とする。
function getMidTurnInjectedFiles(
  data: unknown,
): Array<{ name: string; mimeType: string; attachmentId: string }> | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items)) return undefined;
  const files = items.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) return [];
    return content.flatMap((block) => {
      if (!block || typeof block !== 'object') return [];
      const record = block as Record<string, unknown>;
      return record['type'] === 'resource' &&
        typeof record['attachmentId'] === 'string'
        ? [
            {
              name: record['attachmentId'],
              attachmentId: record['attachmentId'],
              mimeType:
                typeof record['mimeType'] === 'string'
                  ? record['mimeType']
                  : 'application/octet-stream',
            },
          ]
        : [];
    });
  });
  return files.length > 0 ? files : undefined;
}

/**
 * Collect text content blocks from mid-turn injected message items. The
 * degraded-media drain echo ships an empty `messages` array whose items carry
 * only the unavailability notice, so the echo text can be empty while the
 * items still hold renderable text.
 *
 * 日本語
 * 差し込みメッセージ項目からテキストブロックを集める。メディアが劣化（利用不可）した場合の
 * drain の echo では `messages` 配列が空で、項目には「利用できません」という通知だけが入っている。
 * そのため echo の本文が空でも、項目側には表示できるテキストがあることがある。
 */
function getMidTurnInjectedItemText(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) return undefined;

  const texts: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if ((block as { type?: unknown }).type !== 'text') continue;
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string' && text.length > 0) texts.push(text);
    }
  }

  return texts.length > 0 ? texts.join('\n') : undefined;
}

// 【補足】バックグラウンドタスク完了の通知ブロック（meta.source === 'background_notification'）か。
function isBackgroundNotificationBlock(
  block: DaemonTextTranscriptBlock,
): boolean {
  const extended = block as ExtendedDaemonTextTranscriptBlock;
  return extended.meta?.['source'] === 'background_notification';
}

function getBackgroundNotificationData(
  block: DaemonTextTranscriptBlock,
): Record<string, unknown> | undefined {
  const extended = block as ExtendedDaemonTextTranscriptBlock;
  return getRecord(extended.meta?.['backgroundTask']) ?? undefined;
}

/**
 * The `role: 'system'` notice an assistant block renders as, with the payloads
 * the notice row carries, or `undefined` when the block renders as assistant
 * text. This is the renderer's own decision, kept in one place because a
 * `meta.source` list cannot express it: the compression notice is recognised by
 * payload keys (`meta.contextCompressionNotice` / `meta.contextCompression`)
 * while its `meta.source` is `slash_command` (#12141).
 *
 * 日本語
 * アシスタントブロックを `role: 'system'` の通知として描画する場合の通知種別と、通知行が運ぶペイロード。
 * アシスタント本文として描画する場合は `undefined`。これは描画側自身の判断であり、`meta.source` の一覧では
 * 表現できないので 1 箇所にまとめている。コンテキスト圧縮の通知はペイロードのキー
 * （`meta.contextCompressionNotice` / `meta.contextCompression`）で識別するが、その `meta.source` は
 * `slash_command` だからである（#12141）。
 * 【補足】source の値で 3 種類を判別するユニオン型。コンテキスト圧縮とは、会話履歴がモデルの
 * コンテキストウィンドウを超えそうなときに古い部分を要約して縮める処理。
 */
type AssistantSystemNotice =
  | {
      source: 'background_notification';
      data: Record<string, unknown> | undefined;
    }
  | { source: 'vision_bridge_notice'; data: unknown }
  | {
      source: 'context_compression';
      notice: ContextCompressionMeta | undefined;
      noticePayload: unknown;
      compression: ContextCompressionMeta | undefined;
      compressionPayload: unknown;
    };

// 【補足】アシスタントブロックがシステム通知（バックグラウンド通知・画像ブリッジ通知・コンテキスト圧縮通知）
// として表示されるべきかを判定し、該当すれば種別とペイロードを返す。
function classifyAssistantSystemNotice(
  block: DaemonTextTranscriptBlock,
): AssistantSystemNotice | undefined {
  if (isBackgroundNotificationBlock(block)) {
    return {
      source: 'background_notification',
      data: getBackgroundNotificationData(block),
    };
  }
  const meta = getRecord(block.meta);
  if (meta?.['source'] === 'vision_bridge_notice') {
    return { source: 'vision_bridge_notice', data: meta['visionBridgeNotice'] };
  }
  const noticePayload = meta?.['contextCompressionNotice'];
  const notice = parseContextCompressionMeta(noticePayload);
  const compressionPayload = meta?.['contextCompression'];
  const compression = parseContextCompressionMeta(compressionPayload);
  // A payload this client cannot read means it and the daemon disagree on the
  // schema. Take the ordinary path then and let the block's own text through:
  // rendering only the half that still parses would drop the other half's
  // sentence, and `content` carries both.
  // このクライアントが読めないペイロードがあるのは、daemon とスキーマの認識がずれている証拠。
  // その場合は通常の経路（アシスタント本文として表示）に回し、ブロック自身のテキストを出す。
  // まだ解析できる片方だけを描画すると、もう片方の文が欠けてしまうが、`content` には両方が入っているため。
  const unreadable =
    (noticePayload !== undefined && notice === undefined) ||
    (compressionPayload !== undefined && compression === undefined);
  if (!(notice || compression) || unreadable) return undefined;
  return {
    source: 'context_compression',
    notice,
    noticePayload,
    compression,
    compressionPayload,
  };
}

/**
 * Whether an assistant block renders as a `role: 'system'` notice instead of
 * assistant text. Consumers that publish a turn's final answer ask the adapter
 * rather than re-deriving the notice set, so a future notice source is excluded
 * from them by construction.
 *
 * 日本語
 * アシスタントブロックが、アシスタント本文ではなく `role: 'system'` の通知として描画されるかどうか。
 * ターンの最終回答を公開する側は、通知の集合を自前で再導出せずにこのアダプターに問い合わせる。
 * そうすれば将来追加される通知の種類も、構造的に自動で除外される。
 */
export function assistantBlockRendersAsSystemNotice(
  block: DaemonTranscriptBlock,
): boolean {
  return (
    block.kind === 'assistant' &&
    classifyAssistantSystemNotice(block as DaemonTextTranscriptBlock) !==
      undefined
  );
}

function isTextBlockEmpty(block: DaemonTextTranscriptBlock): boolean {
  return block.text.length === 0;
}

/**
 * Sum the per-block token usage the SDK reducer stamped onto assistant blocks
 * when several merge into one rendered message. Returns undefined when neither
 * side has usage, so the message field stays absent rather than a spurious 0/0.
 *
 * 日本語
 * 複数のアシスタントブロックが 1 つの表示メッセージにまとまるとき、SDK の reducer が各ブロックに付けた
 * トークン使用量を合算する。どちらにも使用量が無ければ undefined を返し、メッセージのフィールドが
 * 偽の 0/0 になるのではなく「無い」状態のままにする。
 */
function mergeAssistantUsage(
  a:
    | { inputTokens: number; outputTokens: number; cachedTokens?: number }
    | undefined,
  b:
    | { inputTokens: number; outputTokens: number; cachedTokens?: number }
    | undefined,
):
  | { inputTokens: number; outputTokens: number; cachedTokens?: number }
  | undefined {
  if (!a) return b;
  if (!b) return a;
  const cachedTokens = (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
  };
}

/**
 * 【補足】トランスクリプトブロック列 → 表示メッセージ列への変換本体（このファイルの公開エントリ）。
 * 大まかな流れ:
 *   1. collectBackgroundTaskUpdates() でバックグラウンドタスクの状態を先に集める
 *   2. ブロックを先頭から 1 つずつ処理する。プロンプト（promptId）が変わったら結合状態をリセット
 *   3. バックグラウンド関連の通知は、元の起動カードへの反映やターン開始の区切り行に変換し、重複表示を避ける
 *   4. block.kind ごとの switch で user / assistant / thinking / tool などに変換。
 *      ストリーミングで細切れに届く本文・思考は直前のメッセージへ連結し（currentAssistantIdx 等で追跡）、
 *      サブエージェント（parentToolCallId 付き）のブロックは親ツールカードの中へ入れる
 *   5. 後処理（ループ終了後）でツールの状態補正などを行い、配列を返す
 * 呼び出し元: localizedMessages.ts の transcriptBlocksToLocalizedMessages()。
 * 【補足】状態変数の意味:
 *   - currentAssistantIdx / currentThinkingIdx: 連結先となる「直前のアシスタント本文/思考メッセージ」の位置
 *   - needsNewContentMessage: true なら次の本文/思考は連結せず新しいメッセージを開始する
 */
export function transcriptBlocksToDaemonMessages(
  blocks: readonly DaemonTranscriptBlock[],
  options: TranscriptMessageOptions = {},
): DaemonMessage[] {
  const messages: DaemonMessage[] = [];
  const retainSourceIdentity = options.includeSourceIdentity === true;
  const safeToolProjection = options.safeToolProjection === true;
  const promptCancelledText =
    options.labels?.promptCancelled ?? 'Request cancelled.';
  // Replay can contain thousands of blocks. Keep tool calls indexed by callId
  // so later tool updates, parented children, and permission placeholders
  // merge in O(1)
  // instead of scanning the rendered message list for every block.
  // Subagent-owned assistant/thought/tool blocks are expected to carry
  // parentToolCallId; unparented blocks are rendered as top-level transcript.
  // リプレイ（履歴の再生）では数千ブロックになることがある。ツール呼び出しを callId で索引化しておくことで、
  // 後から届くツールの更新・親を持つ子ブロック・権限要求のプレースホルダーを、ブロックごとに表示済みメッセージ
  // 一覧を走査することなく O(1) でマージできる。
  // サブエージェントが所有するアシスタント/思考/ツールのブロックは parentToolCallId を持つ前提で、
  // 親を持たないブロックはトップレベルのトランスクリプトとして描画する。
  const toolsByCallId = new Map<string, DaemonMessageToolCall>();
  const serverStartTimes = new Map<string, number>();
  const permissionToolInfoByCallId = new Map<string, PermissionToolInfo>();
  const {
    agentUpdates: backgroundAgentTaskUpdates,
    tasksByExecution: backgroundTasksByExecution,
    lastConsumedTaskIndex,
    automaticTaskIds,
  } = collectBackgroundTaskUpdates(blocks);
  let currentAssistantIdx: number | null = null;
  let currentThinkingIdx: number | null = null;
  // Tool cards are standalone transcript turns. Once a tool is emitted,
  // the next top-level assistant/thought block must start a fresh assistant
  // message instead of being appended to text that appeared before the tool.
  // ツールカードはそれ自体が独立したトランスクリプトの 1 段である。ツールが出力されたら、
  // 次のトップレベルのアシスタント/思考ブロックは、ツールより前に出た本文へ連結せず、新しいメッセージを始める。
  let needsNewContentMessage = false;
  let previousPromptId: string | undefined;
  const backgroundTurns = new Map<string, DaemonBackgroundTurn>();
  const loadedToolIds = new Set(
    blocks.flatMap((block) =>
      block.kind === 'tool' ? [block.toolCallId] : [],
    ),
  );
  const completedTaskIds = new Set<string>();

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    // Wall-clock of this block, surfaced as a hover tooltip on the rendered
    // message. Prefer the daemon-authoritative stamp so every client agrees;
    // fall back to the local receive time when the daemon left it unset.
    // このブロックの実時間。描画されたメッセージにホバー時のツールチップとして表示する。
    // 全クライアントで一致させるため daemon の正式な時刻を優先し、未設定ならローカルの受信時刻を使う。
    const blockTime = block.serverTimestamp ?? block.clientReceivedAt;
    const blockMeta = getRecord(
      (block as ExtendedDaemonTextTranscriptBlock).meta,
    );
    const backgroundTurn =
      parseDaemonBackgroundTurn(
        block.backgroundTurn ?? blockMeta?.['backgroundTurn'],
      ) ?? (block.promptId ? backgroundTurns.get(block.promptId) : undefined);
    const promptId = backgroundTurn?.turnId ?? block.promptId;
    // 【補足】プロンプト（ターン）が切り替わったら、前のターンの本文/思考へ連結しないようリセットする。
    if (
      promptId !== undefined &&
      previousPromptId !== undefined &&
      promptId !== previousPromptId
    ) {
      currentAssistantIdx = null;
      currentThinkingIdx = null;
      needsNewContentMessage = true;
    }
    if (promptId !== undefined) previousPromptId = promptId;
    if (
      backgroundTurn &&
      blockMeta?.['source'] !== 'background_task_completed' &&
      !(
        block.kind === 'status' && block.source === 'background_task_completed'
      ) &&
      !('parentToolCallId' in block && block.parentToolCallId) &&
      !backgroundTurns.has(backgroundTurn.turnId)
    ) {
      // 【補足】バックグラウンドタスク完了を受けて自動で始まったターンの最初のブロックなら、
      // 「ここからバックグラウンド由来のターン」という区切りのシステム行を 1 回だけ挿入する。
      backgroundTurns.set(backgroundTurn.turnId, backgroundTurn);
      messages.push({
        id: `background-turn:${backgroundTurn.turnId}`,
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: backgroundTurn.label ?? backgroundTurn.kind,
        data: {
          ...backgroundTurn,
          backgroundTask: backgroundTasksByExecution.get(backgroundTurn.turnId),
        },
        backgroundTurn,
        timestamp: backgroundTurn.startedAt,
        sourceBlockIds: [block.id],
      });
      currentAssistantIdx = null;
      currentThinkingIdx = null;
      needsNewContentMessage = true;
    }
    if (
      blockMeta?.['source'] === 'background_notification_turn_started' ||
      (block.kind === 'status' &&
        block.source === 'background_notification_turn_started')
    )
      continue;
    if (
      (block.kind === 'status' &&
        block.source === 'background_task_completed') ||
      ((block.kind === 'assistant' || block.kind === 'user') &&
        blockMeta?.['source'] === 'background_task_completed')
    ) {
      const task = getRecord(
        block.kind === 'status' ? block.data : blockMeta?.['backgroundTask'],
      );
      const taskId = getString(task, 'taskId');
      if (taskId) completedTaskIds.add(taskId);
      // 【補足】完了通知ブロックの扱い: 後続のブロックがこのタスクを既に消費（処理）していれば表示しない。
      // またエージェントタスクで、起動したツールカードが読み込み済みなら、そのカードの状態表示で十分なので出さない。
      // それ以外（まだメインエージェントが処理していない完了）だけを情報行として表示する。
      const awaitingProcessing =
        (lastConsumedTaskIndex.get(taskId ?? '') ?? -1) <= i;
      if (
        !awaitingProcessing ||
        (task?.['kind'] === 'agent' &&
          loadedToolIds.has(getString(task, 'toolUseId') ?? ''))
      )
        continue;
      messages.push({
        id: block.id,
        role: 'system',
        variant: 'info',
        source: 'background_task_completed',
        content: block.text,
        data: {
          ...task,
          awaitingProcessing,
        },
        timestamp: blockTime,
        sourceBlockIds: [block.id],
      });
      currentAssistantIdx = null;
      currentThinkingIdx = null;
      needsNewContentMessage = true;
      continue;
    }
    // 【補足】バックグラウンド通知のうち、既に完了行やターン区切りで表されているものは重複なので読み飛ばす。
    const notificationTaskId = getString(
      getRecord(blockMeta?.['backgroundTask']),
      'taskId',
    );
    if (
      blockMeta?.['source'] === 'background_notification' &&
      notificationTaskId &&
      (backgroundTurn ||
        completedTaskIds.has(notificationTaskId) ||
        automaticTaskIds.has(notificationTaskId))
    )
      continue;

    switch (block.kind) {
      case 'user': {
        const textBlock = block as DaemonTextTranscriptBlock;
        if (isBackgroundNotificationBlock(textBlock)) {
          currentAssistantIdx = null;
          currentThinkingIdx = null;
          needsNewContentMessage = true;
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'background_notification',
            data: getBackgroundNotificationData(textBlock),
            timestamp: blockTime,
            sourceBlockIds: [block.id],
          });
          break;
        }
        currentAssistantIdx = null;
        currentThinkingIdx = null;
        needsNewContentMessage = false;
        const meta = getRecord(
          (textBlock as ExtendedDaemonTextTranscriptBlock).meta,
        );
        const source = getString(meta, 'source');
        const sentFrom = textBlock.meta?.sourceAnnotation;
        const inputAnnotations = textBlock.meta?.inputAnnotations;
        const images = textBlock.images?.map((img) => ({
          data: img.data,
          mimeType: img.mimeType || 'image/*',
          ...(img.attachmentId ? { attachmentId: img.attachmentId } : {}),
        }));
        const files = textBlock.files?.map((file) => ({
          name: file.name,
          mimeType: file.mimeType || 'text/plain',
          ...(file.data !== undefined ? { data: file.data } : {}),
          ...(file.text !== undefined ? { text: file.text } : {}),
          ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
        }));
        // 【補足】ターン途中に差し込まれたユーザーメッセージは、通常のユーザー吹き出しではなく情報行として表示する。
        if (source === 'mid_turn_message_injected') {
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source,
            timestamp: blockTime,
            ...(images && images.length > 0 ? { images } : {}),
            ...(files && files.length > 0 ? { files } : {}),
          });
          needsNewContentMessage = true;
          break;
        }
        // An @-mention renders as an ordinary user message; one an agent
        // posted into the session carries that agent as its author.
        // @メンションは普通のユーザーメッセージとして描画する。エージェントがセッションに投稿したものは、
        // そのエージェントを author（書き手）として持つ。
        const agentMessage = agentMessageOfBlock(textBlock, meta);
        const msg: DaemonUserMessage = {
          id: block.id,
          role: 'user',
          content: textBlock.text,
          timestamp: blockTime,
          sourceBlockIds: [block.id],
          ...(source ? { source } : {}),
          ...(inputAnnotations?.length ? { inputAnnotations } : {}),
          ...(sentFrom ? { sentFrom } : {}),
          ...(agentMessage ? { agentMessage } : {}),
          ...(agentMessage?.author
            ? {
                author: {
                  name: agentMessage.author.name,
                  ...(agentMessage.author.color
                    ? { color: agentMessage.author.color }
                    : {}),
                },
              }
            : {}),
        };
        // Attach images if present
        // 画像があれば添付する
        if (images && images.length > 0) {
          msg.images = images;
        }
        if (files && files.length > 0) msg.files = files;
        messages.push(msg);
        break;
      }

      case 'assistant': {
        const textBlock = block as DaemonTextTranscriptBlock;
        const { parentToolCallId } = textBlock;
        // 【補足】アシスタントブロックの処理順:
        //   1. システム通知扱い（バックグラウンド通知・画像ブリッジ・コンテキスト圧縮）なら system 行にする
        //   2. ワークスペースエージェントの返信なら独立したメッセージにする
        //   3. サブエージェントの出力なら親ツールカードの subContent に追記する
        //   4. insight マーカーを含むなら分割して insight_* 行と本文に分ける
        //   5. それ以外は直前のアシスタント本文へ連結するか、新しいメッセージを作る
        const notice = classifyAssistantSystemNotice(textBlock);
        if (notice) {
          currentAssistantIdx = null;
          currentThinkingIdx = null;
          needsNewContentMessage = true;
        }
        if (notice?.source === 'background_notification') {
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'background_notification',
            data: notice.data,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
          });
          break;
        }
        const meta = getRecord(textBlock.meta);
        const source = getString(meta, 'source');
        const reportedArtifacts = readReportedArtifacts(meta ?? undefined);
        if (notice?.source === 'vision_bridge_notice') {
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'vision_bridge_notice',
            ...(notice.data !== undefined ? { data: notice.data } : {}),
            timestamp: blockTime,
          });
          break;
        }
        if (notice?.source === 'context_compression') {
          // The invocation note keeps its own `_meta` key, so folding the turn
          // into one block cannot overwrite it; it renders as the row ahead of
          // the compression it belongs to.
          // 呼び出し時の注記（invocation note）は独自の `_meta` キーを持つので、ターンを 1 ブロックに畳んでも
          // 上書きされない。対応する圧縮行の手前の行として描画する。
          if (notice.notice) {
            messages.push({
              id: `${block.id}-notice`,
              role: 'system',
              content: textBlock.text,
              variant: 'info',
              source: 'context_compression',
              data: notice.noticePayload,
              timestamp: blockTime,
            });
          }
          const compression = notice.compression;
          if (!compression) break;
          // One block carries the whole compression: the progress frame creates
          // it and the result merges into the same id, flipping `phase` to
          // 'done', so the row is replaced in place rather than doubled. A block
          // that stopped streaming without a result is a failed or cancelled
          // run — its turn reports that itself, and a stale "compressing" row
          // would only contradict it.
          // 1 つのブロックが圧縮処理全体を運ぶ。進捗フレームがブロックを作り、結果が同じ id にマージされて
          // `phase` が 'done' に変わるので、行は 2 つに増えずその場で置き換わる。結果無しでストリーミングが
          // 止まったブロックは失敗またはキャンセルされた実行であり、それはターン側が自ら報告する。
          // 古い「圧縮中」の行を残すと、その報告と矛盾するだけなので表示しない。
          if (
            compression.phase === 'progress' &&
            textBlock.streaming !== true
          ) {
            break;
          }
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'context_compression',
            // The raw payload, not the parsed view: SystemMessage falls back to
            // `content` when it meets a payload this client cannot read.
            // 解析済みの値ではなく生のペイロードを渡す。SystemMessage は、このクライアントが読めない
            // ペイロードに出会うと `content` の表示にフォールバックするため。
            data: notice.compressionPayload,
            timestamp: blockTime,
          });
          break;
        }
        const agentMessage = parentToolCallId
          ? undefined
          : agentMessageOfBlock(textBlock, meta);
        if (agentMessage?.kind === 'agent_message') {
          // A workspace agent's reply is always its own message: it is never
          // folded into the main assistant's text, nor is the next assistant
          // text folded into it. It shows even without text, since a failed
          // or cancelled run still has a status to report.
          // ワークスペースエージェントの返信は常に独立したメッセージ。メインアシスタントの本文へ連結されることも、
          // 次のアシスタント本文がこれに連結されることもない。失敗/キャンセルされた実行にも報告すべき状態が
          // あるので、本文が無くても表示する。
          messages.push({
            id: block.id,
            role: 'assistant',
            content: textBlock.text,
            isStreaming: textBlock.streaming,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
            agentMessage,
            ...(agentMessage.author
              ? {
                  author: {
                    name: agentMessage.author.name,
                    ...(agentMessage.author.color
                      ? { color: agentMessage.author.color }
                      : {}),
                  },
                }
              : {}),
            ...(textBlock.usage ? { usage: textBlock.usage } : {}),
          });
          currentAssistantIdx = null;
          currentThinkingIdx = null;
          needsNewContentMessage = true;
          break;
        }
        if (!textBlock.text && !textBlock.usage) break;

        const parentSubAgent = parentToolCallId
          ? toolsByCallId.get(parentToolCallId)
          : undefined;
        if (parentSubAgent) {
          appendSubContent(parentSubAgent, textBlock.text, block.id);
          break;
        }

        // 【補足】本文に insight（分析レポート生成）の進捗/完了/エラーのマーカーが埋め込まれていれば、
        // splitInsightSegments() で本文と insight 部分に分割する（マーカーが無ければ null）。
        // 進捗は最後の 1 つだけを、完了/エラーが無い場合にのみ表示する。
        // 成果物の報告（reportedArtifacts）を持つブロックは分割しない。
        const insightSegments =
          reportedArtifacts.length > 0
            ? null
            : splitInsightSegments(textBlock.text);
        if (insightSegments) {
          let lastProgress: ParsedInsight | null = null;
          let hasTerminal = false;
          let readyCount = 0;
          let errorCount = 0;
          let textCount = 0;
          let lastAssistantSegmentIndex: number | null = null;
          for (const seg of insightSegments) {
            if (seg.kind === 'insight') {
              if (seg.data.type === 'insight_progress') {
                lastProgress = seg.data;
              } else if (seg.data.type === 'insight_ready') {
                hasTerminal = true;
                messages.push({
                  id: `${block.id}-ir-${readyCount++}`,
                  role: 'insight_ready',
                  path: seg.data.path,
                  timestamp: blockTime,
                  sourceBlockIds: [block.id],
                });
              } else if (seg.data.type === 'insight_error') {
                hasTerminal = true;
                messages.push({
                  id: `${block.id}-ie-${errorCount++}`,
                  role: 'insight_error',
                  error: seg.data.error,
                  timestamp: blockTime,
                  sourceBlockIds: [block.id],
                });
              }
            } else {
              messages.push({
                id: retainSourceIdentity
                  ? `${block.id}-t-${textCount++}`
                  : `${block.id}-t-${messages.length}`,
                role: 'assistant',
                content: seg.text,
                ...(source ? { source } : {}),
                ...(parentToolCallId ? { parentToolCallId } : {}),
                isStreaming: textBlock.streaming,
                ...(backgroundTurn ? { backgroundTurn } : {}),
                timestamp: blockTime,
                sourceBlockIds: [block.id],
              });
              currentAssistantIdx = messages.length - 1;
              lastAssistantSegmentIndex = currentAssistantIdx;
              currentThinkingIdx = null;
            }
          }
          if (textBlock.branchRecordId && lastAssistantSegmentIndex !== null) {
            const assistant = messages[lastAssistantSegmentIndex];
            if (assistant?.role === 'assistant') {
              messages[lastAssistantSegmentIndex] = {
                ...assistant,
                branchRecordId: textBlock.branchRecordId,
              };
            }
          }
          if (lastProgress && !hasTerminal) {
            messages.push({
              id: `${block.id}-ip`,
              role: 'insight_progress',
              stage: lastProgress.stage,
              progress: lastProgress.progress,
              detail: lastProgress.detail,
              timestamp: blockTime,
              sourceBlockIds: [block.id],
            });
          }
          needsNewContentMessage = true;
          break;
        }

        // 【補足】ストリーミングの連結処理。直前のアシスタント本文（同じ親、同じ slash_command 区分）があり、
        // 新規開始フラグが無く、segmentId（明示的な区切り）も無ければ、その本文の末尾にテキストを足す。
        // そうでなければ（空白だけのブロックは除き）新しいアシスタントメッセージを作る。
        // テキストが無く usage（トークン使用量）だけを運ぶブロックは、直前の本文に使用量だけを合算する。
        // 【補足】`messages[i] = { ...target, ... }` と新オブジェクトで差し替えるのは、React が
        // 参照の変化で更新を検知するため（イミュータブル更新）。`!` は「null でない」と TS に伝える非 null アサーション。
        const previousAssistant =
          currentAssistantIdx !== null
            ? messages[currentAssistantIdx]
            : undefined;
        const target =
          previousAssistant?.role === 'assistant' &&
          previousAssistant.parentToolCallId === parentToolCallId
            ? previousAssistant
            : undefined;
        if (
          target &&
          (target.source === 'slash_command') ===
            (source === 'slash_command') &&
          !needsNewContentMessage &&
          textBlock.segmentId === undefined &&
          !isTextBlockEmpty(textBlock)
        ) {
          const usage = mergeAssistantUsage(target.usage, textBlock.usage);
          messages[currentAssistantIdx!] = {
            ...target,
            content: target.content + textBlock.text,
            ...(reportedArtifacts.length
              ? {
                  reportedArtifacts: [
                    ...(target.reportedArtifacts ?? []),
                    ...reportedArtifacts,
                  ],
                }
              : {}),
            isStreaming: textBlock.streaming,
            sourceBlockIds: unionMessageIds(target.sourceBlockIds, block.id),
            ...(textBlock.branchRecordId
              ? { branchRecordId: textBlock.branchRecordId }
              : {}),
            ...(usage ? { usage } : {}),
          };
          needsNewContentMessage = false;
          currentThinkingIdx = null;
        } else if (textBlock.text.trim().length > 0) {
          messages.push({
            id: block.id,
            role: 'assistant',
            content: textBlock.text,
            ...(source ? { source } : {}),
            ...(parentToolCallId ? { parentToolCallId } : {}),
            ...(reportedArtifacts.length ? { reportedArtifacts } : {}),
            ...(backgroundTurn ? { backgroundTurn } : {}),
            isStreaming: textBlock.streaming,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
            ...(textBlock.branchRecordId
              ? { branchRecordId: textBlock.branchRecordId }
              : {}),
            ...(textBlock.usage ? { usage: textBlock.usage } : {}),
          });
          currentAssistantIdx = messages.length - 1;
          currentThinkingIdx = null;
          needsNewContentMessage = false;
        } else if (textBlock.usage && target) {
          const usage = mergeAssistantUsage(target.usage, textBlock.usage);
          messages[currentAssistantIdx!] = {
            ...target,
            ...(textBlock.branchRecordId
              ? { branchRecordId: textBlock.branchRecordId }
              : {}),
            ...(usage ? { usage } : {}),
          };
        }
        break;
      }

      case 'thought': {
        const textBlock = block as DaemonTextTranscriptBlock;
        const { parentToolCallId } = textBlock;
        const parentSubAgent = parentToolCallId
          ? toolsByCallId.get(parentToolCallId)
          : undefined;
        if (parentSubAgent) {
          appendSubContent(parentSubAgent, textBlock.text, block.id);
          break;
        }
        // 【補足】思考（thought）ブロックもアシスタント本文と同様に、直前の思考メッセージへ連結するか新規作成する。
        // サブエージェントの思考は親ツールカードの subContent に入れる。
        const previousThinking =
          currentThinkingIdx !== null
            ? messages[currentThinkingIdx]
            : undefined;
        const target =
          previousThinking?.role === 'thinking' &&
          previousThinking.parentToolCallId === parentToolCallId
            ? previousThinking
            : undefined;
        if (
          target &&
          !needsNewContentMessage &&
          textBlock.segmentId === undefined
        ) {
          messages[currentThinkingIdx!] = {
            ...target,
            content: target.content + textBlock.text,
            isStreaming: textBlock.streaming,
            sourceBlockIds: unionMessageIds(target.sourceBlockIds, block.id),
          };
          needsNewContentMessage = false;
        } else {
          messages.push({
            id: block.id,
            role: 'thinking',
            content: textBlock.text,
            ...(parentToolCallId ? { parentToolCallId } : {}),
            isStreaming: textBlock.streaming,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
          });
          currentThinkingIdx = messages.length - 1;
          needsNewContentMessage = false;
        }
        currentAssistantIdx = null;
        break;
      }

      case 'tool': {
        // 【補足】ツール呼び出しブロックの処理:
        //   1. daemonToolBlockToToolCall() で表示用の ACPToolCall 形式に変換
        //   2. バックグラウンドエージェントなら、集めておいた完了状態を反映
        //   3. 同じ callId のツールが既にあれば（状態更新・結果の到着）そこへマージして終わり
        //   4. 親（サブエージェント）がいれば親の subTools に追加
        //   5. どれでもなければ新しい tool_group メッセージとして追加（次の本文は新規メッセージで開始）
        const toolBlock = block as DaemonToolTranscriptBlock;
        const projectedToolCall = daemonToolBlockToToolCall(
          toolBlock,
          safeToolProjection,
        );
        const backgroundAgentUpdate = backgroundAgentTaskUpdates.get(
          projectedToolCall.callId,
        );
        const toolCall = projectTerminalBackgroundAgentTool(
          projectedToolCall,
          backgroundAgentUpdate?.status,
          backgroundAgentUpdate?.endTime,
          safeToolProjection,
        );
        if (toolBlock.serverTimestamp !== undefined) {
          serverStartTimes.set(toolCall.callId, toolBlock.serverTimestamp);
        }
        if (backgroundAgentUpdate) {
          toolCall.backgroundResultPending =
            backgroundAgentUpdate.awaitingProcessing;
        }
        const parentSubAgent = toolCall.parentToolCallId
          ? toolsByCallId.get(toolCall.parentToolCallId)
          : undefined;
        const existingTool = toolsByCallId.get(toolCall.callId);

        if (existingTool) {
          existingTool.backgroundResultPending =
            toolCall.backgroundResultPending;
          mergeToolCall(existingTool, toolCall, {
            replaceArgs:
              safeToolProjection ||
              toolBlock.rawInput !== undefined ||
              existingTool.args === undefined,
            replaceRawOutput:
              safeToolProjection ||
              getRuntimeToolRawOutput(toolBlock) !== undefined ||
              existingTool.rawOutput === undefined,
          });
          break;
        }

        if (parentSubAgent) {
          appendSubTool(parentSubAgent, toolCall);
          toolsByCallId.set(toolCall.callId, toolCall);
          break;
        }

        appendToolCallMessage(messages, block.id, toolCall, blockTime);
        toolsByCallId.set(toolCall.callId, toolCall);
        currentAssistantIdx = null;
        currentThinkingIdx = null;
        needsNewContentMessage = true;
        break;
      }

      case 'shell': {
        // 【補足】シェル出力のブロック。直前がツールグループなら、その中の出力先ツール
        // （findShellOutputTargetIndex() で選ぶ）の rawOutput に追記する。無ければ単独のシェルカードを作る。
        const shellBlock = block as DaemonShellTranscriptBlock;
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === 'tool_group') {
          const targetIdx = findShellOutputTargetIndex(lastMsg.tools);
          const targetTool = lastMsg.tools[targetIdx];
          if (targetTool) {
            const previousOutput =
              typeof targetTool.rawOutput === 'string'
                ? targetTool.rawOutput
                : '';
            const nextTool = {
              ...targetTool,
              rawOutput: previousOutput + shellBlock.text,
              sourceBlockIds: unionMessageIds(
                targetTool.sourceBlockIds,
                block.id,
              ),
            };
            messages[messages.length - 1] = {
              ...lastMsg,
              sourceBlockIds: unionMessageIds(lastMsg.sourceBlockIds, block.id),
              tools: [
                ...lastMsg.tools.slice(0, targetIdx),
                nextTool,
                ...lastMsg.tools.slice(targetIdx + 1),
              ],
            };
            if (toolsByCallId.get(targetTool.callId) === targetTool) {
              toolsByCallId.set(targetTool.callId, nextTool);
            }
          }
        } else {
          messages.push({
            id: block.id,
            role: 'tool_group',
            sourceBlockIds: [block.id],
            tools: [
              {
                callId: block.id,
                toolName: 'shell',
                status: 'completed',
                kind: 'execute',
                rawOutput: shellBlock.text,
                sourceBlockIds: [block.id],
              },
            ],
            timestamp: blockTime,
          });
          needsNewContentMessage = true;
        }
        break;
      }

      case 'user_shell': {
        const shellBlock = block as DaemonUserShellTranscriptBlock;
        messages.push({
          id: block.id,
          role: 'user_shell',
          sourceBlockIds: [block.id],
          command: shellBlock.command,
          output: shellBlock.text,
          ...(shellBlock.cwd ? { cwd: shellBlock.cwd } : {}),
          timestamp: blockTime,
        });
        needsNewContentMessage = true;
        break;
      }

      case 'permission': {
        // 【補足】権限要求ブロック。未解決のものは専用の確認 UI（transcriptAdapter.ts 経由）が扱うのでここでは描画しない。
        // 解決済み（承認/拒否）のものは、対応するツールカードの状態に反映する:
        //   - 承認 → 実行中（in_progress）。サブエージェントは元の状態のまま
        //   - 拒否 → 失敗（safeToolProjection かつ中立的な解決なら完了扱い）
        // 既に終端状態のツールは、権限の反映で状態を巻き戻さないよう元の状態に戻す。
        const permBlock = block as DaemonPermissionTranscriptBlock;
        rememberPermissionToolInfo(
          permBlock,
          permissionToolInfoByCallId,
          safeToolProjection,
        );
        const permissionToolCall = permissionBlockToToolCall(
          permBlock,
          safeToolProjection,
        );
        if (!permissionToolCall) break;
        if (
          permBlock.serverTimestamp !== undefined &&
          !serverStartTimes.has(permissionToolCall.callId)
        ) {
          serverStartTimes.set(
            permissionToolCall.callId,
            permBlock.serverTimestamp,
          );
        }
        const isSubAgentPermission = isSubAgentToolCall(permissionToolCall);
        // Pending permissions are rendered by the dedicated permission UI.
        // 未解決の権限要求は専用の権限 UI が描画する。
        if (!permBlock.resolved) {
          break;
        }

        const existingPermission = toolsByCallId.get(permissionToolCall.callId);
        if (existingPermission) {
          const previousStatus = existingPermission.status;
          const previousEndTime = existingPermission.endTime;
          permissionToolCall.toolName = existingPermission.toolName;
          if (permBlock.resolved) {
            if (isApprovedPermissionResolution(permBlock.resolved)) {
              permissionToolCall.status = isSubAgentPermission
                ? permissionToolCall.status
                : 'in_progress';
            } else {
              permissionToolCall.status =
                safeToolProjection &&
                isNeutralPermissionResolution(permBlock.resolved)
                  ? 'completed'
                  : 'failed';
              permissionToolCall.endTime = permBlock.updatedAt;
            }
          }
          mergeToolCall(existingPermission, permissionToolCall);
          if (
            isTerminalToolStatus(previousStatus) ||
            (permBlock.resolved &&
              isSubAgentPermission &&
              isApprovedPermissionResolution(permBlock.resolved))
          ) {
            existingPermission.status = previousStatus;
            existingPermission.endTime = previousEndTime;
          }
          break;
        }

        if (permBlock.resolved) {
          // Resolved permission with no matching real tool block:
          // - Approved: the daemon may still skip the initial agent tool_call
          //   or a regular tool_call. Keep a pending placeholder visible so
          //   later parented child events and the final update can merge by
          //   callId.
          // - Rejected: render a finished card. Later assistant content stays
          //   in the main conversation unless it has an explicit parent.
          // 対応する実ツールブロックが無い解決済み権限要求:
          // - 承認: daemon が最初のエージェント tool_call や通常の tool_call を省くことがある。
          //   後から届く親付きの子イベントや最終更新が callId でマージできるよう、
          //   保留中のプレースホルダーを表示しておく。
          // - 拒否: 終了済みのカードを描画する。後続のアシスタント本文は、明示的な親を持たない限り
          //   メインの会話に残る。
          if (isApprovedPermissionResolution(permBlock.resolved)) {
            if (!isSubAgentPermission) {
              permissionToolCall.status = 'in_progress';
            }
            appendToolCallMessage(
              messages,
              block.id,
              permissionToolCall,
              blockTime,
            );
            toolsByCallId.set(permissionToolCall.callId, permissionToolCall);
            needsNewContentMessage = true;
          } else {
            permissionToolCall.status =
              safeToolProjection &&
              isNeutralPermissionResolution(permBlock.resolved)
                ? 'completed'
                : 'failed';
            permissionToolCall.endTime = permBlock.updatedAt;
            appendToolCallMessage(
              messages,
              block.id,
              permissionToolCall,
              blockTime,
            );
            toolsByCallId.set(permissionToolCall.callId, permissionToolCall);
            needsNewContentMessage = true;
          }
          break;
        }

        break;
      }

      case 'status':
      case 'debug': {
        const statusBlock = block;
        if (isUnrecognizedDaemonDebug(statusBlock)) break;
        // Mid-turn injected echoes are user content, not daemon diagnostics:
        // run them past no filter, or an injected message that merely starts
        // like a status line ("Model switched: …") or plan JSON would be
        // dropped or misrendered.
        // ターン途中の差し込みの echo はユーザーの内容であり、daemon の診断情報ではない。どのフィルターにも
        // かけない。そうしないと、たまたま status 行（"Model switched: …"）やプラン JSON のように始まる
        // 差し込みメッセージが捨てられたり誤って描画されたりする。
        if (statusBlock.source === 'mid_turn_message_injected') {
          const midTurnInjectedImages = getMidTurnInjectedImages(
            statusBlock.data,
          );
          const midTurnInjectedFiles = getMidTurnInjectedFiles(
            statusBlock.data,
          );
          messages.push({
            id: block.id,
            role: 'system',
            content:
              statusBlock.text.length > 0
                ? statusBlock.text
                : (getMidTurnInjectedItemText(statusBlock.data) ??
                  statusBlock.text),
            variant: 'info',
            timestamp: blockTime,
            source: statusBlock.source,
            ...(statusBlock.data !== undefined
              ? { data: statusBlock.data }
              : {}),
            ...(midTurnInjectedImages ? { images: midTurnInjectedImages } : {}),
            ...(midTurnInjectedFiles ? { files: midTurnInjectedFiles } : {}),
          });
          needsNewContentMessage = true;
          break;
        }
        const branchDisplayName =
          statusBlock.source === 'session_branched'
            ? getSessionBranchDisplayName(statusBlock.data)
            : null;
        const text =
          branchDisplayName && options.labels?.branchSuccess
            ? options.labels.branchSuccess(branchDisplayName)
            : statusBlock.text;
        // 【補足】stop hook の通知以外は、無視すべき status の除外と、TODO プラン（JSON）の検出を行う。
        // プランなら 'plan' メッセージ（TODO リスト表示）にする。
        if (statusBlock.source !== 'stop_hook_notice') {
          if (isIgnoredWebShellStatus(text)) break;
          const todos = parsePlanTodos(text);
          if (todos) {
            messages.push({
              id: block.id,
              role: 'plan',
              todos,
              timestamp: blockTime,
              sourceBlockIds: [block.id],
            });
            needsNewContentMessage = true;
            break;
          }
        }
        // Status blocks and the debug blocks that survive the filter above are
        // daemon-level diagnostics, not tool output. Keeping them in the main
        // transcript avoids hiding global messages such as SSE lag warnings,
        // malformed-event debug lines, or shell result notices inside
        // whichever subAgent happened to be active.
        // status ブロックと、上のフィルターを通過した debug ブロックは daemon レベルの診断情報であり、
        // ツールの出力ではない。メインのトランスクリプトに置くことで、SSE の遅延警告・壊れたイベントの debug 行・
        // シェル結果の通知といった全体向けのメッセージが、たまたま実行中だったサブエージェントの中に
        // 隠れてしまうのを防ぐ。
        messages.push({
          id: block.id,
          role: 'system',
          content: text,
          variant: 'info',
          timestamp: blockTime,
          sourceBlockIds: [block.id],
          ...(statusBlock.source ? { source: statusBlock.source } : {}),
          ...(statusBlock.data !== undefined ? { data: statusBlock.data } : {}),
        });
        needsNewContentMessage = true;
        break;
      }

      case 'error': {
        const errorBlock = block;
        const errorKind = errorBlock.errorKind;
        messages.push({
          id: block.id,
          role: 'system',
          content: getErrorDisplayText(errorBlock, options.labels),
          variant: 'error',
          retryable:
            errorBlock.source === 'turn_error' &&
            isRetryableTurnErrorKind(errorKind),
          ...(backgroundTurn ? { backgroundTurn } : {}),
          timestamp: blockTime,
          sourceBlockIds: [block.id],
          ...(errorBlock.source ? { source: errorBlock.source } : {}),
          ...getErrorMessageData(errorBlock.data, errorKind),
        });
        needsNewContentMessage = true;
        break;
      }

      case 'prompt_cancelled':
        messages.push({
          id: block.id,
          role: 'system',
          content: promptCancelledText,
          variant: 'info',
          source: 'prompt_cancelled',
          ...(backgroundTurn ? { backgroundTurn } : {}),
          ...(block.elapsedMs !== undefined
            ? { data: { elapsedMs: block.elapsedMs } }
            : {}),
          timestamp: blockTime,
          sourceBlockIds: [block.id],
        });
        needsNewContentMessage = true;
        break;

      default:
        break;
    }
  }

  // 【補足】後処理 1: 全ツールについて、権限要求から得たタイトル・引数（AskUserQuestion の質問など）を補い、
  // 実行中のサブエージェント/シェルは開始時刻を daemon のサーバー時刻に揃える（経過時間表示を正確にするため）。
  for (const tool of toolsByCallId.values()) {
    const permissionInfo = permissionToolInfoByCallId.get(tool.callId);
    if (permissionInfo?.title) tool.title = permissionInfo.title;
    if (!Array.isArray(tool.args?.questions) && permissionInfo?.args) {
      tool.args = permissionInfo.args;
    }
    if (
      (isSubAgentToolCall(tool) ||
        /^(shell|bash|run_shell_command|execute_command)$/i.test(
          tool.toolName,
        )) &&
      isActiveToolStatus(tool.status) &&
      tool.endTime === undefined
    ) {
      tool.startTime = serverStartTimes.get(tool.callId) ?? tool.startTime;
    }
  }

  // 【補足】後処理 2: 元ブロック ID・promptId・削除用 ID（sourceRecordIds / localCommandId）を付け、
  // includeSourceIdentity が false なら内部用の sourceBlockIds を取り除いてから返す。
  synchronizeToolGroupSourceIdentity(messages);
  attachTurnPromptIds(messages, blocks);
  attachDeletionIdentity(messages, blocks);
  if (!retainSourceIdentity) stripSourceIdentity(messages);
  return messages;
}

/**
 * Copies the daemon-stamped per-turn `promptId` from contributing blocks onto
 * the messages built from them.
 *
 * A block id is only an ordinal within one projection, so it cannot identify a
 * turn across a reload; `promptId` can. It is attached regardless of
 * `includeSourceIdentity`, which governs the tool-group record identity that
 * host source references use, not turn identity.
 *
 * 日本語
 * 寄与したブロックから、daemon が刻印したターンごとの `promptId` を、それらから作られたメッセージへコピーする。
 *
 * ブロック ID は 1 回の投影内での連番にすぎないため、リロードをまたいでターンを識別できないが、
 * `promptId` ならできる。`includeSourceIdentity` に関係なく付与する。そのオプションが制御するのは
 * ホストのソース参照が使うツールグループのレコード識別であって、ターンの識別ではないため。
 */
function attachTurnPromptIds(
  messages: DaemonMessage[],
  blocks: readonly DaemonTranscriptBlock[],
): void {
  const promptIdByBlockId = new Map<string, string>();
  for (const block of blocks) {
    if (block.promptId) promptIdByBlockId.set(block.id, block.promptId);
  }
  if (promptIdByBlockId.size === 0) return;
  for (const message of messages) {
    if (message.promptId) continue;
    for (const id of [message.id, ...(message.sourceBlockIds ?? [])]) {
      const promptId = promptIdByBlockId.get(id);
      if (promptId) {
        message.promptId = promptId;
        break;
      }
    }
  }
}

// 【補足】メッセージに、元ブロックが持つ永続レコード ID（sourceRecordIds）と、ローカルコマンド ID
// （meta.localCommandId または 'local-command:' 始まりの promptId）を付ける。
// 【推測】メッセージ単位で履歴から削除する機能が、どの永続レコードを消せばよいかを知るため。
function attachDeletionIdentity(
  messages: DaemonMessage[],
  blocks: readonly DaemonTranscriptBlock[],
): void {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  for (const message of messages) {
    const sources = [message.id, ...(message.sourceBlockIds ?? [])].flatMap(
      (id) => (byId.get(id) ? [byId.get(id)!] : []),
    );
    const records = [
      ...new Set(sources.flatMap((block) => block.sourceRecordIds ?? [])),
    ];
    if (records.length) message.sourceRecordIds = records;
    for (const block of sources) {
      const meta = 'meta' in block ? getRecord(block.meta) : undefined;
      const local =
        getString(meta, 'localCommandId') ??
        (block.promptId?.startsWith('local-command:')
          ? block.promptId
          : undefined);
      if (local) {
        message.localCommandId = local;
        break;
      }
    }
  }
}

// 【補足】ツールグループのメッセージ自身の sourceBlockIds に、中のツール（サブツールも再帰的に）の
// 元ブロック ID をすべて合併する。
function synchronizeToolGroupSourceIdentity(messages: DaemonMessage[]): void {
  const collect = (tools: readonly DaemonMessageToolCall[]): string[] => {
    const ids: string[] = [];
    for (const tool of tools) {
      ids.push(...(tool.sourceBlockIds ?? []));
      if (tool.subTools) ids.push(...collect(tool.subTools));
    }
    return ids;
  };
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    message.sourceBlockIds = unionMessageIds(
      message.sourceBlockIds,
      ...collect(message.tools),
    );
  }
}

// 【補足】sourceBlockIds を全メッセージ・全ツールから削除する（includeSourceIdentity: false のとき）。
function stripSourceIdentity(messages: DaemonMessage[]): void {
  const stripTools = (tools: DaemonMessageToolCall[]): void => {
    for (const tool of tools) {
      delete tool.sourceBlockIds;
      if (tool.subTools) stripTools(tool.subTools);
    }
  };
  for (const message of messages) {
    delete message.sourceBlockIds;
    if (message.role === 'tool_group') stripTools(message.tools);
  }
}

function appendSubTool(
  parent: DaemonMessageToolCall,
  toolCall: DaemonMessageToolCall,
): void {
  parent.subTools ||= [];
  parent.subTools.push(toolCall);
  parent.sourceBlockIds = unionMessageIds(
    parent.sourceBlockIds,
    ...(toolCall.sourceBlockIds ?? []),
  );
}

// 【補足】ID 配列の和集合（重複除去、順序は初出順）。Set は挿入順を保持する。
function unionMessageIds(
  current: readonly string[] | undefined,
  ...incoming: string[]
): string[] {
  return [...new Set([...(current ?? []), ...incoming])];
}

// 【補足】サブエージェントの本文/思考を親ツールカードの subContent の末尾に追記する。
function appendSubContent(
  parent: DaemonMessageToolCall,
  text: string,
  blockId: string,
): void {
  parent.subContent = (parent.subContent || '') + text;
  parent.sourceBlockIds = unionMessageIds(parent.sourceBlockIds, blockId);
}

function appendToolCallMessage(
  messages: DaemonMessage[],
  blockId: string,
  toolCall: DaemonMessageToolCall,
  timestamp?: number,
): void {
  // Native CLI groups every tool call of one scheduler batch into a single
  // bordered tool_group (mapToDisplay in useReactToolScheduler). The daemon
  // transcript carries no batch marker, so the replay-stable equivalent is
  // adjacency: a tool block arriving while a tool_group is still the latest
  // visible message joins that group instead of opening a new box.
  //
  // Sub-agent calls stay in their own single-tool groups — MessageList's
  // groupParallelAgents relies on that shape to render consecutive agent
  // launches as ParallelAgentsGroup.
  //
  // Synthetic raw-shell groups (pushed by the `shell` block fallback) use the
  // bare block id without the `tg-` prefix and never absorb real tool calls.
  // TodoWrite merges like any other tool.
  //
  // 日本語
  // ネイティブの CLI は、スケジューラーの 1 バッチ分のツール呼び出しをすべて 1 つの枠付き tool_group に
  // まとめる（useReactToolScheduler の mapToDisplay）。daemon のトランスクリプトにはバッチの目印が無いので、
  // リプレイしても安定する代替として「隣接」を使う。最新の表示メッセージが tool_group のときに届いた
  // ツールブロックは、新しい枠を開かずにそのグループに加わる。
  //
  // サブエージェント呼び出しは単独ツールのグループのままにする。MessageList の groupParallelAgents は、
  // 連続するエージェント起動を ParallelAgentsGroup として描画するのにその形を前提としている。
  //
  // 合成された生シェル用のグループ（`shell` ブロックのフォールバックで追加）は `tg-` 接頭辞の無い
  // ブロック ID を使い、実ツール呼び出しを吸収しない。TodoWrite も他のツールと同様にマージされる。
  const isStandalone = (t: DaemonMessageToolCall) => isSubAgentToolCall(t);
  const last = messages[messages.length - 1];
  if (
    last &&
    last.role === 'tool_group' &&
    last.id.startsWith('tg-') &&
    !isStandalone(toolCall) &&
    !last.tools.some(isStandalone)
  ) {
    last.tools.push(toolCall);
    last.sourceBlockIds = unionMessageIds(last.sourceBlockIds, blockId);
    return;
  }
  messages.push({
    id: `tg-${blockId}`,
    role: 'tool_group',
    tools: [toolCall],
    timestamp,
    sourceBlockIds: [blockId],
  });
}

/**
 * Pick which tool in a group should receive a raw shell output chunk.
 *
 * Shell transcript blocks carry no toolCallId, so attachment is heuristic.
 * Single-tool groups (the only shape before adjacent-merge) keep the old
 * "last tool" behavior. In merged groups, prefer the most recent `execute`
 * tool that is still running — the scheduler executes one tool at a time, so
 * that is the tool producing output. On replay every status is already
 * terminal; fall back to the most recent `execute` tool, then to the last
 * tool so groups without kind metadata behave exactly as before.
 *
 * 日本語
 * 生のシェル出力の断片を、グループ内のどのツールに渡すかを選ぶ。
 *
 * シェルのトランスクリプトブロックは toolCallId を持たないので、紐付けはヒューリスティック（推定）になる。
 * 単独ツールのグループ（隣接マージ導入前は唯一の形）は従来どおり「最後のツール」。マージされたグループでは、
 * まだ実行中の最新の `execute` ツールを優先する。スケジューラーは一度に 1 つのツールしか実行しないので、
 * それが出力を出しているツールである。リプレイ時はすべての状態が既に終端なので、最新の `execute` ツール、
 * それも無ければ最後のツールにフォールバックし、kind 情報の無いグループも従来と全く同じ挙動にする。
 */
function findShellOutputTargetIndex(
  tools: readonly DaemonMessageToolCall[],
): number {
  for (let i = tools.length - 1; i >= 0; i--) {
    const tool = tools[i];
    if (tool.kind === 'execute' && tool.status === 'in_progress') {
      return i;
    }
  }
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i].kind === 'execute') {
      return i;
    }
  }
  return tools.length - 1;
}

// 【補足】同じ callId のツール呼び出しの更新（source）を既存オブジェクト（target）へ破壊的にマージする。
// 基本は「新しい値があれば上書き、無ければ既存値を維持」（`??`）。args / rawOutput は options で上書きを抑止できる
// （更新ブロックに入力/出力が無いのに既存の値を消さないため）。subagentSessionReady は一度 true になったら戻さない。
// 【補足】`a ?? b` は a が null/undefined のときだけ b を使う（`||` と違い 0 や '' は有効値として残る）。
function mergeToolCall(
  target: DaemonMessageToolCall,
  source: DaemonMessageToolCall,
  options: {
    replaceArgs?: boolean;
    replaceRawOutput?: boolean;
  } = {},
): void {
  target.status = source.status ?? target.status;
  target.title = source.title ?? target.title;
  target.toolName = source.toolName ?? target.toolName;
  target.generatedUiToolCallId =
    source.generatedUiToolCallId ?? target.generatedUiToolCallId;
  target.kind = source.kind ?? target.kind;
  target.sourceBlockIds = unionMessageIds(
    target.sourceBlockIds,
    ...(source.sourceBlockIds ?? []),
  );
  target.content = source.content ?? target.content;
  target.endTime = source.endTime ?? target.endTime;
  target.wasCancelled = source.wasCancelled ?? target.wasCancelled;
  if (options.replaceRawOutput !== false) {
    target.rawOutput = source.rawOutput ?? target.rawOutput;
  }
  if (options.replaceArgs !== false) {
    target.args = source.args ?? target.args;
  }
  target.executionMode = source.executionMode ?? target.executionMode;
  target.subagentSessionReady =
    target.subagentSessionReady === true
      ? true
      : (source.subagentSessionReady ?? target.subagentSessionReady);
  target.locations = source.locations ?? target.locations;
}

function isTerminalToolStatus(status: DaemonMessageToolCallStatus): boolean {
  return status === 'completed' || status === 'failed';
}

// 【補足】status テキストが 'plan: {"sessionUpdate":"plan","entries":[...]}' 形式（ACP の plan 更新を
// テキスト化したもの）なら TODO 項目配列に変換する。それ以外や JSON 解析失敗時は undefined。
function parsePlanTodos(text: string): DaemonMessageTodoItem[] | undefined {
  const rawJson = text.startsWith('plan: ')
    ? text.slice('plan: '.length)
    : undefined;
  if (!rawJson) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const record = getRecord(parsed);
    if (
      record?.['sessionUpdate'] !== 'plan' ||
      !Array.isArray(record['entries'])
    ) {
      return undefined;
    }
    const todos = parseTodoItemsFromEntries(record['entries']);
    return todos.length > 0 ? todos : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】unknown を安全に読むためのヘルパー: プレーンオブジェクトなら Record として返す。
function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// 【補足】record[key] が空でない文字列ならそれを返す。
function getString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * 【補足】daemon のツールブロック 1 つを、表示用のツール呼び出しオブジェクト（DaemonMessageToolCall）に変換する。
 * このファイル内のほか components/artifacts/TurnCallsPanel.tsx、TrajectoryDetail.tsx からも呼ばれる。
 * ポイント:
 *   - status は statusMap で表示用 4 状態に正規化（running → in_progress、cancelled → completed など）
 *   - バックグラウンドで動くエージェントは、ブロック上は完了でも結果待ちとして 'pending' に保つ
 *     （forceBackgroundPending）。実際の完了は通知ブロックから projectTerminalBackgroundAgentTool() で反映
 *   - safeToolProjection のときは生の入出力ではなく、daemon が作った安全なプレビュー（preview / resultPreview）
 *     から引数・出力を組み立て、content（差分など）も含めない
 */
export function daemonToolBlockToToolCall(
  block: DaemonToolTranscriptBlock,
  safeToolProjection: boolean,
): DaemonMessageToolCall {
  const rawOutput = getToolRawOutput(block, safeToolProjection);
  const executionMode = safeToolProjection
    ? block.background === true
      ? 'background'
      : 'foreground'
    : getRecord(rawOutput)?.['executionMode'];
  const isBackgroundAgent = isBackgroundAgentBlock(block, rawOutput);
  const content = safeToolProjection ? undefined : normalizeToolContent(block);
  const statusMap: Record<string, DaemonMessageToolCallStatus> = {
    running: 'in_progress',
    pending: 'pending',
    confirming: 'pending',
    background: 'pending',
    completed: 'completed',
    failed: 'failed',
    cancelled: safeToolProjection ? 'failed' : 'completed',
    canceled: safeToolProjection ? 'failed' : 'completed',
    in_progress: 'in_progress',
  };
  const isComplete =
    block.status === 'completed' ||
    block.status === 'failed' ||
    block.status === 'cancelled' ||
    block.status === 'canceled';
  const forceBackgroundPending =
    isBackgroundAgent && (!safeToolProjection || !isComplete);
  const toolName =
    resolveToolCallName(block.toolName, block.rawInput) || 'unknown';

  return {
    callId: block.toolCallId,
    generatedUiToolCallId: block.toolCallId,
    toolName,
    title: block.title === block.toolName ? toolName : block.title,
    status:
      (forceBackgroundPending ? 'pending' : statusMap[block.status]) ||
      (block.status as DaemonMessageToolCallStatus) ||
      'in_progress',
    kind: inferToolKind(block.toolName, block.toolKind),
    rawOutput,
    args: getToolArgs(block, safeToolProjection),
    executionMode: isTaskExecutionMode(executionMode)
      ? executionMode
      : undefined,
    subagentSessionReady: block.subagentSessionReady,
    parentToolCallId: block.parentToolCallId,
    // Replay rebuilds the AgentTool block's identity from its persisted
    // `task_execution` display; a live sub-content frame that already adopted
    // a path via `appendSubContent` keeps first-wins there.
    // リプレイでは AgentTool ブロックの識別子を、永続化された `task_execution` 表示から組み立て直す。
    // ライブで既に `appendSubContent` 経由でパスを採用したサブコンテンツのフレームは、そちらで先勝ちを保つ。
    ...(block.agent ? { agentPath: block.agent.agentName } : {}),
    startTime: block.createdAt,
    endTime:
      isComplete && !forceBackgroundPending ? block.updatedAt : undefined,
    ...(isCancelledStatus(block.status) ? { wasCancelled: true } : {}),
    ...(content ? { content } : {}),
    sourceBlockIds: [block.id],
  };
}

// 【補足】表示用の引数。汎用 'tool_call' 名のブロックは rawInput.arguments が本当の引数。
// safeToolProjection ならプレビューから引数を復元する。
function getToolArgs(
  block: DaemonToolTranscriptBlock,
  safeToolProjection: boolean,
): Record<string, unknown> | undefined {
  if (!safeToolProjection) {
    const rawInput = getRecord(block.rawInput);
    return block.toolName === 'tool_call' &&
      resolveToolCallName(block.toolName, rawInput) !== block.toolName
      ? getRecord(rawInput?.['arguments'])
      : rawInput;
  }
  return daemonToolPreviewToArgs(block.preview);
}

// 【補足】権限要求ブロックから「仮の」ツール呼び出し（status: 'pending'）を作る。
// 対応する実ツールブロックがまだ（あるいは最後まで）届かない場合でも、ツールカードを表示するため。
// ツール名は _meta.toolName → toolName → name → (subagent_type があれば 'agent') → kind の順で推定する。
function permissionBlockToToolCall(
  block: DaemonPermissionTranscriptBlock,
  safeToolProjection: boolean,
): DaemonMessageToolCall | undefined {
  const toolCall = getRecord(block.toolCall);
  if (!safeToolProjection && !toolCall) return undefined;
  const rawInput = safeToolProjection
    ? daemonToolPreviewToArgs(block.preview)
    : toolCall
      ? getToolCallRawInput(toolCall)
      : undefined;
  // AskUserQuestion permissions are rendered by the shell as a dedicated
  // interactive form from the pending permission itself. Emitting a synthetic
  // generic tool card here would show the same permission twice, especially
  // when older daemon events only expose it as kind: "think".
  // AskUserQuestion（ユーザーへの質問）の権限要求は、shell 側が保留中の権限要求そのものから専用の
  // 対話フォームとして描画する。ここで汎用ツールカードを合成すると同じ権限要求が二重に表示されてしまう
  // （古い daemon のイベントがそれを kind: "think" としてしか出さない場合は特に）。
  if (Array.isArray(rawInput?.['questions'])) return undefined;

  const meta = toolCall ? getRecord(toolCall['_meta']) : undefined;
  const kind = safeToolProjection
    ? block.toolKind
    : getString(toolCall, 'kind');
  const toolName =
    (safeToolProjection
      ? block.toolName
      : (getString(meta, 'toolName') ??
        getString(toolCall, 'toolName') ??
        getString(toolCall, 'name'))) ??
    (rawInput?.['subagent_type'] ? 'agent' : undefined) ??
    (kind === 'fetch' ? 'web_fetch' : kind);
  const toolCallId = safeToolProjection
    ? block.toolCallId
    : (getString(toolCall, 'toolCallId') ?? getString(toolCall, 'id'));
  if (!toolCallId || !toolName) return undefined;

  const syntheticTool: DaemonMessageToolCall = {
    callId: toolCallId,
    toolName,
    title: safeToolProjection
      ? block.title
      : (getString(toolCall, 'title') ?? block.title),
    status: 'pending',
    kind: inferToolKind(toolName, kind),
    args: rawInput,
    startTime: block.createdAt,
    sourceBlockIds: [block.id],
  };

  return syntheticTool;
}

// 【補足】AskUserQuestion（引数に questions 配列を持つ）の権限要求に限り、タイトルと引数を記憶しておく。
// 後処理で対応するツールカードに補うため（ツールブロック側には質問内容が無いことがある）。
function rememberPermissionToolInfo(
  block: DaemonPermissionTranscriptBlock,
  infoByCallId: Map<string, PermissionToolInfo>,
  safeToolProjection: boolean,
): void {
  const toolCall = getRecord(block.toolCall);
  const toolCallId = safeToolProjection
    ? block.toolCallId
    : (getString(toolCall, 'toolCallId') ?? getString(toolCall, 'id'));
  if (!toolCallId) return;
  const title = safeToolProjection
    ? block.title
    : (getString(toolCall, 'title') ?? block.title);
  const rawInput = safeToolProjection
    ? daemonToolPreviewToArgs(block.preview)
    : toolCall
      ? getToolCallRawInput(toolCall)
      : undefined;
  if (!Array.isArray(rawInput?.['questions'])) return;
  infoByCallId.set(toolCallId, {
    ...(title ? { title } : {}),
    ...(rawInput ? { args: rawInput } : {}),
  });
}

// 【補足】権限要求の解決結果文字列が「承認」かどうか。'allow' のような単語そのもの、または
// 'selected:proceed_once' のように 'selected:' の後に承認系トークンが続く形を承認とみなす。
function isApprovedPermissionResolution(resolved: string): boolean {
  const [primary = '', detail = ''] = resolved.toLowerCase().split(':', 2);
  if (isApprovalToken(primary)) return true;
  if (primary !== 'selected') return false;
  return isApprovalToken(detail.trim());
}

// 【補足】承認とも拒否とも言えない単なる 'resolved'（解決済み）かどうか。
function isNeutralPermissionResolution(resolved: string): boolean {
  return resolved.trim().toLowerCase() === 'resolved';
}

function isApprovalToken(token: string): boolean {
  return (
    token === 'allow' ||
    token === 'allowed' ||
    token === 'approve' ||
    token === 'approved' ||
    token === 'accept' ||
    token === 'accepted' ||
    token === 'confirm' ||
    token === 'confirmed' ||
    token === 'proceed' ||
    token === 'proceed_once' ||
    token === 'proceed_once_and_switch_to_default' ||
    token === 'proceed_always_project' ||
    token === 'proceed_always_user' ||
    token === 'allow_once' ||
    token === 'allow_always' ||
    token === 'success' ||
    token === 'succeeded'
  );
}

function getToolCallRawInput(
  toolCall: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return (
    getRecord(toolCall['rawInput']) ??
    getRecord(toolCall['input']) ??
    getRecord(toolCall['args'])
  );
}

// 【補足】agent/task ツールで、ブロックの background フラグまたは rawOutput.status === 'background' なら
// バックグラウンド実行中のエージェントとみなす。
function isBackgroundAgentBlock(
  block: DaemonToolTranscriptBlock,
  rawOutput: unknown,
): boolean {
  const name = block.toolName?.toLowerCase();
  if (name !== 'agent' && name !== 'task') return false;
  if (block.background === true) return true;
  const raw = getRecord(rawOutput);
  return raw?.['status'] === 'background';
}

// 【補足】表示用の出力。safeToolProjection なら生出力ではなく結果プレビューから作る。
function getToolRawOutput(
  block: DaemonToolTranscriptBlock,
  safeToolProjection: boolean,
): unknown {
  if (!safeToolProjection) return getRuntimeToolRawOutput(block);
  return daemonToolResultPreviewToOutput(block.resultPreview);
}

function getRuntimeToolRawOutput(block: DaemonToolTranscriptBlock): unknown {
  if (isAskUserQuestionBlock(block) && block.status === 'failed') {
    return getToolContentText(block) ?? block.details ?? block.rawOutput;
  }

  // `details` is the daemon's redacted JSON dump of the tool *input* whenever
  // rawInput is present (see the SDK normalizer), so it is never a result:
  // falling back to it renders the call's own arguments — `{}` for empty
  // args — as the completed tool's output.
  // rawInput がある場合、`details` は daemon がツールの「入力」を伏せ字処理して JSON 化したもの
  // （SDK の normalizer 参照）であり、決して結果ではない。これにフォールバックすると、呼び出し自身の引数
  // （引数が空なら `{}`）が完了したツールの出力として表示されてしまう。
  // 【補足】そのため details を使うのはキャンセル時の「理由（reason）」としてだけ。
  if (!isCancelledStatus(block.status) || !block.details) {
    return block.rawOutput;
  }

  if (
    block.rawOutput &&
    typeof block.rawOutput === 'object' &&
    !Array.isArray(block.rawOutput)
  ) {
    return {
      ...(block.rawOutput as Record<string, unknown>),
      status: block.status,
      reason: block.details,
    };
  }

  return {
    status: block.status,
    reason: block.details,
    text:
      typeof block.rawOutput === 'string' && block.rawOutput
        ? block.rawOutput
        : block.details,
  };
}

// 【補足】daemon の結果プレビュー（resultPreview）を、通常の rawOutput と同じ形に変換する。
// kind ごとに: シェル結果 → result、質問への回答 → 回答オブジェクト、text/generic → 文字列、
// それ以外（TODO リスト）→ ACP の plan 更新と同じ { entries, plan } 形式。UI 側を 1 種類の形で書けるようにするため。
function daemonToolResultPreviewToOutput(
  preview: DaemonToolTranscriptBlock['resultPreview'],
): unknown {
  if (!preview) return undefined;
  if (preview.kind === 'shell_result') return preview.result;
  if (preview.kind === 'question_answers') {
    return {
      type: 'ask_user_question_answers',
      text: preview.text,
      answers: preview.answers,
    };
  }
  if (preview.kind === 'text') return preview.text;
  if (preview.kind === 'generic') return preview.summary;
  return {
    entries: preview.entries.map((entry) => ({
      content: entry.content,
      status: entry.status,
      ...(entry.priority ? { priority: entry.priority } : {}),
      _meta: {
        qwenTodo: {
          id: entry.id,
          ...(entry.blockedBy ? { blockedBy: [...entry.blockedBy] } : {}),
        },
      },
    })),
    ...(preview.planId || preview.revision !== undefined
      ? {
          plan: {
            ...(preview.planId ? { id: preview.planId } : {}),
            ...(preview.revision !== undefined
              ? { revision: preview.revision }
              : {}),
          },
        }
      : {}),
  };
}

// 【補足】daemon の入力プレビュー（preview）を、通常のツール引数と同じキー名の形に変換する
// （例: command プレビュー → { command, cwd }、subagent_delegation → { subagent_type, prompt }）。
function daemonToolPreviewToArgs(
  preview: DaemonToolTranscriptBlock['preview'] | undefined,
): Record<string, unknown> | undefined {
  if (!preview) return undefined;
  switch (preview.kind) {
    case 'ask_user_question':
      return {
        questions: preview.questions.map((question) => ({
          ...(question.header ? { header: question.header } : {}),
          question: question.question,
          options: question.options.map((option) => ({
            label: option.label,
            ...(option.description ? { description: option.description } : {}),
          })),
        })),
      };
    case 'todo_list':
      return daemonToolResultPreviewToOutput(preview) as Record<
        string,
        unknown
      >;
    case 'command':
      return {
        command: preview.command,
        ...(preview.cwd ? { cwd: preview.cwd } : {}),
      };
    case 'file_diff':
      return {
        path: preview.path,
        ...(preview.oldText !== undefined ? { oldText: preview.oldText } : {}),
        ...(preview.newText !== undefined ? { newText: preview.newText } : {}),
        ...(preview.patch !== undefined ? { patch: preview.patch } : {}),
      };
    case 'file_read':
      return {
        path: preview.path,
        ...(preview.range ? { range: [...preview.range] } : {}),
      };
    case 'web_fetch':
      return {
        url: preview.url,
        ...(preview.method ? { method: preview.method } : {}),
      };
    case 'subagent_delegation':
      return {
        subagent_type: preview.agentName,
        prompt: preview.task,
        ...(preview.parentDelegationId
          ? { parentDelegationId: preview.parentDelegationId }
          : {}),
      };
    default:
      return undefined;
  }
}

// The transcript store uses copy-on-write: an unchanged tool keeps its block
// identity across frames. Keying by the block, rather than its content array,
// also handles callers that replace a block while reusing its content array.
// トランスクリプトストアはコピーオンライト（copy-on-write）なので、変化していないツールはフレームをまたいで
// 同じブロックオブジェクトのまま残る。content 配列ではなくブロックをキーにすることで、content 配列を使い回したまま
// ブロックだけ差し替える呼び出し側にも対応できる。
// 【補足】WeakMap はキーのオブジェクトが不要になれば GC でエントリも消えるので、キャッシュがメモリリークしない。
const normalizedToolContentCache = new WeakMap<
  DaemonToolTranscriptBlock,
  readonly DaemonMessageToolCallContent[]
>();

// 【補足】ツールブロックの content（外部データ）を検証し、content / diff / terminal の 3 種類の
// 正しい形の要素だけを残す。結果は Object.freeze して WeakMap にキャッシュし、毎フレームの再計算と
// 新しい配列生成（＝不要な再レンダー）を避ける。
function normalizeToolContent(
  block: DaemonToolTranscriptBlock,
): readonly DaemonMessageToolCallContent[] | undefined {
  const value = block.content;
  if (!Array.isArray(value)) return undefined;

  const cached = normalizedToolContentCache.get(block);
  if (cached !== undefined) return cached;

  const content = value.flatMap((entry): DaemonMessageToolCallContent[] => {
    const item = getRecord(entry);
    if (!item) return [];

    const type = item['type'];
    if (type === 'content') {
      const body = getRecord(item['content']);
      if (!body || typeof body['type'] !== 'string') return [];
      return [
        {
          type: 'content',
          content: { ...body, type: body['type'] },
        },
      ];
    }

    if (type === 'diff') {
      const newText = item['newText'];
      if (typeof newText !== 'string') return [];

      const path = item['path'];
      const oldText = item['oldText'];
      return [
        {
          type: 'diff',
          ...(typeof path === 'string' ? { path } : {}),
          ...(typeof oldText === 'string' ? { oldText } : {}),
          newText,
        },
      ];
    }

    if (type === 'terminal') {
      const terminalId = item['terminalId'];
      return [
        {
          type: 'terminal',
          ...(typeof terminalId === 'string' ? { terminalId } : {}),
        },
      ];
    }

    return [];
  });

  if (content.length === 0) return undefined;
  const frozen = Object.freeze(content);
  normalizedToolContentCache.set(block, frozen);
  return frozen;
}

function isAskUserQuestionBlock(block: DaemonToolTranscriptBlock): boolean {
  return !!block.toolName && isAskUserQuestionToolName(block.toolName);
}

// 【補足】content 内のテキストを改行で連結する（失敗した AskUserQuestion の出力表示に使う）。
function getToolContentText(
  block: DaemonToolTranscriptBlock,
): string | undefined {
  if (!Array.isArray(block.content)) return undefined;
  const parts = block.content
    .map((item) => item?.content?.text)
    .filter((text): text is string => Boolean(text));
  if (!parts || parts.length === 0) return undefined;
  return parts.join('\n');
}

function isCancelledStatus(status: string): boolean {
  return status === 'cancelled' || status === 'canceled';
}

/**
 * The visible assistant text of a block's text, with insight protocol frames
 * (`insight_progress` / `insight_ready` / `insight_error`) stripped exactly as
 * `transcriptBlocksToDaemonMessages` strips them. A payload-only block — one
 * whose only content is such a frame — renders to no assistant text and
 * therefore yields an empty string, so callers that publish a turn's final
 * answer can skip it instead of leaking raw protocol JSON.
 *
 * 日本語
 * ブロックのテキストから、insight プロトコルのフレーム（`insight_progress` / `insight_ready` /
 * `insight_error`）を `transcriptBlocksToDaemonMessages` と全く同じように取り除いた、見えるアシスタント本文。
 * ペイロードだけのブロック（中身がそのフレームだけ）はアシスタント本文として何も描画されないので空文字列になる。
 * ターンの最終回答を公開する呼び出し側（assistant-turn-settlement.ts）は、それを読み飛ばすことで
 * 生のプロトコル JSON を漏らさずに済む。
 */
export function assistantVisibleTextOf(text: string): string {
  const segments = splitInsightSegments(text);
  if (!segments) return text.trim();
  return segments
    .filter(
      (segment): segment is { kind: 'text'; text: string } =>
        segment.kind === 'text',
    )
    .map((segment) => segment.text)
    .join(' ');
}

// 【補足】daemon が toolKind を付けていなければ、ツール名からおおよその種別を推定する（アイコン表示用）。
function inferToolKind(
  toolName?: string,
  toolKind?: string,
): DaemonMessageToolKind | undefined {
  if (toolKind) return toolKind as DaemonMessageToolKind;
  if (!toolName) return undefined;
  const name = toolName.toLowerCase();
  if (name === 'bash' || name === 'execute') return 'execute';
  if (name === 'read') return 'read';
  if (name === 'edit' || name === 'write') return 'edit';
  if (name.includes('search') || name === 'grep' || name === 'glob')
    return 'search';
  if (name === 'agent' || name === 'task') return 'other';
  return undefined;
}
