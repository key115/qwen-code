/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つの CLI セッション（対話 TUI / ヘッドレス / ACP）に対応する「Mods」の
// ホスト側セッション管理。Mod は拡張機能（extension）が同梱するサードパーティの JS プラグインで、
// packages/core/src/mods/runtime.ts の ModRuntime（ワーカースレッド上の QuickJS サンドボックス）で実行される。
// ModSession はその ModRuntime を生成し、CLI 側のイベントを Mod のフック（hook）へ橋渡しする:
//   - スラッシュコマンド（loadCommands → ICommandLoader として CommandService に登録）
//   - ツール呼び出しのミドルウェア（toolCall）、プロンプト送信（submitPrompt / prompt.submit）
//   - ターンの開始/終了（startTurn / completeTurn → turn.start / turn.complete）
//   - UI 描画（プロンプト上部の「バンド」= AbovePrompt の render、トランスクリプト行の watchRow / askRow）
//   - Mod 自身によるプロンプト投入（$.prompt.submit → queuePrompt / takeSubmittedPrompt）
//   - セッション切替（/clear・/resume → syncSession）と終了（close → session.end）
// 重要な設計: Mod への全ディスパッチは toolQueue（Promise チェーン）で直列化され、同時に 1 つしか走らない。
// 各処理は AbortSignal（lifetime / toolGeneration / endLifetime 等）で中断可能になっており、
// 実行前に「許可されているか（allowed）」「拡張機能が有効か（active）」「セッションが現行か」を毎回確認する。
// 生成元: packages/cli/src/services/interactive-mod-session.ts（TUI）、
// packages/cli/src/acp-integration/session/acp-mod-session.ts（ACP）、
// packages/cli/src/nonInteractiveCli.ts / nonInteractive/session.ts（ヘッドレス）の ModSession.create()。
// 用語: host = Mod を表示・実行する側（terminal / desktop(ACP)）、band = 入力欄の上に Mod が描く領域、
// row = トランスクリプト（会話履歴）の 1 行で Mod が書き換え/翻訳しうるもの、Claude Code = 互換対象の他製品。
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import {
  loadModSource,
  loadModDependencies,
} from '@qwen-code/qwen-code-core/mods/discovery.js';
import {
  orderModPlugins,
  resolveModDependency,
} from '@qwen-code/qwen-code-core/mods/dependencies.js';
import {
  resolveModOptions,
  resolveModToolDialect,
  resolveModUnsupportedEvents,
} from '@qwen-code/qwen-code-core/mods/options.js';
import { ModRuntime } from '@qwen-code/qwen-code-core/mods/runtime.js';
import { ModStore } from '@qwen-code/qwen-code-core/mods/store.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  ENGINE_NODE,
  invalidRenderText,
  type ModBandInput,
  type ModRenderElement,
  type ModRenderInput,
  type ModRenderSite,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import type { ModToolCall } from '@qwen-code/qwen-code-core/mods/tool-events.js';
