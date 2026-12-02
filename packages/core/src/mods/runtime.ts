/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Semaphore } from 'async-mutex';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ModStore } from './store.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import {
  ModBudget,
  assertModDepth,
  record,
  validateResult,
  validModelResult,
} from './dispatch.js';
import {
  ENGINE_NODE,
  MOD_RENDER_PINNED_PROPS,
  MOD_ROW_SITES,
  adjustRenderTree,
  invalidRenderText,
  validateRenderTree,
  type ModRenderElement,
  type ModRenderInput,
  type ModRenderSite,
  type ModRenderSurface,
} from './render-tree.js';
import type {
  ModToolCallInput,
  ModToolNext,
  ModToolCheckResult,
  ModToolResult,
} from './tool-events.js';
import {
  MOD_END_TIMEOUT_MS,
  MOD_MAX_BYTES,
  type ModCommand,
  type ModCommandPresentation,
  type ModHostReads,
  type ModLog,
  type ModModelHost,
  type ModReply,
  type ModRequest,
  type ModSessionFacts,
  type ModPromptSubmit,
  type ModPromptSubmitted,
  type ModQueuedPrompt,
  type ModTurnComplete,
  type ModTurnStart,
  type ModWorkerReply,
  type ModSource,
  type ModOptions,
  type ModPlugin,
} from './types.js';

// 【補足】このファイルの役割: Mod 実行環境のホスト側（メインスレッド）。ModRuntime は Node.js の
// worker_threads で mod-worker.ts を起動し、そこで QuickJS（WASM 製の JS エンジン）により Mod を
// サンドボックス実行させる。ModRuntime はワーカーとのメッセージ通信（types.ts の ModRequest / ModReply）を
// 仲介し、Mod から依頼されたホスト側の処理（実ツール実行、権限チェック、LLM 呼び出し、$.store、
// 環境変数・設定の読み取り、ターン中断、プロンプト投入、再描画要求、ログ）を実行して結果を返す。
// 主な呼び出し元: packages/cli/src/services/mod-session.ts の ModSession
//   （load() で createGroup()、各イベントで runTool() / render() / startTurn() / submitPrompt() /
//    completeTurn() / runCommand() / end()、終了時に dispose()）。
// 重要な設計:
//   - ワーカーは同時に 1 つの「ルートディスパッチ」しか処理しない（request() は pending で排他）。
//   - タイムアウトは ModBudget で管理し、ホスト側の処理（実ツール・LLM）を待っている間は
//     時計を止める（lending）。ワーカーからの activity 通知で切り替える。
//   - タイムアウト・中断・異常時はワーカーを terminate し、以後のリクエストは failure で即失敗する。

// 【補足】ツール名から登録済みツールを取得する関数（Claude 方言の判定で、本物の組み込みツールか確認するため）。
type ModToolResolver = (
  name: string,
) => Promise<AnyDeclarativeTool | undefined>;

/**
 * Takes a prompt a Mod submitted, to start a turn once the session is idle,
 * or returns why it was refused.
 *
 * 日本語
 * Mod が送信したプロンプトを受け取り、セッションがアイドルになったらターンを開始する関数の型。
 * 受け付けなかった場合は拒否理由の文字列を返す（受け付けたら undefined）。
 */
export type ModPromptQueue = (prompt: ModQueuedPrompt) => string | undefined;

/** What a host that draws offers its Mods. （描画を行うホストが Mod に提供するもの） */
export interface ModRenderHost {
  /** The render sites the host draws. （ホストが描画する描画サイト） */
  sites: readonly ModRenderSite[];
  /** A plugin whose `ui.render` hooks may draw asked for a redraw. （`ui.render` フックで描画しうるプラグインが再描画を要求したときに呼ばれる） */
  invalidate: (plugin: string) => void;
}

// 【補足】ワーカースレッドのエントリポイントを決める。
//   - 開発時（このファイル自体が .ts として tsx で実行されている）: tsx の ESM ローダーを register してから
//     mod-worker.ts を import する小さなスクリプトを data: URL として渡す（ワーカーでも TS を直接実行するため）。
//   - ビルド後: 同じディレクトリの mod-worker.js、無ければ（esbuild でバンドルされた場合）バンドル出力
//     ディレクトリの mod-worker.js を使う。
function workerEntry(): URL | string {
  if (import.meta.url.endsWith('.ts')) {
    return new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { register } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href)}; register(); await import(${JSON.stringify(new URL('./mod-worker.ts', import.meta.url).href)});`,
      )}`,
    );
  }
  const sibling = new URL('./mod-worker.js', import.meta.url);
  return existsSync(sibling)
    ? sibling
    : path.join(resolveBundleDir(import.meta.url), 'mod-worker.js');
}

