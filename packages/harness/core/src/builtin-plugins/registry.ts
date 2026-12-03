/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 製品に同梱される「組み込みプラグイン」（BuiltinPlugin）のライフサイクル
// （検証 → 初期化 → 提供物の読み取り → 変更通知 → 破棄）を管理するレジストリ。
// プラグインはスキル・フック・エージェント定義・出力スタイル・ツール・ツール権限チェッカーを提供できる（types.ts 参照）。
// CLI 側では packages/harness/cli/src/app-plugins/registry.ts の AppPluginRegistry がこのクラスを継承して使う。
// Config（config/config.ts）は BuiltinPluginContributions 型（このクラスの一部メソッドだけを見せる型）として受け取る。
// 状態遷移: 生成 →（initialize() 成功）ready=true →（dispose()）disposed=true。破棄後の呼び出しは例外。
import type { LocalAgentDefinition } from '../agents/types.js';
import type { OutputStyleConfig } from '../prompts/outputStyles/types.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import { startupProfiler } from '../utils/startupProfiler.js';

import type {
  BuiltinPlugin,
  BuiltinPluginContext,
  BuiltinPluginSessionContext,
  BuiltinPluginSkillDefinition,
  BuiltinHookDefinition,
} from './types.js';

import { collectToolCheckers } from './index.js';
import type { HostToolChecker } from '../tools/tool-checkers/rule-precedence.js';

export class BuiltinPluginRegistry {
  private readonly toolCheckers: ReadonlyMap<string, HostToolChecker>;

  /** 静态权限检查器在 Main 创建时收集，不需要启动插件。 （静的な権限チェッカーは Main（レジストリ）の生成時に収集され、プラグインの起動（initialize）を必要としない。※原文は中国語） */
  getToolCheckers(): ReadonlyMap<string, HostToolChecker> {
    if (this.disposed) throw new Error('Builtin plugins are disposed');
    return new Map(this.toolCheckers);
  }

  // 【補足】主な状態フィールド:
  // - initialization: initialize() の Promise を 1 回だけ作ってキャッシュ（多重初期化防止）
  // - initialized: 初期化を開始したプラグイン（破棄時はこれを逆順に dispose する）
  // - hostReady: ホスト側の準備完了を表す Promise。resolve/reject 関数を外に取り出して後から完了させる
  //   （「Deferred」パターン。`!` は「コンストラクタで必ず代入される」ことを型検査に伝える明確な代入アサーション）
  private initialization: Promise<void> | undefined;
  private ready = false;
  private readonly initialized: BuiltinPlugin[] = [];
  private readonly listeners = new Set<() => void | Promise<void>>();
  private readonly hostReady: Promise<void>;
  private resolveHostReady!: () => void;
  private rejectHostReady!: (reason: unknown) => void;
  private disposal?: Promise<void>;
  private pluginsDisposal?: Promise<void>;
  private disposed = false;
  private readonly context: BuiltinPluginContext;

  // 【補足】`private readonly plugins` のようにコンストラクタ引数に修飾子を付けると、同名のフィールド宣言と代入を兼ねる
  // （TypeScript のパラメータプロパティ）。context の型は「notifyChanged と whenReady は省略可」にしたもので、
  // その 2 つはレジストリ自身が実装して差し込む。
  constructor(
    private readonly plugins: readonly BuiltinPlugin[],
    context: Omit<BuiltinPluginContext, 'notifyChanged' | 'whenReady'> &
      Partial<Pick<BuiltinPluginContext, 'notifyChanged' | 'whenReady'>>,
  ) {
    this.toolCheckers = collectToolCheckers(plugins);
    this.hostReady = new Promise<void>((resolve, reject) => {
      this.resolveHostReady = resolve;
      this.rejectHostReady = reject;
    });
    // 【補足】dispose 時に reject されても「未処理の Promise 拒否（unhandled rejection）」にならないよう、空の catch を付けておく。
    void this.hostReady.catch(() => {});
    this.context = {
      ...context,
      get mode() {
        return context.mode;
      },
      get localSession() {
        return context.localSession ?? false;
      },
      // 许可与变化通知属于整个应用，不捕获任何会话的 Config。
      // （ホスト準備完了の待機と変更通知はアプリケーション全体に属するもので、特定セッションの Config を捕捉しない。※原文は中国語）
      // 【補足】mode / localSession を getter にしているのは、元の context の値が後から変わっても最新値を返すため【推測】。
      whenReady: async () => {
        context.signal?.throwIfAborted();
        await raceWithAbortSignal(this.hostReady, context.signal);
      },
      notifyChanged: () => this.notifyChanged(),
    };
  }

