/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロセス全体で 1 つの「権限マネージャー」。
// - 各モード（default/acceptEdits/auto/dontAsk/yolo）が ask をどう解決するかの定義（createPermissionModes）
// - ツール名 → 権限チェッカーの表（main/probe 場面ごと）、MCP ツール用チェッカーの動的生成
// - 企業ポリシー（SettingsManagedPolicy）と Auto モード用分類器（AutoClassifier）の保持
// - セッションごとの SessionPermissionManager の生成（createSessionPermissionManager）
// cli/src/framework/*AppFramework.ts で new PermissionManager(settingsService) され、
// core/src/config/config.ts でセッション用マネージャーが作られる。
// 権限判定の全体像: ツール呼び出し → チェッカーが allow/deny/ask → ask ならモードが解決 → まだ ask ならユーザーに確認。
import type { SettingsService } from '@qwen-code/resource';
import {
  PermissionModes,
  composeMcpRuleName,
  type PermissionMode,
} from './decision/index.js';
import type {
  HostToolChecker,
  ToolPermissionResult,
} from '../../tools/tool-checkers/rule-precedence.js';
import {
  isBypassImmune,
  isSafetyObjection,
  stampPoint,
  withHookAsk,
  withToolLevelRules,
} from '../../tools/tool-checkers/rule-precedence.js';
import {
  DONT_ASK_REJECT_MESSAGE,
  isUnskippable,
} from '../../tools/tool-checkers/mode-layer.js';
import type { SessionMcpManager } from '../../mcp/sessionMcpManager/sessionMcpManager.js';
import {
  normalizeMcpSegment,
  parseMcpToolName,
} from '../../mcp/tools/mcp-names.js';
import {
  createMcpToolChecker,
  type McpToolIdentity,
} from '../../tools/tool-checkers/checkers/mcp-checker.js';
import { SettingsManagedPolicy } from './managed-policy.js';
import { toSkillCheckerDeps } from '../config-checker-deps.js';
import {
  createGlobalCheckerMap,
  createGlobalCheckerDeps,
} from './global-checkers.js';
import { SessionPermissionManager } from './session-permission-manager.js';
import { AutoClassifier } from '../permission-modes/auto/auto-classifier.js';
import type { SessionPermissionOptions } from './types.js';
import type {
  Checker,
  FlagSettings,
  ManagedPolicy,
  PermissionModeDefinition,
  Scene,
} from './types.js';
import { qwenInternalPathDeps } from '../../tools/filesystem-permissions/internal-path-deps.js';

// 【補足】PermissionManager を作るための入力（設定サービスとプラグイン提供のチェッカー）。
export interface PermissionManagerInput {
  readonly settings?: SettingsService;
  readonly pluginCheckers?: ReadonlyMap<string, HostToolChecker>;
}

export type PermissionManagerFactory = (
  input: PermissionManagerInput,
) => PermissionManager;

// 【補足】セッション用マネージャーを作るときにホスト（config.ts）が渡す、セッション固有の情報。
export interface SessionPermissionContext {
  /** 会话身份实时读取；resume / 切换会话后自动跟随。 （セッション ID をその都度読む。resume やセッション切り替え後も自動で追従する） */
  readonly getSessionId: () => string;
  /** 会话当前工作目录；每次判定实时读取。 （セッションの現在の作業ディレクトリ。判定のたびに読む） */
  readonly getWorkingDir: () => string;
  readonly getProjectAutoMemoryDir?: () => string | undefined;
  readonly flagSettings: FlagSettings;
  readonly sessionMcpManager?: SessionMcpManager;
  readonly getMcpServerPermissionAliases?: SessionPermissionOptions['getMcpServerPermissionAliases'];
  /** 为直接注册的 MCP 工具构造 checker；会话按 MCP 工具表变化实时同步。 （直接登録された MCP ツール用のチェッカーを作る。セッションは MCP ツール表の変化にリアルタイムで同期する） */
  readonly createMcpToolChecker?: (
    entry: import('../../mcp/sessionMcpManager/types.js').LazyMcpToolEntry,
  ) => HostToolChecker;
  /** 会话的 SkillManager 视图；Skill checker 的会话依赖。 （セッションの SkillManager のビュー。Skill チェッカーのセッション依存） */
  readonly skill?:
    | import('../../skills/skillManager.js').SkillManager
    | import('../../tools/tool-checkers/content-checkers.js').SkillCheckerDeps;
  readonly toolNameAliases?: Record<string, string>;
  /** 会话设置来源的模式限制；全局托管限制由 modes.isAvailable 负责。 （セッション設定由来のモード制限。グローバルな管理制限は modes.isAvailable が担う） */
  // 【補足】【注意: 実装との差異】この JSDoc はモード制限の説明だが、直下のフィールドは permissionSettings（権限設定の読み書き）。
  // 説明に合うのは下の getSessionModeRestriction の方と思われる。
  readonly permissionSettings?: SessionPermissionOptions['permissionSettings'];
  readonly createSessionJudges?: SessionPermissionOptions['createSessionJudges'];
  readonly autoModeUserConfig?: SessionPermissionOptions['autoModeUserConfig'];
  readonly autoModeUserInstructions?: SessionPermissionOptions['autoModeUserInstructions'];

