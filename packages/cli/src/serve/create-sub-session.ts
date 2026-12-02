/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-host handler for sub-session spawn requests.
 *
 * A child sends a `create-sub-session` `extMethod` request UP to the daemon (see
 * `BridgeOptions.onCreateSubSession`) — either from the `create_sub_session` tool
 * inside an agent turn, or from the ACP session's `isolated` scheduled-task
 * dispatch. This handler spawns a FRESH top-level sub-session, runs the prompt in
 * it (`spawnOrAttach` thread scope → `sendPrompt`), and RETURNS a result.
 *
 * Completion modes:
 *  - `'sent'`      — dispatch the prompt and return `{ sessionId }` immediately;
 *                    the sub-session keeps running and is idle-reaped later.
 *                    A background event-stream subscription holds the concurrency
 *                    slot until the turn finishes (or `stop()` aborts it), so the
 *                    per-caller cap stays meaningful for fire-and-forget runs.
 *                    Live Voice launchers additionally deliver a completion
 *                    notification to the parent session, triggering an automatic
 *                    follow-up turn. Other callers retain fire-and-forget behavior.
 *  - `'first-turn'`— subscribe to the sub-session's event stream, accumulate its
 *                    `agent_message_chunk` text until `turn_complete`/`turn_error`
 *                    (correlated on `promptId`), and return it. `sendPrompt`'s
 *                    promise only carries `stopReason` (no text), so the result
 *                    must come from the stream. `stop()` aborts the subscription
 *                    via a composed `AbortSignal`; the sub-session's turn itself
 *                    is NOT cancelled (sendPrompt has no abort seam) and will
 *                    complete or be idle-reaped independently.
 *
 * The sub-session is fire-and-forget w.r.t. lifecycle: it is NOT kept resident,
 * so once idle the bridge's reaper closes it; its transcript persists.
 *
 * 日本語
 * サブセッション生成リクエストを処理する、デーモン（daemon）ホスト側のハンドラー。
 *
 * 子プロセス（child）は `create-sub-session` という `extMethod` リクエストをデーモンへ
 * 「上向きに」送る（`BridgeOptions.onCreateSubSession` を参照）。送信元は、エージェントの
 * ターン内で呼ばれた `create_sub_session` ツールか、ACP セッションの `isolated` 指定の
 * スケジュールタスク実行のいずれか。このハンドラーは「新規の」トップレベルサブセッションを
 * 生成し、その中でプロンプトを実行（`spawnOrAttach` のスレッドスコープ → `sendPrompt`）して
 * 結果を「返す」。
 *
 * 完了モード:
 *  - `'sent'`      — プロンプトを送出したら直ちに `{ sessionId }` を返す。サブセッションは
 *                    動き続け、後でアイドル回収（idle-reap）される。バックグラウンドの
 *                    イベントストリーム購読が、ターン終了まで（または `stop()` で中断されるまで）
 *                    同時実行枠（concurrency slot）を保持するので、送りっぱなし（fire-and-forget）の
 *                    実行でも呼び出し元ごとの上限が意味を持ち続ける。
 *                    Live Voice から起動された場合は、さらに完了通知を親セッションへ届け、
 *                    自動的な後続ターンを起こす。その他の呼び出し元は送りっぱなしのまま。
 *  - `'first-turn'`— サブセッションのイベントストリームを購読し、`turn_complete`/`turn_error`
 *                    （`promptId` で対応付け）までの `agent_message_chunk` テキストを蓄積して返す。
 *                    `sendPrompt` の Promise は `stopReason` しか持たない（テキストを含まない）ため、
 *                    結果はストリームから得るしかない。`stop()` は合成した `AbortSignal` 経由で購読を
 *                    中断するが、サブセッションのターン自体はキャンセルされない（sendPrompt に中断口が
 *                    無い）ため、独立して完了するかアイドル回収される。
 *
 * サブセッションのライフサイクルは送りっぱなし: 常駐させないので、アイドルになれば
 * ブリッジ（bridge）のリーパー（reaper）が閉じる。トランスクリプト（会話記録）は残る。
 *
 * 【補足】このファイルの役割（全体像）:
 * - 中心は createSubSessionLauncher()。ワークスペースごとに 1 つの「ランチャー（SubSessionLauncher）」を作り、
 *   packages/cli/src/serve/run-qwen-serve.ts が動的 import して生成し、ブリッジの onCreateSubSession に配線する。
 * - ブリッジ側の受け口は packages/acp-bridge/src/bridgeClient.ts（子からの extMethod を受けて
 *   onCreateSubSession を呼ぶ）。人がセッション画面から送る `/send` は packages/cli/src/serve/routes/session.ts
 *   の `POST /session/:id/sub-sessions` → launchForPerson() で入る。
 * - createSubSessionWorkspaceIndex() はワークスペース間の委譲（別ワークスペースでのサブセッション実行）用の索引。
 * - 主な安全策: 呼び出し元ごと／全体の同時実行数上限、深さ 1 制限（サブセッションからの再帰生成禁止）、
 *   承認モード（approval mode）の委譲、信頼済み（trusted）ワークスペースのみを宛先にする、タイムアウト、
 *   結果テキストの長さ上限、XML エスケープによるプロンプトインジェクション対策。
 */

import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import {
  createDebugLogger,
  SessionService,
  Storage,
  stripTerminalControlSequences,
} from '@qwen-code/qwen-code-core';
import {
  escapeXml,
  escapeXmlWithinBudget,
} from '@qwen-code/qwen-code-core/utils/xml.js';
import {
  APPROVAL_MODES,
  ApprovalMode,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  DAEMON_INPUT_ANNOTATIONS_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  AcpSessionBridge,
  BridgeBackgroundNotification,
  BridgeSession,
  BridgeSessionExternalRecordRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  CreateSubSessionInfo,
  CreateSubSessionResult,
  ResolveSubSessionWorkspaceHandler,
} from '@qwen-code/acp-bridge/bridgeOptions';
import {
  isReservedStandaloneSessionSourceType,
  isScheduledTaskRunSource,
} from '@qwen-code/acp-bridge/sessionSource';
import { isWithinRoot } from '../config/path-comparison.js';
import { normalizeSessionIdForLookup } from '../config/session-id.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import type { StandaloneSessionService } from './conversations/standalone-session-service.js';
import {
  resolveSessionIdForRestore,
  type SessionArchiveCoordinator,
} from './server/session-archive.js';
import { createSessionOrganizationService } from './session-organization-helpers.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  isPortableAbsolutePath,
  resolveRegisteredWorkspaceRuntimeByPathSelector,
} from './workspace-route-runtime.js';

// 【補足】`Pick<T, K>` は型 T から指定したプロパティ K だけを抜き出したユーティリティ型。
// 必要な 3 メソッドだけに依存を絞ることで、テストで小さなモックを渡しやすくしている。
type StandaloneSubSessionService = Pick<
  StandaloneSessionService,
  'createChildWithInitialPrompt' | 'resume' | 'continueSession'
>;

// 【補足】デバッグログ用ロガー。'SUB_SESSION' タグ付きで出力される。
const log = createDebugLogger('SUB_SESSION');

/** Default per-caller ceiling on concurrent in-flight sub-sessions. A
 * `first-turn` request holds a slot until its turn finishes; parallel tool
 * calls from one caller must not spawn unbounded sub-sessions. Over the cap
 * the request is rejected (surfaced as the tool's error), never silently
 * dropped. Overridable via `serve.maxConcurrentSubSessionsPerCaller`.
 *
 * 日本語
 * 呼び出し元（caller）1 つあたりの、実行中サブセッション数の既定上限。`first-turn`
 * リクエストはターン終了まで枠を保持する。1 つの呼び出し元からの並列ツール呼び出しで
 * サブセッションが無制限に生成されてはならない。上限を超えたリクエストは拒否され
 * （ツールのエラーとして表面化）、黙って捨てられることはない。
 * `serve.maxConcurrentSubSessionsPerCaller` 設定で上書き可能。 */
export const MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER = 16;

/**
 * Default ceiling on concurrent in-flight sub-sessions across ALL callers of
 * this workspace's launcher.
 *
 * The per-caller cap is keyed on `callerSessionId`, and the daemon can only
 * authenticate that id as "a session on this channel" — every session of a
 * workspace shares ONE child process, so nothing at the transport can prove
 * *which* of them issued the call. A child running attacker code could rotate
 * ids to open a fresh bucket per launch, or charge them to a sibling. This
 * bound does not depend on the id being honest: it holds whichever bucket the
 * launch is charged to. Overridable via
 * `serve.maxConcurrentSubSessionsTotal`.
 *
 * The default is kept below the bridge's default `maxSessions` (32): a finished sub-session
 * stays registered (idle) for up to `sessionIdleTimeoutMs`, so a total cap at
 * the session-table limit would make the next fan-out wave fail at bridge
 * admission instead of this cap, and starve interactive sessions of slots.
 *
 * 日本語
 * このワークスペースのランチャーに対する「全呼び出し元合計」での実行中サブセッション数の既定上限。
 *
 * 呼び出し元ごとの上限は `callerSessionId` をキーにしているが、デーモンがその ID について
 * 認証できるのは「このチャネル上のどれかのセッション」であることまでである。ワークスペースの
 * 全セッションは子プロセスを 1 つ共有しているため、トランスポート層では「どの」セッションが
 * 呼び出したかを証明できない。攻撃者のコードを実行している子は、起動ごとに ID を変えて新しい
 * バケットを開いたり、兄弟セッションに付け替えたりできてしまう。この上限は ID が正直であることに
 * 依存しない。起動がどのバケットに計上されても効く。`serve.maxConcurrentSubSessionsTotal` で上書き可能。
 *
 * 既定値はブリッジの既定 `maxSessions`（32）より小さくしてある。終了したサブセッションも
 * `sessionIdleTimeoutMs` の間は（アイドル状態で）登録されたままなので、合計上限をセッション表の
 * 上限と同じにすると、次の一斉起動（fan-out）がこの上限ではなくブリッジの受け入れ段階で失敗し、
 * 対話用セッションの枠も奪ってしまう。
 */
export const MAX_CONCURRENT_SUB_SESSIONS_TOTAL = 24;

/** Wall-clock ceiling for `first-turn`: a hung sub-session turn must not block
 * the caller forever. On timeout we return whatever text accumulated so far.
 * （`first-turn` の実時間上限。ハングしたサブセッションのターンが呼び出し元を永遠に
 * ブロックしてはならない。タイムアウト時はそれまでに蓄積したテキストを返す。） */
const FIRST_TURN_TIMEOUT_MS = 5 * 60_000;

// 【補足】sent モードで、プロンプト送出（dispatch）が受理されるまで待つ上限（30 秒）。
// 【補足】`60_000` の `_` は数値区切り文字（Java の 60_000 と同じ）。
const SENT_MODE_DISPATCH_TIMEOUT_MS = 30_000;

/** Active-time ceiling for the sent-mode background drain. Generous enough for
 * long-running sub-sessions but prevents a hung turn from permanently consuming
 * a concurrency slot (the idle reaper may not fire if the sub-session is still
 * "actively" running from the daemon's perspective).
 * （sent モードのバックグラウンド排出（drain、ストリームの読み切り）の稼働時間上限。
 * 長時間動くサブセッションにも十分な長さだが、ハングしたターンが同時実行枠を永久に
 * 占有することは防ぐ。デーモンから見てサブセッションが「動作中」のままだと、
 * アイドルリーパーが発火しない場合があるため。） */
const SENT_MODE_DRAIN_TIMEOUT_MS = 30 * 60_000;

/** Recovery only applies while this daemon process still owns the sent-mode
 * drain. A daemon restart loses that in-memory drain, so there is no completion
 * to redeliver until sent workers themselves gain a durable job registry.
 * （回復処理は、このデーモンプロセスがまだ sent モードの drain を保持している間だけ有効。
 * デーモンが再起動するとメモリ上の drain は失われるため、sent ワーカー自体が永続的な
 * ジョブ登録を持つようになるまでは、再配送すべき完了通知は存在しない。） */
const RECOVERED_PARENT_NOTIFICATION_TIMEOUT_MS = 30 * 60_000;

// 【補足】sent 完了通知を親へ届ける際の再試行間隔（初期値 100ms、最大 30 秒）。
// waitForSentCompletionRetry() が 100ms × 2^試行回数 の指数バックオフに使い、30 秒で頭打ちにする。
const SENT_COMPLETION_DELIVERY_RETRY_MS = 100;
const SENT_COMPLETION_DELIVERY_MAX_RETRY_MS = 30_000;

/** The rollback watchdog bounds a closeSession that already gives the agent
 * ACTIVE_WORK_CLOSE_TIMEOUT_MS to exit, so it must strictly outlast that inner
 * timeout — two equal timers can fire in either order, and the watchdog
 * winning would skip the transcript cleanup below entirely.
 * （ロールバック用の見張りタイマー（watchdog）は、エージェントに既に
 * ACTIVE_WORK_CLOSE_TIMEOUT_MS の終了猶予を与えている closeSession を囲むので、
 * その内側のタイムアウトより確実に長くなければならない。同じ長さのタイマー 2 つは
 * どちらが先に発火するか不定で、watchdog が勝つと後続のトランスクリプト掃除が丸ごと飛ばされる。） */
const ROLLBACK_CLOSE_WATCHDOG_SLACK_MS = 5_000;

/** Cap on returned first-turn text so a runaway sub-session can't flood the
 * caller's context. Excess is dropped with a truncation marker.
 * （first-turn で返すテキストの上限。暴走したサブセッションが呼び出し元の
 * コンテキスト（LLM のコンテキストウィンドウ）を溢れさせないため。超過分は切り捨て、切り詰めマーカーを付ける。） */
const MAX_RESULT_CHARS = 32_000;

/** Agent-side validation applies to the fully serialized model text. （エージェント側の検証は、完全にシリアライズされたモデル向けテキストに対して適用される） */
const MAX_SENT_COMPLETION_MODEL_TEXT_CHARS = 32_768;

// 【補足】sent 完了通知の結果テキストを切り詰めた際に末尾へ付ける印。
const SENT_COMPLETION_RESULT_TRUNCATION_MARKER = '\n[…result truncated]';

/** Cap on the session display name (a label, not the full prompt). （セッション表示名の上限文字数。表示名はラベルであって、プロンプト全文ではない） */
const MAX_NAME_LENGTH = 60;

/** How many spawned sub-session ids the depth-1 gate remembers. Far above any
 * plausible live sub-session count (`maxSessions` defaults to 32), so eviction
 * only ever discards long-reaped sessions.
 * （深さ 1 制限のゲートが覚えておく、生成済みサブセッション ID の数。現実的な稼働中
 * サブセッション数（`maxSessions` の既定は 32）よりはるかに多いので、追い出されるのは
 * とうに回収済みのセッションだけになる。）
 * 【補足】「深さ 1」= サブセッションがさらにサブセッションを生成することを禁止する制限。
 * 生成済み ID を覚えておき、その ID からの launch を拒否する。 */
export const MAX_TRACKED_SPAWNED_SESSIONS = 1024;

// 【補足】ワークスペース 1 つ分のランチャーが外部に公開する操作の集合（Java のインターフェースと同様）。
// 実装は createSubSessionLauncher() が返すオブジェクトリテラル。
export interface SubSessionLauncher {
  /** The `onCreateSubSession` callback wired into the bridge. Returns a Promise
   * the child's tool awaits.
   * （ブリッジに配線される `onCreateSubSession` コールバック。子のツールが await する Promise を返す。） */
  launch(info: CreateSubSessionInfo): Promise<CreateSubSessionResult>;
  // 【補足】リクエストの `workspace` 指定から宛先ワークスペースを解決するハンドラー（ブリッジから呼ばれる）。
  resolveDestination: ResolveSubSessionWorkspaceHandler;
  /**
   * Run a launch on behalf of a caller in another workspace. The caller's
   * launcher has already run the caller-side checks; this one spawns on its
   * own bridge, under its own caps.
   *
   * 日本語
   * 別ワークスペースにいる呼び出し元の代わりに起動を実行する。呼び出し元側のチェックは
   * 呼び出し元のランチャーが既に済ませており、こちらは自分のブリッジ上で、自分の上限の下で生成する。
   */
  launchForRemoteCaller(
    info: CreateSubSessionInfo,
    caller: RemoteSubSessionCaller,
  ): Promise<CreateSubSessionResult>;
  /**
   * A person's send from a session page (`POST /session/:id/sub-sessions`).
   * Always `sent`, and the person's choice of workspace is the approval. The
   * target keeps its own approval mode: the person could type the same
   * message into it directly. Reachable only from the daemon route, never
   * from the ACP child.
   *
   * 日本語
   * セッション画面から人が送る `/send`（`POST /session/:id/sub-sessions`）。常に `sent` モードで、
   * 人がワークスペースを選んだこと自体が承認とみなされる。宛先は自身の承認モードを保つ
   * （人は同じメッセージを宛先へ直接入力することもできるため）。デーモンのルートからのみ到達でき、
   * ACP の子プロセスからは決して呼べない。
   */
  launchForPerson(
    request: PersonSubSessionRequest,
  ): Promise<CreateSubSessionResult>;
  /**
   * The `sent` launches this session made that the daemon reports back to
   * it, newest last. Kept in memory, a bounded number per caller.
   *
   * 日本語
   * このセッションが行った `sent` 起動のうち、デーモンが結果を報告し返すもの（新しいものが末尾）。
   * メモリ上に保持し、呼び出し元ごとに件数の上限がある。
   * 【補足】routes/session.ts がセッション情報の `subSessions` 一覧を返すときに使う。
   */
  listOutgoing(callerSessionId: string): OutgoingSubSessionTask[];
  /** Stop accepting new sub-sessions (daemon shutdown). Idempotent. （新規サブセッションの受け付けを停止する（デーモン終了時）。何度呼んでも同じ結果になる＝冪等） */
  stop(reason?: 'workspace_stopped'): void;
}

