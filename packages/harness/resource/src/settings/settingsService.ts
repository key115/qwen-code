/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイル（settings.json）を読み込み、検証・マージして
// LoadedSettings（解析済み設定）を返す SettingsService クラスを定義する。
// - 読み込む層は 4 つ: user（~/.qwen/settings.json）、project（<project>/.qwen/settings.json）、
//   local（<project>/.qwen/settings.local.json）、flag（起動引数で渡された設定）。
// - マージ順は「スキーマ既定値 < user < 信頼済み project < 信頼済み local < flag」。
//   未信頼（untrusted）のプロジェクトでは project/local を無視する（悪意あるリポジトリ対策）。
// - 主な呼び出し元: packages/harness/cli/src/config/createCliSettingsService.ts（CLI 用に生成・初期化）、
//   packages/harness/core/src/config/config.ts（Config が保持）。
// - 関連: settingsFileSource.ts（ファイル読み込み・監視・キャッシュ）、loadedSettings.ts（結果と書き込み）、
//   settingsValidation.ts（検証・旧形式の正規化）、settingsEnvironment.ts（環境変数展開と .env 読み込み）。
// 詳しい仕様は同じディレクトリの AGENTS.md（中国語）にまとまっている。

import { existsSync, readFileSync } from 'node:fs';
// Resource cannot depend on Core; CLI supplies its effective homeDir explicitly.
// Resource は Core に依存できないため、CLI が実際に使う homeDir を明示的に渡す。
// eslint-disable-next-line no-restricted-imports
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { LoadedSettings, type LoadedSettingsFile } from './loadedSettings.js';
import {
  createSettingsSchema,
  createSettingsSchemaDefinitions,
  type Settings,
  type MergedSettings,
  type SettingsSchema,
  type SettingsSchemaDefaults,
  type SettingsSchemaReferences,
  type SettingsSchemaType,
} from './settingsSchema.js';
import {
  SettingsSourceStore,
  type SettingsFileSource,
  type SettingsFileChangeEvent,
  type UserSettingsSource,
} from './settingsFileSource.js';
import stripJsonComments from 'strip-json-comments';
import { isSettingsObject, mergeDefinedSettings } from './mergeSettings.js';
import type {
  ResolveSettingsOptions,
  SettingsFile,
  SettingsValues,
  SettingsError,
  SettingsSource,
  SettingsDefinition,
  InitializeSettingsOptions,
  SettingsRuntimeContext,
} from './settingsTypes.js';

import {
  normalizeLegacySettingsShape,
  skipInvalidMcpServerConfigs,
  sanitizeRecoverableSettingsValidationIssues,
} from './settingsValidation.js';
import {
  resolveEnvVarsInObject,
  loadSettingsEnvironment,
} from './settingsEnvironment.js';
import { isProjectTrusted, isSameSettingsDirectory } from './projectTrust.js';

