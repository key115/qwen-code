/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live-turn driver for the OpenTUI backend (Batch 6): wraps
 * {@link livePromptEvents} in a React hook that folds stream events into
 * {@link LiveHistoryItem}s, tracks scheduler confirmation requests, supports
 * Esc-interrupt, and queues prompts submitted mid-turn.
 *
 * Mid-turn input semantics (ink useGeminiStream parity): a prompt submitted
 * while a turn is in flight is queued; queued texts drain at the next tool
 * boundary as genuine steering content (`drainSteering`), and whatever is
 * still queued when the turn ends becomes the next turn — so user input is
 * never silently dropped.
 *
 * `@path` mentions are expanded where a prompt enters the stream
 * ({@link livePromptEvents}), never here: an idle submit, queued text that
 * becomes the next turn, and text drained as in-flight steering all reach the
 * model with file content, while the transcript keeps what was typed. A
 * steering resolution the user interrupts mid-read hands its texts back to this
 * queue instead of dropping them.
 *
 * 日本語
 * OpenTUI バックエンドのライブターン駆動部（Batch 6）: {@link livePromptEvents} を React フックで包み、
 * ストリームイベントを {@link LiveHistoryItem} に畳み込み（fold）、スケジューラーからの確認要求を追跡し、
 * Esc による中断をサポートし、ターン途中に送信されたプロンプトをキューに積む。
 *
 * ターン途中の入力の扱い（Ink の useGeminiStream と同等）: ターン実行中に送信されたプロンプトは
 * キューに積まれる。キューのテキストは次のツール境界で本物の誘導（steering）内容として取り出され
 * （`drainSteering`）、ターン終了時にまだキューに残っているものは次のターンになる — そのため
 * ユーザー入力が黙って捨てられることはない。
 *
 * `@path` メンションの展開はプロンプトがストリームに入る箇所（{@link livePromptEvents}）で行い、
 * ここでは行わない: アイドル時の送信、次ターンになるキューのテキスト、実行中の誘導として取り出された
 * テキストのいずれもファイル内容付きでモデルに届き、トランスクリプトには入力したとおりの文字列が残る。
 * 読み込み途中でユーザーが中断した誘導の解決処理は、テキストを捨てずにこのキューへ返す。
 */
// 【補足】このファイルの役割: OpenTUI 版 UI における「1 回の会話ターン（ユーザー入力 → LLM 応答 →
// ツール実行 → …）」の制御中枢。React フック useOpenTuiLiveTurn() が OpenTuiLiveTurn オブジェクト
// （items / streaming / submit / interrupt など）を返し、UI はこれを通じて LLM とやり取りする。
// - 呼び出し元: start-opentui-ui.tsx（useOpenTuiLiveTurn / foldBatch）、opentui-app-shell.tsx
//   （goalOwnsSessionTurns）。
// - 呼び出し先: live-session.ts の livePromptEvents()（LLM へのストリーミング送信とツール実行の
//   非同期イテレーター）、live-session-model.ts の foldLiveEvent()（イベント → 表示項目の変換）、
//   input-submission.ts（キュー/下書きの復元）、services/interactive-mod-session.ts（Mod のフック）。
// - 状態の多くは useRef（再描画を起こさない同期的な値）で持ち、表示に必要な分だけ useState に
//   ミラーしている。Java で言えば「ref = フィールド、state = 変更通知付きプロパティ」に近い。

import type { RestoreToolResponseBinding } from '../utils/restore-tool-response.js';
import {
  collapseRewrite,
  REWRITE_CHANGED_PASTE,
  expandPendingPastePlaceholders,
  framePasteExpansion,
} from '../utils/paste-placeholders.js';
import { isSlashCommand } from '../utils/commandUtils.js';
import { stripSuppressOnRestore } from '../utils/resumeHistoryUtils.js';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { readFileSync } from 'node:fs';
import { ShellExecutionService } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { LoopReason } from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  MessageSenderType,
  type Logger,
} from '@qwen-code/qwen-code-core/core/logger.js';
import {
  collectText,
  normalizeParts,
} from '@qwen-code/qwen-code-core/services/visionBridge/image-part-utils.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { goalRequiresExactPermit } from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import type { Part, PartListUnion } from '@google/genai';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { DualOutputBridge } from '../../dualOutput/DualOutputBridge.js';
import {
  foldLiveEvent,
  settleOpenTools,
  snapshotCanonicalHistory,
  allocateCanonicalHistoryId,
  type LiveHistoryItem,
} from './live-session-model.js';
import {
  getInteractiveModSession,
  MODS_FAILED_TO_INITIALIZE,
} from '../../services/interactive-mod-session.js';
import type { ModTurn } from '../../services/mod-session.js';
import {
  frameModPrompt,
  modPromptRow,
} from '../../services/mod-prompt-frame.js';
import type { ModQueuedPrompt } from '@qwen-code/qwen-code-core/mods/types.js';
import {
  livePromptEvents,
  nextLivePromptId,
  type OpenTuiSteeringSubmission,
  type WaitingCallInfo,
  type ExecutingShellCall,
  type PreparedLiveRequest,
} from './live-session.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import {
  restoreInputSubmissions,
  type OpenTuiRestoredDraft,
  type OpenTuiInputSubmission,
  type OpenTuiCancelSettled,
} from './input-submission.js';

const debugLogger = createDebugLogger('OPENTUI_LIVE_TURN');

/** Extension → MIME for composer attachments (core SUPPORTED subset). （入力欄の添付ファイル用の拡張子 → MIME タイプ対応表。core がサポートする形式のサブセット） */
const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  tiff: 'image/tiff',
  webp: 'image/webp',
  heic: 'image/heic',
};

/**
 * Converts pasted/composer image paths into inlineData parts. Unreadable or
 * unsupported paths come back as notices so nothing disappears silently.
 *
 * 日本語
 * 貼り付け/入力欄の画像パスを inlineData パート（LLM に送るマルチモーダル入力の 1 要素）に変換する。
 * 読めない・非対応のパスは通知メッセージとして返すので、何も黙って消えない。
 * 【補足】ファイルは同期的に読み込み（readFileSync）、Base64 文字列にして埋め込む。
 * 戻り値の notices は submit() 内で warning 行としてトランスクリプトに表示され、その場合は送信を中止する。
 */
export function imagePathsToParts(imagePaths: readonly string[]): {
  parts: Part[];
  notices: string[];
} {
  const parts: Part[] = [];
  const notices: string[] = [];
  for (const path of imagePaths) {
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    const mimeType = IMAGE_MIME_BY_EXTENSION[ext];
    if (!mimeType) {
      notices.push(`Unsupported image type: ${path}`);
      continue;
    }
    try {
      const data = readFileSync(path).toString('base64');
      parts.push({ inlineData: { mimeType, data } });
    } catch {
      notices.push(`Could not read image: ${path}`);
    }
  }
  return { parts, notices };
}

export interface UseOpenTuiLiveTurnOptions {
  config: Config;
  dualOutput?: DualOutputBridge | null;
  logger?: Logger | null;
  /**
   * Gets back a prompt the Mods' `prompt.submit` hooks dropped, or one Esc
   * cancelled while they ran without a composer to settle with.
   *
   * 日本語
   * Mod の `prompt.submit` フックが破棄したプロンプト、またはフック実行中に（受け取る入力欄が無い
   * 状態で）Esc でキャンセルされたプロンプトを受け取って戻すコールバック。
   * 【補足】start-opentui-ui.tsx が入力欄への下書き復元に使う。
   */
  onPromptReturned?: (submission: OpenTuiInputSubmission) => void;
}

/**
 * Options a `submit_prompt` dispatcher outcome carries into the turn
 * (ink SubmitPromptResult parity): per-turn model override, context-file
 * memory refresh, and the post-turn callback.
 *
 * 日本語
 * スラッシュコマンドのディスパッチャーが返す `submit_prompt` 結果がターンに持ち込むオプション
 * （Ink の SubmitPromptResult と同等）: ターン単位のモデル上書き、コンテキストファイル（メモリ）の
 * 再読み込み、ターン完了後のコールバックなど。
 * 【補足】全フィールドが省略可能（`?:`）。通常の入力送信では submittedPrompt や displayText など
 * 一部だけが設定される。
 */
