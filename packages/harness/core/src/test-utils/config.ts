/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PermissionManager, createPermissionModes } from '../permissions/manager/permission-manager.js';
import { createClassifierInputsForConfig } from '../permissions/config-checker-deps.js';
import {
  ACCEPT_EDITS_TOOL_NAMES,
  createToolCheckerMap,
  type ToolCheckerRegistryDeps,
} from '../tools/tool-checkers/checker-registry.js';
import type { HostToolChecker } from '../tools/tool-checkers/rule-precedence.js';
import type { SessionPermissionManager } from '../permissions/manager/session-permission-manager.js';
import {
  PermissionModes,
  type PermissionMode,
  type PermissionRules,
} from '../permissions/manager/decision/index.js';
import type { PermissionOptions } from '../permissions/manager/decision/types/options.js';
import type {
  CheckPermissionOptions,
  PermissionDecision,
  PermissionRequest,
  ToolPermissionChecker,
} from '../permissions/manager/decision/index.js';
import type { PermissionContext } from '../permissions/manager/types.js';
import type {
  HostAskHandler,
  ToolPermissionReason,
} from '../tools/tool-checkers/checker-reasons.js';
import type { PermissionPolicySnapshot } from '../permissions/manager/policy.js';
import type { ManagedPolicy } from '../permissions/manager/types.js';
import { LoadedSettings, type MergedSettings } from '@qwen-code/resource';

import { Config, type ConfigParameters } from '../config/config.js';

// 【補足】このファイルの役割: テスト用の Config（セッション全体の設定・依存の入れ物）と、
// 権限（permission）まわりのテストダブル（代役オブジェクト）をまとめて提供する。
// 主な提供物:
//   - makeFakeConfig(): 既定値入りの本物の Config を作り、テスト用の権限マネージャーを取り付ける（core の多数のテストが使用）
//   - createPermissionManager() / createIsolatedPermissionSession(): ツール権限判定のテスト用セッションを組み立てる
//   - checkWithOverride() など: 本番から削除された内部 API を前提に書かれた古いテストのための互換ヘルパー
// 【補足】本番の権限構成は「グローバルな PermissionManager → セッションごとの SessionPermissionManager」の 2 層で、
// ツールごとのチェッカー（HostToolChecker）が allow / deny / ask を返し、ask は権限モード（default, auto など）で最終判断される。

/** Creates an isolated in-memory settings projection for tests. （テスト用に、他と共有しないメモリ上の設定ビューを作る） */
// 【補足】ファイルを一切読み書きしない LoadedSettings を作る。merge は「user → (信頼済みなら) project → local → flag」の順で
// 後勝ちに重ねる簡易版で、信頼されていないワークスペース（trusted=false）ではプロジェクト設定を無視する本番の考え方を再現している。
// 呼び出すたびに新しいインスタンスを返すため、テスト間で設定が混ざらない（config.test.ts で検証）。
export function createEmptyLoadedSettings(): LoadedSettings {
  const emptyFile = () => ({
    path: '',
    settings: {},
    originalSettings: {},
    readOnly: true,
  });
  return new LoadedSettings(
    {
      merge: (user, project, trusted, local, flag) =>
        ({
          ...user,
          ...(trusted ? project : {}),
          ...(trusted ? local : {}),
          ...flag,
        }) as MergedSettings,
      runtimeValues: (value) => value,
      normalizeOriginal: () => {},
      resolveEnvironment: (value) => value,
      normalizeDisplaySettings: () => {},
      readFile: () => ({ settings: {}, originalSettings: {} }),
    },
    emptyFile(),
    emptyFile(),
    emptyFile(),
    false,
  );
}

/**
 * Default parameters used for {@link FAKE_CONFIG}
 *
 * 日本語
 * {@link FAKE_CONFIG} で使う既定のパラメーター。
 * 【注意: 実装との差異】FAKE_CONFIG という定数はこのファイルに存在せず、実際には makeFakeConfig() の既定値として使われる。
 * 【補足】loadedSettings を getter（get 構文）にしているのは、参照されるたびに新しい空設定を作り、
 * 複数の Config が同じ設定オブジェクトを共有してしまうのを防ぐため。
 * model の 'gemini-9001-super-duper' は実在しないダミー名で、テストが実モデルに依存しないことを示している。
 */