  /** 会话 transcript 与工具表；每次判定随会话配置传给分类器。 （セッションの会話履歴とツール表。判定のたびにセッション設定と共に分類器へ渡す） */
  readonly classifierInputs?: SessionPermissionOptions['classifierInputs'];
  readonly getSessionModeRestriction?: (
    mode: PermissionMode,
  ) => string | undefined;
}

/**
 * 模式只负责把 ask 落定，逐条复刻原 mode layer 的语义：Default 仍为文件
 * 编辑补 AcceptEdits 建议，AcceptEdits 仍拒绝 safety/hook 不适用项，Auto
 * 把分类器交给会话注入的视图。
 *
 * 日本語
 * モードは ask を確定させることだけを担い、旧 mode layer の意味を 1 つずつ再現する: Default は引き続き
 * ファイル編集に AcceptEdits の提案を追加し、AcceptEdits は引き続き安全性/フック由来の対象外の ask を拒否
 * （＝ask のまま）し、Auto は分類器をセッションが注入したビューに任せる。
 *
 * 【補足】各モードの resolve（チェッカーが ask を返したときの扱い）:
 * - Default: ask のまま。ファイル編集なら「このセッションでは編集を自動承認」の提案を追加
 * - AcceptEdits: ファイル編集なら allow。スキップ不可・安全上の異議・フック由来・編集以外は ask のまま
 * - DontAsk: すべて deny（確認を出さない）
 * - Yolo: allow。ただしスキップ不可（ユーザー入力が必要）と bypass 免疫（致命的操作等）は ask のまま
 * - Auto: 分類器で判定。分類器が使えなければ deny
 * stampPoint は判定箇所（decisionPoint）をログ・テレメトリ用に印付けするヘルパー。
 * 最後のループで、すべてのモードの isAvailable を「企業ポリシーで禁止されていないか」を先に見る形に包み直す。
 */
export function createPermissionModes(
  managedPolicy: ManagedPolicy,
): Record<PermissionMode, PermissionModeDefinition> {
  const modes = {
    [PermissionModes.Default]: {
      resolve: (ask, ctx) =>
        ctx.coveredByAcceptEdits === true ||
        ask.extra?.acceptEditsEligible === true
          ? {
              ...ask,
              suggestions: [
                ...(ask.suggestions ?? []),
                {
                  type: 'setMode',
                  destination: 'session',
                  mode: PermissionModes.AcceptEdits,
                },
              ],
            }
          : ask,
      isAvailable: () => ({ ok: true }),
    },
    [PermissionModes.AcceptEdits]: {
      resolve: (ask, ctx) => {
        if (isUnskippable(ask)) {
          return stampPoint(ask, 'mode.needs_user.keep_ask');
        }
        if (isSafetyObjection(ask)) {
          return stampPoint(ask, 'mode.safety_objection.keep_ask');
        }
        if (
          (ctx.coveredByAcceptEdits !== true &&
            ask.extra?.acceptEditsEligible !== true) ||
          ask.reason.attribution.type === 'hook'
        ) {
          return stampPoint(ask, 'mode.accept_edits.ineligible.keep_ask');
        }
        return {
          kind: 'allow',
          extra: {
            ...ask.extra,
            decisionPoint: 'mode.accept_edits.allow',
          },
        };
      },
      isAvailable: () => ({ ok: true }),
    },
    [PermissionModes.DontAsk]: {
      resolve: (ask, _ctx) => {
        const decisionPoint = 'mode.dont_ask.deny';
        return {
          kind: 'deny',
          extra: {
            ...ask.extra,
            decisionPoint,
            denialReason: {
              message: DONT_ASK_REJECT_MESSAGE,
              attribution: {
                type: 'mode',
                mode: PermissionModes.DontAsk,
              },
              denialKind: 'permission-rule',
              decisionPoint,
            },
          },
        };
      },
      isAvailable: () => ({ ok: true }),
    },
    [PermissionModes.Yolo]: {
      resolve: (ask) => {
        if (isUnskippable(ask)) {
          return stampPoint(ask, 'mode.needs_user.keep_ask');
        }
        if (isBypassImmune(ask)) {
          return stampPoint(ask, 'mode.bypass_immune.keep_ask');
        }
        return {
          kind: 'allow',
          extra: { ...ask.extra, decisionPoint: 'mode.yolo.allow' },
        };
      },
      isAvailable: () => ({ ok: true }),
    },
    [PermissionModes.Auto]: {
      resolve: async (ask, ctx) => {
        if (isUnskippable(ask)) {
          return stampPoint(ask, 'mode.needs_user.keep_ask');
        }
        const autoClassifier = ctx.autoClassifier;
        if (!autoClassifier || !ctx.toolCheckContext) {
          const decisionPoint = 'mode.auto_unavailable.deny';
          return {
            kind: 'deny',
            extra: {
              ...ask.extra,
              decisionPoint,
              denialReason: {
                message:
                  'Auto mode has no classifier available, so this action cannot be approved without prompting.',
                attribution: {
                  type: 'mode',
                  mode: PermissionModes.Auto,
                },
                denialKind: 'permission-rule',
                decisionPoint,
              },
            },
          };
        }
        return autoClassifier.classify(
          {
            toolName: ctx.toolName,
          },
          ctx.input,
          ctx.toolCheckContext,
          ask,
          ctx.messages,
          ctx.autoSession,
        ) as Promise<ToolPermissionResult>;
      },
      isAvailable: () => ({ ok: true }),
    },
  } as Record<PermissionMode, PermissionModeDefinition>;
  // 【補足】各モードの isAvailable を包み直し、管理ポリシーで禁止されていれば ok:false を返すようにする。
  for (const mode of Object.keys(modes) as PermissionMode[]) {
    const definition = modes[mode];
    modes[mode] = {
      ...definition,
      isAvailable: () => {
        const restriction = managedPolicy.getModeRestriction(mode);
        return restriction
          ? {
              ok: false,
              reason: 'enterprise_policy',
              message:
                restriction.message ??
                `Permission mode "${mode}" is disabled by global policy.`,
            }
          : definition.isAvailable();
      },
    };
  }
  return modes;
}