// 【補足】Mod 群（最大 32 プラグイン）を 1 つのワーカーで動かすランタイム。コンストラクタは private で、
// 生成は静的メソッド createGroup()（または単体用の create()）経由で行う（Java のファクトリメソッドと同じ発想）。
export class ModRuntime {
  private readonly worker: Worker;
  // The $.store calls the host is answering.
  // ホストが応答中の $.store 呼び出し（id → 中断用コントローラと処理中の Promise）。
  private readonly storeCalls = new Map<
    number,
    { controller: AbortController; task: Promise<void> }
  >();
  // 【補足】store の読み取り（get/keys）の同時実行数を 4 に制限するセマフォ。
  private readonly storeReadSlots = new Semaphore(4);
  // 【補足】failure: 一度でも致命的な失敗（タイムアウト・ワーカー終了など）があれば保持し、以後は全リクエストを即失敗させる。
  // pending: 実行中のルートディスパッチの最終結果（result / error）を受け取るコールバック。
  private failure?: Error;
  private pending?: (reply: ModReply) => void;
  // 【補足】以下はロード時（load の結果）に確定する、どのイベントにフックがあるかの情報。
  // CLI 側はこれを見て、フックが無いイベントではワーカー呼び出し自体を省く。
  private commands: Array<ModCommand & { plugin: string }> = [];
  private tools = false;
  private turns: { start: boolean; complete: string[] } = {
    start: false,
    complete: [],
  };
  private prompts: string[] = [];
  // Per site the host draws, the plugins whose render hooks may hear it.
  // ホストが描く各サイトについて、その描画フックが反応しうるプラグイン。
  private renders: Partial<Record<ModRenderSite, string[]>> = {};
  // Asked for during the load, before the host knows which plugins draw.
  // ロード中（どのプラグインが描画するかホストがまだ知らない段階）に要求された再描画。
  // 【補足】ロード完了後に undefined にし、溜まっていた要求をまとめて処理する（createGroup() 参照）。
  private early?: Set<string> = new Set();
  // Refusal lines are said once per load and reason, adjustment lines once
  // per load, site and kind.
  // 拒否のログ行はロードと理由ごとに 1 回、調整のログ行はロード・サイト・種類ごとに 1 回だけ出す。
  private readonly noted = new Set<string>();
  // 【補足】ルート ID・ホスト側操作 ID の採番用カウンタ。
  private sequence = 0;
  // 【補足】root: 実行中のルートディスパッチの状態。
  //   id: ルート番号（ワーカーからの古い返信を見分ける）、native: 実行中のネイティブツール操作 ID、
  //   idle: ワーカーが「これだけを待っている」と報告した操作 ID（時計を止めてよい対象）、
  //   revision: activity 通知の版数（古い通知を無視）、phase: 段階番号、
  //   refresh: タイムアウトタイマーと時計停止状態を再計算する関数、
  //   storeAbort: このルートの store 呼び出しをまとめて中断するコントローラ。
  private root?: {
    id: number;
    native?: number;
    idle?: number;
    revision: number;
    phase: number;
    refresh: () => void;
    // `$.model.complete` calls the host is running for the root.
    // このルートのためにホストが実行中の `$.model.complete` 呼び出し。
    models: Map<number, AbortController>;
    storeAbort: AbortController;
  };
  // 【補足】tool: runTool() 実行中の状態。next は Mod チェーンの下位（実ツール実行）、
  // operations は実行中のホスト操作（host-call）、checks は応答待ちの権限チェック、
  // tail は host-call を直列に実行するための Promise チェーンの末尾。
  private tool?: {
    next: ModToolNext;
    controller: AbortController;
    operations: Map<
      number,
      { controller: AbortController; task: Promise<void> }
    >;
    checks: Map<
      number,
      (reply: Extract<ModReply, { type: 'check-result' }>) => void
    >;
    tail: Promise<void>;
  };
  // 【補足】ワーカーと共有するメモリ上の中断フラグ（SharedArrayBuffer）。メッセージはワーカーが
  // 同期処理中だと届かないが、共有メモリなら Atomics.store で即座に伝わる。ワーカーは QuickJS の
  // 割り込みハンドラなどでこれを読み、実行中の Mod を止める。
  private readonly cancelled = new Int32Array(new SharedArrayBuffer(4));

  // 【補足】引数の `private readonly log` のような書き方は TypeScript の「パラメータプロパティ」で、
  // 同名のフィールド宣言と代入を兼ねる（Java でフィールド + コンストラクタ代入を書くのを省略した形）。
  private constructor(
    private readonly log: (entry: ModLog, plugin: string) => void,
    private readonly facts: () => ModSessionFacts,
    private readonly resolveTool?: ModToolResolver,
    private readonly surface: ModRenderSurface | null = null,
    private readonly abortTurn?: (turnId: string) => void,
    private readonly renderHost?: ModRenderHost,
    private readonly queuePrompt?: ModPromptQueue,
    private readonly completeModel?: ModModelHost,
    private readonly store?: ModStore,
    private readonly reads?: ModHostReads,
    private readonly isDebugLogEnabled: () => boolean = () => true,
  ) {
    this.worker = new Worker(workerEntry(), {
      stdout: true,
      stderr: true,
      workerData: this.cancelled.buffer,
    });
    this.worker.stdout?.resume();
    this.worker.stderr?.resume();
    // 【補足】ワーカーからのメッセージを種類ごとに振り分ける。現在のルート宛てでないもの（古いルートの遅延メッセージ）は捨てる。
    //   host-call → executeHost()（実ツール実行）、host-cancel → 該当操作を中断、
    //   model-complete → answerModel()、check-result → 待機中の権限チェックへ、
    //   turn-abort / prompt-queue / read / store → 各 answerXxx()、
    //   invalidate → 再描画要求（ui.render のみ）、activity → 時計停止状態の更新、
    //   log → ログ出力（失敗したらランタイムごと停止）、それ以外（result/error）→ pending へ。
    this.worker.on('message', (reply: ModWorkerReply) => {
      const root = this.root;
      if (!root || reply.root !== root.id) return;
      if (reply.type === 'host-call') this.executeHost(reply);
      else if (reply.type === 'host-cancel') {
        for (const id of reply.ids) {
          this.tool?.operations.get(id)?.controller.abort();
          root.models.get(id)?.abort();
          this.storeCalls.get(id)?.controller.abort();
        }
      } else if (reply.type === 'model-complete') this.answerModel(reply, root);
      else if (reply.type === 'check-result')
        this.tool?.checks.get(reply.id)?.(reply);
      else if (reply.type === 'turn-abort')
        this.answerTurnAbort(reply, root.id);
      else if (reply.type === 'prompt-queue')
        this.answerPromptQueue(reply, root.id);
      else if (reply.type === 'read') this.answerRead(reply, root.id);
      else if (reply.type === 'store') {
        // 【補足】期限（deadline。model.complete フック内からの呼び出しなら、その呼び出しの期限）が
        // 過ぎていれば無視。ルート終了・個別中断・期限切れのいずれかで中断される signal を作って実行する。
        const remainingMs = reply.deadline - performance.now();
        if (remainingMs <= 0) return;
        const controller = new AbortController();
        const signals = [root.storeAbort.signal, controller.signal];
        if (Number.isFinite(remainingMs))
          signals.push(AbortSignal.timeout(Math.ceil(remainingMs)));
        const task = this.answerStore(reply, root.id, AbortSignal.any(signals));
        this.storeCalls.set(reply.id, { controller, task });
        void task.finally(() => this.storeCalls.delete(reply.id));
      } else if (reply.type === 'invalidate') {
        if (reply.event !== 'ui.render' || this.failure) return;
        if (this.early) this.early.add(reply.plugin);
        else if (
          Object.values(this.renders).some((names) =>
            names.includes(reply.plugin),
          )
        )
          this.renderHost?.invalidate(reply.plugin);
      } else if (reply.type === 'activity') {
        // 【補足】ワーカーが「今はホスト側の操作 operation だけを待っている」（または待っていない）と報告。
        // 段階・版数が古い通知や、知らない操作 ID の通知は無視する。権限チェック待ちの間は
        // ネイティブツール待ちとはみなさない（チェックは Mod の処理時間なので時計を止めない）。
        if (
          reply.phase !== root.phase ||
          reply.revision <= root.revision ||
          (reply.operation !== undefined &&
            reply.operation !== root.native &&
            !root.models.has(reply.operation))
        )
          return;
        root.revision = reply.revision;
        root.idle =
          reply.operation === root.native && this.tool?.checks.size
            ? undefined
            : reply.operation;
        root.refresh();
      } else if (reply.type === 'log') {
        if (this.failure) return;
        try {
          this.log({ text: reply.text, to: reply.to }, reply.plugin);
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
          void this.worker.terminate();
        }
      } else this.pending?.(reply);
    });
    this.worker.on('error', (error) => this.fail(error));
    this.worker.on('exit', (code) =>
      this.fail(new Error(`Mod worker exited (${code}).`)),
    );
  }