export const DEFAULT_CONFIG_PARAMETERS: ConfigParameters = {
  get loadedSettings() {
    return createEmptyLoadedSettings();
  },
  debugMode: false,
  sessionId: 'test-session-id',
  proxy: undefined,
  model: 'gemini-9001-super-duper',
  targetDir: '/',
  cwd: '/',
};

/**
 * Produces a config.  Default parameters are set to
 * {@link DEFAULT_CONFIG_PARAMETERS}, optionally, fields can be specified to
 * override those defaults.
 *
 * 日本語
 * Config を生成する。既定のパラメーターは {@link DEFAULT_CONFIG_PARAMETERS} で、必要なら一部の項目を指定して上書きできる。
 * 【補足】`{ ...DEFAULT_CONFIG_PARAMETERS, ...config }` で後ろの config が優先される。
 * 生成後に attachTestPermission() でテスト用の権限セッションを取り付けるので、権限チェックを伴う処理もそのまま動く。
 */
export function makeFakeConfig(
  config: Partial<ConfigParameters> = {},
): Config {
  const instance = new Config({ ...DEFAULT_CONFIG_PARAMETERS, ...config });
  attachTestPermission(instance);
  return instance;
}

// 【補足】Config にテスト用の SessionPermissionManager を取り付ける。
//   1. コンストラクタ内で initialize() まで済ませる PermissionManager のサブクラスをその場で定義する。
//   2. ルールは空、初期モードは Config の現在の権限モードでセッション権限を作る。
//   3. setTestSessionPermission() で Config の permission プロパティに差し込む。
export function attachTestPermission(config: Config): void {
  class TestPermissionManager extends PermissionManager {
    constructor() { super(); this.initialize(); }
  }
  setTestSessionPermission(
    config,
    new TestPermissionManager().createSessionPermissionManager({
      getSessionId: () => config.getSessionId(),
      getWorkingDir: () => config.getWorkingDir(),
      flagSettings: { initialMode: config.getPermissionMode(), rules: { allow: {}, deny: {}, ask: {} }, additionalDirectories: [] },
      classifierInputs: createClassifierInputsForConfig(config),
    }),
  );
}

/**
 * 测试专用：安装会话权限对象。生产侧不再有 permission setter——会话权限只由
 * Config 初始化时自建；测试需要预置或替换该对象时统一走这里。
 *
 * 日本語（上の中国語の訳）
 * テスト専用: セッション権限オブジェクトを設置する。本番側にはもう permission の setter は無く、
 * セッション権限は Config の初期化時に Config 自身が作るだけである。テストでこのオブジェクトを
 * 事前に用意したり差し替えたりする必要があるときは、必ずここを通す。
 * 【補足】Object.defineProperty で、本来は書き換えられない（または private な）permission プロパティを
 * 強制的に上書きする。configurable / writable を true にして、後から再度差し替えられるようにしている。
 */
export function setTestSessionPermission(
  config: Config,
  permission: SessionPermissionManager | undefined,
): void {
  Object.defineProperty(config, 'permission', {
    value: permission,
    configurable: true,
    writable: true,
  });
}


/**
 * 测试用模式层：把裸 checker 的 ask 交给会话同一份模式定义落定。
 * 生产不再有 checker 内置模式层，直接 `.check` 的测试用它补齐。
 *
 * 日本語（上の中国語の訳）
 * テスト用のモード層: 素のチェッカーが返した ask を、セッションと同じモード定義に渡して確定させる。
 * 本番ではチェッカーの中にモード層を持たなくなったので、チェッカーの `.check` を直接呼ぶテストはこれで補う。
 * 【補足】permission-mode.ts の checkInPermissionMode() とほぼ同じ役割だが、こちらはツール名から
 * acceptEdits モードの対象か（coveredByAcceptEdits）を自動判定し、組織ポリシーなしのモード定義を使う。
 */
export function withSessionModeForTest(
  checker: HostToolChecker,
  toolName: string,
  options: {
    autoClassifier?: import('../permissions/manager/decision/index.js').AutoClassifierView<ToolPermissionReason>;
  } = {},
): HostToolChecker {
  const modes = createPermissionModes(createTestManagedPolicy());
  const coveredByAcceptEdits = ACCEPT_EDITS_TOOL_NAMES.has(toolName);
  return {
    async check(input, ctx) {
      const result = await checker.check(input, ctx);
      if (result.kind !== 'ask') return result;
      return modes[ctx.mode].resolve(result, {
        mode: ctx.mode,
        toolName,
        input,
        rules: ctx.rules,
        signal: ctx.signal,
        toolCheckContext: ctx,
        coveredByAcceptEdits,
        autoClassifier: options.autoClassifier,
      });
    },
  };
}

