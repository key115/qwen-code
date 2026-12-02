/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Backend-level gate between the prompt and the real slash dispatcher (R2).
 *
 * Dispatcher construction is asynchronous (the loader stack builds the
 * registry), so slash input that arrives first must not fall through to the
 * model. The gateway:
 *
 *  - queues slash submissions until initialization settles (`ready`);
 *  - records initialization failures and reports them to every later
 *    submission instead of silently misrouting `/help` to the model;
 *  - rejects a submission while a command is already running (the ink
 *    processor gates on isProcessing; the OpenTUI prompt does not disable);
 *  - routes Esc to `dispatcher.cancel()` while a command runs;
 *  - normalizes ink's bare quit tokens to `/quit` for the shell, ahead of the
 *    gate ({@link normalizeQuitSubmission}).
 *
 * 日本語
 * 入力プロンプトと実際のスラッシュコマンドディスパッチャーの間に置く、バックエンドレベルの関門（R2）。
 *
 * ディスパッチャーの構築は非同期（ローダー群がレジストリを組み立てる）なので、それより先に届いた
 * スラッシュ入力がモデルにそのまま流れてはならない。このゲートウェイは次のことを行う:
 *
 *  - 初期化が確定する（`ready`）まで、スラッシュ入力をキューで待たせる
 *  - 初期化の失敗を記録し、以後のすべての入力にそれを報告する（`/help` が黙ってモデルに誤送信されないように）
 *  - コマンドがすでに実行中なら新しい入力を拒否する（ink のプロセッサーは isProcessing で弾くが、
 *    OpenTUI のプロンプトは入力欄を無効化しないため）
 *  - コマンド実行中の Esc を `dispatcher.cancel()` に回す
 *  - ink の素の終了トークン（exit, :q など）を、ゲートより前にシェル向けに `/quit` に正規化する
 *    （{@link normalizeQuitSubmission}）
 */

// 【補足】このファイルの役割: OpenTuiSlashGateway クラスと終了トークン正規化関数を提供する。
// 主な利用元: start-opentui-ui.tsx（useMemo でゲートウェイを 1 つ生成）、opentui-app-shell.tsx
// （プロンプト送信時に normalizeQuitSubmission() / dispatch() / takesAsSlashCommand() を呼ぶ）、
// commands-dispatch.ts（normalizeQuitSubmission を使う）。実際のコマンド処理は commands-dispatch.ts の OpenTuiSlashDispatcher。
import { hasSlashCommandPathSeparator } from '../utils/commandUtils.js';
import type {
  OpenTuiDispatchOutcome,
  OpenTuiSlashDispatcher,
  TypedInput,
} from './commands-dispatch.js';

// ink's quit family (AppContainer.handleFinalSubmit): `/exit` is quit's own
// altName, so the whole set collapses onto `/quit`.
// ink の終了系トークン一式（AppContainer.handleFinalSubmit と同じ）。`/exit` は quit 自身の
// 別名（altName）なので、全体が `/quit` に集約される。
const QUIT_TOKENS = new Set([
  '/quit',
  '/exit',
  'exit',
  'quit',
  ':q',
  ':q!',
  ':wq',
  ':wq!',
]);

/**
 * Rewrites a bare quit token to `/quit` so it reaches the dispatcher as the
 * command it means. ink checks this ahead of its message queue — a quit has to
 * be able to stop a live stream instead of queueing behind it, and anything the
 * gate leaves alone would otherwise be submitted to the model as text.
 *
 * 日本語
 * 素の終了トークンを `/quit` に書き換え、本来意味するコマンドとしてディスパッチャーに届くようにする。
 * ink はこれをメッセージキューより前に判定する。終了操作はキューで待たされるのではなく、
 * 実行中のストリームを止められなければならないし、ゲートが手を付けなかった入力はそのまま
 * テキストとしてモデルに送られてしまうからだ。
 */
export function normalizeQuitSubmission(text: string): string {
  return QUIT_TOKENS.has(text.trim()) ? '/quit' : text;
}

// 【補足】dispatch() の結果を表す判別共用体（discriminated union）。kind の値で型が絞り込まれる
// （Java の sealed interface + record に近い）。
export type SlashSettlement =
  /** The dispatcher processed the input (false = not a slash command). （ディスパッチャーが入力を処理した。outcome=false はスラッシュコマンドではなかったことを示す） */
  | { kind: 'dispatched'; outcome: OpenTuiDispatchOutcome | false }
  /** The submission was refused before reaching the dispatcher. （ディスパッチャーに届く前に入力が拒否された） */
  | { kind: 'rejected'; reason: string };

// 【補足】状態:
//   - dispatcher: 構築済みのディスパッチャー（attach されるまで null）
//   - activeDispatcher: 実行中のコマンドを処理しているディスパッチャー（非 null なら busy）
//   - initError: 初期化失敗時のエラーメッセージ
//   - ready / settleReady: 初期化完了（成功・失敗どちらでも）で解決される Promise とその resolve 関数
export class OpenTuiSlashGateway {
  private dispatcher: OpenTuiSlashDispatcher | null = null;
  private activeDispatcher: OpenTuiSlashDispatcher | null = null;
  private initError: string | null = null;
  private readonly ready: Promise<void>;
  private readonly settleReady: () => void;

  // 【補足】Promise の resolve 関数を外に取り出しておく定石（いわゆる deferred パターン）。
  // attach() / failInit() から settleReady() を呼ぶと、ready を await している処理が一斉に再開する。
  constructor() {
    let resolveReady: () => void = () => {};
    this.ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    this.settleReady = resolveReady;
  }