  // 【補足】Mod 1 つだけのランタイムを作る簡易版。現状の呼び出し元は packages/core/src/mods/*.test.ts のみ。
  static async create(
    source: ModSource,
    cwd: string,
    log: (entry: ModLog) => void,
    signal: AbortSignal,
    options: ModOptions = {},
  ): Promise<ModRuntime> {
    return ModRuntime.createGroup(
      [{ id: 'mod', name: 'mod', source, options }],
      cwd,
      log,
      signal,
    );
  }

  // 【補足】複数の Mod をまとめてロードし、ランタイムを返す。呼び出し元: mod-session.ts の ModSession.load()。
  // 手順:
  //   1. プラグイン数（32 以下）と id の重複を検査し、ワーカーを起動（コンストラクタ）。
  //      Claude 方言の Mod が 1 つも無ければ resolveTool は渡さない（組み込みツール判定が不要）。
  //   2. ワーカーに 'load' を送り（制限 60 秒）、各 Mod のコンパイル・register()・session.start を実行させる。
  //      ホストが提供する機能（描画サイト、prompt/tool イベント、submit/model/store/read）もここで伝える。
  //   3. 返ってきた宣言（どのイベントにフックがあるか、登録コマンド）を厳密に検証して保存する。
  //   4. ロード中に溜まった再描画要求を、描画フックを持つプラグインの分だけ発火する。
  // 失敗したらワーカーを破棄して例外を再送出する。
  static async createGroup(
    plugins: ModPlugin[],
    cwd: string,
    log: (entry: ModLog, plugin: string) => void,
    signal: AbortSignal,
    resolveTool?: ModToolResolver,
    surface: ModRenderSurface | null = null,
    version = 'unknown',
    facts?: () => ModSessionFacts,
    abortTurn?: (turnId: string) => void,
    render?: ModRenderHost,
    // Whether this host raises `prompt.submit` for the prompts submitted.
    // このホストが、送信されたプロンプトに対して `prompt.submit` を発生させるか。
    prompts = false,
    // Where `$.prompt.submit` queues a prompt; absent, the host runs none.
    // `$.prompt.submit` がプロンプトを積む先。省略時、ホストは投入されたプロンプトを実行しない。
    queuePrompt?: ModPromptQueue,
    // Runs `$.model.complete`; absent, the host runs no model calls.
    // `$.model.complete` を実行する関数。省略時、ホストはモデル呼び出しを行わない。
    completeModel?: ModModelHost,
    // Where each plugin's `$.store` is kept; absent, the host keeps none.
    // 各プラグインの `$.store` の保存先。省略時、ホストはストアを持たない。
    store?: ModStore,
    // Whether this host raises `tool.call` and `tool.check`.
    // このホストが `tool.call` と `tool.check` を発生させるか。
    tools = true,
    // Answers `$.env.get` and `$.settings.read`; absent, Mods read neither.
    // `$.env.get` と `$.settings.read` に応答するもの。省略時、Mod はどちらも読めない。
    reads?: ModHostReads,
    // Whether the host writes telemetry to its debug log.
    // ホストがテレメトリ（telemetry.log / telemetry.mark）をデバッグログに書くか。
    isDebugLogEnabled?: () => boolean,
  ): Promise<ModRuntime> {
    if (
      plugins.length > 32 ||
      new Set(plugins.map((p) => p.id)).size !== plugins.length
    )
      throw new Error('Invalid Mod plugin group.');
    const startedAt = Date.now();
    const runtime = new ModRuntime(
      log,
      facts ??
        (() => ({
          id: '',
          cwd,
          root: cwd,
          model: '',
          turns: 0,
          usage: {
            startedAt,
            context: { tokens: 0, window: 0 },
            rateLimits: [],
          },
        })),
      plugins.some((plugin) => plugin.toolDialect === 'claude')
        ? resolveTool
        : undefined,
      surface,
      abortTurn,
      render,
      queuePrompt,
      completeModel,
      store,
      reads,
      isDebugLogEnabled,
    );
    try {
      const result = await runtime.request(
        {
          type: 'load',
          plugins,
          cwd,
          surface,
          version,
          sites: render?.sites ?? [],
          prompts,
          tools,
          submits: queuePrompt !== undefined,
          models: completeModel !== undefined,
          stores: store !== undefined,
          reads: reads !== undefined,
        },
        signal,
        60_000,
      );
      const names = (value: unknown): value is string[] =>
        Array.isArray(value) &&
        value.every((name) => plugins.some((plugin) => plugin.name === name));
      const turnComplete = record(result) ? result['turnComplete'] : undefined;
      const renders = record(result) ? result['render'] : undefined;
      const promptSubmit = record(result) ? result['promptSubmit'] : undefined;
      if (
        !record(result) ||
        typeof result['tools'] !== 'boolean' ||
        typeof result['turnStart'] !== 'boolean' ||
        !names(promptSubmit) ||
        !names(turnComplete) ||
        !record(renders) ||
        Object.entries(renders).some(
          ([site, plugins]) =>
            !(render?.sites ?? []).includes(site as ModRenderSite) ||
            !names(plugins),
        )
      )
        throw new Error('Invalid Mod declarations.');
      const commands = result['commands'];
      if (
        !Array.isArray(commands) ||
        commands.length > 64 ||
        commands.some(
          (command) =>
            !command ||
            !plugins.some((plugin) => plugin.id === command.plugin) ||
            typeof command.name !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,64}$/.test(command.name) ||
            typeof command.description !== 'string' ||
            (command.argumentHint !== undefined &&
              typeof command.argumentHint !== 'string') ||
            (command.aliases !== undefined &&
              !(
                Array.isArray(command.aliases) &&
                command.aliases.every(
                  (alias: unknown) =>
                    typeof alias === 'string' &&
                    /^[a-zA-Z0-9_-]{1,64}$/.test(alias),
                )
              )) ||
            (command.isTerminalOnly !== undefined &&
              command.isTerminalOnly !== true),
        )
      )
        throw new Error('Invalid Mod command declarations.');
      runtime.commands = commands as Array<ModCommand & { plugin: string }>;
      runtime.tools = result['tools'];
      runtime.turns = {
        start: result['turnStart'],
        complete: turnComplete,
      };
      runtime.prompts = promptSubmit;
      runtime.renders = renders as Partial<Record<ModRenderSite, string[]>>;
      const early = runtime.early!;
      runtime.early = undefined;
      for (const plugin of early)
        if (
          Object.values(runtime.renders).some((plugins) =>
            plugins.includes(plugin),
          )
        )
          render?.invalidate(plugin);
      return runtime;
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
  }

