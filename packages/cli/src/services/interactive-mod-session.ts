/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModToolCall } from '@qwen-code/qwen-code-core/mods/tool-events.js';
import type {
  ModCommandPresentation,
  ModQueuedPrompt,
} from '@qwen-code/qwen-code-core/mods/types.js';
import type {
  ModBandInput,
  ModRenderElement,
  ModRenderInput,
  ModRenderSite,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import type { LoadedSettings } from '../config/settings.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import { sanitizeTerminalLine } from '../ui/utils/textUtils.js';
import { registerCleanup } from '../utils/cleanup.js';
import { ModSession, type ModTurn } from './mod-session.js';
import { modsWanted } from './display-translation-mod.js';
import type { ICommandLoader } from './types.js';

// 【補足】このファイルの役割: 対話モード（ターミナル UI）用の Mods セッションのラッパー。
// Mods は利用者が追加できる拡張（スラッシュコマンド、プロンプト送信フック、ツールのミドルウェア、
// UI の「バンド」領域や transcript 行の描画など）で、本体は ./mod-session.ts の ModSession。
// このクラスは ModSession に対して、ターミナル側の都合（起動完了の Promise、ログのバッファリング、
// バンド描画の購読、close 後の安全な無効化）を付け加える。
// 主な利用元:
// - packages/cli/src/llm.tsx（起動時に createInteractiveModSession を呼ぶ）
// - packages/cli/src/ui/hooks/use-llm-stream.ts / slashCommandProcessor.ts / use-mod-band.ts /
//   use-mod-row.ts（ターン開始・プロンプト送信・描画）
// - packages/cli/src/ui/opentui/*（OpenTUI 版の UI）

// 【補足】Config ごとに 1 つのセッションを保持する。WeakMap はキー（Config）が GC されると
// エントリも自動で消えるため、メモリリークを防げる（Java の WeakHashMap に相当）。
const sessions = new WeakMap<Config, InteractiveModSession>();

/** The line a prompt sent to Mods that failed to load is refused with. （Mods の読み込みに失敗した状態でプロンプトが送られたとき、拒否理由として表示する 1 行。） */
export const MODS_FAILED_TO_INITIALIZE =
  'Mods failed to initialize. Fix the Mod configuration and restart. /help and /quit remain available.';

// 【補足】Mods の初期化に失敗しても使えるべき「復旧用」コマンド（組み込みの /help と /quit）かを判定する。
// slashCommandProcessor.ts と opentui/commands-dispatch.ts で、それ以外のコマンドを拒否するのに使う。
// `command?.kind` はオプショナルチェーン（command が undefined なら全体が undefined になり例外にならない）。
export function isModRecoveryCommand(
  command: SlashCommand | undefined,
): boolean {
  return (
    command?.kind === CommandKind.BUILT_IN &&
    (command.name === 'help' || command.name === 'quit')
  );
}

// 【補足】Mods が有効（設定 experimental.mods か表示翻訳の指定がある）かつ対話モードのときだけ
// セッションを作る。同じ Config に対しては既存のセッションを返す（シングルトン的な取得）。
// 条件を満たさなければ undefined（`return;`）。
export function createInteractiveModSession(
  config: Config,
  settings: LoadedSettings,
): InteractiveModSession | undefined {
  if (!modsWanted(settings) || !config.isInteractive()) return;
  let session = sessions.get(config);
  if (!session) {
    session = new InteractiveModSession(config, settings);
    sessions.set(config, session);
  }
  return session;
}

export function getInteractiveModSession(
  config: Config | null,
): InteractiveModSession | undefined {
  return config ? sessions.get(config) : undefined;
}

/** A tree the band draws, and the plugin, or `hooks`, that drew it. （バンド（Mods が描く UI 領域）に描画するツリーと、それを描いたプラグイン名（または `hooks`）。） */
export interface ModBand {
  readonly tree: ModRenderElement;
  readonly owner: string;
  /** Counts the answers drawn, so each is drawn afresh. （描画された回答の通し番号。毎回新しく描き直されるようにするためのもの。） */
  readonly revision: number;
}

// 【補足】ICommandLoader を実装しているので、Mods が提供するスラッシュコマンドを
// コマンド一覧に読み込ませる「コマンドローダー」としても使われる（loadCommands）。
// 主な状態:
// - lifetime: セッション全体の寿命を表す AbortController。close() で abort し、進行中の処理を止める。
// - startup: 起動完了を表す Promise。resolve/reject 関数をフィールドに保存して外から完了させる
//   （Java の CompletableFuture を手動で complete するのと同じパターン）。
// - closing: close() 済みなら設定される。以降の多くのメソッドは何もしない/undefined を返す。
export class InteractiveModSession implements ICommandLoader {
  private readonly session: ModSession;
  private readonly lifetime = new AbortController();
  // 【補足】`!:` は「確実代入アサーション」。コンストラクタ内の Promise 生成時に代入されることを
  // コンパイラに伝え、未初期化エラーを抑止する。
  private resolveStartup!: () => void;
  private rejectStartup!: (error: unknown) => void;
  private readonly startup = new Promise<void>((resolve, reject) => {
    this.resolveStartup = resolve;
    this.rejectStartup = reject;
  });
  private initialization?: Promise<void>;
  private started = false;
  private startupFailed = false;
  private closing?: Promise<void>;
  private listener?: (text: string) => void;
  private readonly logs: Array<{ text: string; sessionId: string }> = [];
  private presentation: ModCommandPresentation = {
    isFullscreen: false,
    columns: 80,
  };
  private sites: readonly ModRenderSite[] = [];
  private prompts = false;
  private runsPrompts = false;
  private readonly promptListeners = new Set<() => void>();
  // The band's last tree, kept until a new answer lands; none draws nothing.
  // バンドが最後に描いたツリー。新しい回答が届くまで保持する。undefined なら何も描かない。
  private band?: ModBand;
  private revision = 0;
  private readonly bandListeners = new Set<() => void>();
  private unregisterCleanup: () => void;

  constructor(
    private readonly config: Config,
    settings: LoadedSettings,
  ) {
    // 【補足】startup が reject されても誰も await していない場合の「未処理の Promise 拒否」
    // （unhandledRejection）警告を防ぐため、空の catch を付けておく。
    this.startup.catch(() => {});
    // 【補足】ModSession にターミナル用のホスト（ModTerminalHost）をコールバック群として渡す。
    // ModSession 側はこれらを通じて表示状態の取得・バンド描画・ログ出力などをホストに依頼する。
    // 末尾の `!` は create() の戻り値が undefined でないことを示す非 null アサーション。
    this.session = ModSession.create(config, settings, {
      surface: 'terminal',
      // Report the user's NO_COLOR preference at command time.
      // ユーザーの NO_COLOR（色なし表示）設定を、コマンド実行時点の値で報告する。
      presentation: () =>
        process.env['NO_COLOR']
          ? { ...this.presentation, isColorless: true }
          : this.presentation,
      sites: () => this.sites,
      prompts: () => this.prompts,
      runsPrompts: () => this.runsPrompts,
      promptQueued: () => {
        for (const listener of this.promptListeners) listener();
      },
      // 【補足】バンド描画要求。type === 'engine' のツリーは「描画なし」を意味し band を消す。
      // もともと何も描いていない状態で再び「なし」が来た場合は購読者への通知を省く。
      draw: (tree, owner) => {
        const band =
          tree.type === 'engine'
            ? undefined
            : { tree, owner, revision: ++this.revision };
        if (!band && !this.band) return;
        this.band = band;
        for (const listener of this.bandListeners) listener();
      },
      log: (entry, plugin, sessionId) =>
        this.emit(
          `[Mod ${sanitizeTerminalLine(plugin)}] ${entry.text}`,
          sessionId,
        ),
    })!;
    // 【補足】プロセス終了時のクリーンアップ（packages/cli/src/utils/cleanup.ts）に close() を登録する。
    this.unregisterCleanup = registerCleanup(() => this.close());
  }

  /**
   * Loads the Mods once; `sites` names the render sites the host draws,
   * `prompts` says whether it raises `prompt.submit`, and `runsPrompts`
   * whether it runs the prompts the Mods submit with `$.prompt.submit`.
   *
   * 日本語
   * Mods を一度だけ読み込む。`sites` はホストが描画する描画サイトの一覧、`prompts` はホストが
   * `prompt.submit` イベントを発生させるか、`runsPrompts` は Mods が `$.prompt.submit` で送信した
   * プロンプトをホストが実行するかを表す。
   * 【補足】2 回目以降の呼び出しは引数を無視して最初の Promise を返す（`??=` は左辺が
   * null/undefined のときだけ代入する演算子）。失敗時は started/startupFailed を立て、エラーを
   * ログに出し、startup を reject したうえで例外を再送出する。
   */
  initialize(
    sites: readonly ModRenderSite[] = [],
    {
      prompts = false,
      runsPrompts = false,
    }: { prompts?: boolean; runsPrompts?: boolean } = {},
  ): Promise<void> {
    if (!this.initialization) {
      this.sites = sites;
      this.prompts = prompts;
      this.runsPrompts = runsPrompts;
    }
    this.initialization ??= this.session.initialize(this.lifetime.signal).then(
      () => {
        this.session.flushLogs();
        this.started = true;
        this.resolveStartup();
      },
      (error: unknown) => {
        this.started = true;
        this.startupFailed = true;
        this.emit(
          `Mods failed to initialize: ${sanitizeTerminalLine(String(error)).slice(0, 2000)}`,
          this.config.getSessionId(),
        );
        this.rejectStartup(error);
        throw error;
      },
    );
    return this.initialization;
  }

  get ready(): Promise<void> {
    return this.startup;
  }

  /**
   * Whether startup is still under way, so which hooks the Mods bring is
   * unknown. False once the Mods load or fail, or the session fails to start.
   *
   * 日本語
   * 起動処理がまだ進行中か（つまり Mods がどのフックを持ち込むかがまだ不明か）。
   * Mods の読み込みが成功・失敗した後、またはセッション自体の起動に失敗した後は false。
   */
  get starting(): boolean {
    return !this.closing && !this.started;
  }

  /**
   * Whether the Mods themselves failed to load, so every prompt is refused.
   * A session that failed to start before loading them reports its own error
   * instead.
   *
   * 日本語
   * Mods 自体の読み込みに失敗したか（失敗していれば以後のプロンプトはすべて拒否される）。
   * Mods を読み込む前にセッションの起動自体が失敗した場合は、こちらではなくそのセッション自身の
   * エラーが報告される（failStartup() では startupFailed を立てないため false のまま）。
   */
  get failed(): boolean {
    return !this.closing && this.startupFailed;
  }

  // 【補足】Mods を読み込む前にセッション起動が失敗したとき（ui/AppContainer.tsx と
  // ui/opentui/live-session.ts から呼ばれる）、
  // startup を reject して待機中の処理を解放する。既に initialize() 済みなら何もしない。
  failStartup(error: unknown): void {
    if (this.initialization) return;
    this.initialization = this.startup;
    this.started = true;
    this.rejectStartup(error);
  }

  // 【補足】ICommandLoader の実装。起動完了を待ってから、Mods のスラッシュコマンドを読み込む。
  // 呼び出し側の signal が中断済みなら例外を投げる（throwIfAborted）。読み込み自体はセッションの寿命の signal で行う。
  async loadCommands(signal: AbortSignal) {
    await this.startup;
    signal.throwIfAborted();
    return this.session.loadCommands(this.lifetime.signal);
  }

  setPresentation(presentation: ModCommandPresentation): void {
    this.presentation = { ...presentation };
  }

  setRenderInput(input: ModBandInput): void {
    if (!this.closing) this.session.setRenderInput(input);
  }

  /**
   * Shows a transcript row the Mods may draw; `listener` hears a change of
   * what it draws. Returns the release, or undefined where nothing draws it.
   *
   * 日本語
   * Mods が描画するかもしれない transcript（会話履歴）の行を登録する。`listener` は描画内容の変化を
   * 受け取る。戻り値は登録解除関数で、描画する主体が無い場合（close 済み・未起動・起動失敗）は undefined。
   * 【補足】packages/cli/src/ui/hooks/use-mod-row.ts から呼ばれる。
   */
  watchRow(
    sessionId: string,
    input: ModRenderInput,
    listener: () => void,
  ): (() => void) | undefined {
    return this.closing || !this.started || this.startupFailed
      ? undefined
      : this.session.watchRow(sessionId, input, listener);
  }

  /** The session whose transcript rows the Mods draw. （Mods が transcript 行を描画している対象のセッション ID。） */
  get rowSession(): string {
    return this.session.rowSession;
  }

  /**
   * Hears the Mods adopt another session. A transcript can take the new
   * session's id before they do, so its rows ask again then.
   *
   * 日本語
   * Mods が別のセッションを採用したことを購読する。transcript 側が Mods より先に新しいセッション ID に
   * 切り替わることがあるため、その時点で行が改めて描画を問い合わせられるようにする。
   * 【補足】アロー関数のプロパティとして定義しているので、React の useSyncExternalStore 等に
   * そのまま渡しても `this` が外れない【推測】。
   */
  readonly subscribeSession = (listener: () => void): (() => void) =>
    this.session.subscribeSession(listener);

  /** The props a row draws with, when its hooks rewrote them. （フックが書き換えた場合に、その行が描画に使う props。） */
  rowProps(
    sessionId: string,
    input: ModRenderInput,
  ): ModRenderInput['props'] | undefined {
    return this.closing ? undefined : this.session.rowProps(sessionId, input);
  }

  readonly subscribeBand = (listener: () => void): (() => void) => {
    this.bandListeners.add(listener);
    return () => this.bandListeners.delete(listener);
  };

  readonly getBand = (): ModBand | undefined => this.band;

  // 【補足】Mods のログ行を受け取るリスナーを登録する（登録できるのは 1 つだけ）。
  // 登録前に溜まっていたログ（最大 100 件）を `splice(0)` で取り出して即座に流す。
  subscribe(listener: (text: string) => void): () => void {
    this.listener = listener;
    for (const entry of this.logs.splice(0))
      this.emit(entry.text, entry.sessionId);
    return () => {
      if (this.listener === listener) this.listener = undefined;
    };
  }

  // 【補足】現在のセッション宛てのログだけを流す。リスナー未登録ならリングバッファ的に
  // 最大 100 件まで保持し、超えたら古いものから捨てる。
  private emit(text: string, sessionId: string): void {
    if (this.closing || sessionId !== this.config.getSessionId()) return;
    if (this.listener) this.listener(text);
    else {
      if (this.logs.length === 100) this.logs.shift();
      this.logs.push({ text, sessionId });
    }
  }

  // 【補足】以下のツール関連メソッドは interactive-mod-tool-scheduler.ts から使われる。
  // captureToolSignal: セッション終了かツール集合の変化のどちらかで中断される AbortSignal を返す
  // （AbortSignal.any は複数のシグナルのうち最初に発火したものに追従する合成シグナル）。
  captureToolSignal(): AbortSignal {
    return AbortSignal.any([
      this.lifetime.signal,
      this.session.captureToolSignal(),
    ]);
  }

  restoreTools(): Promise<void> {
    return this.session.restoreTools();
  }

  invalidateTools(): void {
    this.session.invalidateTools();
  }

  toolCall(): ModToolCall | undefined {
    return this.session.toolCall(() => {});
  }

  syncSession(reason: 'clear' | 'resume'): Promise<void> {
    return this.session.syncSession(reason);
  }

  /** Whether a loaded Mod hooks `prompt.submit`. （読み込まれた Mod のいずれかが `prompt.submit` をフックしているか。） */
  get hearsPrompts(): boolean {
    return !this.closing && this.session.hearsPrompts;
  }

  // 【補足】ユーザーのプロンプトを Mods の prompt.submit フックに通す。戻り値は
  // 書き換え後のテキスト（＋追加コンテキスト）か、`{ drop: 理由 }`（送信を取りやめる）のユニオン型。
  // close 済みなら元のテキストをそのまま返す。
  submitPrompt(
    text: string,
    signal: AbortSignal,
  ): Promise<{ text: string; context?: string[] } | { drop: string }> {
    return this.closing
      ? Promise.resolve({ text })
      : this.session.submitPrompt(text, signal);
  }

  /** Hears each prompt a Mod queues with `$.prompt.submit`. （Mod が `$.prompt.submit` でキューに入れたプロンプトを 1 件ずつ通知する。） */
  readonly subscribePrompts = (listener: () => void): (() => void) => {
    this.promptListeners.add(listener);
    return () => this.promptListeners.delete(listener);
  };

  /** Whether a prompt a Mod submitted waits for the session to be idle. （Mod が送信したプロンプトが、セッションのアイドル待ちになっているか。） */
  get hasSubmittedPrompts(): boolean {
    return !this.closing && this.session.hasSubmittedPrompts;
  }

  /** The next prompt a Mod submitted, to run now as a turn of its own. （Mod が送信した次のプロンプトを取り出す。独立したターンとして今すぐ実行するため。） */
  takeSubmittedPrompt(): ModQueuedPrompt | undefined {
    return this.closing ? undefined : this.session.takeSubmittedPrompt();
  }

  /** Puts back a prompt whose turn could not start. （ターンを開始できなかったプロンプトをキューに戻す。） */
  returnSubmittedPrompt(prompt: ModQueuedPrompt): void {
    if (!this.closing) this.session.returnSubmittedPrompt(prompt);
  }

  /** The person sent a prompt, so the Mods' prompts may start turns again. （人がプロンプトを送ったので、Mods のプロンプトが再びターンを開始してよくなる。） */
  // 【補足】mod-session.ts の MOD_PROMPT_TURN_LIMIT（8）により、人の入力なしに Mods が開始できる
  // ターン数には上限がある。人の入力でそのカウント（modTurns）が 0 に戻り、停止状態も解除される。
  notePersonPrompt(): void {
    this.session.notePersonPrompt();
  }

  /**
   * The person stopped the running turn: drops the Mods' queued prompts and
   * refuses new ones until the person sends a prompt again.
   *
   * 日本語
   * 人が実行中のターンを停止した。Mods がキューに入れたプロンプトを破棄し、人が再びプロンプトを
   * 送るまで新しいものを受け付けない。
   */
  stopSubmittedPrompts(): void {
    this.session.stopSubmittedPrompts();
  }

  // 【補足】メインループのターン開始を Mods に知らせ、ModTurn（ターン中のイベントを Mods に流す窓口）を返す。
  // abort は Mods がターンを中断したいときに呼ぶコールバック。use-llm-stream.ts から使われる。
  startTurn(
    text: string,
    signal: AbortSignal,
    abort: () => boolean,
    promptId?: string,
  ): ModTurn | undefined {
    return this.closing
      ? undefined
      : this.session.startTurn(text, signal, abort, promptId);
  }

  // 【補足】冪等（何度呼んでも同じ Promise を返す）な終了処理。
  // 1) クリーンアップ登録解除 2) lifetime を abort 3) 起動待ちを reject 4) ModSession を閉じる
  // 5) finally でリスナー/ログ/バンドを片付け、バンド購読者に「描画なし」を通知し、WeakMap から自分を外す。
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.unregisterCleanup();
      this.lifetime.abort();
      this.rejectStartup(new Error('Interactive Mod session is closed.'));
      try {
        await this.session.close();
      } finally {
        this.listener = undefined;
        this.logs.length = 0;
        this.band = undefined;
        for (const listener of this.bandListeners) listener();
        this.promptListeners.clear();
        if (sessions.get(this.config) === this) sessions.delete(this.config);
      }
    })();
    return this.closing;
  }
}