  // 【補足】ホストの基本初期化が終わったときにホスト側から呼ばれ、プラグインの whenReady() 待機を解放する。
  markHostReady(): void {
    if (this.disposed || this.context.signal?.aborted) return;
    this.resolveHostReady();
  }

  // 【補足】プラグインの提供物が変わったときのリスナーを登録する。戻り値は登録解除用の関数。
  subscribeChanged(listener: () => void | Promise<void>): () => void {
    if (this.disposed) throw new Error('Builtin plugins are disposed');
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // 【補足】全リスナーを並行に呼び、全部の完了を待つ（Promise.allSettled は 1 つが失敗しても他を待つ）。
  // 失敗があれば AggregateError（複数エラーをまとめた例外）として投げる。
  // `Promise.resolve().then(listener)` は同期的に例外を投げるリスナーも Promise の拒否に変換するための書き方。
  private async notifyChanged(): Promise<void> {
    if (this.disposed) return;
    const results = await Promise.allSettled(
      [...this.listeners].map((listener) => Promise.resolve().then(listener)),
    );
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length)
      throw new AggregateError(errors, 'Builtin plugin refresh failed');
  }

  // 【補足】初回呼び出し時だけ initializePlugins() を起動し（`??=` は左辺が null/undefined のときだけ代入）、
  // 以降は同じ Promise を返す。startupProfiler で起動時間を計測する。
  initialize(): Promise<void> {
    if (this.disposed)
      return Promise.reject(new Error('Builtin plugins are disposed'));
    this.initialization ??= startupProfiler.traceAsync(
      'builtin_plugins.initialize',
      () => this.initializePlugins(),
      { mode: this.context.mode },
    );
    return this.initialization;
  }