/** A person's send: the open session is the caller. （人による送信。開いているセッションが呼び出し元になる） */
export interface PersonSubSessionRequest {
  callerSessionId: string;
  prompt: string;
  // 【補足】宛先ワークスペースの指定（省略時は自ワークスペース）と、既存セッションへ送る場合のその ID。
  workspace?: string;
  sessionId?: string;
}

/** A `sent` launch whose result the daemon reports back to its caller. （デーモンが結果を呼び出し元へ報告し返す `sent` 起動） */
export interface OutgoingSubSessionTask {
  /** The completion's task id: the session id, or `<session>:<prompt>`. （完了通知のタスク ID。セッション ID、または `<session>:<prompt>` 形式） */
  id: string;
  sessionId: string;
  workspaceCwd: string;
  label: string;
  status: OutgoingSubSessionStatus;
  // 【補足】開始・終了時刻（エポックミリ秒）。endTime は決着（settled）後にのみ入る。
  startTime: number;
  endTime?: number;
  /** A person sent it from the caller's page, not the caller's model. （呼び出し元のモデルではなく、人が呼び出し元の画面から送ったもの） */
  byPerson: boolean;
  /** The target is waiting on a permission or a question. （宛先が権限確認や質問への回答を待っている状態） */
  waitingForInput: boolean;
}

// 【補足】送信タスクの状態。running → completed / failed / cancelled のいずれかで決着する。
export type OutgoingSubSessionStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Records a reported launch on the caller's launcher. （報告対象の起動を、呼び出し元のランチャー上に記録する）
 * 【補足】ワークスペースをまたぐ起動では、実行は宛先ランチャー、記録は呼び出し元ランチャーという分担になる。
 * reserve() で枠を確保（戻り値は解放関数）→ started() → waiting()（任意回）→ settled() の順に呼ばれる。
 * `Exclude<U, 'running'>` はユニオン型から 'running' を除いた型（決着後の状態のみ許す）。 */
interface OutgoingReport {
  readonly signal: AbortSignal;
  reserve(): () => void;
  started(
    task: Pick<
      OutgoingSubSessionTask,
      'id' | 'sessionId' | 'workspaceCwd' | 'label' | 'byPerson'
    >,
    sentRecord?: BridgeSessionExternalRecordRequest,
  ): void;
  waiting(waitingForInput: boolean): void;
  settled(status: Exclude<OutgoingSubSessionStatus, 'running'>): void;
}

type SentMessageTarget = Pick<
  OutgoingSubSessionTask,
  'id' | 'sessionId' | 'workspaceCwd' | 'label'
>;

/** What a person sent with `/send`, as a record in the caller's conversation. （人が `/send` で送った内容を、呼び出し元の会話に残す記録として表したもの）
 * 【補足】modelText は LLM に見せる文字列で、`<sent-message>` タグで包み、「これはあなたへの依頼ではない」と
 * 明示している（呼び出し元のモデルが誤って自分への指示と解釈しないため）。属性値と本文は XML エスケープし、
 * 本文は escapeXmlWithinBudget() でタグ分を差し引いた予算内に収める。displayText は UI 表示用。 */
function sentMessageRecord(
  target: SentMessageTarget,
  message: string,
): BridgeSessionExternalRecordRequest {
  const open =
    `<sent-message session="${escapeXml(target.sessionId)}" workspace="${escapeXml(target.workspaceCwd)}" task-id="${escapeXml(target.id)}">` +
    'The user sent this message to another session with /send. It is not a request to you: that session will answer it, and its reply will come to you to pass on to the user.\n';
  const close = '</sent-message>';
  const body = escapeXmlWithinBudget(
    message,
    MAX_SENT_MESSAGE_TEXT_CHARS - open.length - close.length,
  );
  return {
    kind: 'agent_mention',
    recordKey: `send:${target.id}`,
    modelText: `${open}${body.text}${close}`,
    payload: {
      displayText: truncateUtf16(message, MAX_SENT_MESSAGE_TEXT_CHARS),
      mentionedAgentIds: [],
      sentTo: {
        sessionId: target.sessionId,
        workspaceCwd: target.workspaceCwd,
        title: target.label,
      },
    },
  };
}

/** Room for a `/send` message in a record (the child's cap is 65,536). （記録内で `/send` メッセージに使える文字数。子プロセス側の上限は 65,536） */
const MAX_SENT_MESSAGE_TEXT_CHARS = 60_000;

/** Outgoing records kept per caller; the oldest settled ones go first. （呼び出し元ごとに保持する送信記録の数。古い決着済みのものから捨てる） */
export const MAX_OUTGOING_PER_CALLER = 20;

/** What a target launcher needs to know about a caller in another workspace. （宛先ランチャーが、別ワークスペースの呼び出し元について知っておくべき情報） */
export interface RemoteSubSessionCaller {
  /** The caller's live approval mode at admission. （受け付け時点での呼び出し元の承認モード） */
  approvalMode: ApprovalMode;
  /** A person sent this from the caller's page: keep the target's own mode. （人が呼び出し元の画面から送った場合。宛先自身の承認モードを保つ） */
  byPerson?: boolean;
  // 【補足】起動の前提が崩れていないかを確認し、崩れていれば例外を投げる。呼び出し元ランチャーの
  // launchAs() が組み立てる assertTargetCurrent で、呼び出し元・宛先ワークスペースがまだ有効か、
  // （人による送信でなければ）呼び出し元の承認モードが変わっていないかをまとめて検査する。
  assertCurrent(): void;
  /** Hand a `sent` completion to the caller, on the caller's own bridge. （`sent` の完了通知を、呼び出し元自身のブリッジ上で呼び出し元へ渡す） */
  deliverCompletion(notification: BridgeBackgroundNotification): Promise<void>;
  // 【補足】完了通知の配送が終わったときに、呼び出し元側で確保していた枠を解放するコールバック（任意）。
  releaseCompletionSlot?: () => void;
  /** Records the launch on the caller's launcher. （起動を呼び出し元のランチャーに記録する） */
  report?: OutgoingReport;
  /** Who sent it, as the target's transcript names it. （送信者。宛先のトランスクリプトに表示される名前） */
  source?: SubSessionPromptSource;
}

/** The sending session, stamped on the prompt the target receives. （送信元セッションの情報。宛先が受け取るプロンプトに刻印される） */
interface SubSessionPromptSource {
  type: 'source';
  sessionId: string;
  workspaceCwd: string;
  title?: string;
}

// 【補足】セッションの表示名を取得する。未設定・空白のみ・セッションが見つからない（例外）場合は undefined。
// `|| undefined` は空文字列を undefined に寄せるための書き方。
function sessionTitle(
  bridge: AcpSessionBridge,
  sessionId: string,
): string | undefined {
  try {
    return bridge.getSessionSummary(sessionId).displayName?.trim() || undefined;
  } catch {
    return undefined;
  }
}

// 【補足】送信元情報（SubSessionPromptSource）を組み立てる。`...(title ? { title } : {})` は
// 条件付きスプレッド構文で、title があるときだけプロパティを追加する（undefined のキーを作らない）。
function promptSource(
  bridge: AcpSessionBridge,
  sessionId: string,
  workspaceCwd: string,
): SubSessionPromptSource {
  const title = sessionTitle(bridge, sessionId);
  return {
    type: 'source',
    sessionId,
    workspaceCwd,
    ...(title ? { title } : {}),
  };
}

/** How a launcher finds another registered workspace's launcher. （ランチャーが、登録済みの別ワークスペースのランチャーを見つけた結果）
 * 【補足】判別可能ユニオン（discriminated union）: `kind` の値で 'found'（見つかった）と
 * 'refused'（拒否、理由付き）を区別する。`if (r.kind === 'found')` の後では TypeScript が
 * r を前者の型に絞り込む（Java の sealed interface + パターンマッチに近い）。 */
export type SubSessionWorkspaceResolution =
  | {
      kind: 'found';
      launcher: SubSessionLauncher;
      workspaceId: string;
      workspaceCwd: string;
      workspaceGeneration: string;
      assertCurrent(): void;
    }
  | { kind: 'refused'; reason: string };

// 【補足】createSubSessionLauncher() の設定オブジェクト。run-qwen-serve.ts が組み立てて渡す。
// `getBridge` などが値ではなく関数（`() => ...`）なのは、ブリッジがランチャー生成より後に作られる
// （遅延バインド、late-binding）ため。呼ぶたびに最新の参照を取りに行く。
export interface CreateSubSessionLauncherOptions {
  getArchiveCoordinator?: () => SessionArchiveCoordinator | undefined;
  getBridge: () => AcpSessionBridge | undefined;
  getStandaloneSessionService?: () => StandaloneSubSessionService | undefined;
  // 【補足】このランチャーが属するワークスペースのパス（cwd）。
  boundWorkspace: string;
  runtimeBaseDir?: string;
  /** Return sent-mode completions to the parent as automatic follow-up turns.
   * Enabled only for the Live conversation runtime.
   * （sent モードの完了を、自動的な後続ターンとして親へ返す。Live 会話ランタイムでのみ有効。） */
  notifySentCompletion?: boolean;
  // 【補足】隔離ワークスペース（セッションごとに専用ディレクトリを作る）用のフック。
  // materializeDirectory でディレクトリを用意し、不要になれば空のものを discardEmptyDirectory で捨てる。
  isolatedWorkspace?: {
    materializeDirectory(sessionId: string): Promise<string>;
    discardEmptyDirectory(sessionId: string): Promise<unknown>;
  };
  /** Per-request `first-turn` wall-clock timeout; defaults to
   * {@link FIRST_TURN_TIMEOUT_MS}. Exposed for tests.
   * （リクエストごとの `first-turn` 実時間タイムアウト。既定は FIRST_TURN_TIMEOUT_MS。テスト用に公開。） */
  firstTurnTimeoutMs?: number;
  /** Sent-mode background-drain ceiling; defaults to
   * {@link SENT_MODE_DRAIN_TIMEOUT_MS}. Exposed for tests.
   * （sent モードのバックグラウンド drain の上限。既定は SENT_MODE_DRAIN_TIMEOUT_MS。テスト用に公開。） */
  sentModeDrainTimeoutMs?: number;
  /** Named sent-mode dispatch ceiling. Exposed for tests. （名前付きの sent モード送出タイムアウト。テスト用に公開） */
  sentModeDispatchTimeoutMs?: number;
  /** Per-caller concurrency cap; defaults to
   * {@link MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER}.
   * （呼び出し元ごとの同時実行上限。既定は MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER。） */
  maxConcurrentPerCaller?: number;
  /** Workspace-wide concurrency cap; defaults to
   * {@link MAX_CONCURRENT_SUB_SESSIONS_TOTAL}.
   * （ワークスペース全体の同時実行上限。既定は MAX_CONCURRENT_SUB_SESSIONS_TOTAL。） */
  maxConcurrentTotal?: number;
  /**
   * Resolve a request's `workspace` to that workspace's launcher. Absent
   * means this launcher cannot run sub-sessions in another workspace.
   *
   * 日本語
   * リクエストの `workspace` 指定を、そのワークスペースのランチャーへ解決する。
   * 未指定なら、このランチャーは別ワークスペースでサブセッションを実行できない。
   */
  resolveWorkspace?: (selector: string) => SubSessionWorkspaceResolution;
  /** Whether this launcher's own workspace is trusted, read per launch. （このランチャー自身のワークスペースが信頼済みか。起動のたびに読み直す） */
  isTrusted?: (bridge: AcpSessionBridge) => boolean;
  /** Optional lazy resolver for the workspace's `worktree.root` setting (or fail-closed sentinel). （ワークスペースの `worktree.root` 設定を遅延解決する任意の関数。解決できない場合は安全側に倒す番兵値を返す） */
  getWorktreeRoot?: () => string | undefined | Promise<string | undefined>;
}

/**
 * The daemon's index of sub-session launchers by workspace, and the two
 * readers every launcher is given: which launcher a request's `workspace`
 * names, and whether a launcher's own workspace is trusted.
 *
 * Only the registry's public list can be named, so internal and Live
 * conversation runtimes are out of reach, and only a trusted workspace can
 * be a target. Nothing falls back to another workspace.
 *
 * 日本語
 * デーモンが持つ「ワークスペース → サブセッションランチャー」の索引と、各ランチャーに
 * 渡される 2 つの読み取り関数（リクエストの `workspace` がどのランチャーを指すか、
 * ランチャー自身のワークスペースが信頼済みか）。
 *
 * 名前で指定できるのはレジストリの公開リストにあるものだけなので、内部ランタイムや
 * Live 会話ランタイムには届かない。また宛先になれるのは信頼済みワークスペースだけ。
 * 別のワークスペースへフォールバックすることは一切ない。
 *
 * 【補足】run-qwen-serve.ts で 1 つ作られ、各ワークスペースのランチャー生成時に register() される。
 * WeakMap を使うのは、WorkspaceRuntime が破棄されたら対応エントリも GC で自動的に消えるようにするため
 * 【推測】（Java の WeakHashMap 相当）。workspaceGeneration はランチャー登録ごとに新しい UUID で、
 * resolveDestination() が宛先解決時（承認を求める時点）の値を返し、launchAs() が起動時に現在の値と
 * 比較する。一致しなければ「宛先が変わった、再度承認を」として拒否する（再登録後に古い承認で走らせない）。
 */
export function createSubSessionWorkspaceIndex(
  getRegistry: () => WorkspaceRegistry | undefined,
) {
  // 【補足】WorkspaceRuntime をキーに、ランチャーと登録世代（UUID）を保持する。
  const launchers = new WeakMap<
    WorkspaceRuntime,
    { launcher: SubSessionLauncher; workspaceGeneration: string }
  >();
  // 【補足】エラーメッセージ用に「指定可能なワークスペース一覧」を文字列化する（信頼済みかつランチャー登録済みのみ）。
  const nameable = (registry: WorkspaceRegistry): string =>
    registry
      .list()
      .filter((runtime) => runtime.trusted && launchers.has(runtime))
      .map((runtime) =>
        runtime.displayName
          ? `${runtime.displayName} (${runtime.workspaceCwd})`
          : runtime.workspaceCwd,
      )
      .join(', ') || 'none';
  return {
    register(runtime: WorkspaceRuntime, launcher: SubSessionLauncher): void {
      launchers.set(runtime, { launcher, workspaceGeneration: randomUUID() });
    },
    getLauncher: (runtime: WorkspaceRuntime) =>
      launchers.get(runtime)?.launcher,
    // 【補足】selector（ワークスペース ID または絶対パス）を宛先ランチャーへ解決する。
    // 1) まず workspaceId として検索、2) 絶対パス形式ならパスとして検索、3) 未登録・ランチャー無し・
    // 非信頼なら 'refused'（指定可能な一覧付き）。見つかった場合の assertCurrent() は、実行直前に
    // 世代ガード（generationGuard）が閉じていないこと、「その runtime がまだ同じパスで登録され、
    // 同じランチャー登録のままか」を確認し、変わっていれば例外（WorkspaceGenerationClosedError 等）を
    // 投げる（ワークスペースの削除・再登録との競合対策）。
    resolve(selector: string): SubSessionWorkspaceResolution {
      const registry = getRegistry();
      if (!registry) {
        return { kind: 'refused', reason: 'Workspaces are not available yet.' };
      }
      const runtime =
        registry.getByWorkspaceId(selector) ??
        (isPortableAbsolutePath(selector)
          ? resolveRegisteredWorkspaceRuntimeByPathSelector(registry, selector)
          : undefined);
      const registered = runtime && launchers.get(runtime);
      if (!runtime || !registered) {
        return {
          kind: 'refused',
          reason: `No registered workspace matches "${selector}". Workspaces you can use: ${nameable(registry)}.`,
        };
      }
      if (!runtime.trusted) {
        return {
          kind: 'refused',
          reason: `Workspace ${runtime.workspaceCwd} is not trusted. Workspaces you can use: ${nameable(registry)}.`,
        };
      }
      return {
        kind: 'found',
        ...registered,
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        assertCurrent() {
          runtime.generationGuard?.assertOpen();
          if (
            registry.getByWorkspaceCwd(runtime.workspaceCwd) !== runtime ||
            launchers.get(runtime) !== registered
          ) {
            throw new WorkspaceGenerationClosedError();
          }
        },
      };
    },
    // 【補足】workspaceCwd のランタイムが、渡されたブリッジと同一で、信頼済みで、世代が閉じていないかを判定する。
    // 別ブリッジ（古い世代など）からの問い合わせには false を返し、安全側に倒す。
    isTrusted(workspaceCwd: string, bridge: AcpSessionBridge): boolean {
      const runtime = getRegistry()?.getByWorkspaceCwd(workspaceCwd);
      return (
        runtime?.bridge === bridge &&
        runtime.trusted &&
        runtime.generationGuard?.closed !== true
      );
    },
  };
}