export interface OpenTuiSubmitOptions {
  promptId?: string;
  toolCall?: {
    name: string;
    args: Record<string, unknown>;
    restoreResponseBinding?: RestoreToolResponseBinding;
  };
  deferUntilIdle?: boolean;
  modelOverride?: string;
  refreshContextFilesOnWrite?: boolean;
  onComplete?: () => Promise<void>;
  /**
   * Raw typed text for `UserPromptSubmit` provenance. Set by the composer
   * submit and by the follow-on turn built from the mid-turn queue; a slash
   * command's `submit_prompt` outcome carries generated content, which ink
   * also submits without provenance.
   *
   * 日本語
   * `UserPromptSubmit`（フックイベント）の出所情報として使う、ユーザーが入力したままの生テキスト。
   * 入力欄からの送信と、ターン途中のキューから組み立てた後続ターンで設定される。スラッシュコマンドの
   * `submit_prompt` 結果は生成された内容を運ぶので、Ink と同様に出所情報なしで送信する。
   */
  submittedPrompt?: string;
  promptHook?: OpenTuiSteeringSubmission['promptHook'];
  humanInput?: HumanPromptInput;
  hasUnknownInput?: boolean;
  displayText?: string;
  pasteExpansions?: ReadonlyMap<string, string>;
  restoredDraft?: OpenTuiRestoredDraft;
  /**
   * The transcript already holds the user row for this submit, because the
   * dispatcher echoed the typed invocation. Set by a `submit_prompt` outcome:
   * its content is generated, never typed, and ink's `submit_prompt` case
   * returns before adding a USER history item for it.
   *
   * 日本語
   * ディスパッチャーが入力されたコマンドをエコー済みなので、この送信のユーザー行はすでに
   * トランスクリプトにある。`submit_prompt` 結果で設定される: その内容は生成されたもので入力された
   * ものではなく、Ink の `submit_prompt` 分岐も USER 履歴項目を追加する前に return する。
   * 【補足】true のときはユーザー行の二重表示を避けるため userRow を追加しない。
   */
  invocationEchoed?: boolean;
  /**
   * What the Mods' `prompt.submit` hooks attached to a `?`-form command that
   * starts this turn; it rides the turn's first send.
   *
   * 日本語
   * このターンを開始する `?` 形式のコマンドに Mod の `prompt.submit` フックが添付した内容。
   * ターンの最初の送信に同乗して LLM に送られる。
   */
  promptContext?: readonly string[];
  /** The prompt a Mod submitted with `$.prompt.submit` that the turn runs. （このターンが実行する、Mod が `$.prompt.submit` で投入したプロンプト） */
  modPrompt?: ModQueuedPrompt;
}

// 【補足】フォアグラウンドで実行中のシェルコマンドの所有者情報。callId（ツール呼び出し ID）、
// pid（OS プロセス ID）、turn（どのターンのものか）で特定し、古いターンへの誤操作を防ぐ。

export interface ForegroundShellOwner {
  callId: string;
  pid: number;
  turn: number;
}

// 【補足】useOpenTuiLiveTurn() の戻り値。UI 側（start-opentui-ui.tsx、input-prompt.tsx 等）が
// 読む状態と、呼び出す操作メソッドの集合。
export interface OpenTuiLiveTurn {
  items: readonly LiveHistoryItem[];
  streaming: boolean;
  /**
   * Output characters streamed so far this turn. A ref so per-delta events
   * never re-render the transcript; the loading indicator polls it.
   *
   * 日本語
   * このターンでこれまでにストリーミングされた出力文字数。差分イベントごとにトランスクリプトを
   * 再描画しないよう ref にしている。ローディング表示がこれを定期的に読みに行く（ポーリング）。
   */
  streamingCharsRef: RefObject<number>;
  /** False while waiting on the API (↑), true once content arrives (↓). （API の応答待ちの間は false（↑）、内容が届き始めたら true（↓）） */
  isReceivingContent: boolean;
  /** Scheduler calls parked in awaiting_approval, awaiting a dialog. （awaiting_approval で止まっていて、確認ダイアログを待っているスケジューラーのツール呼び出し） */
  waitingCalls: readonly WaitingCallInfo[];
  foregroundShell: ForegroundShellOwner | null;
  promoteShellToBackground(): boolean;
  writeShellInput(owner: ForegroundShellOwner, input: string): boolean;
  resizeShell(
    owner: ForegroundShellOwner,
    columns: number,
    rows: number,
  ): boolean;
  scrollShell(owner: ForegroundShellOwner, lines: number): boolean;
  /** Mid-turn queued prompts, oldest first (composer badge + Esc pop-back). （ターン途中にキューに積まれたプロンプト。古い順（入力欄のバッジ表示と Esc での取り戻しに使う）） */
  messageQueue: readonly string[];
  /** Pops composer submissions back together; generated turns stay queued. （入力欄から送信されたものをまとめて取り出して戻す。生成されたターンはキューに残す） */
  popQueue(): OpenTuiInputSubmission | null;
  /**
   * Submits a prompt (or queues it when a turn is in flight). A
   * `submit_prompt` outcome's per-turn options travel in `options`.
   *
   * 日本語
   * プロンプトを送信する（ターン実行中ならキューに積む）。`submit_prompt` 結果のターン単位の
   * オプションは `options` で渡す。
   * 【補足】content の型 PartListUnion は @google/genai の「文字列 / Part / Part 配列」のユニオン型。
   */
  submit(
    content: PartListUnion,
    imagePaths?: readonly string[],
    options?: OpenTuiSubmitOptions,
  ): boolean;
  /**
   * Runs the next prompt a Mod submitted with `$.prompt.submit` as a turn of
   * its own. False when a turn is in flight or no prompt waits.
   *
   * 日本語
   * Mod が `$.prompt.submit` で投入した次のプロンプトを、独立したターンとして実行する。
   * ターン実行中、または待機中のプロンプトが無い場合は false。
   */
  runModPrompt(): boolean;
  /** Aborts the in-flight turn (Esc). （実行中のターンを中断する（Esc）） */
  interrupt(onSettled?: OpenTuiCancelSettled): void;
  retryLastPrompt(): void;
  notifyInputProcessed(): void;
  scheduleTool(
    name: string,
    args: Record<string, unknown>,
    restoreResponseBinding?: RestoreToolResponseBinding,
  ): boolean;
  isCurrentHistory(snapshot: readonly LiveHistoryItem[]): boolean;
  rewindTranscript(userId: string): readonly LiveHistoryItem[] | undefined;
  /** Replaces the transcript from a replay batch (session switch/resume). （再生用のイベント一式からトランスクリプトを置き換える（セッション切替/再開時）） */
  resetTranscript(events: readonly OpenTuiStreamEvent[]): void;
  /** Folds one externally produced event (update notices, startup warnings). （外部で生成されたイベント 1 件を畳み込む（更新通知、起動時の警告など）） */
  applyEvent(event: OpenTuiStreamEvent): readonly LiveHistoryItem[] | undefined;
  /** Drops a waiting call after its dialog settled. （確認ダイアログが決着した待機中の呼び出しを一覧から外す） */
  settleWaitingCall(callId: string): void;
}

// 【補足】キュー内の 1 件。turnOptions はその入力が後続ターンになったときに使うオプション、
// generated は入力欄ではなく生成された（スラッシュコマンド等の）ターンであることを示す。
interface QueuedSubmission extends OpenTuiSteeringSubmission {
  turnOptions?: OpenTuiSubmitOptions;
  generated?: boolean;
}

/** The transcript row for a prompt the person typed. （ユーザーが入力したプロンプトのトランスクリプト行（'user' イベント）を作る） */
// 【補足】表示は displayText（貼り付けプレースホルダー入り）を優先し、貼り付け展開がある場合は
// 履歴呼び出し用の recallText（展開済み）も付ける。`...(cond ? {...} : {})` は条件付きでプロパティを足す慣用句。
function userRow(
  entry: Pick<
    OpenTuiInputSubmission,
    'text' | 'displayText' | 'pasteExpansions'
  >,
  promptId: string,
): OpenTuiStreamEvent {
  const text = entry.displayText ?? entry.text;
  return {
    type: 'user',
    text,
    ...(entry.pasteExpansions?.size
      ? {
          recallText: expandPendingPastePlaceholders(
            text,
            entry.pasteExpansions,
          ),
        }
      : {}),
    promptId,
    sentToModel: true,
  };
}

/**
 * Slash-form text, which neither the Mods' hooks nor their startup hold. Text
 * sent with attached images is a prompt whatever its form: the shell sends it
 * to the model without dispatching it as a command.
 *
 * 日本語
 * スラッシュ形式（`/xxx`）のテキストかどうか。これは Mod のフックも Mod の起動待ちも保留しない。
 * 画像付きで送られたテキストは、形式に関わらずプロンプトとして扱う: シェル（UI）はそれをコマンドとして
 * ディスパッチせずにモデルに送る。
 */
function isSlashForm(
  entry: Pick<OpenTuiInputSubmission, 'text' | 'displayText' | 'imagePaths'>,
): boolean {
  if (entry.imagePaths?.length) return false;
  return isSlashCommand((entry.displayText ?? entry.text).trim());
}

/** Folds a replay batch into a fresh item list (single commit). （再生用イベント一式を新しい項目リストに畳み込む（1 回の確定で反映）） */
// 【補足】start-opentui-ui.tsx がセッション再開時の履歴表示に使う。foldLiveEvent は不変更新（毎回新しい配列を返す）。
export function foldBatch(
  events: readonly OpenTuiStreamEvent[],
): readonly LiveHistoryItem[] {
  let items: readonly LiveHistoryItem[] = [];
  for (const ev of events) items = foldLiveEvent(items, ev);
  return items;
}

