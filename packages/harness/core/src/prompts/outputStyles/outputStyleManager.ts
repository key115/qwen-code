/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFAULT_OUTPUT_STYLE_NAME } from './builtin.js';
import {
  getAvailableOutputStyleDefinitions,
  getAvailableOutputStyles,
  resolveOutputStyleWithForce,
} from './resolve.js';
import type { OutputStyleConfig, ResolvedOutputStyle } from './types.js';
import type { LoadedPlugin } from '../../plugins/types.js';
import { runLogger } from '../../utils/runLogger.js';

/**
 * Session-scoped output style state. Mirrors `SkillManager`'s shape: a
 * parameterless owner of the resolved view, whose data is injected by Config
 * (built-in/plugin sources plus the Config-owned resource snapshot) rather than
 * loaded here. It never constructs a `ResourceManager`.
 *
 * 日本語
 * セッション単位の出力スタイルの状態。`SkillManager` と同じ形をしている: 引数なしで生成でき、
 * 解決済みのビューを保持するだけのオーナーで、データ（組み込み/プラグインのソースと、
 * Config が所有するリソースのスナップショット）は Config から注入され、ここでは読み込まない。
 * `ResourceManager` を生成することもない。
 *
 * 【補足】このファイルの役割: config/config.ts が OutputStyleManager を生成し、
 * 現在のセッションで有効な出力スタイル（getOutputStyle()）をシステムプロンプト組み立てに提供する。
 * 実際の名前 → スタイルの解決ロジックは resolve.ts の resolveOutputStyleWithForce() にある。
 */

/** Injected inputs; Config owns both. （注入される入力。どちらも Config が所有する） */
export interface OutputStyleSources {
  readonly plugins: readonly LoadedPlugin[];
  readonly resourceOutputStyles: readonly OutputStyleConfig[];
  /** Styles contributed by product builtin plugins. （製品の組み込みプラグインが提供するスタイル） */
  readonly productOutputStyles?: readonly OutputStyleConfig[];
  /**
   * Requested name captured when the load closure was created. Defaults to the
   * last requested name so a first-call-wins initialization keeps its name.
   *
   * 日本語
   * ロード用クロージャを作った時点で捕捉した、要求されたスタイル名。省略時は最後に要求された名前を使う。
   * これにより「最初の呼び出しが勝つ」初期化でも、その時の名前が保たれる。
   */
  readonly name?: string;
}

export interface OutputStyleManagerOptions {
  /** Initial requested name (from settings / CLI / SDK). （最初に要求された名前。設定 / CLI / SDK から） */
  readonly name?: string;
  /** Pre-resolved style supplied by an embedder; skips startup resolution. （組み込み側（ホスト）が渡す解決済みスタイル。起動時の解決処理を省略する） */
  readonly preResolved?: ResolvedOutputStyle;
}

// 【補足】状態:
// - outputStyle: 解決済みのスタイル。default（追加プロンプトなし）の場合は undefined。
// - requestedName: ユーザーが要求した名前。次の会話で使われる。
// - initializationPromise: 初期化を 1 回だけ行うための Promise（同時に呼ばれても同じ Promise を共有）。
export class OutputStyleManager {
  private outputStyle: Readonly<ResolvedOutputStyle> | undefined;
  private requestedName: string;
  private initializationPromise?: Promise<void>;

  constructor(options: OutputStyleManagerOptions = {}) {
    this.requestedName = options.name ?? DEFAULT_OUTPUT_STYLE_NAME;
    if (options.preResolved) {
      this.outputStyle = this.copyResolvedOutputStyle(options.preResolved);
      this.initializationPromise = Promise.resolve();
    }
  }

  getOutputStyle(): Readonly<ResolvedOutputStyle> | undefined {
    return this.outputStyle;
  }

  /**
   * Selects a name for the next conversation without changing the current
   * session's resolved style or prompt caches. Persistence belongs to CLI.
   *
   * 日本語
   * 次の会話で使う名前を選ぶ。現在のセッションの解決済みスタイルやプロンプトキャッシュは変えない。
   * 設定ファイルへの永続化は CLI 側の責務。
   * 【補足】途中でシステムプロンプトが変わるとプロンプトキャッシュが無効になるため、即時反映しない。
   */
  setRequestedName(name: string): void {
    this.requestedName = name;
  }