import {
  MOD_END_TIMEOUT_MS,
  MOD_MAX_BYTES,
} from '@qwen-code/qwen-code-core/mods/types.js';
import type {
  ModCommandPresentation,
  ModHostReads,
  ModLog,
  ModPromptSubmit,
  ModQueuedPrompt,
  ModSessionFacts,
  ModTurnComplete,
  ModTurnStart,
  ModTurnUsage,
} from '@qwen-code/qwen-code-core/mods/types.js';
import { runOutsideAgentContext } from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import type { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { stableJson } from '@qwen-code/qwen-code-core/services/execution-environment.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core/core/turn.js';
import type { ApiResponseEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  EVENT_API_RESPONSE,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { isInternalPromptId } from '@qwen-code/qwen-code-core/utils/internalPromptIds.js';
import {
  createDebugLogger,
  isDebugLogFileEnabled,
} from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';
import type { LoadedSettings } from '../config/settings.js';
import type { ICommandLoader } from '../services/types.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import {
  cpLen,
  cpSlice,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  stripUnsafeCharacters,
} from '../ui/utils/textUtils.js';
import { registerCleanup } from '../utils/cleanup.js';
import { flushOutput } from '../utils/flush-output.js';
import { projectJsonStringToByteBudget } from '../utils/json-string-byte-projection.js';
import { completeModModel, modModelUsage } from './mod-model.js';
import { modHostReads } from './mod-host-reads.js';
import {
  ModRows,
  type ModRowAuthorization,
  type ModRowInput,
} from './mod-rows.js';
import {
  displayTranslationTarget,
  drawsTranslatedRows,
  translateDisplayText,
  type DisplayTranslationTarget,
} from './display-translation-mod.js';
import type { JsonOutputAdapterInterface } from '../nonInteractive/io/BaseJsonOutputAdapter.js';

const logger = createDebugLogger('MODS');

/**
 * How many turns the Mods' own prompts may start before the person sends one:
 * a hook that submits a prompt at every turn's end would otherwise never stop.
 *
 * 日本語
 * 人がプロンプトを送るまでの間に、Mod 自身のプロンプトが開始してよいターン数:
 * これが無いと、毎ターンの終わりにプロンプトを送るフックが永遠に止まらない。
 * 【補足】無限ループ（Mod がプロンプトを送る → ターン終了 → また送る…）を防ぐ安全弁。
 */
export const MOD_PROMPT_TURN_LIMIT = 8;
// A resize redraws the band once it has settled; renders otherwise run at
// Claude Code's rate for an expanded band, and at its steady rate for a second
// after one ran longer than that.
// 日本語
// 画面サイズ変更（resize）後は落ち着いてから 1 回だけバンドを再描画する。それ以外の描画は、
// Claude Code が展開状態のバンドに使う頻度で行い、描画がそれより長くかかった後の 1 秒間は定常の頻度で行う。
// 【補足】各定数: SETTLE=リサイズ後の待ち時間 150ms、LIVE=通常の最短間隔 34ms（約 30fps）、
// STEADY=遅い描画の後の間隔 100ms、SLOW=STEADY を適用する期間 1 秒、ROW_RENDER_TIMEOUT=行描画のタイムアウト 30 秒。
const RENDER_SETTLE_MS = 150;
const RENDER_LIVE_MS = 34;
const RENDER_STEADY_MS = 100;
const RENDER_SLOW_MS = 1_000;
const ROW_RENDER_TIMEOUT_MS = 30_000;

// 【補足】ターミナル（TUI）のホストが ModSession に提供するコールバック群。
// 実装: packages/cli/src/services/interactive-mod-session.ts。メソッド名の後ろの `?` は「実装しなくてもよい」メソッド。
export interface ModTerminalHost {
  surface: 'terminal';
  log(entry: ModLog, plugin: string, sessionId: string): void;
  presentation(): ModCommandPresentation;
  /** The render sites the terminal draws, read once at load. （ターミナルが描画する描画サイト。読み込み時に 1 回読まれる。） */
  sites?(): readonly ModRenderSite[];
  /** Whether the terminal raises `prompt.submit`, read once at load. （ターミナルが `prompt.submit` イベントを発生させるか。読み込み時に 1 回読まれる。） */
  prompts?(): boolean;
  /**
   * Whether the terminal runs the prompts the Mods submit with
   * `$.prompt.submit`, read once at load.
   *
   * 日本語
   * Mod が `$.prompt.submit` で投入したプロンプトをターミナルが実行するか。読み込み時に 1 回読まれる。
   */
  runsPrompts?(): boolean;
  /** A Mod's prompt was queued, for the terminal to run once idle. （Mod のプロンプトがキューに入った通知。ターミナルはアイドルになったら実行する。） */
  promptQueued?(): void;
  /** Draws the tree the band's hooks settled on, drawn by `owner`. （バンドのフックが確定した描画ツリーを描く。`owner` は描いた Mod 名。） */
  draw?(tree: ModRenderElement, owner: string): void;
}

/**
 * An ACP session: it reports each log line itself and raises neither prompts
 * nor tool middleware. Its stdout carries the protocol, so nothing is printed.
 * Its surface is `desktop` where its client draws the rows `sites` names, and
 * none otherwise.
 *
 * 日本語
 * ACP セッション: 各ログ行は自身で報告し、プロンプトもツールミドルウェアも発生させない。
 * 標準出力はプロトコル（JSON-RPC）を運ぶので、何も print しない。クライアントが `sites` の示す行を描画する場合は
 * surface が `desktop`、そうでなければ null。
 * 【補足】実装: packages/cli/src/acp-integration/session/acp-mod-session.ts。
 */
export interface ModAcpHost {
  surface: 'desktop' | null;
  log(entry: ModLog, plugin: string, sessionId: string): void;
  /** The row sites the client draws, read once at load. （クライアントが描画する行サイト。読み込み時に 1 回読まれる。） */
  sites?(): readonly ModRenderSite[];
}

// 【補足】出力先のユニオン型。JSON 出力アダプタ（ヘッドレスの stream-json 等）、ターミナル、ACP のいずれか。
// `Pick<T, 'k'>` は型 T からプロパティ k だけを取り出したユーティリティ型。
// 実行時の判別は `'surface' in this.output`（in 演算子による型の絞り込み）で行う（下の host ゲッター参照）。
type ModOutput =
  | Pick<JsonOutputAdapterInterface, 'emitSystemMessage'>
  | ModTerminalHost
  | ModAcpHost;

/**
 * A main-loop turn the Mods hear: `turn.start` once its prompt is admitted,
 * then its end. The host hands it every event of the turn's model streams.
 *
 * 日本語
 * Mods が聞くメインループのターン: プロンプトが受け入れられた時点で `turn.start`、そして終了。
 * ホストはターンのモデルストリームの全イベントをこれに渡す。
 * 【補足】startTurn() の戻り値。呼び出し元（interactive-mod-session.ts 経由の ui/hooks/use-llm-stream.ts、
 * ui/opentui/live-turn.ts、acp-integration/session/acp-mod-session.ts 等）がストリームの各イベントで
 * saw() を呼び、ターン終了時に complete() を呼ぶ。
 */
export interface ModTurn {
  readonly id: string;
  /** Reads one event: the answer, what the turn cost and whether it failed. （イベントを 1 つ読む: 回答本文、ターンのコスト（トークン使用量）、失敗したかどうか。） */
  saw(event: ServerLlmStreamEvent): void;
  /**
   * Reports the end once and resolves after the `turn.complete` hooks ran.
   * Without `aborted` or `error`, the events say how the turn ended.
   *
   * 日本語
   * 終了を 1 回だけ報告し、`turn.complete` フックが実行された後に解決（resolve）する。
   * `aborted` も `error` も渡さなければ、ターンの終わり方はイベントから判断される。
   */
  complete(ending?: 'aborted' | 'error'): Promise<void>;
}

/** A remote client's row, as `askRow` answers it. （`askRow` が返す、リモートクライアント（ACP）の行に対する答え。unhooked=フック無し、unanswered=答えが出る前に終わった、answered=回答（書き換え後の props があれば付く）。） */
export type ModRowAnswer =
  | { status: 'unhooked' }
  | { status: 'unanswered' }
  | { status: 'answered'; props?: Record<string, unknown> };

// 【補足】実行中ターンの内部状態。abort は「ホスト側でターンを中断する関数」（$.turn.abort から呼ばれる）。
interface RunningTurn {
  id: string;
  sessionId: string;
  startedAt: number;
  abort: () => boolean;
  aborting: boolean;
  // The response arriving now, and the last one that finished.
  // 今まさに届いている応答（streaming）と、最後に完了した応答（answer）。
  streaming: string;
  answer: string;
  failed: boolean;
  usage?: Omit<ModTurnUsage, 'model'>;
  model?: string;
  // The host's prompt id for the turn's requests, when it has one.
  // ターンのリクエストに付くホスト側のプロンプト ID（ある場合）。
  promptId?: string;
  // Its turn.complete dispatch, once the turn has ended.
  // ターン終了後の turn.complete ディスパッチ（Promise）。二重に終了処理しないための目印でもある。
  ended?: Promise<void>;
}

// 【補足】ModSession 本体。ICommandLoader を実装しているので、Mod が定義したスラッシュコマンドを
// 他のコマンドローダーと同様に CommandService へ提供できる。
export class ModSession implements ICommandLoader {
  private readonly mods: Array<{
    id: string;
    name: string;
  }> = [];
  private runtime?: ModRuntime;
  // 【補足】toolQueue は Mod へのディスパッチを直列化するための Promise チェーン。新しい処理は
  // `this.toolQueue.then(...)` で末尾に繋ぎ、`task.catch(() => {})` を新しい末尾にする（失敗しても後続を止めない）。
  // Java でいえば単一スレッドの ExecutorService にタスクを投入するのに近い。
  // lifetime はセッション全体の寿命を表す AbortController（close で abort）。
  private toolQueue: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  // A close cancels other hooks at once; a turn.complete that is running or
  // queued gets the end budget first.
  // close は他のフックを即座に取り消すが、実行中またはキュー内の turn.complete には先に終了用の時間枠を与える。
  private readonly endLifetime = new AbortController();
  private initialization?: Promise<void>;
  private closing?: Promise<void>;
  private logsReady = false;
  private readonly pendingLogs: Array<
    // A turn.complete text is already cut to its own 4,096.
    // turn.complete のテキストはすでに独自に 4,096 文字に切り詰められている（isTurnNote の印で区別する）。
    ModLog & { plugin: string; sessionId: string; isTurnNote?: true }
  > = [];
  // Text mode prints the answer as the run ends; a turn's note goes beneath.
  // テキスト出力モードは実行終了時に回答を出力し、ターンの注記（note）はその下に出す。
  private readonly notes: string[] = [];
  private activeCommand?: AbortController;
  private commandSignal?: AbortSignal;
  private toolSignal?: AbortSignal;
  private sessionId: string;
  // What `$.session` reports describes `sessionId`. The config switches first
  // on /clear and /resume, so these stay with the old session until its end.
  // `$.session` が報告する内容は `sessionId` のセッションを表す。/clear や /resume では Config の方が
  // 先に切り替わるので、これらのフィールドは古いセッションが終わるまでそちらに留まる。
  private adoptedAt = Date.now();
  private startedAt?: number;
  private recorder?: ChatRecordingService;
  private context = { tokens: 0, window: 0 };
  private turn?: RunningTurn;
  // Prompts the Mods submitted, each waiting for the session to be idle.
  // Mods が投入したプロンプト。それぞれセッションがアイドルになるのを待っている。
  private readonly submitted: Array<ModQueuedPrompt & { sessionId: string }> =
    [];
  // Turns the Mods' prompts started since the person last sent one.
  // 人が最後にプロンプトを送ってから、Mods のプロンプトが開始したターン数。
  private modTurns = 0;
  // The person stopped a turn and has not sent a prompt since: what the Mods
  // submit does not run, also a call a hook did not await before it ended.
  // 人がターンを止め、その後プロンプトを送っていない状態: Mods が投入したものは実行しない。
  // フックが終了前に await しなかった呼び出しも同様。
  private stopped = false;
  // The session each prompt taken to run was queued for.
  // 実行のために取り出した各プロンプトが、どのセッション向けにキューされていたか。
  // 【補足】WeakMap なのでプロンプトオブジェクトが不要になれば自動的にエントリも消える。
  private readonly taken = new WeakMap<ModQueuedPrompt, string>();
  // Also runs on every API response, so a session that no hook saw still has
  // its figures when it ends. A subagent's response emits from inside its
  // agent frame, whose model would otherwise answer for the main session.
  // 全 API 応答のたびにも実行されるので、どのフックも見なかったセッションでも終了時に数値を持っている。
  // サブエージェントの応答はそのエージェントのフレーム内から発行され、そのままではそのモデルが
  // メインセッションの値として答えてしまう（だから runOutsideAgentContext で外側の文脈で読む）。
  // 【補足】observe は uiTelemetryService の 'update' イベントのリスナー（コンストラクタで登録、close で解除）。
  // アロー関数のフィールドにしているのは、this を束縛したまま on/off に同じ関数参照を渡すため。
  private readonly observe = (update?: { event?: { 'event.name'?: string } }) =>
    runOutsideAgentContext(() => {
      if (this.config.getSessionId() !== this.sessionId) return;
      this.recorder = this.config.getChatRecordingService();
      this.context = {
        // One ACP process serves many sessions, so the process-wide count is
        // whichever answered last; the session's own chat keeps its own.
        // Use a passive read because route adoption can emit another update.
        // 1 つの ACP プロセスは多数のセッションを処理するので、プロセス全体のカウントは最後に応答したものになる。
        // セッション自身のチャットは自分の値を保持している。
        // ルートの採用が別の update を発行しうるので、副作用の無い読み取り（peek）を使う。
        tokens: this.acp
          ? this.chatTokens()
          : uiTelemetryService.getLastPromptTokenCount(),
        window: this.config.getContentGeneratorConfig()?.contextWindowSize || 0,
      };
      // A turn reports the model of its last main-conversation response.
      // ターンは、メイン会話の最後の応答のモデルを報告する。
      const event = update?.event;
      if (!this.turn || event?.['event.name'] !== EVENT_API_RESPONSE) return;
      const response = event as unknown as ApiResponseEvent;
      if (
        response.subagent_name === undefined &&
        !isInternalPromptId(response.prompt_id) &&
        // A concurrent /btw answers under a prompt id of its own.
        // 並行して走る /btw は独自のプロンプト ID で応答する（だからプロンプト ID で区別する）。
        (this.turn.promptId === undefined ||
          response.prompt_id === this.turn.promptId)
      )
        this.turn.model = response.model;
    });
  private toolGeneration = new AbortController();
  // The render sites the terminal offered at load.
  // 読み込み時にターミナルが提示した描画サイト。
  private sites: readonly ModRenderSite[] = [];
  // The band's renders: the host's latest input, keyed as Claude Code keys
  // it, and the one render that may wait in the queue or run.
  // バンドの描画状態: ホストからの最新入力（Claude Code と同じ方法でキー化）と、キューで待つか実行中の
  // 1 つの描画。
  // 【補足】state: idle（何もしていない）→ waiting（キューで待機）→ running（実行中）。
  // again は「実行中に新しい要求が来たので終わったらもう一度描く」フラグ。settle / wait はタイマー。
  // ReturnType<typeof setTimeout> は setTimeout の戻り値の型（Node では Timeout オブジェクト）を取り出す書き方。
  private readonly band: {
    input?: ModBandInput;
    key?: string;
    size?: string;
    settle?: ReturnType<typeof setTimeout>;
    wait?: ReturnType<typeof setTimeout>;
    state: 'idle' | 'waiting' | 'running';
    again: boolean;
    startedAt: number;
    steadyUntil: number;
  } = {
    state: 'idle',
    again: false,
    startedAt: -Infinity,
    steadyUntil: 0,
  };
  // Who hears the Mods adopt another session.
  // Mods が別セッションを採用したことを聞くリスナーたち。
  private readonly sessionListeners = new Set<() => void>();
  // Only installed hooks join the dispatch queue. Translation waits outside it.
  // ディスパッチキューに加わるのはインストールされたフックだけ。翻訳はキューの外で待つ。
  // 【補足】ModRows（./mod-rows.ts）はトランスクリプト行ごとの描画結果のキャッシュとスケジューラ。
  private readonly rows = new ModRows(
    (task) => {
      void task().catch((error) =>
        logger.debug(`Mod ui.render: ${String(error)}`),
      );
    },
    (input, wanted) => this.renderRow(input, wanted),
  );
  private unregisterCleanup: () => void;

  constructor(
    private readonly config: Config,
    private readonly output: ModOutput,
    private readonly optionScopes: readonly unknown[] = [],
    // Installed Mods and display translation have separate opt-ins.
    // インストール済み Mods と表示翻訳は、それぞれ別々に有効化（opt-in）する。
    private readonly sources: {
      extensions: boolean;
      translation?: DisplayTranslationTarget;
    } = { extensions: true },
    // What Mods read of the environment and settings; absent, neither.
    // Mods が読める環境変数と設定。省略時はどちらも読めない。
    private readonly reads?: ModHostReads,
  ) {
    this.sessionId = config.getSessionId();
    allowTelemetryListener(1);
    uiTelemetryService.on('update', this.observe);
    this.unregisterCleanup = registerCleanup(
      // No result follows an exit, so a note of the turn it ended is due.
      // 終了（exit）の後に結果は続かないので、終了させたターンの注記をここで出す必要がある。
      // 【補足】registerCleanup（../utils/cleanup.ts）はプロセス終了時の後始末関数を登録する。
      // ターミナルの場合は first: true（登録リストの先頭に unshift される）で他の後始末より先に実行させる。
      () => this.close().then(() => this.flushOutput()),
      { first: Boolean(this.terminal) },
    );
  }

  // 【補足】ファクトリメソッド。設定 experimental.mods が true か、表示翻訳が有効な場合だけ ModSession を作り、
  // どちらも無効なら undefined を返す（呼び出し側は `modSession?.xxx` のように扱う）。
  // optionScopes は Mod のオプション（pluginConfigs）をシステム既定 → ユーザー → システムの順に渡す。
  static create(
    config: Config,
    settings: LoadedSettings,
    output: ModOutput,
  ): ModSession | undefined {
    const extensions = settings.merged.experimental?.mods === true;
    // Only a host that draws rows has rows to translate.
    // 行を描画するホストだけが、翻訳すべき行を持つ。
    const translation =
      'surface' in output ? displayTranslationTarget(settings) : undefined;
    return extensions || translation
      ? new ModSession(
          config,
          output,
          [
            settings.systemDefaults.settings.pluginConfigs,
            settings.user.settings.pluginConfigs,
            settings.system.settings.pluginConfigs,
          ],
          { extensions, translation },
          modHostReads(settings),
        )
      : undefined;
  }

  // 【補足】`get` はゲッター（プロパティのように this.host で呼べるメソッド）。出力先の種類を判別する。
  private get host(): ModTerminalHost | ModAcpHost | undefined {
    return 'surface' in this.output ? this.output : undefined;
  }

  private get terminal(): ModTerminalHost | undefined {
    return this.host?.surface === 'terminal' ? this.host : undefined;
  }

  private get acp(): boolean {
    return this.host !== undefined && this.host.surface !== 'terminal';
  }

  private chatTokens(): number {
    const client = this.config.getLlmClient();
    return client?.isInitialized()
      ? client.getChat().peekLastPromptTokenCount()
      : 0;
  }

  // 【補足】この実行形態で Mods を許可するかの判定。ホストの種類と実行モードの整合性（対話⇔ターミナル、
  // Zed 統合⇔ACP）に加え、フック全無効・ベアモード・セーフモード・リモート実行環境・管理されたフック・
  // サンドボックス・セッションエージェントのいずれかなら不許可にする（サードパーティコードを動かさない）。
  private permitsMods(): boolean {
    return (
      this.config.isInteractive() === Boolean(this.terminal) &&
      this.config.getExperimentalZedIntegration() === this.acp &&
      !this.config.getDisableAllHooks() &&
      !this.config.getBareMode() &&
      !this.config.isSafeMode() &&
      !this.config.getExecutionEnvironment() &&
      !this.config.getExecutionEnvironmentFactory() &&
      !this.config.getHookSystem()?.isManaged() &&
      !this.config.getSandbox() &&
      !this.config.isSessionAgentSession()
    );
  }

  // Workspace trust gates installed Mods, which run third-party code.
  // インストール済み Mods はサードパーティのコードを実行するので、ワークスペースの信頼（trust）で制限する。
  private allowed(): boolean {
    return this.permitsMods() && this.config.isTrustedFolder();
  }

  // 【補足】Mods を読み込む（初回のみ。`??=` で Promise をキャッシュし、並行呼び出しでも load は 1 回）。
  // 不許可に変わった場合、すでに Mod を読み込み済みなら close して例外、未読み込みなら何もしない。
  // 翻訳だけ（Mod 無し）の場合は未信頼フォルダでも続行できる。
  async initialize(signal: AbortSignal): Promise<void> {
    if (this.closing) throw new Error('Mod session is closed.');
    if (
      !this.permitsMods() ||
      ((this.mods.length > 0 || !this.sources.translation) &&
        !this.config.isTrustedFolder())
    ) {
      if (this.mods.length) {
        await this.close();
        throw new Error('Mods are no longer permitted in this session.');
      }
      return;
    }
    this.initialization ??= this.load(
      AbortSignal.any([signal, this.lifetime.signal]),
    );
    await this.initialization;
  }

  // 【補足】有効な拡張機能から Mod のソースを集め、依存関係を解決して ModRuntime.createGroup() で起動する。
  // 手順:
  //   1. 有効な拡張機能ごとに loadModSource()（Mod を同梱していなければ source は undefined）と各種オプションを解決。
  //   2. source を持つものから依存関係をたどり（幅優先）、到達可能な拡張機能を集める。
  //   3. orderModPlugins() で依存順に並べ、Mod（source あり）だけを ModRuntime に登録する。
  //   4. 失敗したら runtime を破棄して例外を再送出する。
  // createGroup に渡す多数の引数は、Mod からホスト機能を呼ぶためのコールバック（ログ、ツール解決、セッション情報、
  // ターン中断、再描画、プロンプト投入、LLM 呼び出し、ストア、環境読み取り等）。
  private async load(signal: AbortSignal): Promise<void> {
    const sites = (this.sites = this.host?.sites?.() ?? []);
    if (!this.sources.extensions || !this.config.isTrustedFolder()) return;
    try {
      const candidates = [];
      for (const extension of this.config
        .getExtensions()
        .filter(
          (item) => item.isActive && item.format !== 'agent-plugins-v1',
        )) {
        signal.throwIfAborted();
        try {
          const source = await loadModSource(extension.path);
          const marketplace =
            extension.installMetadata?.marketplaceConfig?.name;
          candidates.push({
            extension,
            name: extension.name,
            version: extension.version,
            marketplace,
            source,
            dependencies: source?.dependencies ?? [],
            toolDialect: source
              ? resolveModToolDialect(
                  this.optionScopes,
                  extension.name,
                  marketplace,
                )
              : undefined,
            unsupportedEvents: source
              ? resolveModUnsupportedEvents(
                  this.optionScopes,
                  extension.name,
                  marketplace,
                )
              : undefined,
            options: source
              ? resolveModOptions(
                  source.userConfig,
                  this.optionScopes,
                  extension.name,
                  marketplace,
                )
              : {},
          });
        } catch (error) {
          throw new Error(
            `Mod ${extension.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const pending = candidates.filter((item) => item.source);
      const reachable = new Set<(typeof candidates)[number]>();
      while (pending.length) {
        signal.throwIfAborted();
        const plugin = pending.shift()!;
        if (reachable.has(plugin)) continue;
        reachable.add(plugin);
        if (!plugin.source) {
          try {
            plugin.dependencies = await loadModDependencies(
              plugin.extension.path,
            );
          } catch (error) {
            throw new Error(
              `Mod dependency ${plugin.name}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        for (const dependency of plugin.dependencies) {
          pending.push(resolveModDependency(candidates, plugin, dependency));
        }
      }
      const selected = candidates.filter((item) => reachable.has(item));
      orderModPlugins(selected);
      // Ordinary providers participate in preflight, not Mod registration order.
      // 通常の（Mod を持たない）提供元は事前確認（preflight）には参加するが、Mod の登録順には含めない。
      const mods = selected
        .filter((item) => item.source)
        .map((plugin) => ({
          ...plugin,
          dependencies: plugin.dependencies.filter(
            (dependency) =>
              resolveModDependency(selected, plugin, dependency).source,
          ),
        }));
      const ordered = orderModPlugins(mods);
      if (ordered.length) {
        this.runtime = await ModRuntime.createGroup(
          ordered.map(
            ({
              extension,
              source,
              options,
              toolDialect,
              unsupportedEvents,
            }) => ({
              id: extension.id,
              name: extension.name,
              source: {
                root: source!.root,
                entry: source!.entry,
                source: source!.source,
              },
              options,
              toolDialect,
              unsupportedEvents,
            }),
          ),
          this.config.getTargetDir(),
          (entry, plugin) => {
            if (this.commandSignal?.aborted || this.toolSignal?.aborted) return;
            this.pendingLogs.push({
              ...entry,
              plugin,
              sessionId: this.sessionId,
            });
            if (this.logsReady) this.flushLogs();
          },
          signal,
          (name) => this.config.getToolRegistry().ensureTool(name),
          this.host?.surface ?? null,
          this.config.getCliVersion() || 'unknown',
          () => this.facts(),
          (turnId) => this.abortTurn(turnId),
          sites.length
            ? { sites, invalidate: (plugin) => this.invalidateRenders(plugin) }
            : undefined,
          this.terminal ? this.terminal.prompts?.() === true : !this.acp,
          // A terminal runs a Mod's own prompts only once it says so.
          // ターミナルは、そう宣言した場合に限り Mod 自身のプロンプトを実行する。
          this.acp || (this.terminal && this.terminal.runsPrompts?.() !== true)
            ? undefined
            : (prompt) => this.queuePrompt(prompt),
          (input, modelSignal) =>
            completeModModel(
              this.config,
              input,
              // During a session switch, the old session.end still runs
              // after Config has already adopted the new identity.
              // セッション切替中は、Config がすでに新しい ID を採用した後も古いセッションの session.end が走る。
              // 【補足】その場合はすでに中断済みのシグナルを渡し、古いセッションの Mod が LLM を呼べないようにする。
              this.sessionId === this.config.getSessionId()
                ? modelSignal
                : AbortSignal.abort(),
            ),
          new ModStore(path.join(Storage.getGlobalQwenDir(), 'mods', 'store')),
          !this.acp,
          this.reads,
          isDebugLogFileEnabled,
        );
        this.mods.push(
          ...ordered.map(({ extension }) => ({
            id: extension.id,
            name: extension.name,
          })),
        );
        // The first render runs after session.start.
        // 最初の描画は session.start の後に走る。
        this.requestRender();
      }
    } catch (error) {
      await this.runtime?.dispose();
      this.mods.length = 0;
      throw error;
    }
  }

  // 【補足】ICommandLoader の実装。各 Mod が定義したコマンドを SlashCommand に変換する。
  // action は toolQueue に積まれて直列実行され、実行直前に許可・有効性・セッションの一致を再確認する。
  // ターミナル向けには説明文や出力を sanitize（制御文字の除去）し、Mod が端末エスケープで画面を乱せないようにする。
  async loadCommands(signal: AbortSignal): Promise<SlashCommand[]> {
    await this.initialize(signal);
    return this.mods.flatMap((mod) =>
      this.runtime!.getCommands(mod.id).map(
        (command): SlashCommand => ({
          name: command.name,
          ...(command.aliases?.length && { altNames: command.aliases }),
          description: this.terminal
            ? sanitizeTerminalLine(command.description)
            : command.description,
          kind: CommandKind.FILE,
          source: 'plugin-command' as const,
          extensionName: this.terminal
            ? sanitizeTerminalLine(mod.name)
            : mod.name,
          // A headless run knows a terminal-only command and refuses it.
          // ヘッドレス実行はターミナル専用コマンドを認識し、拒否する。
          supportedModes: [
            this.terminal || command.isTerminalOnly
              ? 'interactive'
              : 'non_interactive',
          ],
          argumentHint:
            this.terminal && command.argumentHint !== undefined
              ? sanitizeTerminalLine(command.argumentHint)
              : command.argumentHint,
          modelInvocable: false,
          action: async (context, args) => {
            const active = AbortSignal.any([
              context.abortSignal ??
                (this.terminal ? this.lifetime.signal : signal),
              this.lifetime.signal,
            ]);
            const task = this.toolQueue.then(async () => {
              active.throwIfAborted();
              if (!this.allowed() || !this.active() || this.closing) {
                await this.runtime!.dispose();
                throw new Error(
                  `Mod ${mod.name} is disabled or its middleware chain changed.`,
                );
              }
              if (this.sessionId !== this.config.getSessionId())
                throw new Error(
                  'The Mod command belongs to a previous session.',
                );
              const controller = new AbortController();
              this.activeCommand = controller;
              const commandSignal = AbortSignal.any([
                active,
                controller.signal,
              ]);
              this.commandSignal = commandSignal;
              try {
                const content = await this.runtime!.runCommand(
                  command.name,
                  args,
                  commandSignal,
                  this.terminal?.presentation(),
                );
                commandSignal.throwIfAborted();
                return {
                  type: 'message' as const,
                  messageType: 'info' as const,
                  content: this.terminal
                    ? sanitizeTerminalText(stripUnsafeCharacters(content))
                    : content,
                };
              } finally {
                this.flushLogs();
                this.activeCommand = undefined;
                this.commandSignal = undefined;
              }
            });
            this.toolQueue = task.catch(() => {});
            return task;
          },
        }),
      ),
    );
  }

  // 【補足】ツール世代（toolGeneration）を無効化し、実行中の Mod 処理を中断させる。保留中のログと実行中のコマンドも破棄。
  // restoreTools() で新しい世代を作り直す。セッション切替の前に呼ばれる
  // （例: ui/commands/clearCommand.ts、ui/hooks/useResumeCommand.ts、ui/hooks/useBranchCommand.ts）。
  invalidateTools(): void {
    this.toolGeneration.abort();
    this.pendingLogs.length = 0;
    this.activeCommand?.abort();
  }

  async restoreTools(): Promise<void> {
    await this.toolQueue;
    if (!this.closing && this.sessionId === this.config.getSessionId()) {
      this.toolGeneration = new AbortController();
      this.requestRender();
      this.refreshRows();
    }
  }

  captureToolSignal(): AbortSignal {
    return this.toolGeneration.signal;
  }

  // 【補足】/clear や /resume で Config のセッション ID が変わったときに呼ばれ、Mods 側を新セッションに合わせる。
  // 古いセッションの session.end を実行してから、行・投入済みプロンプト・各種カウンタ・使用量を初期化する。
  async syncSession(reason: 'clear' | 'resume'): Promise<void> {
    const current = this.config.getSessionId();
    if (current === this.sessionId) {
      if (this.toolGeneration.signal.aborted) {
        this.toolGeneration = new AbortController();
        this.refreshRows();
      }
      return;
    }
    this.invalidateTools();
    const task = this.toolQueue.then(async () => {
      if (current === this.sessionId || this.closing) return;
      await this.end(reason);
      this.sessionId = current;
      // Rows are the old session's transcript.
      // 行は古いセッションのトランスクリプトのものなので消す。
      this.rows.clear();
      // A transcript that took the new session's id before this adoption
      // offers its rows again now.
      // この採用より前に新しいセッション ID を受け取ったトランスクリプトは、ここで行を改めて提示する。
      for (const listener of this.sessionListeners) listener();
      // The Mods' prompts and the turns they started belong to the old one.
      // Mods のプロンプトとそれが開始したターンは古いセッションに属する。
      this.submitted.length = 0;
      this.modTurns = 0;
      this.stopped = false;
      this.adoptedAt = Date.now();
      this.startedAt = undefined;
      this.recorder = undefined;
      this.context = { tokens: 0, window: 0 };
      // The adopted session may end before any hook or API response reads it.
      // 採用したセッションは、どのフックや API 応答もそれを読む前に終わるかもしれない（だから今すぐ記録する）。
      this.capture();
      this.toolGeneration = new AbortController();
      // The band's facts may differ in the adopted session.
      // 採用したセッションではバンドが表示する事実が異なるかもしれない。
      this.requestRender();
    });
    this.toolQueue = task.catch(() => {});
    await task;
  }

  get hasToolHooks(): boolean {
    return this.runtime?.hasToolHooks === true;
  }

  /**
   * Reports the band's input. A change of its key renders, after a change of
   * width or of `maxRows` has settled; a change of height alone does not.
   *
   * 日本語
   * バンドの入力を報告する。キーが変われば描画する。幅や `maxRows` の変化の場合は落ち着いてから描画し、
   * 高さだけの変化では描画しない。
   * 【補足】キーは「列数・全画面か・props の安定 JSON」を NUL 文字（\0）で連結したもの。
   * stableJson はキー順を揃えた JSON 化なので、同じ内容なら同じ文字列になる。
   */
  setRenderInput(input: ModBandInput): void {
    const band = this.band;
    const key = [
      input.viewport?.columns,
      input.viewport?.isFullscreen,
      stableJson(input.props),
    ].join('\0');
    band.input = input;
    if (key === band.key) return;
    const size = `${input.viewport?.columns}\0${input.props.maxRows}`;
    const resized = band.size !== undefined && size !== band.size;
    band.key = key;
    band.size = size;
    if (resized) {
      clearTimeout(band.settle);
      band.settle = setTimeout(() => {
        band.settle = undefined;
        this.requestRender();
      }, RENDER_SETTLE_MS);
    } else this.requestRender();
  }

  // Renders fold: one waits in the queue and reads the latest input when it
  // runs. One that is running is never cancelled, since a cancel the worker
  // cannot settle ends every Mod; a newer request runs after it.
  // 描画要求はまとめられる（fold）: キューで待つのは 1 つだけで、実行時に最新の入力を読む。
  // 実行中の描画は決して取り消さない。ワーカーが処理しきれない取り消しは全 Mod を終了させてしまうからだ。
  // 新しい要求はその後に実行される。
  // 【補足】レート制御: 前回の開始から LIVE（遅かった直後は STEADY）ミリ秒経っていなければ、
  // 残り時間だけ setTimeout で待ってから再度 requestRender() する。
  private requestRender(): void {
    const band = this.band;
    if (
      this.closing ||
      !band.input ||
      !this.sites.includes(band.input.component) ||
      band.settle ||
      band.wait ||
      !this.runtime?.renderHooksFor('AbovePrompt').length ||
      band.state === 'waiting'
    )
      return;
    if (band.state === 'running') {
      band.again = true;
      return;
    }
    const now = Date.now();
    const gap =
      (now < band.steadyUntil ? RENDER_STEADY_MS : RENDER_LIVE_MS) -
      (now - band.startedAt);
    if (gap > 0) {
      band.wait = setTimeout(() => {
        band.wait = undefined;
        this.requestRender();
      }, gap);
      return;
    }
    band.state = 'waiting';
    // A render that fails, even in drawing its fallback, leaves the queue to
    // the hooks behind it.
    // 描画が失敗しても（フォールバックの描画で失敗しても）、キューは後ろのフックに引き渡す。
    this.toolQueue = this.toolQueue
      .then(() => this.render())
      .catch((error) => logger.debug(`Mod ui.render: ${String(error)}`));
  }

  private async render(): Promise<void> {
    const band = this.band;
    const runtime = this.runtime!;
    const hooks = runtime.renderHooksFor('AbovePrompt');
    const owner = hooks.length === 1 ? hooks[0] : 'hooks';
    band.state = 'running';
    band.startedAt = Date.now();
    const signal = AbortSignal.any([
      this.lifetime.signal,
      this.toolGeneration.signal,
    ]);
    const isCurrent = () =>
      !signal.aborted && this.sessionId === this.config.getSessionId();
    try {
      // A switch in progress renders once it is done.
      // 切替中なら、切替完了後に描画する。
      if (this.closing || this.sessionId !== this.config.getSessionId()) return;
      if (!this.allowed() || !this.active()) {
        this.terminal?.draw?.(ENGINE_NODE, owner);
        return;
      }
      const { tree, notes } = await runtime.render(band.input!, signal);
      for (const note of notes) logger.debug(note);
      if (isCurrent()) this.terminal?.draw?.(tree, owner);
    } catch (error) {
      // The worker has failed or closed; the band draws nothing.
      // ワーカーが失敗したか閉じた。バンドは何も描かない（空のノードを描く）。
      logger.debug(`Mod ui.render: ${String(error)}`);
      if (isCurrent()) this.terminal?.draw?.(ENGINE_NODE, owner);
    } finally {
      if (Date.now() - band.startedAt > RENDER_LIVE_MS)
        band.steadyUntil = Date.now() + RENDER_SLOW_MS;
      band.state = 'idle';
      if (band.again) {
        band.again = false;
        this.requestRender();
      }
      this.flushLogs();
    }
  }

  /** The session whose transcript rows the Mods draw. （Mods がトランスクリプト行を描画している対象セッション。） */
  get rowSession(): string {
    return this.sessionId;
  }

  /** Hears each adoption of another session, after its rows were cleared. （別セッションの採用ごとに、行が消去された後で通知を受ける。戻り値は購読解除関数。） */
  readonly subscribeSession = (listener: () => void): (() => void) => {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  };

  private rowTranslationTarget(
    component: ModRenderSite,
  ): DisplayTranslationTarget | undefined {
    return this.sources.translation && drawsTranslatedRows([component])
      ? this.sources.translation
      : undefined;
  }

  // 【補足】その描画サイトの行を表示翻訳できるか（翻訳が有効・サイトが提示済み・セッション現行・Mods 許可）。
  canTranslateRow(component: ModRenderSite): boolean {
    return (
      this.sites.includes(component) &&
      this.rowTranslationTarget(component) !== undefined &&
      !this.closing &&
      this.sessionId === this.config.getSessionId() &&
      this.permitsMods()
    );
  }

  /**
   * Shows a transcript row the Mods may draw, calling `listener` when what it
   * draws changes. Returns the release, or undefined where no hook hears the
   * row's site or the row is too large to hand to the Mods.
   *
   * 日本語
   * Mods が描画しうるトランスクリプト行を見せ、描画内容が変わったら `listener` を呼ぶ。
   * 解除関数を返す。その行のサイトを聞くフックが無い、または行が大きすぎて Mods に渡せない場合は undefined。
   * 【補足】呼び出し元: packages/cli/src/ui/hooks/use-mod-row.ts（interactive-mod-session.ts の watchRow() 経由）。
   * サイズ上限は MOD_MAX_BYTES の半分。
   */
  watchRow(
    sessionId: string,
    input: ModRenderInput,
    listener: () => void,
  ): (() => void) | undefined {
    if (
      this.closing ||
      sessionId !== this.sessionId ||
      !this.sites.includes(input.component) ||
      (!this.runtime?.renderHooksFor(input.component).length &&
        !this.rowTranslationTarget(input.component)) ||
      Buffer.byteLength(JSON.stringify(input)) > MOD_MAX_BYTES / 2
    )
      return undefined;
    return this.rows.watch(input, listener);
  }

  /**
   * Asks once for a row a remote client draws: `unhooked` where no hook hears
   * its site, `unanswered` when the ask ended first, and otherwise the props
   * its hooks rewrote, if they did. Answers are reused when both the props and
   * the host's authorization to translate them match.
   *
   * 日本語
   * リモートクライアント（ACP デスクトップ）が描画する行について 1 回問い合わせる: そのサイトを聞くフックが
   * 無ければ `unhooked`、問い合わせが先に終わったら `unanswered`、それ以外ならフックが書き換えた props（あれば）。
   * props と、それを翻訳するためのホストの認可（authorization）の両方が一致する場合は答えを再利用する。
   * 【補足】requestId は (component, props) の SHA-256 の先頭 32 桁で、同じ内容の行を同一視するために使う。
   */
  async askRow(
    component: ModRenderSite,
    props: ModRenderInput['props'],
    signal: AbortSignal,
    authorization?: ModRowAuthorization,
  ): Promise<ModRowAnswer> {
    const surface = this.host?.surface;
    const hasHooks = this.runtime?.renderHooksFor(component).length;
    const target = this.rowTranslationTarget(component);
    if (
      surface !== 'desktop' ||
      !this.sites.includes(component) ||
      (!hasHooks && !target)
    )
      return { status: 'unhooked' };
    if (this.closing) return { status: 'unanswered' };
    const translationAuthorization =
      target && authorization?.isCurrent() ? authorization : false;
    if (!hasHooks && !translationAuthorization) return { status: 'unanswered' };
    const input = {
      surface,
      component,
      requestId: createHash('sha256')
        .update(stableJson({ component, props }))
        .digest('hex')
        .slice(0, 32),
      props,
    } as ModRenderInput;
    // Too large to hand the hooks whole: drawn as it is.
    // フックにまるごと渡すには大きすぎる: そのまま描画させる。
    if (Buffer.byteLength(JSON.stringify(input)) > MOD_MAX_BYTES / 2)
      return { status: 'answered' };
    const answer = await this.rows.ask(
      { ...input, translationAuthorization },
      signal,
    );
    if (translationAuthorization && !translationAuthorization.isCurrent())
      return { status: 'unanswered' };
    return !answer
      ? { status: 'unanswered' }
      : answer.props
        ? { status: 'answered', props: { ...answer.props } }
        : { status: 'answered' };
  }

  /** The props a row draws with once its hooks answered, if they rewrote it. （フックが答えた後に行が描画に使う props。書き換えがあった場合のみ。） */
  rowProps(
    sessionId: string,
    input: ModRenderInput,
  ): ModRenderInput['props'] | undefined {
    return sessionId === this.sessionId ? this.rows.get(input) : undefined;
  }

  // Rows answered while dispatches were cancelled render again.
  // ディスパッチが取り消されていた間に答えた行は、もう一度描画する。
  private refreshRows(): void {
    for (const site of this.sites)
      if (site !== 'AbovePrompt') this.rows.invalidate(site);
  }

  // 【補足】Mod（plugin）から再描画要求が来たとき、その Mod がフックしている各サイトを無効化する。
  // バンド（AbovePrompt）なら requestRender()、それ以外の行サイトなら rows.invalidate()。
  private invalidateRenders(plugin: string): void {
    const runtime = this.runtime;
    if (!runtime) return;
    for (const site of this.sites) {
      if (!runtime.renderHooksFor(site).includes(plugin)) continue;
      if (site === 'AbovePrompt') this.requestRender();
      else this.rows.invalidate(site);
    }
  }

  // 【補足】1 行の描画処理（ModRows から呼ばれる）。2 段階:
  //   1. その行サイトに Mod のフックがあれば、toolQueue に積んで runtime.render() で props を書き換えてもらう。
  //   2. 表示翻訳が有効で props に text があれば、LLM（completeModModel）で翻訳する。
  // 戻り値: null = 描画中止（もう不要・不許可）、undefined = 変更なし、props = 書き換え後。
  // wanted() は「まだこの行の描画が必要か」を呼び出し側に確認する関数。
  private async renderRow(
    { translationAuthorization, ...input }: ModRowInput,
    wanted: () => boolean,
  ): Promise<ModRenderInput['props'] | undefined | null> {
    const runtime = this.runtime;
    const generation = this.toolGeneration.signal;
    const canRender = () =>
      !this.closing &&
      !generation.aborted &&
      this.sessionId === this.config.getSessionId() &&
      this.permitsMods();
    const startRender = () =>
      AbortSignal.any([
        this.lifetime.signal,
        generation,
        // Provider I/O pauses the runtime's dispatch clock.
        // プロバイダーとの I/O 中はランタイムのディスパッチ時計が止まる（だから別途ここで絶対時間のタイムアウトを掛ける）。
        AbortSignal.timeout(ROW_RENDER_TIMEOUT_MS),
      ]);
    let signal: AbortSignal | undefined;
    let props = input.props;
    if (runtime?.renderHooksFor(input.component).length) {
      const render = this.toolQueue.then(async () => {
        if (
          !wanted() ||
          !canRender() ||
          !this.config.isTrustedFolder() ||
          !this.active()
        )
          return null;
        const rowSignal = (signal = startRender());
        try {
          const reply = await runtime.render(input, rowSignal);
          rowSignal.throwIfAborted();
          for (const note of reply.notes) logger.debug(note);
          return reply.props ?? input.props;
        } finally {
          this.flushLogs();
        }
      });
      this.toolQueue = render.catch(() => {});
      const rendered = await render;
      if (!rendered) return null;
      props = rendered;
    }
    if (!canRender()) return null;
    const target =
      translationAuthorization !== false &&
      this.rowTranslationTarget(input.component);
    if (target && 'text' in props) {
      const canTranslate = () =>
        canRender() &&
        (!translationAuthorization || translationAuthorization.isCurrent());
      if (!wanted() || !canTranslate()) return null;
      const rowSignal = (signal ??= startRender());
      const text = await translateDisplayText(
        props.text,
        target,
        (request, modelSignal) =>
          runOutsideAgentContext(() =>
            completeModModel(
              this.config,
              request,
              canTranslate() ? modelSignal : AbortSignal.abort(),
              canTranslate,
            ),
          ),
        translationAuthorization
          ? AbortSignal.any([rowSignal, translationAuthorization.signal])
          : rowSignal,
        input.surface,
      );
      if (!canTranslate()) return null;
      if (text !== undefined && !invalidRenderText(text))
        props = { ...props, text };
    }
    return stableJson(props) === stableJson(input.props) ? undefined : props;
  }

  // 【補足】ツール呼び出しのミドルウェア関数を返す（Mod にツールフックが無ければ undefined）。
  // 呼び出し元: packages/cli/src/services/interactive-mod-session.ts の toolCall()（interactive-mod-tool-scheduler.ts が使用）、
  // packages/cli/src/nonInteractiveCli.ts（modToolCall として渡す）。
  // 返す関数は (input, next, signal) を受け取り、Mod の runTool() に「本物のツール実行（next）」を渡す。
  // Mod はツール入力を書き換えたり（changed）、実行前後に介入したりできる。next が 2 回以上呼ばれたら onRepeat()。
  // assertAllowed() は各段階の前後で、世代・セッション・許可・有効性が変わっていないかを確認し、変わっていたら例外。
  toolCall(onRepeat: () => void): ModToolCall | undefined {
    if (!this.hasToolHooks) return undefined;
    return (input, next, signal) => {
      const generation = this.toolGeneration;
      const sessionId = this.sessionId;
      const active = AbortSignal.any([
        signal,
        this.lifetime.signal,
        generation.signal,
      ]);
      const assertAllowed = () => {
        active.throwIfAborted();
        if (
          generation !== this.toolGeneration ||
          sessionId !== this.config.getSessionId() ||
          !this.allowed() ||
          !this.active() ||
          this.closing
        )
          throw new Error(
            'Mod tool middleware is disabled or its chain changed.',
          );
      };
      const task = this.toolQueue.then(async () => {
        assertAllowed();
        let attempts = 0;
        this.toolSignal = active;
        try {
          return await this.runtime!.runTool(
            input,
            async (changed, hostSignal, check) => {
              assertAllowed();
              if (attempts++) onRepeat();
              active.throwIfAborted();
              return next(
                changed,
                hostSignal,
                async (question, verdict, checkSignal) => {
                  assertAllowed();
                  const result = await check(question, verdict, checkSignal);
                  assertAllowed();
                  checkSignal.throwIfAborted();
                  return result;
                },
              );
            },
            active,
          );
        } finally {
          if (this.toolSignal === active) this.toolSignal = undefined;
        }
      });
      this.toolQueue = task.catch(() => {});
      return task;
    };
  }

  // `$.prompt.submit` lands here once the hooks let the prompt through.
  // `$.prompt.submit` は、フックがプロンプトを通した後にここに届く。
  // 【補足】戻り値は拒否理由の文字列（拒否時）か undefined（受理時）。上限 MOD_PROMPT_TURN_LIMIT と停止状態を確認する。
  private queuePrompt(prompt: ModQueuedPrompt): string | undefined {
    // A switch to another session ends this one, as /clear or /resume do;
    // the hooks that hear it end cannot queue a prompt for it.
    // 別セッションへの切替は /clear や /resume と同様にこのセッションを終わらせる。
    // その終了を聞いたフックは、このセッションにプロンプトをキューできない。
    if (this.closing || this.sessionId !== this.config.getSessionId())
      return 'the session is ending';
    const refused = this.stopped
      ? 'the person stopped a turn and has not sent a prompt since'
      : this.modTurns + this.submitted.length >= MOD_PROMPT_TURN_LIMIT
        ? `the Mods have started ${MOD_PROMPT_TURN_LIMIT} turns since the last prompt from the person`
        : undefined;
    if (refused) {
      this.pendingLogs.push({
        text: `$.prompt.submit refused: ${refused}`,
        to: 'transcript',
        plugin: prompt.plugin,
        sessionId: this.sessionId,
      });
      this.flushLogs();
      return refused;
    }
    this.submitted.push({ ...prompt, sessionId: this.sessionId });
    this.terminal?.promptQueued?.();
    return undefined;
  }

  /**
   * Takes the next prompt a Mod submitted for the current session, to run as
   * a turn of its own now that the session is idle. It counts toward
   * {@link MOD_PROMPT_TURN_LIMIT}.
   *
   * 日本語
   * 現在のセッション向けに Mod が投入した次のプロンプトを取り出し、セッションがアイドルになった今、
   * 独立したターンとして実行する。{@link MOD_PROMPT_TURN_LIMIT} のカウントに含まれる。
   * 【補足】古いセッション向けのものは読み飛ばして捨てる。取り出したプロンプトは taken に記録し、
   * 実行できなかった場合に returnSubmittedPrompt() で戻せるようにする。
   */
  takeSubmittedPrompt(): ModQueuedPrompt | undefined {
    const sessionId = this.config.getSessionId();
    let next = this.submitted.shift();
    while (next && next.sessionId !== sessionId) next = this.submitted.shift();
    if (!next || this.closing) return undefined;
    this.modTurns++;
    const { sessionId: queuedFor, ...prompt } = next;
    this.taken.set(prompt, queuedFor);
    return prompt;
  }

  /**
   * Puts back a prompt {@link takeSubmittedPrompt} took, at the front of the
   * queue, when the turn it was taken for could not start. It no longer counts
   * toward {@link MOD_PROMPT_TURN_LIMIT}.
   *
   * 日本語
   * {@link takeSubmittedPrompt} が取り出したプロンプトを、そのために取り出したターンが開始できなかった場合に
   * キューの先頭に戻す。そのプロンプトは {@link MOD_PROMPT_TURN_LIMIT} のカウントから外れる。
   */
  returnSubmittedPrompt(prompt: ModQueuedPrompt): void {
    const sessionId = this.taken.get(prompt);
    this.taken.delete(prompt);
    // A session that ended since takes nothing back.
    // その後に終わったセッションは何も受け取り直さない。
    if (
      sessionId === undefined ||
      this.closing ||
      this.stopped ||
      sessionId !== this.config.getSessionId()
    )
      return;
    this.modTurns = Math.max(0, this.modTurns - 1);
    this.submitted.unshift({ ...prompt, sessionId });
  }

  /** Whether a prompt a Mod submitted for the current session waits to run. （現在のセッション向けに Mod が投入したプロンプトが実行待ちかどうか。） */
  get hasSubmittedPrompts(): boolean {
    const sessionId = this.config.getSessionId();
    return (
      !this.closing &&
      this.submitted.some((prompt) => prompt.sessionId === sessionId)
    );
  }

  /** The person sent a prompt, so the Mods' prompts may start turns again. （人がプロンプトを送ったので、Mods のプロンプトが再びターンを開始してよい（カウンタと停止状態をリセット）。） */
  notePersonPrompt(): void {
    this.modTurns = 0;
    this.stopped = false;
  }

  /**
   * Drops the prompts the Mods submitted that have not started: a headless
   * run that stopped early does not run them, and neither does the next one.
   *
   * 日本語
   * Mods が投入してまだ開始していないプロンプトを捨てる: 早期に止まったヘッドレス実行はそれらを実行せず、
   * 次の実行も実行しない。
   */
  discardSubmittedPrompts(): void {
    this.submitted.length = 0;
  }

  /**
   * The person stopped the running turn: drops the prompts the Mods submitted
   * that have not started, and refuses those they submit until the person
   * sends a prompt again. A `turn.complete` hook of the stopped turn that
   * submits, awaited or not, starts no turn.
   *
   * 日本語
   * 人が実行中のターンを止めた: Mods が投入してまだ開始していないプロンプトを捨て、人が再びプロンプトを
   * 送るまで、Mods が投入するものを拒否する。止められたターンの `turn.complete` フックが投入したものは、
   * await されたかどうかに関わらず、ターンを開始しない。
   */
  stopSubmittedPrompts(): void {
    this.discardSubmittedPrompts();
    this.stopped = true;
  }

  /** Whether a loaded Mod hooks `prompt.submit`. （読み込まれた Mod が `prompt.submit` をフックしているか。） */
  get hearsPrompts(): boolean {
    return !this.closing && (this.runtime?.promptHooks.length ?? 0) > 0;
  }

  /**
   * Raises `prompt.submit` for a prompt a person submitted, before
   * UserPromptSubmit. Returns the prompt that enters, with the context the
   * hooks attached, or the line saying why it was dropped. A hook that fails
   * never blocks a prompt, and neither does a prompt too long for a Mod
   * payload, which no hook hears. `signal` is the prompt's own.
   *
   * 日本語
   * 人が送ったプロンプトについて、UserPromptSubmit（通常のフック）より前に `prompt.submit` を発生させる。
   * 通過するプロンプト（フックが付けたコンテキスト付き）か、破棄された理由を示す 1 行を返す。
   * 失敗したフックがプロンプトを止めることは決してなく、Mod のペイロードには長すぎるプロンプト（どのフックも
   * 聞かない）も同様に止めない。`signal` はそのプロンプト自身のもの。
   * 【補足】戻り値はユニオン型で、`'drop' in result` で破棄か通過かを判別する。
   * byHook が false の drop は Mod 側の仕組みによる不送信、true はフックによる明示的な破棄。
   */
  async submitPrompt(
    text: string,
    signal: AbortSignal,
  ): Promise<{ text: string; context?: string[] } | { drop: string }> {
    const plugins = this.runtime?.promptHooks ?? [];
    if (!plugins.length || this.closing) return { text };
    const input: ModPromptSubmit = {
      text,
      wait: false,
      origin: { kind: this.terminal ? 'composer' : 'sdk' },
    };
    if (fitTurnText(text).truncated) {
      this.pendingLogs.push({
        text: 'prompt.submit hook skipped: the prompt is too long for a Mod payload',
        to: 'transcript',
        plugin: plugins.join('+'),
        sessionId: this.sessionId,
      });
      this.flushLogs();
      return { text };
    }
    const sessionId = this.sessionId;
    const task = this.toolQueue.then(async () => {
      signal.throwIfAborted();
      if (
        this.closing ||
        sessionId !== this.config.getSessionId() ||
        !this.allowed() ||
        !this.active()
      )
        return { text };
      try {
        return await this.runtime!.submitPrompt(
          input,
          AbortSignal.any([signal, this.lifetime.signal]),
        );
      } catch (error) {
        signal.throwIfAborted();
        logger.debug(`Mod prompt.submit: ${String(error)}`);
        return { text };
      } finally {
        this.flushLogs();
      }
    });
    this.toolQueue = task.catch(() => {});
    const result = await task;
    if (!('drop' in result)) {
      // A rewrite to nothing would send the model an empty prompt.
      // 空への書き換えを許すとモデルに空のプロンプトを送ってしまうので、破棄扱いにする。
      if (!result.text.trim() && text.trim())
        return { drop: 'Prompt dropped by a hook: it left the prompt empty' };
      return result;
    }
    if (!result.byHook) return { drop: `Prompt not submitted: ${result.drop}` };
    // A drop's reason is one line, kept to its first 4,096 characters.
    // 破棄理由は 1 行で、先頭 4,096 文字までに留める。
    // 【補足】cpLen / cpSlice はコードポイント単位（サロゲートペアを 1 文字と数える）の長さ・切り出し。
    const reason = (this.terminal ? sanitizeTerminalLine : stripAnsiAndControl)(
      result.drop.replace(/\r?\n/g, ' ').trim(),
    );
    if (cpLen(reason) > 4096)
      logger.debug(
        `${plugins.join('+')}: prompt.submit hook: a drop of ${cpLen(reason)} characters, kept up to its first 4096`,
      );
    return {
      drop: `Prompt dropped by a hook: ${cpLen(reason) > 4096 ? `${cpSlice(reason, 0, 4096)}…` : reason}`,
    };
  }

  /**
   * Starts a main-loop turn once its prompt is admitted, before its first
   * model request. `signal` is the turn's own: cancelling the turn ends its
   * `turn.start` hooks too. `abort` ends the turn as a cancel does, without
   * the notice a person's cancel leaves, and returns whether it did;
   * `$.turn.abort` calls it. `promptId`, the id the turn's requests carry,
   * keeps another prompt's response from naming the turn's model.
   *
   * 日本語
   * プロンプトが受け入れられた後、最初のモデルリクエストより前に、メインループのターンを開始する。
   * `signal` はそのターン自身のもの: ターンを取り消すと `turn.start` フックも終わる。`abort` は取り消しと
   * 同じようにターンを終わらせるが、人による取り消しが残す通知は出さず、実際に終わらせたかを返す。
   * `$.turn.abort` がこれを呼ぶ。`promptId` はターンのリクエストが持つ ID で、他のプロンプトの応答が
   * このターンのモデルを名乗るのを防ぐ。
   * 【補足】turn.start も turn.complete もフックされていなければ undefined を返し、余計な処理をしない。
   */
  startTurn(
    text: string,
    signal: AbortSignal,
    abort: () => boolean,
    promptId?: string,
  ): ModTurn | undefined {
    const hooks = this.runtime?.turnHooks;
    if (!hooks || (!hooks.start && !hooks.complete.length) || this.closing)
      return undefined;
    const turn: RunningTurn = {
      id: randomUUID(),
      sessionId: this.sessionId,
      startedAt: Date.now(),
      abort,
      aborting: false,
      streaming: '',
      answer: '',
      failed: false,
      ...(promptId !== undefined && { promptId }),
    };
    this.turn = turn;
    // The model request does not wait for these hooks; the turn's tool calls
    // and its end queue behind them.
    // モデルへのリクエストはこれらのフックを待たない。ターンのツール呼び出しと終了処理はその後ろにキューされる。
    // 【補足】`void promise` は「戻り値の Promise を意図的に待たない」ことを示す書き方（lint の警告回避も兼ねる）。
    if (hooks.start) {
      const fitted = fitTurnText(text);
      const input: ModTurnStart = {
        text: fitted.text,
        turnId: turn.id,
        ...(fitted.truncated && { isTextTruncated: true as const }),
      };
      void this.queueTurnEvent(turn, (lifetime) =>
        this.runtime!.startTurn(input, AbortSignal.any([lifetime, signal])),
      );
    }
    let ending: Promise<void> | undefined;
    return {
      id: turn.id,
      saw: (event) => this.see(turn, event),
      complete: (reason) => (ending ??= this.completeTurn(turn, reason)),
    };
  }

  // 【補足】ModTurn.saw() の実体。ストリームイベントの種類ごとに回答本文・使用量・失敗フラグを更新する。
  //   Content: 受信中テキストに追記 / Finished: 確定して使用量を加算 / Retry: 再試行なら破棄、継続なら前の回答から続ける
  //   ModelFallback: モデル切替で破棄 / Error 系: 失敗として記録
  private see(turn: RunningTurn, event: ServerLlmStreamEvent): void {
    // Only a turn.complete reads what the turn streamed.
    // ターンがストリームした内容を読むのは turn.complete だけ（フックが無ければ集計しない）。
    if (turn.ended || !this.runtime?.turnHooks.complete.length) return;
    switch (event.type) {
      case LlmEventType.Content:
        turn.streaming += event.value;
        break;
      case LlmEventType.Finished:
        turn.answer = turn.streaming;
        turn.streaming = '';
        turn.usage = addTurnUsage(
          turn.usage,
          event.value.usageMetadata,
          this.config.getContentGeneratorConfig()?.authType,
        );
        break;
      case LlmEventType.Retry:
        // A fresh attempt replaces what the failed one streamed. A
        // continuation appends, also to a response MAX_TOKENS finished.
        // 新しい試行は失敗した試行がストリームした内容を置き換える。継続（continuation）は追記する。
        // MAX_TOKENS で終わった応答に対しても同様に追記する。
        if (!event.isContinuation) turn.streaming = '';
        else if (!turn.streaming) turn.streaming = turn.answer;
        break;
      case LlmEventType.ModelFallback:
        turn.streaming = '';
        break;
      case LlmEventType.Error:
      case LlmEventType.LoopDetected:
      case LlmEventType.MaxSessionTurns:
      case LlmEventType.SessionTokenLimitExceeded:
        turn.failed = true;
        break;
      default:
        break;
    }
  }

  // 【補足】ターン終了処理。終了理由（aborted / error / answer）と回答・所要時間・使用量をまとめて
  // turn.complete フックに渡す。フックが回答と異なるテキストを返したら、回答の下に表示する「注記（note）」とする。
  // テキスト出力のヘッドレスなら notes に貯めて最後に stderr へ、それ以外はログとしてホストへ送る。
  private completeTurn(
    turn: RunningTurn,
    ending?: 'aborted' | 'error',
  ): Promise<void> {
    if (turn.ended) return turn.ended;
    if (this.turn === turn) this.turn = undefined;
    const plugins = this.runtime?.turnHooks.complete ?? [];
    if (!plugins.length) return Promise.resolve();
    const reason =
      turn.aborting || ending === 'aborted'
        ? 'aborted'
        : ending === 'error' || turn.failed
          ? 'error'
          : 'answer';
    const answer = fitTurnText((turn.streaming || turn.answer).trim());
    const input: ModTurnComplete = {
      answer: answer.text,
      durationMs: Date.now() - turn.startedAt,
      isAborted: reason === 'aborted',
      turnId: turn.id,
      reason,
      ...(turn.usage
        ? {
            usage: {
              ...turn.usage,
              model:
                turn.model ??
                runOutsideAgentContext(() => this.config.getModel()),
            },
          }
        : {}),
      ...(answer.truncated && { isAnswerTruncated: true as const }),
    };
    const run = async (signal: AbortSignal) => {
      const text = await this.runtime!.completeTurn(input, signal);
      // A different text is shown beneath the answer; the record keeps it.
      // 異なるテキストは回答の下に表示され、記録（トランスクリプト）にも残る。
      if (text === input.answer || !text.trim()) return;
      const note = {
        text: cpLen(text) > 4096 ? `${cpSlice(text, 0, 4096)}…` : text,
        to: 'transcript' as const,
        plugin: plugins.join('+'),
        sessionId: turn.sessionId,
        isTurnNote: true as const,
      };
      if (!this.host && this.config.getOutputFormat() === OutputFormat.TEXT)
        this.notes.push(
          `[Mod ${note.plugin}] ${stripAnsiAndControl(note.text)}`,
        );
      else this.pendingLogs.push(note);
    };
    return (turn.ended = this.queueTurnEvent(turn, run, true));
  }

  // 【補足】ターンイベントを toolQueue に積む共通処理。終了イベント（isEnd）は close 中でも実行し、
  // endLifetime（終了用の時間枠）のシグナルで動かす。それ以外は lifetime で動かす。
  private queueTurnEvent(
    turn: RunningTurn,
    run: (signal: AbortSignal) => Promise<void>,
    isEnd = false,
  ): Promise<void> {
    const task = this.toolQueue
      .then(async () => {
        if (
          (this.closing && !isEnd) ||
          turn.sessionId !== this.sessionId ||
          !this.allowed() ||
          !this.active()
        )
          return;
        try {
          await run(isEnd ? this.endLifetime.signal : this.lifetime.signal);
        } finally {
          this.flushLogs();
        }
      })
      // A failing hook leaves the turn and its answer as they were.
      // フックが失敗しても、ターンとその回答は元のまま。
      .catch((error) => logger.debug(`Mod turn event: ${String(error)}`));
    this.toolQueue = task;
    return task;
  }

  // The host owns the running turn, so the id is judged here.
  // 実行中のターンを所有するのはホストなので、ID の判定はここで行う。
  // 【補足】Mod の $.turn.abort から（ModRuntime 経由で）呼ばれる。ID 不一致や二重中断は例外で Mod に伝える。
  private abortTurn(turnId: string): void {
    const turn = this.turn;
    if (!turn)
      throw new Error(`$.turn.abort: no turn is running (asked for ${turnId})`);
    if (turn.id !== turnId)
      throw new Error(
        `$.turn.abort: ${turnId} is not the running turn (${turn.id}); a hook ends the turn turn.start told it about`,
      );
    if (turn.aborting)
      throw new Error(`$.turn.abort: ${turnId} is already ending`);
    turn.aborting = true;
    let cancelled = false;
    try {
      cancelled = turn.abort();
    } finally {
      // A turn the host finds already over or cancelled, or fails to cancel,
      // is not the Mod's end.
      // ホストがすでに終了済み・取り消し済みと判断した、または取り消しに失敗したターンは、Mod による終了ではない。
      turn.aborting = cancelled;
    }
    if (!cancelled)
      throw new Error(`$.turn.abort: ${turnId} is already ending`);
    logger.debug(`$.turn.abort: cancelled turn ${turnId}`);
  }

  // 【補足】保留中の Mod ログを出力先に流す。'debug' 宛てはデバッグログのみ。出力先の種類で分岐:
  //   ターミナル/ACP → host.log()（2,000 文字まで、ターン注記は除く）、テキスト出力 → stderr、
  //   JSON 出力 → emitSystemMessage('ui_log')。ターミナル向けには制御文字を除去する。
  flushLogs(): void {
    this.logsReady = true;
    for (const entry of this.pendingLogs.splice(0)) {
      logger.debug(`[${entry.plugin}] ${entry.text}`);
      if (entry.to === 'debug') continue;
      const text = this.terminal
        ? sanitizeTerminalText(stripUnsafeCharacters(entry.text))
        : stripAnsiAndControl(entry.text);
      if ('surface' in this.output) {
        const { isTurnNote, ...log } = entry;
        this.output.log(
          { ...log, text: isTurnNote ? text : cpSlice(text, 0, 2000) },
          entry.plugin,
          entry.sessionId,
        );
      } else if (this.config.getOutputFormat() === OutputFormat.TEXT) {
        process.stderr.write(`[Mod ${entry.plugin}] ${text}\n`);
      } else {
        this.output.emitSystemMessage('ui_log', {
          plugin: entry.plugin,
          text,
        });
      }
    }
  }

  async flushOutput(): Promise<void> {
    // The answer on stdout drains first, so a note lands beneath it.
    // stdout 上の回答を先に出し切る（drain）ので、注記はその下に出る。
    if (this.notes.length && !this.host)
      await flushOutput(process.stdout, AbortSignal.timeout(1_500));
    for (const note of this.notes.splice(0)) process.stderr.write(`${note}\n`);
    await this.flushStreams();
  }

  private async flushStreams(): Promise<void> {
    if (this.host) return;
    const signal = AbortSignal.timeout(1_500);
    await Promise.allSettled([
      flushOutput(process.stdout, signal),
      flushOutput(process.stderr, signal),
    ]);
  }

  private capture(): number {
    this.observe();
    if (this.startedAt !== undefined) return this.startedAt;
    // A resumed session began at its first record; a new one when adopted.
    // 再開されたセッションは最初の記録の時刻に始まったとみなし、新しいセッションは採用された時刻とする。
    const resumed = this.config.getResumedSessionData()?.conversation;
    const first =
      resumed?.sessionId === this.sessionId
        ? Date.parse(resumed.startTime)
        : NaN;
    return (this.startedAt = Number.isFinite(first) ? first : this.adoptedAt);
  }

  // The main session's facts, even when a dispatch starts in an agent frame.
  // ディスパッチがエージェント（サブエージェント）のフレーム内で始まっても、メインセッションの事実を返す。
  // 【補足】Mod の `$.session` が読む値（ID、作業ディレクトリ、モデル、ターン数、コンテキスト使用率等）。
  private facts(): ModSessionFacts {
    return runOutsideAgentContext(() => this.readFacts());
  }

  private readFacts(): ModSessionFacts {
    const startedAt = this.capture();
    const { tokens, window } = this.context;
    return {
      id: this.sessionId,
      cwd: this.config.getTargetDir(),
      root: this.config.getProjectRoot(),
      model: this.config.getModel(),
      turns: this.recorder?.getUserTurnCount() ?? 0,
      usage: {
        startedAt,
        context: {
          tokens,
          window,
          ...(window > 0
            ? { percent: Math.min(100, Math.round((tokens / window) * 100)) }
            : {}),
        },
        rateLimits: [],
      },
    };
  }

  // 【補足】読み込んだ全 Mod の拡張機能がまだ有効か。途中で拡張機能が無効化されたら Mod の処理を止めるために使う。
  private active(): boolean {
    const extensions = this.config.getExtensions();
    return this.mods.every((mod) =>
      extensions.some(
        (extension) => extension.id === mod.id && extension.isActive,
      ),
    );
  }

  private async end(reason: 'clear' | 'resume' | 'other'): Promise<void> {
    if (!this.allowed() || !this.active()) return;
    try {
      await this.runtime?.end(
        this.sessionId,
        reason,
        AbortSignal.timeout(MOD_END_TIMEOUT_MS),
      );
    } catch (error) {
      logger.warn(`Mod session.end: ${String(error)}`);
    }
  }

  // 【補足】セッション終了処理（1 回だけ。`??=` で Promise をキャッシュ）。手順:
  //   1. 後始末登録とテレメトリのリスナーを解除し、タイマーを止める。
  //   2. 実行中ターンを aborted として終了させ、終了用の時間枠（MOD_END_TIMEOUT_MS）を開始。
  //   3. lifetime を abort して他のフックを止め、キュー（toolQueue）が空くのを待つ。
  //   4. session.end を実行し、最後にランタイム（ワーカー）を破棄して出力を flush する。
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.unregisterCleanup();
      uiTelemetryService.off('update', this.observe);
      allowTelemetryListener(-1);
      clearTimeout(this.band.settle);
      clearTimeout(this.band.wait);
      // A turn the close cuts short ends as aborted. Its end and every end
      // already queued run in order before session.end, within one budget.
      // close によって打ち切られたターンは aborted として終わる。その終了処理とすでにキューされた
      // すべての終了処理は、1 つの時間枠の中で、session.end より前に順番に実行される。
      if (this.turn) void this.completeTurn(this.turn, 'aborted');
      const endBudget = setTimeout(
        () => this.endLifetime.abort(),
        MOD_END_TIMEOUT_MS,
      );
      this.lifetime.abort();
      this.invalidateTools();
      await this.initialization?.catch(() => {});
      try {
        await this.toolQueue;
        clearTimeout(endBudget);
        await this.end('other');
      } finally {
        clearTimeout(endBudget);
        this.endLifetime.abort();
        this.lifetime.abort();
        await this.runtime?.dispose();
        await this.flushStreams();
      }
    })();
    return this.closing;
  }
}