  // 【補足】指定プラグインが登録したコマンド一覧（内部用の plugin フィールドを除いて返す）。
  // `{ plugin: _plugin, ...command }` は分割代入で plugin を取り除いた残りを command に集める書き方。
  getCommands(plugin = 'mod'): readonly ModCommand[] {
    return this.commands
      .filter((command) => command.plugin === plugin)
      .map(({ plugin: _plugin, ...command }) => command);
  }

  // 【補足】tool.call / tool.check のいずれかにフックがあるか（get アクセサ。呼び出し側は runtime.hasToolHooks とプロパティのように読む）。
  get hasToolHooks(): boolean {
    return this.tools;
  }

  /** Whether `turn.start` has hooks, and the plugins `turn.complete` reaches. （`turn.start` にフックがあるかと、`turn.complete` が届くプラグイン） */
  get turnHooks(): {
    readonly start: boolean;
    readonly complete: readonly string[];
  } {
    return this.turns;
  }

  /** The plugins whose hooks hear `prompt.submit`. （`prompt.submit` を受け取るフックを持つプラグイン） */
  get promptHooks(): readonly string[] {
    return this.prompts;
  }

  /** The plugins whose `ui.render` hooks may hear a site this host draws. （このホストが描くサイトについて、`ui.render` フックが反応しうるプラグイン） */
  renderHooksFor(site: ModRenderSite): readonly string[] {
    return this.renders[site] ?? [];
  }

  /**
   * Raises `ui.render` for a site and judges the tree the chain settles on.
   * A tree that fails draws the engine's own, nothing at the band; `notes`
   * holds what the debug log is told, each refusal and kind of adjustment
   * once per load.
   *
   * 日本語
   * サイトに対して `ui.render` を発生させ、チェーンが最終的に返したツリーを判定する。
   * 判定に落ちたツリーの代わりにはエンジン自身の描画（帯では何も描かない）を使う。`notes` には
   * デバッグログに出す内容が入り、各拒否と各種類の調整はロードごとに 1 回だけ記録される。
   * 【補足】処理の分岐:
   *   - 検証失敗 → ENGINE_NODE を返し、拒否理由を注記。
   *   - 行サイト（AssistantMessage / Thinking）→ ツリーの差し替えは認めず、engine ノードの場合だけ
   *     props の text 書き換えを採用する。text が不正、または固定 props が変わっていれば元の props のまま。
   *   - 帯（AbovePrompt）→ adjustRenderTree() で調整したツリーを返す。
   * 呼び出し元: packages/cli/src/services/mod-session.ts の render() / renderRow()。
   */
  async render(
    input: ModRenderInput,
    signal: AbortSignal,
  ): Promise<{
    tree: ModRenderElement;
    notes: string[];
    /** At a row, the props the engine draws with: what last reached it. （行サイトでエンジンが描画に使う props。最後にエンジンまで届いた値） */
    props?: ModRenderInput['props'];
  }> {
    const answer = await this.request({ type: 'render', input }, signal);
    const row = MOD_ROW_SITES.has(input.component);
    let settled = answer;
    if (row) settled = record(answer) ? answer['tree'] : undefined;
    const hooks = this.renderHooksFor(input.component);
    const owner = hooks.length === 1 ? hooks[0] : 'hooks';
    const notes: string[] = [];
    const note = (line: string, key = line) => {
      if (this.noted.has(key)) return;
      this.noted.add(key);
      notes.push(`${owner}: ${line}`);
    };
    try {
      validateRenderTree(settled);
    } catch (error) {
      note(
        `ui.render (${input.component}) refused: ${error instanceof Error ? error.message : String(error)}; nothing was drawn`,
      );
      return { tree: ENGINE_NODE, notes };
    }
    if (row) {
      // A row draws the engine's own message, with the props that reached it.
      // 行はエンジン自身のメッセージを、そこへ届いた props で描画する。
      if (
        !record(settled) ||
        settled['type'] !== 'engine' ||
        settled['ref'] !== 0
      ) {
        note(
          `ui.render (${input.component}) answered a tree; this host draws only a rewrite of the row's props, so the row was left as it was`,
        );
        return { tree: ENGINE_NODE, notes, props: input.props };
      }
      const before: Record<string, unknown> = { ...input.props };
      const props = record(answer) ? answer['props'] : undefined;
      const text = record(props) ? props['text'] : undefined;
      if (
        !record(props) ||
        typeof text !== 'string' ||
        (text !== before['text'] && invalidRenderText(text) !== undefined) ||
        MOD_RENDER_PINNED_PROPS[input.component].some(
          (key) => props[key] !== before[key],
        )
      )
        return { tree: ENGINE_NODE, notes, props: input.props };
      return {
        tree: ENGINE_NODE,
        notes,
        props: { ...input.props, text },
      };
    }
    const adjusted = adjustRenderTree(
      settled as ModRenderElement,
      input.component,
    );
    for (const { key, text } of adjusted.notes)
      note(text, `${input.component}\0${key}`);
    return { tree: adjusted.tree, notes };
  }