// 【補足】フィールドの `!`（definite assignment assertion）は「コンストラクタでは代入しないが、
// initialize() で必ず代入する」ことをコンパイラに伝える記法。initialize 前に使うと assertInitialized が例外を投げる。
// protected にしているのは、商用版がサブクラスで initialize() を上書きして差し替えるため。
export class PermissionManager {
  protected readonly internalPathDeps = qwenInternalPathDeps;
  protected readonly settings?: SettingsService;
  protected checkerMap!: Map<Scene, Map<string, Checker>>;
  protected modes!: Record<PermissionMode, PermissionModeDefinition>;
  protected managedPolicy!: ManagedPolicy;
  protected autoClassifier!: AutoClassifier;

  protected readonly pluginCheckers: ReadonlyMap<string, HostToolChecker>;
  private readonly dynamicCheckers = new Map<string, Checker>();
  private readonly sceneCheckerMap = new Map<
    Scene,
    Map<string, HostToolChecker>
  >();

  constructor(
    settings?: SettingsService,
    pluginCheckers: ReadonlyMap<string, HostToolChecker> = new Map(),
  ) {
    this.settings = settings;
    this.pluginCheckers = pluginCheckers;
  }

  /**
   * 所有产品可替换的成员都在这里落定：托管策略、checker 表、模式与分类器。
   * 商业版整体覆写本方法，而不是覆写各自的工厂方法。
   *
   * 日本語
   * 製品ごとに差し替え可能なメンバーはすべてここで確定する: 管理ポリシー、チェッカー表、モードと分類器。
   * 商用版は個々のファクトリメソッドではなく、このメソッド全体を上書きする。
   */
  initialize(): void {
    this.managedPolicy = new SettingsManagedPolicy(this.settings);
    this.checkerMap = new Map([
      [
        'main',
        createGlobalCheckerMap(
          'main',
          createGlobalCheckerDeps(this.internalPathDeps),
          this.pluginCheckers,
        ),
      ],
      [
        'probe',
        createGlobalCheckerMap(
          'probe',
          createGlobalCheckerDeps(this.internalPathDeps),
          this.pluginCheckers,
        ),
      ],
    ]);
    this.modes = createPermissionModes(this.managedPolicy);
    this.autoClassifier = new AutoClassifier();
  }

  // 【補足】場面とツール名に対応するチェッカーを返す。表になければ MCP ツールとして動的に作ってみる。
  getChecker(
    scene: Scene,
    toolName: string,
    _mcp?: SessionMcpManager,
  ): Checker | undefined {
    return (
      this.checkerMap.get(scene)?.get(toolName) ??
      this.createDynamicChecker(scene, toolName)
    );
  }