/**
 * True while a Goal owns the session's turns: core would run any
 * `UserQuery` sent now as the person's Goal turn, so a Mod's prompt, which
 * is neither the person's words nor a turn the Goal asked for, waits.
 *
 * 日本語
 * Goal（目標駆動の自律実行機能）がセッションのターンを握っている間は true。今 `UserQuery` を送ると
 * core はそれをユーザーの Goal ターンとして実行してしまうため、ユーザー自身の言葉でも Goal が
 * 求めたターンでもない Mod のプロンプトは待たされる。
 * 【補足】呼び出し元: opentui-app-shell.tsx（Mod プロンプトを実行してよいかの判定）。
 */
export function goalOwnsSessionTurns(config: Config): boolean {
  try {
    return goalRequiresExactPermit(config.getGoalRuntime().getSnapshot());
  } catch {
    // The Goal runtime is optional (early initialization, persistence off).
    // Goal ランタイムは必須ではない（初期化の早い段階や、永続化が無効な場合は存在しない）。
    return false;
  }
}

// 【補足】OpenTUI のライブターンを管理する React フック本体。主な流れ:
//  1) submit() で入力を受け取る（ターン実行中なら queueRef に積む）
//  2) runTurn() が livePromptEvents() の非同期イテレーターを回し、届いたイベントを apply() で
//     itemsRef に畳み込んで再描画する
//  3) ツール境界では drainQueue() でキュー内容を steering として LLM に差し込む
//  4) ターン終了時、残ったキューは次のターンとして自動送信される
//  5) interrupt() は AbortController.abort() でターンを中断する
// 呼び出し元: start-opentui-ui.tsx（アプリ全体で 1 回だけ使う）。
export function useOpenTuiLiveTurn(
  options: UseOpenTuiLiveTurnOptions,
): OpenTuiLiveTurn {
  const { config, dualOutput, logger } = options;
  // 【補足】コールバックを ref に入れて毎回更新するのは、useCallback 内で古いクロージャ
  // （stale closure）を参照しないための React の定番パターン。
  const onPromptReturnedRef = useRef(options.onPromptReturned);
  onPromptReturnedRef.current = options.onPromptReturned;
  const [items, setItems] = useState<readonly LiveHistoryItem[]>([]);
  const itemsRef = useRef<readonly LiveHistoryItem[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [waitingCalls, setWaitingCalls] = useState<readonly WaitingCallInfo[]>(
    [],
  );
  const queueRef = useRef<QueuedSubmission[]>([]);
  // queueRef stays the synchronous source — a turn drains and restores within
  // one tick, before any render. This mirror only exists to be displayed.
  // 同期的な正（source of truth）は queueRef のまま — ターンはキューの取り出しと復元を描画前の
  // 1 tick 内で行う。この state のミラーは表示のためだけに存在する。
  const [queue, setQueue] = useState<readonly string[]>([]);
  const syncQueue = useCallback(
    () =>
      setQueue(
        queueRef.current.map(
          ({ text, displayText, imagePaths }) =>
            displayText ?? (text || `[${imagePaths?.length ?? 0} image]`),
        ),
      ),
    [],
  );
  // 【補足】abortRef: 実行中ターンの中断用 AbortController。
  // skipRetryDelayRef: リトライ待ち（バックオフ）を即座に打ち切る関数。
  // failedRequestRef: 失敗したリクエストを保持し、retryLastPrompt() で同じ内容を再送するため。
  const abortRef = useRef<AbortController | null>(null);
  const skipRetryDelayRef = useRef<(() => void) | undefined>(undefined);
  const failedRequestRef = useRef<{
    request: PreparedLiveRequest;
    promptId: string;
    options?: OpenTuiSubmitOptions;
  } | null>(null);
  // A Mod's prompt went back after its turn could not start; it waits for the
  // next turn, or the next prompt a Mod submits, rather than retry at once on
  // the busy edge and fail the same way in a loop, as ink's does.
  // Mod のプロンプトがターンを開始できずに戻された場合、次のターン（または Mod が次に投入する
  // プロンプト）まで待ち、ビジー解除の瞬間にすぐ再試行して同じ失敗をループで繰り返すことはしない
  // （"as ink's does" は Ink 版も同様に待つという意味。hooks/use-llm-stream.ts の onAdmissionFailed 参照）。
  // 【補足】下の useEffect で Mod の新規プロンプト投入を購読し、投入があれば保留を解除する。
  // useEffect のコールバックが返す関数（ここでは subscribePrompts の購読解除）はアンマウント時に呼ばれる。
  const modPromptHeldRef = useRef(false);
  useEffect(
    () =>
      getInteractiveModSession(config)?.subscribePrompts(() => {
        modPromptHeldRef.current = false;
      }),
    [config],
  );
  // 【補足】実行中ターンの情報（無ければ null）。
  // - seq: ターン世代番号（turnSeqRef と比較して古いターンからの遅延イベントを無視する）
  // - prompt: 入力欄から送られた編集可能なプロンプト（中断時に入力欄へ戻すため）
  // - toolStarted / meaningfulContent: ツール実行や意味のある応答が始まったか（中断時に
  //   ユーザー行を取り消してよいかの判定に使う）
  // - canUndoLog: ログ（logger）に記録したユーザー入力を取り消せるか
  const activeTurnRef = useRef<{
    seq: number;
    prompt?: OpenTuiInputSubmission;
    toolStarted: boolean;
    meaningfulContent: boolean;
    canUndoLog: boolean;
    // Set by Esc or another interrupt, even after a Mod ended the turn.
    // Esc などの中断で設定される。Mod がターンを終了させた後でも設定される。
    interrupted?: boolean;
    // The Mods' prompt.submit hooks hold the prompt: nothing has shown,
    // recorded or sent it yet.
    // Mod の prompt.submit フックがプロンプトを保留中: まだ表示も記録も送信もされていない。
    held?: boolean;
    onCancelSettled?: OpenTuiCancelSettled;
  } | null>(null);
  const mountedRef = useRef(true);

  const streamingRef = useRef(false);
  // Output chars streamed this turn (ink streamingResponseLengthRef parity):
  // the loading indicator divides by 4 to estimate tokens and polls this ref,
  // so per-delta events must not re-render anything.
  // このターンでストリーミングされた出力文字数（Ink の streamingResponseLengthRef と同等）:
  // ローディング表示はこれを 4 で割ってトークン数を推定し、この ref をポーリングする。
  // そのため差分イベントごとに何かを再描画してはならない。
  const streamingCharsRef = useRef(0);
  const receivingRef = useRef(false);
  const [isReceivingContent, setIsReceivingContent] = useState(false);
  // Generation counter: resetTranscript invalidates the in-flight turn so
  // its late events, settles, and queue resubmits cannot touch the fresh
  // transcript (P2-2).
  // 世代カウンター: resetTranscript が実行中のターンを無効化し、その遅れて届くイベント・決着処理・
  // キューの再送信が新しいトランスクリプトに触れないようにする（P2-2）。
  const turnSeqRef = useRef(0);
  // Render-synced mirror: resetTranscript reads parked calls synchronously.
  // 描画と同期したミラー: resetTranscript が保留中の呼び出しを同期的に読むために使う。
  const waitingCallsRef = useRef<readonly WaitingCallInfo[]>([]);
  waitingCallsRef.current = waitingCalls;

  // 【補足】実行中のシェルツール呼び出し（PTY 上のプロセス）の一覧。以下の関数群で、
  // フォアグラウンドのシェルへのキー入力転送・リサイズ・スクロール・バックグラウンド化を行う。
  // 対象を 1 つに特定できる場合（シェルがちょうど 1 つ）だけ操作を許す。
  const [, setExecutingShells] = useState<readonly ExecutingShellCall[]>([]);
  const executingShellsRef = useRef<readonly ExecutingShellCall[]>([]);
  const updateExecutingShells = useCallback(
    (calls: readonly ExecutingShellCall[]) => {
      executingShellsRef.current = calls;
      setExecutingShells(calls);
    },
    [],
  );
  const getForegroundShell = useCallback((): ForegroundShellOwner | null => {
    if (
      !mountedRef.current ||
      !activeTurnRef.current ||
      abortRef.current?.signal.aborted
    )
      return null;
    const shells = executingShellsRef.current.filter(
      (call) =>
        call.pid !== undefined &&
        call.pid > 0 &&
        !call.promoteAbortController?.signal.aborted,
    );
    return shells.length === 1
      ? {
          callId: shells[0].callId,
          pid: shells[0].pid!,
          turn: turnSeqRef.current,
        }
      : null;
  }, []);
  // 【補足】UI が保持している owner が現在のフォアグラウンドシェルと一致するか（callId・pid・ターン番号
  // すべて）を確認する。古い owner で別プロセスへ入力してしまう事故を防ぐ。
  const ownsShell = useCallback(
    (owner: ForegroundShellOwner) => {
      const current = getForegroundShell();
      return (
        current !== null &&
        current.callId === owner.callId &&
        current.pid === owner.pid &&
        current.turn === owner.turn
      );
    },
    [getForegroundShell],
  );
  // 【補足】実行中シェルをバックグラウンドに移す。promoteAbortController に { kind: 'background' } を
  // 理由として abort を送ると、ShellExecutionService はプロセスを殺さずに「引き継ぎ（takeover）」として扱い、ターンは先へ進む（core/services/shellExecutionService.ts 参照）。
  const promoteShellToBackground = useCallback(() => {
    if (
      !mountedRef.current ||
      !activeTurnRef.current ||
      abortRef.current?.signal.aborted
    )
      return false;
    const shells = executingShellsRef.current.filter(
      (call) =>
        call.promoteAbortController &&
        !call.promoteAbortController.signal.aborted,
    );
    if (shells.length !== 1) return false;
    shells[0].promoteAbortController!.abort({ kind: 'background' });
    updateExecutingShells(
      executingShellsRef.current.filter((call) => call !== shells[0]),
    );
    return true;
  }, [updateExecutingShells]);
  const writeShellInput = useCallback(
    (owner: ForegroundShellOwner, input: string) => {
      if (!ownsShell(owner)) return false;
      ShellExecutionService.writeToPty(owner.pid, input);
      return true;
    },
    [ownsShell],
  );
  const resizeShell = useCallback(
    (owner: ForegroundShellOwner, columns: number, rows: number) => {
      if (!ownsShell(owner)) return false;
      ShellExecutionService.resizePty(owner.pid, columns, rows);
      return true;
    },
    [ownsShell],
  );
  const scrollShell = useCallback(
    (owner: ForegroundShellOwner, lines: number) => {
      if (!ownsShell(owner)) return false;
      ShellExecutionService.scrollPty(owner.pid, lines);
      return true;
    },
    [ownsShell],
  );

  // 【補足】setBusy / setReceiving は ref と state を同時に更新し、値が変わらないときは
  // setState を呼ばない（不要な再描画を避ける）。
  const setBusy = useCallback((busy: boolean) => {
    if (streamingRef.current === busy) return;
    streamingRef.current = busy;
    setStreaming(busy);
  }, []);

  const setReceiving = useCallback((receiving: boolean) => {
    if (receivingRef.current === receiving) return;
    receivingRef.current = receiving;
    setIsReceivingContent(receiving);
  }, []);

  // 【補足】イベント 1 件をトランスクリプトに畳み込み、再描画を予約する。アンマウント後は何もしない。
  const apply = useCallback((ev: OpenTuiStreamEvent) => {
    if (!mountedRef.current) return;
    itemsRef.current = foldLiveEvent(itemsRef.current, ev);
    setItems(itemsRef.current);
    return itemsRef.current;
  }, []);

  const pushQueue = useCallback(
    (submission: QueuedSubmission) => {
      queueRef.current.push(submission);
      syncQueue();
    },
    [syncQueue],
  );

  // 【補足】ツール境界で steering として LLM に差し込むため、deferUntilIdle（アイドルまで待つ指定）でない
  // エントリーを取り出す。livePromptEvents() に drainSteering として渡される。
  // restoreQueue はその逆で、使われなかった分をキューの先頭に戻す。
  const drainQueue = useCallback((): OpenTuiSteeringSubmission[] => {
    const drained = queueRef.current.filter((entry) => !entry.deferUntilIdle);
    queueRef.current = queueRef.current.filter((entry) => entry.deferUntilIdle);
    syncQueue();
    return drained;
  }, [syncQueue]);

  const restoreQueue = useCallback(
    (submissions: readonly OpenTuiSteeringSubmission[]) => {
      if (submissions.length === 0) return;
      queueRef.current = [...submissions, ...queueRef.current];
      syncQueue();
    },
    [syncQueue],
  );

  const popQueue = useCallback((): OpenTuiInputSubmission | null => {
    const entries = queueRef.current.filter((entry) => !entry.generated);
    if (entries.length === 0) return null;
    // U-11 (ink aggregateUserMessages parity): the Esc restore joins with a
    // blank line, not a single newline. Generated command payloads cannot
    // be reconstructed as editable composer text, so they remain queued.
    // U-11（Ink の aggregateUserMessages と同等）: Esc で戻すときは単一の改行ではなく空行で連結する。
    // 生成されたコマンドのペイロードは編集可能な入力欄テキストとして再構成できないため、キューに残す。
    queueRef.current = queueRef.current.filter((entry) => entry.generated);
    syncQueue();
    return restoreInputSubmissions(entries);
  }, [syncQueue]);

  // A typed prompt the Mods' prompt.submit hooks hear, may hear once they
  // finish loading, or that Mods which failed to load refuse; until then it
  // has no row. Slash-form text keeps its own path, as it does in ink.
  // 入力されたプロンプトのうち、Mod の prompt.submit フックが聞く（読み込み完了後に聞くかもしれない、
  // または読み込みに失敗した Mod が拒否する）もの。それまではトランスクリプトに行を持たない。
  // スラッシュ形式のテキストは Ink と同様に独自の経路を通る。
  // 【補足】true のとき、ユーザー行の表示はフックの判定が終わるまで遅らせる（held 状態）。
  const hooksHear = useCallback(
    (
      entry: Pick<
        OpenTuiInputSubmission,
        'text' | 'displayText' | 'imagePaths'
      >,
    ) => {
      const mods = getInteractiveModSession(config);
      return (
        (mods?.hearsPrompts === true ||
          mods?.starting === true ||
          mods?.failed === true) &&
        !isSlashForm(entry)
      );
    },
    [config],
  );

  // 【補足】1 ターンを実行する非同期関数（このファイルの中核）。
  // 引数: prompt（LLM に送る内容）、promptId（ターンの ID）、turnOptions（submit_prompt 由来のオプション）、
  // editablePrompt（入力欄由来なら中断時に戻す元）、retry（再送時の準備済みリクエスト）、held（Mod フック保留）。
  // 大まかな手順:
  //  1) 世代番号を進め、activeTurnRef と AbortController を用意する
  //  2) Mod が読み込み中なら完了まで待つ（中断されたら抜ける）
  //  3) livePromptEvents() を for await で回し、各イベントを apply() で反映する
  //  4) 終了・中断・失敗に応じて後始末し、キューに残った入力を次のターンとして送る
  const runTurn = useCallback(
    async (
      prompt: PartListUnion,
      promptId: string,
      turnOptions?: OpenTuiSubmitOptions,
      editablePrompt?: OpenTuiInputSubmission,
      retry?: PreparedLiveRequest,
      held = false,
    ) => {
      const seq = ++turnSeqRef.current;
      const active: NonNullable<typeof activeTurnRef.current> = {
        seq,
        prompt: editablePrompt,
        toolStarted: turnOptions?.toolCall !== undefined,
        meaningfulContent: false,
        canUndoLog: Boolean(editablePrompt && logger),
        held: held && editablePrompt !== undefined,
      };
      activeTurnRef.current = active;
      const abort = new AbortController();
      abortRef.current = abort;
      // The Mods hear the turn from its admission to its end below.
      // Mod は以下でターンの受け付けから終了までを聞く（フックで観測する）。
      const mods = getInteractiveModSession(config);
      const modPrompt = retry ? undefined : turnOptions?.modPrompt;
      if (!turnOptions?.modPrompt) {
        modPromptHeldRef.current = false;
        // The person's own turn, a command's prompt too, lets the Mods'
        // prompts start turns again. As in ink's submitQuery, a queued prompt
        // counts when it runs, after any stop the turn before it made.
        // ユーザー自身のターン（コマンドのプロンプトも含む）があると、Mod のプロンプトが再びターンを
        // 開始できるようになる。Ink の submitQuery と同様、キューのプロンプトは実行された時点で数え、
        // それは直前のターンによる停止の後になる。
        if (!retry && !turnOptions?.toolCall) mods?.notePersonPrompt();
      }
      // Whether the request reached the model client: a Mod's prompt that a
      // UserPromptSubmit hook blocked there is spent, as in ink.
      // リクエストがモデルクライアントに届いたか: そこで UserPromptSubmit フックにブロックされた
      // Mod のプロンプトは（Ink と同様に）消費済みとして扱う。
      let sent = false;
      let modTurn: ModTurn | undefined;
      let modEnded = false;
      // Declining every tool ends the turn as a cancel, as it does in ink.
      // すべてのツールを拒否した場合、Ink と同様にターンはキャンセルとして終わる。
      let toolsCancelled = false;
      // A runTurn is a new user query, so the counter restarts; tool-result
      // continuations happen inside this same loop and keep accumulating.
      // runTurn は新しいユーザー問い合わせなのでカウンターをリセットする。ツール結果を受けての
      // 続き（continuation）は同じループ内で起きるので、加算され続ける。
      streamingCharsRef.current = 0;
      setReceiving(false);
      setBusy(true);
      let prepared: PreparedLiveRequest | undefined;
      let failed = false;
      failedRequestRef.current = null;
      skipRetryDelayRef.current = undefined;
      let promptContext = turnOptions?.promptContext;
      try {
        // Every turn but slash-form text waits for the Mods to load, as it
        // does in ink, so no prompt or steering reaches the model before a
        // guard can hear it; Mods that failed to load refuse those turns.
        // スラッシュ形式のテキスト以外のすべてのターンは、Ink と同様に Mod の読み込み完了を待つ。
        // これにより、ガード（Mod のフック）が聞ける前にプロンプトや steering がモデルに届くことはない。
        // 読み込みに失敗した Mod はそれらのターンを拒否する。
        // 【補足】下の new Promise は「mods.ready の完了」と「中断（abort）」のどちらか早い方で決着する。
        // { once: true } でリスナーは 1 回で自動解除、finally でも確実に解除している。
        const slashForm = editablePrompt
          ? isSlashForm(editablePrompt)
          : typeof prompt === 'string' && isSlashCommand(prompt.trim());
        if (mods && !slashForm && (mods.starting || mods.failed)) {
          try {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => reject(abort.signal.reason);
              abort.signal.addEventListener('abort', onAbort, { once: true });
              mods.ready
                .finally(() =>
                  abort.signal.removeEventListener('abort', onAbort),
                )
                .then(resolve, reject);
            });
          } catch (error) {
            // An abort while waiting; finally hands a held prompt back.
            // 待機中に中断された場合: finally 節が保留中のプロンプトを返却する。
            if (abort.signal.aborted) throw error;
            if (seq !== turnSeqRef.current) return;
            // A session that failed to start before loading the Mods goes on
            // to the send, which reports its own error.
            // Mod を読み込む前に起動自体に失敗したセッションはそのまま送信へ進み、送信側が自身のエラーを報告する。
            if (mods.failed) {
              apply({ type: 'error', text: MODS_FAILED_TO_INITIALIZE });
              // The prompts waiting behind this one would each be refused in
              // turn, so they come back with it, in the order they were
              // sent; typed slash-form text stays queued, as no Mod refuses
              // it. Generated entries cannot be edited back, so they go with
              // the refusal above.
              // このプロンプトの後ろで待っているプロンプトもそれぞれ順に拒否されるだけなので、送信された順に
              // これと一緒に返却する。入力されたスラッシュ形式のテキストはどの Mod も拒否しないので
              // キューに残す。生成されたエントリーは編集可能な形に戻せないので、上の拒否と一緒に捨てる。
              const returned = [
                ...(active.held && editablePrompt ? [editablePrompt] : []),
                ...queueRef.current.filter(
                  (entry) => !entry.generated && !isSlashForm(entry),
                ),
              ];
              active.held = false;
              queueRef.current = queueRef.current.filter(
                (entry) => !entry.generated && isSlashForm(entry),
              );
              syncQueue();
              if (returned.length > 0)
                onPromptReturnedRef.current?.(
                  returned.length === 1
                    ? returned[0]
                    : restoreInputSubmissions(returned),
                );
              return;
            }
          }
          if (seq !== turnSeqRef.current || abort.signal.aborted) return;
        }
        if (active.held && editablePrompt && mods) {
          // The Mods hear the prompt before anything shows, records or sends
          // it; until they answer, the transcript has no row for it.
          // Mod は、何かがプロンプトを表示・記録・送信する前にそれを聞く。Mod が応答するまで
          // トランスクリプトにはその行が無い。
          // 【補足】submitPrompt の結果は 3 通り: 1) drop（破棄 → エラー表示して入力欄に戻す）
          // 2) テキストを書き換え（rewrite）3) そのまま。context が付けば LLM への最初の送信に同乗する。
          let typed = editablePrompt;
          const pastes = typed.pasteExpansions ?? new Map<string, string>();
          const heard = expandPendingPastePlaceholders(
            typed.displayText ?? typed.text,
            pastes,
          );
          // An abort during the hooks rejects here; finally hands it back.
          // フック実行中の中断はここで reject される。finally 節がプロンプトを返却する。
          const submitted = await mods.submitPrompt(heard, abort.signal);
          if (seq !== turnSeqRef.current || abort.signal.aborted) return;
          active.held = false;
          // A dropped prompt is neither shown nor recalled, since it may hold
          // what the hook kept out; the composer gets it back to edit.
          // 破棄されたプロンプトは表示も履歴呼び出しもされない（フックが締め出した内容を含んでいる
          // かもしれないため）。入力欄に戻されて編集できる。
          // 【補足】`'drop' in submitted` は TypeScript の in 演算子による型の絞り込み（ユニオン型の判別）。
          if ('drop' in submitted) {
            apply({ type: 'error', text: submitted.drop });
            onPromptReturnedRef.current?.(typed);
            return;
          }
          promptContext = submitted.context?.length
            ? submitted.context
            : undefined;
          const rewritten = submitted.text.trim();
          if (rewritten !== heard.trim()) {
            // Each paste comes back whole to be collapsed and framed again,
            // or the rewrite is refused rather than sent unframed; attached
            // images stay attached.
            // 各貼り付け内容は丸ごと戻ってきて再び折りたたみ・枠付けされる。そうできなければ
            // 枠なしで送るのではなく書き換えを拒否する。添付画像は添付されたまま残る。
            // 【補足】長い貼り付けは入力欄では [Pasted …] のようなプレースホルダーで表示され、
            // LLM には枠付きで展開されて送られる。書き換え後もその対応関係を保つための処理。
            const collapsed = collapseRewrite(
              typed.displayText ?? typed.text,
              rewritten,
              pastes,
            );
            if (!collapsed) {
              apply({ type: 'error', text: REWRITE_CHANGED_PASTE });
              onPromptReturnedRef.current?.(typed);
              return;
            }
            const pasteExpansions = collapsed.pasteExpansions;
            const modelText = pasteExpansions
              ? framePasteExpansion(collapsed.text, pasteExpansions)
              : rewritten;
            prompt =
              typeof prompt === 'string'
                ? modelText
                : [
                    { text: modelText },
                    ...normalizeParts(prompt).filter(
                      (part) => part.text === undefined,
                    ),
                  ];
            const rewrite = {
              displayText: collapsed.text,
              submittedPrompt: collapsed.text,
              humanInput: typed.humanInput && { text: rewritten },
              pasteExpansions,
            };
            typed = {
              ...typed,
              ...rewrite,
              text: modelText,
              restoredDraft: undefined,
            };
            turnOptions = { ...turnOptions, ...rewrite, promptHook: undefined };
            editablePrompt = typed;
            active.prompt = typed;
          }
          apply(userRow(typed, promptId));
        }
        if (editablePrompt && logger) {
          await logger.logMessage(
            MessageSenderType.USER,
            editablePrompt.displayText ??
              editablePrompt.submittedPrompt ??
              editablePrompt.text,
          );
        }
        if (seq !== turnSeqRef.current || abort.signal.aborted) return;
        // 【補足】ここが LLM とのやり取りの本体。livePromptEvents()（live-session.ts）は
        // 非同期ジェネレーターで、LLM のストリーミング応答・ツール実行・リトライ等をイベントとして
        // 順に yield する。`for await` は Java の Iterator を非同期にしたもので、各イベントの到着を待って回る。
        // 第 4 引数のオプションは、ジェネレーターからこのフックへのコールバック群:
        //  - checkpointHistory: チェックポイント用に確定済み履歴のスナップショットを渡す
        //  - onAcceptedSteering: steering がモデルに受理された
        //  - onPreparedRequest: リクエストの準備完了（= 送信した。リトライ用に保存）
        //  - onStreamEvent: 生の LLM イベント（ループ検出の確認と Mod への通知）
        //  - drainSteering / restoreSteering: キューの取り出しと返却
        //  - onExecutingShells / onWaitingCall: 実行中シェルと承認待ちツールの通知
        //  - isCurrentTurn: 古いターンかどうかの判定
        for await (const ev of livePromptEvents(config, prompt, abort.signal, {
          promptId,
          checkpointHistory: {
            allocateId: () => allocateCanonicalHistoryId(itemsRef.current),
            snapshot: () =>
              snapshotCanonicalHistory(
                itemsRef.current.filter(
                  (item) =>
                    item.canonicalPending !== true &&
                    !(item.kind === 'assistant' && item.streaming) &&
                    !(item.kind === 'thinking' && !item.done) &&
                    !(item.kind === 'tool' && !item.done),
                ),
              ),
          },
          dualOutput,
          modelOverride: turnOptions?.modelOverride,
          toolCall: turnOptions?.toolCall,
          retry,
          onAcceptedSteering: (messages) => {
            if (seq !== turnSeqRef.current) return;
            // The person's words reached the model inside this turn.
            // ユーザーの言葉がこのターンの中でモデルに届いた。
            // 【補足】以後は中断してもログのユーザー入力を取り消さない（canUndoLog = false）。
            mods?.notePersonPrompt();
            active.canUndoLog = false;
            for (const message of messages) {
              void logger
                ?.logMessage(MessageSenderType.USER, message)
                .catch((error: unknown) =>
                  debugLogger.debug('Could not log steering input', error),
                );
            }
          },
          onPreparedRequest: (request) => {
            sent = true;
            if (seq === turnSeqRef.current) prepared = request;
          },
          submittedPrompt: turnOptions?.submittedPrompt,
          promptHook: turnOptions?.promptHook,
          humanInput: turnOptions?.humanInput,
          promptContext,
          modPrompt: turnOptions?.modPrompt,
          workflowModeEligible: editablePrompt !== undefined,
          refreshContextFilesOnWrite: turnOptions?.refreshContextFilesOnWrite,
          isCurrentTurn: () => seq === turnSeqRef.current,
          onStreamEvent: (event) => {
            if (
              event.type === LlmEventType.LoopDetected &&
              event.value?.loopReason === LoopReason.PROVIDER_DUPLICATE_ID
            )
              failed = true;
            modTurn?.saw(event);
          },
          ...(mods && {
            onPromptAdmitted: () => {
              // A notice naming the Mod, not a row the person typed: it is not
              // recalled, rewound to or logged as the person's input. It shows
              // once the prompt is admitted, so one that goes back has none.
              // ユーザーが入力した行ではなく、Mod の名前を示す通知行: 履歴呼び出し・巻き戻し先・
              // ユーザー入力としてのログ記録の対象にならない。プロンプトが受け付けられた時点で表示されるので、
              // 差し戻されたプロンプトには表示されない。
              if (modPrompt && seq === turnSeqRef.current)
                apply({
                  type: 'info',
                  text: modPromptRow(modPrompt.plugin, modPrompt.text),
                });
              // A retry, like ink's, has no typed prompt.
              // リトライは Ink と同様、入力されたプロンプトを持たない（空文字で開始）。
              // 【補足】startTurn の第 3 引数は Mod の `$.turn.abort` 用コールバック。Esc と同じく中断するが、
              // modEnded=true にして入力欄には何も戻さない。
              modTurn = mods.startTurn(
                retry
                  ? ''
                  : (turnOptions?.humanInput?.text ??
                      turnOptions?.submittedPrompt ??
                      ''),
                abort.signal,
                () => {
                  if (abort.signal.aborted) return false;
                  // Ends the turn as Esc does; nothing returns to the composer.
                  // Esc と同じようにターンを終了する。入力欄には何も戻らない。
                  modEnded = true;
                  abort.abort();
                  return true;
                },
                promptId,
              );
            },
            onToolsCancelled: () => {
              toolsCancelled = true;
              // The person declined every tool, which stops the session's
              // work as Esc does; Esc and a Mod's `$.turn.abort` abort first.
              // ユーザーがすべてのツールを拒否した。これは Esc と同様にセッションの作業を止める。
              // Esc や Mod の `$.turn.abort` の場合は先に abort 済みなので、ここでは何もしない。
              if (!abort.signal.aborted) mods.stopSubmittedPrompts();
            },
          }),
          // Steering reaches the model mid-turn as no prompt of its own, so
          // while the Mods hear prompts, may hear them once they load, or
          // refuse them after a failed load, queued ones wait to become turns.
          // steering は独立したプロンプトとしてではなくターン途中でモデルに届く。そのため Mod が
          // プロンプトを聞いている間（読み込み後に聞くかもしれない間、読み込み失敗後に拒否する間も）は、
          // キューのものは steering にせず、独立したターンになるのを待つ。
          // 【補足】さもないと Mod の prompt.submit フックを素通りして LLM に届いてしまうため。
          drainSteering: () =>
            seq === turnSeqRef.current &&
            !mods?.hearsPrompts &&
            !mods?.starting &&
            !mods?.failed
              ? drainQueue()
              : [],
          restoreSteering: (submissions) => {
            if (seq === turnSeqRef.current) restoreQueue(submissions);
          },
          onExecutingShells: (calls) => {
            if (mountedRef.current && seq === turnSeqRef.current) {
              updateExecutingShells(abort.signal.aborted ? [] : calls);
            }
          },
          onWaitingCall: (call) => {
            if (seq !== turnSeqRef.current) return;
            active.toolStarted = true;
            setWaitingCalls((prev) =>
              prev.some((c) => c.callId === call.callId)
                ? prev
                : [...prev, call],
            );
          },
        })) {
          // 【補足】ここからジェネレーターが yield した各イベントの処理。古いターンなら即座に抜ける。
          if (seq !== turnSeqRef.current) return;
          if (ev.type === 'retry-countdown')
            skipRetryDelayRef.current = ev.skipDelay;
          if (
            ev.type === 'retry-countdown-clear' ||
            ev.type === 'error' ||
            ev.type === 'done'
          )
            skipRetryDelayRef.current = undefined;
          if (ev.type === 'error') failed = true;
          // ink counts model text, thoughts and tool-args JSON toward the
          // token estimate, but only model text means content is arriving.
          // Tool output is tool-generated, so it counts nowhere.
          // Ink はモデルのテキスト・思考・ツール引数 JSON をトークン推定に数えるが、「内容が届いている」
          // ことを意味するのはモデルのテキストだけ。ツールの出力はツールが生成したものなので、
          // どちらにも数えない。
          if (ev.type === 'tool-start') active.toolStarted = true;
          if (
            (ev.type === 'text' && ev.delta.length > 0) ||
            ev.type === 'image'
          )
            active.meaningfulContent = true;
          switch (ev.type) {
            case 'text':
              streamingCharsRef.current += ev.delta.length;
              setReceiving(true);
              break;
            case 'thinking':
              streamingCharsRef.current += ev.delta.length;
              break;
            case 'tool-args':
              streamingCharsRef.current += ev.args.length;
              break;
            case 'tool-end':
              // The results go back to the model here, so the next API call
              // starts with no content yet — ink's ↑ phase.
              // ここでツール結果がモデルに戻されるので、次の API 呼び出しはまだ内容が無い状態から
              // 始まる — Ink の ↑（送信待ち）フェーズ。
              setReceiving(false);
              break;
            default:
              break;
          }
          apply(ev);
        }
        // ink parity (use-llm-stream submitPromptOnCompleteRef): fired once
        // after the turn completes successfully, never on error/abort. The
        // abort paths inside the generator end it with a normal return, so
        // the seq guard alone cannot tell them apart — gate on the signal
        // (R6-6). A decline of every confirmation without Esc is a genuinely
        // completed turn and keeps firing.
        // Ink と同等（use-llm-stream の submitPromptOnCompleteRef）: ターンが正常に完了した後に 1 回だけ
        // 呼ばれ、エラー/中断時には呼ばれない。ジェネレーター内部の中断経路は通常の return で終わるため、
        // 世代番号のチェックだけでは区別できない — シグナルで判定する（R6-6）。Esc を使わずにすべての
        // 確認を拒否した場合は本当に完了したターンなので、引き続き呼ばれる。
        if (seq === turnSeqRef.current && !abort.signal.aborted && !failed) {
          void turnOptions?.onComplete?.().catch(() => {});
        }
      } catch (error) {
        failed = true;
        if (seq !== turnSeqRef.current) return;
        if (abort.signal.aborted) {
          // Esc: ink settles every open tool as interrupted.
          // Esc: Ink は未完了のツールをすべて interrupted（中断）として決着させる。
          // 【補足】中断以外の例外は、思考・セグメントを閉じてからエラー行を表示する。
          itemsRef.current = settleOpenTools(
            [...itemsRef.current],
            'interrupted',
          );
          setItems(itemsRef.current);
        } else {
          apply({ type: 'thinking-end' });
          apply({ type: 'segment-end' });
          apply({
            type: 'error',
            text: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        // 【補足】正常終了・例外・途中 return のいずれでも必ず通る後始末。Mod への終了通知、
        // Mod プロンプトの返却、状態のリセット、中断時の入力欄への返却、次ターンの自動送信などを行う。
        void modTurn?.complete(
          abort.signal.aborted || toolsCancelled
            ? 'aborted'
            : failed
              ? 'error'
              : undefined,
        );
        // A Mod's prompt whose turn could not start (the Mods failed, the
        // prompt failed to prepare, the transcript was reset) goes back to the
        // queue and no longer counts toward the limit, as in ink; one the
        // person stopped is dropped there.
        // ターンを開始できなかった Mod のプロンプト（Mod の失敗、プロンプト準備の失敗、トランスクリプトの
        // リセット）は、Ink と同様にキューに戻り、上限のカウントにも含めない。ユーザーが止めたものは
        // そこで破棄される。
        const returned = !!modPrompt && !sent;
        if (returned && mods) {
          mods.returnSubmittedPrompt(modPrompt);
          // Only the current turn holds it: a turn the transcript reset left
          // behind must not undo the reset's release, or hold a later turn's.
          // 保留にするのは現在のターンだけ: トランスクリプトのリセットで置き去りにされたターンが、
          // リセットによる保留解除を取り消したり、後のターンの保留を設定したりしてはならない。
          if (seq === turnSeqRef.current) modPromptHeldRef.current = true;
        }
        // A stale turn must not clear a successor's controller.
        // 古いターンが後続ターンの AbortController を消してはならない。
        if (abortRef.current === abort) abortRef.current = null;
        if (seq === turnSeqRef.current) {
          if (abort.signal.aborted) {
            apply({ type: 'thinking-end' });
            apply({ type: 'segment-end' });
          }
          skipRetryDelayRef.current = undefined;
          if (failed && prepared && !abort.signal.aborted && !returned) {
            failedRequestRef.current = {
              request: prepared,
              promptId,
              options: turnOptions,
            };
          }
          updateExecutingShells([]);
          waitingCallsRef.current = [];
          setWaitingCalls([]);
          setBusy(false);
          if (activeTurnRef.current === active) activeTurnRef.current = null;
          // An interrupt settles as a cancel whether or not a Mod ended the
          // turn first; only a Mod's end alone lets the queue go on.
          // 中断は、Mod が先にターンを終了させたかどうかに関わらずキャンセルとして決着する。
          // キューの処理が続行されるのは、Mod による終了だけの場合に限る。
          if (abort.signal.aborted && (!modEnded || active.interrupted)) {
            // A Mod's prompt the person stopped has no row to take back, but
            // the next prompt must not reach the model behind it.
            // ユーザーが止めた Mod のプロンプトには取り消すべき行は無いが、次のプロンプトがその後ろに
            // 続いてモデルに届いてはならない（履歴から孤立したユーザー発言を取り除く）。
            if (turnOptions?.modPrompt)
              config.getLlmClient()?.stripOrphanedUserEntriesFromHistory(true);
            const settled = active.onCancelSettled;
            let queued = settled ? popQueue() : null;
            // A prompt the hooks still held was never shown or sent, so it
            // goes back ahead of the queue and whatever the composer holds.
            // フックがまだ保留していたプロンプトは表示も送信もされていないので、キューや入力欄の内容より
            // 前に戻す。
            const unheard = active.held ? active.prompt : undefined;
            if (unheard && settled) {
              queued = restoreInputSubmissions(
                queued ? [unheard, queued] : [unheard],
              );
            } else if (unheard) {
              onPromptReturnedRef.current?.(unheard);
            }
            queueRef.current = queueRef.current.filter(
              (entry) => !entry.generated,
            );
            syncQueue();
            // 【補足】中断の決着を UI（input-prompt.tsx の cancelTurn）に通知する。UI が入力欄に
            // プロンプトを戻せた（restored === true）うえで、ツール未実行・意味のある応答なし・キュー空なら、
            // トランスクリプト末尾のユーザー行（と LLM 履歴・ログのユーザー入力）を取り消す。
            // 後ろに続く行が合成的なもの（エラー・警告・リトライ・思考など）だけの場合に限る。
            const restored = settled?.({
              kind: 'cancelled',
              queued,
              prompt:
                active.toolStarted || unheard ? null : (active.prompt ?? null),
            });
            if (
              restored === true &&
              !active.toolStarted &&
              !active.meaningfulContent &&
              queueRef.current.length === 0
            ) {
              const history = itemsRef.current;
              const index = history.findLastIndex(
                (item) => item.kind === 'user',
              );
              const user = history[index];
              const onlySynthetic = history
                .slice(index + 1)
                .every((item) =>
                  item.kind === 'info'
                    ? (item.historyIsSynthetic ?? true)
                    : [
                        'error',
                        'warning',
                        'retry',
                        'thinking',
                        'away-recap',
                        'stop-hook',
                      ].includes(item.kind),
                );
              if (
                user?.kind === 'user' &&
                user.promptId === promptId &&
                user.text ===
                  (active.prompt?.displayText ?? active.prompt?.text) &&
                onlySynthetic
              ) {
                itemsRef.current = history.slice(0, index);
                setItems(itemsRef.current);
                config
                  .getLlmClient()
                  ?.stripOrphanedUserEntriesFromHistory(true);
                if (active.canUndoLog)
                  void logger
                    ?.removeLastUserMessage()
                    .catch((error: unknown) =>
                      debugLogger.debug(
                        'Could not undo cancelled input log',
                        error,
                      ),
                    );
              }
            }
          } else {
            // A declined read consumes only its own queued submission.
            // Explicit aborts above never start another turn.
            // 拒否された読み込みは、自分自身のキュー送信分だけを消費する。上の明示的な中断では
            // 次のターンを開始しない。
            // 【補足】ここはターンが中断されずに終わった（または Mod の終了だけで終わった）場合。
            // キューの先頭 1 件を取り出し、次のターンとして runTurn() を再帰的に起動する。
            const rest = queueRef.current;
            if (rest.length > 0) {
              const [entry, ...remaining] = rest;
              queueRef.current = remaining;
              syncQueue();
              const promptId =
                entry.turnOptions?.promptId ?? nextLivePromptId(config);
              const heldEntry = !entry.generated && hooksHear(entry);
              if (!entry.turnOptions?.invocationEchoed && !heldEntry) {
                apply(userRow(entry, promptId));
              }
              // ink keeps provenance for a queued submission, and the raw text
              // is what the stream layer expands `@path` mentions from.
              // Ink はキューの送信についても出所情報を保持する。また、ストリーム層が `@path` メンションを
              // 展開する元になるのは生テキストである。
              void runTurn(
                entry.content,
                promptId,
                entry.generated
                  ? entry.turnOptions
                  : {
                      ...entry.turnOptions,
                      humanInput: entry.humanInput,
                      displayText: entry.displayText,
                      hasUnknownInput: entry.hasUnknownInput,
                      pasteExpansions: entry.pasteExpansions,
                      submittedPrompt: entry.submittedPrompt ?? entry.text,
                      promptHook: entry.promptHook,
                    },
                entry.generated ? undefined : entry,
                undefined,
                heldEntry,
              );
            }
          }
        }
      }
    },
    [
      config,
      logger,
      dualOutput,
      apply,
      drainQueue,
      restoreQueue,
      setBusy,
      setReceiving,
      syncQueue,
      popQueue,
      updateExecutingShells,
      hooksHear,
    ],
  );

  // 【補足】入力の送信口。呼び出し元は start-opentui-ui.tsx / opentui-app-shell.tsx（入力欄の Enter、
  // スラッシュコマンドの submit_prompt 結果など）。手順:
  //  1) restoredDraft（Esc で戻した下書き）が付いていれば、元のモデル用テキストや出所情報を復元する
  //  2) 画像パスを inlineData パートに変換（失敗があれば警告を出して送信中止）
  //  3) 空入力なら何もしない
  //  4) generated（生成されたターン）かどうかを判定する
  //  5) ストリーミング中ならキューに積む（generated はアイドルまで待つ）。そうでなければユーザー行を
  //     表示して runTurn() を開始する（戻り値 Promise は待たずに `void` で捨てる＝fire-and-forget）
  const submit = useCallback(
    (
      content: PartListUnion,
      imagePaths?: readonly string[],
      options?: OpenTuiSubmitOptions,
    ): boolean => {
      if (!mountedRef.current) return false;
      let text =
        typeof content === 'string'
          ? content
          : collectText(normalizeParts(content));
      const popped = options?.restoredDraft;
      if (popped) {
        options = { ...options };
        delete options.restoredDraft;
        const displayText = options.displayText ?? text;
        if (displayText === popped.displayText) {
          content = popped.modelText;
          text = popped.modelText;
          options = {
            ...options,
            displayText: popped.displayText,
            submittedPrompt: popped.submittedPrompt,
            humanInput: popped.humanInput,
            hasUnknownInput: popped.hasUnknownInput,
            pasteExpansions: popped.pasteExpansions,
          };
        } else {
          if (popped.pasteExpansions?.size && !options.pasteExpansions?.size) {
            content = expandPendingPastePlaceholders(
              text,
              popped.pasteExpansions,
            );
            text = content;
            options.pasteExpansions = popped.pasteExpansions;
          }
          if (popped.hasUnknownInput) {
            options.humanInput = undefined;
            options.hasUnknownInput = true;
          }
        }
      }
      const { parts, notices } = imagePathsToParts(imagePaths ?? []);
      for (const notice of notices) apply({ type: 'warning', text: notice });
      if (notices.length > 0) return false;
      const prompt: PartListUnion =
        parts.length > 0 ? [...normalizeParts(content), ...parts] : content;
      if (
        !text.trim() &&
        normalizeParts(prompt).every((part) => part.text !== undefined)
      ) {
        return false;
      }
      const generated =
        options?.invocationEchoed === true ||
        options?.modelOverride !== undefined ||
        options?.refreshContextFilesOnWrite !== undefined ||
        options?.onComplete !== undefined ||
        (typeof content !== 'string' && options?.submittedPrompt === undefined);
      const inputMetadata = {
        displayText: options?.displayText,
        humanInput: options?.humanInput,
        hasUnknownInput: options?.hasUnknownInput,
        pasteExpansions: options?.pasteExpansions,
      };
      if (streamingRef.current) {
        pushQueue({
          ...inputMetadata,
          text,
          content: prompt,
          imagePaths: imagePaths ? [...imagePaths] : undefined,
          submittedPrompt: generated
            ? options?.submittedPrompt
            : (options?.submittedPrompt ?? text),
          deferUntilIdle: generated || options?.deferUntilIdle,
          turnOptions: generated
            ? options
            : { ...options, submittedPrompt: options?.submittedPrompt ?? text },
          generated,
        });
        return true;
      }
      const promptId = options?.promptId ?? nextLivePromptId(config);
      const held =
        !generated &&
        hooksHear({ text, displayText: options?.displayText, imagePaths });
      if (!options?.invocationEchoed && !held) {
        apply(
          userRow(
            {
              text,
              displayText: options?.displayText,
              pasteExpansions: options?.pasteExpansions,
            },
            promptId,
          ),
        );
      }
      void runTurn(
        prompt,
        promptId,
        options,
        generated
          ? undefined
          : {
              ...inputMetadata,
              text,
              imagePaths: imagePaths ? [...imagePaths] : undefined,
              submittedPrompt: options?.submittedPrompt ?? text,
            },
        undefined,
        held,
      );
      return true;
    },
    [config, apply, pushQueue, runTurn, hooksHear],
  );

  // 【補足】Mod が投入したプロンプトを 1 件取り出してターンとして実行する。ストリーミング中・保留中・
  // Goal がターンを握っている場合は実行しない。frameModPrompt で Mod 由来であることを示す枠を付けて送る。
  const runModPrompt = useCallback((): boolean => {
    if (
      !mountedRef.current ||
      streamingRef.current ||
      modPromptHeldRef.current ||
      goalOwnsSessionTurns(config)
    )
      return false;
    const prompt = getInteractiveModSession(config)?.takeSubmittedPrompt();
    if (!prompt) return false;
    const promptId = nextLivePromptId(config);
    void runTurn(frameModPrompt(prompt), promptId, {
      submittedPrompt: prompt.text,
      ...(prompt.context?.length ? { promptContext: prompt.context } : {}),
      modPrompt: prompt,
    });
    return true;
  }, [config, runTurn]);

  const interrupt = useCallback(
    (onSettled?: OpenTuiCancelSettled) => {
      skipRetryDelayRef.current = undefined;
      failedRequestRef.current = null;
      const active = activeTurnRef.current;
      if (active && active.seq === turnSeqRef.current) {
        // The person stopped the session's work: the Mods' prompts still
        // queued do not start, nor do those the stopped turn's hooks submit.
        // ユーザーがセッションの作業を止めた: まだキューにある Mod のプロンプトも、止めたターンの
        // フックが投入するプロンプトも開始しない。
        // 【補足】abort() を呼ぶと runTurn 内の for await が終了/例外になり、finally 節で onCancelSettled
        // （`??=` は未設定のときだけ代入）が呼ばれる。実行中ターンが無ければ即座に cancelled を通知する。
        getInteractiveModSession(config)?.stopSubmittedPrompts();
        active.interrupted = true;
        active.onCancelSettled ??= onSettled;
        updateExecutingShells([]);
        abortRef.current?.abort();
      } else {
        onSettled?.({ kind: 'cancelled', queued: null, prompt: null });
      }
    },
    [config, updateExecutingShells],
  );

  // 【補足】ユーザー入力なしでツールを 1 つ直接実行するターンを開始する（空のプロンプト + toolCall）。
  // スラッシュコマンドの `schedule_tool` 結果を受けて opentui-app-shell.tsx から（onScheduleTool 経由で）呼ばれる。
  const scheduleTool = useCallback(
    (
      name: string,
      args: Record<string, unknown>,
      restoreResponseBinding?: RestoreToolResponseBinding,
    ) => {
      if (!mountedRef.current || streamingRef.current) return false;
      void runTurn([], nextLivePromptId(config), {
        toolCall: {
          name,
          args,
          ...(restoreResponseBinding ? { restoreResponseBinding } : {}),
        },
      });
      return true;
    },
    [config, runTurn],
  );

  const notifyInputProcessed = useCallback(() => {
    if (activeTurnRef.current) activeTurnRef.current.canUndoLog = false;
  }, []);

  // 【補足】リトライ操作。リトライ待ちのカウントダウン中なら待ちを飛ばして即再試行し、そうでなければ
  // 最後に失敗したリクエストを再送する。インラインのモデル上書きはリトライ時に解除し、
  // セッションのモデルで再試行する（その旨を info 行で表示）。
  const retryLastPrompt = useCallback(() => {
    const skip = skipRetryDelayRef.current;
    if (skip) {
      skipRetryDelayRef.current = undefined;
      apply({ type: 'retry-countdown-clear', isContinuation: true });
      skip();
      return;
    }
    if (streamingRef.current || waitingCallsRef.current.length) return;
    const failed = failedRequestRef.current;
    if (!failed) {
      apply({ type: 'info', text: 'No failed request to retry.' });
      return;
    }
    let request = failed.request;
    if (request.inlineModelOverride) {
      request = {
        ...request,
        modelOverride: undefined,
        inlineModelOverride: false,
      };
      apply({
        type: 'info',
        text: `Inline model override cleared on retry — retrying on the session model (${config.getModel()}).`,
      });
    }
    void runTurn(
      request.content,
      failed.promptId,
      failed.options,
      undefined,
      request,
    );
  }, [apply, config, runTurn]);

  const resetTranscript = useCallback(
    (events: readonly OpenTuiStreamEvent[]) => {
      const onReset = activeTurnRef.current?.onCancelSettled;
      modPromptHeldRef.current = false;
      skipRetryDelayRef.current = undefined;
      failedRequestRef.current = null;
      // Commit the accepted partial before invalidating its generation; a late
      // finally must not finalize the successor adapter.
      // 世代を無効化する前に、受理済みの途中出力を確定させる。遅れて実行される finally が後続の
      // アダプターを確定させてしまってはならない。
      // 【補足】resetTranscript はセッション切替/再開時に呼ばれ、実行中ターンを破棄して
      // 履歴を events から作り直す。
      dualOutput?.finalizeAssistantMessage();
      turnSeqRef.current += 1;
      activeTurnRef.current = null;
      const abort = abortRef.current;
      abortRef.current = null;
      // Settle parked confirmations as Cancel so the scheduler's queue wakes
      // and its completion callback fires — otherwise the generator parks
      // forever (P2-3). Post-abort answers are treated as Cancel anyway
      // (coreToolScheduler handleConfirmationResponse).
      // 保留中の確認を Cancel として決着させ、スケジューラーのキューを起こして完了コールバックを
      // 発火させる — さもないとジェネレーターが永遠に止まったままになる（P2-3）。中断後の応答は
      // いずれにせよ Cancel として扱われる（coreToolScheduler の handleConfirmationResponse）。
      for (const call of waitingCallsRef.current) {
        void call.confirmationDetails
          .onConfirm(ToolConfirmationOutcome.Cancel)
          .catch(() => {});
      }
      abort?.abort();
      updateExecutingShells([]);
      queueRef.current = [];
      syncQueue();
      waitingCallsRef.current = [];
      setWaitingCalls([]);
      // Synchronous: a submit right after the reset must start a fresh turn,
      // not land in the dying one's queue.
      // 同期的に行う: リセット直後の送信は、終わりかけのターンのキューに入るのではなく、
      // 新しいターンを開始しなければならない。
      setBusy(false);
      itemsRef.current = foldBatch(events);
      setItems(itemsRef.current);
      onReset?.({ kind: 'reset' });
    },
    [dualOutput, setBusy, syncQueue, updateExecutingShells],
  );

  // 【補足】指定したユーザー行より前までトランスクリプトを巻き戻す（/rewind 等）。折りたたみ要約行は除き、
  // 各項目から「復元時に非表示」フラグ suppressOnRestore を外して（stripSuppressOnRestore）見える状態で残す。
  // 呼び出し元: opentui-app-shell.tsx の rewind()（onRewindTranscript 経由）。
  const rewindTranscript = useCallback(
    (userId: string) => {
      const index = itemsRef.current.findIndex((item) => item.id === userId);
      if (index < 0) return;
      const retained = itemsRef.current
        .slice(0, index)
        .filter((item) => item.display?.kind !== 'collapse-summary')
        .map(stripSuppressOnRestore);
      resetTranscript([]);
      itemsRef.current = retained;
      setItems(retained);
      return retained;
    },
    [resetTranscript],
  );

  const isCurrentHistory = useCallback(
    (snapshot: readonly LiveHistoryItem[]) =>
      mountedRef.current &&
      !streamingRef.current &&
      itemsRef.current === snapshot,
    [],
  );

  const settleWaitingCall = useCallback((callId: string) => {
    setWaitingCalls((prev) => prev.filter((c) => c.callId !== callId));
  }, []);

  // 【補足】マウント/アンマウント処理。アンマウント時（return の関数）は世代を進めて実行中ターンを
  // 無効化し、中断して後始末する。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      executingShellsRef.current = [];
      skipRetryDelayRef.current = undefined;
      failedRequestRef.current = null;
      dualOutput?.finalizeAssistantMessage();
      turnSeqRef.current += 1;
      activeTurnRef.current = null;
      queueRef.current = [];
      abortRef.current?.abort();
    };
  }, [dualOutput]);

  return {
    items,
    streaming,
    streamingCharsRef,
    isReceivingContent,
    waitingCalls,
    foregroundShell: getForegroundShell(),
    promoteShellToBackground,
    writeShellInput,
    resizeShell,
    scrollShell,
    messageQueue: queue,
    popQueue,
    submit,
    runModPrompt,
    interrupt,
    retryLastPrompt,
    notifyInputProcessed,
    scheduleTool,
    isCurrentHistory,
    rewindTranscript,
    resetTranscript,
    applyEvent: apply,
    settleWaitingCall,
  };
}