// 【補足】ワークスペースをまたいで委譲するとき、サブセッションに適用する承認モード（approval mode）を
// 呼び出し元と宛先のモードから決める。基本方針は「両者のうち、より制限の強い方」を採ること:
// - 同じ、または呼び出し元が YOLO（全自動承認）→ 宛先のモード
// - 宛先が YOLO → 呼び出し元のモード
// - AUTO が絡む一部の組み合わせは安全に合成できないのでエラー
// - どちらかが PLAN（計画のみ、実行しない）→ PLAN
// - それ以外 → DEFAULT（都度確認）
// 呼び出し元が自分では許されない操作を、より緩い宛先ワークスペースを経由して行う「権限昇格」を防ぐため。
function delegatedApprovalMode(
  caller: ApprovalMode,
  target: ApprovalMode,
): ApprovalMode {
  if (caller === target || caller === ApprovalMode.YOLO) return target;
  if (target === ApprovalMode.YOLO) return caller;
  // AUTO can approve shell commands that AUTO_EDIT would prompt for, and
  // leaving AUTO on the target restores its broad permission rules.
  // AUTO は、AUTO_EDIT なら確認を求めるシェルコマンドも承認できる。また宛先に AUTO を
  // 残すと、その広い権限ルールが復活してしまう（そのためこれらの組み合わせは拒否する）。
  if (
    target === ApprovalMode.AUTO ||
    (caller === ApprovalMode.AUTO && target === ApprovalMode.AUTO_EDIT)
  ) {
    throw new Error(
      `Cannot combine caller approval mode "${caller}" with target mode "${target}" for cross-workspace delegation.`,
    );
  }
  if (caller === ApprovalMode.PLAN || target === ApprovalMode.PLAN) {
    return ApprovalMode.PLAN;
  }
  return ApprovalMode.DEFAULT;
}

// 【補足】セッションの現在の承認モードをブリッジから読み取る。
// 1) captureSessionApprovalModeGuard() で「読み取り時点のモード」を記録するガードを取得
// 2) getSessionContextStatus() を await（この間にモードが変わり得る）
// 3) assertCurrent() で待機中にモードが変わっていないことを確認（変わっていれば例外）
// 戻り値の mode は既知の APPROVAL_MODES のいずれかか undefined（未知の値は信用しない）。
// assertCurrent も返し、呼び出し側が実際に起動する直前にもう一度確認できるようにしている。
async function readApprovalMode(bridge: AcpSessionBridge, sessionId: string) {
  const assertCurrent = bridge.captureSessionApprovalModeGuard(sessionId);
  const status = await bridge.getSessionContextStatus(sessionId);
  assertCurrent();
  const { modes } = status.state;
  const modeId =
    typeof modes === 'object' && modes && 'currentModeId' in modes
      ? modes.currentModeId
      : undefined;
  return {
    mode: APPROVAL_MODES.find((mode) => mode === modeId),
    assertCurrent,
    canAcceptBackgroundNotifications:
      status.canAcceptBackgroundNotifications === true,
  };
}

// 【補足】`NonNullable<T>` は T から undefined/null を除いた型。オプション型の中の
// isolatedWorkspace プロパティの型を、「必ず存在する」前提で取り出している。
type IsolatedWorkspace = NonNullable<
  CreateSubSessionLauncherOptions['isolatedWorkspace']
>;

/** A readable, control-char-free session name (the bridge's title guard rejects
 * control chars, silently dropping an unsanitized rename).
 * （読みやすく制御文字を含まないセッション名。ブリッジのタイトル検査は制御文字を拒否し、
 * 無害化していない名前変更は黙って捨てられてしまうため。） */
// Unicode Bidi_Control marks — ALM (U+061C), LRM/RLM (U+200E/200F), the
// embedding/override set (U+202A..U+202E), and the isolates (U+2066..U+2069): a
// Trojan-Source-style reordering defense for the session list, mirroring the
// scheduled-task session namer. Built from a string (not a literal regex) so no
// invisible control chars appear in the source.
//
// 日本語
// Unicode の双方向制御文字（Bidi_Control）— ALM（U+061C）、LRM/RLM（U+200E/200F）、
// 埋め込み/上書き系（U+202A..U+202E）、分離系（U+2066..U+2069）。セッション一覧に対する
// Trojan Source 型（表示順を入れ替えて見た目を偽装する攻撃）への防御で、スケジュールタスクの
// セッション命名処理と同じ方針。正規表現リテラルではなく文字列から組み立てるのは、
// ソースコード中に目に見えない制御文字が現れないようにするため。
const BIDI_CONTROL_MARKS = new RegExp(
  '[\\u061C\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]',
  'g',
);

// 【補足】ラベルから表示名を作る: 端末制御シーケンスと Bidi 制御文字を除去 → 前後空白除去 →
// 連続空白を 1 つに → MAX_NAME_LENGTH を超えたら末尾を「…」にして切り詰める。
// 切る位置の直前が UTF-16 のサロゲートペアの前半（0xD800〜0xDBFF）なら 1 文字手前で切り、
// 絵文字などが壊れた半端な文字にならないようにしている（JS の文字列長は UTF-16 コード単位で数える）。
function subSessionName(label: string): string {
  const cleaned = stripTerminalControlSequences(label)
    .replace(BIDI_CONTROL_MARKS, '')
    .trim()
    .replace(/\s+/g, ' ');
  if (cleaned.length <= MAX_NAME_LENGTH) return cleaned;
  let cut = MAX_NAME_LENGTH - 1;
  const boundary = cleaned.charCodeAt(cut - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) cut -= 1;
  return `${cleaned.slice(0, cut)}…`;
}

// 【補足】ACP の stopReason を送信タスクの状態へ変換する。'end_turn' = 正常完了、
// 'cancelled'/'shutdown' = キャンセル、それ以外（max_tokens やエラー等）は失敗扱い。
function sentCompletionStatus(
  stopReason: string,
): 'completed' | 'failed' | 'cancelled' {
  if (stopReason === 'end_turn') return 'completed';
  if (stopReason === 'cancelled' || stopReason === 'shutdown') {
    return 'cancelled';
  }
  return 'failed';
}