  // 【補足】name のツールが本物の組み込みツール（ShellTool / EditTool / WriteFileTool のインスタンス）なら
  // その名前を、そうでなければ undefined を返す。同名の MCP ツール等に Claude 方言の変換を
  // 誤適用しないための確認（結果は tool-dialect.ts の modToolInputView() の builtinTool 引数になる）。
  // `await import(...)` は動的 import で、必要になったときだけツールのモジュールを読み込む（遅延ロード）。
  private async builtinTool(name: string): Promise<string | undefined> {
    if (!this.resolveTool) return undefined;
    let builtin = false;
    switch (name) {
      case ToolNames.SHELL:
        builtin =
          (await this.resolveTool(name)) instanceof
          (await import('../tools/shell.js')).ShellTool;
        break;
      case ToolNames.EDIT:
        builtin =
          (await this.resolveTool(name)) instanceof
          (await import('../tools/edit.js')).EditTool;
        break;
      case ToolNames.WRITE_FILE:
        builtin =
          (await this.resolveTool(name)) instanceof
          (await import('../tools/write-file.js')).WriteFileTool;
        break;
      default:
        return undefined;
    }
    return builtin ? name : undefined;
  }

  // 【補足】tool.call イベントを Mod チェーンに流す。next は「Mod チェーンの最下層で実ツールを実行する」関数で、
  // ワーカーが host-call を送ってくるたびに executeHost() から呼ばれる。
  // 呼び出し元: mod-session.ts の toolCall() が返すミドルウェア（tool-execution.ts の executeModTool() から使われる）。
  // finally で owner.controller を abort し、実行中のホスト操作がすべて終わるのを待ってから状態を片付ける。
  async runTool(
    input: ModToolCallInput,
    next: ModToolNext,
    signal: AbortSignal,
  ): Promise<ModToolResult> {
    if (this.tool || this.pending)
      throw new Error('A Mod dispatch is already running.');
    const owner: NonNullable<ModRuntime['tool']> = {
      next,
      controller: new AbortController(),
      operations: new Map(),
      checks: new Map(),
      tail: Promise.resolve(),
    };
    this.tool = owner;
    try {
      const builtinTool = await this.builtinTool(input.tool);
      const result = await this.request(
        { type: 'tool', input, builtinTool },
        AbortSignal.any([signal, owner.controller.signal]),
      );
      validateResult('tool.call', result);
      return result as ModToolResult;
    } finally {
      owner.controller.abort();
      await Promise.allSettled(
        [...owner.operations.values()].map((operation) => operation.task),
      );
      this.tool = undefined;
    }
  }

