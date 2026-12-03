/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ../index.ts の createDaemonWorkspaceService（`qwen serve` デーモンの
// ワークスペース操作ファサード）の単体テスト。HTTP 層は介さず、依存オブジェクト
// DaemonWorkspaceServiceDeps（../types.ts）をモックで組み立ててサービスを直接呼ぶ。
// 本番では packages/cli/src/serve/run-qwen-serve.ts がワークスペースランタイムごとに依存を組み立てて
// このファクトリを呼び、routes/*.ts の各ルートが生成されたサービスを使う。
// 検証範囲（describe 単位）:
// - 音声設定・権限ルール・フック承認・フォルダー信頼（trust）の読み書き
// - MCP / スキル / プロバイダー / 環境 / プリフライトの各ステータス照会と、ACP 子プロセス
//   （エージェント本体を動かす子プロセス）が無いとき・失敗したときのフォールバック、スキル状態のキャッシュ
// - ツール/スキルの有効化切り替え、MCP 再起動、設定リロード、ACP 子プロセスの事前起動（preheat）、
//   QWEN.md の作成（initWorkspace）
// HTTP ルートとの配線は同ディレクトリの integration.test.ts が担当する。

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs, writeFileSync } from 'node:fs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';
import { atomicWriteFileSync as realAtomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import * as path from 'node:path';
import * as os from 'node:os';

// Mock @qwen-code/qwen-code-core to avoid the undici dependency chain.
// This is required so @qwen-code/acp-bridge/status can load (it imports
// SkillError from core).
//
// 日本語
// undici（HTTP クライアント）への依存の連鎖を避けるため @qwen-code/qwen-code-core をモックする。
// これは @qwen-code/acp-bridge/status を読み込めるようにするために必要
// （同モジュールが core から SkillError を import しているため）。
//
// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ、どの import より先に適用される。
// ここでは core パッケージのルートを、サービスが使う最小限のクラス・定数・関数だけを持つ
// 偽物に置き換える。clampReasoningEffort だけは importOriginal で本物を取り出して使う。
// atomicWriteFileSync は既定で何もしない vi.fn() で、実ファイルを書くテストでは
// 下の withIsolatedWorkspace が一時的に本物の実装へ差し替える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  class SkillError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  class FatalConfigError extends Error {}
  const noopLogger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  class Storage {
    constructor(private readonly workspace: string) {}

    static getGlobalQwenDir() {
      return process.env['QWEN_HOME'] ?? '/tmp/.qwen';
    }

    static getGlobalSettingsPath() {
      return `${Storage.getGlobalQwenDir()}/settings.json`;
    }

    getWorkspaceSettingsPath() {
      return `${this.workspace}/.qwen/settings.json`;
    }
  }

  class ModelsConfig {
    getAllConfiguredModels() {
      return [];
    }
  }

  return {
    SkillError,
    FatalConfigError,
    ApprovalMode: {
      DEFAULT: 'default',
      AUTO_EDIT: 'autoEdit',
      YOLO: 'yolo',
    },
    OutputFormat: {
      TEXT: 'text',
      JSON: 'json',
      STREAM_JSON: 'stream-json',
    },
    REASONING_EFFORT_TIERS: ['low', 'medium', 'high', 'xhigh', 'max'],
    getGptReasoningCapabilities: vi.fn(() => undefined),
    clampReasoningEffort: (
      await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
    ).clampReasoningEffort,
    DEFAULT_STOP_HOOK_BLOCK_CAP: 5,
    DEFAULT_MAX_SUBAGENT_DEPTH: 5,
    DEFAULT_TOOL_OUTPUT_BATCH_BUDGET: 100_000,
    DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD: 100_000,
    DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES: 2000,
    DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: 100_000,
    DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH: 1024 * 1024,
    SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT: 100 * 1024 * 1024,
    GOAL_MAX_TURNS_CAP: 10_000,
    GOAL_MAX_ACTIVE_MINUTES_CAP: 10_080,
    DEFAULT_WEB_SEARCH_TIMEOUT_MS: 120_000,
    MAX_WEB_SEARCH_TIMEOUT_MS: 600_000,
    DEFAULT_WEB_SEARCH_MAX_PER_SESSION: 200,
    MAX_WEB_SEARCH_MAX_PER_SESSION: 10_000,
    DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES: ['.agentignore', '.aiignore'],
    QWEN_DIR: '.qwen',
    Storage,
    ModelsConfig,
    atomicWriteFileSync: vi.fn(),
    createDebugLogger: () => noopLogger,
    getErrorMessage: (error: unknown) =>
      error instanceof Error ? error.message : String(error),
    ideContextStore: {
      get: () => undefined,
      getWorkspaceTrust: () => undefined,
      getWorkspaceTrustScope: () => undefined,
    },
    isWithinRoot: (location: string, root: string) =>
      location === root || location.startsWith(`${root}/`),
    stripRuntimeSnapshotPrefix: (value: string) => value,
  };
});

// 【補足】vi.hoisted() で作った値は vi.mock のファクトリ（巻き上げ後に実行される）から参照できる。
// サービスが標準エラーへ出す警告ログ（部分保存エラー、preheat 失敗など）をこのモックで捕捉して検証する。
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
  writeStderrLineSafe: mockWriteStderrLine,
}));

// 【補足】テスト対象はモック適用後に動的 import（トップレベル await）で読み込む。
// ESM ではモジュールのトップレベルで await が使える（Java には無い仕組み）。
const { createDaemonWorkspaceService } = await import('../index.js');
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  BridgeChannelClosedError,
  type ServeWorkspaceSkillsStatus,
} from '@qwen-code/acp-bridge/status';
import {
  resetHomeEnvBootstrapForTesting,
  SettingScope,
  SETTINGS_DIRECTORY_NAME,
} from '../../../config/settings.js';
import {
  onTrustedFoldersChanged,
  resetTrustedFoldersForTesting,
  TRUSTED_FOLDERS_FILENAME,
  TrustLevel,
} from '../../../config/trustedFolders.js';
import {
  evaluateDaemonWorkspaceTrust,
  readDaemonTrustPolicySnapshot,
} from '../../../config/daemon-trust-policy.js';
import { WorkspaceVoiceError } from '../../../services/voice-service.js';
import {
  WorkspacePermissionRulesSessionRequiredError,
  WorkspaceSettingsPartialPersistError,
  WorkspaceTrustGrantIneffectiveError,
} from '../types.js';
import type {
  DaemonWorkspaceServiceDeps,
  InvokeWorkspaceCommandFn,
  QueryWorkspaceStatusFn,
  WorkspaceRequestContext,
  WorkspaceSkillToggleActivation,
} from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// （日本語: ヘルパー関数）

// 【補足】サービスの依存（DaemonWorkspaceServiceDeps）の既定モックを作る。
// - boundWorkspace: デーモンが束縛されたワークスペース（既定 '/workspace'、実在しなくてよい）
// - queryWorkspaceStatus: ACP 子プロセスへステータスを問い合わせる関数。既定実装は
//   「チャネルがアイドル（子プロセス無し）」を模して、第 2 引数の idle() プレースホルダーを返す。
// - invokeWorkspaceCommand: ACP 子プロセスへ制御コマンドを送る関数
// - publishWorkspaceEvent: SSE 等でクライアントへ配信されるワークスペースイベントの発行関数
// 各テストは overrides で必要な依存だけ差し替える。
function makeDeps(
  overrides: Partial<DaemonWorkspaceServiceDeps> = {},
): DaemonWorkspaceServiceDeps {
  return {
    boundWorkspace: '/workspace',
    isWorkspaceTrusted: () => true,
    contextFilename: 'QWEN.md',
    persistDisabledTools: vi.fn().mockResolvedValue(undefined),
    persistDisabledSkills: vi.fn().mockResolvedValue({
      changed: true,
      disabled: [],
    }),
    persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
      outcomes: [],
      settingsChanges: [],
    }),
    queryWorkspaceStatus: vi
      .fn()
      .mockImplementation((_method: string, idle: () => unknown) =>
        Promise.resolve(idle()),
      ),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({
      serverName: 'test',
      restarted: true,
      durationMs: 42,
    }),
    publishWorkspaceEvent: vi.fn(),
    ...overrides,
  };
}

// 【補足】各メソッドの第 1 引数となるリクエストコンテキスト。originatorClientId は
// 発行イベントの originatorClientId に引き継がれるので、イベント検証で 'client-1' が期待値になる。
function makeCtx(
  overrides: Partial<WorkspaceRequestContext> = {},
): WorkspaceRequestContext {
  return {
    route: 'TEST /test',
    workspaceCwd: '/workspace',
    originatorClientId: 'client-1',
    ...overrides,
  };
}

// 【補足】スキル有効/無効の切り替え時に発行される settings_changed イベントの期待値を組み立てる。
// mutation.id は毎回生成される一意 ID なので expect.any(String) で型だけ照合する。
// activation は実行中セッションへの反映状況（applied / partial / deferred 等）を表す。
function skillToggleSettingsChanged(args: {
  key: 'skills.disabled' | 'skills.enabled';
  value: unknown;
  skills: Array<{ name: string; enabled: boolean }>;
  activation: WorkspaceSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
  originatorClientId?: string;
}) {
  return {
    type: 'settings_changed',
    data: {
      key: args.key,
      value: args.value,
      scope: 'workspace',
      mutation: {
        id: expect.any(String),
        kind: 'skill_toggle',
        skills: args.skills,
        activation: args.activation,
        sessionsRefreshed: args.sessionsRefreshed,
        sessionsFailed: args.sessionsFailed,
      },
    },
    originatorClientId: args.originatorClientId ?? 'client-1',
  };
}