// An ACP process holds a Mod session for each of its sessions, each listening
// to the process's telemetry, so one more listener is no sign of a leak. An
// unlimited count stays unlimited.
// ACP プロセスは自身の各セッションごとに Mod セッションを持ち、それぞれがプロセスのテレメトリを聞くので、
// リスナーが 1 つ増えてもリークの兆候ではない。上限なし（0）はそのまま上限なしにする。
// 【補足】Node.js の EventEmitter はリスナー数が maxListeners を超えると警告を出すため、上限を増減して調整する。
function allowTelemetryListener(change: 1 | -1): void {
  const max = uiTelemetryService.getMaxListeners();
  if (max > 0) uiTelemetryService.setMaxListeners(max + change);
}

// A provider's count as the Mods take it: a whole number, or 0 when it is
// missing or not a count at all.
// The API's four counts, summed over the turn's responses.
// 日本語
// Mods が受け取るプロバイダーのカウント: 整数、または欠けている・数値でない場合は 0。
// API の 4 種類のカウントを、ターンの応答全体にわたって合計する。
// 【注意: 実装との差異】1 文目（整数化・欠損時 0）の処理はこの関数ではなく ./mod-model.ts 側
// （modModelUsage が内部で使う tokenCount）で行われている。この関数は合計するだけ。
function addTurnUsage(
  usage: RunningTurn['usage'],
  metadata: GenerateContentResponseUsageMetadata | undefined,
  authType: string | undefined,
): RunningTurn['usage'] {
  if (!metadata) return usage;
  const added = modModelUsage(metadata, authType);
  return {
    input_tokens: (usage?.input_tokens ?? 0) + added.input_tokens,
    output_tokens: (usage?.output_tokens ?? 0) + added.output_tokens,
    cache_read_input_tokens:
      (usage?.cache_read_input_tokens ?? 0) + added.cache_read_input_tokens,
    cache_creation_input_tokens:
      (usage?.cache_creation_input_tokens ?? 0) +
      added.cache_creation_input_tokens,
  };
}

// A text too long for a Mod payload keeps its head and tail around a marker,
// as tool results do on the headless and ACP transports.
// Mod のペイロードには長すぎるテキストは、ヘッドレスや ACP の転送でツール結果に対して行うのと同様に、
// 目印を挟んで先頭と末尾を残す。
// 【補足】上限は MOD_MAX_BYTES の半分（JSON 文字列としてのバイト数）。truncated で切り詰めの有無を返す。
function fitTurnText(text: string): { text: string; truncated: boolean } {
  const fitted = projectJsonStringToByteBudget(
    text,
    MOD_MAX_BYTES / 2,
    '\n[... truncated for Mods ...]\n',
  );
  return { text: fitted, truncated: fitted !== text };
}