// ── Permission test doubles ─────────────────────────────────────────────────
// ── 権限まわりのテストダブル ──

/** 测试专用策略 key；真实 channel 由商业构建侧维护。 */
// （上の中国語の訳）テスト専用のポリシーキー。本物の配信チャネルは商用ビルド側で管理されている。
// 【補足】組織（管理者）ポリシーの読み取り元 PolicySource からこのキーで PermissionPolicySnapshot を取り出す。
export const TEST_POLICY_KEY = 'global_permissions';

// 【補足】組織ポリシーの読み取り口の最小インターフェース。キーを渡すと値（無ければ undefined）を返す。
type PolicySource = {
  getValue<T>(key: string): T | undefined;
};

// 【補足】テスト用の ManagedPolicy（組織から強制される権限ポリシー）を作る。
//   - getRules(): ポリシーの deny / ask ルールを policySettings という出所名で返す（allow は常に空）。
//   - getModeRestriction(mode): ポリシーで無効化されたモードなら、そのメッセージ入りの制限情報を返す。
// source を省略すると「ポリシーなし」と同じ振る舞いになる。毎回 source から読み直すので、
// テスト途中でポリシーを変えれば即座に反映される。
function createTestManagedPolicy(source?: PolicySource): ManagedPolicy {
  return {
    getRules() {
      const policy = source?.getValue<PermissionPolicySnapshot>(TEST_POLICY_KEY);
      return {
        allow: {},
        deny: policy?.rules ? { policySettings: [...policy.rules.deny] } : {},
        ask: policy?.rules ? { policySettings: [...policy.rules.ask] } : {},
      };
    },
    getModeRestriction(mode) {
      const policy = source?.getValue<PermissionPolicySnapshot>(TEST_POLICY_KEY);
      if (!policy?.disabledModes.includes(mode)) return undefined;
      return { message: policy.disabledModeMessages?.[mode] };
    },
    dispose() {},
  };
}

// 【補足】createPermissionManager() の戻り値の型。セッション権限に、元になったグローバルな PermissionManager への参照を足したもの。
export type TestPermissionManager = SessionPermissionManager & {
  readonly permissionManager?: PermissionManager;
};

// 【補足】createPermissionManager() の設定項目。
//   manager … 既存の PermissionManager を使い回す場合に指定（省略時は新規作成して initialize）
//   builtinToolCheckers … 組み込みプラグインなどが提供する追加チェッカー
//   checkerDeps … ツールチェッカー群の生成に必要な依存（必須）
//   askHandler … ask になったときにユーザーの代わりに承認/拒否を返すハンドラー
export interface TestPermissionOptions {
  manager?: PermissionManager;
  builtinToolCheckers?: ReadonlyMap<string, HostToolChecker>;
  cwd: string;
  getWorkingDir?: () => string;
  permissionMode?: PermissionMode;
  rules?: PermissionRules;
  additionalDirectories?: string[];
  checkerDeps: ToolCheckerRegistryDeps;
  askHandler?: HostAskHandler;
  /** 测试用组织策略读取面；真实 QCS 通道只在商业构建侧。 */
  // （上の訳）テスト用の組織ポリシー読み取り口。本物の QCS チャネルは商用ビルド側にしかない。
  organizationPolicy?: PolicySource;
  /** 测试用 Auto 模式落定；替代会话分类器，仅用于验收模式层行为。 */
  // （上の訳）テスト用の Auto モードの最終判定。セッションの分類器（classifier: LLM で安全性を判定する仕組み）の
  // 代わりに使い、モード層の振る舞いを検証するためだけに用いる。
  resolveAuto?: import('../permissions/permission-modes/auto/auto-classifier-view.js').AutoClassifierView['classify'];
}

export function emptyPermissionRules(): PermissionRules {
  return { allow: {}, deny: {}, ask: {} };
}

