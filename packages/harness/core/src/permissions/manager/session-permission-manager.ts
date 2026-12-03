/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つの会話セッションにおける権限判定の中心クラス SessionPermissionManager。
// ツール実行前に check(request, context) が呼ばれ、次の流れで allow/deny を返す:
// 1. 管理ポリシーの読み込み完了を待ち、要求モードが禁止されていないか確認（禁止なら即 deny）
// 2. ルール・作業ディレクトリ・確認ハンドラー等の上書き（override）を組み立てる
// 3. ToolCheck（tool-check.ts）を作って実行: チェッカー → モード層 → 必要ならユーザー確認（ask）
// 4. 実行中のチェックは activeChecks に登録し、ルール/モード変更時に notifyChecks() で再チェックさせる
// PermissionManager.createSessionPermissionManager（permission-manager.ts）が生成し、
// core/src/config/config.ts が config.permission として保持する。ツール実行側からは
// config.permission.check(...) の形で使われる。
import {
  SESSION_AUTO_KEY,
  type AutoClassifier,
  type AutoClassifierSession,
} from '../permission-modes/auto/auto-classifier.js';
import { createEmptyToolLookup } from '../permission-modes/auto/classifier.js';
import type { AutoJudgmentSettings } from '../permission-modes/auto/jev-settings.js';
import type { Judge } from '../../judgment/types.js';
import {
  PERMISSION_MODES,
  PermissionModes,
  rulesForToolName,
  type AskHandler,
  type CheckPermissionOptions,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type PermissionRules,
  type PermissionRuleSource,
  type RulesForTool,
  type ToolCheckContext,
  type ToolCheckResult,
} from './decision/index.js';
import type { ConfigSnapshot } from './decision/config-snapshot.js';
import type { ToolPermissionChecker } from './decision/types/tool-check.js';
import type {
  HostToolChecker,
  ToolPermissionResult,
} from '../../tools/tool-checkers/rule-precedence.js';
import type {
  HostAskHandler,
  ToolPermissionReason,
} from '../../tools/tool-checkers/checker-reasons.js';
import { coreEvents } from '../../utils/events.js';
import {
  PermissionModeUnavailableError,
  type PermissionPolicySnapshot,
} from './policy.js';
import {
  getReadProbeChecker,
  withReadProbe,
} from '../../tools/tool-checkers/rule-precedence.js';
import { ACCEPT_EDITS_TOOL_NAMES } from '../../tools/tool-checkers/checker-registry.js';
import type {
  CheckRequest,
  ModeChangeResult,
  ModeListing,
  PermissionContext,
  SessionPermissionOptions,
  Scene,
  AskHandler as ManagerAskHandler,
} from './types.js';
import {
  ToolCheck,
  type CheckerResolution,
  type ToolCheckHost,
} from './tool-check.js';
import type { SessionMcpManager } from '../../mcp/sessionMcpManager/sessionMcpManager.js';
import type { SettingsWriter } from '../settings/permissionsLoader.js';
import type { LazyMcpToolEntry } from '../../mcp/sessionMcpManager/types.js';
import { createNonInteractiveReadChecker } from './probe-checker.js';
import { READ_FILE_TOOL_NAME } from '../../tools/tool-names.js';

export { UnregisteredToolError } from './tool-check.js';

// 【補足】主な状態:
// - permissionMode / rules / additionalDirectories: セッションの現在の設定（setter で変更 → 実行中チェックへ通知）
// - mcpToolCheckers: 直接登録された MCP ツールのチェッカー（MCP ツール一覧の変化に同期）
// - toolCheckVersion: チェッカー表やポリシーが変わるたびに増える番号（スナップショット比較で再チェックを起こす）
// - activeChecks: 確認待ちなど実行中の ToolCheck の集合
// - toolCheckHost: ToolCheck に渡す「ホスト」インターフェース。ToolCheck はこれを通してのみこのクラスにアクセスする
export class SessionPermissionManager {
  private readonly options: SessionPermissionOptions;
  private readonly sceneCheckers: ReadonlyMap<
    Scene,
    ReadonlyMap<string, HostToolChecker>
  >;