// 【補足】1 つの設定ファイルを読んだ結果。file は内容（パス・値・元の値など）、
// errors は読み込み・検証で見つかった警告の一覧。例外ではなく警告として集めることで、
// 1 ファイルが壊れていても他の層の設定で起動を続けられる。
interface ReadResult {
  file: SettingsFile;
  errors: SettingsError[];
}
// 【補足】「ファイルが無い / 読まない層」を表す空の結果を作る。
function empty(path: string): ReadResult {
  return { file: { path, settings: {}, originalSettings: {} }, errors: [] };
}
// 【補足】設定ファイルを読み、JSONC（コメント付き JSON）として解析する。
// 1. source（共有のファイル読み込み元。キャッシュ付き）があればそれを使い、無ければ直接 readFileSync する。
// 2. 先頭の BOM（﻿）を除去し、strip-json-comments でコメントを除いてから JSON.parse する。
// 3. 結果がオブジェクトでなければエラー扱い。
// 4. ファイルが存在しない（ENOENT）場合は空設定として静かに扱い、それ以外の失敗は
//    loadRejected=true と警告を記録する（例外は投げない）。
function readSettings(path: string, source?: SettingsFileSource): ReadResult {
  const result = empty(path);
  try {
    const rawJson = source ? source.read() : readFileSync(path, 'utf8');
    if (rawJson === undefined) return result;
    const text = rawJson.replace(/^\uFEFF/, '');
    const value: unknown = JSON.parse(stripJsonComments(text));
    if (!isSettingsObject(value))
      throw new Error('Settings must be a JSON object.');
    result.file.settings = value;
    result.file.rawJson = rawJson;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      result.file.loadRejected = true;
      result.errors.push({
        path,
        severity: 'warning',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
// 【補足】パス比較用のキー。Windows はファイルシステムが大文字小文字を区別しないため小文字化する。
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

// 【補足】既定値オブジェクトごとにスキーマを 1 回だけ作るためのキャッシュ。
// WeakMap は Java の WeakHashMap に近く、キー（defaults）が参照されなくなれば GC で消える。
// 巨大なスキーマを呼び出しのたびに作り直すコストを避ける。
const defaultSchemas = new WeakMap<SettingsSchemaDefaults, SettingsSchemaType>();
const defaultReferences = new WeakMap<
  SettingsSchemaDefaults,
  SettingsSchemaReferences
>();

/** Scoped settings reader; product rules are shared schema data, not a loader. */
// スコープ別の設定を読む。製品の規則は共有スキーマデータとして受け取り、ローダーを共有する必要はない。
// 【補足】典型的な使い方（createCliSettingsService.ts）:
//   1. new SettingsService() で生成
//   2. configureDefaults() でスキーマ（既定値）と検証器（zod）、各種コールバックを登録
//   3. initialize() でユーザー設定ファイルの場所を固定
//   4. resolve({ projectPath, ... }) で各層を読み、マージ済みの LoadedSettings を得る
//   5. 終了時に dispose()/requestDispose() でファイル監視などを片付ける
export class SettingsService {
  /** Share the base schema across callers that use the same defaults object. */
  // 同じ既定値オブジェクトを使う呼び出し元は、基礎となるスキーマを共有する。
  static getDefaultSchema(defaults: SettingsSchemaDefaults): SettingsSchemaType {
    let schema = defaultSchemas.get(defaults);
    if (!schema) {
      schema = createSettingsSchema(defaults);
      defaultSchemas.set(defaults, schema);
    }
    return schema;
  }

  /** Product extension point used when configuring a service without rules. */
  // 規則のないサービスを設定する際に製品が利用できる拡張箇所。
  getSchema(defaults: SettingsSchemaDefaults): SettingsSchema {
    return SettingsService.getDefaultSchema(defaults);
  }

  /** Reference definitions and field validators for the product schema. */
  // 製品スキーマの参照定義とフィールド検証器。
  getSchemaReferences(
    defaults: SettingsSchemaDefaults,
  ): SettingsSchemaReferences {
    return SettingsService.getDefaultSchemaReferences(defaults);
  }

  // 【補足】JSON スキーマの共有定義（MCPServerConfig、HookDefinitionArray など `$ref` の参照先）を
  // 既定値ごとにキャッシュして返す。CLI の settingsSchema.ts（SETTINGS_SCHEMA_REFERENCES）や
  // 検証器生成（settings-validation.ts）が使う。
  static getDefaultSchemaReferences(
    defaults: SettingsSchemaDefaults,
  ): SettingsSchemaReferences {
    let references = defaultReferences.get(defaults);
    if (!references) {
      references = {
        definitions: createSettingsSchemaDefinitions(defaults.getCliName),
      };
      defaultReferences.set(defaults, references);
    }
    return references;
  }

  // 【補足】TypeScript の「パラメータプロパティ」構文。引数に private を付けると、
  // Java でフィールド宣言＋コンストラクタ内代入を書くのと同じ意味になる。
  // - definition: スキーマと検証器（省略時は configureDefaults() で後から補う）
  // - context: headless 判定・環境変数・HOME・各種コールバックなど実行時の文脈
  constructor(
    private definition?: SettingsDefinition,
    private context: SettingsRuntimeContext = {},
  ) {}

  // 【補足】store は設定ファイルの読み込み元（キャッシュ・監視付き）を一元管理する。
  // user は initialize() で固定したユーザー設定の読み込み元。
  // initialized/disposed はライフサイクル状態、projectConfigDirName はプロジェクト設定の
  // ディレクトリ名（既定 .qwen）、policySettingsPath は組織ポリシーファイルの場所。
  private readonly store = new SettingsSourceStore();
  private user?: UserSettingsSource;
  private initialized = false;
  private disposed = false;
  private projectConfigDirName = '.qwen';
  private policySettingsPath?: string;

  get isInitialized(): boolean {
    this.assertAvailable();
    return this.initialized;
  }

  /** Bind a process user file independently of parsed-settings initialization. */
  // 解析済み設定の初期化とは別に、プロセスのユーザー設定ファイルを関連付ける。
  getUserSettingsSource(filePath: string): UserSettingsSource {
    this.assertAvailable();
    return this.store.getUser(filePath);
  }

  /** Bind on first use; an already fixed, different user root is incompatible. */
  // 初回使用時に関連付ける。すでに別のユーザールートが確定している場合は互換性がない。
  getCompatibleUserSettingsSource(
    filePath: string,
  ): UserSettingsSource | undefined {
    this.assertAvailable();
    return this.store.peekUser()
      ? this.store.tryGetUser(filePath)
      : this.store.getUser(filePath);
  }

  /** Never bind a root. An optional path additionally requires an exact match. */
  // ルートを新たに関連付けることはない。任意のパスを指定した場合は完全一致も必要。
  peekUserSettingsSource(filePath?: string): UserSettingsSource | undefined {
    this.assertAvailable();
    return filePath === undefined
      ? this.store.peekUser()
      : this.store.tryGetUser(filePath);
  }

  /** Reuse a project/local pair by file paths, never by session policy. */
  // プロジェクト層とローカル層の組を、セッションの方針に依存せずファイルパスで再利用する。
  getProjectSettingsSources(
    projectPath: string,
    localPath: string,
  ): { project: SettingsFileSource; local: SettingsFileSource } {
    this.assertAvailable();
    return this.store.getProject(projectPath, localPath);
  }

  // 【補足】以下 3 つは内部の store への委譲（store 自体は外に公開しない）。
  // watchFiles: 指定ファイルの変更を監視し、解除関数を返す（Promise で返るのは監視開始が非同期のため）。
  // takeWatchUnavailableWarning: 監視が使えなかった警告を一度だけ取り出す。
  // invalidateAll: キャッシュ済みの内容をすべて破棄し、次回読み込みで読み直させる。
  watchFiles(
    paths: readonly string[],
    listener: (event: SettingsFileChangeEvent) => void,
  ): Promise<() => void> {
    this.assertAvailable();
    return this.store.watchFiles(paths, listener);
  }

  takeWatchUnavailableWarning(): boolean {
    return this.store.takeWatchUnavailableWarning();
  }

  invalidateAll(): void {
    this.store.invalidateAll();
  }

  /** Fill missing product rules independently of directory initialization.
   * Existing host rules win, and repeated calls cannot replace adopted rules.
   */
  // ディレクトリの初期化とは独立に、未設定の製品規則を補う。
  // ホストがすでに設定した規則を優先する。繰り返し呼び出しても、採用済みの規則を置き換えない。
  configureDefaults(
    rules:
      | SettingsDefinition
      | {
          defaults: SettingsSchemaDefaults;
          createValidation: (
            schema: SettingsSchema,
            references: SettingsSchemaReferences,
          ) => SettingsDefinition['validation'];
        },
    context: SettingsRuntimeContext,
  ): void {
    this.assertAvailable();
    // 【補足】rules は 2 種類の形を受け付けるユニオン型。
    // - 完成済みの SettingsDefinition（schema と validation を持つ）
    // - defaults と検証器を作る関数 createValidation の組（ここでスキーマを生成して検証器を作る）
    // `'schema' in rules` は TypeScript の型ガードで、どちらの形かを実行時に判定し型を絞り込む。
    if (!this.definition) {
      if ('schema' in rules) {
        this.definition = rules;
      } else {
        const schema = this.getSchema(rules.defaults);
        this.definition = {
          schema,
          validation: rules.createValidation(
            schema,
            this.getSchemaReferences(rules.defaults),
          ),
        };
      }
    }
    // 【補足】スプレッド構文のマージは後に書いた方が勝つ。既存の this.context を後ろに置くことで、
    // コンストラクタで渡された値を優先し、引数 context は未設定の項目だけを補う。
    this.context = { ...context, ...this.context };
  }

  /** The rules actually used for validation and merge, including explicit rules. */
  // 明示的に指定したものを含む、検証とマージに実際に使う規則。
  getDefinition(): Readonly<SettingsDefinition> | undefined {
    return this.definition;
  }

  /** Prime the shared user source; repeated initialization never rereads it. */
  // 共有するユーザー設定の読み込み元を事前に準備する。初期化を繰り返しても読み直さない。
  initialize(options: InitializeSettingsOptions): void {
    this.assertAvailable();
    const settingsPath = options.userSettingsPath
      ? resolve(options.userSettingsPath)
      : join(resolve(options.userConfigDir), 'settings.json');
    const projectConfigDirName = options.projectConfigDirName ?? '.qwen';
    const policySettingsPath = options.policySettingsPath
      ? resolve(options.policySettingsPath)
      : undefined;
    // 【補足】2 回目以降の initialize() は、同じディレクトリなら何もせず終わる（冪等）。
    // 違うディレクトリを指定された場合は、既に読み込んだ設定と食い違うため例外にする。
    if (this.initialized) {
      if (
        pathKey(this.user!.path) !== pathKey(settingsPath) ||
        this.projectConfigDirName !== projectConfigDirName ||
        this.policySettingsPath !== policySettingsPath
      ) {
        throw new Error(
          'Settings directories are already fixed for this service',
        );
      }
      return;
    }
    const user = this.getUserSettingsSource(settingsPath);
    // Keep startup tolerant of unreadable files; resolve reports read warnings.
    // 読めないファイルがあっても起動を続け、resolve で読み込み警告を報告する。
    try {
      user.read();
    } catch {
      // A failed read is not cached by the source and can recover on resolve.
      // 読み込み失敗はキャッシュしないため、resolve の時点で再度読み込んで回復できる。
    }
    this.projectConfigDirName = projectConfigDirName;
    this.policySettingsPath = policySettingsPath;
    this.user = user;
    this.initialized = true;
  }

  /**
   * 企业托管策略的只读投影。策略文件与普通设置文件形状不同，不参与 merge；
   * 读取失败按“无策略”处理，坏文件不会放宽限制（由调用方保留 last-known）。
   *
   * 日本語
   * 企業が管理配布するポリシー（managed policy）を読み取り専用で取り出す。ポリシーファイルは
   * 通常の設定ファイルと形が異なるため、マージには参加しない。読み込みに失敗した場合は
   * 「ポリシーなし」として undefined を返すが、壊れたファイルで制限が緩むことはない
   * （呼び出し側が最後に正常に読めた内容 last-known を保持し続けるため）。
   * 【補足】呼び出し元は packages/harness/core/src/permissions/manager/managed-policy.ts。
   * キャッシュせず毎回ファイルを読み直すので、ポリシー更新が即座に反映される。
   */
  getPolicySettings(): { path: string; value: Record<string, unknown> } | undefined {
    this.assertAvailable();
    if (!this.policySettingsPath) return undefined;
    const result = readSettings(this.policySettingsPath);
    if (result.file.loadRejected || !result.file.rawJson) return undefined;
    return {
      path: this.policySettingsPath,
      value: result.file.settings as Record<string, unknown>,
    };
  }

  // 【補足】設定値の中の環境変数参照（例: "$API_KEY" や "${API_KEY}"）を実際の値に展開する。
  // hooks 配下はフック実行時に展開するため、ここではプレースホルダーのまま残す（rootSkipKeys）。
  // customEnv が指定されていれば process.env の代わりにそれを使う（セッションごとに独立した環境用）。
  private resolveEnvironment(values: SettingsValues): SettingsValues {
    return resolveEnvVarsInObject(values, {
      rootSkipKeys: new Set(['hooks']),
      customEnv: this.context.environment as Record<string, string> | undefined,
    });
  }

  // 【補足】起動を止めるべき致命的エラーを作る。ホスト（CLI）が専用のエラー型を
  // 作る関数 createFatalError を渡していればそれを使い、無ければ通常の Error を返す。
  private fatalError(message: string): Error {
    return this.context.createFatalError?.(message) ?? new Error(message);
  }

  // 【補足】1 層分の設定をスキーマで検証する。手順:
  // 1. 旧形式の設定を新形式へ正規化し、正規化後の値を originalSettings として複製保存する
  //    （structuredClone はディープコピー。後で書き戻す際の比較元になる）。
  // 2. 規則（definition）が未設定なら検証せず終わる。
  // 3. 不正な MCP サーバー設定は個別に取り除き、回復可能な検証エラーは該当フィールドを捨てて警告にする。
  // 4. それでも検証に失敗した場合:
  //    - fatal=true（flag 層）なら例外を投げて起動を止める
  //    - それ以外は警告を記録し、preserveValidValues=false なら層全体を空にして読み込みを拒否する
  //      （書き込み後の再計算では true にして、変更した有効な値を残す）
  private validateFile(layer: ReadResult, fatal = false, preserveValidValues = false): void {
    normalizeLegacySettingsShape(layer.file.settings);
    layer.file.originalSettings = structuredClone(layer.file.settings);
    if (!this.definition) return;
    const schema = this.definition.validation;
    const issues = skipInvalidMcpServerConfigs(layer.file.settings, schema);
    const { ignoredIssues, validationResult } =
      sanitizeRecoverableSettingsValidationIssues(layer.file.settings, schema);
    for (const issue of [...issues, ...ignoredIssues])
      layer.errors.push({
        path: layer.file.path,
        message: issue.reason,
        severity: 'warning',
      });
    if (!validationResult.success) {
      if (fatal)
        throw this.fatalError(
          `Invalid settings in ${layer.file.path}: ${validationResult.error.message}`,
        );
      layer.errors.push({
        path: layer.file.path,
        message: validationResult.error.message,
        severity: 'warning',
      });
      if (!preserveValidValues) {
        layer.file.loadRejected = true;
        layer.file.settings = {};
      }
    }
  }

  // 【補足】このクラスの中心となるメソッド。各層の設定を読み、検証・マージして LoadedSettings を返す。
  // 処理の流れ:
  //   1. 読む層（sources、既定は user/project/local）と各ファイルのパスを決める
  //   2. プロジェクトが HOME と同じなら project/local を読まない（skipProject）
  //   3. user/project/local/flag の各層を読み込む（flag の読み込み失敗は致命的エラー）
  //   4. 各層を検証し、環境変数参照を展開する
  //   5. user 設定からプロジェクトの信頼（trust）を判定する（プロジェクト自身は自分を信頼させられない）
  //   6. スキーマのマージ規則で各層をマージする（未信頼なら project/local は空扱い）
  //   7. .env ファイルを読み込む（信頼済みプロジェクトの .env とユーザーの .env）
  //   8. 書き込み・再読み込み用のコールバックを渡して LoadedSettings を生成する
  // 呼び出し元: createCliSettingsService.ts の resolveCommandSettings() など。
  resolve(options: ResolveSettingsOptions): LoadedSettings {
    this.assertAvailable();
    if (!this.initialized || !this.user)
      throw new Error('SettingsService is not initialized');
    const sources = new Set<SettingsSource>(
      options.sources ?? ['user', 'project', 'local'],
    );
    const projectSettingsPath = resolve(
      options.projectPath,
      join(this.projectConfigDirName, 'settings.json'),
    );
    const localSettingsPath = resolve(
      options.projectPath,
      join(this.projectConfigDirName, 'settings.local.json'),
    );
    // HOME is not a project, even when the user config directory is overridden.
    // ユーザー設定ディレクトリを変更していても、HOME はプロジェクトとして扱わない。
    const skipProject =
      pathKey(projectSettingsPath) === pathKey(this.user.path) ||
      isSameSettingsDirectory(
        options.projectPath,
        this.context.homeDir ?? homedir(),
      );
    const user = sources.has('user')
      ? readSettings(this.user.path, this.user)
      : empty(this.user.path);
    const projectSources =
      !skipProject && (sources.has('project') || sources.has('local'))
        ? this.getProjectSettingsSources(projectSettingsPath, localSettingsPath)
        : undefined;
    const readProject = (source: SettingsFileSource): ReadResult => {
      // resolve promises fresh project/local contents even without a watcher.
      // 監視がない場合も、resolve は project/local 層の最新の内容を返す。
      if (this.context.refreshProjectSources !== false) source.invalidate();
      return readSettings(source.path, source);
    };
    const project =
      sources.has('project') && projectSources
        ? readProject(projectSources.project)
        : empty(projectSettingsPath);
    const local =
      sources.has('local') && projectSources
        ? readProject(projectSources.local)
        : empty(localSettingsPath);
    // 【補足】読み込み対象から外した層や HOME 保護でスキップした層は readOnly にする。
    // readOnly の層への変更はメモリ上だけで、ディスクには書き込まれない。
    user.file.readOnly = !sources.has('user');
    project.file.readOnly = skipProject || !sources.has('project');
    local.file.readOnly = skipProject || !sources.has('local');
    // 【補足】flag 層（起動引数などで明示指定された設定）。flagSettings は
    // 文字列ならファイルパス（projectPath 基準の相対パス可）、オブジェクトなら設定そのもの。
    // ユーザーが明示的に指定したものなので、ファイルが無い・読めない場合は警告でなく致命的エラーにする。
    const flagPath =
      typeof options.flagSettings === 'string'
        ? options.flagSettings
        : undefined;
    const flagResult =
      flagPath !== undefined
        ? readSettings(resolve(options.projectPath, flagPath))
        : empty('<flag>');
    if (flagPath !== undefined && !existsSync(flagResult.file.path))
      throw this.fatalError(`Settings file not found: ${flagResult.file.path}`);
    if (flagResult.errors.length)
      throw this.fatalError(
        flagResult.errors
          .map((error) => `${error.path}: ${error.message}`)
          .join('\n'),
      );
    const flag = flagResult.file;
    flag.readOnly = true;
    if (
      options.flagSettings !== undefined &&
      typeof options.flagSettings !== 'string'
    ) {
      if (!isSettingsObject(options.flagSettings))
        throw new Error('flagSettings must be a JSON object.');
      flag.settings = structuredClone(options.flagSettings);
    }
    // 【補足】規則（definition）がまだ無い状態で resolve した場合、後で規則が揃ったときに
    // 同じ条件で解決し直せるよう、引数を複製して保存しておく（LoadedSettings の最後の引数に渡す）。
    const pendingRulesOptions = this.definition
      ? undefined
      : {
          ...options,
          projectPath: resolve(options.projectPath),
          sources: [...sources],
          flagSettings: structuredClone(options.flagSettings),
        };
    // 【補足】flag 層だけは fatal=true（検証に失敗したら起動を止める）。
    for (const layer of [user, project, local, flagResult]) {
      this.validateFile(layer, layer === flagResult);
      layer.file.settings = this.resolveEnvironment(layer.file.settings);
    }
    this.context.normalizeDisplaySettings?.(user.file.settings as Settings);
    this.context.normalizeDisplaySettings?.(project.file.settings as Settings);
    // 【補足】headless（非対話モード）の判定。優先順位は
    // 引数 options.headless → context.headless（値または関数）→ 標準入出力が TTY でなければ headless。
    // `??` は左辺が null/undefined のときだけ右辺を使う演算子（false は採用される点が || と違う）。
    const headless =
      options.headless ??
      (typeof this.context.headless === 'function'
        ? this.context.headless()
        : this.context.headless) ??
      (!process.stdin.isTTY || !process.stdout.isTTY);
    // 【補足】プロジェクトを信頼するかの判定。user 設定（既定値とマージ済み）だけを根拠にする。
    // project 設定を判定に使わないのは、リポジトリが自分自身を「信頼済み」と宣言できないようにするため。
    // ホストが resolveTrust を渡していればそれを、無ければ projectTrust.ts の isProjectTrusted を使う。
    // 書き込み後の再判定でも使うので関数として保持する。
    const resolveTrust = (user: Settings): boolean => {
      const effectiveUser = mergeDefinedSettings(
        this.definition,
        user as SettingsValues,
      );
      return (
        this.context.resolveTrust?.(
          effectiveUser as Settings,
          options.projectPath,
          headless,
        ) ?? isProjectTrusted(effectiveUser, options.projectPath, headless)
      );
    };
    const isTrusted = resolveTrust(user.file.settings as Settings);
    // 【補足】マージ関数。ホスト独自の mergeSettings があればそれを使い、無ければ
    // スキーマの mergeStrategy に従う mergeDefinedSettings で「既定値 < user < project < local < flag」の順に重ねる。
    // 未信頼（trusted=false）の場合は project/local を {} に置き換えて無視する。
    const merge =
      this.context.mergeSettings ??
      ((user, project, trusted, local, flag) =>
        mergeDefinedSettings(
          this.definition,
          user as SettingsValues,
          trusted ? (project as SettingsValues) : {},
          trusted ? (local as SettingsValues) : {},
          flag as SettingsValues,
        ) as unknown as MergedSettings);
    const merged = merge(
      user.file.settings as Settings,
      project.file.settings as Settings,
      isTrusted,
      local.file.settings as Settings,
      flag.settings as Settings,
    );
    // 【補足】.env ファイルの読み込み。ホスト独自の loadEnvironment があればそれに任せる。
    // 無い場合は context.environment（環境変数を書き込む先のオブジェクト）が渡されたときだけ、
    // 信頼済みプロジェクトの <project>/.qwen/.env と、ユーザー設定ディレクトリの .env を読み込む。
    // 未信頼プロジェクトの .env は読まない（API キーの差し替えなどを防ぐため）。
    if (this.context.loadEnvironment) {
      this.context.loadEnvironment(
        merged,
        options.projectPath,
        options.headless === true ? isTrusted : undefined,
      );
    } else if (this.context.environment) {
      loadSettingsEnvironment(
        !skipProject &&
          isTrusted &&
          (sources.has('project') || sources.has('local'))
          ? join(dirname(projectSettingsPath), '.env')
          : undefined,
        join(dirname(this.user.path), '.env'),
        this.context.environment,
      );
    }
    // 【補足】HOME をプロジェクトとして扱わなかった場合、project/local のパスを空にして
    // 「この層に対応するファイルは無い」ことを LoadedSettings 側に伝える。
    if (skipProject) {
      project.file.path = '';
      local.file.path = '';
    }
    // Keep the logical source for inline overrides so their warnings can be
    // matched to the flag layer, including after a session updates it.
    // インライン指定の上書きでは論理上の読み込み元を維持し、セッションで
    // 後から更新した場合にも警告をフラグ層と対応付けられるようにする。
    if (options.flagSettings === undefined) flag.path = '';
    // 【補足】LoadedSettings に渡す第 1 引数は、書き込み後の再計算・reload・イベント通知のための
    // コールバック群。LoadedSettings はファイル読み込みや検証の規則を自分で持たず、
    // ここで渡した関数（readFile、runtimeValues など）を通して SettingsService の規則を再利用する。
    // 2 番目以降の引数は、各層のファイル・信頼判定結果・警告一覧・ファイル読み込み元・マージ結果など。
    const settings = new LoadedSettings(
      {
        merge,
        hideUntrustedProject: this.context.hideUntrustedProject ?? false,
        ...(this.context.recomputeTrust !== false ? { resolveTrust } : {}),
        runtimeValues: (original) => {
          const layer: ReadResult = {
            file: {
              path: '',
              settings: structuredClone(original) as SettingsValues,
              originalSettings: {},
            },
            errors: [],
          };
          // A committed mutation must retain its valid touched values even if
          // unrelated disk fields exceed the recovery limit, as legacy writes did.
          // 無関係なディスク上のフィールドが回復上限を超えていても、
          // 確定した書き込みで変更した有効な値は、従来の書き込みと同様に維持する。
          this.validateFile(layer, false, true);
          for (const error of layer.errors) this.context.onWarning?.(error.message);
          return this.resolveEnvironment(layer.file.settings) as Settings;
        },
        normalizeOriginal: normalizeLegacySettingsShape,
        resolveEnvironment: (values) =>
          this.resolveEnvironment(values as SettingsValues) as Settings,
        normalizeDisplaySettings:
          this.context.normalizeDisplaySettings ?? (() => {}),
        readFile: (path, errors, source) => {
          const layer = readSettings(path, source);
          this.validateFile(layer);
          errors.push(...layer.errors);
          return layer.file as LoadedSettingsFile;
        },
        onChanged: this.context.onSettingsChanged,
        onPersisted: this.context.onSettingsPersisted,
        onReload: () => this.invalidateAll(),
        onWriteError: this.context.onWriteError,
        onWarning: this.context.onWarning,
        onError: this.context.onError,
        onInfrastructureError: this.context.onInfrastructureError,
      },
      user.file as LoadedSettingsFile,
      project.file as LoadedSettingsFile,
      local.file as LoadedSettingsFile,
      isTrusted,
      [
        ...user.errors,
        ...project.errors,
        ...local.errors,
        ...flagResult.errors,
      ],
      flag as LoadedSettingsFile,
      user.file.loadRejected === true,
      { user: sources.has('user') ? this.user : undefined, ...projectSources },
      this,
      merged,
      pendingRulesOptions && (() => this.resolve(pendingRulesOptions)),
    );
    this.context.onResolved?.(settings);
    return settings;
  }

  /** Reject new access while allowing active watch subscriptions to detach. */
  // 新たなアクセスを拒否する一方、進行中の監視の購読は解除できるようにする。
  requestDispose(): Promise<void> | undefined {
    this.disposed = true;
    this.user = undefined;
    return this.store.requestDispose();
  }

  // 【補足】requestDispose との違い: dispose は監視の購読が残っていても store を直ちに閉じる。
  // requestDispose は購読がすべて解除されるまで store の後片付けを遅らせる。
  dispose(): Promise<void> {
    this.disposed = true;
    this.user = undefined;
    return this.store.dispose();
  }

  // 【補足】破棄済みのサービスを使おうとしたら例外にする。公開メソッドの冒頭で呼ばれる。
  private assertAvailable(): void {
    if (this.disposed) throw new Error('SettingsService is disposed');
  }
}