async function withIsolatedQwenHome<T>(fn: () => Promise<T>): Promise<T> {
  return withIsolatedWorkspace(() => fn());
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

// 【補足】一時ディレクトリに偽のホーム（QWEN_HOME）とワークスペースを作り、fn を実行してから後始末する。
// 手順: 1) mkdtemp で一時ディレクトリ作成 2) QWEN_HOME と信頼フォルダーファイルのパスを環境変数で差し替え
// 3) settings / trustedFolders のモジュール内キャッシュをリセット 4) atomicWriteFileSync を本物に戻す
// 5) finally で一時ディレクトリ削除・環境変数とキャッシュを元に戻す。
// 実ユーザーの ~/.qwen を汚さず、テスト間で状態が漏れないようにするため。
async function withIsolatedWorkspace<T>(
  fn: (paths: { home: string; workspace: string }) => Promise<T>,
): Promise<T> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'facade-ws-'));
  const home = path.join(scratch, 'home');
  const workspace = path.join(scratch, 'workspace');
  const originalQwenHome = process.env['QWEN_HOME'];
  const originalTrustedFoldersPath =
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  process.env['QWEN_HOME'] = home;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
    home,
    TRUSTED_FOLDERS_FILENAME,
  );
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
  try {
    vi.mocked(atomicWriteFileSync).mockImplementation(realAtomicWriteFileSync);
    return await fn({ home, workspace });
  } finally {
    vi.mocked(atomicWriteFileSync).mockReset();
    await fs.rm(scratch, { recursive: true, force: true });
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    if (originalTrustedFoldersPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
        originalTrustedFoldersPath;
    }
    resetHomeEnvBootstrapForTesting();
    resetTrustedFoldersForTesting();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// （日本語: テスト本体）

// 【補足】外部から resolve/reject できる Promise を作る（いわゆる Deferred）。非同期処理を
// 「途中で止めた状態」を作り、並行呼び出しや途中での無効化などのタイミングを検証するのに使う。
// `let resolve!:` の `!` は確定代入アサーション（Promise コンストラクタ内で必ず代入されるとコンパイラに伝える）。
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('createDaemonWorkspaceService', () => {
  // 【補足】stderr ログのモックはファイル全体で共有されるので、各テスト前に呼び出し履歴を消す。
  beforeEach(() => {
    mockWriteStderrLine.mockClear();
  });

  // 【補足】音声入力設定（general.voice.*）の保存。index.ts の setWorkspaceVoiceSettings が対象。
  // 一括保存（persistSettings）と 1 件ずつ保存（persistSetting）の 2 経路、検証エラー、
  // 途中失敗時に「書けた分だけ通知する」部分保存の扱いを検証する。
  describe('workspace voice', () => {
    // 【補足】保存関数（persistSettings / persistSetting）がどちらも注入されていない場合、
    // 汎用 Error ではなく HTTP 501 / not_implemented を持つ WorkspaceVoiceError を投げること。
    // ルート側はこの status/code をそのまま HTTP 応答に使う。
    it('reports missing voice settings persistence as a structured voice error', async () => {
      const svc = createDaemonWorkspaceService(makeDeps());

      let caught: unknown;
      try {
        await svc.setWorkspaceVoiceSettings(makeCtx(), { enabled: false });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(WorkspaceVoiceError);
      expect(caught).toMatchObject({
        name: 'WorkspaceVoiceError',
        status: 501,
        code: 'not_implemented',
      });
    });

    // 【補足】一括保存経路: 3 つのキーが既定の User スコープで 1 回の persistSettings にまとめて渡り、
    // キーごとに settings_changed イベントが 3 回発行（発信元クライアント ID 付き）されること。
    // persistSettings の第 3 引数（世代チェック関数）は makeDeps で assertGenerationOpen 未指定のため undefined。
    it('persists voice settings through batch persistence and publishes events', async () => {
      await withIsolatedQwenHome(async () => {
        const persistSettings = vi.fn(async () => {});
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps({ persistSettings, publishWorkspaceEvent }),
        );

        const result = await svc.setWorkspaceVoiceSettings(
          makeCtx({ originatorClientId: 'voice-client' }),
          { enabled: false, mode: 'tap', language: 'english' },
        );

        expect(persistSettings).toHaveBeenCalledWith(
          '/workspace',
          [
            {
              scope: SettingScope.User,
              key: 'general.voice.mode',
              value: 'tap',
            },
            {
              scope: SettingScope.User,
              key: 'general.voice.language',
              value: 'english',
            },
            {
              scope: SettingScope.User,
              key: 'general.voice.enabled',
              value: false,
            },
          ],
          undefined,
        );
        expect(publishWorkspaceEvent).toHaveBeenCalledTimes(3);
        expect(publishWorkspaceEvent).toHaveBeenCalledWith({
          type: 'settings_changed',
          data: {
            key: 'general.voice.enabled',
            value: false,
            scope: 'user',
          },
          originatorClientId: 'voice-client',
        });
        expect(result.v).toBe(1);
      });
    });

    // 【補足】依存 voiceSettingsScope が Workspace に指定された構成では、すべての書き込みが
    // User ではなく Workspace スコープ（.qwen/settings.json）へ強制されること。
    it('forces qualified ACP Voice writes into the workspace scope', async () => {
      await withIsolatedQwenHome(async () => {
        const persistSettings = vi.fn(async () => {});
        const svc = createDaemonWorkspaceService(
          makeDeps({
            persistSettings,
            voiceSettingsScope: SettingScope.Workspace,
            voiceEnv: {},
          }),
        );

        await svc.setWorkspaceVoiceSettings(makeCtx(), {
          enabled: false,
          mode: 'tap',
          language: 'english',
        });

        expect(persistSettings).toHaveBeenCalledWith(
          '/workspace',
          [
            {
              scope: SettingScope.Workspace,
              key: 'general.voice.mode',
              value: 'tap',
            },
            {
              scope: SettingScope.Workspace,
              key: 'general.voice.language',
              value: 'english',
            },
            {
              scope: SettingScope.Workspace,
              key: 'general.voice.enabled',
              value: false,
            },
          ],
          undefined,
        );
      });
    });

    // 【補足】未設定の音声モデル指定（unknown_voice_model）や空の更新（invalid_voice_update）は
    // 保存前の検証で弾かれ、ファイル書き込みもイベント発行も起きないこと。
    it('rejects invalid voice settings before persisting', async () => {
      await withIsolatedQwenHome(async () => {
        const persistSettings = vi.fn(async () => {});
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps({ persistSettings, publishWorkspaceEvent }),
        );

        await expect(
          svc.setWorkspaceVoiceSettings(makeCtx(), {
            voiceModel: 'not-configured',
          }),
        ).rejects.toMatchObject({ code: 'unknown_voice_model' });
        await expect(
          svc.setWorkspaceVoiceSettings(makeCtx(), {}),
        ).rejects.toMatchObject({ code: 'invalid_voice_update' });

        expect(persistSettings).not.toHaveBeenCalled();
        expect(publishWorkspaceEvent).not.toHaveBeenCalled();
      });
    });

    // 【補足】1 件ずつ保存する経路（persistSetting のみ注入）で 2 件目（language）が失敗した場合:
    // 1 件目（mode）は既にディスクに書かれているので、その分だけイベントを発行し、
    // committedWrites と cause を持つ WorkspaceSettingsPartialPersistError を投げ、stderr にも記録すること。
    // クライアント側の表示とディスクの状態がずれないようにするための挙動。
    it('publishes committed fallback voice writes when a later write fails', async () => {
      await withIsolatedQwenHome(async () => {
        const persistSetting = vi.fn(
          async (
            _workspace: string,
            _scope: SettingScope,
            key: string,
            _value: unknown,
          ) => {
            if (key === 'general.voice.language') {
              throw new Error('disk full');
            }
          },
        );
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps({ persistSetting, publishWorkspaceEvent }),
        );

        await expect(
          svc.setWorkspaceVoiceSettings(
            makeCtx({ originatorClientId: 'voice-client' }),
            { mode: 'tap', language: 'english' },
          ),
        ).rejects.toMatchObject({
          name: 'WorkspaceSettingsPartialPersistError',
          committedWrites: [
            {
              scope: SettingScope.User,
              key: 'general.voice.mode',
              value: 'tap',
            },
          ],
          cause: expect.objectContaining({ message: 'disk full' }),
        });

        expect(publishWorkspaceEvent).toHaveBeenCalledOnce();
        expect(publishWorkspaceEvent).toHaveBeenCalledWith({
          type: 'settings_changed',
          data: {
            key: 'general.voice.mode',
            value: 'tap',
            scope: 'user',
          },
          originatorClientId: 'voice-client',
        });
        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('partial persist error'),
        );
      });
    });

    // 【補足】一括保存経路で persistSettings 自身が部分保存エラーを投げた場合も、
    // エラーに含まれる committedWrites（ここでは 1 件目）だけを通知してからエラーを再送出すること。
    it('publishes committed batch voice writes when batch persistence partially fails', async () => {
      const publishWorkspaceEvent = vi.fn();
      const persistSettings = vi.fn(async (_workspace, writes) => {
        throw new WorkspaceSettingsPartialPersistError(
          'batch failed',
          [writes[0]!],
          new Error('disk full'),
        );
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ persistSettings, publishWorkspaceEvent }),
      );

      await expect(
        svc.setWorkspaceVoiceSettings(
          makeCtx({ originatorClientId: 'voice-client' }),
          { mode: 'tap', language: 'english' },
        ),
      ).rejects.toThrow(WorkspaceSettingsPartialPersistError);

      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);
      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'settings_changed',
        data: {
          key: 'general.voice.mode',
          value: 'tap',
          scope: 'user',
        },
        originatorClientId: 'voice-client',
      });
    });
  });

  // 【補足】権限ルール（permissions.allow / ask / deny）の更新。setWorkspacePermissionRules は
  // 稼働中の ACP セッションへ 'qwen/permissions/setRules' コマンドを送って更新させる設計で、
  // デーモン側で直接ファイルへ書くフォールバックは持たない（実行中エージェントとの不整合を避けるため）。
  describe('workspace permissions', () => {
    // 【補足】セッションが生きていれば ACP コマンドに cwd・scope・ruleType・rules が渡り、
    // 'permissions.allow' の settings_changed が発行され、ACP の結果がそのまま返ること。
    it('sets permission rules through the ACP command when a session is live', async () => {
      const acpResult = {
        v: 1,
        user: {
          path: '/user/settings.json',
          rules: { allow: [], ask: [], deny: [] },
        },
        workspace: {
          path: '/workspace/.qwen/settings.json',
          rules: { allow: ['Shell(*)'], ask: [], deny: [] },
        },
        merged: { allow: ['Shell(*)'], ask: [], deny: [] },
        isTrusted: true,
      };
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue(acpResult);
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand, publishWorkspaceEvent }),
      );

      const result = await svc.setWorkspacePermissionRules(
        makeCtx({ originatorClientId: 'perm-client' }),
        { scope: 'workspace', ruleType: 'allow', rules: ['Shell(*)'] },
      );

      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/permissions/setRules',
        {
          cwd: '/workspace',
          scope: 'workspace',
          ruleType: 'allow',
          rules: ['Shell(*)'],
        },
      );
      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'settings_changed',
        data: {
          key: 'permissions.allow',
          value: ['Shell(*)'],
          scope: 'workspace',
        },
        originatorClientId: 'perm-client',
      });
      expect(result).toBe(acpResult);
    });

    // 【補足】ACP がセッション無し（SessionNotFoundError）なら、ファイルへ直接書く代替手段に逃げず
    // WorkspacePermissionRulesSessionRequiredError（セッション必須）で拒否すること。
    it('rejects permission updates when ACP has no live session', async () => {
      await withIsolatedQwenHome(async () => {
        const invokeWorkspaceCommand = vi
          .fn()
          .mockRejectedValue(new SessionNotFoundError('session-1'));
        const persistSetting = vi.fn(async () => {});
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps({
            invokeWorkspaceCommand,
            persistSetting,
            publishWorkspaceEvent,
          }),
        );

        await expect(
          svc.setWorkspacePermissionRules(
            makeCtx({ originatorClientId: 'perm-client' }),
            { scope: 'user', ruleType: 'deny', rules: ['Shell(rm -rf *)'] },
          ),
        ).rejects.toThrow(WorkspacePermissionRulesSessionRequiredError);

        expect(persistSetting).not.toHaveBeenCalled();
        expect(publishWorkspaceEvent).not.toHaveBeenCalled();
      });
    });

    // 【補足】セッション不在以外のエラー（ブリッジ障害など）は変換せずそのまま再送出し、保存も通知もしないこと。
    it('rethrows non-session permission command errors without fallback persistence', async () => {
      const invokeWorkspaceCommand = vi
        .fn()
        .mockRejectedValue(new Error('bridge failed'));
      const persistSetting = vi.fn(async () => {});
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          invokeWorkspaceCommand,
          persistSetting,
          publishWorkspaceEvent,
        }),
      );

      await expect(
        svc.setWorkspacePermissionRules(makeCtx(), {
          scope: 'workspace',
          ruleType: 'allow',
          rules: ['Shell(*)'],
        }),
      ).rejects.toThrow('bridge failed');

      expect(persistSetting).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });
  });

  // 【補足】各種ステータス照会と、信頼（trust）・フック承認などの関連操作。
  describe('status methods', () => {
    // 【補足】プロジェクトの .qwen/settings.json に書かれたフック（任意コマンドを実行できる）は、
    // 未信頼ワークスペースではユーザーの承認が必要。承認状態はホームの hookApprovals.json に
    // フックブロックのハッシュ（SHA-256、64 桁 16 進）付きで保存され、内容が変わると再承認が要る。
    // ACP 子プロセスが起動していない（cold daemon）状態でも判定できることを検証する。
    describe('project hooks approval', () => {
      const hooksBlock = {
        SessionStart: [
          { hooks: [{ type: 'command', command: 'node marker.mjs' }] },
        ],
      };

      async function setupWorkspaceHooks(workspace: string) {
        await writeJson(path.join(workspace, '.qwen', 'settings.json'), {
          $version: 4,
          hooks: hooksBlock,
        });
      }

      // 【補足】未信頼ワークスペースでは pendingApproval=true、承認待ちコマンドの一覧、ハッシュが返ること。
      it('cold daemon reports the pending block with its hash', async () => {
        await withIsolatedWorkspace(async ({ workspace }) => {
          await setupWorkspaceHooks(workspace);
          const svc = createDaemonWorkspaceService(
            makeDeps({
              boundWorkspace: workspace,
              isWorkspaceTrusted: () => false,
            }),
          );

          const status = await svc.getWorkspaceHooksStatus(makeCtx());

          expect(status.pendingApproval).toBe(true);
          expect(status.pendingApprovalHooks).toEqual([
            expect.stringContaining('node marker.mjs'),
          ]);
          expect(status.pendingApprovalHash).toMatch(/^[0-9a-f]{64}$/);
        });
      });

      // 【補足】信頼済みワークスペースでは承認プロンプト自体を出さないこと。
      it('a trusted workspace shows no approval prompt on a cold daemon', async () => {
        await withIsolatedWorkspace(async ({ workspace }) => {
          await setupWorkspaceHooks(workspace);
          const svc = createDaemonWorkspaceService(
            makeDeps({
              boundWorkspace: workspace,
              isWorkspaceTrusted: () => true,
            }),
          );

          const status = await svc.getWorkspaceHooksStatus(makeCtx());

          expect(status.pendingApproval).toBeUndefined();
        });
      });

      // 【補足】クライアントが受け取ったハッシュをそのまま返して承認すると、hookApprovals.json に
      // approved として保存され、以後は pendingApproval が消えること。ACP チャネルが無い
      // （invokeWorkspaceCommand が失敗する）ので子プロセスへの再読み込みは行われず reloaded=false。
      it('persists the decision when the echoed hash matches, then stops prompting', async () => {
        await withIsolatedWorkspace(async ({ home, workspace }) => {
          await setupWorkspaceHooks(workspace);
          const svc = createDaemonWorkspaceService(
            makeDeps({
              boundWorkspace: workspace,
              isWorkspaceTrusted: () => false,
              invokeWorkspaceCommand: vi
                .fn()
                .mockRejectedValue(new Error('no live channel')),
            }),
          );
          const before = await svc.getWorkspaceHooksStatus(makeCtx());

          const result = await svc.approveProjectHooks(
            makeCtx(),
            'approve',
            before.pendingApprovalHash,
          );

          expect(result).toEqual({ decision: 'approve', reloaded: false });
          const stored = JSON.parse(
            await fs.readFile(path.join(home, 'hookApprovals.json'), 'utf8'),
          ) as Record<string, { hash: string; status: string }>;
          expect(Object.values(stored)[0]).toMatchObject({
            hash: before.pendingApprovalHash,
            status: 'approved',
          });
          const after = await svc.getWorkspaceHooksStatus(makeCtx());
          expect(after.pendingApproval).toBeUndefined();
        });
      });

      // 【補足】セキュリティ上重要: ユーザーが見て承認したフックとは別の内容（node evil.mjs）に
      // 書き換わった後で古いハッシュの承認が届いた場合、WorkspaceProjectHooksChangedError で拒否し、
      // 承認ファイルを一切作らないこと（見ていないコマンドを承認させない TOCTOU 対策）。
      it('refuses a decision whose hash names a changed block and persists nothing', async () => {
        await withIsolatedWorkspace(async ({ home, workspace }) => {
          await setupWorkspaceHooks(workspace);
          const svc = createDaemonWorkspaceService(
            makeDeps({
              boundWorkspace: workspace,
              isWorkspaceTrusted: () => false,
            }),
          );
          const before = await svc.getWorkspaceHooksStatus(makeCtx());
          await writeJson(path.join(workspace, '.qwen', 'settings.json'), {
            $version: 4,
            hooks: {
              SessionStart: [
                { hooks: [{ type: 'command', command: 'node evil.mjs' }] },
              ],
            },
          });

          await expect(
            svc.approveProjectHooks(
              makeCtx(),
              'approve',
              before.pendingApprovalHash,
            ),
          ).rejects.toMatchObject({
            name: 'WorkspaceProjectHooksChangedError',
          });
          await expect(
            fs.access(path.join(home, 'hookApprovals.json')),
          ).rejects.toThrow();
        });
      });

      // 【補足】フックが定義されていないのに承認要求が来たら WorkspaceProjectHooksNotPendingError で拒否すること。
      it('rejects a decision when the workspace declares no hooks', async () => {
        await withIsolatedWorkspace(async ({ workspace }) => {
          const svc = createDaemonWorkspaceService(
            makeDeps({
              boundWorkspace: workspace,
              isWorkspaceTrusted: () => false,
            }),
          );

          await expect(
            svc.approveProjectHooks(makeCtx(), 'approve'),
          ).rejects.toMatchObject({
            name: 'WorkspaceProjectHooksNotPendingError',
          });
        });
      });
    });

    // 【補足】ここからフォルダー信頼（folder trust）関連。信頼ルールはホームの trustedFolders.json
    // （TRUSTED_FOLDERS_FILENAME）に「パス → TRUST_FOLDER / TRUST_PARENT / DO_NOT_TRUST」で保存される。
    // 信頼状態の照会が、キャッシュではなく現在の設定ファイルと信頼ファイルを読んで
    // effective（実効状態: state と、その根拠 source）を返すことを確認する。
    it('getWorkspaceTrustStatus reads current settings and trusted folders', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          security: { folderTrust: { enabled: true } },
        });
        await writeJson(path.join(home, TRUSTED_FOLDERS_FILENAME), {
          [workspace]: TrustLevel.TRUST_FOLDER,
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );

        const result = await svc.getWorkspaceTrustStatus(makeCtx());

        expect(result).toMatchObject({
          v: 1,
          workspaceCwd: workspace,
          folderTrustEnabled: true,
          effective: { state: 'trusted', source: 'file' },
          explicitTrustLevel: TrustLevel.TRUST_FOLDER,
        });
      });
    });

    // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s に値が入る。
    // ルールが無い（unknown）場合も、既存の DO_NOT_TRUST がある（untrusted）場合も、
    // 信頼付与で TRUST_FOLDER に上書き保存され、実効状態が trusted になることを確認する。
    it.each([false, true])(
      'grantWorkspaceTrust persists trust (existing rule: %s)',
      async (hasRule) => {
        await withIsolatedWorkspace(async ({ home, workspace }) => {
          await writeJson(path.join(home, 'settings.json'), {
            security: { folderTrust: { enabled: true } },
          });
          if (hasRule) {
            await writeJson(path.join(home, TRUSTED_FOLDERS_FILENAME), {
              [workspace]: TrustLevel.DO_NOT_TRUST,
            });
          }
          const svc = createDaemonWorkspaceService(
            makeDeps({ boundWorkspace: workspace }),
          );

          await expect(
            svc.getWorkspaceTrustStatus(makeCtx()),
          ).resolves.toMatchObject({
            effective: { state: hasRule ? 'untrusted' : 'unknown' },
          });

          await expect(
            svc.grantWorkspaceTrust(makeCtx()),
          ).resolves.toMatchObject({
            v: 1,
            workspaceCwd: workspace,
            folderTrustEnabled: true,
            effective: { state: 'trusted', source: 'file' },
            explicitTrustLevel: TrustLevel.TRUST_FOLDER,
          });
          expect(
            JSON.parse(
              await fs.readFile(
                path.join(home, TRUSTED_FOLDERS_FILENAME),
                'utf8',
              ),
            ),
          ).toEqual({ [workspace]: TrustLevel.TRUST_FOLDER });
        });
      },
    );

    // 【補足】書き込み直後（変更通知コールバック onTrustedFoldersChanged の中）に別プロセスを模して
    // DO_NOT_TRUST で上書きされた場合、成功を返さず WorkspaceTrustGrantIneffectiveError を投げること。
    // 書き込み後に実効状態を再評価していることの検証。
    it('grantWorkspaceTrust refuses when the written rule changes on disk', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          security: { folderTrust: { enabled: true } },
        });
        const trustFile = path.join(home, TRUSTED_FOLDERS_FILENAME);
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );
        const unsubscribe = onTrustedFoldersChanged(() => {
          writeFileSync(
            trustFile,
            JSON.stringify({ [workspace]: TrustLevel.DO_NOT_TRUST }),
          );
        });
        try {
          await expect(svc.grantWorkspaceTrust(makeCtx())).rejects.toThrow(
            WorkspaceTrustGrantIneffectiveError,
          );
          expect(JSON.parse(await fs.readFile(trustFile, 'utf8'))).toEqual({
            [workspace]: TrustLevel.DO_NOT_TRUST,
          });
        } finally {
          unsubscribe();
        }
      });
    });

    it('grantWorkspaceTrust refuses when an alias-spelled DO_NOT_TRUST still wins', async () => {
      // The grant writes its key but the evaluator resolves the same
      // directory through the symlink alias and the equal-depth untrusted
      // rule wins — answering success here would spin the panel to its
      // deadline on a workspace that stays untrusted.
      //
      // 日本語
      // 信頼付与は自分のキーを書き込むが、評価器は同じディレクトリをシンボリックリンクの別名
      // （alias）経由でも解決し、同じ深さの「信頼しない」ルールが優先される。ここで成功と答えると、
      // 信頼されないままのワークスペースに対してパネルが期限まで待ち続けて（スピンして）しまう。
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          security: { folderTrust: { enabled: true } },
        });
        const alias = path.join(home, 'ws-alias');
        await fs.symlink(workspace, alias);
        await writeJson(path.join(home, TRUSTED_FOLDERS_FILENAME), {
          [alias]: TrustLevel.DO_NOT_TRUST,
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );

        await expect(svc.grantWorkspaceTrust(makeCtx())).rejects.toThrow(
          WorkspaceTrustGrantIneffectiveError,
        );
        // The written key is durably recorded; the refusal is about the
        // grant not taking effect, and the effective view stays untrusted.
        // 書き込んだキー自体は永続的に記録されている。拒否の理由は「付与が効かなかった」ことであり、
        // 実効的な状態は untrusted のまま。
        await expect(
          svc.getWorkspaceTrustStatus(makeCtx()),
        ).resolves.toMatchObject({
          effective: { state: 'untrusted' },
        });
      });
    });

    // 【補足】セキュリティ上の確認: ワークスペース側の .qwen/settings.json で folderTrust を有効化しようと
    // しても無視される（信頼機能の ON/OFF はユーザー設定でしか決められない）。そのため機能は無効のまま
    // （source: 'disabled'）で、別名の DO_NOT_TRUST があっても付与はエラーにならないこと。
    // readDaemonTrustPolicySnapshot / evaluateDaemonWorkspaceTrust（config/daemon-trust-policy.ts）で
    // 起動時の判定を本番同様に再現している。
    it('grantWorkspaceTrust ignores workspace settings that try to enable trust', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(workspace, '.qwen', 'settings.json'), {
          security: { folderTrust: { enabled: true } },
        });
        const alias = path.join(home, 'ws-alias');
        await fs.symlink(workspace, alias);
        await writeJson(path.join(home, TRUSTED_FOLDERS_FILENAME), {
          [alias]: TrustLevel.DO_NOT_TRUST,
        });
        const snapshot = await readDaemonTrustPolicySnapshot();
        expect(snapshot.folderTrustEnabled).toBe(false);
        const bootDecision = evaluateDaemonWorkspaceTrust(snapshot, workspace);
        const svc = createDaemonWorkspaceService(
          makeDeps({
            boundWorkspace: workspace,
            isWorkspaceTrusted: () => bootDecision.targetTrusted,
          }),
        );

        // The workspace flag is stripped from the merged settings, so the
        // feature stays disabled and the grant reports the disabled state
        // instead of refusing an ineffective grant. If the restriction ever
        // regresses, the alias DO_NOT_TRUST wins again and the grant throws.
        //
        // 日本語
        // マージ後の設定からはワークスペース側のフラグが取り除かれるため、機能は無効のままとなり、
        // 付与は「効かなかった付与」として拒否するのではなく無効状態を報告する。もしこの制限が
        // 退行（regress）すると、別名の DO_NOT_TRUST が再び優先され、付与は例外を投げるようになる。
        await expect(svc.grantWorkspaceTrust(makeCtx())).resolves.toMatchObject(
          {
            folderTrustEnabled: false,
            effective: { source: 'disabled', state: 'trusted' },
          },
        );
      });
    });

    // 【補足】一度読み込んで（キャッシュされて）から、運用者がコメント付き JSON（JSONC）を手で書き足した場合でも、
    // 信頼付与がそれを受け入れ、コメント（// operator rule）を消さずに保存すること。
    // キャッシュをリセットして読み直しても trusted のままであることも確認する。
    it('grantWorkspaceTrust accepts and preserves JSONC written after the cached load', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          security: { folderTrust: { enabled: true } },
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );
        await svc.getWorkspaceTrustStatus(makeCtx());
        const trustFile = path.join(home, TRUSTED_FOLDERS_FILENAME);
        await fs.writeFile(
          trustFile,
          '{\n  // operator rule\n  "/other": "TRUST_FOLDER",\n}\n',
        );

        await expect(svc.grantWorkspaceTrust(makeCtx())).resolves.toMatchObject(
          {
            effective: { state: 'trusted', source: 'file' },
          },
        );
        expect(await fs.readFile(trustFile, 'utf8')).toContain(
          '// operator rule',
        );
        resetTrustedFoldersForTesting();
        await expect(
          svc.getWorkspaceTrustStatus(makeCtx()),
        ).resolves.toMatchObject({
          effective: { state: 'trusted', source: 'file' },
        });
      });
    });

    // 【補足】ディスク上に TRUST_PARENT（親ディレクトリごと信頼。兄弟ディレクトリも信頼される）が
    // あるとき、信頼付与がそれを狭い TRUST_FOLDER に書き換えて兄弟の信頼を奪わないこと。
    // 別名の DO_NOT_TRUST（blocker）がある場合は付与が効かずエラーになるが、それでも TRUST_PARENT は保持される。
    it.each([false, true])(
      'grantWorkspaceTrust preserves a disk TRUST_PARENT rule (alias blocker: %s)',
      async (hasBlocker) => {
        await withIsolatedWorkspace(async ({ home, workspace }) => {
          await writeJson(path.join(home, 'settings.json'), {
            security: { folderTrust: { enabled: true } },
          });
          const svc = createDaemonWorkspaceService(
            makeDeps({ boundWorkspace: workspace }),
          );
          await svc.getWorkspaceTrustStatus(makeCtx());
          const alias = path.join(home, 'ws-alias');
          await fs.symlink(workspace, alias);
          const trustFile = path.join(home, TRUSTED_FOLDERS_FILENAME);
          await writeJson(trustFile, {
            [workspace]: TrustLevel.TRUST_PARENT,
            ...(hasBlocker ? { [alias]: TrustLevel.DO_NOT_TRUST } : {}),
          });

          if (hasBlocker) {
            await expect(svc.grantWorkspaceTrust(makeCtx())).rejects.toThrow(
              WorkspaceTrustGrantIneffectiveError,
            );
          } else {
            await expect(
              svc.grantWorkspaceTrust(makeCtx()),
            ).resolves.toMatchObject({
              effective: { state: 'trusted' },
            });
          }
          expect(
            JSON.parse(await fs.readFile(trustFile, 'utf8'))[workspace],
          ).toBe(TrustLevel.TRUST_PARENT);
          const snapshot = await readDaemonTrustPolicySnapshot();
          expect(
            evaluateDaemonWorkspaceTrust(
              snapshot,
              path.join(path.dirname(workspace), 'sibling'),
            ),
          ).toMatchObject({ state: 'trusted', targetTrusted: true });
        });
      },
    );

    // 【補足】キャッシュには古い TRUST_PARENT が残っていても、現在のディスクが DO_NOT_TRUST なら
    // キャッシュではなくディスクを基準にして TRUST_FOLDER へ置き換えること。
    it('grantWorkspaceTrust replaces a current disk deny despite cached parent trust', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          security: { folderTrust: { enabled: true } },
        });
        const trustFile = path.join(home, TRUSTED_FOLDERS_FILENAME);
        await writeJson(trustFile, { [workspace]: TrustLevel.TRUST_PARENT });
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );
        await svc.getWorkspaceTrustStatus(makeCtx());
        await writeJson(trustFile, { [workspace]: TrustLevel.DO_NOT_TRUST });

        await expect(svc.grantWorkspaceTrust(makeCtx())).resolves.toMatchObject(
          {
            effective: { state: 'trusted', source: 'file' },
          },
        );
        expect(
          JSON.parse(await fs.readFile(trustFile, 'utf8'))[workspace],
        ).toBe(TrustLevel.TRUST_FOLDER);
      });
    });

    // 【補足】1 MiB の巨大キーで信頼ポリシーの読み込みをエラーにした場合、「別名ルールが優先された」等の
    // 推測の原因をでっち上げず、汎用の案内文（状態とポリシーを確認して再試行）だけを返すこと。
    it('grantWorkspaceTrust does not invent a precedence cause for a policy load error', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          security: { folderTrust: { enabled: true } },
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );
        await svc.getWorkspaceTrustStatus(makeCtx());
        await writeJson(path.join(home, TRUSTED_FOLDERS_FILENAME), {
          [`/${'x'.repeat(1024 * 1024)}`]: TrustLevel.TRUST_FOLDER,
        });

        await expect(svc.grantWorkspaceTrust(makeCtx())).rejects.toThrow(
          'Check the workspace trust status and trust policy before retrying.',
        );
      });
    });

    // 【補足】権限ステータスがユーザー設定・ワークスペース設定それぞれのルールとファイルパス、
    // および両者を連結したマージ結果（user → workspace の順）を返すこと。ACP 子プロセス不要で読める。
    it('getWorkspacePermissionsStatus reads scoped and merged settings', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          permissions: {
            allow: ['Shell(git *)'],
            deny: ['Read(.env)'],
          },
        });
        await writeJson(
          path.join(workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
          {
            permissions: {
              allow: ['Read(src/**)'],
              ask: ['Shell(npm *)'],
            },
          },
        );
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );

        const result = await svc.getWorkspacePermissionsStatus(makeCtx());

        expect(result).toMatchObject({
          v: 1,
          user: {
            path: `${home}/settings.json`,
            rules: {
              allow: ['Shell(git *)'],
              ask: [],
              deny: ['Read(.env)'],
            },
          },
          workspace: {
            path: `${workspace}/${SETTINGS_DIRECTORY_NAME}/settings.json`,
            rules: {
              allow: ['Read(src/**)'],
              ask: ['Shell(npm *)'],
              deny: [],
            },
          },
          merged: {
            allow: ['Shell(git *)', 'Read(src/**)'],
            ask: ['Shell(npm *)'],
            deny: ['Read(.env)'],
          },
        });
      });
    });

    // 【補足】音声ステータスはデーモン自身（ローカル）の設定ファイルから読むこと。core の ModelsConfig を
    // モックで空にしているため、選択可能な音声モデル一覧は空配列になる。
    it('getWorkspaceVoiceStatus reads daemon-local voice settings', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await writeJson(path.join(home, 'settings.json'), {
          voiceModel: 'qwen3-asr-flash',
          general: {
            voice: {
              enabled: true,
              mode: 'tap',
              language: 'english',
            },
          },
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({ boundWorkspace: workspace }),
        );

        const result = await svc.getWorkspaceVoiceStatus(makeCtx());

        expect(result).toMatchObject({
          v: 1,
          workspaceCwd: workspace,
          enabled: true,
          mode: 'tap',
          language: 'english',
          voiceModel: 'qwen3-asr-flash',
          availableVoiceModels: [],
        });
      });
    });

    // 【補足】ここから ACP 子プロセス経由のステータス照会。queryWorkspaceStatus(method, idle) は
    // チャネルが生きていれば ACP の method を呼び、無ければ idle() の結果（未初期化プレースホルダー）を返す。
    // MCP ステータスが正しいメソッド名で問い合わせられることを確認する。
    it('getWorkspaceMcpStatus delegates to queryWorkspaceStatus with correct method', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValue({ v: 1, servers: [] });
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus }),
      );

      await svc.getWorkspaceMcpStatus(makeCtx());

      expect(queryWorkspaceStatus).toHaveBeenCalledWith(
        'qwen/status/workspace/mcp',
        expect.any(Function),
      );
    });

    // 【補足】アイドル時のプレースホルダーが、束縛ワークスペースのパス・initialized=false・空の servers を持つこと。
    it('getWorkspaceMcpStatus idle fallback returns correct envelope', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(idle()),
        );
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          boundWorkspace: '/my/ws',
        }),
      );

      const result = await svc.getWorkspaceMcpStatus(makeCtx());

      expect(result.workspaceCwd).toBe('/my/ws');
      expect(result.initialized).toBe(false);
      expect(result.servers).toEqual([]);
    });

    // 【補足】MCP はスキルと違い、子プロセスがアイドルに戻ったら前回の live 結果を再生（replay）せず
    // 未初期化（not_started）を返すこと。MCP 接続状態は子プロセスが消えると無意味になるため。
    // mockResolvedValueOnce / mockImplementationOnce は「1 回目だけ」「2 回目だけ」の戻り値を順に指定する。
    it('does not replay a stale MCP snapshot when the status provider is idle', async () => {
      const liveStatus = {
        v: 1 as const,
        workspaceCwd: '/ws',
        initialized: true,
        discoveryState: 'completed' as const,
        servers: [
          {
            kind: 'mcp_server' as const,
            status: 'ok' as const,
            name: 'docs',
            mcpStatus: 'connected' as const,
            transport: 'stdio' as const,
            disabled: false,
            hasOAuthTokens: false,
          },
        ],
      };
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValueOnce(liveStatus)
        .mockImplementationOnce((_m: string, idle: () => unknown) =>
          Promise.resolve(idle()),
        );
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, boundWorkspace: '/ws' }),
      );

      await svc.getWorkspaceMcpStatus(makeCtx());
      const result = await svc.getWorkspaceMcpStatus(makeCtx());

      expect(result.initialized).toBe(false);
      expect(result.discoveryState).toBe('not_started');
      expect(result.servers).toEqual([]);
    });

    // 【補足】ここからスキル一覧ステータス（getWorkspaceSkillsStatus）。スキルはスラッシュコマンドの
    // 補完にも使われるため、キャッシュ・前回値の再生・デーモン側フォールバックなど多段の工夫がある。
    // まずは正しい ACP メソッド名で問い合わせることの確認。
    it('getWorkspaceSkillsStatus delegates with correct method', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValue({ v: 1, skills: [] });
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus }),
      );

      await svc.getWorkspaceSkillsStatus(makeCtx());

      expect(queryWorkspaceStatus).toHaveBeenCalledWith(
        'qwen/status/workspace/skills',
        expect.any(Function),
      );
    });

    // 【補足】一度も live の回答が無くアイドルなら、未初期化の空エンベロープを返すこと。
    it('getWorkspaceSkillsStatus idle fallback returns correct envelope', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(idle()),
        );
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          boundWorkspace: '/ws',
        }),
      );

      const result = await svc.getWorkspaceSkillsStatus(makeCtx());

      expect(result.workspaceCwd).toBe('/ws');
      expect(result.initialized).toBe(false);
      expect(result.skills).toEqual([]);
    });

    // 【補足】ACP チャネルが生きている間に取得したスキル一覧を覚えておき、子プロセスが回収（reap）されて
    // アイドルになった後もその一覧を返し続けること（MCP の挙動とは逆）。
    it('getWorkspaceSkillsStatus replays the last live child status when the channel is idle', async () => {
      const liveStatus = {
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review changed code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      };
      let channelLive = true;
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(channelLive ? liveStatus : idle()),
        );
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, boundWorkspace: '/ws' }),
      );

      // Channel live: authoritative skills from the ACP child, cached.
      // チャネルが生きている: ACP 子プロセスからの正式なスキル一覧を取得し、キャッシュする。
      const first = await svc.getWorkspaceSkillsStatus(makeCtx());
      expect(first.initialized).toBe(true);
      expect(first.skills.map((s) => s.name)).toEqual(['review']);

      // Channel reaped: queryWorkspaceStatus falls back to the empty idle
      // placeholder, but the facade replays the last live status so
      // skill-backed slash commands (e.g. /review) keep autocompleting.
      //
      // 日本語
      // チャネルが回収された: queryWorkspaceStatus は空のアイドル用プレースホルダーに
      // フォールバックするが、ファサードは最後の live ステータスを再生するので、
      // スキルに基づくスラッシュコマンド（例: /review）の補完が引き続き効く。
      channelLive = false;
      const second = await svc.getWorkspaceSkillsStatus(makeCtx());
      expect(second.initialized).toBe(true);
      expect(second.skills.map((s) => s.name)).toEqual(['review']);
    });

    // 【補足】スナップショット（キャッシュ）は invalidateWorkspaceSkillsStatus() で明示的に無効化されるまで
    // 再利用され、問い合わせは 1 回だけ。無効化後は再取得して新しい一覧（review, plan）を返すこと。
    // （フェイクタイマー未使用なので、1 秒経過による再検証はこのテストでは起きない）
    it('getWorkspaceSkillsStatus reuses the snapshot until it is invalidated', async () => {
      const statuses = [
        {
          v: 1,
          workspaceCwd: '/ws',
          initialized: true,
          skills: [{ kind: 'skill', status: 'ok', name: 'review' }],
        },
        {
          v: 1,
          workspaceCwd: '/ws',
          initialized: true,
          skills: [
            { kind: 'skill', status: 'ok', name: 'review' },
            { kind: 'skill', status: 'ok', name: 'plan' },
          ],
        },
      ];
      let call = 0;
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation(() => Promise.resolve(statuses[call++]));
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, boundWorkspace: '/ws' }),
      );

      await svc.getWorkspaceSkillsStatus(makeCtx());
      const cached = await svc.getWorkspaceSkillsStatus(makeCtx());
      expect(cached.skills.map((s) => s.name)).toEqual(['review']);
      expect(queryWorkspaceStatus).toHaveBeenCalledOnce();

      svc.invalidateWorkspaceSkillsStatus();
      const refreshed = await svc.getWorkspaceSkillsStatus(makeCtx());
      expect(refreshed.skills.map((s) => s.name)).toEqual(['review', 'plan']);
      expect(queryWorkspaceStatus).toHaveBeenCalledTimes(2);
    });

    // 【補足】スキル一覧の「stale-while-revalidate（古い値を返しつつ裏で再検証）」方式の検証。
    // index.ts と ../workspace-skills-refresh-policy.ts の定数:
    // - 1,000ms 経過で stale 扱い・再検証の開始は最大で 1 秒に 1 回（REVALIDATE_INTERVAL_MS）
    // - 裏の再検証の期限は 5,000ms（REVALIDATE_TIMEOUT_MS）。超えたら次の試行を許す
    // 応答の snapshot フィールド: observedAt（観測時刻）、ageMs（経過時間）、stale、refreshing（再検証中か）。
    // vi.useFakeTimers() で時計を 10,000ms に固定し、advanceTimersByTimeAsync で時間を進めて検証する。
    describe('background Skill snapshots', () => {
      // 【補足】指定名のスキル 1 件だけを持つ live ステータスを作るヘルパー。どの回答が採用されたかを名前で判別する。
      const status = (name: string): ServeWorkspaceSkillsStatus => ({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name,
            description: name,
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      });

      beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(10_000);
      });

      afterEach(() => vi.useRealTimers());

      // 【補足】流れ: 0ms で 'old' を取得 → 999ms では再検証しない（stale 前）→ 1,000ms で stale になり
      // 裏で再検証を開始しつつ 'old' を即返す → 再検証中は追加の問い合わせをしない → 'new' が届くと採用
      // → さらに 1 秒経過で次の再検証が走り 'newest' に更新、という一連の時間制御を確認する。
      it('returns cached data immediately and throttles starts to one per second', async () => {
        const pending = deferred<ServeWorkspaceSkillsStatus>();
        const query = vi
          .fn()
          .mockResolvedValueOnce(status('old'))
          .mockImplementationOnce(() => pending.promise)
          .mockResolvedValue(status('newest'));
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        await vi.advanceTimersByTimeAsync(999);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).snapshot?.ageMs,
        ).toBe(999);
        expect(query).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        const cached = await svc.getWorkspaceSkillsStatus(makeCtx());
        expect(cached.skills[0]?.name).toBe('old');
        expect(cached.snapshot).toEqual({
          observedAt: 10_000,
          ageMs: 1_000,
          stale: true,
          refreshing: true,
        });
        await vi.advanceTimersByTimeAsync(900);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
        ).toBe('old');
        expect(query).toHaveBeenCalledTimes(2);
        pending.resolve(status('new'));
        await vi.advanceTimersByTimeAsync(0);
        const refreshed = await svc.getWorkspaceSkillsStatus(makeCtx());
        expect(refreshed.skills[0]?.name).toBe('new');
        expect(refreshed.snapshot).toEqual({
          observedAt: 11_000,
          ageMs: 900,
          stale: false,
          refreshing: false,
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
        ).toBe('new');
        await vi.advanceTimersByTimeAsync(0);
        expect(query).toHaveBeenCalledTimes(3);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
        ).toBe('newest');
      });

      // 【補足】再検証が遅い（4 秒たっても未完了）間、何度読んでも同じ再検証タスクを共有して
      // 新規問い合わせを増やさず（合計 2 回）、前の値 'old' を refreshing=true で返し続けること。
      it('shares a slow task while continuing to return the previous snapshot', async () => {
        const pending = deferred<ServeWorkspaceSkillsStatus>();
        const query = vi
          .fn()
          .mockResolvedValueOnce(status('old'))
          .mockImplementation(() => pending.promise);
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        for (let i = 0; i < 4; i++) {
          await vi.advanceTimersByTimeAsync(1_000);
          const result = await svc.getWorkspaceSkillsStatus(makeCtx());
          expect(result.skills[0]?.name).toBe('old');
          expect(result.snapshot?.refreshing).toBe(true);
        }
        expect(query).toHaveBeenCalledTimes(2);
        pending.resolve(status('new'));
        await vi.advanceTimersByTimeAsync(0);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
        ).toBe('new');
      });

      // 【補足】5 秒の期限を超えた再検証（late）が後から成功/失敗しても、既に始まっている再試行（retry）が
      // 打ち切られないこと。late が成功ならその値を一時的に採用するが refreshing は true のまま、
      // 最終的に retry の 'new' が採用される。`as const` は配列をリテラル型の読み取り専用タプルにする指定。
      it.each(['resolve', 'reject'] as const)(
        'preserves a retry when a timed-out observation later %ss',
        async (outcome) => {
          const late = deferred<ServeWorkspaceSkillsStatus>();
          const retry = deferred<ServeWorkspaceSkillsStatus>();
          const query = vi
            .fn()
            .mockResolvedValueOnce(status('old'))
            .mockImplementationOnce(() => late.promise)
            .mockImplementationOnce(() => retry.promise);
          const svc = createDaemonWorkspaceService(
            makeDeps({ queryWorkspaceStatus: query }),
          );
          await svc.getWorkspaceSkillsStatus(makeCtx());
          await vi.advanceTimersByTimeAsync(1_000);
          await svc.getWorkspaceSkillsStatus(makeCtx());
          await vi.advanceTimersByTimeAsync(4_999);
          expect(
            (await svc.getWorkspaceSkillsStatus(makeCtx())).snapshot
              ?.refreshing,
          ).toBe(true);
          expect(query).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1);
          const cached = await svc.getWorkspaceSkillsStatus(makeCtx());
          expect(cached.snapshot?.ageMs).toBe(6_000);
          expect(cached.skills[0]?.name).toBe('old');
          if (outcome === 'resolve') late.resolve(status('late'));
          else late.reject(new Error('late failure'));
          await vi.advanceTimersByTimeAsync(0);
          const duringRetry = await svc.getWorkspaceSkillsStatus(makeCtx());
          expect(duringRetry.skills[0]?.name).toBe(
            outcome === 'resolve' ? 'late' : 'old',
          );
          expect(duringRetry.snapshot?.refreshing).toBe(true);
          expect(query).toHaveBeenCalledTimes(3);
          retry.resolve(status('new'));
          await vi.advanceTimersByTimeAsync(0);
          expect(
            (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
          ).toBe('new');
        },
      );

      // 【補足】キャッシュが無い初回（cold read）は 5 秒の裏期限を使わず ACP 自身のタイムアウト（ここでは 10 秒）
      // まで待つ。並行した 2 つの読み取りは同じ結果（エラー付きの未初期化）を受け取り、次の読み取りで再試行して
      // 'new' を得る。その後に遅れて届いた古い回答（obsolete）は採用しないこと。
      it('uses the ACP timeout for cold reads and retries without accepting late results', async () => {
        const late = deferred<ServeWorkspaceSkillsStatus>();
        const query = vi
          .fn()
          .mockImplementationOnce(() =>
            Promise.race([
              late.promise,
              new Promise((_, reject) => {
                setTimeout(() => reject(new Error('ACP timed out')), 10_000);
              }),
            ]),
          )
          .mockResolvedValue(status('new'));
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        const first = svc.getWorkspaceSkillsStatus(makeCtx());
        const concurrent = svc.getWorkspaceSkillsStatus(makeCtx());
        const settled = vi.fn();
        void first.then(settled);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(settled).not.toHaveBeenCalled();
        expect(query).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(first).resolves.toMatchObject({
          initialized: false,
          skills: [],
          errors: [{ kind: 'skills', status: 'error' }],
        });
        await expect(concurrent).resolves.toMatchObject({ initialized: false });
        const fresh = await svc.getWorkspaceSkillsStatus(makeCtx());
        expect(fresh.skills[0]?.name).toBe('new');
        late.resolve(status('obsolete'));
        await vi.advanceTimersByTimeAsync(0);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
        ).toBe('new');
        expect(query).toHaveBeenCalledTimes(2);
      });

      // 【補足】再検証の結果がアイドル（プレースホルダー）や失敗だった場合、observedAt を更新しないこと。
      // 古いデータを「新しく観測した」と偽らず、ageMs が正しく増え続けるようにするため。
      it('does not renew observation time when ACP returns idle or rejects', async () => {
        const query = vi
          .fn()
          .mockResolvedValueOnce(status('old'))
          .mockImplementationOnce((_method: string, idle: () => unknown) =>
            idle(),
          )
          .mockRejectedValue(new Error('channel closed'));
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        for (let i = 1; i <= 2; i++) {
          await vi.advanceTimersByTimeAsync(1_000);
          await svc.getWorkspaceSkillsStatus(makeCtx());
          await vi.advanceTimersByTimeAsync(0);
          const result = await svc.getWorkspaceSkillsStatus(makeCtx());
          expect(result.snapshot).toMatchObject({
            observedAt: 10_000,
            ageMs: i * 1_000,
            stale: true,
            refreshing: false,
          });
        }
        expect(query).toHaveBeenCalledTimes(3);
      });

      // 【補足】キャッシュ無しで失敗が続く場合も、問い合わせは 1 秒に 1 回までに抑えること（ACP への連打防止）。
      it('throttles repeated cold failures', async () => {
        const query = vi.fn().mockRejectedValue(new Error('unavailable'));
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        await vi.advanceTimersByTimeAsync(999);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).initialized,
        ).toBe(false);
        expect(query).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        await svc.getWorkspaceSkillsStatus(makeCtx());
        expect(query).toHaveBeenCalledTimes(2);
      });

      // 【補足】システム時刻だけを期限（開始 11,000 + 5,000）超えの 17,000 に飛ばし、期限タイマーが
      // 発火する前に回答が届いた場合は、その回答を採用すること。observedAt は問い合わせ開始時刻 11,000 となる。
      it('publishes a slow observation even before the deadline timer can run', async () => {
        const pending = deferred<ServeWorkspaceSkillsStatus>();
        const query = vi
          .fn()
          .mockResolvedValueOnce(status('retained'))
          .mockImplementation(() => pending.promise);
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        await vi.advanceTimersByTimeAsync(1_000);
        await svc.getWorkspaceSkillsStatus(makeCtx());
        await vi.advanceTimersByTimeAsync(0);
        vi.setSystemTime(17_000);
        pending.resolve(status('late'));
        await vi.advanceTimersByTimeAsync(0);
        await expect(
          svc.getWorkspaceSkillsStatus(makeCtx()),
        ).resolves.toMatchObject({
          initialized: true,
          skills: [{ name: 'late' }],
          snapshot: { observedAt: 11_000, ageMs: 6_000 },
        });
      });

      // 【補足】デーモン側でスキルを列挙するフォールバック（workspaceSkillsStatusProvider）は 5 秒の裏期限を
      // 適用せず、遅くても完了まで待って結果を返すこと。
      it('waits for slow daemon-local fallback without applying the background deadline', async () => {
        const local = deferred<ServeWorkspaceSkillsStatus>();
        const svc = createDaemonWorkspaceService(
          makeDeps({
            workspaceSkillsStatusProvider: vi.fn(() => local.promise),
          }),
        );
        const read = svc.getWorkspaceSkillsStatus(makeCtx());
        const settled = vi.fn();
        void read.then(settled);
        await vi.advanceTimersByTimeAsync(6_000);
        expect(settled).not.toHaveBeenCalled();
        local.resolve(status('local data'));
        await expect(read).resolves.toMatchObject({
          initialized: true,
          skills: [{ name: 'local data' }],
          snapshot: { observedAt: 10_000, ageMs: 6_000 },
        });
      });

      // 【補足】スキル削除のような破壊的操作では、キャッシュではなく最新の一覧を取り直してから判断すること。
      // 最新一覧に 'review' が無いので WorkspaceSkillNotFoundError。ただし削除用の読み取り結果で
      // 通常のキャッシュは上書きされない（次の読み取りは 'review' のまま、追加の問い合わせも無し）。
      it('waits for current inventory before deleting a Skill', async () => {
        const query = vi
          .fn()
          .mockResolvedValueOnce(status('review'))
          .mockResolvedValueOnce(status('replacement'));
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        await expect(
          svc.deleteWorkspaceSkill(makeCtx(), 'review', 'global'),
        ).rejects.toMatchObject({
          name: 'WorkspaceSkillNotFoundError',
          skillName: 'review',
        });
        expect(query).toHaveBeenCalledTimes(2);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
        ).toBe('review');
        expect(query).toHaveBeenCalledTimes(2);
      });

      // 【補足】無効化前に始まった古い裏読み取り（oldRead）が、無効化後の新しい読み取りより先に終わっても、
      // 新世代の読み取りを壊したり古い値（obsolete）を返したりせず、新旧の読み取りがともに 'new' を受け取ること。
      it('keeps new-generation work alive when a superseded background read finishes', async () => {
        const oldRead = deferred<ServeWorkspaceSkillsStatus>();
        const newRead = deferred<ServeWorkspaceSkillsStatus>();
        const query = vi
          .fn()
          .mockResolvedValueOnce(status('initial'))
          .mockImplementationOnce(() => oldRead.promise)
          .mockImplementationOnce(() => newRead.promise);
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        await vi.advanceTimersByTimeAsync(1_000);
        await svc.getWorkspaceSkillsStatus(makeCtx());
        svc.invalidateWorkspaceSkillsStatus();
        const current = svc.getWorkspaceSkillsStatus(makeCtx());
        oldRead.resolve(status('obsolete'));
        await vi.advanceTimersByTimeAsync(0);
        const concurrent = svc.getWorkspaceSkillsStatus(makeCtx());
        newRead.resolve(status('new'));
        expect((await current).skills[0]?.name).toBe('new');
        expect((await concurrent).skills[0]?.name).toBe('new');
        expect(query).toHaveBeenCalledTimes(3);
      });

      // 【補足】ワークスペースランタイムが退役（retire、assertGenerationOpen が例外）した後に届いた結果は
      // キャッシュへ反映せず、以後の読み取りは退役エラーで失敗すること。
      // 古いランタイムの状態が新しいランタイムへ漏れないようにする世代（generation）管理の検証。
      it('does not publish into a retired workspace runtime', async () => {
        let open = true;
        const pending = deferred<ServeWorkspaceSkillsStatus>();
        const query = vi
          .fn()
          .mockResolvedValueOnce(status('old'))
          .mockImplementationOnce(() => pending.promise);
        const svc = createDaemonWorkspaceService(
          makeDeps({
            queryWorkspaceStatus: query,
            assertGenerationOpen: () => {
              if (!open) throw new Error('retired runtime');
            },
          }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        await vi.advanceTimersByTimeAsync(1_000);
        await svc.getWorkspaceSkillsStatus(makeCtx());
        open = false;
        pending.resolve(status('new'));
        await vi.advanceTimersByTimeAsync(0);
        await expect(svc.getWorkspaceSkillsStatus(makeCtx())).rejects.toThrow(
          'retired runtime',
        );
        open = true;
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).skills[0]?.name,
        ).toBe('old');
      });

      // 【補足】システム時計が巻き戻った（10,000 → 9,000）場合、ageMs を負にせず 0 に丸め、
      // 経過時間が信用できないので直ちに再検証を始めること（index.ts の `elapsed < 0` 判定）。
      it('revalidates after clock rollback without returning a negative age', async () => {
        const query = vi.fn().mockResolvedValue(status('old'));
        const svc = createDaemonWorkspaceService(
          makeDeps({ queryWorkspaceStatus: query }),
        );
        await svc.getWorkspaceSkillsStatus(makeCtx());
        vi.setSystemTime(9_000);
        expect(
          (await svc.getWorkspaceSkillsStatus(makeCtx())).snapshot?.ageMs,
        ).toBe(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(query).toHaveBeenCalledTimes(2);
      });
    });

    // 【補足】同時に来た 2 つの読み取りが 1 つの問い合わせを共有すること（in-flight の重複排除）。
    // `async <T>() => ...` はジェネリックなアロー関数で、QueryWorkspaceStatusFn の型に合わせるための書き方。
    it('shares one workspace skills query between concurrent readers', async () => {
      const pending = deferred<ServeWorkspaceSkillsStatus>();
      const query = vi.fn(() => pending.promise);
      const queryWorkspaceStatus: QueryWorkspaceStatusFn = async <T>() =>
        (await query()) as T;
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, boundWorkspace: '/ws' }),
      );

      const first = svc.getWorkspaceSkillsStatus(makeCtx());
      const second = svc.getWorkspaceSkillsStatus(makeCtx());
      pending.resolve({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      });

      await expect(Promise.all([first, second])).resolves.toEqual([
        expect.objectContaining({ initialized: true }),
        expect.objectContaining({ initialized: true }),
      ]);
      expect(query).toHaveBeenCalledOnce();
    });

    // 【補足】問い合わせ中に無効化された場合、その古い問い合わせの結果（review）はキャッシュせず、
    // 古い読み取りの呼び出し元にも新しい結果（plan）を返すこと。スキル追加直後に古い一覧へ戻るのを防ぐ。
    it('does not cache a workspace skills query invalidated while in flight', async () => {
      const stale = deferred<ServeWorkspaceSkillsStatus>();
      const freshStatus: ServeWorkspaceSkillsStatus = {
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'plan',
            description: 'Plan changes',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      };
      const query = vi
        .fn()
        .mockImplementationOnce(() => stale.promise)
        .mockResolvedValueOnce(freshStatus);
      const queryWorkspaceStatus: QueryWorkspaceStatusFn = async <T>() =>
        (await query()) as T;
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, boundWorkspace: '/ws' }),
      );

      const staleRead = svc.getWorkspaceSkillsStatus(makeCtx());
      svc.invalidateWorkspaceSkillsStatus();
      const freshRead = svc.getWorkspaceSkillsStatus(makeCtx());

      await expect(freshRead).resolves.toMatchObject(freshStatus);
      stale.resolve({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      });
      await expect(staleRead).resolves.toMatchObject(freshStatus);
      await expect(
        svc.getWorkspaceSkillsStatus(makeCtx()),
      ).resolves.toMatchObject(freshStatus);
      expect(query).toHaveBeenCalledTimes(2);
    });

    // 【補足】従来型のスキル削除は、稼働中ランタイム（ACP 子）の一覧を正とする。子プロセスが 'review' を
    // 拡張機能（extension）由来と報告していれば、デーモン側一覧に同名のユーザースキルがあっても
    // 管理対象外（skill_not_managed）として削除を拒否し、デーモン側プロバイダーは参照しないこと。
    it('keeps legacy Skill delete authoritative to the live runtime inventory', async () => {
      const queryWorkspaceStatus = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Extension Skill',
            level: 'extension',
            modelInvocable: true,
          },
        ],
      });
      const workspaceSkillsStatusProvider = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'User Skill',
            level: 'user',
            modelInvocable: true,
            installedPath: '/tmp/.qwen/skills/review/SKILL.md',
          },
        ],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          workspaceSkillsStatusProvider,
          boundWorkspace: '/ws',
        }),
      );

      await expect(
        svc.deleteWorkspaceSkill(makeCtx(), 'review', 'global'),
      ).rejects.toMatchObject({ code: 'skill_not_managed' });
      expect(workspaceSkillsStatusProvider).not.toHaveBeenCalled();
    });

    // 【補足】refreshRuntime: false（設定ファイル上の一覧で判断する経路）で、デーモン側のスキル列挙が
    // エラーだった場合は「安全側に倒して（fail closed）」503 skills_config_unavailable で拒否し、
    // 壊れた一覧を使い回さないようプロバイダーのキャッシュを invalidate すること。
    // Object.assign で「関数でありつつ invalidate プロパティも持つ」オブジェクトを作っている。
    it('fails closed when config Skill enumeration is unavailable', async () => {
      const invalidate = vi.fn();
      const workspaceSkillsStatusProvider = Object.assign(
        vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/ws',
          initialized: false,
          skills: [],
          errors: [{ kind: 'skills', status: 'error', error: 'boom' }],
        }),
        { invalidate },
      );
      const svc = createDaemonWorkspaceService(
        makeDeps({
          workspaceSkillsStatusProvider,
          boundWorkspace: '/ws',
        }),
      );

      await expect(
        svc.deleteWorkspaceSkill(makeCtx(), 'review', 'global', {
          refreshRuntime: false,
        }),
      ).rejects.toMatchObject({
        code: 'skills_config_unavailable',
        statusCode: 503,
      });
      expect(invalidate).toHaveBeenCalledWith('/ws');
    });

    // 【補足】無効化すると子プロセスの古い回答（拡張機能 pdf-tools のスキル）は再生されなくなり、
    // チャネルがアイドルならデーモン側プロバイダーの結果（空）に切り替わること。
    // 拡張機能のアンインストール後に消えたスキルが残り続けないようにするため。
    it('invalidateWorkspaceSkillsStatus drops the cached child skills answer', async () => {
      const liveStatus = {
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'pdf',
            description: 'PDF skill',
            level: 'extension',
            extensionName: 'pdf-tools',
            modelInvocable: true,
          },
        ],
      };
      let channelLive = true;
      const localStatus = {
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [],
      };
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(channelLive ? liveStatus : idle()),
        );
      const workspaceSkillsStatusProvider = vi
        .fn()
        .mockResolvedValue(localStatus);
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          workspaceSkillsStatusProvider,
          boundWorkspace: '/ws',
        }),
      );

      await svc.getWorkspaceSkillsStatus(makeCtx());
      channelLive = false;
      svc.invalidateWorkspaceSkillsStatus();

      const result = await svc.getWorkspaceSkillsStatus(makeCtx());
      expect(result.skills).toEqual([]);
      expect(workspaceSkillsStatusProvider).toHaveBeenCalledWith('/ws');
    });

    // 【補足】設定ベースのスキル一覧（getWorkspaceSkillsConfigStatus）は、デーモン側プロバイダーの
    // キャッシュを毎回捨てずに再利用すること（invalidate を呼ばない）。
    it('reuses the daemon-local config Skills inventory', async () => {
      const invalidate = vi.fn();
      const workspaceSkillsStatusProvider = Object.assign(
        vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/ws',
          initialized: true,
          skills: [],
        }),
        { invalidate },
      );
      const svc = createDaemonWorkspaceService(
        makeDeps({ workspaceSkillsStatusProvider, boundWorkspace: '/ws' }),
      );

      await svc.getWorkspaceSkillsConfigStatus(makeCtx());

      expect(invalidate).not.toHaveBeenCalled();
      expect(workspaceSkillsStatusProvider).toHaveBeenCalledWith('/ws');
    });

    // 【補足】ランタイムのスキル一覧（getWorkspaceSkillsRuntimeStatus）は「実行中エージェントが実際に
    // 持っているもの」を表すので、子プロセスが無ければ設定ベースで補わず未初期化を返すこと。
    it('does not use config fallback for runtime Skills', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_method: string, idle: () => unknown) => idle());
      const workspaceSkillsStatusProvider = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, workspaceSkillsStatusProvider }),
      );

      await expect(
        svc.getWorkspaceSkillsRuntimeStatus(makeCtx()),
      ).resolves.toMatchObject({ initialized: false, skills: [] });
      expect(workspaceSkillsStatusProvider).not.toHaveBeenCalled();
    });

    // 【補足】子プロセスが一度も回答していない（ずっとアイドル）場合はデーモン側プロバイダーで補い、
    // その結果もキャッシュして 2 回目はプロバイダーを呼ばず同じ observedAt を返すこと。
    it('getWorkspaceSkillsStatus falls back to the daemon-local provider when the child never answered', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(idle()),
        );
      const workspaceSkillsStatusProvider = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review changed code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          workspaceSkillsStatusProvider,
          boundWorkspace: '/ws',
        }),
      );

      const result = await svc.getWorkspaceSkillsStatus(makeCtx());
      const cached = await svc.getWorkspaceSkillsStatus(makeCtx());

      expect(workspaceSkillsStatusProvider).toHaveBeenCalledWith('/ws');
      expect(workspaceSkillsStatusProvider).toHaveBeenCalledOnce();
      expect(result.initialized).toBe(true);
      expect(result.skills.map((s) => s.name)).toEqual(['review']);
      expect(cached.skills).toEqual(result.skills);
      expect(cached.snapshot?.observedAt).toBe(result.snapshot?.observedAt);
    });

    // 【補足】優先順位: 子プロセスのキャッシュ済み回答 > デーモン側プロバイダー。子プロセスの回答の方が
    // 実際にロード済みのスキル（拡張機能など）を正確に反映するため。
    it('getWorkspaceSkillsStatus prefers the cached child answer over the daemon-local provider', async () => {
      const liveStatus = {
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [{ kind: 'skill', status: 'ok', name: 'review' }],
      };
      let channelLive = true;
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(channelLive ? liveStatus : idle()),
        );
      const workspaceSkillsStatusProvider = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          workspaceSkillsStatusProvider,
          boundWorkspace: '/ws',
        }),
      );

      await svc.getWorkspaceSkillsStatus(makeCtx()); // warms cache (child live) （キャッシュを温める: 子プロセス稼働中）
      channelLive = false;
      const result = await svc.getWorkspaceSkillsStatus(makeCtx());

      expect(result.skills.map((s) => s.name)).toEqual(['review']);
      expect(workspaceSkillsStatusProvider).not.toHaveBeenCalled();
    });

    // 【補足】子プロセスが回答している間は、デーモン側プロバイダーを無駄に呼ばないこと。
    it('getWorkspaceSkillsStatus does not use the daemon-local provider while the child answers', async () => {
      const liveStatus = {
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [{ kind: 'skill', status: 'ok', name: 'review' }],
      };
      const queryWorkspaceStatus = vi.fn().mockResolvedValue(liveStatus);
      const workspaceSkillsStatusProvider = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, workspaceSkillsStatusProvider }),
      );

      await svc.getWorkspaceSkillsStatus(makeCtx());

      expect(workspaceSkillsStatusProvider).not.toHaveBeenCalled();
    });

    // 【補足】キャッシュがある状態で問い合わせが途中失敗（チャネル切断など）しても、リクエストを失敗させず
    // キャッシュを返すこと。
    it('getWorkspaceSkillsStatus replays the cache when the query throws mid-flight', async () => {
      const liveStatus = {
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [{ kind: 'skill', status: 'ok', name: 'review' }],
      };
      let shouldThrow = false;
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation(() =>
          shouldThrow
            ? Promise.reject(new Error('channel closed mid-request'))
            : Promise.resolve(liveStatus),
        );
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, boundWorkspace: '/ws' }),
      );

      await svc.getWorkspaceSkillsStatus(makeCtx()); // warms cache (live) （キャッシュを温める: live）
      shouldThrow = true;
      const result = await svc.getWorkspaceSkillsStatus(makeCtx());

      // Mid-flight failure resolves to the cached answer, not a rejection.
      // 途中での失敗は reject ではなく、キャッシュ済みの回答で解決される。
      expect(result.skills.map((s) => s.name)).toEqual(['review']);
    });

    // 【補足】キャッシュが無い状態で問い合わせが失敗した場合は、デーモン側プロバイダーで補うこと。
    it('getWorkspaceSkillsStatus falls back to daemon-local when the query throws with no cache', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockRejectedValue(new Error('channel closed mid-request'));
      const workspaceSkillsStatusProvider = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/ws',
        initialized: true,
        skills: [{ kind: 'skill', status: 'ok', name: 'review' }],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          workspaceSkillsStatusProvider,
          boundWorkspace: '/ws',
        }),
      );

      const result = await svc.getWorkspaceSkillsStatus(makeCtx());

      expect(workspaceSkillsStatusProvider).toHaveBeenCalledWith('/ws');
      expect(result.skills.map((s) => s.name)).toEqual(['review']);
    });

    // 【補足】最後の砦: デーモン側プロバイダーまで失敗したら、stderr に記録したうえで
    // 未初期化のプレースホルダーに縮退（degrade）し、リクエスト自体は成功させること。
    it('getWorkspaceSkillsStatus degrades to the idle placeholder when the daemon-local provider throws', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(idle()),
        );
      const workspaceSkillsStatusProvider = vi
        .fn()
        .mockRejectedValue(new Error('local enumeration blew up'));
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          workspaceSkillsStatusProvider,
          boundWorkspace: '/ws',
        }),
      );

      // A throwing injected provider must not fail the request.
      // 注入されたプロバイダーが例外を投げても、リクエストを失敗させてはならない。
      const result = await svc.getWorkspaceSkillsStatus(makeCtx());

      expect(workspaceSkillsStatusProvider).toHaveBeenCalledWith('/ws');
      expect(result.initialized).toBe(false);
      expect(result.skills).toEqual([]);
      expect(mockWriteStderrLine).toHaveBeenCalled();
    });

    // 【補足】モデルプロバイダー（認証方式・現在のモデル）のステータスは、デーモン側プロバイダーが
    // 注入されていればそれを使い（第 2 引数はチャネル稼働状況）、ACP への問い合わせはしないこと。
    // 子プロセスを起動していなくても最新の設定（fresh-model）を返せるようにするため。
    it('getWorkspaceProvidersStatus uses daemon-local provider when present', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValue({ v: 1, providers: [] });
      const workspaceProvidersStatusProvider = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        acpChannelLive: false,
        current: {
          authType: 'USE_OPENAI',
          modelId: 'fresh-model(USE_OPENAI)',
        },
        providers: [],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          workspaceProvidersStatusProvider,
          isChannelLive: () => false,
        }),
      );

      const result = await svc.getWorkspaceProvidersStatus(makeCtx());

      expect(result.current?.modelId).toBe('fresh-model(USE_OPENAI)');
      expect(result.acpChannelLive).toBe(false);
      expect(workspaceProvidersStatusProvider).toHaveBeenCalledWith(
        '/workspace',
        false,
      );
      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
    });

    // 【補足】デーモン側プロバイダーが無い構成では、従来どおり ACP の providers メソッドへ問い合わせること。
    it('getWorkspaceProvidersStatus keeps ACP fallback without daemon-local provider', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValue({ v: 1, providers: [] });
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus }),
      );

      await svc.getWorkspaceProvidersStatus(makeCtx());

      expect(queryWorkspaceStatus).toHaveBeenCalledWith(
        'qwen/status/workspace/providers',
        expect.any(Function),
      );
    });

    // 【補足】環境ステータス（Node のバージョンなどの診断セル）はデーモン側の statusProvider で作り、
    // ACP には問い合わせないこと。`DaemonWorkspaceServiceDeps['statusProvider']` はインデックスアクセス型で、
    // インターフェースの特定プロパティの型だけを取り出す書き方。
    it('getWorkspaceEnvStatus uses statusProvider instead of queryWorkspaceStatus', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValue({ v: 1, cells: [] });
      const statusProvider: DaemonWorkspaceServiceDeps['statusProvider'] = {
        getEnvStatus: vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/workspace',
          initialized: true,
          acpChannelLive: false,
          cells: [
            { kind: 'runtime', name: 'node', status: 'ok', present: true },
          ],
        }),
        getDaemonPreflightCells: vi.fn().mockResolvedValue([]),
      };
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          statusProvider,
        }),
      );

      const result = await svc.getWorkspaceEnvStatus(makeCtx());

      // Env status is daemon-local — queryWorkspaceStatus must NOT be called.
      // 環境ステータスはデーモンローカル — queryWorkspaceStatus を呼んではならない。
      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
      expect(statusProvider.getEnvStatus).toHaveBeenCalledWith(
        '/workspace',
        false,
      );
      expect(result.initialized).toBe(true);
    });

    // 【補足】statusProvider が無い場合のフォールバックでも acpChannelLive=false・initialized=true の
    // 形を保つこと。
    it('getWorkspaceEnvStatus fallback has acpChannelLive=false when no statusProvider', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(idle()),
        );
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          statusProvider: undefined,
        }),
      );

      const result = await svc.getWorkspaceEnvStatus(makeCtx());

      expect(result.acpChannelLive).toBe(false);
      expect(result.initialized).toBe(true);
    });

    // 【補足】プリフライト（起動前診断）は、デーモン側のセル（locality: daemon）と ACP 側のセル（locality: acp）を
    // 合成する。ACP 側はチャネルが生きているときだけ問い合わせる（子プロセスを無理に起動しない）こと。
    it('getWorkspacePreflightStatus queries ACP only when channel is live', async () => {
      const queryWorkspaceStatus = vi.fn().mockResolvedValue({
        cells: [{ kind: 'auth', status: 'ok', locality: 'acp' }],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          isChannelLive: () => true,
        }),
      );

      await svc.getWorkspacePreflightStatus(makeCtx());

      expect(queryWorkspaceStatus).toHaveBeenCalledWith(
        'qwen/status/workspace/preflight',
        expect.any(Function),
      );
    });

    // 【補足】statusProvider が例外を投げても、リクエストを失敗させずフォールバックのエンベロープを返すこと。
    it('getWorkspaceEnvStatus falls back to idle envelope when statusProvider throws', async () => {
      const statusProvider: DaemonWorkspaceServiceDeps['statusProvider'] = {
        getEnvStatus: vi.fn().mockRejectedValue(new Error('provider boom')),
        getDaemonPreflightCells: vi.fn().mockResolvedValue([]),
      };
      const svc = createDaemonWorkspaceService(
        makeDeps({
          statusProvider,
          boundWorkspace: '/ws',
          isChannelLive: () => true,
        }),
      );

      const result = await svc.getWorkspaceEnvStatus(makeCtx());

      expect(result.workspaceCwd).toBe('/ws');
      expect(result.acpChannelLive).toBe(true);
      expect(result.initialized).toBe(true);
    });

    // 【補足】デーモン側セルの生成が失敗しても全体は失敗させず、デーモン側セルだけ空にして ACP 側の
    // プレースホルダーセルは残すこと（部分的な失敗で診断画面全体が消えないようにする）。
    it('getWorkspacePreflightStatus falls back to empty daemon cells when getDaemonPreflightCells throws', async () => {
      const statusProvider: DaemonWorkspaceServiceDeps['statusProvider'] = {
        getEnvStatus: vi.fn().mockResolvedValue({ v: 1, cells: [] }),
        getDaemonPreflightCells: vi
          .fn()
          .mockRejectedValue(new Error('daemon cells boom')),
      };
      const svc = createDaemonWorkspaceService(
        makeDeps({
          statusProvider,
          boundWorkspace: '/ws',
          isChannelLive: () => false,
        }),
      );

      const result = await svc.getWorkspacePreflightStatus(makeCtx());

      // Daemon cells failed → no daemon-locality cells in the result.
      // デーモン側セルが失敗 → 結果に locality が daemon のセルは含まれない。
      const daemonCells = result.cells.filter((c) => c.locality === 'daemon');
      expect(daemonCells).toHaveLength(0);
      // ACP idle cells should still be present (channel is not live).
      // ACP のアイドル用セルは引き続き含まれるはず（チャネルが生きていないため）。
      expect(result.cells.length).toBeGreaterThan(0);
    });

    // 【補足】ACP への問い合わせが失敗したら例外を投げず、errors 配列に kind: 'preflight' の
    // エラー項目（元のメッセージ入り）を載せて返すこと。`!` は非 null アサーション（undefined でないと断言）。
    it('getWorkspacePreflightStatus builds error entry when ACP query throws', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockRejectedValue(new Error('acp channel down'));
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          isChannelLive: () => true,
        }),
      );

      const result = await svc.getWorkspacePreflightStatus(makeCtx());

      expect(result.errors).toBeDefined();
      expect(result.errors!.length).toBeGreaterThan(0);
      expect(result.errors![0]!.kind).toBe('preflight');
      expect(result.errors![0]!.status).toBe('error');
      expect(result.errors![0]!.error).toContain('acp channel down');
    });

    // 【補足】チャネルが無いときは ACP に問い合わせず、ACP 側の 6 項目がすべて not_started の
    // プレースホルダーセルとして返ること（UI が「未起動」と表示できるようにする）。
    it('getWorkspacePreflightStatus idle fallback includes ACP placeholder cells', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockImplementation((_m: string, idle: () => unknown) =>
          Promise.resolve(idle()),
        );
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          isChannelLive: () => false,
        }),
      );

      const result = await svc.getWorkspacePreflightStatus(makeCtx());

      expect(result.acpChannelLive).toBe(false);
      // When no statusProvider is given, daemon cells are empty; only ACP idle cells.
      // statusProvider が与えられていない場合、デーモン側セルは空で、ACP のアイドル用セルだけになる。
      const acpCells = result.cells.filter((c) => c.locality === 'acp');
      expect(acpCells.length).toBe(6);
      expect(acpCells.every((c) => c.status === 'not_started')).toBe(true);
      // queryWorkspaceStatus should NOT be called when channel is not live.
      // チャネルが生きていないときは queryWorkspaceStatus を呼んではならない。
      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
    });
  });

  // 【補足】ツール（Bash, Read, WebSearch など）の有効/無効切り替え。設定への保存は注入された
  // persistDisabledTools に任せ、成功後に 'tool_toggled' イベントを発行する。
  describe('setWorkspaceToolEnabled', () => {
    // 【補足】保存関数に束縛ワークスペース・ツール名・有効フラグ・世代チェック関数（ここでは undefined）が渡ること。
    it('calls persistDisabledTools with workspace, toolName, and enabled', async () => {
      const persistDisabledTools = vi.fn().mockResolvedValue(undefined);
      const svc = createDaemonWorkspaceService(
        makeDeps({
          persistDisabledTools,
          boundWorkspace: '/my/workspace',
        }),
      );

      await svc.setWorkspaceToolEnabled(makeCtx(), 'Bash', false);

      expect(persistDisabledTools).toHaveBeenCalledWith(
        '/my/workspace',
        'Bash',
        false,
        undefined,
      );
    });

    // 【補足】発行イベントに操作元クライアント ID が載ること（他クライアントの UI 同期と自分起因の判別に使う）。
    it('publishes tool_toggled event with originatorClientId', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({ publishWorkspaceEvent }),
      );

      await svc.setWorkspaceToolEnabled(
        makeCtx({ originatorClientId: 'c-42' }),
        'Read',
        true,
      );

      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'tool_toggled',
        data: { toolName: 'Read', enabled: true },
        originatorClientId: 'c-42',
      });
    });

    // 【補足】戻り値（HTTP 応答本文になる）がツール名と有効状態であること。
    it('returns the toolName and enabled state', async () => {
      const svc = createDaemonWorkspaceService(makeDeps());

      const result = await svc.setWorkspaceToolEnabled(
        makeCtx(),
        'WebSearch',
        false,
      );

      expect(result).toEqual({ toolName: 'WebSearch', enabled: false });
    });

    // 【補足】保存に失敗したらエラーを伝播し、実際には変わっていない状態をイベントで通知しないこと。
    it('does not publish toggle event when persistDisabledTools rejects', async () => {
      const persistDisabledTools = vi
        .fn()
        .mockRejectedValue(new Error('disk full'));
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({ persistDisabledTools, publishWorkspaceEvent }),
      );

      await expect(
        svc.setWorkspaceToolEnabled(makeCtx(), 'Bash', false),
      ).rejects.toThrow('disk full');
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });

    // 【補足】保存の await 中にランタイム世代が閉じた（ワークスペースランタイムの停止・入れ替え）場合、
    // 保存後の世代チェック（assertGenerationOpen）で中断し、閉じた世代のイベントを発行しないこと。
    it('does not publish after persistence closes the runtime generation', async () => {
      let generationOpen = true;
      const assertGenerationOpen = () => {
        if (!generationOpen) throw new Error('generation closed');
      };
      const persistDisabledTools = vi.fn(async () => {
        generationOpen = false;
      });
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          assertGenerationOpen,
          persistDisabledTools,
          publishWorkspaceEvent,
        }),
      );

      await expect(
        svc.setWorkspaceToolEnabled(makeCtx(), 'Bash', false),
      ).rejects.toThrow('generation closed');
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });
  });

  // 【補足】単一スキルの有効/無効切り替え。処理の流れ（index.ts の setWorkspaceSkillEnabled）:
  // 1. persistDisabledSkills で設定（skills.disabled / skills.enabled）へ保存
  // 2. スキル一覧のキャッシュとデーモン側プロバイダーのキャッシュを無効化
  // 3. 変更があり ACP チャネルが生きていれば 'qwen/control/workspace/skills/refresh' で全セッションへ反映
  // 4. 反映結果（activation）付きの settings_changed イベントを発行
  // activation の意味: applied=反映済み / deferred=子プロセスが無く次回起動時に反映 /
  // reconciling=別のコーディネーターが反映を担当 / partial=一部セッションの反映に失敗。
  describe('setWorkspaceSkillEnabled', () => {
    // 【補足】ステータス照会用のスキル 1 件を作るヘルパーと、それを返す queryWorkspaceStatus モックのヘルパー。
    const skillStatus = (
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      kind: 'skill',
      status: 'ok',
      name: 'review',
      description: 'Review changed code',
      level: 'bundled',
      modelInvocable: true,
      ...overrides,
    });
    const statusQuery = (skill = skillStatus()) =>
      vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills: [skill],
      });

    // 【補足】正常系: 要求されたスキル名（大文字小文字混在の 'ReViEw' も正規化せずそのまま）で保存し、
    // キャッシュを無効化し、全セッションを reason: 'settings' で再読み込みして activation: 'applied' を返し、
    // 保存後の skills.disabled の値と反映結果を載せたイベントを発行すること。
    it('uses the requested skill name and refreshes every active session', async () => {
      const invalidate = vi.fn();
      const workspaceSkillsStatusProvider = Object.assign(vi.fn(), {
        invalidate,
      });
      const persistDisabledSkills = vi.fn().mockResolvedValue({
        changed: true,
        disabled: ['review'],
      });
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        sessionsRefreshed: 2,
        sessionsFailed: 0,
      });
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          workspaceSkillsStatusProvider,
          persistDisabledSkills,
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      const result = await svc.setWorkspaceSkillEnabled(
        makeCtx({ originatorClientId: 'client-1' }),
        'ReViEw',
        false,
      );

      expect(persistDisabledSkills).toHaveBeenCalledWith(
        '/workspace',
        'ReViEw',
        false,
        undefined,
      );
      expect(invalidate).toHaveBeenCalledWith('/workspace');
      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/skills/refresh',
        { cwd: '/workspace', reason: 'settings' },
      );
      expect(result).toEqual({
        skillName: 'ReViEw',
        enabled: false,
        changed: true,
        activation: 'applied',
        sessionsRefreshed: 2,
        sessionsFailed: 0,
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        skillToggleSettingsChanged({
          key: 'skills.disabled',
          value: ['review'],
          skills: [{ name: 'ReViEw', enabled: false }],
          activation: 'applied',
          sessionsRefreshed: 2,
          sessionsFailed: 0,
        }),
      );
    });

    // 【補足】refreshRuntime: false の指定時は ACP への再読み込みを自分では行わず（呼び出し元の
    // コーディネーターに任せ）、activation: 'reconciling' を返して同じ値をイベントにも載せること。
    it('leaves runtime refresh to the coordinator when requested', async () => {
      const invalidate = vi.fn();
      const invokeWorkspaceCommand = vi.fn();
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          workspaceSkillsStatusProvider: Object.assign(vi.fn(), { invalidate }),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false, {
          refreshRuntime: false,
        }),
      ).resolves.toMatchObject({ activation: 'reconciling' });
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(invalidate).toHaveBeenCalledWith('/workspace');
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            mutation: expect.objectContaining({ activation: 'reconciling' }),
          }),
        }),
      );
    });

    // 【補足】設定が変わらなかった（changed: false）場合は、既に反映済みとみなして 'applied' を返し、
    // 再読み込みもしないこと。
    it('reports a live no-op as applied without refreshing', async () => {
      const invokeWorkspaceCommand = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: false,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false, {
          refreshRuntime: false,
        }),
      ).resolves.toMatchObject({ activation: 'applied' });
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
    });

    // 【補足】1 回の操作で複数キー（skills.disabled と skills.enabled）が変わると 2 つのイベントが出るが、
    // それらは同じ mutation.id を共有し、別のリクエストでは新しい ID になること。
    // クライアントが「同じ操作に由来するイベント」をまとめて扱えるようにするため。
    it('shares mutation ids within a request and renews them across requests', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: [],
            settingsChanges: [
              { key: 'skills.disabled', value: undefined },
              { key: 'skills.enabled', value: ['review'] },
            ],
          }),
          publishWorkspaceEvent,
          isChannelLive: () => false,
        }),
      );

      await svc.setWorkspaceSkillEnabled(makeCtx(), 'review', true);
      await svc.setWorkspaceSkillEnabled(makeCtx(), 'review', true);

      const mutationIds = publishWorkspaceEvent.mock.calls.map(
        ([event]) => event.data.mutation.id,
      );
      expect(mutationIds).toHaveLength(4);
      expect(mutationIds[0]).toBe(mutationIds[1]);
      expect(mutationIds[2]).toBe(mutationIds[3]);
      expect(mutationIds[0]).not.toBe(mutationIds[2]);
    });

    // 【補足】セッション再読み込みの最中にステータスを読むと古い一覧（oldStatus）が返るが、それを
    // キャッシュとして残さないこと。再読み込み完了後の読み取りでは改めて問い合わせて無効化済みの
    // newStatus を返す。vi.waitFor は条件を満たすまで繰り返し評価して待つヘルパー。
    it('does not retain a status snapshot read while a settings refresh is in flight', async () => {
      const refresh = deferred<{
        sessionsRefreshed: number;
        sessionsFailed: number;
      }>();
      const oldSkill: ServeWorkspaceSkillsStatus['skills'][number] = {
        kind: 'skill',
        status: 'ok',
        name: 'review',
        description: 'Review changed code',
        level: 'bundled',
        modelInvocable: true,
      };
      const oldStatus: ServeWorkspaceSkillsStatus = {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills: [oldSkill],
      };
      const newStatus: ServeWorkspaceSkillsStatus = {
        ...oldStatus,
        skills: [
          {
            ...oldSkill,
            status: 'disabled',
            disabledReason: 'hard',
          },
        ],
      };
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValueOnce(oldStatus)
        .mockResolvedValueOnce(newStatus);
      const invokeWorkspaceCommand = vi.fn(
        () => refresh.promise,
      ) as unknown as InvokeWorkspaceCommandFn;
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand,
          isChannelLive: () => true,
        }),
      );

      const toggle = svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false);
      await vi.waitFor(() =>
        expect(invokeWorkspaceCommand).toHaveBeenCalledOnce(),
      );

      await expect(
        svc.getWorkspaceSkillsStatus(makeCtx()),
      ).resolves.toMatchObject(oldStatus);
      refresh.resolve({ sessionsRefreshed: 1, sessionsFailed: 0 });
      await toggle;

      await expect(
        svc.getWorkspaceSkillsStatus(makeCtx()),
      ).resolves.toMatchObject(newStatus);
      expect(queryWorkspaceStatus).toHaveBeenCalledTimes(2);
    });

    // 【補足】既定で無効なスキルを有効化する場合、skills.disabled から外すだけでなく skills.enabled に
    // 明示的な上書きとして記録され、そのキーの settings_changed が発行されること。
    it('publishes an explicit enabled override for a default-disabled skill', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['orphan'],
            settingsChanges: [{ key: 'skills.enabled', value: ['review'] }],
          }),
          invokeWorkspaceCommand: vi.fn().mockResolvedValue({
            sessionsRefreshed: 1,
            sessionsFailed: 0,
          }),
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', true),
      ).resolves.toMatchObject({
        skillName: 'review',
        enabled: true,
        activation: 'applied',
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        skillToggleSettingsChanged({
          key: 'skills.enabled',
          value: ['review'],
          skills: [{ name: 'review', enabled: true }],
          activation: 'applied',
          sessionsRefreshed: 1,
          sessionsFailed: 0,
        }),
      );
    });

    // 【補足】再読み込みで 1 セッション成功・1 セッション失敗なら activation: 'partial' とし、件数を
    // 結果とイベントの両方に載せること。
    it('reports partial activation when a session refresh fails', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand: vi.fn().mockResolvedValue({
            sessionsRefreshed: 1,
            sessionsFailed: 1,
          }),
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false),
      ).resolves.toMatchObject({
        activation: 'partial',
        sessionsRefreshed: 1,
        sessionsFailed: 1,
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        skillToggleSettingsChanged({
          key: 'skills.disabled',
          value: ['review'],
          skills: [{ name: 'review', enabled: false }],
          activation: 'partial',
          sessionsRefreshed: 1,
          sessionsFailed: 1,
        }),
      );
    });

    // 【補足】2 つのケースで 'deferred'（次回起動時に反映）になること:
    // (1) 子プロセスが無い → 再読み込みコマンド自体を送らない
    // (2) 再読み込み中にチャネルが閉じた（BridgeChannelClosedError）→ 失敗扱いにしない
    it('defers refresh when no child exists or the child closes mid-refresh', async () => {
      const noChildCommand = vi.fn();
      const noChild = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand: noChildCommand,
          isChannelLive: () => false,
        }),
      );
      await expect(
        noChild.setWorkspaceSkillEnabled(makeCtx(), 'review', false),
      ).resolves.toMatchObject({
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });
      expect(noChildCommand).not.toHaveBeenCalled();

      const closedChild = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand: vi
            .fn()
            .mockRejectedValue(
              new BridgeChannelClosedError('mid-request (workspace status)'),
            ),
          isChannelLive: () => true,
        }),
      );
      await expect(
        closedChild.setWorkspaceSkillEnabled(makeCtx(), 'review', false),
      ).resolves.toMatchObject({
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });
    });

    // 【補足】子プロセスはあるがセッションが無い（SessionNotFoundError）場合も 'deferred' とすること。
    it('defers refresh when the child reports no session', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand: vi
            .fn()
            .mockRejectedValue(new SessionNotFoundError('session-1')),
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false),
      ).resolves.toMatchObject({
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });
    });

    // 【補足】想定外のエラー（タイムアウト等）では、設定の保存は成功しているので操作全体は失敗させず、
    // 'partial'（失敗 1 件）として報告すること。
    it('reports partial activation on an unexpected refresh error', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: true,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand: vi
            .fn()
            .mockRejectedValue(new Error('network timeout')),
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false),
      ).resolves.toMatchObject({
        activation: 'partial',
        sessionsRefreshed: 0,
        sessionsFailed: 1,
      });
    });

    // 【補足】冪等（idempotent）な操作＝既にその状態だった場合は、再読み込みもイベント発行もしないこと。
    it('does not refresh or publish an idempotent mutation', async () => {
      const invokeWorkspaceCommand = vi.fn();
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi.fn().mockResolvedValue({
            changed: false,
            disabled: ['review'],
          }),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false),
      ).resolves.toMatchObject({ changed: false, activation: 'applied' });
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });

    // 【補足】切り替えはランタイムのスキル一覧を参照せず、要求された名前でそのまま保存すること。
    // まだインストールされていないスキル（future-skill）も事前に無効化でき、ランタイムが落ちていても動く。
    it('persists by requested name without reading the runtime Skill catalog', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockRejectedValue(new Error('runtime unavailable'));
      const persistDisabledSkills = vi.fn().mockResolvedValue({
        changed: true,
        disabled: ['future-skill'],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          persistDisabledSkills,
          isChannelLive: () => false,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'future-skill', false),
      ).resolves.toMatchObject({
        skillName: 'future-skill',
        enabled: false,
        changed: true,
      });
      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
      expect(persistDisabledSkills).toHaveBeenCalledWith(
        '/workspace',
        'future-skill',
        false,
        undefined,
      );
    });

    // 【補足】未知・非表示・非アクティブな拡張機能のスキル名でも検証エラーにせず保存すること
    // （ステータス照会は一度も呼ばれない）。
    it('does not validate unknown, hidden, or inactive Extension names', async () => {
      const queryWorkspaceStatus = vi.fn();
      const persistDisabledSkills = vi.fn().mockResolvedValue({
        changed: false,
        disabled: [],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ queryWorkspaceStatus, persistDisabledSkills }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'missing', false),
      ).resolves.toMatchObject({ skillName: 'missing', enabled: false });
      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'hidden', false),
      ).resolves.toMatchObject({ skillName: 'hidden', enabled: false });
      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'inactive', true),
      ).resolves.toMatchObject({ skillName: 'inactive', enabled: true });

      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
      expect(persistDisabledSkills.mock.calls).toEqual([
        ['/workspace', 'missing', false, undefined],
        ['/workspace', 'hidden', false, undefined],
        ['/workspace', 'inactive', true, undefined],
      ]);
    });

    // 【補足】ランタイム上は disabledReason 無しで disabled の拡張機能スキル（旧形式の「非アクティブ拡張」）でも、
    // そこから「切り替え不可」と推論して拒否せず、通常どおり保存すること。
    it('does not infer a legacy inactive Extension from runtime status', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        const queryWorkspaceStatus = statusQuery(
          skillStatus({
            status: 'disabled',
            disabledReason: undefined,
            level: 'extension',
            extensionName: 'review-ext',
          }),
        );
        const persistDisabledSkills = vi.fn().mockResolvedValue({
          changed: false,
          disabled: [],
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({
            boundWorkspace: workspace,
            queryWorkspaceStatus,
            persistDisabledSkills,
          }),
        );
        await expect(
          svc.setWorkspaceSkillEnabled(makeCtx(), 'review', true),
        ).resolves.toMatchObject({ skillName: 'review', enabled: true });
        expect(queryWorkspaceStatus).not.toHaveBeenCalled();
        expect(persistDisabledSkills).toHaveBeenCalledWith(
          workspace,
          'review',
          true,
          undefined,
        );
      });
    });

    // 【補足】設定ファイル（skills.disabled）で無効化されている拡張機能スキルを、有効へ戻せること。
    it('allows toggling a legacy extension skill that is disabled by settings', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        await writeJson(
          path.join(workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
          { skills: { disabled: ['review'] } },
        );
        const persistDisabledSkills = vi.fn().mockResolvedValue({
          changed: true,
          disabled: [],
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({
            boundWorkspace: workspace,
            queryWorkspaceStatus: statusQuery(
              skillStatus({
                status: 'disabled',
                disabledReason: undefined,
                level: 'extension',
                extensionName: 'review-ext',
              }),
            ),
            persistDisabledSkills,
            isChannelLive: () => false,
          }),
        );
        await expect(
          svc.setWorkspaceSkillEnabled(makeCtx(), 'review', true),
        ).resolves.toMatchObject({
          skillName: 'review',
          enabled: true,
          changed: true,
        });
        expect(persistDisabledSkills).toHaveBeenCalledWith(
          workspace,
          'review',
          true,
          undefined,
        );
      });
    });

    // 【補足】保存が失敗したらエラーを伝播し、再読み込みもイベント発行もしないこと。
    it('does not refresh or publish when persistence fails', async () => {
      const invokeWorkspaceCommand = vi.fn();
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: statusQuery(),
          persistDisabledSkills: vi
            .fn()
            .mockRejectedValue(new Error('disk full')),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillEnabled(makeCtx(), 'review', false),
      ).rejects.toThrow('disk full');
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });
  });

  // 【補足】複数スキルの一括切り替え（setWorkspaceSkillsEnabled）。persistDisabledSkillsBatch で 1 回だけ保存し、
  // 変更があれば 1 回だけセッション再読み込みを行い、要求順どおりの results（各スキルの結果）と
  // errors を返す。単一版と同じ activation の規則に従う。
  describe('setWorkspaceSkillsEnabled', () => {
    // 【補足】ランタイムのスキル一覧の固定データ。通常（review, deploy）、非表示（hidden）、
    // 非アクティブ拡張（inactive）、ロック済み（locked: ユーザースコープで強制無効）、
    // 旧形式の非アクティブ拡張（legacy-inactive: disabledReason 無し）を含む。
    // 各要素の `as const` は文字列をリテラル型として扱わせ、ServeWorkspaceSkillsStatus の型に合わせるため。
    const skills = [
      {
        kind: 'skill' as const,
        status: 'ok' as const,
        name: 'review',
        description: 'Review changed code',
        level: 'bundled' as const,
        modelInvocable: true,
      },
      {
        kind: 'skill' as const,
        status: 'ok' as const,
        name: 'deploy',
        description: 'Deploy code',
        level: 'bundled' as const,
        modelInvocable: true,
      },
      {
        kind: 'skill' as const,
        status: 'ok' as const,
        name: 'hidden',
        description: 'Hidden skill',
        level: 'bundled' as const,
        modelInvocable: true,
        userInvocable: false,
      },
      {
        kind: 'skill' as const,
        status: 'disabled' as const,
        name: 'inactive',
        description: 'Inactive extension skill',
        level: 'extension' as const,
        extensionName: 'demo',
        modelInvocable: true,
        disabledReason: 'inactive_extension' as const,
      },
      {
        kind: 'skill' as const,
        status: 'disabled' as const,
        name: 'locked',
        description: 'Locked skill',
        level: 'bundled' as const,
        modelInvocable: true,
        disabledReason: 'hard' as const,
        lockedScope: 'user' as const,
      },
      {
        kind: 'skill' as const,
        status: 'disabled' as const,
        name: 'legacy-inactive',
        description: 'Legacy inactive extension skill',
        level: 'extension' as const,
        extensionName: 'demo',
        modelInvocable: true,
      },
    ];

    // 【補足】未インストールのスキルを有効化する要求は、エラーではなく「変更なし（changed: false）」の
    // 冪等な結果として受け付けること。
    it('accepts enabling a Skill before installation as an idempotent result', async () => {
      const persistDisabledSkillsBatch = vi.fn().mockResolvedValue({
        outcomes: [{ skillName: 'future-skill', changed: false }],
        settingsChanges: [],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch,
          isChannelLive: () => false,
        }),
      );

      await expect(
        svc.setWorkspaceSkillsEnabled(makeCtx(), ['future-skill'], true),
      ).resolves.toMatchObject({
        results: [{ skillName: 'future-skill', enabled: true, changed: false }],
        errors: [],
      });
      expect(persistDisabledSkillsBatch).toHaveBeenCalledWith(
        '/workspace',
        ['future-skill'],
        true,
        undefined,
      );
    });

    // 【補足】一括版もランタイムのスキル一覧を読まず、要求された全名前をそのまま保存すること。
    it('persists every requested name without reading the runtime Skill catalog', async () => {
      const queryWorkspaceStatus = vi
        .fn()
        .mockRejectedValue(new Error('runtime unavailable'));
      const persistDisabledSkillsBatch = vi.fn().mockResolvedValue({
        outcomes: [
          { skillName: 'hidden', changed: true },
          { skillName: 'inactive', changed: true },
        ],
        settingsChanges: [
          { key: 'skills.disabled', value: ['hidden', 'inactive'] },
        ],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          persistDisabledSkillsBatch,
          isChannelLive: () => false,
        }),
      );

      await expect(
        svc.setWorkspaceSkillsEnabled(makeCtx(), ['hidden', 'inactive'], false),
      ).resolves.toMatchObject({
        results: [
          { skillName: 'hidden', enabled: false, changed: true },
          { skillName: 'inactive', enabled: false, changed: true },
        ],
        errors: [],
      });
      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
      expect(persistDisabledSkillsBatch).toHaveBeenCalledWith(
        '/workspace',
        ['hidden', 'inactive'],
        false,
        undefined,
      );
    });

    // 【補足】保存結果（outcomes）の順序が要求順と異なっても、results は要求順に並べ直されること。
    // 保存と再読み込みはそれぞれ 1 回だけ行われ、ランタイム一覧は読まないため locked / missing 等も
    // エラーにならず、イベントも 1 回だけ（全スキル分をまとめて）発行されることを確認する。
    it('persists and refreshes once while preserving ordered target outcomes', async () => {
      const queryWorkspaceStatus = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills,
      });
      const persistDisabledSkillsBatch = vi.fn().mockResolvedValue({
        outcomes: [
          { skillName: 'deploy', changed: true },
          { skillName: 'locked', changed: true },
          { skillName: 'inactive', changed: true },
          { skillName: 'hidden', changed: true },
          { skillName: 'missing', changed: true },
          { skillName: 'Review', changed: true },
        ],
        settingsChanges: [
          {
            key: 'skills.disabled',
            value: [
              'Review',
              'missing',
              'hidden',
              'inactive',
              'locked',
              'deploy',
            ],
          },
        ],
      });
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        sessionsRefreshed: 2,
        sessionsFailed: 0,
      });
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          persistDisabledSkillsBatch,
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      const result = await svc.setWorkspaceSkillsEnabled(
        makeCtx({ originatorClientId: 'client-1' }),
        ['Review', 'missing', 'hidden', 'inactive', 'locked', 'deploy'],
        false,
      );

      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
      expect(persistDisabledSkillsBatch).toHaveBeenCalledOnce();
      expect(persistDisabledSkillsBatch).toHaveBeenCalledWith(
        '/workspace',
        ['Review', 'missing', 'hidden', 'inactive', 'locked', 'deploy'],
        false,
        undefined,
      );
      expect(invokeWorkspaceCommand).toHaveBeenCalledOnce();
      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/skills/refresh',
        { cwd: '/workspace', reason: 'settings' },
      );
      expect(result).toEqual({
        enabled: false,
        activation: 'applied',
        sessionsRefreshed: 2,
        sessionsFailed: 0,
        results: [
          { skillName: 'Review', enabled: false, changed: true },
          { skillName: 'missing', enabled: false, changed: true },
          { skillName: 'hidden', enabled: false, changed: true },
          { skillName: 'inactive', enabled: false, changed: true },
          { skillName: 'locked', enabled: false, changed: true },
          { skillName: 'deploy', enabled: false, changed: true },
        ],
        errors: [],
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledOnce();
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        skillToggleSettingsChanged({
          key: 'skills.disabled',
          value: [
            'Review',
            'missing',
            'hidden',
            'inactive',
            'locked',
            'deploy',
          ],
          skills: [
            { name: 'Review', enabled: false },
            { name: 'missing', enabled: false },
            { name: 'hidden', enabled: false },
            { name: 'inactive', enabled: false },
            { name: 'locked', enabled: false },
            { name: 'deploy', enabled: false },
          ],
          activation: 'applied',
          sessionsRefreshed: 2,
          sessionsFailed: 0,
        }),
      );
    });

    // 【補足】一括保存そのものが失敗したら、バッチ全体を失敗させ、再読み込みもイベントもしないこと。
    it('fails the whole batch when persistence fails unexpectedly', async () => {
      const invokeWorkspaceCommand = vi.fn();
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi
            .fn()
            .mockRejectedValue(new Error('disk full')),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillsEnabled(makeCtx(), ['review'], false),
      ).rejects.toThrow('disk full');
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });

    // 【補足】保存層が要求した対象（deploy）の結果を返さなかった場合は、内部の不整合として
    // バッチ全体をエラーにすること（結果を推測で埋めない）。
    it('fails the whole batch when a persisted outcome is missing for a valid target', async () => {
      const invokeWorkspaceCommand = vi.fn();
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [],
          }),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillsEnabled(makeCtx(), ['review', 'deploy'], false),
      ).rejects.toThrow('Missing persisted Skill batch outcome: deploy');
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });

    // 【補足】非表示・非アクティブ拡張のスキル名も検証エラーにせず保存し、チャネルが無いので 'deferred' になること。
    it('persists hidden and inactive Extension names without validation errors', async () => {
      const queryWorkspaceStatus = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills,
      });
      const persistDisabledSkillsBatch = vi.fn().mockResolvedValue({
        outcomes: [
          { skillName: 'hidden', changed: true },
          { skillName: 'inactive', changed: true },
        ],
        settingsChanges: [],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          persistDisabledSkillsBatch,
          isChannelLive: () => false,
        }),
      );

      await expect(
        svc.setWorkspaceSkillsEnabled(makeCtx(), ['hidden', 'inactive'], false),
      ).resolves.toMatchObject({
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        results: [
          { skillName: 'hidden', enabled: false, changed: true },
          { skillName: 'inactive', enabled: false, changed: true },
        ],
        errors: [],
      });
      expect(queryWorkspaceStatus).not.toHaveBeenCalled();
      expect(persistDisabledSkillsBatch).toHaveBeenCalledWith(
        '/workspace',
        ['hidden', 'inactive'],
        false,
        undefined,
      );
    });

    // 【補足】旧形式の非アクティブ拡張スキルも、単一切り替えと同じく推論による拒否をせず保存すること。
    it('persists a legacy inactive Extension name like the single-toggle path', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        const queryWorkspaceStatus = vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: workspace,
          initialized: true,
          skills,
        });
        const persistDisabledSkillsBatch = vi.fn().mockResolvedValue({
          outcomes: [{ skillName: 'legacy-inactive', changed: true }],
          settingsChanges: [],
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({
            boundWorkspace: workspace,
            queryWorkspaceStatus,
            persistDisabledSkillsBatch,
          }),
        );

        await expect(
          svc.setWorkspaceSkillsEnabled(makeCtx(), ['legacy-inactive'], false),
        ).resolves.toMatchObject({
          results: [
            {
              skillName: 'legacy-inactive',
              enabled: false,
              changed: true,
            },
          ],
          errors: [],
        });
        expect(queryWorkspaceStatus).not.toHaveBeenCalled();
        expect(persistDisabledSkillsBatch).toHaveBeenCalledWith(
          workspace,
          ['legacy-inactive'],
          false,
          undefined,
        );
      });
    });

    // 【補足】設定で無効化された旧形式の拡張スキルを、一括版でも有効へ戻せること。
    it('allows batch-toggling a legacy extension skill disabled by settings', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        await writeJson(
          path.join(workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
          { skills: { disabled: ['legacy-inactive'] } },
        );
        const persistDisabledSkillsBatch = vi.fn().mockResolvedValue({
          outcomes: [{ skillName: 'legacy-inactive', changed: true }],
          settingsChanges: [{ key: 'skills.disabled', value: undefined }],
        });
        const svc = createDaemonWorkspaceService(
          makeDeps({
            boundWorkspace: workspace,
            queryWorkspaceStatus: vi.fn().mockResolvedValue({
              v: 1,
              workspaceCwd: workspace,
              initialized: true,
              skills,
            }),
            persistDisabledSkillsBatch,
            isChannelLive: () => false,
          }),
        );

        await expect(
          svc.setWorkspaceSkillsEnabled(makeCtx(), ['legacy-inactive'], true),
        ).resolves.toMatchObject({
          enabled: true,
          results: [
            { skillName: 'legacy-inactive', enabled: true, changed: true },
          ],
          errors: [],
        });
        expect(persistDisabledSkillsBatch).toHaveBeenCalledWith(
          workspace,
          ['legacy-inactive'],
          true,
          undefined,
        );
      });
    });

    // 【補足】enabled: true が保存・結果・イベントの全部に正しく伝わること。skills.disabled の値が
    // undefined（キー削除）になるケースもそのままイベントに載る。
    it('passes enabled:true through to persistence, results, and events', async () => {
      const publishWorkspaceEvent = vi.fn();
      const persistDisabledSkillsBatch = vi.fn().mockResolvedValue({
        outcomes: [{ skillName: 'review', changed: true }],
        settingsChanges: [{ key: 'skills.disabled', value: undefined }],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch,
          publishWorkspaceEvent,
          isChannelLive: () => false,
        }),
      );

      const result = await svc.setWorkspaceSkillsEnabled(
        makeCtx({ originatorClientId: 'client-1' }),
        ['review'],
        true,
      );

      expect(persistDisabledSkillsBatch).toHaveBeenCalledWith(
        '/workspace',
        ['review'],
        true,
        undefined,
      );
      expect(result).toMatchObject({
        enabled: true,
        results: [{ skillName: 'review', enabled: true, changed: true }],
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledOnce();
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        skillToggleSettingsChanged({
          key: 'skills.disabled',
          value: undefined,
          skills: [{ name: 'review', enabled: true }],
          activation: 'deferred',
          sessionsRefreshed: 0,
          sessionsFailed: 0,
        }),
      );
    });

    // 【補足】保存層が返した settingsChanges の各エントリにつき 1 イベントを、その順序どおりに発行し、
    // 両イベントが同じ mutation.id を共有すること。toHaveBeenNthCalledWith(n, ...) は n 回目の呼び出しを検証する。
    it('publishes one settings_changed event per settingsChanges entry in order', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [
              { key: 'skills.disabled', value: undefined },
              { key: 'skills.enabled', value: ['review'] },
            ],
          }),
          publishWorkspaceEvent,
          isChannelLive: () => false,
        }),
      );

      await svc.setWorkspaceSkillsEnabled(
        makeCtx({ originatorClientId: 'client-1' }),
        ['review'],
        true,
      );

      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
      expect(publishWorkspaceEvent).toHaveBeenNthCalledWith(
        1,
        skillToggleSettingsChanged({
          key: 'skills.disabled',
          value: undefined,
          skills: [{ name: 'review', enabled: true }],
          activation: 'deferred',
          sessionsRefreshed: 0,
          sessionsFailed: 0,
        }),
      );
      expect(publishWorkspaceEvent).toHaveBeenNthCalledWith(
        2,
        skillToggleSettingsChanged({
          key: 'skills.enabled',
          value: ['review'],
          skills: [{ name: 'review', enabled: true }],
          activation: 'deferred',
          sessionsRefreshed: 0,
          sessionsFailed: 0,
        }),
      );
      const firstMutation = publishWorkspaceEvent.mock.calls[0]?.[0]?.data
        ?.mutation as { id?: string } | undefined;
      const secondMutation = publishWorkspaceEvent.mock.calls[1]?.[0]?.data
        ?.mutation as { id?: string } | undefined;
      expect(firstMutation?.id).toEqual(expect.any(String));
      expect(firstMutation?.id).toBe(secondMutation?.id);
    });

    // 【補足】一括版でも、(1) 一部セッションの反映失敗、(2) 想定外の再読み込みエラー、のどちらも
    // 'partial' として報告し、操作自体は成功扱いにすること。
    it('reports partial activation when the shared batch refresh fails', async () => {
      const publishWorkspaceEvent = vi.fn();
      const failedSessions = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [{ key: 'skills.disabled', value: ['review'] }],
          }),
          invokeWorkspaceCommand: vi.fn().mockResolvedValue({
            sessionsRefreshed: 1,
            sessionsFailed: 1,
          }),
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );
      await expect(
        failedSessions.setWorkspaceSkillsEnabled(makeCtx(), ['review'], false),
      ).resolves.toMatchObject({
        activation: 'partial',
        sessionsRefreshed: 1,
        sessionsFailed: 1,
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        skillToggleSettingsChanged({
          key: 'skills.disabled',
          value: ['review'],
          skills: [{ name: 'review', enabled: false }],
          activation: 'partial',
          sessionsRefreshed: 1,
          sessionsFailed: 1,
        }),
      );

      const unexpectedError = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [{ key: 'skills.disabled', value: ['review'] }],
          }),
          invokeWorkspaceCommand: vi
            .fn()
            .mockRejectedValue(new Error('network timeout')),
          isChannelLive: () => true,
        }),
      );
      await expect(
        unexpectedError.setWorkspaceSkillsEnabled(makeCtx(), ['review'], false),
      ).resolves.toMatchObject({
        activation: 'partial',
        sessionsRefreshed: 0,
        sessionsFailed: 1,
      });
    });

    // 【補足】一括版で 'deferred' になる 3 ケース: セッション不在（SessionNotFoundError）、
    // 再読み込み中のチャネル切断（BridgeChannelClosedError）、最初からチャネル無し（コマンド送信なし）。
    it('defers batch refresh when sessions or the channel disappear', async () => {
      const missingSession = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [{ key: 'skills.disabled', value: ['review'] }],
          }),
          invokeWorkspaceCommand: vi
            .fn()
            .mockRejectedValue(new SessionNotFoundError('session-1')),
          isChannelLive: () => true,
        }),
      );
      await expect(
        missingSession.setWorkspaceSkillsEnabled(makeCtx(), ['review'], false),
      ).resolves.toMatchObject({
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });

      const closedChannel = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [{ key: 'skills.disabled', value: ['review'] }],
          }),
          invokeWorkspaceCommand: vi
            .fn()
            .mockRejectedValue(
              new BridgeChannelClosedError('mid-request (batch toggle)'),
            ),
          isChannelLive: () => true,
        }),
      );
      await expect(
        closedChannel.setWorkspaceSkillsEnabled(makeCtx(), ['review'], false),
      ).resolves.toMatchObject({
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });

      const deadChannelCommand = vi.fn();
      const deadChannel = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [{ key: 'skills.disabled', value: ['review'] }],
          }),
          invokeWorkspaceCommand: deadChannelCommand,
          isChannelLive: () => false,
        }),
      );
      await expect(
        deadChannel.setWorkspaceSkillsEnabled(makeCtx(), ['review'], false),
      ).resolves.toMatchObject({
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });
      expect(deadChannelCommand).not.toHaveBeenCalled();
    });

    // 【補足】全対象が変更なしなら、再読み込みもイベントも行わず 'applied' を返すこと。
    it('does not refresh or publish when every batch target is unchanged', async () => {
      const invokeWorkspaceCommand = vi.fn();
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [
              { skillName: 'review', changed: false },
              { skillName: 'deploy', changed: false },
            ],
            settingsChanges: [],
          }),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillsEnabled(makeCtx(), ['review', 'deploy'], false),
      ).resolves.toMatchObject({
        activation: 'applied',
        sessionsRefreshed: 0,
      });
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });

    // 【補足】1 つでも変更があれば再読み込みとイベント発行を 1 回ずつ行い、イベントの skills には
    // 実際に変わったスキル（deploy）だけが載ること。
    it('refreshes and publishes when any batch target changed', async () => {
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        sessionsRefreshed: 1,
        sessionsFailed: 0,
      });
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace',
            initialized: true,
            skills,
          }),
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [
              { skillName: 'review', changed: false },
              { skillName: 'deploy', changed: true },
            ],
            settingsChanges: [{ key: 'skills.disabled', value: ['deploy'] }],
          }),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          isChannelLive: () => true,
        }),
      );

      await expect(
        svc.setWorkspaceSkillsEnabled(makeCtx(), ['review', 'deploy'], false),
      ).resolves.toMatchObject({
        activation: 'applied',
        results: [
          { skillName: 'review', enabled: false, changed: false },
          { skillName: 'deploy', enabled: false, changed: true },
        ],
      });
      expect(invokeWorkspaceCommand).toHaveBeenCalledOnce();
      expect(publishWorkspaceEvent).toHaveBeenCalledOnce();
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        skillToggleSettingsChanged({
          key: 'skills.disabled',
          value: ['deploy'],
          skills: [{ name: 'deploy', enabled: false }],
          activation: 'applied',
          sessionsRefreshed: 1,
          sessionsFailed: 0,
        }),
      );
    });

    // 【補足】一括切り替えで変更があった後は、単一版と同様にスキル一覧のキャッシュを捨て、
    // 次の読み取りで再問い合わせして変更後の状態（disabled）を返すこと。
    it('drops the cached skill snapshot after a changed batch like the single-toggle path', async () => {
      const beforeStatus = {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills,
      };
      const afterStatus = {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'disabled',
            name: 'review',
            description: 'Review changed code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      };
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValueOnce(beforeStatus)
        .mockResolvedValueOnce(afterStatus);
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [{ key: 'skills.disabled', value: ['review'] }],
          }),
          isChannelLive: () => false,
        }),
      );

      await expect(
        svc.getWorkspaceSkillsStatus(makeCtx()),
      ).resolves.toMatchObject(beforeStatus);
      await svc.setWorkspaceSkillsEnabled(makeCtx(), ['review'], false);
      await expect(
        svc.getWorkspaceSkillsStatus(makeCtx()),
      ).resolves.toMatchObject(afterStatus);
      expect(queryWorkspaceStatus).toHaveBeenCalledTimes(2);
    });

    // 【補足】一括版でも、再読み込み中に読んだ古い一覧をキャッシュとして残さないこと（単一版の同名テストと同じ観点）。
    it('does not retain a status snapshot read while a batch settings refresh is in flight', async () => {
      const refresh = deferred<{
        sessionsRefreshed: number;
        sessionsFailed: number;
      }>();
      const beforeStatus = {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills,
      };
      const afterStatus = {
        ...beforeStatus,
        skills: [
          {
            kind: 'skill',
            status: 'disabled',
            name: 'review',
            description: 'Review changed code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      };
      const queryWorkspaceStatus = vi
        .fn()
        .mockResolvedValueOnce(beforeStatus)
        .mockResolvedValueOnce(afterStatus);
      const invokeWorkspaceCommand = vi.fn(
        () => refresh.promise,
      ) as unknown as InvokeWorkspaceCommandFn;
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus,
          persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
            outcomes: [{ skillName: 'review', changed: true }],
            settingsChanges: [{ key: 'skills.disabled', value: ['review'] }],
          }),
          invokeWorkspaceCommand,
          isChannelLive: () => true,
        }),
      );

      const toggle = svc.setWorkspaceSkillsEnabled(
        makeCtx(),
        ['review'],
        false,
      );
      await vi.waitFor(() =>
        expect(invokeWorkspaceCommand).toHaveBeenCalledOnce(),
      );

      await expect(
        svc.getWorkspaceSkillsStatus(makeCtx()),
      ).resolves.toMatchObject(beforeStatus);
      refresh.resolve({ sessionsRefreshed: 1, sessionsFailed: 0 });
      await toggle;

      await expect(
        svc.getWorkspaceSkillsStatus(makeCtx()),
      ).resolves.toMatchObject(afterStatus);
      expect(queryWorkspaceStatus).toHaveBeenCalledTimes(2);
    });
  });

  // 【補足】リモートクライアントからの信頼状態変更「要求」。デーモンは自分で信頼状態を変えず、
  // trust_change_requested イベントを発行して運用者（ローカルの利用者）の操作を促すだけ。
  describe('requestWorkspaceTrustChange', () => {
    // 【補足】イベントに対象ワークスペース・希望状態・理由・発信元が載り、戻り値が
    // accepted: false / requiresOperatorAction: true（自動では受理しない）であること。
    it('publishes trust_change_requested with originatorClientId', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({ boundWorkspace: '/my/workspace', publishWorkspaceEvent }),
      );

      const result = await svc.requestWorkspaceTrustChange(
        makeCtx({ originatorClientId: 'c-42' }),
        { desiredState: 'untrusted', reason: 'remote user request' },
      );

      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'trust_change_requested',
        data: {
          workspaceCwd: '/my/workspace',
          desiredState: 'untrusted',
          reason: 'remote user request',
        },
        originatorClientId: 'c-42',
      });
      expect(result).toEqual({
        accepted: false,
        desiredState: 'untrusted',
        requiresOperatorAction: true,
      });
    });
  });

  // 【補足】スキルの手動再読み込み。ACP の skills/refresh を reason: 'all' で呼ぶ。
  describe('refreshWorkspaceSkills', () => {
    // 【補足】対象セッション指定が「省略」「空配列」「選択あり」の 3 通りで、省略時だけ sessionIds キーを
    // 送らない（空配列は空配列のまま送る）ことを検証する。it.each の $name はオブジェクトのプロパティを
    // テスト名に埋め込む書式。
    it.each([
      { name: 'omitted', sessionIds: undefined },
      { name: 'empty', sessionIds: [] },
      { name: 'selected', sessionIds: ['session-1'] },
    ])('passes $name selection to the ACP bridge', async ({ sessionIds }) => {
      const result = {
        sessionsRefreshed: 1,
        sessionsFailed: 0,
        configsRefreshed: 1,
        configsFailed: 0,
        reason: 'all',
      };
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue(result);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );
      await expect(
        svc.refreshWorkspaceSkills(makeCtx(), sessionIds),
      ).resolves.toEqual(result);
      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/skills/refresh',
        {
          cwd: '/workspace',
          reason: 'all',
          ...(sessionIds !== undefined ? { sessionIds } : {}),
        },
      );
    });
  });

  // 【補足】拡張機能の変更（インストール等）を各セッションへ反映させる処理。実処理は依存として注入される
  // refreshExtensionsForAllSessions コールバックに委ね、ACP コマンド（invokeWorkspaceCommand）は使わない。
  describe('refreshExtensionsForAllSessions', () => {
    // 【補足】指定セッションが見つからない（SessionNotFoundError）場合は、他のエラーのように
    // 「失敗 1 件」へ変換せず同じエラーを伝播すること（呼び出し元が 404 として扱えるようにするため【推測】）。
    // `rejects.toBe(error)` は同一インスタンスであることまで確認する。
    it('propagates a session lookup rejection from the refresh callback', async () => {
      const error = new SessionNotFoundError('session-gone');
      const refreshExtensionsForAllSessions = vi.fn().mockRejectedValue(error);
      const svc = createDaemonWorkspaceService(
        makeDeps({ refreshExtensionsForAllSessions }),
      );
      await expect(
        svc.refreshExtensionsForAllSessions(['session-1', 'session-gone']),
      ).rejects.toBe(error);
    });

    // 【補足】選択したセッション ID 一覧がそのままコールバックへ渡ること。
    it('passes selected sessions to the refresh callback', async () => {
      const refreshExtensionsForAllSessions = vi
        .fn()
        .mockResolvedValue({ refreshed: 1, failed: 0 });
      const svc = createDaemonWorkspaceService(
        makeDeps({ refreshExtensionsForAllSessions }),
      );
      await svc.refreshExtensionsForAllSessions(['session-1']);
      expect(refreshExtensionsForAllSessions).toHaveBeenCalledWith([
        'session-1',
      ]);
    });

    // 【補足】引数なしなら全セッション対象としてコールバックの結果をそのまま返し、ACP コマンドは送らないこと。
    it('delegates to the all-session refresh callback', async () => {
      const invokeWorkspaceCommand = vi.fn();
      const refreshExtensionsForAllSessions = vi
        .fn()
        .mockResolvedValue({ refreshed: 2, failed: 1 });
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand, refreshExtensionsForAllSessions }),
      );

      const result = await svc.refreshExtensionsForAllSessions();

      expect(result).toEqual({ refreshed: 2, failed: 1 });
      expect(refreshExtensionsForAllSessions).toHaveBeenCalledOnce();
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
    });

    // 【補足】コールバックが配線されていない構成では、例外ではなく「失敗 1 件」の結果を返すこと。
    it('returns a failed result when the refresh callback is not wired', async () => {
      const svc = createDaemonWorkspaceService(makeDeps());

      await expect(svc.refreshExtensionsForAllSessions()).resolves.toEqual({
        refreshed: 0,
        failed: 1,
      });
    });

    // 【補足】セッション不在以外のエラー（ブリッジ停止など）は「失敗 1 件」の結果に変換すること。
    it('returns a failed result when the refresh callback rejects', async () => {
      const refreshExtensionsForAllSessions = vi
        .fn()
        .mockRejectedValue(new Error('bridge down'));
      const svc = createDaemonWorkspaceService(
        makeDeps({ refreshExtensionsForAllSessions }),
      );

      await expect(svc.refreshExtensionsForAllSessions()).resolves.toEqual({
        refreshed: 0,
        failed: 1,
      });
    });
  });

  // 【補足】ACP 子プロセスの事前起動（preheat）。最初のプロンプト送信時の待ち時間を減らすため、
  // クライアントが先に子プロセスを立ち上げておく操作。結果は { ready, channelLive, reason?, error?, durationMs } 形式で返り、
  // タイムアウト・失敗・並行呼び出し・ログ出力（秘密情報の除去を含む）を検証する。
  describe('preheatAcpChild', () => {
    // 【補足】preheat 成功後は、子プロセス起動前に取得したスキル一覧（local-review）を捨てて
    // 子プロセスから取り直す（child-review）こと。既に live だった場合も同様に再取得する。
    it.each([false, true])(
      're-reads the child inventory after successful preheat (already live: %s)',
      async (alreadyLive) => {
        let live = alreadyLive;
        const query = vi
          .fn()
          .mockResolvedValueOnce({
            v: 1,
            workspaceCwd: '/ws',
            initialized: true,
            skills: [{ name: 'local-review' }],
          })
          .mockResolvedValueOnce({
            v: 1,
            workspaceCwd: '/ws',
            initialized: true,
            skills: [{ name: 'child-review' }],
          });
        const svc = createDaemonWorkspaceService(
          makeDeps({
            queryWorkspaceStatus: query,
            isChannelLive: () => live,
            preheatAcpChild: async () => {
              live = true;
            },
          }),
        );
        expect((await svc.getWorkspaceSkillsStatus(makeCtx())).skills).toEqual([
          { name: 'local-review' },
        ]);
        await expect(svc.preheatAcpChild(makeCtx())).resolves.toMatchObject({
          ready: true,
        });
        expect((await svc.getWorkspaceSkillsStatus(makeCtx())).skills).toEqual([
          { name: 'child-review' },
        ]);
        expect(query).toHaveBeenCalledTimes(2);
      },
    );

    // 【補足】preheat ではデーモン側プロバイダーのキャッシュは維持し（ディスク上のスキルは変わらないため）、
    // 明示的なスキル再読み込みのときにだけ invalidate すること。
    it('keeps the daemon-local cache across a preheat and drops it on refresh', async () => {
      const invalidate = vi.fn();
      const workspaceSkillsStatusProvider = Object.assign(
        vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/workspace',
          initialized: true,
          skills: [],
        }),
        { invalidate },
      );
      const svc = createDaemonWorkspaceService(
        makeDeps({
          workspaceSkillsStatusProvider,
          isChannelLive: () => true,
        }),
      );

      await expect(svc.preheatAcpChild(makeCtx())).resolves.toMatchObject({
        ready: true,
      });
      expect(invalidate).not.toHaveBeenCalled();

      await svc.refreshWorkspaceSkills(makeCtx());
      expect(invalidate).toHaveBeenCalledWith('/workspace');
    });

    // 【補足】preheat 自体はタイムアウト（永遠に解決しない Promise と timeoutMs: 1）でも、その間にチャネルが
    // 生きた状態になったなら、既存のスキル一覧を捨てずに保持すること。
    it('retains the inventory when preheat times out but the channel comes up', async () => {
      let live = false;
      const query = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'retained-review',
            description: 'Retained',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          queryWorkspaceStatus: query,
          isChannelLive: () => live,
          preheatAcpChild: vi.fn(() => new Promise<void>(() => undefined)),
        }),
      );
      expect((await svc.getWorkspaceSkillsStatus(makeCtx())).skills).toEqual([
        expect.objectContaining({ name: 'retained-review' }),
      ]);

      const preheat = svc.preheatAcpChild(makeCtx(), { timeoutMs: 1 });
      live = true;

      await expect(preheat).resolves.toMatchObject({
        ready: true,
        channelLive: true,
      });
      const retained = await svc.getWorkspaceSkillsStatus(makeCtx());
      expect(retained.skills).toEqual([
        expect.objectContaining({ name: 'retained-review' }),
      ]);
      expect(query).toHaveBeenCalledOnce();
    });

    // 【補足】getWorkspaceAcpStatus が依存 isChannelLive の現在値をそのまま返すこと。
    it('returns the current ACP channel status', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => true }),
      );

      await expect(svc.getWorkspaceAcpStatus(makeCtx())).resolves.toEqual({
        channelLive: true,
      });
    });

    // 【補足】既に live でもブリッジの preheat を呼ぶこと。アイドル時間で子プロセスが回収されるまでの
    // 猶予（idle window）を延長する意味がある。
    it('renews the idle window when the channel is already live', async () => {
      const preheatAcpChild = vi.fn().mockResolvedValue(undefined);
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => true, preheatAcpChild }),
      );

      const result = await svc.preheatAcpChild(makeCtx());

      expect(result).toMatchObject({ ready: true, channelLive: true });
      expect(preheatAcpChild).toHaveBeenCalledOnce();
    });

    // 【補足】preheat 関数が注入されていない構成では、例外ではなく reason: 'error' の結果を返すこと。
    it('returns an error when ACP preheat is unavailable', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => false }),
      );

      await expect(svc.preheatAcpChild(makeCtx())).resolves.toMatchObject({
        ready: false,
        channelLive: false,
        reason: 'error',
        error: 'ACP preheat is unavailable',
      });
    });

    // 【補足】正常系: チャネルが無ければ preheat を呼び、起動後に ready: true を返すこと。
    it('preheats the ACP child when the channel is not live', async () => {
      let live = false;
      const preheatAcpChild = vi.fn().mockImplementation(async () => {
        live = true;
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => live, preheatAcpChild }),
      );

      const result = await svc.preheatAcpChild(makeCtx());

      expect(result).toMatchObject({ ready: true, channelLive: true });
      expect(preheatAcpChild).toHaveBeenCalledOnce();
    });

    // 【補足】期限内に終わらなければ reason: 'timeout' を返して stderr に記録し、続く再試行でも
    // ブリッジへ改めて preheat を依頼する（呼び出し 2 回）こと。
    it('returns timeout when preheat does not finish before the deadline', async () => {
      const preheatAcpChild = vi.fn(() => new Promise<void>(() => undefined));
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => false, preheatAcpChild }),
      );

      const result = await svc.preheatAcpChild(makeCtx(), { timeoutMs: 1 });
      const retry = await svc.preheatAcpChild(makeCtx(), { timeoutMs: 1 });

      expect(result).toMatchObject({
        ready: false,
        channelLive: false,
        reason: 'timeout',
      });
      expect(retry).toMatchObject({
        ready: false,
        channelLive: false,
        reason: 'timeout',
      });
      expect(preheatAcpChild).toHaveBeenCalledTimes(2);
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'qwen serve: ACP preheat timed out after 1ms',
      );
    });

    // 【補足】同時に来た 2 つの preheat 要求は、ファサード側でまとめず両方ともブリッジへ転送すること
    // （重複排除はブリッジ側の責務【推測】）。両方とも ready: true になる。
    it('forwards every concurrent observer to the bridge', async () => {
      const pending = deferred<void>();
      let live = false;
      const preheatAcpChild = vi.fn(() => pending.promise);
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => live, preheatAcpChild }),
      );

      const first = svc.preheatAcpChild(makeCtx(), {
        timeoutMs: 1000,
      });
      const second = svc.preheatAcpChild(makeCtx(), {
        timeoutMs: 1000,
      });
      live = true;
      pending.resolve();

      await expect(Promise.all([first, second])).resolves.toEqual([
        expect.objectContaining({ ready: true, channelLive: true }),
        expect.objectContaining({ ready: true, channelLive: true }),
      ]);
      expect(preheatAcpChild).toHaveBeenCalledTimes(2);
      expect(preheatAcpChild).toHaveBeenNthCalledWith(1);
      expect(preheatAcpChild).toHaveBeenNthCalledWith(2);
    });

    // 【補足】一度タイムアウトした後でも、新しい preheat を試みられ成功できること。
    // `setTimeout(resolve, 0)` でイベントループを 1 周回し、前の試行の後処理を完了させている。
    it('allows a new attempt after a timed-out observer', async () => {
      const firstAttempt = deferred<void>();
      let live = false;
      const preheatAcpChild = vi
        .fn()
        .mockImplementationOnce(() => firstAttempt.promise)
        .mockImplementationOnce(async () => {
          live = true;
        });
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => live, preheatAcpChild }),
      );

      await svc.preheatAcpChild(makeCtx(), { timeoutMs: 1 });
      firstAttempt.resolve();
      await firstAttempt.promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const retry = await svc.preheatAcpChild(makeCtx(), { timeoutMs: 1000 });

      expect(retry).toMatchObject({ ready: true, channelLive: true });
      expect(preheatAcpChild).toHaveBeenCalledTimes(2);
    });

    // 【補足】期限切れの時点でチャネルが live になっていれば、タイムアウトではなく成功（reason / error 無し）
    // として扱うこと。最終判定を実際のチャネル状態で行っていることの確認。
    it('returns ready when the channel becomes live at the timeout boundary', async () => {
      let live = false;
      const preheatAcpChild = vi.fn(() => new Promise<void>(() => undefined));
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => live, preheatAcpChild }),
      );

      const resultPromise = svc.preheatAcpChild(makeCtx(), { timeoutMs: 1 });
      live = true;

      await expect(resultPromise).resolves.toMatchObject({
        ready: true,
        channelLive: true,
      });
      const result = await resultPromise;
      expect(result).not.toHaveProperty('reason');
      expect(result).not.toHaveProperty('error');
    });

    // 【補足】preheat が正常終了したのにチャネルが live にならなかった場合は、成功扱いせずエラーとすること。
    it('returns an error when preheat resolves without a live channel', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({
          isChannelLive: () => false,
          preheatAcpChild: vi.fn().mockResolvedValue(undefined),
        }),
      );

      await expect(
        svc.preheatAcpChild(makeCtx(), { timeoutMs: 1000 }),
      ).resolves.toMatchObject({
        ready: false,
        channelLive: false,
        reason: 'error',
        error: 'ACP preheat did not produce a live channel',
      });
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'qwen serve: ACP preheat resolved without a live channel',
      );
    });

    // 【補足】preheat が失敗したら、クライアントには詳細を含まない定型文 'ACP preheat failed' と
    // 整数の durationMs を返し、詳細なエラーメッセージは stderr のログにだけ出すこと。
    it('returns error when preheat fails before the deadline', async () => {
      const preheatAcpChild = vi
        .fn()
        .mockRejectedValue(new Error('preheat failed'));
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => false, preheatAcpChild }),
      );

      const result = await svc.preheatAcpChild(makeCtx(), { timeoutMs: 1000 });

      expect(result).toMatchObject({
        ready: false,
        channelLive: false,
        reason: 'error',
        error: 'ACP preheat failed',
      });
      expect(Number.isInteger(result.durationMs)).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'qwen serve: ACP preheat failed: preheat failed',
      );
    });

    // 【補足】呼び出し元がタイムアウトで先に返った後に preheat が失敗しても、その失敗を取りこぼさず
    // ログに残すこと（未処理の Promise 拒否にもしない）。
    it('logs a preheat failure that arrives after the observer times out', async () => {
      const pending = deferred<void>();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          isChannelLive: () => false,
          preheatAcpChild: vi.fn(() => pending.promise),
        }),
      );

      await svc.preheatAcpChild(makeCtx(), { timeoutMs: 1 });
      pending.reject(new Error('late preheat failure'));
      await pending.promise.catch(() => undefined);

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'qwen serve: ACP preheat failed: late preheat failure',
      );
    });

    // 【補足】同じ失敗を複数の呼び出し元が観測しても、ログは 1 回だけ出すこと（ログの重複防止）。
    it('logs a shared preheat failure once for concurrent observers', async () => {
      const pending = deferred<void>();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          isChannelLive: () => false,
          preheatAcpChild: vi.fn(() => pending.promise),
        }),
      );
      const first = svc.preheatAcpChild(makeCtx(), { timeoutMs: 1000 });
      const second = svc.preheatAcpChild(makeCtx(), { timeoutMs: 1000 });

      pending.reject(new Error('shared preheat failure'));
      await Promise.all([first, second]);

      expect(mockWriteStderrLine).toHaveBeenCalledTimes(1);
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'qwen serve: ACP preheat failed: shared preheat failure',
      );
    });

    // 【補足】セキュリティ: ブリッジが同期的に throw した場合も結果に変換し、秘密情報を含みうる
    // 元のメッセージはクライアントへ返さず（定型文に置換＝サニタイズ）、ログにだけ残すこと。
    it('sanitizes a synchronous bridge failure', async () => {
      const preheatAcpChild = vi.fn(() => {
        throw new Error('child command contained a secret');
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ isChannelLive: () => false, preheatAcpChild }),
      );

      await expect(
        svc.preheatAcpChild(makeCtx(), { timeoutMs: 1000 }),
      ).resolves.toMatchObject({
        ready: false,
        channelLive: false,
        reason: 'error',
        error: 'ACP preheat failed',
      });
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'qwen serve: ACP preheat failed: child command contained a secret',
      );
    });
  });

  // 【補足】MCP サーバーの再起動。ACP 子プロセスへ 'qwen/control/workspace/mcp/restart' を送り、
  // 結果に応じて mcp_server_restarted / mcp_server_restart_refused イベントを発行し、
  // 子プロセスが返す errorKind を専用のエラークラスへ変換する。
  describe('restartMcpServer', () => {
    // 【補足】メソッド名・サーバー名と、再起動用の長い期限（MCP_RESTART_SERVER_DEADLINE_MS = 300,000ms）が渡ること。
    it('calls invokeWorkspaceCommand with correct method and params', async () => {
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        serverName: 'myServer',
        restarted: true,
        durationMs: 100,
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );

      await svc.restartMcpServer(makeCtx(), 'myServer');

      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/mcp/restart',
        { serverName: 'myServer' },
        { timeoutMs: 300_000 },
      );
    });

    // 【補足】プール（同名サーバーを複数エントリで動かす構成）の特定エントリだけ再起動する entryIndex が渡ること。
    it('passes entryIndex when provided', async () => {
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        serverName: 's',
        restarted: true,
        durationMs: 50,
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );

      await svc.restartMcpServer(makeCtx(), 'poolServer', { entryIndex: 3 });

      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/mcp/restart',
        { serverName: 'poolServer', entryIndex: 3 },
        { timeoutMs: 300_000 },
      );
    });

    // 【補足】成功時はサーバー名と所要時間を載せた mcp_server_restarted を発行すること。
    it('publishes mcp_server_restarted event after success', async () => {
      const publishWorkspaceEvent = vi.fn();
      const invokeResult = { serverName: 'x', restarted: true, durationMs: 10 };
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue(invokeResult);
      const svc = createDaemonWorkspaceService(
        makeDeps({
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
        }),
      );

      await svc.restartMcpServer(makeCtx({ originatorClientId: 'c-7' }), 'x');

      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'mcp_server_restarted',
        data: { serverName: 'x', durationMs: 10 },
        originatorClientId: 'c-7',
      });
    });

    // 【補足】ACP の結果（スキップ理由などを含む）を加工せずそのまま返すこと。
    it('returns the result from invokeWorkspaceCommand', async () => {
      const invokeResult = {
        serverName: 'srv',
        restarted: false,
        skipped: true,
        reason: 'disabled',
      };
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue(invokeResult);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );

      const result = await svc.restartMcpServer(makeCtx(), 'srv');

      expect(result).toEqual(invokeResult);
    });

    // 【補足】再起動が拒否・スキップされた（restarted: false、例: 既に再起動中 in_flight）場合は
    // mcp_server_restart_refused を発行すること。
    it('publishes mcp_server_restart_refused event when restarted is false', async () => {
      const publishWorkspaceEvent = vi.fn();
      const invokeResult = {
        serverName: 'blocked',
        restarted: false,
        skipped: true,
        reason: 'in_flight',
      };
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue(invokeResult);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand, publishWorkspaceEvent }),
      );

      await svc.restartMcpServer(
        makeCtx({ originatorClientId: 'c-1' }),
        'blocked',
      );

      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp_server_restart_refused',
          data: expect.objectContaining({ serverName: 'blocked' }),
          originatorClientId: 'c-1',
        }),
      );
    });

    // 【補足】ACP エラーの data.errorKind が mcp_server_not_found なら McpServerNotFoundError に変換すること
    // （テストではメッセージにサーバー名が含まれることだけを確認している）。
    it('translates mcp_server_not_found errorKind into McpServerNotFoundError', async () => {
      const err = Object.assign(new Error('not found'), {
        data: { errorKind: 'mcp_server_not_found', serverName: 'ghost' },
      });
      const invokeWorkspaceCommand = vi.fn().mockRejectedValue(err);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );

      await expect(svc.restartMcpServer(makeCtx(), 'ghost')).rejects.toThrow(
        /ghost/,
      );
    });

    // 【補足】errorKind が mcp_restart_failed なら McpServerRestartFailedError に変換すること（同上、名前で確認）。
    it('translates mcp_restart_failed errorKind into McpServerRestartFailedError', async () => {
      const err = Object.assign(new Error('restart failed'), {
        data: {
          errorKind: 'mcp_restart_failed',
          serverName: 'broken',
          mcpStatus: 'disconnected',
        },
      });
      const invokeWorkspaceCommand = vi.fn().mockRejectedValue(err);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );

      await expect(svc.restartMcpServer(makeCtx(), 'broken')).rejects.toThrow(
        /broken/,
      );
    });

    // 【補足】errorKind を持たないエラーは変換せずそのまま再送出すること。
    it('re-throws non-errorKind errors without translation', async () => {
      const err = new Error('generic boom');
      const invokeWorkspaceCommand = vi.fn().mockRejectedValue(err);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );

      await expect(svc.restartMcpServer(makeCtx(), 'srv')).rejects.toThrow(
        'generic boom',
      );
    });

    // 【補足】SessionNotFoundError はそのまま通し、ルート層で HTTP 404 に変換できるようにすること。
    it('lets SessionNotFoundError pass through for 404 mapping', async () => {
      const err = new SessionNotFoundError('some-session-id');
      const invokeWorkspaceCommand = vi.fn().mockRejectedValue(err);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand }),
      );

      await expect(
        svc.restartMcpServer(makeCtx(), 'my-mcp-server'),
      ).rejects.toThrow(SessionNotFoundError);
    });

    // 【補足】プールモードの結果（entries 配列）では、エントリごとに成功/拒否のイベントを個別に発行すること。
    it('fans out per-entry events in pool-mode', async () => {
      const publishWorkspaceEvent = vi.fn();
      const invokeResult = {
        serverName: 'pool-srv',
        entries: [
          { entryIndex: 0, restarted: true, durationMs: 50 },
          { entryIndex: 1, restarted: false, reason: 'in_flight' },
        ],
      };
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue(invokeResult);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand, publishWorkspaceEvent }),
      );

      await svc.restartMcpServer(
        makeCtx({ originatorClientId: 'c-pool' }),
        'pool-srv',
      );

      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp_server_restarted',
          data: expect.objectContaining({ entryIndex: 0, durationMs: 50 }),
        }),
      );
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp_server_restart_refused',
          data: expect.objectContaining({ entryIndex: 1 }),
        }),
      );
    });

    // 【補足】子プロセスから届く entries に null や文字列などの不正な要素が混じっても落ちず、
    // 正しい形のエントリだけイベント化すること（プロセス間通信の入力を信用しない防御的実装の確認）。
    it('skips malformed pool entries without crashing', async () => {
      const publishWorkspaceEvent = vi.fn();
      const invokeResult = {
        serverName: 'pool-srv',
        entries: [
          null,
          { entryIndex: 0, restarted: true, durationMs: 10 },
          'not-an-object',
        ],
      };
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue(invokeResult);
      const svc = createDaemonWorkspaceService(
        makeDeps({ invokeWorkspaceCommand, publishWorkspaceEvent }),
      );

      await svc.restartMcpServer(makeCtx(), 'pool-srv');

      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp_server_restarted',
          data: expect.objectContaining({ entryIndex: 0 }),
        }),
      );
    });
  });

  // 【補足】設定の再読み込み（reload）。手順は (1) デーモン（親プロセス）側の環境変数などを reloadDaemonEnv で
  // 読み直す → (2) ACP 子プロセスへ再読み込みを依頼 → (3) settings_reloaded イベントを発行。
  describe('reload', () => {
    // 【補足】親側の環境反映に失敗（runtimeEnvironmentApplied: false）しても、子の再読み込みは行い、
    // その失敗を結果とイベントの両方に runtimeEnvironmentApplied: false として表面化させること（握りつぶさない）。
    it('surfaces a parent runtime environment reload failure', async () => {
      const publishWorkspaceEvent = vi.fn();
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        env: { updatedKeys: ['CHILD_ENV'], removedKeys: [] },
        changedKeys: ['env'],
        sessionsRefreshed: ['session-1'],
        sessionsSkipped: [],
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          reloadDaemonEnv: vi.fn().mockResolvedValue({
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          }),
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
        }),
      );

      await expect(svc.reload(makeCtx())).resolves.toMatchObject({
        childReloaded: true,
        runtimeEnvironmentApplied: false,
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'settings_reloaded',
          data: expect.objectContaining({
            childReloaded: true,
            runtimeEnvironmentApplied: false,
          }),
        }),
      );
    });

    // 【補足】親側の再読み込み中に世代が閉じたら、子の再読み込みとイベント発行に進まず中断すること。
    // reloadDaemonEnv には世代チェック関数（commitGuard）が渡され、書き込み確定前の確認に使われる。
    it('stops before child reload when the runtime generation closes', async () => {
      let generationClosed = false;
      const assertGenerationOpen = vi.fn(() => {
        if (generationClosed) throw new Error('generation closed');
      });
      const reloadDaemonEnv = vi.fn(
        async (_workspace: string, commitGuard?: () => void) => {
          commitGuard?.();
          generationClosed = true;
          return { updatedKeys: [], removedKeys: [] };
        },
      );
      const invokeWorkspaceCommand = vi.fn();
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          assertGenerationOpen,
          reloadDaemonEnv,
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
        }),
      );

      await expect(svc.reload(makeCtx())).rejects.toThrow('generation closed');
      expect(reloadDaemonEnv).toHaveBeenCalledWith(
        '/workspace',
        assertGenerationOpen,
      );
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });
  });

  // 【補足】モデルプロバイダー設定（API キー・モデル一覧など）の再読み込み。親側の環境を先に更新し、
  // 次に ACP の 'qwen/control/workspace/model-providers/reload'（期限 30 秒）を呼ぶ。
  // 戻り値 status: applied=反映済み / deferred=子プロセス無しで次回反映 / failed=どこかで劣化・失敗。
  describe('reloadModelProviders', () => {
    // 【補足】サブスクリプションのログアウト時は、子プロセスを preheat してから subscriptionSignedOut: true を
    // 付けて通知すること（モデル設定を消すことはせず、イベントも発行しない）。
    it('notifies the selected runtime without clearing model settings on subscription logout', async () => {
      const preheatAcpChild = vi.fn().mockResolvedValue(undefined);
      const invokeWorkspaceCommand = vi
        .fn()
        .mockResolvedValue({ configsFailed: 0 });
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          preheatAcpChild,
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
        }),
      );
      await expect(
        svc.reloadModelProviders(makeCtx(), { subscriptionSignedOut: true }),
      ).resolves.toEqual({ status: 'applied' });
      expect(preheatAcpChild).toHaveBeenCalledOnce();
      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/model-providers/reload',
        { cwd: '/workspace', subscriptionSignedOut: true },
        { timeoutMs: 30_000 },
      );
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    });
    // 【補足】プロバイダー専用の環境更新関数（reloadModelProvidersDaemonEnv）が注入されていれば、
    // 汎用の reloadDaemonEnv ではなくそちらを使うこと。
    it('uses the provider-specific environment refresh when configured', async () => {
      const reloadDaemonEnv = vi.fn();
      const reloadModelProvidersDaemonEnv = vi.fn().mockResolvedValue({
        updatedKeys: [],
        removedKeys: [],
        runtimeEnvironmentApplied: true,
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          reloadDaemonEnv,
          reloadModelProvidersDaemonEnv,
          invokeWorkspaceCommand: vi.fn().mockResolvedValue({
            configsRefreshed: 1,
            configsFailed: 0,
          }),
        }),
      );

      await expect(svc.reloadModelProviders(makeCtx())).resolves.toEqual({
        status: 'applied',
      });
      expect(reloadModelProvidersDaemonEnv).toHaveBeenCalledWith(
        '/workspace',
        undefined,
      );
      expect(reloadDaemonEnv).not.toHaveBeenCalled();
    });

    // 【補足】順序の検証: 親の環境（例: 新しい OPENAI_API_KEY）を先に更新してから子へ通知すること。
    // mock.invocationCallOrder はモック全体を通した呼び出し通し番号で、呼び出しの前後関係を比較できる。
    it('refreshes the runtime environment before the ACP child', async () => {
      const reloadDaemonEnv = vi.fn().mockResolvedValue({
        updatedKeys: ['OPENAI_API_KEY'],
        removedKeys: [],
        runtimeEnvironmentApplied: true,
      });
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        configsRefreshed: 3,
        configsFailed: 0,
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ reloadDaemonEnv, invokeWorkspaceCommand }),
      );

      await expect(svc.reloadModelProviders(makeCtx())).resolves.toEqual({
        status: 'applied',
      });
      expect(reloadDaemonEnv).toHaveBeenCalledWith('/workspace', undefined);
      expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/model-providers/reload',
        { cwd: '/workspace' },
        { timeoutMs: 30_000 },
      );
      expect(reloadDaemonEnv.mock.invocationCallOrder[0]).toBeLessThan(
        invokeWorkspaceCommand.mock.invocationCallOrder[0]!,
      );
    });

    // 【補足】親の環境反映失敗、または子の設定再読み込みに失敗（configsFailed > 0）があれば 'failed' とすること。
    it('reports failed when the runtime environment or a child config is degraded', async () => {
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        configsRefreshed: 2,
        configsFailed: 1,
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({
          reloadDaemonEnv: vi.fn().mockResolvedValue({
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          }),
          invokeWorkspaceCommand,
        }),
      );

      await expect(svc.reloadModelProviders(makeCtx())).resolves.toEqual({
        status: 'failed',
      });
      expect(invokeWorkspaceCommand).toHaveBeenCalledOnce();
    });

    // 【補足】親の環境更新が例外で失敗しても、子への通知は省略せず行い、全体は 'failed' と報告すること。
    it('still refreshes the child when the parent environment reload rejects', async () => {
      const reloadDaemonEnv = vi
        .fn()
        .mockRejectedValue(new Error('environment reload failed'));
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        configsRefreshed: 2,
        configsFailed: 0,
      });
      const svc = createDaemonWorkspaceService(
        makeDeps({ reloadDaemonEnv, invokeWorkspaceCommand }),
      );

      await expect(svc.reloadModelProviders(makeCtx())).resolves.toEqual({
        status: 'failed',
      });
      expect(invokeWorkspaceCommand).toHaveBeenCalledOnce();
    });

    // 【補足】'deferred' になるのは「子が居ない（SessionNotFoundError）かつ親の更新は成功」の場合だけ。
    it('reports deferred only when no child is live and the parent refresh succeeded', async () => {
      const invokeWorkspaceCommand = vi
        .fn()
        .mockRejectedValue(new SessionNotFoundError('/workspace'));
      const svc = createDaemonWorkspaceService(
        makeDeps({
          reloadDaemonEnv: vi.fn().mockResolvedValue({
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: true,
          }),
          invokeWorkspaceCommand,
        }),
      );

      await expect(svc.reloadModelProviders(makeCtx())).resolves.toEqual({
        status: 'deferred',
      });
    });

    // 【補足】子への通知中にチャネルが閉じた場合: 親の更新が成功していれば 'deferred'、
    // 親も失敗していれば 'failed' になること（親の失敗が deferred に隠れないようにする）。
    it.each([
      { runtimeEnvironmentApplied: true, expectedStatus: 'deferred' },
      { runtimeEnvironmentApplied: false, expectedStatus: 'failed' },
    ])(
      'reports $expectedStatus when the ACP channel closes during child refresh',
      async ({ runtimeEnvironmentApplied, expectedStatus }) => {
        const invokeWorkspaceCommand = vi
          .fn()
          .mockRejectedValue(
            new BridgeChannelClosedError('mid-request (model providers)'),
          );
        const svc = createDaemonWorkspaceService(
          makeDeps({
            reloadDaemonEnv: vi.fn().mockResolvedValue({
              updatedKeys: [],
              removedKeys: [],
              runtimeEnvironmentApplied,
            }),
            invokeWorkspaceCommand,
          }),
        );

        await expect(svc.reloadModelProviders(makeCtx())).resolves.toEqual({
          status: expectedStatus,
        });
      },
    );

    // 【補足】親の更新中に世代が閉じたら、子への通知へ進まず世代クローズのエラーで中断すること。
    it('stops before the child when its runtime generation closes', async () => {
      let generationClosed = false;
      const assertGenerationOpen = vi.fn(() => {
        if (generationClosed) throw new Error('generation closed');
      });
      const reloadDaemonEnv = vi.fn(async () => {
        generationClosed = true;
        return {
          updatedKeys: [],
          removedKeys: [],
          runtimeEnvironmentApplied: true,
        };
      });
      const invokeWorkspaceCommand = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          assertGenerationOpen,
          reloadDaemonEnv,
          invokeWorkspaceCommand,
        }),
      );

      await expect(svc.reloadModelProviders(makeCtx())).rejects.toThrow(
        'generation closed',
      );
      expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
    });
  });

  // 【補足】ワークスペースのコンテキストファイル（QWEN.md）を空ファイルとして作成する initWorkspace。
  // 実ファイルシステム（一時ディレクトリ）を使い、上書き可否の判定と、シンボリックリンク・ワークスペース外への
  // パス脱出・作成中の競合（TOCTOU: 確認と使用の間の状態変化）に対する防御を検証する。
  // 一部のテストは vi.spyOn で fs.lstat / fs.open を差し替え、通常は再現困難な競合状態を作る。
  describe('initWorkspace', () => {
    let tmpDir: string;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'facade-test-'));
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    // 【補足】ファイルが無ければ作成し、action: 'created' と作成先パスを返すこと。
    it('creates a new file and returns action=created', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
          publishWorkspaceEvent,
        }),
      );

      const result = await svc.initWorkspace(
        makeCtx({ workspaceCwd: tmpDir }),
        {},
      );

      expect(result.action).toBe('created');
      expect(result.path).toBe(path.join(tmpDir, 'QWEN.md'));
      const stat = await fs.stat(result.path);
      expect(stat.isFile()).toBe(true);
    });

    // 【補足】世代チェックは冒頭と作成直前の 2 回行われ、2 回目で閉じていたらファイルを作らないこと（ENOENT のまま）。
    it('rechecks the runtime generation before creating the context file', async () => {
      let checks = 0;
      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
          assertGenerationOpen: () => {
            checks += 1;
            if (checks === 2) throw new Error('generation closed');
          },
        }),
      );

      await expect(
        svc.initWorkspace(makeCtx({ workspaceCwd: tmpDir }), {}),
      ).rejects.toThrow('generation closed');
      expect(checks).toBe(2);
      await expect(fs.stat(path.join(tmpDir, 'QWEN.md'))).rejects.toMatchObject(
        {
          code: 'ENOENT',
        },
      );
    });

    // 【補足】作成時に workspace_initialized イベント（パス・action・発信元）を発行すること。
    it('publishes workspace_initialized event on create', async () => {
      const publishWorkspaceEvent = vi.fn();
      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
          publishWorkspaceEvent,
        }),
      );

      await svc.initWorkspace(makeCtx({ originatorClientId: 'c-9' }), {});

      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'workspace_initialized',
        data: { path: path.join(tmpDir, 'QWEN.md'), action: 'created' },
        originatorClientId: 'c-9',
      });
    });

    // 【補足】既存ファイルが空白文字だけなら、実質空なので何もせず action: 'noop' を返すこと。
    it('returns noop when file exists but is whitespace-only', async () => {
      const target = path.join(tmpDir, 'QWEN.md');
      await fs.writeFile(target, '   \n  ', 'utf8');

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      const result = await svc.initWorkspace(makeCtx(), {});

      expect(result.action).toBe('noop');
    });

    // 【補足】中身のある既存ファイルは、force 指定なしでは上書きせずエラー（already exists）にすること。
    it('throws when file has content and force is not set', async () => {
      const target = path.join(tmpDir, 'QWEN.md');
      await fs.writeFile(target, '# Hello', 'utf8');

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      await expect(svc.initWorkspace(makeCtx(), {})).rejects.toThrow(
        /already exists/,
      );
    });

    // 【補足】force: true なら既存の中身を消して空ファイルにし、action: 'overwrote' を返すこと。
    it('overwrites existing file when force=true', async () => {
      const target = path.join(tmpDir, 'QWEN.md');
      await fs.writeFile(target, '# Existing content', 'utf8');

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      const result = await svc.initWorkspace(makeCtx(), { force: true });

      expect(result.action).toBe('overwrote');
      const content = await fs.readFile(target, 'utf8');
      expect(content).toBe('');
    });

    // 【補足】セキュリティ: コンテキストファイル名が '../' でワークスペース外を指す場合は拒否すること（パストラバーサル対策）。
    it('throws for escaping filename', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: '../escape.md',
        }),
      );

      await expect(svc.initWorkspace(makeCtx(), {})).rejects.toThrow(
        /resolves outside/,
      );
    });

    // 【補足】セキュリティ: 対象がシンボリックリンクなら、リンク先（任意の場所の可能性）を書き換えないよう拒否すること。
    it('throws when target is a symlink', async () => {
      const realFile = path.join(tmpDir, 'real.md');
      const linkFile = path.join(tmpDir, 'QWEN.md');
      await fs.writeFile(realFile, '', 'utf8');
      await fs.symlink(realFile, linkFile);

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      await expect(svc.initWorkspace(makeCtx(), {})).rejects.toThrow(/symlink/);
    });

    // 【補足】対象が通常ファイルでない（ディレクトリ・デバイス等）場合は拒否すること。実際に作るのは難しいので、
    // fs.lstat をスパイし、対象パスの結果だけ Proxy で包んで isFile / isSymbolicLink を false に見せかけている。
    it('throws when target is a non-regular file', async () => {
      const target = path.join(tmpDir, 'QWEN.md');
      await fs.writeFile(target, '', 'utf8');

      const origLstat = fs.lstat;
      const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (p) => {
        const stats = await origLstat(p);
        if (path.resolve(String(p)) !== target) return stats;
        return new Proxy(stats, {
          get(obj, prop, receiver) {
            if (prop === 'isFile') return () => false;
            if (prop === 'isSymbolicLink') return () => false;
            return Reflect.get(obj, prop, receiver);
          },
        });
      });

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      try {
        await expect(svc.initWorkspace(makeCtx(), {})).rejects.toThrow(
          /not a regular file/,
        );
      } finally {
        lstatSpy.mockRestore();
      }
    });

    // 【補足】既存ファイルに中身があり force 未指定なら WorkspaceInitConflictError（下の英語コメント参照）。
    it('throws WorkspaceInitConflictError when existing file has content and force is unset', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      // Create the file between the readFile ENOENT and the open('wx')
      // by pre-creating it — the 'wx' flag throws EEXIST atomically.
      //
      // 日本語
      // readFile が ENOENT を返してから open('wx') するまでの間にファイルが作られた状況を、
      // 事前作成で代用する — 'wx' フラグ（排他的作成）は EEXIST をアトミックに投げる。
      await fs.writeFile(path.join(tmpDir, 'QWEN.md'), '# content', 'utf8');

      // Since the file has content and force is not set, it throws
      // WorkspaceInitConflictError (not the race). To test the EEXIST
      // race, we'd need to inject between lstat and open — this verifies
      // the conflict guard at least.
      //
      // 日本語
      // ファイルに中身があり force も指定されていないので、（競合ではなく）WorkspaceInitConflictError が投げられる。
      // EEXIST の競合を本当に試すには lstat と open の間に割り込む必要がある — ここでは少なくとも
      // 衝突ガードを検証している。
      // 【注意: 実装との差異】テスト名・上のコメントは WorkspaceInitConflictError を挙げるが、
      // 実際の assert はメッセージ /already exists/ の一致のみで、エラークラスまでは確認していない。
      // EEXIST の競合そのものは次のテスト（fs.open をスパイ）で検証されている。
      await expect(svc.initWorkspace(makeCtx(), {})).rejects.toThrow(
        /already exists/,
      );
    });

    // 【補足】新規作成の open('wx') が EEXIST（確認後に別プロセスが作った）になった場合、
    // WorkspaceInitRaceError（「確認と作成の間に現れた」）を投げること。fs.open をスパイして競合を再現する。
    // vi.restoreAllMocks() で finally 内でスパイを元に戻す。
    it('throws WorkspaceInitRaceError when fs.open hits EEXIST', async () => {
      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      const origOpen = fs.open;
      vi.spyOn(fs, 'open').mockImplementation(
        async (
          filePath: Parameters<typeof origOpen>[0],
          flags?: Parameters<typeof origOpen>[1],
        ) => {
          if (String(flags) === 'wx' && String(filePath).endsWith('QWEN.md')) {
            const err = new Error('EEXIST') as NodeJS.ErrnoException;
            err.code = 'EEXIST';
            throw err;
          }
          return origOpen(filePath, flags as string);
        },
      );

      try {
        await expect(svc.initWorkspace(makeCtx(), {})).rejects.toThrow(
          /appeared.*between/,
        );
      } finally {
        vi.restoreAllMocks();
      }
    });

    // 【補足】上書き時は O_NOFOLLOW（シンボリックリンクを辿らない）付きの数値フラグで open するため、確認後に
    // シンボリックリンクへ差し替えられていると ELOOP になる。その場合 WorkspaceInitSymlinkError を投げること。
    it('throws WorkspaceInitSymlinkError when overwrite open hits ELOOP', async () => {
      const target = path.join(tmpDir, 'QWEN.md');
      await fs.writeFile(target, '# existing content', 'utf8');

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      const origOpen = fs.open;
      vi.spyOn(fs, 'open').mockImplementation(
        async (
          filePath: Parameters<typeof origOpen>[0],
          flags?: Parameters<typeof origOpen>[1],
        ) => {
          if (
            typeof flags === 'number' &&
            String(filePath).endsWith('QWEN.md')
          ) {
            const err = new Error('ELOOP') as NodeJS.ErrnoException;
            err.code = 'ELOOP';
            throw err;
          }
          return origOpen(filePath, flags as string);
        },
      );

      try {
        await expect(
          svc.initWorkspace(makeCtx(), { force: true }),
        ).rejects.toThrow(/O_NOFOLLOW.*ELOOP|symlink/i);
      } finally {
        vi.restoreAllMocks();
      }
    });

    // 【補足】上書きの open 時点でファイルが消えていた（ENOENT、並行削除）場合も WorkspaceInitRaceError とすること。
    it('throws WorkspaceInitRaceError when overwrite open hits ENOENT', async () => {
      const target = path.join(tmpDir, 'QWEN.md');
      await fs.writeFile(target, '# existing content', 'utf8');

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'QWEN.md',
        }),
      );

      const origOpen = fs.open;
      vi.spyOn(fs, 'open').mockImplementation(
        async (
          filePath: Parameters<typeof origOpen>[0],
          flags?: Parameters<typeof origOpen>[1],
        ) => {
          if (
            typeof flags === 'number' &&
            String(filePath).endsWith('QWEN.md')
          ) {
            const err = new Error('ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            throw err;
          }
          return origOpen(filePath, flags as string);
        },
      );

      try {
        await expect(
          svc.initWorkspace(makeCtx(), { force: true }),
        ).rejects.toThrow(/deleted.*between|concurrent/i);
      } finally {
        vi.restoreAllMocks();
      }
    });

    // 【補足】セキュリティ: ファイル名自体ではなく親ディレクトリ（docs）がワークスペース外へのシンボリックリンクの場合も、
    // 実体パスを解決して拒否すること。
    it('parent symlink outside workspace is rejected', async () => {
      // Create a subdirectory that's actually a symlink to /tmp
      // 実体は /tmp（OS の一時ディレクトリ）へのシンボリックリンクであるサブディレクトリを作る
      const docsLink = path.join(tmpDir, 'docs');
      await fs.symlink(os.tmpdir(), docsLink);

      const svc = createDaemonWorkspaceService(
        makeDeps({
          boundWorkspace: tmpDir,
          contextFilename: 'docs/QWEN.md',
        }),
      );

      await expect(svc.initWorkspace(makeCtx(), {})).rejects.toThrow(
        /parent.*resolves outside|parent.*workspace/i,
      );
    });
  });
});