// 【補足】ツール権限判定のテスト用に、グローバル PermissionManager とセッション権限を一式組み立てる。
// 処理の流れ:
//   1. organizationPolicy がある場合: initialize() を上書きしたサブクラスで、チェッカー登録に加えて
//      テスト用の組織ポリシーとそれに基づくモード定義を差し込む。
//      ない場合: 既存または新規の PermissionManager にチェッカー表を登録する。
//      'main' はメインエージェント用、'probe' は事前確認（プローブ）用のシーン。どちらにも同じ表を入れる。
//   2. resolveAuto があれば、Auto モードの resolve を差し替える。ただし組織ルール（managedRule）や
//      ユーザーとの対話が必要なもの（interaction）は Auto でも自動判定させず ask のまま残す。
//   3. セッション権限を作り、askHandler を設定する。
//   4. check をラップし、チェッカー表に無いツール（UnregisteredToolError）は allow として扱う。
//   5. Object.assign でセッションに permissionManager を生やして返す。
export function createPermissionManager(
  options: TestPermissionOptions,
): TestPermissionManager {
  const source = options.organizationPolicy;
  let global: PermissionManager;
  if (source) {
    const policySource = source;
    class TestManager extends PermissionManager {
      static initialized() {
        const manager = new TestManager();
        manager.initialize();
        return manager;
      }
      override initialize() {
        super.initialize();
        const create = () =>
          createToolCheckerMap(
            options.checkerDeps,
            options.builtinToolCheckers,
          );
        this.registerSceneCheckers('main', create());
        this.registerSceneCheckers('probe', create());
        this.managedPolicy = createTestManagedPolicy(policySource);
        this.modes = createPermissionModes(this.managedPolicy);
      }
    }
    global = TestManager.initialized();
  } else {
    global = options.manager ?? new PermissionManager();
    if (options.manager === undefined) global.initialize();
    const create = () =>
      createToolCheckerMap(
        options.checkerDeps,
        options.builtinToolCheckers,
      );
    global.registerSceneCheckers('main', create());
    global.registerSceneCheckers('probe', create());
  }
  const getWorkingDir = options.getWorkingDir ?? (() => options.cwd);
  if (options.resolveAuto) {
    const resolveAuto = options.resolveAuto;
    const modes = global.getModes();
    modes[PermissionModes.Auto] = {
      ...modes[PermissionModes.Auto],
      resolve: (ask, ctx) => {
        if (
          ask.reason.attribution.type === 'managedRule' ||
          ask.reason.attribution.type === 'interaction'
        ) {
          return ask;
        }
        return resolveAuto(
          {
            toolName: ctx.toolName,
          },
          ctx.input,
          ctx.toolCheckContext!,
          ask,
        );
      },
    };
  }
  const session = global.createSessionPermissionManager({
    getSessionId: () => '',
    getWorkingDir,
    flagSettings: {
      initialMode: options.permissionMode ?? PermissionModes.Default,
      rules: options.rules ?? emptyPermissionRules(),
      additionalDirectories: options.additionalDirectories ?? [],
    },
    skill: options.checkerDeps.skill,
  });
  session.setAskHandler(options.askHandler);

  // 测试装配的旧约定：表里没有的工具默认放行，不让装配遗漏变拒绝。
  // （上の訳）テスト組み立ての古い取り決め: 表に無いツールは既定で許可し、登録漏れが拒否にならないようにする。
  // 【補足】本番では未登録ツールはエラーになるが、テストで関係ないツールのチェッカーまで用意するのは手間なので、
  // 'unregistered_tool_fallback.allow' という判定地点名付きの allow 決定を合成して返す。それ以外の例外は再送出する。
  const innerCheck = session.check.bind(session);
  session.check = async (request, input) => {
    try {
      return await innerCheck(request, input);
    } catch (error) {
      if ((error as Error | undefined)?.name !== 'UnregisteredToolError') {
        throw error;
      }
      return {
        kind: 'allow' as const,
        decidedBy: 'toolCheck' as const,
        toolName: request.toolName,
        input: request.input,
        toolUseId: request.toolUseId,
        toolCheck: {
          kind: 'allow' as const,
          extra: { decisionPoint: 'unregistered_tool_fallback.allow' },
        },
        history: [],
        stages: [{ stage: 'toolCheck' as const, verdict: 'allow' as const }],
      };
    }
  };

  return Object.assign(session, { permissionManager: global });
}

/**
 * 用一张完整 checker 表构造隔离会话：测试与 fork 之外的宿主装配使用。
 * 规则、模式、目录都直接落到会话对象上，不经过全局 checker 发现。
 *
 * 日本語（上の中国語の訳）
 * 完全なチェッカー表 1 枚から、独立したセッションを組み立てる。テストと、fork 以外のホスト側の組み立てで使う。
 * ルール・モード・ディレクトリはすべてセッションオブジェクトに直接設定し、グローバルなチェッカー探索は経由しない。
 * 【補足】createPermissionManager() との違いは、チェッカー表を checkerDeps から生成せず呼び出し側がそのまま渡す点と、
 * 未登録ツールを allow にするフォールバックを入れない点（未登録なら本番同様エラー）。
 */