  /**
   * Resolves once; `loadSources` is invoked only on the first call and later
   * calls share the first result.
   *
   * 日本語
   * 1 回だけ解決する。`loadSources` は最初の呼び出しでのみ実行され、以降の呼び出しは最初の結果を共有する。
   * 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。これで二重初期化を防ぐ。
   */
  initialize(loadSources: () => Promise<OutputStyleSources>): Promise<void> {
    this.initializationPromise ??= this.resolveFromSources(loadSources);
    return this.initializationPromise;
  }

  /**
   * Resolves the effective style against current sources. `name` defaults to
   * the last requested name. A forced plugin style overrides the request.
   *
   * 日本語
   * 現在のソースに対して有効なスタイルを解決する。`name` の省略時は最後に要求された名前を使う。
   * プラグインが強制（forceForPlugin）するスタイルは、要求された名前より優先される。
   */
  async resolve(input: OutputStyleSources): Promise<void> {
    const name = input.name ?? this.requestedName;
    this.requestedName = name;
    const resolved = await resolveOutputStyleWithForce(name, {
      plugins: input.plugins,
      resourceOutputStyles: input.resourceOutputStyles,
      productOutputStyles: input.productOutputStyles,
    });
    this.logUnknownFallback(name, resolved);
    this.outputStyle = this.copyResolvedOutputStyle(resolved ?? undefined);
  }

  /**
   * Re-resolves against the current plugin/filesystem state for a new
   * session, then the reset lifecycle rebuilds the prompt.
   *
   * 日本語
   * 新しいセッションのために、現在のプラグイン/ファイルシステムの状態で解決し直す。
   * その後、リセット処理の流れの中でプロンプトが再構築される。
   * 【補足】setRequestedName() で選ばれた名前はここで初めて反映される。
   */
  async resetForNewSession(
    loadSources: () => Promise<OutputStyleSources>,
  ): Promise<void> {
    const sources = await loadSources();
    const name = this.requestedName;
    const outputStyle = await resolveOutputStyleWithForce(name, {
      plugins: sources.plugins,
      resourceOutputStyles: sources.resourceOutputStyles,
      productOutputStyles: sources.productOutputStyles,
    });
    this.logUnknownFallback(name, outputStyle);
    this.outputStyle = this.copyResolvedOutputStyle(outputStyle ?? undefined);
  }

  // 【補足】ユーザーや SDK に提示してよいスタイル一覧（名前 → 定義）を返す。隠しスタイルは除外。
  async getAvailableStyles(
    sources: OutputStyleSources,
  ): Promise<Record<string, OutputStyleConfig | null>> {
    return getAvailableOutputStyles({
      plugins: sources.plugins,
      resourceOutputStyles: sources.resourceOutputStyles,
      productOutputStyles: sources.productOutputStyles,
    });
  }

  // 【補足】名前の衝突で隠れた定義も含めた、表示可能なスタイル定義の配列を返す（衝突の説明用）。
  async getAvailableDefinitions(
    sources: OutputStyleSources,
  ): Promise<OutputStyleConfig[]> {
    return getAvailableOutputStyleDefinitions({
      plugins: sources.plugins,
      resourceOutputStyles: sources.resourceOutputStyles,
      productOutputStyles: sources.productOutputStyles,
    });
  }

  private async resolveFromSources(
    loadSources: () => Promise<OutputStyleSources>,
  ): Promise<void> {
    await this.resolve(await loadSources());
  }

  // 【補足】存在しないスタイル名が要求され、default に戻した場合にログを残す。
  private logUnknownFallback(
    name: string | undefined,
    resolved: OutputStyleConfig | null,
  ): void {
    if (name && name !== DEFAULT_OUTPUT_STYLE_NAME && resolved === null) {
      runLogger.log(
        `[output-style] Unknown output style "${name}"; falling back to default.`,
      );
    }
  }

  // 【補足】必要な 3 項目だけを取り出したコピーを作る（外部のオブジェクトへの参照を持ち続けないため）。
  // default スタイルは「追加プロンプトなし」なので undefined として扱う。
  private copyResolvedOutputStyle(
    outputStyle: ResolvedOutputStyle | undefined,
  ): Readonly<ResolvedOutputStyle> | undefined {
    if (!outputStyle || outputStyle.name === DEFAULT_OUTPUT_STYLE_NAME) {
      return undefined;
    }
    return {
      name: outputStyle.name,
      prompt: outputStyle.prompt,
      keepCodingInstructions: outputStyle.keepCodingInstructions,
    };
  }
}
