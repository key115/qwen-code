/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import { inspect } from 'node:util';
import { extractErrorCode, extractErrorMessage } from '@qwen-code/acp-bridge';
import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY,
  DAEMON_SUBMITTED_PROMPT_META_KEY,
  DAEMON_USER_PROMPT_META_KEY,
  SUBMITTED_PROMPT_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  parseChannelWorkflowOrigin,
  type ChannelWorkflowOrigin,
} from '@qwen-code/channel-base';
import type { parseChannelDelivery } from '../../runtime/channel-delivery.js';
import {
  InvalidClientIdError,
  PromptQueueFullError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import type { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import {
  CHANNEL_BOUND_RELAY_META_KEY,
  CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY,
  isChannelWorkerPromptAuthorized,
  isChannelWorkerPromptToken,
} from '../channel-worker-prompt-authorization.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { resolvePromptDeadlineMs } from '../server/prompt-deadline.js';
import {
  DaemonDrainingError,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { bindSessionPrsFromPromptCommand } from './session-pr-backfill.js';

// 【補足】このファイルの役割: 生存中のセッションへのプロンプト受け付け（admission）処理。
// - classifyPromptRequest(): リクエストボディから封筒（envelope）フィールドと分類用の
//   メタデータ（_meta）を取り除き、信頼できる呼び出し元（認可済みチャネルワーカー等）
//   からのものだけを分類情報として採用する（なりすまし防止のセキュリティ境界）。
// - admitSessionPrompt(): 冪等性キー（idempotency key）による重複排除 → ブリッジへ
//   キュー投入（enqueue）→ キーの記憶 → /review・/verify-pr の PR バインドを行う。
// 主な呼び出し元: ./session.ts の `POST /session/:id/prompt` ルート、
// ../server/pr-watch-deps.ts（PR 監視からのプロセス内プロンプト投入）。
// 関連: AcpSessionBridge.sendPrompt()（インターフェースは packages/acp-bridge/src/bridgeTypes.ts、
// ../acp-session-bridge.ts はその再エクスポート）、./session-pr-backfill.ts。

// Must exceed CHANNEL_DELIVERY_IPC_TIMEOUT_MS (30 s, channel-delivery-ipc.ts) plus scheduling slack.
// CHANNEL_DELIVERY_IPC_TIMEOUT_MS（30 秒、channel-delivery-ipc.ts）にスケジューリングの余裕を
// 足した値より大きくなければならない。
// 【補足】ターン終了後もこの猶予時間だけ配信認可を残し、遅れて届く配信 IPC を拒否しないようにする。
const CHANNEL_DELIVERY_AUTHORIZATION_GRACE_MS = 60_000;

// Admission-side idempotency for prompt admissions (POST /session/:id/prompt
// and in-process callers share one ring, per session). A channel relay
// marks acceptance durably AFTER the 202; a crash or write failure in that
// gap (or a lost response) makes it retry, and the retry must not enqueue
// the event twice. The ring maps a caller-supplied key to the promptId of
// its first admission; a repeat returns that admission without re-enqueueing.
// In-memory on purpose: the prompt queue it protects is in-memory too, so a
// daemon restart loses both together and re-injection becomes the correct
// recovery. Bounded per session and across sessions (FIFO eviction).
//
// 日本語
// プロンプト受け付け側の冪等性（POST /session/:id/prompt とプロセス内の呼び出し元は、
// セッションごとに 1 つのリングを共有する）。チャネルのリレーは 202 を受け取った「後」に
// 受理済みであることを永続的に記録する。その隙間でのクラッシュや書き込み失敗（あるいは
// レスポンス消失）があるとリレーは再試行するが、その再試行でイベントを二重にキュー投入しては
// ならない。リングは呼び出し元が指定したキーを最初の受け付け時の promptId に対応づけ、
// 繰り返しの場合は再投入せずにその受け付け結果を返す。
// 意図的にメモリ上だけで持つ: これが守るプロンプトキューもメモリ上なので、デーモン再起動で
// 両方が一緒に失われ、再投入が正しい回復手段になる。セッションごと・セッション全体の
// 両方で上限があり、古いものから捨てる（FIFO による追い出し）。
// 【補足】JS の Map は挿入順を保持するので、`keys().next().value` が最も古いキーになる。
// これを利用して LRU ではなく FIFO の簡易な上限管理を実装している。
export const PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH = 200;
const PROMPT_IDEMPOTENCY_KEYS_PER_SESSION = 128;
const PROMPT_IDEMPOTENCY_MAX_SESSIONS = 1024;
// 【補足】受け付け済みプロンプトの「受領証」。重複リクエスト時にこれをそのまま返す。
// replayCursor はキュー投入前のイベントカーソルで、レスポンス消失後も SSE で
// ターン終了イベントを再生できるようにするためのもの（skillDigest があるときだけ保存）。
interface PromptReceipt {
  promptId: string;
  skillDigest?: string;
  sessionSkillEffectsChecked?: true;
  skillPromptHash?: string;
  extensionGeneration?: number;
  replayCursor?: { lastEventId: number; eventEpoch: string };
}
const promptIdempotencyBySession = new Map<
  string,
  Map<string, PromptReceipt>
>();

// 【補足】冪等性キーに対応する受領証を探す。キー未指定なら常に undefined。
// 呼び出し元: ./session.ts のプロンプトルート（受け付け前後の重複判定）。
export function findPromptReceipt(
  sessionId: string,
  key?: string,
): PromptReceipt | undefined {
  return key === undefined
    ? undefined
    : promptIdempotencyBySession.get(sessionId)?.get(key);
}

// 【補足】キーと受領証を記録し、セッション数・セッション内キー数が上限を超えたら
// 最も古いものを削除する。
function rememberPromptIdempotencyKey(
  sessionId: string,
  key: string,
  receipt: PromptReceipt,
): void {
  let keys = promptIdempotencyBySession.get(sessionId);
  if (!keys) {
    keys = new Map<string, PromptReceipt>();
    promptIdempotencyBySession.set(sessionId, keys);
    if (promptIdempotencyBySession.size > PROMPT_IDEMPOTENCY_MAX_SESSIONS) {
      const oldest = promptIdempotencyBySession.keys().next().value;
      if (oldest !== undefined) promptIdempotencyBySession.delete(oldest);
    }
  }
  keys.set(key, receipt);
  if (keys.size > PROMPT_IDEMPOTENCY_KEYS_PER_SESSION) {
    const oldest = keys.keys().next().value;
    if (oldest !== undefined) keys.delete(oldest);
  }
}

// 【補足】キーを忘れる。ただし記録中の promptId が一致する場合だけ（後から別の受け付けで
// 上書きされたキーを誤って消さないため）。セッションのキーが空になればセッションごと削除。
function forgetPromptIdempotencyKey(
  sessionId: string,
  key: string,
  promptId: string,
): void {
  const keys = promptIdempotencyBySession.get(sessionId);
  if (keys?.get(key)?.promptId !== promptId) return;
  keys.delete(key);
  if (keys.size === 0) promptIdempotencyBySession.delete(sessionId);
}

/**
 * Renders a prompt-turn rejection for the daemon log. Non-Error rejections
 * (bare JSON-RPC error objects forwarded by the bridge) must not degrade to
 * `[object Object]` — that hid the failure cause in production incidents
 * (#10710), so extract the structured message/code instead.
 *
 * 日本語
 * プロンプトターンの拒否（reject）理由をデーモンログ用の文字列にする。Error 以外の拒否
 * （ブリッジが転送してきた素の JSON-RPC エラーオブジェクト）が `[object Object]` に
 * 劣化してはならない——本番障害でそれが失敗原因を隠したため（#10710）、代わりに
 * 構造化されたメッセージ/コードを取り出す。
 * 【補足】JS では Error 以外の任意の値も throw/reject できる（Java の Throwable 制約がない）
 * ため、`err: unknown` として受けて型を確認しながら文字列化している。
 */
export function describePromptTurnFailure(err: unknown): string {
  const detail = extractErrorMessage(err);
  if (err instanceof Error) {
    return `[${err.name}] ${detail}`;
  }
  const code = extractErrorCode(err);
  // `extractErrorMessage` terminates in `String(err)`, which renders a plain
  // object as `[object Object]`. Fall back to `inspect` for those: unlike
  // `JSON.stringify` it never throws, so circular and non-serializable
  // rejections stay readable instead of degrading again.
  //
  // 日本語
  // `extractErrorMessage` は最終的に `String(err)` に行き着き、プレーンなオブジェクトは
  // `[object Object]` になる。その場合は `inspect` にフォールバックする: `JSON.stringify`
  // と違って決して例外を投げないので、循環参照やシリアライズ不能な拒否値でも
  // 再び劣化せず読める形を保てる。
  const rendered =
    typeof err === 'object' &&
    err !== null &&
    (detail === '' || detail === String(err))
      ? inspect(err, { depth: 2, breakLength: Infinity })
      : detail;
  return code === undefined ? rendered : `[code ${code}] ${rendered}`;
}

/** How a prompt's caller is classified, decided before admission. （プロンプトの呼び出し元をどう分類するか。受け付け前に決定する） */
export interface SessionPromptClassification {
  /**
   * A channel turn: `qwen.channel.prompt` from a caller the daemon trusts.
   * The bridge turns it into the session's channel classification.
   *
   * 日本語
   * チャネル経由のターン: デーモンが信頼する呼び出し元からの `qwen.channel.prompt`。
   * ブリッジはこれをセッションのチャネル分類に変換する。
   */
  channelPrompt: boolean;
  // 【補足】ワークフローを起動したチャット上の宛先情報（ChannelWorkflowOrigin。channelName/chatId 等、
  // packages/channels/base/src/ChannelAgentBridge.ts で定義）。認可済みのチャネルターンの場合のみ設定される。
  channelWorkflowOrigin?: ChannelWorkflowOrigin;
  /** The display projection, accepted only from an authorized channel worker. （表示用の投影テキスト。認可されたチャネルワーカーからのものだけ受け付ける） */
  promptDisplayText?: string;
  /** The submitted prompt source, accepted only from a plain client. （送信されたプロンプトの元テキスト。通常のクライアントからのものだけ受け付ける） */
  submittedPrompt?: string;
  /**
   * The request carried a `qwen.channel.prompt` marker of its own, trusted
   * or not. With `channelPrompt` it keeps the PR-binding backfill off the
   * turn: relayed text is an external sender's message, and a client that
   * marks its own prompt opts only itself out.
   *
   * 日本語
   * 信頼されているかどうかに関係なく、リクエスト自身が `qwen.channel.prompt` マーカーを
   * 持っていたか。`channelPrompt` と合わせて、このターンでは PR バインディングの
   * バックフィルを行わないようにする: リレーされたテキストは外部送信者のメッセージであり、
   * 自分のプロンプトにマーカーを付けたクライアントは自分自身だけを対象外にする。
   */
  requestedChannelPrompt: boolean;
}

/**
 * Split a prompt request into the body the bridge receives and the
 * caller's classification: strip the request-envelope fields and every
 * classification marker, then accept a marker only from the caller it is
 * meant for.
 *
 * 日本語
 * プロンプトリクエストを「ブリッジが受け取るボディ」と「呼び出し元の分類」に分ける:
 * リクエスト封筒のフィールドと分類マーカーをすべて取り除き、その後、各マーカーは
 * それが想定する呼び出し元から来た場合にだけ受け付ける。
 *
 * 【補足】手順:
 *  1. ボディを浅いコピーし、deadlineMs/delivery/idempotencyKey/suppressInputHistory を除去。
 *  2. `_meta` から分類系キーの値を読み出したうえで削除（残りが空なら `_meta` ごと削除）。
 *  3. チャネルワーカーの認可トークンを検証し、認可済みのときだけ channelPrompt・
 *     ワークフロー発生元・表示テキストを採用する。
 *  4. submittedPrompt は、チャネル系マーカーが一切無い通常クライアントのときだけ採用。
 * 偽装されたマーカーはここで落とされ、ブリッジ側の受け付け時にも再度除去される（多層防御）。
 * `Pick<WorkspaceRuntime, ...>` は既存型から指定プロパティだけを抜き出すユーティリティ型。
 */
export function classifyPromptRequest(
  body: Readonly<Record<string, unknown>>,
  runtime: Pick<WorkspaceRuntime, 'workspaceCwd' | 'primary' | 'trusted'>,
): {
  forwardedBody: Record<string, unknown>;
  classification: SessionPromptClassification;
} {
  const forwardedBody = { ...body };
  delete forwardedBody['deadlineMs'];
  delete forwardedBody['delivery'];
  delete forwardedBody['idempotencyKey'];
  delete forwardedBody['suppressInputHistory'];
  const forwardedMeta =
    typeof forwardedBody['_meta'] === 'object' &&
    forwardedBody['_meta'] !== null &&
    !Array.isArray(forwardedBody['_meta'])
      ? { ...(forwardedBody['_meta'] as Record<string, unknown>) }
      : undefined;
  const submittedPrompt = forwardedMeta?.[SUBMITTED_PROMPT_META_KEY];
  const promptAuthorization =
    forwardedMeta?.[CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY];
  const promptDisplayText =
    forwardedMeta?.[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
  const channelPrompt = forwardedMeta?.[CHANNEL_PROMPT_META_KEY];
  const workflowOrigin = forwardedMeta?.[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
  const boundRelay = forwardedMeta?.[CHANNEL_BOUND_RELAY_META_KEY];
  if (forwardedMeta) {
    delete forwardedMeta[CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY];
    delete forwardedMeta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
    delete forwardedMeta[SUBMITTED_PROMPT_META_KEY];
    delete forwardedMeta[DAEMON_SUBMITTED_PROMPT_META_KEY];
    delete forwardedMeta[DAEMON_USER_PROMPT_META_KEY];
    delete forwardedMeta[CHANNEL_PROMPT_META_KEY];
    delete forwardedMeta[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
    delete forwardedMeta[CHANNEL_BOUND_RELAY_META_KEY];
    if (Object.keys(forwardedMeta).length > 0) {
      forwardedBody['_meta'] = forwardedMeta;
    } else {
      delete forwardedBody['_meta'];
    }
  }
  // Home-workspace channel turns ride the per-workspace worker
  // registration (the pre-relay predicate). Cross-workspace bound
  // delivery additionally requires the explicit bound-relay marker:
  // the process-level credential exists for createBoundSessionsAccessor
  // relays, so a PLAIN prompt carrying a foreign worker token gets no
  // channel classification (and no caller-supplied display projection).
  // The target must still be primary or trusted — the same trust model
  // the bindings route enumerates. A forged token is dropped here and
  // again at the bridge admission strip.
  //
  // 日本語
  // 自ワークスペース（home workspace）のチャネルターンは、ワークスペースごとのワーカー登録
  // （リレー前の判定）に乗る。ワークスペースをまたぐバインド済み配信には、さらに明示的な
  // bound-relay マーカーが必要: プロセスレベルの資格情報は createBoundSessionsAccessor の
  // リレー用に存在するので、他ワークスペースのワーカートークンを持つだけの「普通の」
  // プロンプトはチャネル分類を得られない（呼び出し元指定の表示テキストも得られない）。
  // 対象はやはりプライマリか信頼済みでなければならない——バインディングルートが列挙するのと
  // 同じ信頼モデル。偽造トークンはここで捨てられ、ブリッジの受け付け時の除去でも再度捨てられる。
  const channelWorkerAuthorized =
    isChannelWorkerPromptAuthorized(
      promptAuthorization,
      runtime.workspaceCwd,
    ) ||
    (boundRelay === true &&
      isChannelWorkerPromptToken(promptAuthorization) &&
      (runtime.primary || runtime.trusted));
  const authenticatedChannelPrompt =
    channelWorkerAuthorized && channelPrompt === true;
  const channelWorkflowOrigin = authenticatedChannelPrompt
    ? parseChannelWorkflowOrigin(workflowOrigin)
    : undefined;
  // Channel classification opts the turn out of loop-detected rejection,
  // so it rides the same worker authorization as the display projection;
  // a forged key from any other caller is dropped here and again at the
  // bridge admission strip.
  //
  // 日本語
  // チャネル分類はそのターンをループ検出による拒否の対象外にするので、表示テキストと同じ
  // ワーカー認可に従わせる。それ以外の呼び出し元からの偽造キーは、ここで捨てられ、
  // ブリッジの受け付け時の除去でも再度捨てられる。
  return {
    forwardedBody,
    classification: {
      channelPrompt: authenticatedChannelPrompt,
      ...(channelWorkflowOrigin ? { channelWorkflowOrigin } : {}),
      ...(typeof promptDisplayText === 'string' && channelWorkerAuthorized
        ? { promptDisplayText }
        : {}),
      ...(typeof submittedPrompt === 'string' &&
      channelPrompt === undefined &&
      promptAuthorization === undefined &&
      promptDisplayText === undefined
        ? { submittedPrompt }
        : {}),
      requestedChannelPrompt: channelPrompt !== undefined,
    },
  };
}

// 【補足】admitSessionPrompt() の依存オブジェクト（DI 用）。Java のコンストラクタ注入の
// 代わりに、関数の第 1 引数としてまとめて渡すスタイル。
export interface SessionPromptAdmissionDeps {
  archiveCoordinator: SessionArchiveCoordinator;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
  daemonLog?: DaemonLogger;
  promptDeadlineMs?: number;
}

export interface SessionPromptAdmissionInput {
  runtime: WorkspaceRuntime;
  /**
   * The canonical id of a live session of `runtime`. The caller provides
   * what `withOwnerMutableSession` provides for the route: the archive
   * coordinator's shared lock on the session, the runtime activity gate
   * for an internal runtime, and the generation guard asserted open with
   * no `await` between that check and this call — or the standalone
   * service's prompt dispatch for a standalone session.
   *
   * 日本語
   * `runtime` の生存中セッションの正規 ID。呼び出し側は、ルートに対して
   * `withOwnerMutableSession` が提供するものを用意しておく必要がある: アーカイブ
   * コーディネーターによるセッションの共有ロック、内部ランタイムの場合はランタイムの
   * アクティビティゲート、そして「開いている」ことを確認した世代ガード（generation guard）で、
   * その確認とこの呼び出しの間に `await` を挟まないこと——あるいはスタンドアロン
   * セッションならスタンドアロンサービスのプロンプト配送。
   */
  sessionId: string;
  /** The prompt's content blocks, already validated. （検証済みのプロンプトのコンテンツブロック） */
  prompt: unknown[];
  /** The rest of the bridge request (see {@link classifyPromptRequest}). （ブリッジに渡すリクエストの残り部分。classifyPromptRequest を参照） */
  request: Record<string, unknown>;
  classification: SessionPromptClassification;
  /** Non-empty, at most {@link PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH} characters. （空でなく、PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH 文字以下であること） */
  idempotencyKey?: string;
  requestDeadlineMs?: number;
  clientId?: string;
  delivery?: ReturnType<typeof parseChannelDelivery>;
  signal?: AbortSignal;
  /**
   * Runs with the new promptId once the admission is past the dedupe check
   * and the session's cursor reads, just before the enqueue.
   *
   * 日本語
   * 受け付けが重複チェックとセッションのカーソル読み取りを通過した後、キュー投入の直前に、
   * 新しい promptId を引数にして呼ばれる。
   */
  onPromptId?: (promptId: string) => void;
  turnSkillLease?: string;
  skillDigest?: string;
  sessionSkillEffectsChecked?: true;
  skillPromptHash?: string;
  extensionGeneration?: number;
  onPromptAdmitted?: () => void;
}

// 【補足】受け付け結果の型。`{共通部分} & (A | B)` という交差型（intersection）と
// ユニオン型の組み合わせで、`deduplicated` が true（重複で既存結果を返した）なら
// settled を持たず、false（新規受け付け）なら settled を持つ、という形を表現している。
// lastEventId/eventEpoch はクライアントが SSE の再開位置を決めるためのカーソル。
// `ReturnType<AcpSessionBridge['getSessionLastEventId']>` はメソッドの戻り値型を参照する書き方。
export type SessionPromptAdmission = {
  skillDigest?: string;
  sessionSkillEffectsChecked?: true;
  extensionGeneration?: number;
} & (
  | {
      deduplicated: true;
      promptId: string;
      lastEventId: ReturnType<AcpSessionBridge['getSessionLastEventId']>;
      eventEpoch: ReturnType<AcpSessionBridge['getSessionEventEpoch']>;
    }
  | {
      deduplicated: false;
      promptId: string;
      lastEventId: ReturnType<AcpSessionBridge['getSessionLastEventId']>;
      eventEpoch: ReturnType<AcpSessionBridge['getSessionEventEpoch']>;
      /** Settles, never rejecting, once the turn has finished either way. （ターンが成功・失敗いずれかで終わると解決する。reject はしない） */
      settled: Promise<void>;
    }
);

/**
 * Admit a prompt into a live session: deduplicate a repeated idempotency
 * key, enqueue the turn with the caller's classification, remember the
 * key, and run the PR-binding backfill for a local user's prompt. Used by
 * `POST /session/:id/prompt`, and callable in-process with a
 * classification the caller decides.
 *
 * Synchronous on purpose: the dedupe check, the enqueue and remembering the
 * key happen with no `await` in between, so a concurrent retry cannot slip
 * past the check. A pre-admission failure throws; the delivery
 * authorization is minted just before the enqueue and revoked when it
 * throws. An empty key or one longer than
 * {@link PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH} is a caller error and throws
 * before anything happens.
 *
 * 日本語
 * 生存中のセッションにプロンプトを受け付ける: 繰り返された冪等性キーを重複排除し、
 * 呼び出し元の分類付きでターンをキューに投入し、キーを記憶し、ローカルユーザーの
 * プロンプトであれば PR バインディングのバックフィルを実行する。
 * `POST /session/:id/prompt` から使われ、呼び出し側が分類を決めたうえでプロセス内からも
 * 呼び出せる。
 *
 * 意図的に同期関数にしている: 重複チェック、キュー投入、キーの記憶の間に `await` が
 * 一切無いので、並行する再試行がチェックをすり抜けることはない。受け付け前の失敗は
 * 例外として投げられる。配信認可はキュー投入の直前に発行され、投入が例外を投げたら
 * 取り消される。空のキーや PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH より長いキーは
 * 呼び出し側のエラーであり、何かが起こる前に例外を投げる。
 *
 * 【補足】Node.js はシングルスレッドのイベントループなので、`await` の無い同期区間は
 * 他の処理に割り込まれない。これがロックを使わずに「チェック→投入→記憶」を原子的に
 * 行える理由（Java ならロックや synchronized が必要になる場面）。
 * ターンの完了は戻り値の `settled`（Promise）で非同期に通知される。
 */
export function admitSessionPrompt(
  deps: SessionPromptAdmissionDeps,
  input: SessionPromptAdmissionInput,
): SessionPromptAdmission {
  const { runtime, sessionId, idempotencyKey, clientId, delivery } = input;
  const { daemonLog } = deps;
  const ownerBridge = runtime.bridge;
  if (
    idempotencyKey !== undefined &&
    (idempotencyKey.length === 0 ||
      idempotencyKey.length > PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH)
  ) {
    throw new RangeError(
      `idempotencyKey must be a non-empty string of at most ${PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
    );
  }
  const promptId = crypto.randomUUID();
  if (idempotencyKey !== undefined) {
    const receipt = findPromptReceipt(sessionId, idempotencyKey);
    if (receipt !== undefined) {
      // A retry of an already-admitted event (lost acceptance mark or
      // lost 202 on the caller side): return the original admission
      // without enqueueing a second turn — and before any delivery
      // authorization is minted for the unused new promptId. The
      // pinned receipt preserves its pre-enqueue cursor so terminal events
      // remain replayable after a lost response.
      //
      // 日本語
      // 受け付け済みイベントの再試行（呼び出し側で受理記録か 202 が失われた）: 2 つ目の
      // ターンを投入せずに元の受け付け結果を返す——しかも、使われない新しい promptId に
      // 配信認可を発行する前に。固定された受領証はキュー投入前のカーソルを保持しているので、
      // レスポンスが失われた後でもターン終了イベントを再生できる。
      return {
        deduplicated: true,
        promptId: receipt.promptId,
        skillDigest: receipt.skillDigest,
        sessionSkillEffectsChecked: receipt.sessionSkillEffectsChecked,
        extensionGeneration: receipt.extensionGeneration,
        ...(receipt.replayCursor ?? {
          lastEventId: ownerBridge.getSessionLastEventId(sessionId),
          eventEpoch: ownerBridge.getSessionEventEpoch(sessionId),
        }),
      };
    }
  }
  const { classification } = input;

  const lastEventId = ownerBridge.getSessionLastEventId(sessionId);
  // Epoch token paired with the cursor above: a client that seeds its
  // SSE resume position from this 202 must also learn the bus epoch so
  // a daemon restart in between is detected (DAEMON-001).
  // 上のカーソルと対になるエポック（epoch）トークン: この 202 から SSE の再開位置を
  // 決めるクライアントは、バスのエポックも知る必要がある。そうすれば、その間に起きた
  // デーモン再起動を検出できる（DAEMON-001）。
  const eventEpoch = ownerBridge.getSessionEventEpoch(sessionId);
  input.onPromptId?.(promptId);
  // Minted after everything above that can throw (the cursor getters
  // throw for a session that has just closed), so only the enqueue below
  // can fail with an authorization outstanding, and that path revokes it.
  //
  // 日本語
  // 例外を投げうる上の処理（カーソルの getter は閉じたばかりのセッションで例外を投げる）が
  // すべて終わった後に発行する。こうすれば、認可が発行済みのまま失敗しうるのは下の
  // キュー投入だけになり、その経路では認可を取り消す。
  if (delivery && deps.channelDeliveryAuthorizations) {
    deps.channelDeliveryAuthorizations.authorizePrompt(runtime.workspaceCwd, {
      sessionId,
      deliveryId: promptId,
      target: delivery.target,
    });
  }

  // The effective deadline (server cap ∩ request override) is passed
  // to the bridge, which owns the deadline race: it publishes the
  // formal `turn_error{code:'prompt_deadline_exceeded'}` terminal,
  // releases the per-session FIFO, and best-effort cancels the agent.
  // A route-side timer can't do any of that — it could only abort
  // this request's signal.
  //
  // 日本語
  // 実効的な締め切り（サーバーの上限とリクエストでの上書きの小さい方）をブリッジに渡す。
  // 締め切りとの競争（race）はブリッジが受け持つ: 正式な
  // `turn_error{code:'prompt_deadline_exceeded'}` の終端イベントを発行し、セッションごとの
  // FIFO を解放し、エージェントをベストエフォートでキャンセルする。ルート側のタイマーでは
  // そのどれもできない——このリクエストのシグナルを中断（abort）できるだけである。
  const effectiveDeadlineMs = resolvePromptDeadlineMs(
    deps.promptDeadlineMs,
    input.requestDeadlineMs,
  );

  let promptPromise: ReturnType<AcpSessionBridge['sendPrompt']>;
  // Tracks whether the bridge actually enqueued the prompt. The
  // admission contract throws every reachable pre-enqueue failure
  // synchronously; the admission signal remains the type-agnostic
  // defense-in-depth way to tell a non-admission apart from a turn
  // that was admitted and then failed (a custom bridge could still
  // reject deferred; prompt shape validation is pre-validated here).
  //
  // 日本語
  // ブリッジが実際にプロンプトをキューに投入したかを追跡する。受け付けの契約では、
  // 到達しうるキュー投入前の失敗はすべて同期的に例外を投げる。それでも受け付けシグナルは、
  // 「受け付けられなかった」ことと「受け付けられた後に失敗したターン」とを区別するための、
  // 型に依存しない多層防御（defense-in-depth）として残している（カスタムブリッジは遅延して
  // reject する可能性があり、プロンプトの形状はここで事前に検証済み）。
  // 【補足】ブリッジが onPromptAdmitted コールバックを呼んだ時点で true になる。
  let promptAdmitted = false;
  try {
    promptPromise = ownerBridge.sendPrompt(
      sessionId,
      {
        ...input.request,
        sessionId,
        prompt: input.prompt,
      } as Parameters<AcpSessionBridge['sendPrompt']>[1],
      input.signal,
      {
        ...(clientId !== undefined ? { clientId } : {}),
        promptId,
        userPrompt: true,
        ...(input.turnSkillLease
          ? { turnSkillLease: input.turnSkillLease }
          : {}),
        ...(effectiveDeadlineMs !== undefined
          ? { deadlineMs: effectiveDeadlineMs }
          : {}),
        ...(classification.promptDisplayText !== undefined
          ? { promptDisplayText: classification.promptDisplayText }
          : {}),
        ...(classification.submittedPrompt !== undefined
          ? { submittedPrompt: classification.submittedPrompt }
          : {}),
        ...(classification.channelPrompt ? { channelPrompt: true } : {}),
        ...(classification.channelWorkflowOrigin
          ? { channelWorkflowOrigin: classification.channelWorkflowOrigin }
          : {}),
        ...(delivery !== undefined
          ? {
              channelDelivery: {
                deliveryId: promptId,
                target: delivery.target,
              },
            }
          : {}),
        onPromptAdmitted: () => {
          promptAdmitted = true;
          input.onPromptAdmitted?.();
        },
      },
    );
  } catch (err) {
    // 【補足】同期的な受け付け失敗（キュー満杯、不正なクライアント ID 等）: 先に発行した
    // 配信認可を取り消し、既知のエラーなら警告ログを出してから呼び出し元へ再 throw する
    // （ルート側がそれを HTTP エラーに変換する）。
    deps.channelDeliveryAuthorizations?.revokePrompt(
      runtime.workspaceCwd,
      sessionId,
      promptId,
    );
    if (daemonLog && err instanceof PromptQueueFullError) {
      daemonLog.warn('prompt admission rejected: queue full', {
        sessionId,
        promptId,
        ...(clientId !== undefined ? { clientId } : {}),
        limit: err.limit,
        pendingCount: err.pendingCount,
      });
    }
    if (daemonLog && err instanceof InvalidClientIdError) {
      daemonLog.warn('prompt admission rejected: invalid client id', {
        sessionId,
        promptId,
        ...(clientId !== undefined ? { clientId } : {}),
      });
    }
    throw err;
  }
  if (idempotencyKey !== undefined) {
    // sendPrompt returned without a synchronous admission throw:
    // remember the key BEFORE any await so a concurrent retry cannot
    // slip past the check above (the whole check-admit-remember
    // sequence is synchronous). A deferred pre-admission rejection
    // forgets it again in the failure handler below.
    //
    // 日本語
    // sendPrompt は同期的な受け付け例外なしに戻った: どの await よりも前にキーを記憶し、
    // 並行する再試行が上のチェックをすり抜けられないようにする（チェック→受け付け→記憶
    // の一連の流れ全体が同期的）。遅延した受け付け前の拒否があれば、下の失敗ハンドラで
    // 再びキーを忘れる。
    rememberPromptIdempotencyKey(sessionId, idempotencyKey, {
      promptId,
      skillDigest: input.skillDigest,
      sessionSkillEffectsChecked: input.sessionSkillEffectsChecked,
      extensionGeneration: input.extensionGeneration,
      skillPromptHash: input.skillPromptHash,
      ...(input.skillDigest
        ? { replayCursor: { lastEventId, eventEpoch } }
        : {}),
    });
  }

  // A `/review` or `/verify-pr` prompt binds the PR to this session as
  // soon as the turn is admitted, instead of waiting for an on-demand
  // backfill sweep. Off the prompt path: a failed bind never affects
  // the turn.
  //
  // 日本語
  // `/review` や `/verify-pr` のプロンプトは、オンデマンドのバックフィル一括処理を待たずに、
  // ターンが受け付けられた時点で PR をこのセッションにバインドする。プロンプトの処理経路
  // からは切り離されている: バインドが失敗してもターンには影響しない。
  // 【補足】`void promise.then(...).catch(...)` は「結果を待たずに投げっぱなし（fire-and-forget）
  // にする」ことを明示する書き方。`void` を付けるのは未処理 Promise の lint 警告を避けるため。
  if (
    runtime.trusted &&
    !classification.channelPrompt &&
    !classification.requestedChannelPrompt
  ) {
    // Only the prompt the user typed is a source: take the first text
    // block. Later blocks can carry @-imported file content whose
    // line-leading examples would forge a binding; a channel-relayed
    // turn is an external sender's message, not the local user's.
    //
    // 日本語
    // 情報源になるのはユーザーが入力したプロンプトだけ: 最初のテキストブロックを採る。
    // 後続のブロックには @ でインポートされたファイル内容が入ることがあり、その行頭の
    // 例示がバインディングを偽造しかねない。チャネルからリレーされたターンは外部送信者の
    // メッセージであって、ローカルユーザーのものではない。
    const firstTextBlock = input.prompt.find(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        (item as Record<string, unknown>)['type'] === 'text',
    ) as Record<string, unknown> | undefined;
    const promptText =
      typeof firstTextBlock?.['text'] === 'string'
        ? (firstTextBlock['text'] as string)
        : undefined;
    if (promptText !== undefined) {
      void bindSessionPrsFromPromptCommand(runtime, sessionId, promptText, {
        archiveCoordinator: deps.archiveCoordinator,
      })
        .then((result) => {
          if (!result) return;
          // A `--repo` decline is a policy outcome, not a failure, but
          // it still has to reach the log: a badge missing because the
          // number named another repository is otherwise
          // indistinguishable from one that never resolved.
          //
          // 日本語
          // `--repo` による辞退は失敗ではなくポリシー上の結果だが、それでもログには残す
          // 必要がある: 番号が別リポジトリを指していたためにバッジが出ないケースは、
          // そうしなければ「解決できなかった」ケースと区別がつかない。
          if (result.writeErrors || result.unresolved || result.repoDeclined) {
            daemonLog?.warn('session PR bind incomplete', {
              sessionId,
              unresolved: result.unresolved,
              repoDeclined: result.repoDeclined,
              writeErrors: result.writeErrors,
              overLimit: result.overLimit,
            });
          }
        })
        .catch((error) => {
          // 【補足】ワークスペース世代の終了やデーモンのドレイン中は想定内の中断なので
          // ログを出さずに無視する。
          if (
            error instanceof WorkspaceGenerationClosedError ||
            error instanceof DaemonDrainingError
          ) {
            return;
          }
          daemonLog?.warn('session PR bind failed', {
            sessionId,
            error: describePromptTurnFailure(error),
          });
        });
    }
  }

  // 【補足】ターン完了を監視する Promise チェーン。`.then(成功時, 失敗時)` の 2 引数形式で
  // 結果をログに記録し、`.finally` で猶予時間後に配信認可を取り消すタイマーを設定する
  // （`unref()` はこのタイマーがプロセス終了を妨げないようにする Node.js の機能）。
  // 最後の `.catch(() => {})` で settled が決して reject しないことを保証する。
  const settled = promptPromise
    .then(
      () => {
        if (daemonLog) {
          daemonLog.info('prompt turn completed', {
            sessionId,
            promptId,
            clientId,
          });
        }
      },
      (err) => {
        // A rejection WITHOUT the admission signal means the prompt
        // was never enqueued (a deferred pre-admission check rejected
        // it). The remembered key must be removed, or a retry would
        // dedupe into a phantom admission and silently lose the
        // event. Turn failures (the prompt WAS admitted) keep their
        // key. Every reachable pre-admission check in the bridge now
        // throws synchronously (the reserved standalone
        // working-directory check included), so the route answers
        // non-202 before the relay can consume a phantom acceptance;
        // this forget stays as defense-in-depth for a bridge that
        // still rejects deferred, where the CURRENT delivery is
        // already consumed by the caller and only subsequent retries
        // can be protected.
        //
        // 日本語
        // 受け付けシグナル「なし」の拒否は、プロンプトが一度もキューに入らなかったことを
        // 意味する（遅延した受け付け前チェックが拒否した）。記憶したキーを削除しなければ、
        // 再試行は存在しない受け付けへと重複排除され、イベントが黙って失われる。
        // ターンの失敗（プロンプトは受け付けられていた）ではキーを残す。ブリッジ内の
        // 到達しうる受け付け前チェックは現在すべて同期的に例外を投げる（予約済みの
        // スタンドアロン作業ディレクトリのチェックも含む）ので、リレーが幻の受理を
        // 消費する前にルートは 202 以外を返す。この削除は、まだ遅延 reject するブリッジに
        // 対する多層防御として残している。その場合、現在の配信はすでに呼び出し側に
        // 消費されており、守れるのは以降の再試行だけである。
        if (idempotencyKey !== undefined && !promptAdmitted) {
          forgetPromptIdempotencyKey(sessionId, idempotencyKey, promptId);
        }
        if (daemonLog) {
          daemonLog.warn(
            `prompt turn failed: ${describePromptTurnFailure(err)}`,
            { sessionId, promptId, clientId },
          );
        }
      },
    )
    .finally(() => {
      if (delivery && deps.channelDeliveryAuthorizations) {
        const revokeTimer = setTimeout(() => {
          deps.channelDeliveryAuthorizations?.revokePrompt(
            runtime.workspaceCwd,
            sessionId,
            promptId,
          );
        }, CHANNEL_DELIVERY_AUTHORIZATION_GRACE_MS);
        revokeTimer.unref();
      }
    })
    .catch(() => {});

  if (daemonLog) {
    daemonLog.info('prompt enqueued', { sessionId, promptId, clientId });
  }
  return {
    deduplicated: false,
    promptId,
    skillDigest: input.skillDigest,
    sessionSkillEffectsChecked: input.sessionSkillEffectsChecked,
    extensionGeneration: input.extensionGeneration,
    lastEventId,
    eventEpoch,
    settled,
  };
}