  /** Marks the command stack ready (or replaces it after a reload). （コマンドスタックを準備完了にする。リロード後は差し替えに使う） */
  attach(dispatcher: OpenTuiSlashDispatcher): void {
    this.dispatcher = dispatcher;
    this.settleReady();
  }

  /** Records a dispatcher initialization failure and unblocks queued input. （ディスパッチャーの初期化失敗を記録し、待たされていた入力を解放する） */
  failInit(error: unknown): void {
    this.initError = error instanceof Error ? error.message : String(error);
    this.settleReady();
  }

  /** True once the dispatcher is attached and serving. （ディスパッチャーが接続され稼働中になったら true） */
  isReady(): boolean {
    return this.dispatcher !== null;
  }

  /**
   * Whether a slash submission must wait for the in-flight model turn to end.
   * Answered from the real registry, so it awaits readiness exactly like
   * {@link dispatch}; a failed init has nothing to defer (dispatch reports it).
   *
   * 日本語
   * スラッシュ入力を、進行中のモデルのターンが終わるまで待たせる必要があるかどうか。
   * 実際のレジストリに問い合わせて答えるので、{@link dispatch} と同様に準備完了を待つ。
   * 初期化に失敗している場合は待たせるものが無い（エラーは dispatch が報告する）。
   */
  async mustDeferDuringStreaming(text: string): Promise<boolean> {
    await this.ready;
    return this.dispatcher?.mustDeferDuringStreaming(text) ?? false;
  }

  /**
   * Whether the dispatcher claims this input instead of the shell lane — the
   * single admission rule the shell must reuse when tagging a mid-turn
   * shell-mode submission, so routing cannot diverge between the two gates.
   *
   * 日本語
   * この入力をシェルのレーンではなくディスパッチャーが引き受けるかどうか。ターン途中のシェルモード入力に
   * タグを付けるときにシェル側が再利用しなければならない唯一の受け入れルールであり、2 つの関門の間で
   * ルーティングが食い違わないようにする。
   */
  async takesAsSlashCommand(text: string): Promise<boolean> {
    await this.ready;
    if (!this.dispatcher) {
      // No registry to ask (failed init): mirror the real admission rule's
      // shape so a slash-form submission still reaches dispatch and its
      // recorded init-error rejection, instead of `?? false` tagging it for
      // bash. A `/`-prefixed path keeps the shell lane via the same
      // separator carve-out the dispatcher applies.
      // 問い合わせるレジストリが無い（初期化失敗）場合: 実際の受け入れルールと同じ形を真似て、
      // スラッシュ形式の入力が `?? false` で bash 行きにされず、dispatch とそこで記録済みの
      // 初期化エラーによる拒否に到達するようにする。`/` で始まるパス（例: /usr/bin/ls）は、
      // ディスパッチャーと同じ区切り文字の例外規則によってシェルのレーンに残す。
      const trimmed = text.trim();
      return (
        trimmed.startsWith('?') ||
        (trimmed.startsWith('/') && !hasSlashCommandPathSeparator(trimmed))
      );
    }
    return this.dispatcher.takesAsSlashCommand(text.trim());
  }

  /** True while a dispatched command is still running. （ディスパッチしたコマンドがまだ実行中の間は true） */
  isBusy(): boolean {
    return this.activeDispatcher !== null;
  }

  // 【補足】実行中のコマンドが「確定処理（commit）」の途中かどうかをディスパッチャーに問い合わせる。
  isCommitInProgress(): boolean {
    return this.activeDispatcher?.isCommitInProgress() ?? false;
  }

  getInitError(): string | null {
    return this.initError;
  }

  /** Esc route: cancel the running command (parity of dispatcher.cancel). （Esc の経路: 実行中のコマンドを取り消す。dispatcher.cancel と同等） */
  cancel(): void {
    (this.activeDispatcher ?? this.dispatcher)?.cancel();
  }

  /**
   * Waits for readiness, then runs one input through the dispatcher. Rejects
   * while initialization failed or another command is in flight. `onCommand`
   * runs when the dispatcher takes the input as a command, before handling it.
   *
   * 日本語
   * 準備完了を待ってから、1 つの入力をディスパッチャーに通す。初期化が失敗している間や、
   * 別のコマンドが実行中のときは拒否する。`onCommand` は、ディスパッチャーが入力をコマンドとして
   * 引き受けた場合に、処理の前に呼ばれる。
   *
   * 【補足】activeDispatcher を try/finally で設定・解除することで、例外が起きても busy 状態が残らない。
   */
  async dispatch(
    text: string,
    typed?: TypedInput,
    onCommand?: () => void,
  ): Promise<SlashSettlement> {
    await this.ready;
    const dispatcher = this.dispatcher;
    if (!dispatcher) {
      return {
        kind: 'rejected',
        reason:
          'The command stack failed to initialize' +
          (this.initError ? ` (${this.initError})` : '') +
          '; slash commands are unavailable.',
      };
    }
    if (this.activeDispatcher) {
      return {
        kind: 'rejected',
        reason: 'A slash command is already running.',
      };
    }
    this.activeDispatcher = dispatcher;
    try {
      if (onCommand && dispatcher.takesAsSlashCommand(text.trim())) onCommand();
      const outcome = await dispatcher.handle(text, typed);
      return { kind: 'dispatched', outcome };
    } finally {
      this.activeDispatcher = null;
    }
  }
}