  // 【補足】ワーカーからの host-call（Mod チェーン最下層での実ツール実行依頼）を処理する。
  // `Extract<ModReply, { type: 'host-call' }>` はユニオン型から type が 'host-call' の型だけを取り出す組み込みユーティリティ型。
  // 流れ:
  //   1. 実行中操作が 32 以上・ID 重複などの異常ならランタイムを失敗させる。
  //   2. owner.tail に連結して直列実行する（同時に複数のネイティブツールは走らせない）。
  //   3. 開始時: root.native に操作 ID を設定し phase を進め、ワーカーに 'native' を送る
  //      （ワーカーはこれを受けて、ネイティブツール待ちの間は時計を止めてよいと判断する）。
  //   4. owner.next() で実ツールを実行。実行中に権限チェックが必要になると第 3 引数のコールバックが呼ばれ、
  //      ワーカーへ 'tool-check' を送って Mod の tool.check フックの判定（check-result）を待つ。
  //      判定の ceiling は入力の ceiling で上書きする（フックが上限を変えられないように【推測】）。
  //   5. 完了・失敗時: native を解除して phase を進め、結果（またはエラー文字列）を host-result で返す。
  private executeHost(reply: Extract<ModReply, { type: 'host-call' }>): void {
    const owner = this.tool;
    const root = this.root;
    if (
      !owner ||
      !root ||
      owner.operations.size >= 32 ||
      owner.operations.has(reply.id)
    ) {
      this.fail(new Error('Invalid Mod host operation.'));
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      owner.controller.signal,
      controller.signal,
    ]);
    const task = owner.tail
      .then(async () => {
        signal.throwIfAborted();
        root.native = reply.id;
        root.phase++;
        root.idle = undefined;
        root.refresh();
        this.post({ type: 'native', id: reply.id }, root.id);
        const result = await owner.next(
          reply.input,
          signal,
          async (input, verdict, checkSignal) => {
            const active = AbortSignal.any([signal, checkSignal]);
            active.throwIfAborted();
            const id = ++this.sequence;
            let abort: () => void = () => {};
            try {
              return await new Promise<ModToolCheckResult>(
                (resolve, reject) => {
                  abort = () =>
                    reject(new Error('Mod permission check cancelled.'));
                  owner.checks.set(id, (response) => {
                    if (response.error !== undefined)
                      reject(new Error(response.error));
                    else {
                      try {
                        validateResult('tool.check', response.result);
                        resolve({
                          ...response.result!,
                          ceiling: input.ceiling,
                        });
                      } catch (error) {
                        reject(error);
                      }
                    }
                  });
                  root.idle = undefined;
                  root.phase++;
                  root.refresh();
                  active.addEventListener('abort', abort, { once: true });
                  this.post(
                    {
                      type: 'tool-check',
                      id,
                      operation: reply.id,
                      input,
                      verdict,
                    },
                    root.id,
                  );
                },
              );
            } finally {
              active.removeEventListener('abort', abort);
              owner.checks.delete(id);
              root.refresh();
            }
          },
        );
        root.native = undefined;
        root.phase++;
        root.idle = undefined;
        root.refresh();
        signal.throwIfAborted();
        this.post({ type: 'host-result', id: reply.id, result }, root.id);
      })
      .catch((error: unknown) => {
        root.native = undefined;
        root.phase++;
        root.idle = undefined;
        root.refresh();
        if (!this.failure)
          this.post(
            {
              type: 'host-result',
              id: reply.id,
              error: String(error).slice(0, 4000),
            },
            root.id,
          );
      })
      .finally(() => {
        owner.operations.delete(reply.id);
      });
    owner.operations.set(reply.id, { controller, task });
    owner.tail = task;
  }

  // 【補足】実行中ルートへの応答メッセージを送る。ルートが既に変わっていれば何もしない。
  // サイズ（MOD_MAX_BYTES + 8 KiB）と JSON の深さを検査し、超えたら例外（呼び出し側でエラー応答に切り替える）。
  private post(request: ModRequest, root: number): void {
    if (this.root?.id !== root) return;
    const json = JSON.stringify(request);
    if (Buffer.byteLength(json) > MOD_MAX_BYTES + 8192)
      throw new Error('Mod host message is too large.');
    assertModDepth(json, 'Mod host message');
    this.worker.postMessage({ ...request, root, phase: this.root.phase });
  }

  // 【補足】Mod が登録したスラッシュコマンドを実行し、表示するテキストを返す（command.run イベント）。
  // 結果は { text?: string } の形のみ許す。呼び出し元: mod-session.ts の loadCommands() で作るコマンドの action。
  async runCommand(
    command: string,
    args: string,
    signal: AbortSignal,
    presentation?: ModCommandPresentation,
  ): Promise<string> {
    if (!this.commands.some((item) => item.name === command))
      throw new Error('Unknown Mod command.');
    const result = await this.request(
      {
        type: 'command',
        command,
        args,
        ...(this.surface === 'terminal' && presentation
          ? { presentation }
          : {}),
      },
      signal,
    );
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      Object.keys(result).some((key) => key !== 'text') ||
      ('text' in result && typeof result.text !== 'string')
    ) {
      throw new Error('Invalid Mod command result.');
    }
    return 'text' in result ? (result.text as string) : '';
  }

  // 【補足】ターン開始時に turn.start イベントを発生させる（通知のみで戻り値は使わない）。
  async startTurn(input: ModTurnStart, signal: AbortSignal): Promise<void> {
    validateResult(
      'turn.start',
      await this.request({ type: 'turn-start', input }, signal),
    );
  }

  /**
   * Raises `prompt.submit`: the prompt that arrived beneath the hooks, or why
   * it did not enter.
   *
   * 日本語
   * `prompt.submit` を発生させる。戻り値は、フックの下まで届いたプロンプトか、入らなかった理由。
   * 【補足】ユーザーが送信したプロンプトを Mod が書き換え・追加コンテキスト付与・破棄できる。
   * 戻り値の形（{ drop, byHook } か { text, context? }）を厳密に検証する。
   */
  async submitPrompt(
    input: ModPromptSubmit,
    signal: AbortSignal,
  ): Promise<ModPromptSubmitted> {
    const result = await this.request({ type: 'prompt-submit', input }, signal);
    if (
      record(result) &&
      (typeof result['drop'] === 'string'
        ? Object.keys(result).length === 2 &&
          typeof result['byHook'] === 'boolean'
        : typeof result['text'] === 'string' &&
          Object.keys(result).every(
            (key) => key === 'text' || key === 'context',
          ) &&
          (result['context'] === undefined ||
            (Array.isArray(result['context']) &&
              result['context'].every((item) => typeof item === 'string'))))
    )
      return result as ModPromptSubmitted;
    throw new Error('Invalid Mod prompt.submit result.');
  }

  // 【補足】ターン完了時に turn.complete イベントを発生させ、フックが返したテキストを返す。
  async completeTurn(
    input: ModTurnComplete,
    signal: AbortSignal,
  ): Promise<string> {
    const result = await this.request({ type: 'turn-complete', input }, signal);
    validateResult('turn.complete', result);
    return (result as { text: string }).text;
  }

  // The host owns the running turn, so it judges the id and ends the turn.
  // A model call runs while the dispatch that made it waits, so it pauses the
  // root's clock as a native tool does; the worker says when nothing else runs.
  // 実行中のターンはホストが所有しているので、ID の判定とターンの終了はホストが行う。
  // モデル呼び出しは、それを発行したディスパッチが待っている間に実行されるため、ネイティブツールと同様に
  // ルートの時計を止める。他に何も動いていないかどうかはワーカーが知らせる（activity 通知）。
  // 【補足】answerModel() の処理: 既に取り消し済み・期限切れなら何もしない。それ以外は期限付きの
  // signal で completeModel（ModModelHost）を呼び、結果を検証して model-result で返す。
  // 途中で取り消された呼び出しは、ワーカー側が既に aborted として解決済みなので結果を送らない。
  private answerModel(
    reply: Extract<ModReply, { type: 'model-complete' }>,
    root: NonNullable<ModRuntime['root']>,
  ): void {
    if (
      Atomics.load(this.cancelled, 0) !== 0 ||
      Atomics.load(reply.cancellation, 0) !== 0
    )
      return;
    // The worker and host share the process clock. A queued request may
    // already have expired before the host gets to start it.
    // ワーカーとホストは同じプロセスの時計（performance.now()）を共有している。
    // キューに積まれていた要求は、ホストが着手する前に期限切れになっていることがある。
    const remainingMs = reply.deadline - performance.now();
    if (remainingMs <= 0) return;
    const controller = new AbortController();
    const signal = Number.isFinite(remainingMs)
      ? AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(Math.ceil(remainingMs)),
        ])
      : controller.signal;
    root.models.set(reply.id, controller);
    const answer = async (): Promise<ModRequest> => {
      try {
        if (!this.completeModel)
          throw new Error('this host runs no Mod model calls');
        const result = await this.completeModel(reply.input, signal);
        if (!validModelResult(result))
          throw new Error('the host answered with an invalid model result');
        return { type: 'model-result', id: reply.id, result };
      } catch (caught) {
        const error = (
          caught instanceof Error ? caught.message : String(caught)
        ).slice(0, 4000);
        return { type: 'model-result', id: reply.id, error };
      }
    };
    void answer().then((request) => {
      root.models.delete(reply.id);
      if (this.root !== root) return;
      // A cancelled call's caller has its answer already.
      // 取り消された呼び出しの呼び出し元は、既に答え（aborted）を受け取っている。
      if (!signal.aborted) {
        try {
          this.post(request, root.id);
        } catch (caught) {
          this.post(
            {
              type: 'model-result',
              id: reply.id,
              error: caught instanceof Error ? caught.message : String(caught),
            },
            root.id,
          );
        }
      }
      root.refresh();
    });
  }

  // 【補足】Mod の `$.turn.abort(turnId)` に応答する。ホストの abortTurn に委ね、失敗理由があれば返す。
  private answerTurnAbort(
    reply: Extract<ModReply, { type: 'turn-abort' }>,
    root: number,
  ): void {
    let error: string | undefined;
    try {
      if (!this.abortTurn)
        throw new Error(
          `$.turn.abort: no turn is running (asked for ${reply.turnId})`,
        );
      this.abortTurn(reply.turnId);
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(
        0,
        4000,
      );
    }
    this.post({ type: 'turn-abort-result', id: reply.id, error }, root);
  }

  // The host owns the session's turns, so it takes the prompt or refuses it.
  // セッションのターンはホストが所有しているので、プロンプトを受け取るか拒否するかはホストが決める。
  private answerPromptQueue(
    reply: Extract<ModReply, { type: 'prompt-queue' }>,
    root: number,
  ): void {
    let refused: string | undefined;
    try {
      refused = this.queuePrompt
        ? this.queuePrompt(reply.prompt)
        : 'this host does not run prompts a Mod submits';
    } catch (caught) {
      refused = (
        caught instanceof Error ? caught.message : String(caught)
      ).slice(0, 4000);
    }
    this.post({ type: 'prompt-queue-result', id: reply.id, refused }, root);
  }

  // 【補足】Mod の `$.env.get` / `$.settings.read` に応答する。settings.read で source 指定があれば
  // その出所の層だけを返す（merged は返さない）。値が大きすぎて post() が失敗した場合はエラー応答を返す。
  private answerRead(
    reply: Extract<ModReply, { type: 'read' }>,
    root: number,
  ): void {
    let value: unknown;
    let error: string | undefined;
    try {
      if (!this.reads)
        throw new Error('This host gives Mods no environment or settings.');
      if (reply.read.method === 'env.get') {
        value = this.reads.env(reply.read.name);
      } else {
        const { source } = reply.read;
        const settings = this.reads.settings();
        value =
          source === undefined
            ? settings
            : {
                layers: settings.layers.filter(
                  (layer) => layer.source === source,
                ),
              };
      }
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(
        0,
        4000,
      );
    }
    try {
      this.post({ type: 'read-result', id: reply.id, value, error }, root);
    } catch (caught) {
      this.post(
        {
          type: 'read-result',
          id: reply.id,
          error: (caught instanceof Error
            ? caught.message
            : String(caught)
          ).slice(0, 4000),
        },
        root,
      );
    }
  }

  // 【補足】Mod の `$.store.*` に応答する（実体は store.ts の ModStore）。読み取りはセマフォで同時 4 件まで。
  // 中断（signal）された場合は結果を送らない（ワーカー側は既に呼び出しを打ち切っている）。
  private async answerStore(
    reply: Extract<ModReply, { type: 'store' }>,
    root: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { operation } = reply;
    let value: unknown;
    let error: string | undefined;
    try {
      signal.throwIfAborted();
      const store = this.store;
      if (!store) throw new Error('This host keeps no Mod store.');
      if (
        operation.method === 'store.get' ||
        operation.method === 'store.keys'
      ) {
        value = await this.storeReadSlots.runExclusive(() => {
          signal.throwIfAborted();
          return operation.method === 'store.get'
            ? store.get(operation.plugin, operation.key)
            : store.keys(operation.plugin);
        });
      } else if (operation.method === 'store.set')
        await store.set(
          operation.plugin,
          operation.key,
          operation.value,
          signal,
        );
      else await store.delete(operation.plugin, operation.key, signal);
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(
        0,
        4000,
      );
    }
    if (signal.aborted) return;
    try {
      this.post({ type: 'store-result', id: reply.id, value, error }, root);
    } catch (caught) {
      // A value too large to hand back fails the call, not the session.
      // 返せないほど大きな値は、セッションではなくその呼び出しだけを失敗させる。
      this.post(
        {
          type: 'store-result',
          id: reply.id,
          error: (caught instanceof Error
            ? caught.message
            : String(caught)
          ).slice(0, 4000),
        },
        root,
      );
    }
  }

  // 【補足】session.end イベントを発生させる（/clear・再開・終了時）。制限時間は MOD_END_TIMEOUT_MS（1.5 秒）。
  async end(
    sessionId: string,
    reason: 'clear' | 'resume' | 'other',
    signal: AbortSignal,
  ): Promise<void> {
    await this.request(
      { type: 'end', sessionId, reason },
      signal,
      MOD_END_TIMEOUT_MS,
    );
  }

  // 【補足】ランタイムを閉じる。以後のリクエストを失敗させ、ワーカーを終了し、実行中のホスト操作の完了を待つ。
  async dispose(): Promise<void> {
    this.fail(new Error('Mod runtime is closed.'));
    await this.worker.terminate();
    await Promise.allSettled([
      ...[...(this.tool?.operations.values() ?? [])].map(
        (operation) => operation.task,
      ),
      // Let a store update that acquired its lock finish before closing.
      // ロックを取得済みのストア更新は、閉じる前に最後まで終わらせる（書きかけのまま放置しない）。
      ...[...this.storeCalls.values()].map(({ task }) => task),
    ]);
  }

  // 【補足】致命的な失敗を記録する（最初の 1 件だけ保持。`??=` は左辺が null/undefined のときだけ代入）。
  // 実行中のツール操作と store 呼び出しを中断し、待機中のルートディスパッチを error で終わらせる。
  private fail(error: Error): void {
    this.failure ??= error;
    this.tool?.controller.abort();
    this.root?.storeAbort.abort();
    this.pending?.({ type: 'error', message: this.failure.message });
  }

  // 【補足】ルートディスパッチを 1 つワーカーに送り、最終結果（JSON をパースした値）を待つ中核処理。
  // 手順:
  //   1. 失敗済み・実行中なら拒否。facts（セッション情報）などを添えたメッセージのサイズ・深さを検査
  //      （load は 32 プラグイン分なので 32 倍まで許す）。
  //   2. root を作る。ModBudget（持ち時間 timeoutMs + 250ms）でタイムアウトを管理し、refresh() で
  //      「ホスト側の操作（ネイティブツール / モデル呼び出し）だけを待っている」間は時計を止める（lending）。
  //      時計が動いている間は残り時間で setTimeout(stop) を張り直す。
  //   3. 呼び出し元の signal が中断されたら（onAbort）共有フラグを立て、関連操作を中断し、
  //      250ms 待っても終わらなければ stop（ワーカー強制終了）。
  //   4. stop はランタイムを失敗状態にしてワーカーを terminate する（以後このランタイムは使えない）。
  //   5. pending にワーカーの result/error を受けるコールバックを設定し、メッセージを送信。
  //   6. finally で root・タイマー・リスナーなどを必ず片付ける。
  private async request(
    request: ModRequest,
    signal: AbortSignal,
    timeoutMs = 60_000,
  ): Promise<unknown> {
    signal.throwIfAborted();
    if (this.failure) throw this.failure;
    if (this.pending) throw new Error('A Mod dispatch is already running.');
    const message = {
      ...request,
      facts: this.facts(),
      debugLogEnabled: this.isDebugLogEnabled(),
    };
    const json = JSON.stringify(message);
    if (
      Buffer.byteLength(json) >
      (request.type === 'load' ? 32 : 1) * MOD_MAX_BYTES + 8192
    )
      throw new Error('Mod request is too large.');
    assertModDepth(json, 'Mod request');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let aborted = false;
    const budget = new ModBudget(timeoutMs + 250);
    const stop = () => {
      this.fail(
        new Error(
          aborted ? 'Mod dispatch cancelled.' : 'Mod dispatch timed out.',
        ),
      );
      void this.worker.terminate();
    };
    const root: NonNullable<ModRuntime['root']> = {
      id: ++this.sequence,
      revision: 0,
      phase: 0,
      models: new Map(),
      storeAbort: new AbortController(),
      refresh: () => {
        if (aborted || this.root !== root) return;
        const lending =
          root.idle !== undefined &&
          ((request.type === 'tool' &&
            root.idle === root.native &&
            !this.tool?.checks.size) ||
            root.models.has(root.idle)) &&
          !budget.expired;
        if (lending !== budget.lending) {
          if (lending) budget.pause();
          else budget.resume();
        }
        if (timer) clearTimeout(timer);
        if (!budget.lending) timer = setTimeout(stop, budget.remainingMs);
      },
    };
    // Roots run sequentially, so only this root can have queued reads.
    // ルートは逐次実行されるので、キューに溜まった読み取りを持ちうるのはこのルートだけである。
    // 【補足】そのため、ルートの store 中断時にセマフォの待機者をまとめて cancel() しても他に影響しない。
    root.storeAbort.signal.addEventListener(
      'abort',
      () => this.storeReadSlots.cancel(),
      { once: true },
    );
    this.root = root;
    const onAbort = () => {
      aborted = true;
      Atomics.store(this.cancelled, 0, 1);
      this.tool?.controller.abort();
      for (const model of root.models.values()) model.abort();
      root.storeAbort.abort();
      if (timer) clearTimeout(timer);
      cancelTimer = setTimeout(stop, 250);
    };
    Atomics.store(this.cancelled, 0, 0);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        this.pending = (reply) => {
          if (this.failure) reject(this.failure);
          else if (aborted) reject(new Error('Mod dispatch cancelled.'));
          else if (reply.type === 'error') reject(new Error(reply.message));
          else if (reply.type === 'result') {
            try {
              if (Buffer.byteLength(reply.json) > MOD_MAX_BYTES)
                throw new Error('Mod reply is too large.');
              resolve(JSON.parse(reply.json));
            } catch (error) {
              reject(error);
            }
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        root.refresh();
        this.worker.postMessage({
          ...message,
          root: root.id,
          phase: root.phase,
        });
      });
    } finally {
      this.root = undefined;
      root.storeAbort.abort();
      for (const model of root.models.values()) model.abort();
      root.models.clear();
      if (timer) clearTimeout(timer);
      if (cancelTimer) clearTimeout(cancelTimer);
      signal.removeEventListener('abort', onAbort);
      this.pending = undefined;
    }
  }
}