  private sessionMcpManager?: SessionMcpManager;
  private readonly mcpToolCheckers = new Map<
    string,
    { entry: LazyMcpToolEntry; checker: HostToolChecker }
  >();
  private unsubscribeMcpTools?: () => void;
  private unsubscribePolicy?: () => void;
  private readonly isMcpToolKnown = (qualifiedName: string): boolean =>
    this.sessionMcpManager?.getLazyDiscoveredMcpToolByQualifiedName(
      qualifiedName,
    ) !== undefined;
  private permissionMode: PermissionMode;
  private rules: PermissionRules;
  private additionalDirectories: string[];
  private readonly toolNameAliases: Record<string, string>;
  private toolCheckVersion = 0;
  private askHandler: AskHandler<ToolPermissionReason> | undefined;
  private readonly activeChecks = new Set<ToolCheck>();
  private readonly toolCheckHost: ToolCheckHost = {
    getSkill: () => this.options.skill,
    getSnapshot: () => this.getSnapshot(),
    getInternalPaths: (cwd) => this.options.getInternalPaths?.(cwd),
    getAskHandler: (override) => this.getAskHandler(override),
    resolveChecker: (request, context) =>
      this.resolveCheckerResolution(request, context),
    getManagedRules: () => this.getManagedRules(),
    effectiveRules: (rules) => this.effectiveRules(rules),
    rulesForTool: (rules, toolName) =>
      rulesForToolName(rules, toolName, this.toolNameAliases),
    isMcpToolKnown: (name) => this.isMcpToolKnown(name),
    getMcpServerPermissionAliases: (name) =>
      this.options.getMcpServerPermissionAliases?.(name) ?? [name],
    getAutoClassifier: (agentId) =>
      this.getAutoClassifier(agentId ?? SESSION_AUTO_KEY),
    hasManagedRules: () => this.getManagedRules() !== undefined,
    resolveModeAsk: (ask, ctx, toolName, input, context) =>
      this.resolveModeAsk(ask, ctx, toolName, input, context),
  };

  private disposed = false;
  private disposal?: Promise<void>;
  readonly autoClassifier: AutoClassifier;
  private readonly autoSessionIds = new Set<string>();
  private autoSessionConfig?: AutoClassifierSession;

  constructor(options: SessionPermissionOptions) {
    this.options = options;
    this.autoClassifier = options.autoClassifier;
    this.sceneCheckers = options.sceneCheckers ?? new Map();
    this.sessionMcpManager = options.sessionMcpManager;
    this.attachMcpToolSync();
    this.unsubscribePolicy = options.managedPolicy.subscribe?.(() => {
      this.toolCheckVersion++;
      this.notifyChecks();
    });
    this.permissionMode = options.initialMode;
    this.rules = options.rules;
    this.additionalDirectories = [...options.directories.additional];
    this.toolNameAliases = { ...(options.toolNameAliases ?? {}) };
    if (options.askHandler) {
      const handler = options.askHandler;
      this.askHandler = (ask) =>
        handler.handleAsk(this.options.getSessionId(), ask);
    }
  }

  getAutoJudgmentSettings(): AutoJudgmentSettings {
    return this.autoClassifier.getJevSettings();
  }

  isAutoModeJevEnabled(): boolean {
    return this.autoClassifier.isJevModeEnabled();
  }

  async getAutoModeJudge(): Promise<Judge | undefined> {
    return this.autoClassifier.getJudge(this.getAutoSessionConfig());
  }

  getSessionId(): string {
    return this.options.getSessionId();
  }

  /** 唯一对外判定入口：请求 + 会话上下文，返回决策。 （外部に公開する唯一の判定入口: リクエストとセッション文脈を受け取り、判定結果を返す） */
  async check(
    request: CheckRequest,
    context?: PermissionContext,
  ): Promise<PermissionDecision<ToolPermissionReason>> {
    if (this.options.managedPolicy.whenReady) {
      await this.options.managedPolicy.whenReady();
    }
    return this.evaluate(request, context);
  }

  /**
   * 受保护搜索结果确认专用：用调用方提供的 checker 走同一 check 流程，
   * 模式仍由会话模式层落定。仅用于需要在判定前重建 checker 的内部读确认。
   *
   * 日本語
   * 保護された検索結果の確認専用: 呼び出し側が渡したチェッカーで同じ check の流れを通り、モードは引き続き
   * セッションのモード層が確定させる。判定前にチェッカーを作り直す必要がある内部読み取りの確認にだけ使う。
   */
  async checkWithChecker(
    request: CheckRequest,
    checker: ToolPermissionChecker<ToolPermissionReason>,
    override?: CheckPermissionOptions<ToolPermissionReason>,
  ): Promise<PermissionDecision<ToolPermissionReason>> {
    if (this.options.managedPolicy.whenReady) {
      await this.options.managedPolicy.whenReady();
    }
    this.assertAlive();
    const mode = override?.permissionMode ?? this.permissionMode;
    const modeRestriction = this.getModeRestriction(mode);
    if (modeRestriction !== undefined) {
      return deniedByMode(request, mode, modeRestriction);
    }
    const handler = override?.askHandler ?? this.askHandler;
    return this.runCheck(
      request,
      undefined,
      { ...override, askHandler: handler },
      false,
      () => ({ checker, applyModeLayer: true }),
    );
  }