  // 【補足】表にないツール名が 'mcp__server__tool' 形式なら、MCP 用チェッカー
  // （ツール単位ルール + フックによる ask を重ねたもの）を作ってキャッシュする。MCP 名でなければ undefined。
  protected createDynamicChecker(
    scene: Scene,
    toolName: string,
  ): Checker | undefined {
    const cached = this.dynamicCheckers.get(toolName);
    if (cached) return cached;

    const parsed = parseMcpToolName(toolName);
    if (!parsed.serverName || !parsed.toolName) return undefined;
    const identity: McpToolIdentity = {
      serverName: parsed.serverName,
      toolName: parsed.toolName,
    };
    const qualified = composeMcpRuleName(
      normalizeMcpSegment(identity.serverName),
      normalizeMcpSegment(identity.toolName),
    );
    const checker = withHookAsk(
      withToolLevelRules(qualified, createMcpToolChecker(identity)),
    );
    this.dynamicCheckers.set(toolName, checker);
    return checker;
  }

  /** 插件在会话创建前注册的 checker 追加进全局表。 （プラグインがセッション作成前に登録したチェッカーを、グローバルな表に追加する） */
  registerChecker(toolName: string, checker: Checker): void {
    this.assertInitialized();
    for (const scene of this.checkerMap.values()) {
      scene.set(toolName, checker);
    }
  }

  getModes(): Record<PermissionMode, PermissionModeDefinition> {
    this.assertInitialized();
    return this.modes;
  }

  getManagedPolicy(): ManagedPolicy {
    this.assertInitialized();
    return this.managedPolicy;
  }

  getAutoClassifier(): AutoClassifier {
    this.assertInitialized();
    return this.autoClassifier;
  }

  /** 托管策略内容变化；由策略对象自己的更新通道驱动。 （管理ポリシー内容の変化を購読する。ポリシーオブジェクト自身の更新通知で駆動される） */
  subscribePolicyChanges(listener: () => void): () => void {
    return this.managedPolicy?.subscribe?.(listener) ?? (() => {});
  }

  /** 为 fork/隔离场景维护一张完整 checker 表；会话只读同一份。 （fork/隔離された場面用に完全なチェッカー表を管理する。セッションは同じものを読むだけ） */
  registerSceneCheckers(
    scene: Scene,
    checkers: ReadonlyMap<string, HostToolChecker>,
  ): void {
    this.sceneCheckerMap.set(scene, new Map(checkers));
  }

  unregisterSceneCheckers(scene: Scene): void {
    this.sceneCheckerMap.delete(scene);
  }

  // 【補足】セッション用の SessionPermissionManager を作る。プロセス共通の部品（分類器・ポリシー・モード・
  // チェッカー表）と、ホストから渡されたセッション固有の情報（input）を SessionPermissionOptions に詰める。
  // getInternalPaths: プロジェクトの自動メモリディレクトリがあれば、内部パス（特別扱いされるパス）に加える。
  createSessionPermissionManager(
    input: SessionPermissionContext,
  ): SessionPermissionManager {
    this.assertInitialized();

    return new SessionPermissionManager({
      autoClassifier: this.autoClassifier,
      managedPolicy: this.managedPolicy,
      getSessionId: input.getSessionId,
      getWorkingDir: input.getWorkingDir,
      getInternalPaths: (cwd) => {
        const projectMemoryDir = input.getProjectAutoMemoryDir?.();
        if (!projectMemoryDir) return undefined;
        const paths = this.internalPathDeps.resolve({ cwd });
        return {
          ...paths,
          autoMemoryDirs: [...(paths.autoMemoryDirs ?? []), projectMemoryDir],
        };
      },
      rules: input.flagSettings.rules,
      modes: this.modes,
      getChecker: (scene, toolName) =>
        this.getChecker(scene, toolName, input.sessionMcpManager),
      sceneCheckers: this.sceneCheckerMap,
      sessionMcpManager: input.sessionMcpManager,
      getMcpServerPermissionAliases: input.getMcpServerPermissionAliases,
      createMcpToolChecker: input.createMcpToolChecker,
      initialMode: input.flagSettings.initialMode,
      directories: {
        additional: input.flagSettings.additionalDirectories,
      },
      classifierInputs: input.classifierInputs,
      skill:
        input.skill === undefined ? undefined : toSkillCheckerDeps(input.skill),
      toolNameAliases: input.toolNameAliases,
      permissionSettings: input.permissionSettings,
      createSessionJudges: input.createSessionJudges,
      autoModeUserConfig: input.autoModeUserConfig,
      autoModeUserInstructions: input.autoModeUserInstructions,
      getSessionModeRestriction: input.getSessionModeRestriction,
    });
  }

  dispose(): void {
    this.dynamicCheckers.clear();
    this.managedPolicy?.dispose();
    void this.autoClassifier?.dispose();
  }

  private assertInitialized(): void {
    if (!this.modes) {
      throw new Error('PermissionManager not initialized');
    }
  }
}