// 【補足】コードポイント（Unicode の 1 文字）単位で max 文字以内に切り詰める。Array.from(文字列) は
// サロゲートペアを 1 要素として分割する。truncateUtf16 は UTF-16 コード単位で数える版で、
// 上限が `.length` 基準（子プロセス側の検証など）の場合に使い分けている。
function truncateCodePoints(value: string, max: number): string {
  const codePoints = Array.from(value);
  if (codePoints.length <= max) return value;
  return `${codePoints.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = max - 1;
  const boundary = value.charCodeAt(cut - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) cut -= 1;
  return `${value.slice(0, cut)}…`;
}

/** How much of a person's `/send` message the reply's notification repeats. （返信の通知の中で、人が `/send` で送ったメッセージを何文字まで再掲するか） */
const MAX_PERSON_MESSAGE_CHARS = 2_000;

// 【補足】sent モードのサブセッション完了を親セッションへ知らせる「バックグラウンド通知」を組み立てる。
// - modelText: 親の LLM に渡す XML 風テキスト `<task-notification>…<result>結果</result></task-notification>`。
//   全体を MAX_SENT_COMPLETION_MODEL_TEXT_CHARS 以内に収めるため、前後のタグ長を差し引いた予算で
//   結果をエスケープ・切り詰めし、切り詰めた場合は末尾にマーカーを付ける。
// - displayText: UI に出す短い文言（`qwen-session://` リンク付き）。
// - personMessage がある（人の `/send` への返信）場合は、要約文を「相手の返答をユーザーに伝えよ」という
//   指示に切り替え、元メッセージも <message> として含める。
// 結果テキストや名前などサブセッション由来の文字列はすべて escapeXml() を通し、
// タグを偽装したプロンプトインジェクションを防ぐ。
function buildSentCompletionNotification(
  sessionId: string,
  label: string,
  result: string,
  stopReason: string,
  workspaceCwd?: string,
  taskId = sessionId,
  /**
   * The message a person sent with `/send`. Its reply comes back as a turn
   * in which the caller's model tells the person what the target said.
   *
   * 日本語
   * 人が `/send` で送ったメッセージ。その返信は、呼び出し元のモデルが宛先の発言を
   * 人に伝えるターンとして戻ってくる。
   */
  personMessage?: string,
  fromSession?: BridgeBackgroundNotification['fromSession'],
  sentMessageContext?: string,
): BridgeBackgroundNotification {
  const status = sentCompletionStatus(stopReason);
  const boundedStopReason = truncateCodePoints(stopReason, 128);
  const statusText =
    status === 'completed'
      ? 'completed'
      : status === 'cancelled'
        ? 'was cancelled'
        : `failed (${boundedStopReason})`;
  const sessionUrl =
    `qwen-session://${sessionId}` +
    (workspaceCwd
      ? `?${new URLSearchParams({ workspace: workspaceCwd })}`
      : '');
  const sessionLink = `[${sessionId.slice(0, 8)}](${sessionUrl})`;
  const safeResult =
    result.trim() || `No text output (stopReason: ${stopReason}).`;
  const modelSessionId = truncateCodePoints(sessionId, 256);
  const modelLabel = truncateUtf16(label, 256);
  const modelTextPrefix = [
    '<task-notification>',
    `<task-id>${escapeXml(modelSessionId)}</task-id>`,
    `<status>${status}</status>`,
    personMessage === undefined
      ? `<summary>Sub-session &quot;${escapeXml(modelLabel)}&quot; ${escapeXml(statusText)}.</summary>`
      : `<summary>The user sent the message below to another session with /send. That session's turn ${escapeXml(statusText)}, and its reply is the result. Tell the user what it replied, in your own words, and anything they need to act on.</summary>` +
        `<message>${escapeXml(truncateCodePoints(personMessage, MAX_PERSON_MESSAGE_CHARS))}</message>`,
    // A person's reply is for the person, who has the session in the page.
    // 人への返信は人向けであり、その人は画面上でセッションを開いているのでリンクは付けない。
    ...(personMessage === undefined
      ? [`<session-link>${escapeXml(sessionUrl)}</session-link>`]
      : []),
    '<result>',
  ].join('');
  const modelTextSuffix = '</result></task-notification>';
  const resultBudget = Math.max(
    0,
    MAX_SENT_COMPLETION_MODEL_TEXT_CHARS -
      modelTextPrefix.length -
      modelTextSuffix.length,
  );
  let preview = escapeXmlWithinBudget(safeResult, resultBudget);
  const marker = SENT_COMPLETION_RESULT_TRUNCATION_MARKER;
  if (preview.truncated && marker.length <= resultBudget) {
    preview = escapeXmlWithinBudget(safeResult, resultBudget - marker.length);
    preview.text += marker;
  }
  const modelText = `${modelTextPrefix}${preview.text}${modelTextSuffix}`;
  return {
    displayText:
      personMessage === undefined
        ? `Sub-session ${sessionLink} ${statusText}.`
        : `Session ${sessionLink} replied (${statusText}).`,
    modelText,
    taskId,
    status,
    kind: 'agent' as const,
    ...(fromSession !== undefined ? { fromSession } : {}),
    ...(sentMessageContext !== undefined ? { sentMessageContext } : {}),
    // `subSessionName` strips bidi and control marks and trims, so a name that
    // was only those characters leaves an empty label -- which the receiving
    // gate rejects as invalid params. The acceptance wait treats that as
    // retryable and gives up 30 minutes later, so the parent's completion turn
    // never runs. An absent label is valid; an empty one is not.
    //
    // 日本語
    // `subSessionName` は Bidi 制御文字・制御文字を除去して trim するので、それらだけで
    // できた名前は空のラベルになる。受け取り側のゲートは空ラベルを不正なパラメータとして拒否し、
    // 受理待ち処理はそれを再試行可能とみなして 30 分後に諦めるため、親の完了ターンが
    // 永遠に実行されない。ラベルが「無い」のは有効だが、「空」は無効。
    ...(modelLabel.trim() ? { label: modelLabel } : {}),
  };
}

// 【補足】イベントストリームのイベントが「指定 taskId のバックグラウンド通知」による
// session_update かどうかを判定する。event.data は unknown なので、`as` で想定の形に型付けし、
// オプショナルチェーン `?.` で途中が欠けていても例外にならないように辿っている。
function isBackgroundNotificationForTask(
  event: { type: string; data: unknown },
  taskId: string,
): boolean {
  if (event.type !== 'session_update') return false;
  const update = (
    event.data as
      | {
          update?: {
            _meta?: {
              source?: unknown;
              backgroundTask?: { taskId?: unknown };
            };
          };
        }
      | null
      | undefined
  )?.update;
  return (
    update?._meta?.source === 'background_notification' &&
    update._meta.backgroundTask?.taskId === taskId
  );
}

// 【補足】親セッションが既に閉じていたため deliverSentCompletion() が親を復元（resume）して通知を
// 届けた後、その通知による自動の後続ターンが最後まで走ったかを見届ける監視処理。
// 親セッションのイベントストリームを（復元直後の）lastEventId/epoch の位置から購読し、
// 1) 自分の taskId のバックグラウンド通知が届いたことを観測し、
// 2) その後に `background_notification_turn_complete`（通知による自動ターンの完了）を観測したら true。
// stopSignal（ランチャー停止）とタイムアウト（RECOVERED_PARENT_NOTIFICATION_TIMEOUT_MS）を
// AbortSignal.any() で合成し、どちらかで購読を打ち切る（その場合 false）。
// false の場合、呼び出し元は警告を stderr に出すだけで、復元した親の後始末はアイドルリーパーに任せる。
// timer.unref() は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
async function awaitRecoveredParentNotification(
  bridge: AcpSessionBridge,
  sessionId: string,
  notification: BridgeBackgroundNotification,
  lastEventId: number,
  eventEpoch: string,
  stopSignal: AbortSignal,
): Promise<boolean> {
  const timeoutAc = new AbortController();
  const timer = setTimeout(
    () => timeoutAc.abort(),
    RECOVERED_PARENT_NOTIFICATION_TIMEOUT_MS,
  );
  if (typeof timer.unref === 'function') timer.unref();
  const signal = AbortSignal.any([stopSignal, timeoutAc.signal]);
  let observedOwnNotification = false;

  try {
    for await (const event of bridge.subscribeEvents(sessionId, {
      lastEventId,
      epoch: eventEpoch,
      signal,
    })) {
      if (isBackgroundNotificationForTask(event, notification.taskId)) {
        observedOwnNotification = true;
      } else if (
        observedOwnNotification &&
        event.type === 'background_notification_turn_complete'
      ) {
        return true;
      }
    }
  } finally {
    clearTimeout(timer);
    timeoutAc.abort();
  }

  return false;
}

// 【補足】完了通知の配送を再試行する前の待機。待ち時間は 100ms × 2^attempt の指数バックオフ
// （exponential backoff）で、上限 30 秒。待機中に signal が中断されたら即座に reject する
// （タイマーを片付け、イベントリスナーも残さない）。
async function waitForSentCompletionRetry(
  signal: AbortSignal,
  attempt: number,
): Promise<void> {
  if (signal.aborted) throw signal.reason;
  const delay = Math.min(
    SENT_COMPLETION_DELIVERY_RETRY_MS * 2 ** attempt,
    SENT_COMPLETION_DELIVERY_MAX_RETRY_MS,
  );
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 【補足】完了通知を親セッションのキューへ入れ（enqueueBackgroundNotification）、親が「永続的に受理した」
// （accepted）と応答するまで再試行する。
// - accepted → 'accepted' を返して終了
// - 親セッションが存在しない（SessionNotFoundError）→ 'missing'（呼び出し側が親の復元を試みる）
// - その他のエラーや未受理 → 指数バックオフで待って再試行。deadline を過ぎたら最後のエラーを
//   cause に付けて throw。stopSignal が中断されたらその reason を throw する。
async function awaitSentCompletionAcceptance(
  bridge: AcpSessionBridge,
  parentSessionId: string,
  notification: BridgeBackgroundNotification,
  stopSignal: AbortSignal,
  deadline: number,
): Promise<'accepted' | 'missing'> {
  let lastError: unknown;
  let attempt = 0;
  while (!stopSignal.aborted) {
    try {
      const acknowledgement = await bridge.enqueueBackgroundNotification(
        parentSessionId,
        notification,
      );
      if (acknowledgement.accepted) return 'accepted';
    } catch (error) {
      if (error instanceof SessionNotFoundError) return 'missing';
      lastError = error;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Parent ${parentSessionId} did not durably accept completion for sub-session ${notification.taskId}.`,
        lastError === undefined ? undefined : { cause: lastError },
      );
    }
    await waitForSentCompletionRetry(stopSignal, attempt);
    attempt += 1;
  }
  throw stopSignal.reason;
}

// 【補足】sent モードの完了通知を親セッションへ確実に届ける。通知を行うのは notifySentCompletion
// （Live 会話ランタイム）・別ワークスペースからの起動（remote）・既存セッションへの再送（reusing）・
// 人による `/send`（byPerson）のいずれかの場合で、run() 内の drain と launchAs() の deliverCompletion から呼ばれる。
// 手順:
// 1. まず生きている親へ通常配送（awaitSentCompletionAcceptance）。受理されれば終了。
// 2. 親が見つからない（'missing'、アイドル回収済みなど）場合は親を復元してから再配送する。
//    a. standaloneService がある場合: resume() → continueSession() のコールバック内で、
//       親を所有するランタイムのブリッジへ配送する。
//    b. ない場合: 隔離ワークスペースならディレクトリを先に用意 → bridge.resumeSession() で復元 →
//       必要なら cwd を隔離ディレクトリへ移す（changeSessionCwd）→ 再配送。
// 3. 受理後は awaitRecoveredParentNotification() を待たずに（`void` で投げっぱなし）走らせ、
//    自動後続ターンが完了しなかった場合のみ警告を出す。
// 4. 失敗時（catch）は、復元した親を元の状態に戻す（プロンプト実行中/接続中なら detach のみ、
//    そうでなければ killSession）。閉じられた、または未使用の隔離ディレクトリは空なら破棄して再 throw。
async function deliverSentCompletion(
  bridge: AcpSessionBridge,
  boundWorkspace: string,
  parentSessionId: string,
  notification: BridgeBackgroundNotification,
  stopSignal: AbortSignal,
  isolatedWorkspace?: IsolatedWorkspace,
  standaloneService?: StandaloneSubSessionService,
): Promise<void> {
  const deadline = Date.now() + RECOVERED_PARENT_NOTIFICATION_TIMEOUT_MS;
  const initialDelivery = await awaitSentCompletionAcceptance(
    bridge,
    parentSessionId,
    notification,
    stopSignal,
    deadline,
  );
  if (initialDelivery === 'accepted') return;

  if (standaloneService) {
    await standaloneService.resume(parentSessionId);
    let ownerBridge: AcpSessionBridge | undefined;
    let ownerSessionId = '';
    let lastEventId = 0;
    let eventEpoch = '';
    const recoveredDelivery = await standaloneService.continueSession(
      parentSessionId,
      async (runtime, canonicalSessionId) => {
        ownerBridge = runtime.bridge;
        ownerSessionId = canonicalSessionId;
        lastEventId = runtime.bridge.getSessionLastEventId(canonicalSessionId);
        eventEpoch = runtime.bridge.getSessionEventEpoch(canonicalSessionId);
        return awaitSentCompletionAcceptance(
          runtime.bridge,
          canonicalSessionId,
          notification,
          stopSignal,
          deadline,
        );
      },
    );
    if (recoveredDelivery === 'missing' || !ownerBridge || !ownerSessionId) {
      throw new SessionNotFoundError(parentSessionId);
    }
    void awaitRecoveredParentNotification(
      ownerBridge,
      ownerSessionId,
      notification,
      lastEventId,
      eventEpoch,
      stopSignal,
    ).then(
      (continuationCompleted) => {
        if (!continuationCompleted && !stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `did not reach an end-turn boundary; leaving recovery attachment for ` +
              `the idle reaper`,
          );
        }
      },
      (error) => {
        if (!stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `could not be observed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    );
    return;
  }

  let restoredParent: BridgeSession | undefined;
  // Materialize before restore so the first synchronous operation after the
  // bridge registers the parent can reserve its prompt queue for relocation.
  // That keeps a concurrently arriving prompt behind the cwd change.
  //
  // 日本語
  // 復元より前にディレクトリを実体化しておく。こうすると、ブリッジが親を登録した直後の
  // 最初の同期処理で、ディレクトリ移動（relocation）のためにプロンプトキューを予約できる。
  // その結果、同時に到着したプロンプトは cwd 変更の後ろに並ぶ（移動前の cwd で実行されない）。
  const isolatedCwd = isolatedWorkspace
    ? await isolatedWorkspace.materializeDirectory(parentSessionId)
    : undefined;
  let materializedDirectoryUnused = isolatedCwd !== undefined;
  try {
    restoredParent = await bridge.resumeSession({
      sessionId: parentSessionId,
      workspaceCwd: boundWorkspace,
    });
    if (isolatedCwd !== undefined) {
      if (
        restoredParent.hasActivePrompt === true &&
        restoredParent.currentCwd !== isolatedCwd
      ) {
        throw new Error(
          'Active restored parent is outside its isolated conversation directory.',
        );
      }
      if (restoredParent.hasActivePrompt === true) {
        materializedDirectoryUnused = false;
      }
      if (restoredParent.hasActivePrompt !== true) {
        // Once relocation begins, retain the directory if the bridge throws: a
        // caller-facing timeout does not cancel the queued cwd change.
        // 移動を開始したら、ブリッジが例外を投げてもディレクトリは残す。呼び出し側から見た
        // タイムアウトは、キューに積まれた cwd 変更を取り消さないため（後で使われ得る）。
        materializedDirectoryUnused = false;
        const changed = await bridge.changeSessionCwd(parentSessionId, {
          path: isolatedCwd,
          allowedRoots: [boundWorkspace],
          managedRelocation: 'live-conversation',
        });
        if (changed.newCwd !== isolatedCwd) {
          materializedDirectoryUnused = true;
          throw new Error(
            'Restored parent workspace directory relocation was rejected.',
          );
        }
        restoredParent.currentCwd = changed.newCwd;
      }
    }
    const lastEventId = bridge.getSessionLastEventId(parentSessionId);
    const eventEpoch = bridge.getSessionEventEpoch(parentSessionId);
    const recoveredDelivery = await awaitSentCompletionAcceptance(
      bridge,
      parentSessionId,
      notification,
      stopSignal,
      deadline,
    );
    if (recoveredDelivery === 'missing') {
      throw new SessionNotFoundError(parentSessionId);
    }

    // Keep the recovery registration until the ordinary idle reaper removes it.
    // `background_notification_turn_complete` is emitted just before the child
    // finishes its notification-drain cleanup, and another worker completion may
    // already be queued behind it. An immediate detach can therefore close the
    // only restored parent underneath either operation. The bridge reaper ignores
    // stale client registrations and provides the bounded cleanup path here.
    //
    // 日本語
    // 復元用の登録（クライアント接続）は、通常のアイドルリーパーが削除するまで残しておく。
    // `background_notification_turn_complete` は、子が通知キュー排出の後片付けを終える直前に
    // 送られ、さらに別のワーカー完了通知が後ろに並んでいる可能性もある。そのため即座に
    // detach すると、どちらかの処理の最中に唯一の復元済み親を閉じてしまうおそれがある。
    // ブリッジのリーパーは古いクライアント登録を無視するので、ここでの有限時間の後始末経路になる。
    void awaitRecoveredParentNotification(
      bridge,
      parentSessionId,
      notification,
      lastEventId,
      eventEpoch,
      stopSignal,
    ).then(
      (continuationCompleted) => {
        if (!continuationCompleted && !stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `did not reach an end-turn boundary; leaving recovery attachment for ` +
              `the idle reaper`,
          );
        }
      },
      (error) => {
        if (!stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `could not be observed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    );
  } catch (error) {
    let recoveredParentClosed = false;
    if (restoredParent !== undefined) {
      try {
        if (restoredParent.hasActivePrompt === true) {
          if (restoredParent.clientId) {
            await bridge.detachClient(
              restoredParent.sessionId,
              restoredParent.clientId,
            );
          }
        } else if (restoredParent.attached) {
          if (restoredParent.clientId) {
            await bridge.detachClient(
              restoredParent.sessionId,
              restoredParent.clientId,
            );
          }
        } else {
          recoveredParentClosed = await bridge.killSession(
            restoredParent.sessionId,
            { requireZeroAttaches: true },
          );
        }
      } catch {
        recoveredParentClosed = false;
      }
    }
    if (
      isolatedWorkspace &&
      isolatedCwd !== undefined &&
      (recoveredParentClosed || materializedDirectoryUnused)
    ) {
      await isolatedWorkspace
        .discardEmptyDirectory(parentSessionId)
        .catch(() => {});
    }
    throw error;
  }
}

/** Accumulate the sub-session's first-turn text from its event stream, stopping
 * at `turn_complete`/`turn_error` for `promptId` (or a wall-clock timeout, or
 * an external shutdown signal from `stop()`).
 * （サブセッションのイベントストリームから最初のターンのテキストを蓄積する。`promptId` に対応する
 * `turn_complete`/`turn_error`、実時間タイムアウト、または `stop()` からの外部停止シグナルで終了する。）
 *
 * 【補足】戻り値 stopReason の取り得る値: ACP の stopReason（'end_turn' 等）、'blocked'（プロンプトが
 * ブロックされた）、'error'（turn_error）、'shutdown'（stop() による停止）、'timeout'（時間切れ）、
 * 'incomplete'（ターン完了前にストリームが閉じた）。
 * 権限確認（permission_request）待ちの間はタイマーを一時停止し、残り時間を保存して解決後に再開する
 * （人が承認するまでの時間をタイムアウトに数えないため）。sent モードの drain でもこの関数が使われる。 */
async function awaitFirstTurn(
  bridge: AcpSessionBridge,
  sessionId: string,
  promptId: string,
  lastEventId: number,
  timeoutMs: number,
  stopSignal?: AbortSignal,
  options?: {
    /** Count only chunks stamped with this prompt's ID. （このプロンプトの ID が付いたチャンクだけを数える） */
    requirePromptId?: boolean;
    onTimeout?: () => void;
    /** Called when the session starts or stops waiting on a permission. （セッションが権限確認待ちに入った／抜けたときに呼ばれる） */
    onWaitingChange?: (waiting: boolean) => void;
    // 【補足】購読開始時点で既に保留中の権限リクエスト ID（あればタイマーを止めた状態で開始する）。
    pendingPermissionIds?: readonly string[];
  },
): Promise<{ result: string; stopReason: string }> {
  const ac = new AbortController();
  // `ac.signal.aborted` cannot report whether the deadline passed: the `finally`
  // below aborts unconditionally to tear the subscription down, so by the time
  // the stopReason is computed the signal is always aborted. Record the timer
  // firing separately, or a stream that closes early (bridge teardown, WS drop)
  // is misreported as a 5-minute wall-clock timeout.
  //
  // 日本語
  // `ac.signal.aborted` では期限切れかどうかを判別できない。下の `finally` が購読を
  // 片付けるため無条件に abort するので、stopReason を計算する時点では常に aborted になっている。
  // タイマー発火を別途記録しておかないと、早期に閉じたストリーム（ブリッジ破棄、WebSocket 切断）が
  // 5 分の実時間タイムアウトと誤報告される。
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = timeoutMs;
  let startedAt = 0;
  const armTimeout = () => {
    startedAt = Date.now();
    timer = setTimeout(() => {
      timedOut = true;
      options?.onTimeout?.();
      ac.abort();
    }, remaining);
    timer.unref();
  };
  // Compose: the subscription ends on timeout OR daemon shutdown, whichever
  // fires first. Without this, stop() cannot interrupt a first-turn await and
  // shutdown hangs for up to timeoutMs (5 min default).
  //
  // 日本語
  // シグナルを合成する: 購読はタイムアウトかデーモン停止のどちらか早い方で終わる。
  // これが無いと stop() が first-turn の待機を中断できず、終了処理が最大 timeoutMs（既定 5 分）
  // ハングする。
  const composed = stopSignal
    ? AbortSignal.any([ac.signal, stopSignal])
    : ac.signal;

  let acc = '';
  let truncated = false;
  let stopReason: string | undefined;

  const appendChunk = (text: string): void => {
    if (truncated) return;
    if (acc.length + text.length > MAX_RESULT_CHARS) {
      // Surrogate-pair-safe: if the cut lands on a high surrogate, back up
      // one code unit so we don't emit a lone leading surrogate.
      // サロゲートペア対策: 切る位置が上位サロゲートに当たったら 1 コード単位戻し、
      // 片割れの上位サロゲートだけを出力しないようにする。
      let cut = Math.max(0, MAX_RESULT_CHARS - acc.length);
      if (cut > 0) {
        const code = text.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      }
      acc += text.slice(0, cut);
      truncated = true;
    } else {
      acc += text;
    }
  };

  // 【補足】保留中の権限リクエスト ID の集合。空→非空でタイマー停止（残り時間を減算）、
  // 非空→空でタイマー再開。状態が変わったときだけ onWaitingChange を呼ぶ（送信タスク一覧の
  // waitingForInput 表示に使われる）。onWaitingChange が無い呼び出しでは追跡自体をしない。
  const pendingPermissions = new Set(options?.pendingPermissionIds);
  if (pendingPermissions.size > 0) options?.onWaitingChange?.(true);
  else armTimeout();
  const trackPermission = (requestId: unknown, pending: boolean): void => {
    if (!options?.onWaitingChange || typeof requestId !== 'string') return;
    const before = pendingPermissions.size > 0;
    if (pending) pendingPermissions.add(requestId);
    else pendingPermissions.delete(requestId);
    const after = pendingPermissions.size > 0;
    if (before === after) return;
    if (after) {
      clearTimeout(timer);
      remaining = Math.max(0, remaining - (Date.now() - startedAt));
    } else {
      armTimeout();
    }
    options.onWaitingChange(after);
  };

  // 【補足】`for await ... of` は非同期イテレーター（AsyncIterable）を 1 件ずつ await しながら回す構文。
  // subscribeEvents は lastEventId より後のイベントを流し続け、signal が abort されると終わる。
  // イベント種別ごとの処理:
  // - permission_request / permission_resolved 系 → 権限待ち状態の追跡
  // - session_update の agent_message_chunk → 本文テキストとして蓄積（このプロンプトのものに限り、
  //   バックグラウンド通知由来のチャンクは除外して、別ターンの出力が混ざらないようにする）
  // - turn_complete / turn_error（promptId 一致）→ stopReason を確定してループを抜ける
  try {
    for await (const e of bridge.subscribeEvents(sessionId, {
      lastEventId,
      signal: composed,
    })) {
      if (e.type === 'permission_request') {
        trackPermission((e.data as { requestId?: unknown })?.requestId, true);
      } else if (
        e.type === 'permission_resolved' ||
        e.type === 'permission_already_resolved'
      ) {
        trackPermission((e.data as { requestId?: unknown })?.requestId, false);
      } else if (e.type === 'session_update') {
        const d = e.data as {
          update?: {
            sessionUpdate?: string;
            content?: { text?: string };
            _meta?: { source?: string };
          };
        };
        if (
          d?.update?.sessionUpdate === 'agent_message_chunk' &&
          typeof d.update.content?.text === 'string' &&
          (e.promptId === promptId ||
            (!options?.requirePromptId && e.promptId === undefined)) &&
          d.update._meta?.source !== 'background_task_completed' &&
          d.update._meta?.source !== 'background_notification' &&
          d.update._meta?.source !== 'background_notification_turn_started'
        ) {
          appendChunk(d.update.content.text);
        }
      } else if (e.type === 'turn_complete') {
        const d = e.data as {
          promptId?: string;
          stopReason?: string;
          promptBlocked?: boolean;
        };
        if (d?.promptId === promptId) {
          stopReason =
            d.promptBlocked === true ? 'blocked' : (d.stopReason ?? 'end_turn');
          break;
        }
      } else if (e.type === 'turn_error') {
        const d = e.data as { promptId?: string; message?: string };
        if (d?.promptId === promptId) {
          stopReason = 'error';
          if (d.message && !truncated) {
            const suffix = `${acc ? '\n' : ''}[turn error] ${d.message}`;
            if (acc.length + suffix.length <= MAX_RESULT_CHARS) {
              acc += suffix;
            } else {
              truncated = true;
            }
          }
          break;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    ac.abort(); // tear down the subscription on any exit （どの経路で抜けても購読を破棄する）
  }

  if (stopReason === undefined) {
    // Distinguish shutdown (stop() called) from timeout from bus-closure so the
    // caller can tell the difference between "daemon is going away", "the
    // sub-session turn didn't finish in time", and "the event stream ended
    // before the turn did".
    //
    // 日本語
    // 停止（stop() 呼び出し）・タイムアウト・イベントバスの終了を区別し、呼び出し側が
    // 「デーモンが終了しようとしている」「サブセッションのターンが時間内に終わらなかった」
    // 「ターンより先にイベントストリームが終わった」を見分けられるようにする。
    stopReason = stopSignal?.aborted
      ? 'shutdown'
      : timedOut
        ? 'timeout'
        : 'incomplete';
  }
  if (truncated) acc += '\n[…output truncated]';
  return { result: acc, stopReason };
}

// 【補足】ワークスペース 1 つ分のサブセッションランチャーを生成するファクトリ関数（このファイルの中心）。
// クラスではなくクロージャ（関数内のローカル変数を内側の関数が捕捉する仕組み）で状態を持つ。
// Java でいえば private フィールド（inflight, spawnedSessionIds, stopAc など）を持つ匿名クラスを返すイメージ。
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（ワークスペースランタイム生成時）。
// 返り値のメソッド launch / launchForRemoteCaller / launchForPerson はいずれも内部の run() に合流する。
// `const { a, b = false } = opts;` は分割代入（destructuring）で、`= false` は未指定時の既定値。
export function createSubSessionLauncher(
  opts: CreateSubSessionLauncherOptions,
): SubSessionLauncher {
  const {
    getBridge,
    getArchiveCoordinator,
    getStandaloneSessionService,
    boundWorkspace,
    runtimeBaseDir,
    notifySentCompletion = false,
    isolatedWorkspace,
    resolveWorkspace,
    isTrusted,
    getWorktreeRoot,
  } = opts;
  const firstTurnTimeoutMs = opts.firstTurnTimeoutMs ?? FIRST_TURN_TIMEOUT_MS;
  const sentModeDispatchTimeoutMs =
    opts.sentModeDispatchTimeoutMs ?? SENT_MODE_DISPATCH_TIMEOUT_MS;
  const sentModeDrainTimeoutMs =
    opts.sentModeDrainTimeoutMs ?? SENT_MODE_DRAIN_TIMEOUT_MS;
  const maxConcurrentPerCaller =
    opts.maxConcurrentPerCaller ?? MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER;
  // Clamped to the tracked-id set size so the in-flight population can never
  // exceed it. This bounds concurrency, not the depth-1 gate: ids leave
  // `spawnedSessionIds` only by FIFO eviction past that cap (finished ids are
  // never removed), so once cumulative spawns pass it a still-alive id can
  // still be evicted and the gate degrades to best-effort.
  //
  // 日本語
  // 追跡 ID 集合のサイズで頭打ちにし、実行中の数がそれを超えないようにする。これが制限するのは
  // 同時実行数であって、深さ 1 ゲートではない。`spawnedSessionIds` から ID が消えるのは上限を
  // 超えたときの FIFO 追い出しだけ（終了した ID は削除されない）なので、累計生成数が上限を
  // 超えると、まだ生きている ID が追い出されることもあり、ゲートはベストエフォートに劣化する。
  const maxConcurrentTotal = Math.min(
    opts.maxConcurrentTotal ?? MAX_CONCURRENT_SUB_SESSIONS_TOTAL,
    MAX_TRACKED_SPAWNED_SESSIONS,
  );
  // 【補足】呼び出し元セッション ID → 実行中サブセッション数。
  const inflight = new Map<string, number>();
  // Ids of the sub-sessions this launcher spawned — the depth-1 gate reads it.
  // Insertion-ordered and evicted FIFO past the cap so a long-lived daemon
  // can't accumulate ids forever; an evicted id belongs to a sub-session old
  // enough to have been idle-reaped long ago.
  //
  // 日本語
  // このランチャーが生成したサブセッションの ID（深さ 1 ゲートが参照する）。
  // JS の Set は挿入順を保つので、上限を超えたら古い順（FIFO）に追い出し、長時間動く
  // デーモンで ID が無限に溜まらないようにする。追い出される ID は、とうにアイドル回収
  // されているほど古いサブセッションのもの。
  const spawnedSessionIds = new Set<string>();
  // Shared AbortController — stop() aborts it, tearing down every active
  // subscription (first-turn awaits AND sent-mode background drains). This
  // prevents shutdown from waiting up to 5 min per in-flight session.
  //
  // 日本語
  // 共有の AbortController。stop() がこれを abort し、すべての購読（first-turn の待機と
  // sent モードのバックグラウンド drain の両方）を破棄する。これにより、終了処理が
  // 実行中セッションごとに最大 5 分待たされることを防ぐ。
  const stopAc = new AbortController();

  // Sum of `inflight`, tracked separately so the workspace-wide cap holds even
  // when a caller opens a fresh bucket per launch.
  // `inflight` の合計。呼び出し元が起動ごとに新しいバケットを開いても
  // ワークスペース全体の上限が効くように、別途数えている。
  let inflightTotal = 0;
  // 【補足】このワークスペースのセッションが別ワークスペースへ委譲した sent 起動のうち、
  // 完了通知がまだ戻ってきていないものの数（launchAs() で増減し、maxConcurrentTotal で頭打ち）。
  let outstandingRemoteCompletions = 0;

  // 【補足】同時実行枠を 1 つ返却する（呼び出し元ごとの数と合計の両方を減らす）。
  const release = (key: string): void => {
    const n = (inflight.get(key) ?? 1) - 1;
    if (n <= 0) inflight.delete(key);
    else inflight.set(key, n);
    inflightTotal = Math.max(0, inflightTotal - 1);
  };

  // 【補足】生成したサブセッション ID を記録する。`values().next().value` は Set の先頭（最古）要素。
  const rememberSpawned = (sessionId: string): void => {
    spawnedSessionIds.add(sessionId);
    while (spawnedSessionIds.size > MAX_TRACKED_SPAWNED_SESSIONS) {
      const oldest = spawnedSessionIds.values().next().value;
      if (oldest === undefined) break;
      spawnedSessionIds.delete(oldest);
    }
  };

  // 【補足】起動途中で失敗したサブセッションを巻き戻す（ロールバック）。
  // 1. named（run() 内の `named`: ワークスペースを明示指定した起動＝リモート委譲など）で、
  //    他のクライアントも接続中なら何もしない（他人が使っているものを閉じない）。
  // 2. closeSession を watchdog タイマーと Promise.race で競わせ、ハングしても先へ進めるようにする。
  //    （named なら closeIfUnheld、そうでなければ agentCloseTimeoutMs を付けて closeSession する）
  // 3. named でない起動で閉じられなかった場合は killSession（接続ゼロのときのみ）で強制終了。
  // 4. removeUnusedTranscript 指定時は、セッションが閉じていればトランスクリプトファイルも削除する。
  //    named の場合はアーカイブコーディネーターの排他制御下で、信頼状態・登録状態を再確認しながら消す。
  // エラーはすべてデバッグログに記録して握りつぶす（ロールバック失敗で元のエラーを隠さないため）。
  const rollbackChildSession = async (
    bridge: AcpSessionBridge,
    sessionId: string,
    opts: { removeUnusedTranscript: boolean; named: boolean },
  ): Promise<void> => {
    const isMissing = (error: unknown) =>
      error instanceof SessionNotFoundError &&
      error.code === 'session_not_found';
    const childIsClosed = () => {
      try {
        bridge.getSessionSummary(sessionId);
        return false;
      } catch (error) {
        return isMissing(error);
      }
    };
    let sessionClosed = false;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The launcher itself has one registration. Keep an attached child's
      // session open for any other client that joined through the catalog.
      // ランチャー自身が 1 つ登録（接続）を持っている。カタログ経由で参加した他の
      // クライアントがいれば、そのために接続済みの子セッションは開いたままにする。
      if (opts.named && bridge.getSessionSummary(sessionId).clientCount > 1)
        return;
      await Promise.race([
        bridge.closeSession(sessionId, undefined, {
          reason: 'sub_session_rollback',
          ...(opts.named
            ? { closeIfUnheld: true }
            : { agentCloseTimeoutMs: ACTIVE_WORK_CLOSE_TIMEOUT_MS }),
        }),
        new Promise<never>((_, reject) => {
          closeTimer = setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out closing rolled-back sub-session ${sessionId}`,
                ),
              ),
            ACTIVE_WORK_CLOSE_TIMEOUT_MS + ROLLBACK_CLOSE_WATCHDOG_SLACK_MS,
          );
          closeTimer.unref();
        }),
      ]);
      sessionClosed = !opts.named;
    } catch (error) {
      sessionClosed = isMissing(error);
      log.debug('sub-session: closeSession threw', sessionId, error);
    } finally {
      clearTimeout(closeTimer);
    }
    if (!sessionClosed && !opts.named) {
      try {
        await bridge.killSession(sessionId, {
          requireZeroAttaches: true,
        });
      } catch (error) {
        log.debug('sub-session: killSession threw', sessionId, error);
      }
    }
    if (!sessionClosed && opts.removeUnusedTranscript) {
      sessionClosed = childIsClosed();
    }
    if (sessionClosed && opts.removeUnusedTranscript) {
      try {
        const removeTranscript = async () => {
          const worktreeRoot = await getWorktreeRoot?.();
          const service = new SessionService(boundWorkspace, {
            ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
          });
          if (!opts.named) return service.removeSession(sessionId);
          const coordinator = getArchiveCoordinator?.();
          if (!coordinator) return false;
          const canRemove = () =>
            isTrusted?.(bridge) === true &&
            !bridge.hasSessionOrPendingRegistration(sessionId);
          return coordinator.runExclusiveMany([sessionId], async () => {
            if (!canRemove()) return false;
            return service.removeUnusedSubSession(sessionId, () => {
              if (!canRemove()) {
                throw new Error(
                  'The sub-session or its runtime changed during rollback.',
                );
              }
            });
          });
        };
        const transcriptRemoved = runtimeBaseDir
          ? await Storage.runWithResolvedRuntimeBaseDir(
              runtimeBaseDir,
              removeTranscript,
            )
          : await removeTranscript();
        if (transcriptRemoved) bridge.markSessionCatalogChanged();
      } catch (error) {
        log.debug('sub-session: transcript cleanup failed', sessionId, error);
      }
    }
  };

  /**
   * Restore an existing session in this workspace, so a follow-up prompt can
   * be queued on it. Any session but the caller itself can be named; its
   * metadata comes from the live entry or, for one that was reaped, from its
   * transcript, and the session keeps its own lineage.
   *
   * 日本語
   * このワークスペースの既存セッションを復元し、後続（follow-up）プロンプトを積めるようにする。
   * 呼び出し元自身以外ならどのセッションでも指定できる。メタデータは稼働中のエントリから、
   * 回収済みのものはトランスクリプトから取得し、セッションは自身の系譜（親子関係）を保つ。
   *
   * 【補足】git worktree で動いているセッションの場合は、worktree の状態ファイル（sidecar）を検査する:
   * - sidecar の識別情報（dev:ino:ctime）を記録し、途中で作り直されていないかを後で再確認する。
   * - 稼働中でないセッションが有効な worktree を持つ場合や sidecar が不正な場合は拒否
   *   （先に宛先セッションを開くよう求める）。
   * - assertWorktreeReady() は、実行時の cwd が worktree ディレクトリ内にあるかを realpath で確認する
   *   関数で、プロンプト送出の直前にも呼べるよう戻り値として返す。
   */
  const resumeExistingSession = async (
    bridge: AcpSessionBridge,
    sessionId: string,
    callerSessionId: string,
    byPerson: boolean,
  ): Promise<{
    session: BridgeSession;
    assertWorktreeReady(sessionId: string): void;
  }> => {
    if (sessionId === normalizeSessionIdForLookup(callerSessionId)) {
      throw new Error('A session cannot send a message to itself.');
    }
    const worktreeRoot = await getWorktreeRoot?.();
    const service = new SessionService(boundWorkspace, {
      runtimeBaseDir,
      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    });
    const storedId = await resolveSessionIdForRestore(service, sessionId);
    let metadata:
      | { parentSessionId?: string; sourceType?: string; sourceId?: string }
      | undefined;
    let isLive = false;
    try {
      const live = bridge.getSessionSummary(sessionId);
      isLive = true;
      metadata = {
        ...(live.parentSessionId !== undefined
          ? { parentSessionId: live.parentSessionId }
          : {}),
        ...(live.sourceType !== undefined
          ? { sourceType: live.sourceType }
          : {}),
        ...(live.sourceId !== undefined ? { sourceId: live.sourceId } : {}),
      };
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
      if (storedId !== undefined) {
        metadata = await service.readCreationMetadataIfReadable(
          storedId,
          'active',
        );
      }
    }
    if (!metadata) {
      throw new Error(
        `No active session ${sessionId} in ${boundWorkspace}.` +
          (byPerson
            ? ''
            : ' If it lives in another workspace, also pass that `workspace`.'),
      );
    }
    // A preceding turn can create or replace the sidecar without updating
    // the bridge. Recheck its identity at the guarded write.
    // 直前のターンが、ブリッジを更新せずに sidecar を作成・置換することがある。
    // ガード付きの書き込み時点で、その同一性を再確認する。
    const sidecarVersion = (sidecarPath: string) => {
      const stat = lstatSync(sidecarPath, {
        bigint: true,
        throwIfNoEntry: false,
      });
      return stat && `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
    };
    const sidecars = [...new Set([sessionId, storedId ?? sessionId])].map(
      (id) => {
        const path = service.getWorktreeSessionPath(id);
        return { path, version: sidecarVersion(path) };
      },
    );
    const worktrees = await Promise.all(
      sidecars.map(({ path }) => readWorktreeSessionStrict(path)),
    );
    const sidecarsUnchanged = () =>
      sidecars.every(({ path, version }) => sidecarVersion(path) === version);
    if (
      !sidecarsUnchanged() ||
      worktrees.some(
        ({ state }) => state === 'invalid' || (!isLive && state === 'valid'),
      )
    ) {
      throw new Error(
        'Open the destination worktree session before sending a follow-up.',
      );
    }
    const persistedPaths = worktrees.flatMap((result) =>
      result.state === 'valid' ? [result.session.worktreePath] : [],
    );
    let checkedRoot: string | undefined;
    const assertWorktreeReady = (targetId: string) => {
      if (!sidecarsUnchanged()) {
        throw new Error(
          'The destination worktree changed. Retry the follow-up.',
        );
      }
      const { effectiveCwd, worktree } =
        bridge.getSessionExecutionSnapshot(targetId);
      const worktreePath = worktree?.path ?? persistedPaths[0] ?? checkedRoot;
      if (!worktreePath) return;
      let ready = false;
      try {
        const root = realpathSync.native(worktreePath);
        ready =
          (checkedRoot === undefined || checkedRoot === root) &&
          persistedPaths.every((path) => root === realpathSync.native(path)) &&
          isWithinRoot(realpathSync.native(effectiveCwd), root);
        if (ready) checkedRoot = root;
      } catch {
        // A path that cannot be resolved is not ready.
        // 解決できないパスは「準備未完了」とみなす。
      }
      if (!ready) {
        throw new Error(
          'The destination session has not restored its worktree directory. Open the destination session and retry the follow-up.',
        );
      }
    };
    // Recheck live targets after reading storage. If one closed in the
    // meantime, do not let the bridge fall back to restoring it cold.
    // ストレージを読んだ後に、稼働中だった宛先を再確認する。その間に閉じられていたら、
    // ブリッジがコールド（ディスクからの）復元にフォールバックしないようにする。
    if (isLive) assertWorktreeReady(sessionId);
    const session = await bridge.resumeSession({
      sessionId,
      workspaceCwd: boundWorkspace,
      ...metadata,
    });
    return { session, assertWorktreeReady };
  };

  // 【補足】すべての起動経路（launch / launchForRemoteCaller / launchForPerson）が合流する本体。
  // 大まかな流れ:
  // 1. 停止中・ブリッジ未準備なら拒否
  // 2. 呼び出し元の検証（ローカル: 深さ 1 ゲート・スタンドアロン判定 / リモート: assertCurrent）
  // 3. consensus 承認ポリシーとの両立チェック、承認モードの読み取り
  // 4. 同時実行上限（呼び出し元ごと・合計）のチェックと枠の確保
  // 5. 新規サブセッション生成、または既存セッションの復元（follow-up）
  // 6. プロンプト送出。first-turn なら結果を待って返し、sent なら sessionId を即返して
  //    バックグラウンドで drain・完了通知を行う
  // 引数 remote は別ワークスペースからの委譲時のみ、byPersonLocal は人の `/send` 時に true。
  const run = async (
    info: CreateSubSessionInfo,
    remote?: RemoteSubSessionCaller,
    assertLocalCurrent?: () => void,
    /** A person sent this from the caller's page (local launches). （人が呼び出し元の画面から送ったもの（ローカル起動の場合）） */
    byPersonLocal = false,
    localReport?: OutgoingReport,
  ): Promise<CreateSubSessionResult> => {
    // The caller's tool never saw a person's launch, so the daemon reports
    // its completion even for a new session in this workspace.
    // 人による起動は呼び出し元のツールを経由していないので、このワークスペース内の
    // 新規セッションであっても、デーモンが完了を報告する。
    const byPerson = byPersonLocal || remote?.byPerson === true;
    if (stopAc.signal.aborted) {
      throw new Error(
        'The daemon is shutting down; cannot create a sub-session.',
      );
    }
    const bridge = getBridge();
    if (!bridge) {
      throw new Error('Session bridge is not available.');
    }

    // `callerSessionId` is required and authenticated at the bridge
    // (`ownsSession`), so it can neither be forged nor omitted to sidestep the
    // depth gate (`assertMayDelegate`) or the per-caller cap below.
    //
    // 日本語
    // `callerSessionId` は必須で、ブリッジ側（`ownsSession`）で認証済みなので、偽造したり
    // 省略したりして深さゲート（`assertMayDelegate`）や下の呼び出し元ごと上限を回避することはできない。
    // 【補足】ただし MAX_CONCURRENT_SUB_SESSIONS_TOTAL の説明のとおり、認証できるのは「同じチャネルの
    // どれかのセッション」までなので、合計上限を別途設けている。
    let standalone = false;
    let standaloneService: StandaloneSubSessionService | undefined;
    if (remote) {
      // The caller lives in another workspace, and its launcher ran the
      // caller-side checks. Daemon-owned directories mean nothing there.
      // 呼び出し元は別ワークスペースにいて、呼び出し元側のチェックはそのランチャーが実施済み。
      // デーモン所有のディレクトリ（隔離ワークスペースなど）は向こうでは意味を持たない。
      if (isolatedWorkspace || getStandaloneSessionService) {
        throw new Error(
          'This workspace cannot run sub-sessions for another workspace.',
        );
      }
      remote.assertCurrent();
    } else {
      const caller = bridge.getSessionSummary(info.callerSessionId);
      standalone = isReservedStandaloneSessionSourceType(caller.sourceType);
      standaloneService = standalone
        ? getStandaloneSessionService?.()
        : undefined;
      if (standalone && !standaloneService) {
        throw new Error('Standalone session service is unavailable.');
      }
      // The depth gate stops a model delegating without end; a person's send
      // does not recurse.
      // 深さゲートは、モデルが際限なく委譲を繰り返すのを止める。人による送信は再帰しないので対象外。
      if (!byPerson) {
        assertMayDelegate(info.callerSessionId, caller.parentSessionId);
      }
      if (info.sessionId !== undefined && (standalone || isolatedWorkspace)) {
        throw new Error('This session cannot follow up a sub-session.');
      }
    }
    const followUpSessionId =
      info.sessionId === undefined
        ? undefined
        : normalizeSessionIdForLookup(info.sessionId);
    const reusing = followUpSessionId !== undefined;
    if ((byPerson || reusing) && bridge.permissionPolicy === 'consensus') {
      // The target starts before the side panel is attached, too late to
      // join the approval's fixed voter set. A follow-up also registers a
      // daemon-only client that can raise the quorum without casting a vote.
      //
      // 日本語
      // 宛先はサイドパネルが接続される前に開始するため、承認の（固定された）投票者集合に
      // 加わるには遅すぎる。また follow-up はデーモン専用のクライアントを登録するので、
      // 投票しないのに定足数（quorum）だけを引き上げてしまう。
      // 【補足】consensus = 接続中の全クライアントの合意で権限を承認する方式。上記の理由で両立できないため拒否する。
      throw new Error(
        byPerson
          ? 'This workspace uses consensus approvals and does not support /send. Open or start the destination session and send the message there.'
          : 'This workspace uses consensus approvals and does not support tool follow-ups. Open the destination session and send the message there.',
      );
    }
    // 【補足】送信タスク一覧（listOutgoing）へ記録するかどうか。sent モードで、かつ完了を報告し返す
    // ケース（Live、リモート、follow-up、人の送信）のときだけ記録する。
    const report =
      info.completion === 'sent' &&
      (notifySentCompletion || remote || reusing || byPerson)
        ? (remote?.report ?? localReport)
        : undefined;
    // 【補足】localToolFollowUp: 同じワークスペース内で、モデルのツール呼び出しが既存セッションへ追送するケース。
    // reportsLocalCompletion: ローカル起動で sent モードかつ follow-up または人の送信 → 完了を呼び出し元へ報告する。
    // どちらの場合も呼び出し元の承認モード（と通知受け取り可否）を事前に読んでおく。
    const localToolFollowUp = reusing && !byPerson && !remote;
    const reportsLocalCompletion =
      (reusing || byPerson) && !remote && info.completion === 'sent';
    const localCallerApproval =
      localToolFollowUp || reportsLocalCompletion
        ? await readApprovalMode(bridge, info.callerSessionId)
        : undefined;
    if (
      reportsLocalCompletion &&
      !localCallerApproval?.canAcceptBackgroundNotifications
    ) {
      // The completion comes back as a background turn, which the caller
      // can only take while it records its chat.
      // 完了はバックグラウンドターンとして戻ってくるが、呼び出し元がそれを受け取れるのは
      // チャットを記録（chat recording）している間だけ。
      throw new Error(
        'A sub-session that reports back needs chat recording in the ' +
          'caller. Use first-turn to wait for the result.',
      );
    }

    // Per-caller concurrency key. Always a real, bridge-authenticated session
    // id: an anonymous fallback (a per-launch UUID) would give every call its
    // own bucket, which is the same as having no cap at all.
    // 呼び出し元ごとの同時実行キー。常にブリッジで認証済みの実在セッション ID を使う。
    // 匿名のフォールバック（起動ごとの UUID）にすると呼び出しごとに別バケットになり、
    // 上限が無いのと同じになってしまう。
    const key = info.callerSessionId;
    const current = inflight.get(key) ?? 0;
    if (current >= maxConcurrentPerCaller) {
      throw new Error(
        `Too many concurrent sub-sessions for this session ` +
          `(cap ${maxConcurrentPerCaller}); wait for one to finish.`,
      );
    }
    // Forge-proof backstop: the per-caller cap above trusts `callerSessionId`,
    // this one does not. See MAX_CONCURRENT_SUB_SESSIONS_TOTAL.
    // 偽装に強い最後の砦: 上の呼び出し元ごと上限は `callerSessionId` を信用するが、
    // こちらは信用しない。MAX_CONCURRENT_SUB_SESSIONS_TOTAL を参照。
    if (inflightTotal >= maxConcurrentTotal) {
      throw new Error(
        `Too many concurrent sub-sessions in this workspace ` +
          `(cap ${maxConcurrentTotal}); wait for one to finish.`,
      );
    }
    const releaseOutgoing = report?.reserve();
    inflight.set(key, current + 1);
    inflightTotal += 1;
    // Per-acquire idempotent release: prevents double-free when an error
    // propagates through both the inner finally (first-turn path) and the
    // outer catch. Without this, each failure loosens the cap by one slot;
    // repeated failures drive the counter below the real in-flight count
    // and over-admit concurrent sub-sessions past the documented cap.
    //
    // 日本語
    // 確保 1 回ごとに冪等な解放。エラーが内側の finally（first-turn 経路）と外側の catch の
    // 両方を通っても二重解放しないようにする。これが無いと失敗のたびに上限が 1 枠ずつ緩み、
    // 失敗が重なるとカウンターが実際の実行数を下回り、規定の上限を超えて受け入れてしまう。
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      release(key);
      releaseOutgoing?.();
    };
    // Set after a successful spawnOrAttach; if a later step fails the launch
    // we roll this session back so it isn't orphaned (the slot was consumed and
    // the prompt may have been dispatched, but launch() reports failure).
    // spawnOrAttach 成功後に設定する。後続の手順で起動が失敗したら、このセッションを
    // ロールバックして孤児にしない（枠は消費され、プロンプトも送出済みかもしれないが、
    // launch() は失敗を報告するため）。
    let spawnedSession: BridgeSession | undefined;
    // A follow-up attaches a client to the session it resumes; it is released
    // once this launch is done with the session, so follow-ups do not pile up
    // attachments. Releasing the last one closes the session only once it has
    // nothing left to run, as any client's goodbye would.
    //
    // 日本語
    // follow-up は復元したセッションにクライアントを接続する。この起動がセッションを使い終えたら
    // 解放し、follow-up のたびに接続が積み上がらないようにする。最後の 1 つを解放すると、
    // 他のクライアントが切断した場合と同様に、実行すべきものが無くなった時点でセッションが閉じる。
    let reusedClient: { sessionId: string; clientId: string } | undefined;
    const releaseReusedClient = (): void => {
      const client = reusedClient;
      reusedClient = undefined;
      if (client === undefined) return;
      void bridge
        .detachClient(client.sessionId, client.clientId)
        .catch((error: unknown) => {
          log.debug(
            'sub-session: follow-up detach failed',
            client.sessionId,
            error,
          );
        });
    };
    // 【補足】プロンプトの進行状態フラグ: admitted（保留キューに受理）→ writeStarted（ACP 子プロセスへの
    // 書き込み開始＝子に届いた可能性がある）→ dispatched（書き込み完了＝送出済み）の順に立つ
    // （packages/acp-bridge/src/bridgeTypes.ts の onPromptWriteStarted / onPromptDispatched の説明を参照）。
    // 失敗時のメッセージやロールバック可否の判断に使う。
    let promptAdmitted = false;
    let promptDispatched = false;
    let promptWriteStarted = false;
    let queuedTurn: ReturnType<AcpSessionBridge['sendPrompt']> | undefined;
    let onPromptDispatched: (() => void) | undefined;
    // 【補足】named: ワークスペースを明示指定した起動（リモート委譲、または assertLocalCurrent 付きの
    // ローカル起動）。この場合は送出直前にワークスペースの有効性を再確認する「ガード付き」起動になる。
    const named = remote !== undefined || assertLocalCurrent !== undefined;
    const guardedSent = info.completion === 'sent' && named;
    const followUpDispatchAbort =
      reusing && info.completion === 'sent' ? new AbortController() : undefined;
    // A new session dispatches at once, so a guarded `sent` launch waits for
    // that. A follow-up may sit behind a running turn for as long as that
    // turn takes; it returns once queued, and a prompt the guards refuse when
    // its turn comes is reported as a failed completion.
    //
    // 日本語
    // 新規セッションは即座に送出されるので、ガード付きの `sent` 起動はそれを待つ。
    // follow-up は実行中のターンの後ろで、そのターンが終わるまで待たされ得るため、
    // キューに積まれた時点で返す。順番が来たときにガードが拒否したプロンプトは、
    // 失敗した完了として報告される。
    // 【補足】dispatch は「送出された」ことを知らせる Promise。resolve 関数を外へ取り出して
    // （onPromptDispatched）、sendPrompt のコールバックから解決する Deferred パターン。
    const dispatch =
      guardedSent && !reusing
        ? new Promise<void>((resolve) => {
            onPromptDispatched = () => {
              promptDispatched = true;
              resolve();
            };
          })
        : undefined;
    const dispatchAbort = dispatch ? new AbortController() : undefined;
    const dispatchSignal = dispatchAbort
      ? AbortSignal.any([stopAc.signal, dispatchAbort.signal])
      : undefined;

    // 【補足】`let x!: T` の `!` は確定代入アサーション（definite assignment assertion）。
    // 「後で必ず代入されるので未初期化エラーにしないでほしい」とコンパイラに伝える。
    // promptId はこのプロンプトを識別する UUID で、イベントストリーム上のチャンクや turn_complete の対応付けに使う。
    const promptId = randomUUID();
    let lastEventId!: number;
    let pendingPermissionIds: readonly string[] | undefined;
    let turn!: ReturnType<AcpSessionBridge['sendPrompt']>;
    let promptAdmission: Promise<void> | undefined;
    // 【補足】セッションの用意（新規生成 / スタンドアロン子生成 / 既存復元）からプロンプトのキュー投入までを行う。
    // follow-up の場合はアーカイブとの競合を避けるため、後でアーカイブコーディネーターの共有ロック下で呼ばれる。
    const prepareAndQueue = async (): Promise<BridgeSession> => {
      let sub: BridgeSession;
      let assertWorktreeReady: (() => void) | undefined;
      if (followUpSessionId !== undefined) {
        const resumed = await resumeExistingSession(
          bridge,
          followUpSessionId,
          info.callerSessionId,
          byPerson,
        );
        sub = resumed.session;
        assertWorktreeReady = () => resumed.assertWorktreeReady(sub.sessionId);
        // The bridge keys the session by the id it resumed, which can differ
        // in spelling from the one the caller passed.
        // ブリッジは復元に使った ID でセッションを管理しており、それは呼び出し元が渡した ID と
        // 表記が異なる場合がある（そのため sub.sessionId の方を記録する）。
        if (sub.clientId !== undefined) {
          reusedClient = { sessionId: sub.sessionId, clientId: sub.clientId };
        }
      } else if (standalone) {
        // 【補足】スタンドアロン（会話ランタイム）の呼び出し元は、専用サービスで子セッションを作り、
        // 初回プロンプトも同時に投入する（lastEventId と turn もここで得る）。`!` は非 null アサーション。
        const created = await standaloneService!.createChildWithInitialPrompt(
          {
            sessionId: randomUUID(),
            parentSessionId: info.callerSessionId,
            promptId,
            ...(info.sourceType ? { sourceType: info.sourceType } : {}),
            ...(info.sourceId ? { sourceId: info.sourceId } : {}),
            ...(info.model ? { modelServiceId: info.model } : {}),
          },
          info.prompt,
        );
        sub = created.session;
        lastEventId = created.initialPrompt.lastEventId;
        turn = created.initialPrompt.turn;
      } else {
        sub = await bridge.spawnOrAttach({
          workspaceCwd: boundWorkspace,
          sessionScope: 'thread', // force a fresh top-level session, never attach （必ず新規のトップレベルセッションを作り、既存へは接続しない）
          // Record the caller as the sub-session's parent so the UI can link it
          // back. Persisted into the sub-session's transcript at spawn time.
          // 呼び出し元をサブセッションの親として記録し、UI から辿れるようにする。
          // 生成時にサブセッションのトランスクリプトへ永続化される。
          parentSessionId: info.callerSessionId,
          ...(info.sourceType ? { sourceType: info.sourceType } : {}),
          ...(info.sourceId ? { sourceId: info.sourceId } : {}),
          ...(info.model ? { modelServiceId: info.model } : {}),
        });
      }
      // A reused session is never rolled back: it is not this launch's to close.
      // 再利用したセッションは決してロールバックしない。閉じる権利はこの起動には無い。
      if (!reusing) spawnedSession = sub;
      const sessionId = sub.sessionId;
      // Fail closed only for scheduled-task runs; every other caller keeps
      // the bridge's best-effort contract (warn and stay on the agent's
      // default model rather than tearing down the spawned session).
      // 失敗時に安全側へ倒す（fail closed）のはスケジュールタスク実行の場合だけ。他の呼び出し元は
      // ブリッジのベストエフォート契約に従う（生成したセッションを壊すのではなく、警告して
      // エージェントの既定モデルのまま続行する）。
      if (
        !standalone &&
        isScheduledTaskRunSource(info) &&
        info.model &&
        sub.modelApplied === false
      ) {
        throw new Error(`sub-session model selection failed: ${info.model}`);
      }
      // 【補足】隔離ワークスペースでは、サブセッション専用ディレクトリを作って cwd をそこへ移す。
      // allowedRoots でワークスペース外へは移動できないよう制限している。
      if (isolatedWorkspace && !standalone) {
        const isolatedCwd =
          await isolatedWorkspace.materializeDirectory(sessionId);
        const changed = await bridge.changeSessionCwd(sessionId, {
          path: isolatedCwd,
          allowedRoots: [boundWorkspace],
          managedRelocation: 'live-conversation',
        });
        if (changed.newCwd !== isolatedCwd) {
          throw new Error(
            'Sub-session workspace directory relocation was rejected.',
          );
        }
      }
      if (!reusing) rememberSpawned(sessionId);
      let dispatchApproval:
        | {
            assertCanDispatch(): void;
            expectedApprovalMode: ApprovalMode;
            approvalModeBeforeStart?: ApprovalMode;
          }
        | undefined;
      // 【補足】承認モードの調整（リモート委譲 / ローカルのツール follow-up のときのみ）:
      // 1. 宛先セッションの現在モードを読む（報告されなければ使わずに失敗させる）
      // 2. 呼び出し元のモードと合成（delegatedApprovalMode）。人の送信なら宛先のモードのまま
      // 3. follow-up でモードが変わる必要があるなら拒否（既存セッションの設定は書き換えない）
      // 4. 新規セッションなら setSessionApprovalMode（persist: false = 永続化しない）で適用し、読み直して検証
      // 5. dispatchApproval.assertCanDispatch() に、送出直前に全ガードを再確認する処理をまとめる
      if (remote || localToolFollowUp) {
        let childApproval = await readApprovalMode(bridge, sessionId);
        const originalMode = childApproval.mode;
        if (originalMode === undefined) {
          throw new Error(
            'The sub-session did not report its approval mode; it was not used.',
          );
        }
        const callerMode = remote?.approvalMode ?? localCallerApproval?.mode;
        if (callerMode === undefined) {
          throw new Error(
            'The calling session did not report its approval mode.',
          );
        }
        remote?.assertCurrent();
        const mode = byPerson
          ? originalMode
          : delegatedApprovalMode(callerMode, originalMode);
        if (localToolFollowUp && mode !== originalMode) {
          throw new Error(
            `Follow-up requires a compatible approval mode. The target is in "${originalMode}", but the delegated mode is "${mode}".`,
          );
        }
        if (!reusing && mode !== originalMode) {
          const change = await bridge.setSessionApprovalMode(sessionId, mode, {
            persist: false,
          });
          if (change.mode !== mode) {
            throw new Error('The sub-session did not apply its approval mode.');
          }
          childApproval = await readApprovalMode(bridge, sessionId);
          if (childApproval.mode !== mode) {
            throw new Error(
              'The sub-session approval mode changed before dispatch.',
            );
          }
        }
        dispatchApproval = {
          assertCanDispatch() {
            assertLocalCurrent?.();
            remote?.assertCurrent();
            localCallerApproval?.assertCurrent();
            childApproval.assertCurrent();
          },
          expectedApprovalMode: mode,
          ...(reusing && mode !== originalMode
            ? { approvalModeBeforeStart: originalMode }
            : {}),
        };
        dispatchApproval.assertCanDispatch();
      }

      // 【補足】新規セッションには表示名を付ける（name 指定が無ければプロンプトから生成）。失敗しても致命的ではない。
      if (!reusing) {
        try {
          bridge.updateSessionMetadata(sessionId, {
            displayName: subSessionName(info.name ?? info.prompt),
            titleSource: 'auto',
          });
        } catch (err) {
          log.debug(
            'sub-session: updateSessionMetadata failed',
            sessionId,
            err,
          );
        }
      }

      if (!standalone) {
        assertLocalCurrent?.();
        assertWorktreeReady?.();
        if (remote && stopAc.signal.aborted) {
          throw new Error('The target workspace stopped before dispatch.');
        }
        // 【補足】送出前のイベント位置を記録しておき、後の購読（awaitFirstTurn）はここから読む。
        // これにより送出直後のイベントを取りこぼさない。
        lastEventId = bridge.getSessionLastEventId(sessionId);
        if (report) {
          pendingPermissionIds =
            bridge.getSessionPendingPermissionIds(sessionId);
        }
        let markPromptAdmitted!: () => void;
        promptAdmission = new Promise<void>((resolve) => {
          markPromptAdmitted = resolve;
        });
        const onPromptAdmitted = () => {
          promptAdmitted = true;
          markPromptAdmitted();
        };
        // A scheduled run's caller is not who sent it.
        // スケジュール実行の呼び出し元は、実際の送信者ではない（そのため送信元を付けない）。
        const source = isScheduledTaskRunSource(info)
          ? undefined
          : remote
            ? remote.source
            : promptSource(bridge, info.callerSessionId, boundWorkspace);
        const assertApprovalCurrent =
          dispatchApproval?.assertCanDispatch ?? assertLocalCurrent;
        // 【補足】プロンプトをキューへ投入する。sendPrompt は await せずに Promise（turn）だけ保持する。
        // 第 3 引数は中断シグナル、第 4 引数はコールバック群（受理・送出・書き込み開始の通知）と
        // 送出直前に実行されるガード（assertCanDispatch）。ガードが例外を投げるとプロンプトは送出されない。
        turn = bridge.sendPrompt(
          sessionId,
          {
            sessionId,
            prompt: [{ type: 'text', text: info.prompt }],
            // Names the sending session above the message in the target's
            // transcript.
            // 宛先のトランスクリプトで、メッセージの上に送信元セッション名を表示させる。
            ...(source
              ? { _meta: { [DAEMON_INPUT_ANNOTATIONS_META_KEY]: [source] } }
              : {}),
          } as Parameters<AcpSessionBridge['sendPrompt']>[1],
          dispatchSignal ?? (remote || guardedSent ? stopAc.signal : undefined),
          {
            promptId,
            // A prompt from another session is input to this one: the
            // target's UserPromptSubmit hooks see it and its sender.
            // 別セッションからのプロンプトは、このセッションにとっての入力である。宛先の
            // UserPromptSubmit フックは、その内容と送信者を受け取る。
            ...(source
              ? {
                  userPrompt: true as const,
                  promptSource: {
                    sessionId: source.sessionId,
                    workspaceCwd: source.workspaceCwd,
                  },
                }
              : {}),
            onPromptAdmitted,
            onPromptDispatched,
            dispatchSignal: followUpDispatchAbort?.signal ?? dispatchSignal,
            ...(named || followUpDispatchAbort
              ? {
                  onPromptWriteStarted: () => {
                    promptWriteStarted = true;
                  },
                }
              : {}),
            ...dispatchApproval,
            assertCanDispatch: assertWorktreeReady
              ? () => {
                  assertApprovalCurrent?.();
                  assertWorktreeReady();
                }
              : assertApprovalCurrent,
          },
        );
        queuedTurn = turn;
      }
      return sub;
    };

    try {
      let sub: BridgeSession;
      if (followUpSessionId === undefined) {
        sub = await prepareAndQueue();
      } else {
        const coordinator = getArchiveCoordinator?.();
        if (!coordinator) {
          throw new Error('Session archive coordinator is unavailable.');
        }
        sub = await coordinator.runSharedMany(
          [followUpSessionId],
          prepareAndQueue,
        );
      }
      const sessionId = sub.sessionId;

      // The result comes from the event stream (turn_error surfaces failures);
      // swallow the promise so it can't raise an unhandled rejection, but log
      // the error so dispatch failures are not invisible.
      //
      // 日本語
      // 結果はイベントストリームから得る（失敗は turn_error として現れる）。この Promise は
      // 未処理の reject（unhandled rejection）にならないよう握りつぶすが、送出失敗が
      // 見えなくならないようエラーはログに残す。
      void turn.catch((err) => {
        log.debug('sub-session: sendPrompt rejected', sessionId, String(err));
      });

      // 【補足】ガード付き sent 起動では、送出完了・turn の決着・タイムアウトのうち最も早いものを
      // Promise.race で待つ。タイムアウト時は送出を中断し、書き込み開始済みなら「受け取った可能性がある」と伝える。
      if (dispatch && dispatchAbort) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(
              promptWriteStarted
                ? `Sub-session prompt dispatch timed out. Session ${sessionId} may have received the prompt.`
                : 'Sub-session prompt dispatch timed out.',
            );
            reject(error);
            dispatchAbort.abort(error);
          }, sentModeDispatchTimeoutMs);
          timer.unref();
        });
        try {
          await Promise.race([dispatch, turn, deadline]);
          if (!promptDispatched) {
            throw new Error('The sub-session prompt was not dispatched.');
          }
        } finally {
          clearTimeout(timer);
        }
      }

      // 【補足】スケジュールタスク実行では、プロンプトがキューに受理されたこと（または送出失敗）を確認してから返す。
      if (isScheduledTaskRunSource(info) && promptAdmission) {
        await Promise.race([
          promptAdmission,
          turn.then(
            () => undefined,
            (err) =>
              Promise.reject(
                new Error(
                  `sub-session dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
                ),
              ),
          ),
        ]);
      }

      // 【補足】groupId 指定時はセッションをグループに割り当てる（失敗は stderr に警告するだけ）。
      // runtimeBaseDir がある場合は、その実行時ディレクトリを有効にした状態でストレージ操作を行う。
      if (info.groupId) {
        try {
          const assign = () =>
            createSessionOrganizationService(
              boundWorkspace,
            ).updateSessionOrganization(sessionId, {
              groupId: info.groupId,
              color: null,
            });
          if (runtimeBaseDir) {
            await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, assign);
          } else {
            await assign();
          }
          bridge.markSessionCatalogChanged();
        } catch (error) {
          writeStderrLine(
            `qwen serve: scheduled-task session ${sessionId} could not be assigned to group ${info.groupId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      // One session can report several completions to the same caller, and
      // the caller treats a repeated task id as one it already has.
      // 1 つのセッションが同じ呼び出し元へ複数の完了を報告し得るが、呼び出し元は同じタスク ID を
      // 既知のものとして扱う。そのため follow-up では `<session>:<prompt>` 形式で一意にする。
      const completionTaskId = reusing ? `${sessionId}:${promptId}` : sessionId;

      if (info.completion === 'sent') {
        let settledStatus: Exclude<OutgoingSubSessionStatus, 'running'> =
          'cancelled';
        // A person sending to an existing session knows it by its title.
        // 既存セッションへ送る人は、そのセッションをタイトルで認識している（そのためタイトルをラベルにする）。
        const label =
          (byPerson && reusing ? sessionTitle(bridge, sessionId) : undefined) ??
          subSessionName(info.name ?? info.prompt);
        // A person's message goes into the caller's conversation as a record;
        // the reply comes back as a turn in which the caller's model tells the
        // person what the target said, named by where it came from.
        //
        // 日本語
        // 人のメッセージは記録として呼び出し元の会話に入る。返信は、呼び出し元のモデルが
        // 宛先の発言を人に伝えるターンとして戻ってきて、発信元（ワークスペース名 · ラベル）で名付けられる。
        const notify = notifySentCompletion || remote || reusing || byPerson;
        const notificationLabel = byPerson
          ? `${basename(boundWorkspace)} · ${label}`
          : label;
        const linkWorkspace = remote || byPerson ? boundWorkspace : undefined;
        const personMessage = byPerson ? info.prompt : undefined;
        const fromSession = { sessionId, workspaceCwd: boundWorkspace };
        const task = { id: completionTaskId, ...fromSession, label, byPerson };
        const sentRecord = byPerson
          ? sentMessageRecord(task, info.prompt)
          : undefined;
        report?.started(task, sentRecord);
        // Hold the concurrency slot until the sub-session's turn finishes
        // (or the daemon shuts down via stop(), or a wall-clock ceiling is
        // reached). Without this the cap is a no-op for sent mode — the
        // fire-and-forget path returns immediately and the slot releases
        // before the sub-session has done any work, letting a looping
        // isolated task exhaust the daemon's session pool.
        //
        // 日本語
        // サブセッションのターンが終わるまで（または stop() でデーモンが終了するか、実時間の上限に
        // 達するまで）同時実行枠を保持する。これが無いと sent モードでは上限が無意味になる。
        // 送りっぱなし経路はすぐに返るので、サブセッションが何もしないうちに枠が解放され、
        // ループする隔離タスクがデーモンのセッションプールを使い果たせてしまう。
        //
        // 【補足】以下の `void (async () => { ... })();` は即時実行の非同期関数で、await せずに
        // バックグラウンドで drain（ターン完了待ち）→ 状態記録 → 完了通知配送 → 枠解放 を行う。
        // `void` は「戻り値の Promise を意図的に無視する」ことを示す（未 await の lint 警告対策）。
        // 呼び出し元へはこの直後の return で sessionId だけが即座に返る。
        const drainAc = new AbortController();
        const drainSignal = AbortSignal.any([
          stopAc.signal,
          drainAc.signal,
          ...(remote && report ? [report.signal] : []),
        ]);
        // 【補足】リモート委譲で、宛先ワークスペースが停止した（stop('workspace_stopped')）かどうか。
        // その場合は呼び出し元へ「キャンセル」として通知する（デーモン全体の停止なら何も通知しない）。
        const targetStopped = () =>
          remote !== undefined && stopAc.signal.reason === 'workspace_stopped';
        void (async () => {
          try {
            let notification:
              | ReturnType<typeof buildSentCompletionNotification>
              | undefined;
            try {
              // 【補足】turnError は「sendPrompt が失敗したときだけ reject し、成功時は永遠に決着しない」Promise。
              // awaitFirstTurn と race させることで、送出失敗時にタイムアウトまで待たずに済む。
              const turnError: Promise<never> = turn.then(
                () => new Promise<never>(() => {}),
                (err) =>
                  Promise.reject(
                    new Error(
                      `sub-session dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
                    ),
                  ),
              );
              const completion = await Promise.race([
                awaitFirstTurn(
                  bridge,
                  sessionId,
                  promptId,
                  lastEventId,
                  sentModeDrainTimeoutMs,
                  drainSignal,
                  {
                    requirePromptId: reusing,
                    ...(report
                      ? {
                          onWaitingChange: (waiting) => report.waiting(waiting),
                          pendingPermissionIds,
                        }
                      : {}),
                    onTimeout() {
                      // Once the ACP write starts, the prompt may reach the
                      // child. Keep FIFO ownership until its RPC settles.
                      // ACP への書き込みが始まったら、プロンプトは子に届いている可能性がある。
                      // その RPC が決着するまで FIFO（キュー先頭）の所有権を保持する（＝中断しない）。
                      if (!promptWriteStarted) {
                        followUpDispatchAbort?.abort(
                          new DOMException(
                            'Sub-session follow-up dispatch timed out.',
                            'TimeoutError',
                          ),
                        );
                      }
                    },
                  },
                ),
                turnError,
              ]);
              // 【補足】デーモン停止（宛先ワークスペース停止を除く）や、リモート呼び出し元側の記録が
              // 中断された場合は、通知せずに終了する（finally の解放処理は実行される）。
              if (
                (stopAc.signal.aborted && !targetStopped()) ||
                (remote && report?.signal.aborted)
              )
                return;
              if (completion.stopReason === 'timeout') {
                writeStderrLine(
                  `qwen serve: sub-session ${sessionId} drain timed out after ` +
                    `${Math.round(sentModeDrainTimeoutMs / 60_000)}min; releasing its ` +
                    `concurrency slot (the sub-session may still be running)`,
                );
              }
              settledStatus = sentCompletionStatus(completion.stopReason);
              if (notify) {
                notification = buildSentCompletionNotification(
                  sessionId,
                  notificationLabel,
                  completion.result,
                  completion.stopReason,
                  linkWorkspace,
                  completionTaskId,
                  personMessage,
                  fromSession,
                  sentRecord?.modelText,
                );
              }
            } catch (err) {
              if (
                (stopAc.signal.aborted && !targetStopped()) ||
                (remote && report?.signal.aborted)
              )
                return;
              settledStatus = targetStopped() ? 'cancelled' : 'failed';
              if (!notify) return;
              const message = err instanceof Error ? err.message : String(err);
              notification = buildSentCompletionNotification(
                sessionId,
                notificationLabel,
                message,
                targetStopped() ? 'shutdown' : 'error',
                linkWorkspace,
                completionTaskId,
                personMessage,
                fromSession,
                sentRecord?.modelText,
              );
            } finally {
              report?.settled(settledStatus);
              if (remote) {
                drainAc.abort();
                releaseOnce();
              }
              releaseReusedClient();
            }
            // 【補足】通知の配送先: リモート委譲なら呼び出し元ワークスペースのブリッジ経由、
            // ローカルなら deliverSentCompletion() で親セッションへ（必要なら親を復元して）届ける。
            if (!notification) return;
            try {
              if (remote) {
                await remote.deliverCompletion(notification);
              } else {
                await deliverSentCompletion(
                  bridge,
                  boundWorkspace,
                  info.callerSessionId,
                  notification,
                  stopAc.signal,
                  isolatedWorkspace,
                  standaloneService,
                );
              }
            } catch (notificationError) {
              if (!stopAc.signal.aborted) {
                writeStderrLine(
                  `qwen serve: sub-session ${sessionId} completion could not be returned to parent ${info.callerSessionId}: ${notificationError instanceof Error ? notificationError.message : String(notificationError)}`,
                );
              }
            }
          } finally {
            drainAc.abort();
            // Use releaseOnce (not raw release) — if spawn succeeded but the
            // outer catch also fires release, using raw release would double-
            // free the slot.
            // 生の release ではなく releaseOnce を使う。生成は成功したが外側の catch も
            // release を呼んだ場合、生の release だと枠を二重解放してしまう。
            releaseOnce();
            remote?.releaseCompletionSlot?.();
          }
        })();
        return {
          sessionId,
          ...(remote ? { workspaceCwd: boundWorkspace } : {}),
          ...(reusing ? { taskId: completionTaskId } : {}),
          ...(sub.parentSessionPersisted !== undefined
            ? { parentSessionPersisted: sub.parentSessionPersisted }
            : {}),
        };
      }

      // first-turn: hold the slot synchronously until the turn completes.
      // stopAc.signal is composed inside awaitFirstTurn so stop() aborts
      // the subscription (stopReason: 'shutdown'). Also race against the
      // sendPrompt promise — if it rejects (API 429, network timeout, auth
      // failure), turn_complete/turn_error never fire and the caller would
      // otherwise wait the full timeout.
      //
      // 日本語
      // first-turn: ターンが完了するまで枠を（呼び出しの中で）保持する。stopAc.signal は
      // awaitFirstTurn の内部で合成されるので、stop() で購読が中断される（stopReason: 'shutdown'）。
      // さらに sendPrompt の Promise とも競わせる。それが reject した場合（API の 429、ネットワーク
      // タイムアウト、認証失敗）は turn_complete/turn_error が発生しないため、そうしないと
      // 呼び出し元はタイムアウトまで丸ごと待たされる。
      try {
        const turnError: Promise<never> = turn.then(
          () => new Promise<never>(() => {}), // never resolves on success （成功時は決して決着しない）
          (err) =>
            Promise.reject(
              new Error(
                `sub-session dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
              ),
            ),
        );
        const firstTurn = awaitFirstTurn(
          bridge,
          sessionId,
          promptId,
          lastEventId,
          firstTurnTimeoutMs,
          stopAc.signal,
          { requirePromptId: reusing },
        );
        const { result, stopReason } = await Promise.race([
          firstTurn,
          turnError,
        ]);
        return {
          sessionId,
          ...(remote ? { workspaceCwd: boundWorkspace } : {}),
          result,
          stopReason,
          ...(sub.parentSessionPersisted !== undefined
            ? { parentSessionPersisted: sub.parentSessionPersisted }
            : {}),
        };
      } finally {
        releaseOnce();
        releaseReusedClient();
      }
    } catch (err) {
      // Spawn/admission/dispatch failure — surface it as the tool's error.
      // 生成・受理・送出の失敗。ツールのエラーとして表面化させる。
      releaseOnce();
      remote?.releaseCompletionSlot?.();
      releaseReusedClient();
      // If the spawn succeeded but a later step failed (e.g. sendPrompt threw
      // synchronously), roll back the orphaned session so it doesn't leak a slot
      // in the bridge's session pool while this launch reports failure.
      // 生成は成功したが後続の手順が失敗した場合（例: sendPrompt が同期的に throw した）は、
      // 孤児になったセッションをロールバックし、この起動が失敗を報告している間に
      // ブリッジのセッションプールの枠を漏らさないようにする。
      // 【補足】分岐は 2 つ:
      // (a) 隔離ワークスペース: 接続中なら detach、そうでなければ kill。閉じられたら、プロンプトが
      //     受理される前ならトランスクリプトを削除し、空の隔離ディレクトリを破棄する。
      // (b) 通常: rollbackChildSession() を使う。named（ガード付き）起動では、プロンプトが子へ
      //     書き込まれ始めていなければトランスクリプトも消す。送出タイムアウトの場合は、
      //     キャンセルされたターンがキューから抜けるのを待ってからロールバックする。
      if (spawnedSession !== undefined && isolatedWorkspace && !standalone) {
        const sessionId = spawnedSession.sessionId;
        let sessionClosed = false;
        try {
          if (spawnedSession.attached) {
            if (spawnedSession.clientId) {
              await bridge.detachClient(sessionId, spawnedSession.clientId);
            }
          } else {
            sessionClosed = await bridge.killSession(sessionId, {
              requireZeroAttaches: true,
            });
          }
        } catch (cleanupError) {
          log.debug(
            'sub-session: isolated session rollback failed',
            sessionId,
            cleanupError,
          );
        }
        if (sessionClosed) {
          if (!promptAdmitted) {
            try {
              const worktreeRoot = await getWorktreeRoot?.();
              const removeTranscript = () =>
                new SessionService(boundWorkspace, {
                  ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
                }).removeSession(sessionId);
              const transcriptRemoved = runtimeBaseDir
                ? await Storage.runWithResolvedRuntimeBaseDir(
                    runtimeBaseDir,
                    removeTranscript,
                  )
                : await removeTranscript();
              if (transcriptRemoved) bridge.markSessionCatalogChanged();
            } catch (cleanupError) {
              log.debug(
                'sub-session: isolated transcript cleanup failed',
                sessionId,
                cleanupError,
              );
            }
          }
          try {
            await isolatedWorkspace.discardEmptyDirectory(sessionId);
          } catch (cleanupError) {
            log.debug(
              'sub-session: isolated workspace cleanup failed',
              sessionId,
              cleanupError,
            );
          }
        }
      } else if (spawnedSession !== undefined && !standalone) {
        const sessionId = spawnedSession.sessionId;
        const timedOut = dispatchAbort?.signal.aborted === true;
        const removeUnusedTranscript = named
          ? !promptWriteStarted && !promptDispatched
          : !promptAdmitted;
        const rollback = () =>
          rollbackChildSession(bridge, sessionId, {
            removeUnusedTranscript,
            named,
          });
        if (!timedOut && (!named || removeUnusedTranscript)) {
          await rollback();
        } else if (timedOut && removeUnusedTranscript && queuedTurn) {
          // Let the cancelled turn drop its queue slot before the idle close.
          // アイドル状態で閉じる前に、キャンセルされたターンがキューの枠を手放すのを待つ。
          void queuedTurn.then(rollback, rollback);
        }
      }
      writeStderrLine(
        `qwen serve: create_sub_session failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err instanceof Error ? err : new Error(String(err));
    }
  };

  /**
   * Depth-1 gate. Every daemon session wires a spawner, sub-sessions
   * included, and each gets its own bucket — so without this a sub-session
   * can spawn more, each of which spawns more (capⁿ), exhausting
   * `maxSessions` from one prompt. The in-memory set catches children this
   * launcher created; the persisted parent lineage catches the same child
   * after a daemon restart, and a child another workspace's launcher created.
   *
   * 日本語
   * 深さ 1 のゲート。デーモンのすべてのセッション（サブセッションを含む）に生成機能が配線され、
   * それぞれが自分専用のバケットを持つ。このゲートが無いとサブセッションがさらに生成し、
   * それがまた生成し……（上限の n 乗）、1 つのプロンプトから `maxSessions` を使い果たせてしまう。
   * メモリ上の集合はこのランチャーが作った子を捕まえ、永続化された親の系譜（parentSessionId）は
   * デーモン再起動後の同じ子や、別ワークスペースのランチャーが作った子を捕まえる。
   */
  const assertMayDelegate = (
    callerSessionId: string,
    callerParentSessionId: string | undefined,
  ): void => {
    if (
      spawnedSessionIds.has(callerSessionId) ||
      callerParentSessionId !== undefined
    ) {
      throw new Error(
        'A sub-session cannot create further sub-sessions (nesting is capped ' +
          'at one level).',
      );
    }
  };

  // 【補足】呼び出し元が `workspace` を明示指定したときの宛先解決と呼び出し元側の検証:
  // 停止中でないこと、隔離ワークスペース・スタンドアロンからの指定でないこと、深さ 1 ゲート（人の送信は除く）、
  // resolveWorkspace が使えること、呼び出し元ワークスペースが信頼済みで有効であること（assertCallerCurrent）、
  // 宛先が 'found' で現在も有効であること。宛先が自ワークスペース自身の場合もある。
  const getNamedTarget = (
    callerSessionId: string,
    workspace: string,
    byPerson = false,
  ) => {
    if (stopAc.signal.aborted) {
      throw new Error(
        'The daemon is shutting down; cannot create a sub-session.',
      );
    }
    const bridge = getBridge();
    if (!bridge) {
      throw new Error('Session bridge is not available.');
    }
    const caller = bridge.getSessionSummary(callerSessionId);
    if (
      isolatedWorkspace ||
      isReservedStandaloneSessionSourceType(caller.sourceType)
    ) {
      throw new Error(
        'This session cannot create sub-sessions in another workspace.',
      );
    }
    if (!byPerson) assertMayDelegate(callerSessionId, caller.parentSessionId);
    if (!resolveWorkspace) {
      throw new Error(
        'Sub-sessions in another workspace are not available here.',
      );
    }
    const assertCallerCurrent = () => {
      if (stopAc.signal.aborted || isTrusted?.(bridge) !== true) {
        throw new Error(
          'This workspace is not trusted or is no longer active, so its sessions ' +
            'cannot run sub-sessions in another workspace.',
        );
      }
    };
    assertCallerCurrent();
    const target = resolveWorkspace(workspace);
    if (target.kind === 'refused') throw new Error(target.reason);
    target.assertCurrent();
    return { bridge, target, assertCallerCurrent };
  };

  // 【補足】ブリッジから呼ばれ、宛先ワークスペースの情報（ID・パス・世代・自ワークスペースか）を返す。
  // 子側はこの workspaceGeneration を承認要求に含め、実際の launch 時に launchAs() で一致を確認する
  // （承認後に宛先が入れ替わっていたら拒否するため）。
  const resolveDestination: ResolveSubSessionWorkspaceHandler = (
    callerSessionId,
    workspace,
  ) => {
    const { target } = getNamedTarget(callerSessionId, workspace);
    return {
      workspaceId: target.workspaceId,
      workspaceCwd: target.workspaceCwd,
      workspaceGeneration: target.workspaceGeneration,
      sameWorkspace: target.launcher === launcher,
    };
  };

  // Reported `sent` launches per caller, for the caller's task list.
  // 呼び出し元ごとの、報告対象の `sent` 起動一覧（呼び出し元のタスク一覧表示用）。
  const outgoing = new Map<string, OutgoingSubSessionTask[]>();
  // 【補足】呼び出し元ごとの、reserve() 済みで未解放の送信数（MAX_OUTGOING_PER_CALLER で頭打ち）。
  const activeOutgoing = new Map<string, number>();
  // 【補足】一覧が変わったことを `sub_session_task_changed` ワークスペースイベントで UI 等へ知らせる。
  const outgoingChanged = (callerSessionId: string) => {
    getBridge()?.publishWorkspaceEvent({
      type: 'sub_session_task_changed',
      data: { sessionId: callerSessionId },
    });
  };
  // 【補足】OutgoingReport の実装を呼び出し元ごとに作る。
  // - reserve(): 上限チェック後に activeOutgoing を +1 し、-1 する解放関数を返す
  // - started(): 人の `/send` なら呼び出し元の会話に記録を追加（appendExternalRecord）し、running の
  //   レコードを一覧末尾に追加。上限超過時は最も古い決着済みのものを 1 件削除
  // - waiting()/settled(): running 中のレコードだけを更新し、変化があればイベントを発行
  const outgoingReport = (callerSessionId: string): OutgoingReport => {
    const key = normalizeSessionIdForLookup(callerSessionId);
    let record: OutgoingSubSessionTask | undefined;
    return {
      signal: stopAc.signal,
      reserve() {
        const count = activeOutgoing.get(key) ?? 0;
        if (count >= MAX_OUTGOING_PER_CALLER) {
          throw new Error(
            `Too many outgoing sub-sessions for this session (cap ${MAX_OUTGOING_PER_CALLER}); wait for one to finish.`,
          );
        }
        activeOutgoing.set(key, count + 1);
        return () => {
          const active = activeOutgoing.get(key)!;
          if (active === 1) activeOutgoing.delete(key);
          else activeOutgoing.set(key, active - 1);
        };
      },
      started(task, sentRecord) {
        if (sentRecord !== undefined) {
          getBridge()
            ?.appendExternalRecord(callerSessionId, sentRecord)
            .catch((error: unknown) => {
              writeStderrLine(
                `qwen serve: could not record a /send message in session ${callerSessionId}: ${error instanceof Error ? error.message : String(error)}`,
              );
            });
        }
        record = {
          ...task,
          status: 'running',
          startTime: Date.now(),
          waitingForInput: false,
        };
        const list = [...(outgoing.get(key) ?? []), record];
        if (list.length > MAX_OUTGOING_PER_CALLER) {
          const settled = list.findIndex((entry) => entry.status !== 'running');
          if (settled !== -1) list.splice(settled, 1);
        }
        outgoing.set(key, list);
        outgoingChanged(callerSessionId);
      },
      waiting(waitingForInput) {
        if (!record || record.status !== 'running') return;
        if (record.waitingForInput === waitingForInput) return;
        record.waitingForInput = waitingForInput;
        outgoingChanged(callerSessionId);
      },
      settled(status) {
        if (!record || record.status !== 'running') return;
        record.status = status;
        record.endTime = Date.now();
        record.waitingForInput = false;
        outgoingChanged(callerSessionId);
      },
    };
  };
  // 【補足】一覧のコピーを返す（`{ ...task }` で浅いコピーにし、呼び出し側が内部状態を書き換えられないようにする）。
  const listOutgoing = (callerSessionId: string) =>
    (outgoing.get(normalizeSessionIdForLookup(callerSessionId)) ?? []).map(
      (task) => ({ ...task }),
    );

  // 【補足】launch（モデルのツール）と launchForPerson（人の送信）の共通入口。
  // 1. `workspace` 指定が無ければ自ワークスペースで run()
  // 2. 指定があれば getNamedTarget() で宛先を解決し、承認時の workspaceGeneration と一致するか確認
  // 3. requiresYolo / requiresAutoMode が付いていれば、呼び出し元の現在の承認モードがそれぞれ YOLO / AUTO で
  //    あることを確認（違えば「一度きりの承認が必要」として拒否）。子側がそのモードを根拠に
  //    承認確認を省いたことを示すフラグと考えられる【推測】
  // 4. 宛先が自分自身なら run()（assertTargetCurrent 付き＝named 起動）、別ワークスペースなら
  //    宛先ランチャーの launchForRemoteCaller() に委譲。完了通知は呼び出し元のブリッジへ
  //    deliverSentCompletion() で返す。
  // 分割代入の `...local` は、workspace 等を除いた残りのプロパティを新しいオブジェクトに集める（rest 構文）。
  const launchAs = async (
    info: CreateSubSessionInfo,
    byPerson: boolean,
  ): Promise<CreateSubSessionResult> => {
    const {
      workspace,
      workspaceGeneration,
      requiresYolo,
      requiresAutoMode,
      ...local
    } = info;
    const report = outgoingReport(info.callerSessionId);
    if (workspace === undefined)
      return run(local, undefined, undefined, byPerson, report);
    const { bridge, target, assertCallerCurrent } = getNamedTarget(
      info.callerSessionId,
      workspace,
      byPerson,
    );
    if (
      !workspaceGeneration ||
      target.workspaceGeneration !== workspaceGeneration
    ) {
      throw new Error('The workspace target changed. Request approval again.');
    }
    const isLocal = target.launcher === launcher;
    const callerApproval =
      !isLocal || requiresYolo || requiresAutoMode
        ? await readApprovalMode(bridge, info.callerSessionId)
        : undefined;
    if (requiresYolo && callerApproval?.mode !== ApprovalMode.YOLO) {
      throw new Error('A named workspace requires one-time approval.');
    }
    if (requiresAutoMode && callerApproval?.mode !== ApprovalMode.AUTO) {
      throw new Error('A named workspace requires one-time approval.');
    }
    const assertTargetCurrent = () => {
      assertCallerCurrent();
      target.assertCurrent();
      if (!byPerson) callerApproval?.assertCurrent();
    };
    if (isLocal) {
      return run(local, undefined, assertTargetCurrent, byPerson, report);
    }
    if (callerApproval?.mode === undefined) {
      throw new Error(
        'This session did not report its approval mode, so it cannot run ' +
          'sub-sessions in another workspace.',
      );
    }
    let releaseCompletionSlot: (() => void) | undefined;
    if (local.completion === 'sent') {
      if (!callerApproval.canAcceptBackgroundNotifications) {
        throw new Error(
          'Cross-workspace sent completion requires chat recording in the caller. Use first-turn to wait for the result.',
        );
      }
      if (outstandingRemoteCompletions >= maxConcurrentTotal) {
        throw new Error(
          `Too many pending cross-workspace completions in this workspace (cap ${maxConcurrentTotal}); wait for one to finish.`,
        );
      }
      outstandingRemoteCompletions += 1;
      releaseCompletionSlot = () => {
        if (!releaseCompletionSlot) return;
        releaseCompletionSlot = undefined;
        outstandingRemoteCompletions -= 1;
      };
    }
    try {
      return await target.launcher.launchForRemoteCaller(local, {
        approvalMode: callerApproval.mode,
        ...(byPerson ? { byPerson: true } : {}),
        assertCurrent: assertTargetCurrent,
        deliverCompletion: async (notification) => {
          assertCallerCurrent();
          await deliverSentCompletion(
            bridge,
            boundWorkspace,
            info.callerSessionId,
            notification,
            stopAc.signal,
          );
        },
        ...(releaseCompletionSlot ? { releaseCompletionSlot } : {}),
        report,
        source: promptSource(bridge, info.callerSessionId, boundWorkspace),
      });
    } catch (error) {
      releaseCompletionSlot?.();
      throw error;
    }
  };

  const launch = (info: CreateSubSessionInfo) => launchAs(info, false);

  const launchForPerson = async (
    request: PersonSubSessionRequest,
  ): Promise<CreateSubSessionResult> => {
    const { callerSessionId, prompt, workspace, sessionId } = request;
    // Resolved in the same request: the person picked this workspace.
    // 同じリクエスト内で解決する。人がこのワークスペースを選んだこと自体が承認なので、
    // 子側の承認フローを経ずに現在の世代をそのまま使う。
    const workspaceGeneration =
      workspace === undefined
        ? undefined
        : getNamedTarget(callerSessionId, workspace, true).target
            .workspaceGeneration;
    return launchAs(
      {
        prompt,
        completion: 'sent',
        callerSessionId,
        ...(workspace !== undefined ? { workspace, workspaceGeneration } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      },
      true,
    );
  };

  // 【補足】公開する SubSessionLauncher オブジェクト。`launcher` 自身は getNamedTarget/launchAs の中で
  // 「宛先が自分か」の比較（target.launcher === launcher）にも使われる。
  const launcher: SubSessionLauncher = {
    launch,
    launchForPerson,
    listOutgoing,
    resolveDestination,
    launchForRemoteCaller: (info, caller) => run(info, caller),
    stop: (reason) => {
      stopAc.abort(reason); // tears down every active subscription → releases slots （すべての購読を破棄 → 枠が解放される）
    },
  };
  return launcher;
}