  // 【補足】check() の本体。モード制限の確認 → 上書き（override）の組み立て → runCheck の順。
  private async evaluate(
    request: CheckRequest,
    context?: PermissionContext,
  ): Promise<PermissionDecision<ToolPermissionReason>> {
    this.assertAlive();

    const mode = this.effectiveMode(context);
    const modeRestriction = this.getModeRestriction(mode);
    if (modeRestriction !== undefined) {
      return deniedByMode(request, mode, modeRestriction);
    }

    const additionalRules = this.contextAdditionalRules(context);
    // 替换语义的 rules 与后加的 grants/overlay 必须合在一起，否则
    // mergeSnapshot 见到 rules 会丢弃 additionalRules。
    // 置き換えの意味を持つ rules と、後から加える grants/overlay は 1 つにまとめる必要がある。
    // そうしないと mergeSnapshot は rules を見た時点で additionalRules を捨ててしまう。
    const rules =
      context?.rules !== undefined
        ? additionalRules !== undefined
          ? mergeRules(context.rules, additionalRules)
          : context.rules
        : undefined;
    const override: CheckPermissionOptions<ToolPermissionReason> = {
      askHandler: this.buildAskHandler(context),
      preToolUseHookVerdict: request.preToolUseHookVerdict,
      cwd: this.options.getWorkingDir(),
      ...(context?.additionalDirectories
        ? { additionalDirectories: [...context.additionalDirectories] }
        : undefined),
      ...(rules !== undefined ? { rules } : undefined),
      ...(rules === undefined && additionalRules !== undefined
        ? { additionalRules }
        : undefined),
    };
    this.applyResolvedMode(override, context);

    return this.runCheck(request, context, override, true);
  }

  // 【補足】「常に許可」などを設定ファイルに書き込むための SettingsWriter を返す（ask-handler.ts の rememberApproval が使う）。
  getSettingsWriter(): SettingsWriter | undefined {
    const settings = this.options.permissionSettings;
    if (!settings) return undefined;
    return {
      getSettingsForSource: (source) => settings.getSettingsForSource(source),
      mutateSettingsForSource: (source, mutation) =>
        settings.mutateSettingsForSource(source, mutation),
    };
  }

  // 【補足】TypeScript のオーバーロード宣言。引数なしなら全ルール（管理ポリシーを合成済み）、
  // ツール名を渡せばそのツールに関係するルールだけを返す。Java と違い、実装本体は 1 つだけ書く。
  getRules(): PermissionRules;
  getRules(toolName: string): RulesForTool;
  getRules(toolName?: string): PermissionRules | RulesForTool {
    return toolName === undefined
      ? this.effectiveRules()
      : rulesForToolName(this.effectiveRules(), toolName, this.toolNameAliases);
  }