  // 【補足】手順:
  // 1. 全プラグインを事前検証（apiVersion が 1、id が空でなく一意、initialize/dispose が関数）
  // 2. 1 つずつ順番に initialize() を await（途中で破棄・中断されたら例外）
  // 3. 途中で失敗したら、それまでに初期化を始めたプラグインを破棄してから例外を再送出
  // 4. 全部成功したら ready=true
  private async initializePlugins(): Promise<void> {
    const ids = new Set<string>();
    for (const plugin of this.plugins) {
      if (
        !plugin ||
        plugin.apiVersion !== 1 ||
        typeof plugin.id !== 'string' ||
        !plugin.id ||
        ids.has(plugin.id) ||
        typeof plugin.initialize !== 'function' ||
        typeof plugin.dispose !== 'function'
      ) {
        throw new Error(`Invalid or duplicate builtin plugin: ${plugin?.id}`);
      }
      ids.add(plugin.id);
    }

    try {
      for (const plugin of this.plugins) {
        if (this.disposed) throw new Error('Builtin plugins are disposed');
        this.context.signal?.throwIfAborted();
        this.initialized.push(plugin);
        await startupProfiler.traceAsync(
          `builtin_plugin.${plugin.id}.initialize`,
          () => plugin.initialize(this.context),
          { mode: this.context.mode },
        );
      }
    } catch (error) {
      await this.disposePlugins().catch(() => {});
      throw error;
    }
    if (this.disposed)
      throw new Error('Builtin plugins were disposed during initialization');
    this.context.signal?.throwIfAborted();
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  // 【補足】以下の get*() 系は ready でなければ例外。各プラグインの提供物を flatMap で 1 つの配列に連結する。
  // 未実装（undefined）は空扱い、配列以外を返したら不正として例外。
  getSkillDefinitions(
    context?: BuiltinPluginSessionContext,
  ): readonly BuiltinPluginSkillDefinition[] {
    this.assertReady();
    return this.plugins.flatMap((plugin) => {
      const skills = plugin.getSkillDefinitions?.(context);
      if (skills === undefined) return [];
      if (!Array.isArray(skills))
        throw new Error(`Invalid builtin plugin skills: ${plugin.id}`);
      return skills;
    });
  }

  getAgentDefinitions(): readonly LocalAgentDefinition[] {
    this.assertReady();
    return this.plugins.flatMap((plugin) => {
      const agents = plugin.getAgentDefinitions?.();
      if (agents === undefined) return [];
      if (!Array.isArray(agents))
        throw new Error(`Invalid builtin plugin agents: ${plugin.id}`);
      return agents;
    });
  }

  getOutputStyleDefinitions(): readonly OutputStyleConfig[] {
    this.assertReady();
    return this.plugins.flatMap((plugin) => {
      const styles = plugin.getOutputStyleDefinitions?.();
      if (styles === undefined) return [];
      if (!Array.isArray(styles))
        throw new Error(`Invalid builtin plugin output styles: ${plugin.id}`);
      return styles;
    });
  }

  getHooks(
    context?: BuiltinPluginSessionContext,
  ): readonly BuiltinHookDefinition[] {
    this.assertReady();
    return this.plugins.flatMap((plugin) => {
      const hooks = plugin.getHooks?.(context);
      if (hooks === undefined) return [];
      if (!Array.isArray(hooks))
        throw new Error(`Invalid builtin plugin hooks: ${plugin.id}`);
      return hooks;
    });
  }

  getTools(): readonly AnyDeclarativeTool[] {
    this.assertReady();
    return this.plugins.flatMap((plugin) => plugin.getTools?.() ?? []);
  }

  // 【補足】破棄も 1 回だけ実行し、同じ Promise を返す（冪等）。
  dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce();
    return this.disposal;
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true;
    this.ready = false;
    this.rejectHostReady(new Error('Builtin plugins are disposed'));
    this.listeners.clear();
    // 在途 initialize 可能仍会创建业务资源，等它收口后再释放，避免关闭后复活。
    // （実行途中の initialize がまだ業務リソースを作る可能性があるので、それが収束するのを待ってから解放し、
    //  クローズ後にリソースが復活するのを防ぐ。※原文は中国語）
    await this.initialization?.catch(() => {});
    await this.disposePlugins();
  }

  private disposePlugins(): Promise<void> {
    this.pluginsDisposal ??= this.disposeInitializedPlugins();
    return this.pluginsDisposal;
  }

  // 【補足】初期化を始めたプラグインを、初期化と逆の順序で並行に dispose する（splice(0) で配列を空にしつつ取り出す）。
  // 失敗が 1 つでもあれば最初の失敗理由を投げる。
  private async disposeInitializedPlugins(): Promise<void> {
    const results = await Promise.allSettled(
      this.initialized
        .splice(0)
        .reverse()
        .map((plugin) => plugin.dispose()),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  private assertReady(): void {
    if (!this.ready) throw new Error('Builtin plugins are not initialized');
  }
}

// 【補足】Pick<クラス, 'メソッド名' | ...> で、レジストリの公開メソッドのうち利用側に必要なものだけを持つ型を作る。
// initialize() / dispose() を含めないことで、利用側（Config 等）がライフサイクルを操作できないようにしている。
/** 同一个 Registry 的读取、订阅及宿主就绪通知能力，不另外创建包装对象。 （同じ Registry の読み取り・購読・ホスト準備完了通知の機能だけを見せる型。別のラッパーオブジェクトは作らない。※原文は中国語） */
export type BuiltinPluginContributions = Pick<
  BuiltinPluginRegistry,
  | 'getToolCheckers'
  | 'markHostReady'
  | 'isReady'
  | 'getTools'
  | 'getHooks'
  | 'getSkillDefinitions'
  | 'getAgentDefinitions'
  | 'getOutputStyleDefinitions'
  | 'subscribeChanged'
>;