export function createIsolatedPermissionSession(
  options: PermissionOptions<ToolPermissionReason>,
): SessionPermissionManager {
  const manager = new PermissionManager();
  manager.initialize();
  const checkers = options.toolCheckerMap as unknown as ReadonlyMap<
    string,
    HostToolChecker
  >;
  manager.registerSceneCheckers('main', checkers);
  manager.registerSceneCheckers('probe', checkers);
  const session = manager.createSessionPermissionManager({
    getSessionId: () => '',
    getWorkingDir: () => options.cwd,
    flagSettings: {
      initialMode: options.permissionMode,
      rules: options.rules,
      additionalDirectories: options.additionalDirectories,
    },
    toolNameAliases: options.toolNameAliases,
  });
  session.setAskHandler(options.askHandler);

  return session;
}


// ── Compatibility helpers for tests authored around the removed internals ──
// ── 削除済みの内部 API を前提に書かれたテストのための互換ヘルパー ──

// 【補足】以前の本番 API にあった「1 回の check だけ設定を上書きする」機能をテスト側で再現する。
//   1. override のうち指定された項目（rules, additionalRules, additionalDirectories, permissionMode→mode）だけを
//      PermissionContext に詰める。
//   2. preToolUseHookVerdict（ツール実行前フックの判定結果）があればリクエストに付ける。
//   3. askHandler の上書きが無ければ、そのまま check して終わり。
//   4. ある場合は一時的に askHandler を差し替えて check し、finally で元に戻す。
// _resolver は旧 API との引数互換のために残っているだけで使われない（先頭の _ は「未使用」の慣習）。
export async function checkWithOverride(
  permission: SessionPermissionManager,
  request: PermissionRequest,
  override?: CheckPermissionOptions<ToolPermissionReason>,
  _resolver?: () => ToolPermissionChecker<ToolPermissionReason> | undefined,
): Promise<PermissionDecision<ToolPermissionReason>> {
  const context = {
    ...(override?.rules !== undefined ? { rules: override.rules } : undefined),
    ...(override?.additionalRules !== undefined
      ? { additionalRules: override.additionalRules }
      : undefined),
    ...(override?.additionalDirectories !== undefined
      ? { additionalDirectories: override.additionalDirectories }
      : undefined),
    ...(override?.permissionMode !== undefined
      ? { mode: override.permissionMode }
      : undefined),
  };
  const checkedRequest = override?.preToolUseHookVerdict
    ? { ...request, preToolUseHookVerdict: override.preToolUseHookVerdict }
    : request;
  if (!override?.askHandler) return permission.check(checkedRequest, context);
  // Test-only access avoids adding a production getter for the removed override API.
  // テスト専用のアクセス方法にすることで、削除済みの上書き API のために本番コードへ getter を追加せずに済ませている。
  // 【補足】Reflect.get は private 相当のフィールドも名前で読める（TypeScript の private は型チェック上だけの制限のため）。
  const previousHandler = Reflect.get(permission, 'askHandler') as
    | HostAskHandler
    | undefined;
  // ToolCheck captures the handler synchronously; restore before awaiting approval.
  // ToolCheck はハンドラーを同期的に取り込むので、承認を待つ（await する）前に元へ戻す。
  // 【補足】ここで `return permission.check(...)` は await していないので、Promise を返した直後に finally が走り、
  // 元のハンドラーがすぐ復元される。これにより、承認待ちの間に並行して行われる別の check は元のハンドラーを使う
  // （config.test.ts の 'restores the original handler before another check starts' で検証）。
  permission.setAskHandler(override.askHandler as unknown as HostAskHandler);
  try {
    return permission.check(checkedRequest, context);
  } finally {
    permission.setAskHandler(previousHandler);
  }
}

// 【補足】旧 API の「承認済みの決定を踏まえて再チェックする」関数の互換版。現在は _approved を使わず、
// 単純に同じリクエストを再度 check するだけ。
export function recheckWithApproval(
  permission: SessionPermissionManager,
  request: PermissionRequest,
  _approved: PermissionDecision<ToolPermissionReason>,
  context?: PermissionContext,
): Promise<PermissionDecision<ToolPermissionReason>> {
  return permission.check(
    request,
    context,
  );
}