  setRules(rules: PermissionRules, opts?: { merge?: boolean }): void {
    if (this.applyRules(rules, opts)) this.notifyChecks();
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  setPermissionMode(mode: PermissionMode): void {
    if (this.applyPermissionMode(mode)) this.notifyChecks();
  }

  /**
   * 会话配置只在 classify 时交给共享分类器；分类器不持有任何会话对象。
   *
   * 日本語
   * セッション設定は classify のときだけ共有の分類器に渡す。分類器はどのセッションオブジェクトも保持しない。
   * 【補足】`??=` は「未設定（null/undefined）のときだけ代入する」演算子。初回呼び出し時に 1 度だけ作ってキャッシュする。
   */
  getAutoSessionConfig(): AutoClassifierSession {
    return (this.autoSessionConfig ??= {
      getSessionId: () => this.options.getSessionId(),
      judges: this.options.createSessionJudges?.(),
      getMessages: () => this.options.classifierInputs?.getMessages() ?? [],
      getToolLookup: () =>
        this.options.classifierInputs?.getToolLookup() ??
        createEmptyToolLookup(),
      getUserConfig: this.options.autoModeUserConfig,
      getUserInstructions: this.options.autoModeUserInstructions,
    });
  }

  // 【補足】セッションの MCP マネージャーのツール一覧変更イベントを購読し、MCP ツール用チェッカーを同期させる。
  // 以前の購読があれば先に解除する（MCP マネージャーの差し替えに対応）。
  private attachMcpToolSync(): void {
    this.unsubscribeMcpTools?.();
    this.unsubscribeMcpTools = undefined;
    const manager = this.sessionMcpManager;
    if (!manager || !this.options.createMcpToolChecker) return;
    this.unsubscribeMcpTools = manager.onToolListChange(() =>
      this.syncMcpToolCheckers(),
    );
    this.syncMcpToolCheckers();
  }

  // 【補足】現在注入されている MCP ツール一覧と mcpToolCheckers を突き合わせる:
  // 消えたツールのチェッカーは削除、新規/定義が変わったツールはチェッカーを作り直す。
  // 変化があれば toolCheckVersion を上げ、確認待ちのチェックに再チェックを促す。
  private syncMcpToolCheckers(): void {
    const manager = this.sessionMcpManager;
    const create = this.options.createMcpToolChecker;
    if (!manager || !create) return;
    const wanted = new Map(
      manager
        .getInjectedMcpTools()
        .tools.map((entry) => [entry.qualifiedName, entry]),
    );
    let changed = false;
    for (const name of [...this.mcpToolCheckers.keys()]) {
      if (!wanted.has(name)) {
        this.mcpToolCheckers.delete(name);
        changed = true;
      }
    }
    for (const [name, entry] of wanted) {
      const current = this.mcpToolCheckers.get(name);
      if (!current || current.entry.tool !== entry.tool) {
        this.mcpToolCheckers.set(name, { entry, checker: create(entry) });
        changed = true;
      }
    }
    if (changed) {
      this.toolCheckVersion++;
      this.notifyChecks();
    }
  }

  getAdditionalDirectories(): string[] {
    return this.additionalDirectories;
  }

  setAdditionalDirectories(dirs: string[]): void {
    if (dirs === this.additionalDirectories) return;
    this.additionalDirectories = dirs;
    this.notifyChecks();
  }

  addDirectory(dir: string): void {
    if (this.additionalDirectories.includes(dir)) return;
    this.setAdditionalDirectories([...this.additionalDirectories, dir]);
  }

  // 【補足】確認ハンドラーを設定する。関数形式（HostAskHandler）とオブジェクト形式（handleAsk を持つ）の両方を受け付け、
  // 内部では関数形式に統一して保持する。
  setAskHandler(handler: HostAskHandler | ManagerAskHandler | undefined): void {
    if (!handler) {
      this.askHandler = undefined;
      return;
    }
    this.askHandler = (
      typeof handler === 'function'
        ? handler
        : (ask) => handler.handleAsk(this.options.getSessionId(), ask)
    ) as AskHandler<ToolPermissionReason>;
  }

  setSessionMcpManager(manager: SessionMcpManager | undefined): void {
    this.sessionMcpManager = manager;
    this.attachMcpToolSync();
  }

  listModes(): ModeListing[] {
    return PERMISSION_MODES.map((mode) => {
      const reason = this.getModeRestriction(mode);
      return { mode, available: reason === undefined, reason };
    });
  }

  // 【補足】モードが使えない理由を返す（使えれば undefined）。まず管理ポリシー（modes.isAvailable）、
  // 次にセッション設定由来の制限を確認する。
  getModeRestriction(mode: PermissionMode): string | undefined {
    const gate = this.options.modes[mode]?.isAvailable();
    if (gate && !gate.ok) return gate.message ?? gate.reason;
    return this.options.getSessionModeRestriction?.(mode);
  }

  // 【補足】ユーザー操作などによるモード変更。禁止モードなら PermissionModeUnavailableError を投げる。
  // 変更後、coreEvents でモード変更イベントを発行する（UI 表示の更新などに使われる）。
  setMode(next: PermissionMode): ModeChangeResult {
    this.assertAlive();
    this.assertModeAvailable(next);
    const previous = this.permissionMode;
    this.setPermissionMode(next);
    coreEvents.emitPermissionModeChanged(
      this.options.getSessionId(),
      next,
      previous,
    );
    return {
      previous,
      current: next,
      recheckPending: false,
      resolvePending: false,
    };
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.mcpToolCheckers.clear();
    for (const sessionId of this.autoSessionIds) {
      this.autoClassifier.disposeSession(sessionId);
    }
    this.autoSessionIds.clear();
    this.autoSessionConfig = undefined;
    this.unsubscribeMcpTools?.();
    this.unsubscribeMcpTools = undefined;
    this.unsubscribePolicy?.();
    this.unsubscribePolicy = undefined;
    this.askHandler = undefined;
    return (this.disposal = Promise.resolve());
  }

  // 【補足】ToolCheck を 1 つ作って実行する。実行中は activeChecks に入れておき、設定変更を通知できるようにする。
  // allow になっても、その時点のモードが禁止されていれば deny に差し替える（判定中にポリシーが変わった場合の保険）。
  // fallbackUnregistered: true なら、チェッカー未登録のツール（UnregisteredToolError）を例外にせず allow として扱う
  // （tool-check.ts の unregisteredToolDecision）。check() 経由は true、checkWithChecker 経由は false。
  private async runCheck(
    request: PermissionRequest,
    context: PermissionContext | undefined,
    override: CheckPermissionOptions<ToolPermissionReason> | undefined,
    fallbackUnregistered: boolean,
    checkerResolver?: () => CheckerResolution | undefined,
  ): Promise<PermissionDecision<ToolPermissionReason>> {
    const check = new ToolCheck(
      this.toolCheckHost,
      request,
      context,
      override,
      checkerResolver,
    );
    this.activeChecks.add(check);
    try {
      const decision = await check.run(fallbackUnregistered);
      if (decision.kind === 'allow') {
        const mode = override?.permissionMode ?? this.effectiveMode(context);
        const restriction = this.getModeRestriction(mode);
        if (restriction !== undefined) {
          return deniedByMode(
            { ...request, input: decision.input },
            mode,
            restriction,
          );
        }
      }
      return decision;
    } finally {
      this.activeChecks.delete(check);
    }
  }

  private getAskHandler(
    override: CheckPermissionOptions<ToolPermissionReason> | undefined,
  ): AskHandler<ToolPermissionReason> | undefined {
    if (override?.askHandler !== undefined) return override.askHandler;
    return this.askHandler;
  }

  // 【補足】管理ポリシーの deny/ask ルールを、出所を区別しない文字列配列にまとめて返す。どちらもなければ undefined。
  getManagedRules(): PermissionPolicySnapshot['rules'] {
    const rules = this.options.managedPolicy.getRules();
    if (!Object.keys(rules.deny).length && !Object.keys(rules.ask).length) {
      return undefined;
    }
    return {
      deny: Object.values(rules.deny).flatMap((entry) => entry ?? []),
      ask: Object.values(rules.ask).flatMap((entry) => entry ?? []),
    };
  }

  // 【補足】実際に判定に使うルール = 管理ポリシーのルール + セッションのルール。ポリシーが空ならセッションのルールのみ。
  private effectiveRules(local = this.rules): PermissionRules {
    const managed = this.options.managedPolicy.getRules();
    const configured = [managed.allow, managed.deny, managed.ask].some(
      (bucket) =>
        Object.values(bucket).some((rules) => (rules?.length ?? 0) > 0),
    );
    return configured ? mergeRules(managed, local) : local;
  }

  private getSnapshot(): ConfigSnapshot {
    return {
      permissionMode: this.permissionMode,
      rules: this.rules,
      cwd: this.options.getWorkingDir(),
      additionalDirectories: this.additionalDirectories,
      toolCheckVersion: this.toolCheckVersion,
    };
  }

  // 【補足】実行中（確認待ちを含む）のすべてのチェックに「設定が変わった」ことを伝え、必要なら再チェックさせる。
  private notifyChecks(): void {
    for (const check of this.activeChecks) {
      check.onConfigChange(this.toolCheckHost);
    }
  }

  // 【補足】モードを変更する。戻り値は変化があったか。
  // auto に入るとき: 分類器の拒否履歴をリセットし、危険な allow ルール（例: Bash 全許可）を一時的に外す。
  // auto から出るとき: 外していた危険な allow ルールを戻し、終了を伝える添付情報を付ける必要があると記録する。
  private applyPermissionMode(mode: PermissionMode): boolean {
    if (mode === this.permissionMode) return false;
    const sessionId = this.options.getSessionId();
    if (mode === 'auto') {
      this.autoClassifier.clearDenials(sessionId);
      this.autoClassifier.resetDenialTrackers(sessionId);
      this.rules = this.autoClassifier.stripDangerousAllowRules(
        sessionId,
        this.rules,
      );
    } else if (this.permissionMode === 'auto') {
      this.rules = this.autoClassifier.restoreDangerousAllowRules(
        sessionId,
        this.rules,
      );
      this.autoClassifier.setNeedsExitAttachment(sessionId, true);
    }
    this.permissionMode = mode;
    return true;
  }

  private applyRules(
    rules: PermissionRules,
    opts?: { merge?: boolean },
  ): boolean {
    // getRules() includes managed policy for readers. A local write-back
    // must not retain that snapshot after the owning policy changes.
    // getRules() は読み手のために管理ポリシーを含めて返す。ローカルへの書き戻しで、
    // 所有元のポリシーが変わった後もその（古い）スナップショットを保持し続けてはならない。
    // 【補足】つまり、渡された rules から policySettings（管理ポリシー由来）を取り除き、自分が元々持っていた値に戻す。
    let local = rules;
    for (const behavior of ['allow', 'deny', 'ask'] as const) {
      const owned =
        opts?.merge === true ? undefined : this.rules[behavior].policySettings;
      if (rules[behavior].policySettings === owned) continue;
      const { policySettings: _managed, ...writable } = rules[behavior];
      local = {
        ...local,
        [behavior]:
          owned === undefined
            ? writable
            : { ...writable, policySettings: owned },
      };
    }
    rules = local;
    if (opts?.merge === true) {
      this.rules = this.mergeRules(this.rules, rules);
      return true;
    }
    if (rules === this.rules) return false;
    this.rules = rules;
    return true;
  }

  private mergeRules(
    current: PermissionRules,
    incoming: PermissionRules,
  ): PermissionRules {
    return {
      allow: this.mergeBucket(current.allow, incoming.allow),
      deny: this.mergeBucket(current.deny, incoming.deny),
      ask: this.mergeBucket(current.ask, incoming.ask),
    };
  }

  private mergeBucket(
    base: Record<string, string[] | undefined>,
    extra: Record<string, string[] | undefined>,
  ): Record<string, string[] | undefined> {
    const out: Record<string, string[] | undefined> = { ...base };
    for (const source of Object.keys(extra)) {
      const strings = extra[source];
      if (!strings) continue;
      out[source] = [...(base[source] ?? []), ...strings];
    }
    return out;
  }

  /** 工具审批统一进入模式层；内部读探针只做权限预判。 （ツールの承認はすべてモード層を通る。内部読み取りのプローブは権限の事前判定だけを行う） */
  private resolveCheckerResolution(
    request: PermissionRequest,
    context: PermissionContext | undefined,
  ): CheckerResolution | undefined {
    const scene = context?.scene ?? 'main';
    const resolved = this.resolveChecker(scene, request.toolName);
    if (!resolved.checker) return undefined;
    return {
      checker: resolved.checker,
      applyModeLayer: resolved.needsModeLayer,
    };
  }

  // 【補足】場面（scene）とツール名から使うチェッカーを決める。優先順位:
  // 1. main 以外の場面で、その場面用のチェッカーがあればそれ（probe ならモード層なし）
  // 2. 直接登録された MCP ツールのチェッカー
  // 3. 場面のチェッカー / 登録済みチェッカー
  // 4. probe で Read の場合、表が空でも非対話版の Read チェッカー
  // 5. 見つからなければ checker: undefined
  // canonical は管理ルールの照合用に main のチェッカーを指すことがある。
  private resolveChecker(
    scene: Scene,
    toolName: string,
  ): {
    checker?: HostToolChecker;
    needsModeLayer: boolean;
    canonical?: HostToolChecker;
  } {
    const registered = this.options.getChecker(scene, toolName);
    // A fork keeps its own local checker. Only managed content matching may
    // consult the main checker; unknown scenes keep their original fallback.
    // fork は自分専用のローカルなチェッカーを保つ。main のチェッカーを参照してよいのは管理ルールの内容照合だけで、
    // 不明な場面は元のフォールバックを維持する。
    const canonical =
      this.getManagedRules() && scene !== 'main' && scene !== 'probe'
        ? this.options.getChecker('main', toolName)
        : registered;
    const sceneChecker =
      this.sceneCheckers.get(scene)?.get(toolName) ?? registered;
    // probe 只做内部读预判：不套模式层，避免 Auto 分类器在写前预读时参与判定。
    // probe は内部読み取りの事前判定だけ: モード層をかけず、書き込み前のプリリードで Auto 分類器が判定に関わらないようにする。
    if (scene !== 'main' && sceneChecker !== undefined) {
      return {
        checker: sceneChecker,
        needsModeLayer: scene !== 'probe',
        canonical,
      };
    }
    const mcp = this.mcpToolCheckers.get(toolName);
    if (mcp !== undefined) {
      // MCP checker 只做工具级规则与 hook；模式统一由会话模式层落定。
      // MCP チェッカーはツール単位のルールとフックだけを扱う。モードはセッションのモード層がまとめて確定する。
      return { checker: mcp.checker, needsModeLayer: true, canonical };
    }
    if (sceneChecker !== undefined) {
      return { checker: sceneChecker, needsModeLayer: true, canonical };
    }
    // probe 是内部读探针的保留场景：即使宿主表为空，Read 也必须有一个
    // 不弹窗的判定，否则未注册兜底会把 deny/ask 规则整体放行。
    // probe は内部読み取りプローブ用に予約された場面: ホストの表が空でも、Read には確認を出さない判定が必要。
    // そうしないと未登録時のフォールバックが deny/ask ルールをまとめて素通りさせてしまう。
    if (scene === 'probe' && toolName === READ_FILE_TOOL_NAME) {
      const probe = createNonInteractiveReadChecker();
      return {
        checker: withReadProbe(probe, getReadProbeChecker(probe) ?? probe),
        needsModeLayer: false,
        canonical,
      };
    }
    return { checker: undefined, needsModeLayer: true, canonical };
  }

  private resolveModeAsk(
    ask: Extract<ToolCheckResult<ToolPermissionReason>, { kind: 'ask' }>,
    ctx: ToolCheckContext<ToolPermissionReason>,
    toolName: string,
    input: Record<string, unknown>,
    context: PermissionContext | undefined,
  ):
    | ToolCheckResult<ToolPermissionReason>
    | Promise<ToolCheckResult<ToolPermissionReason>> {
    // 托管策略的 ask 各模式都不能放行：Yolo/AcceptEdits/Auto 都把它当
    // unskippable 保持 ask，DontAsk 落成拒绝；这里交给模式定义统一处理。
    // 管理ポリシーの ask はどのモードでも許可できない: Yolo/AcceptEdits/Auto はそれをスキップ不可として ask のまま保ち、
    // DontAsk は拒否にする。ここではモード定義（permission-manager.ts の createPermissionModes）に一括で任せる。
    const definition =
      this.options.modes[ctx.mode] ??
      this.options.modes[PermissionModes.Default];
    if (!definition) return ask;
    return definition.resolve(
      ask as Extract<ToolPermissionResult, { kind: 'ask' }>,
      {
        mode: ctx.mode,
        toolName,
        input,
        agentId: ctx.agentId,
        rules: ctx.rules,
        skillRules: context?.skillRules,
        messages: context?.messages,
        signal: ctx.signal,
        toolCheckContext: ctx,
        coveredByAcceptEdits: ACCEPT_EDITS_TOOL_NAMES.has(toolName),
        autoClassifier: this.getAutoClassifier(ctx.agentId ?? SESSION_AUTO_KEY),
        autoSession: this.getAutoSessionConfig(),
      },
    );
  }

  private buildAskHandler(
    context?: PermissionContext,
  ): CheckPermissionOptions<ToolPermissionReason>['askHandler'] {
    if (context?.canPrompt === false) {
      // 「禁止询问」必须表达成拒绝，而不是 undefined——后者会被当成
      // 「没有意见」并回退到会话 handler。
      // 「確認禁止」は undefined ではなく拒否として表現しなければならない — undefined だと
      // 「意見なし」とみなされ、セッションのハンドラーにフォールバックしてしまう。
      return async () => ({ kind: 'rejected' });
    }
    if (this.askHandler) return this.askHandler;
    const handler = this.options.askHandler;
    if (!handler) return undefined;
    return (ask) => handler.handleAsk(this.options.getSessionId(), ask);
  }

  // 【補足】文脈の additionalRules と、スキルが許可したツールパターン（grants、session 出所の allow として扱う）を合成する。
  private contextAdditionalRules(
    context?: PermissionContext,
  ): PermissionRules | undefined {
    const grants = context?.skillRules?.grants;
    if (!context?.additionalRules && (!grants || grants.length === 0)) {
      return undefined;
    }
    return mergeRules(
      emptyRules(),
      context?.additionalRules,
      grants && grants.length > 0
        ? { allow: { session: [...grants] }, deny: {}, ask: {} }
        : undefined,
    );
  }

  /**
   * 本次判定的最终模式：显式传入即最终模式，缺省跟随会话。
   * 子代理的父/子模式合并（父会话不可降级）由 run-subagent 的声明上下文
   * 先解析后再传入，这里不重复决策。
   *
   * 日本語
   * 今回の判定の最終モード: 明示的に渡されればそれが最終モードで、なければセッションに従う。
   * サブエージェントの親/子モードの合成（親セッションより弱めることはできない）は、run-subagent の宣言文脈で
   * 先に解決してから渡されるので、ここでは重ねて決めない。
   * 【補足】【注意: 実装との差異】この説明は直下の getAutoClassifier ではなく、下の resolveMode / effectiveMode の内容。
   * getAutoClassifier は「このセッション × agentId 用の Auto 分類器ビュー」を返し、後で破棄できるようセッション ID を記録する。
   */
  getAutoClassifier(
    agentId: string,
  ): import('../permission-modes/auto/auto-classifier.js').AutoClassifierView {
    const sessionId = this.options.getSessionId();
    this.autoSessionIds.add(sessionId);
    return this.autoClassifier.getView(sessionId, agentId);
  }

  releaseAutoClassifier(agentId: string): void {
    this.autoClassifier.releaseView(this.options.getSessionId(), agentId);
  }

  resolveMode(mode?: PermissionMode): PermissionMode {
    return mode ?? this.permissionMode;
  }

  private effectiveMode(context?: PermissionContext): PermissionMode {
    return this.resolveMode(context?.mode);
  }

  /** 本次调用声明了模式：把解析结果钉在 override 上，复检沿用同一结论。 （今回の呼び出しがモードを宣言している: 解決結果を override に固定し、再チェックでも同じ結論を使う） */
  // 【補足】Object.defineProperty で permissionMode を「読むたびに計算するゲッター」として定義している。
  // 通常のプロパティ代入ではなくゲッターにすることで、読まれた時点の effectiveMode を返す。
  private applyResolvedMode(
    override: CheckPermissionOptions<ToolPermissionReason>,
    context?: PermissionContext,
  ): void {
    if (context?.mode === undefined) return;
    Object.defineProperty(override, 'permissionMode', {
      enumerable: true,
      configurable: true,
      get: () => this.effectiveMode(context),
    });
  }

  private assertModeAvailable(mode: PermissionMode): void {
    const restriction = this.getModeRestriction(mode);
    if (restriction !== undefined) {
      throw new PermissionModeUnavailableError(restriction);
    }
  }

  private assertAlive(): void {
    if (this.disposed) {
      throw new Error('SessionPermissionManager disposed');
    }
  }
}

function emptyRules(): PermissionRules {
  return { allow: {}, deny: {}, ask: {} };
}

// 【補足】base に複数の overlay を allow/deny/ask × 出所ごとに配列連結して重ねる（`...overlays` は可変長引数、Java の varargs）。
function mergeRules(
  base: PermissionRules,
  ...overlays: Array<PermissionRules | undefined>
): PermissionRules {
  const result: PermissionRules = {
    allow: { ...base.allow },
    deny: { ...base.deny },
    ask: { ...base.ask },
  };
  for (const overlay of overlays) {
    if (!overlay) continue;
    for (const behavior of ['allow', 'deny', 'ask'] as const) {
      for (const [source, values] of Object.entries(overlay[behavior])) {
        const key = source as PermissionRuleSource;
        result[behavior][key] = [
          ...(result[behavior][key] ?? []),
          ...(values ?? []),
        ];
      }
    }
  }
  return result;
}

// 【補足】「モードが使えない」ことによる deny の判定結果を組み立てる。ToolCheck を通さずに即座に返す場合に使う。
function deniedByMode(
  request: PermissionRequest,
  mode: PermissionMode,
  message: string,
): PermissionDecision<ToolPermissionReason> {
  return {
    kind: 'deny',
    decidedBy: 'toolCheck',
    toolName: request.toolName,
    input: request.input,
    toolUseId: request.toolUseId,
    reason: {
      message,
      attribution: { type: 'mode', mode },
    },
    toolCheck: {
      kind: 'deny',
      extra: {
        decisionPoint: 'mode.unavailable.deny',
        denialReason: {
          message,
          attribution: { type: 'mode', mode },
          denialKind: 'permission-rule',
          decisionPoint: 'mode.unavailable.deny',
        },
      },
    },
    history: [],
    stages: [{ stage: 'toolCheck', verdict: 'deny' }],
  };
}
