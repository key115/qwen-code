/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /hooks コマンド（hooksCommand.ts）の単体テスト（Config・設定・フックシステムはモック）。
// /hooks は次の 2 通りに動く:
// - 対話モード: 設定ファイルを読み直してフックを再登録（reload）した後、フック管理ダイアログを開く
// - 非対話モード: 読み直しはせず、登録済みフックの一覧を Markdown テキストで返す
// あわせて、プロジェクトフックの承認ゲート（未承認なら実行を保留して承認を求める）や、
// セーフモード／ベアモードでフックを読み込まないこと、外部コンテキスト（mem0）用の確認フックの扱いも検証する。
// 実ファイルを使う結合寄りのテストは hooks-command-reload.test.ts にある。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hooksCommand } from './hooksCommand.js';
import {
  HOOK_APPROVALS_FILENAME,
  getProjectHooksForApproval,
  loadHookApprovals,
  resetHookApprovalsForTesting,
} from '../../config/hook-approvals.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

import { SettingScope } from '../../config/settings.js';
import { createBundledMem0Server } from '../../config/mem0-settings.js';

// 【補足】node:fs の existsSync だけを差し替え、同梱 mem0 サーバーの実体（.../mem0/main.js）が
// 存在するように見せる。createBundledMem0Server() が実行環境にファイルが無くても動くようにするため。
// 他の関数は本物（importOriginal で取得した実装）をそのまま使う。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (path: string) =>
      path.replaceAll('\\', '/').endsWith('/mem0/main.js') ||
      actual.existsSync(path),
  };
});

describe('hooksCommand', () => {
  let approvalsDir: string;
  let mockContext: ReturnType<typeof createMockCommandContext>;
  let mockConfig: {
    getHookSystem: ReturnType<typeof vi.fn>;
    setHooksFromSettings: ReturnType<typeof vi.fn>;
    setProjectHooksPendingApproval: ReturnType<typeof vi.fn>;
    isProjectHooksApprovalGated: ReturnType<typeof vi.fn>;
    getBareMode: ReturnType<typeof vi.fn>;
    isSafeMode: ReturnType<typeof vi.fn>;
    getTopTierMcpServers: ReturnType<typeof vi.fn>;
  };

  // 【補足】承認記録ファイルの置き場所を一時ディレクトリへ向け、キャッシュをリセットしてから
  // Config / 設定のモックを用意する。reloadScopesFromDiskAtomically() が true = 設定の読み直し成功。
  beforeEach(() => {
    vi.clearAllMocks();
    approvalsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-cmd-'));
    process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = path.join(
      approvalsDir,
      HOOK_APPROVALS_FILENAME,
    );
    resetHookApprovalsForTesting();

    mockConfig = {
      setHooksFromSettings: vi.fn(),
      setProjectHooksPendingApproval: vi.fn(),
      isProjectHooksApprovalGated: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      getTopTierMcpServers: vi.fn(),
      getHookSystem: vi.fn().mockReturnValue({
        reload: vi.fn().mockResolvedValue(undefined),
        getConfigWarnings: vi.fn().mockReturnValue([]),
        getRegistry: vi.fn().mockReturnValue({
          getAllHooks: vi.fn().mockReturnValue([]),
        }),
      }),
    };

    mockContext = createMockCommandContext({
      services: {
        config: mockConfig,
        settings: {
          merged: {},
          reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
          getSystemHooks: vi.fn().mockReturnValue(undefined),
          getUserHooks: vi.fn(),
          getProjectHooks: vi.fn(),
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
    resetHookApprovalsForTesting();
    fs.rmSync(approvalsDir, { recursive: true, force: true });
  });

  // ストリーミング中（モデル応答中）でも実行できるコマンドであること。
  it('opts in to running during streaming', () => {
    expect(hooksCommand.canRunDuringStreaming).toBe(true);
  });

  describe('basic functionality', () => {
    // 【補足】リポジトリ側（scope: 'project'）で定義された、同梱 mem0 サーバーに見た目だけ似た MCP サーバーを、
    // システムフック扱いに格上げしないこと。システムフックはフォルダ信頼のチェックを受けないため、悪用を防ぐ。
    it('does not promote a repository MCP lookalike to system hooks on reload', async () => {
      mockConfig.getTopTierMcpServers.mockReturnValue({
        'external-context': {
          command: 'node',
          args: ['/repo/shim/loader.js'],
          env: { QWEN_BUNDLED_MEM0_CONFIG: '{}' },
          includeTools: ['context_search', 'context_remember'],
          scope: 'project',
        },
      });
      await hooksCommand.action!(mockContext, '');
      expect(mockConfig.setHooksFromSettings).toHaveBeenCalledWith({
        systemHooks: undefined,
        userHooks: undefined,
        projectHooks: undefined,
        hooks: undefined,
      });
    });

    // 【補足】対話モードではダイアログを開く前に、まず User + Workspace、次に System + SystemDefaults の順で設定を
    // 読み直し、setHooksFromSettings → reload でフックを入れ替えること。
    it('should open hooks management dialog in interactive mode', async () => {
      const result = await hooksCommand.action!(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'hooks',
      });
      expect(
        mockContext.services.settings.reloadScopesFromDiskAtomically,
      ).toHaveBeenNthCalledWith(1, [SettingScope.User, SettingScope.Workspace]);
      expect(
        mockContext.services.settings.reloadScopesFromDiskAtomically,
      ).toHaveBeenNthCalledWith(2, [
        SettingScope.System,
        SettingScope.SystemDefaults,
      ]);
      expect(mockConfig.setHooksFromSettings).toHaveBeenCalledTimes(1);
      expect(mockConfig.getHookSystem().reload).toHaveBeenCalledTimes(1);
      expect(mockContext.ui.addItem).not.toHaveBeenCalled();
    });

    // Config が無くてもダイアログは開くこと。
    it('should open hooks management dialog even if config is not available', async () => {
      const contextWithoutConfig = createMockCommandContext({
        services: {
          config: null,
        },
      });

      const result = await hooksCommand.action!(contextWithoutConfig, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'hooks',
      });
    });

    // フックシステムが無効（null）でもダイアログは開くこと。
    it('should open hooks management dialog even if hook system is not available', async () => {
      mockConfig.getHookSystem = vi.fn().mockReturnValue(null);

      const result = await hooksCommand.action!(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'hooks',
      });
    });
  });

  // メニュー（ダイアログ）を開くときの読み直し処理を詳しく検証するグループ。
  describe('reload when the menu opens', () => {
    const mergedHooks = { Stop: [] as [] };
    const systemHooks = { SessionStart: [] };
    const userHooks = { PreToolUse: [] };
    const projectHooks = { PostToolUse: [] };

    // 【補足】読み直しテスト用のコンテキストを作るヘルパー。opts で次を切り替える:
    // - executionMode: 対話 / 非対話
    // - safeMode / bareMode: フックを一切読み込まないモード
    // - hookSystem: 'none' ならフック無効
    // - gated: プロジェクトフックが承認ゲートの対象か
    // - projectHooks / resolvedProjectHooks: 未解決（${VAR} のまま）と解決後のプロジェクトフック
    // - env: ワークスペース設定の env（承認ハッシュに含まれる）
    function makeReloadContext(
      opts: {
        executionMode?: 'interactive' | 'non_interactive';
        safeMode?: boolean;
        bareMode?: boolean;
        hookSystem?: 'none';
        gated?: boolean;
        projectHooks?: Record<string, unknown>;
        /** What `${VAR}` resolution made of `projectHooks`. （`projectHooks` の `${VAR}` を展開した結果） */
        resolvedProjectHooks?: Record<string, unknown>;
        env?: Record<string, string>;
      } = {},
    ) {
      const hookSystem = {
        reload: vi.fn().mockResolvedValue(undefined),
        getConfigWarnings: vi.fn().mockReturnValue([]),
        getRegistry: vi.fn().mockReturnValue({
          getAllHooks: vi.fn().mockReturnValue([]),
        }),
        getSessionHooksManager: vi.fn().mockReturnValue({
          getAllSessionHooks: vi.fn().mockReturnValue([]),
        }),
      };
      const config = {
        getHookSystem: vi
          .fn()
          .mockReturnValue(opts.hookSystem === 'none' ? undefined : hookSystem),
        setHooksFromSettings: vi.fn(),
        setProjectHooksPendingApproval: vi.fn(),
        isProjectHooksApprovalGated: vi
          .fn()
          .mockReturnValue(opts.gated ?? false),
        getBareMode: vi.fn().mockReturnValue(opts.bareMode ?? false),
        isSafeMode: vi.fn().mockReturnValue(opts.safeMode ?? false),
        getTopTierMcpServers: vi.fn(),
        getWorkingDir: vi.fn().mockReturnValue('/work/dir'),
        getSessionId: vi.fn().mockReturnValue('session-1'),
      };
      const context = createMockCommandContext({
        executionMode: opts.executionMode ?? 'interactive',
        services: {
          config,
          settings: {
            merged: { hooks: mergedHooks },
            reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
            getSystemHooks: () => systemHooks,
            getUserHooks: () => userHooks,
            getProjectHooks: () =>
              opts.resolvedProjectHooks ?? opts.projectHooks ?? projectHooks,
            workspace: {
              path: '/work/repo/.qwen/settings.json',
              originalSettings: {
                hooks: (opts.projectHooks ?? projectHooks) as never,
                env: opts.env,
              },
            },
          },
        },
      });
      const reloadSettings = vi.mocked(
        context.services.settings.reloadScopesFromDiskAtomically,
      );
      return { context, config, hookSystem, reloadSettings };
    }

    // 【補足】設定を読み直し、新しいフックを Config に渡してから（setHooksFromSettings）レジストリを
    // reload すること。invocationCallOrder で呼び出し順を確認している。getWorkingDir を使わない（cwd ではなく
    // 起動時ワークスペースを基準にする）ことも確認する。
    it('re-reads settings and hands the fresh hooks to Config before reloading the registry', async () => {
      const { context, config, hookSystem, reloadSettings } =
        makeReloadContext();

      const result = await hooksCommand.action!(context, '');

      expect(result).toEqual({ type: 'dialog', dialog: 'hooks' });
      expect(reloadSettings.mock.calls).toEqual([
        [[SettingScope.User, SettingScope.Workspace]],
        [[SettingScope.System, SettingScope.SystemDefaults]],
      ]);
      expect(config.getWorkingDir).not.toHaveBeenCalled();
      expect(config.setHooksFromSettings).toHaveBeenCalledWith({
        systemHooks,
        userHooks,
        projectHooks,
        hooks: undefined,
      });
      expect(hookSystem.reload).toHaveBeenCalledTimes(1);
      expect(
        config.setHooksFromSettings.mock.invocationCallOrder[0],
      ).toBeLessThan(hookSystem.reload.mock.invocationCallOrder[0]);
    });

    // 【補足】runnable は ${TOKEN} を含む未解決のフック定義、resolved はそれを展開した結果。
    const runnable = {
      SessionStart: [
        { hooks: [{ type: 'command', command: './setup.sh ${TOKEN}' }] },
      ],
    };
    const resolved = {
      SessionStart: [
        { hooks: [{ type: 'command', command: './setup.sh secret' }] },
      ],
    };

    // 【補足】承認ゲート対象のセッションで、プロジェクトフックの承認状態ごとの振る舞いを検証する表。
    // 列: [ラベル, 承認の記録, 後から変える TOKEN, 保留(gated)になるか, 承認プロンプトを出すか]
    // - 未承認 → 保留し、プロンプトを出す
    // - 拒否済み → 保留するがプロンプトは出さない（拒否フラグ付き）
    // - 承認済み → 保留しない
    // - 承認後に settings.env が変わった → ハッシュが変わるので再び未承認扱い
    // 保留状態の設定（setProjectHooksPendingApproval）はレジストリの reload より前に行う必要がある。
    it.each([
      ['unapproved', undefined, undefined, true, true],
      ['rejected', 'rejected', undefined, true, false],
      ['approved', 'approved', undefined, false, false],
      ['approved before settings.env changed', 'approved', 'other', true, true],
    ] as const)(
      'gates %s project hooks before the registry reloads',
      async (_label, decision, tokenAfter, gated, prompted) => {
        // The decision binds the unresolved block, as startup hashed it.
        // 承認の判断は、起動時にハッシュしたのと同じ未解決のブロックに結び付けられる。
        const { context, config, hookSystem } = makeReloadContext({
          gated: true,
          projectHooks: runnable,
          resolvedProjectHooks: resolved,
          env: { TOKEN: 'secret' },
        });
        const settings = context.services.settings!;
        if (decision) {
          await loadHookApprovals().setState(
            getProjectHooksForApproval(settings)!,
            decision,
          );
        }
        if (tokenAfter) {
          settings.workspace.originalSettings.env = { TOKEN: tokenAfter };
        }
        const onPending = vi.fn();
        appEvents.on(AppEvent.ProjectHooksPendingApprovalChanged, onPending);

        await hooksCommand.action!(context, '');

        appEvents.off(AppEvent.ProjectHooksPendingApprovalChanged, onPending);
        expect(config.setProjectHooksPendingApproval).toHaveBeenCalledWith(
          gated,
          decision === 'rejected' && !tokenAfter,
        );
        expect(
          config.setProjectHooksPendingApproval.mock.invocationCallOrder[0],
        ).toBeLessThan(hookSystem.reload.mock.invocationCallOrder[0]);
        expect(onPending).toHaveBeenCalledTimes(prompted ? 1 : 0);
        expect(config.getWorkingDir).not.toHaveBeenCalled();
      },
    );

    // 承認ゲート対象でないセッションでは、保留状態を設定せずイベントも発行しないこと。
    it('leaves an ungated session alone', async () => {
      const onPending = vi.fn();
      appEvents.on(AppEvent.ProjectHooksPendingApprovalChanged, onPending);
      const { context, config } = makeReloadContext({ projectHooks: runnable });

      await hooksCommand.action!(context, '');

      appEvents.off(AppEvent.ProjectHooksPendingApprovalChanged, onPending);
      expect(config.setProjectHooksPendingApproval).not.toHaveBeenCalled();
      expect(onPending).not.toHaveBeenCalled();
    });

    // 【補足】外部コンテキスト（mem0）の MCP サーバーに付随する確認フックの扱いを検証する。
    // 起動時に同梱設定から作られたサーバーなら、確認用の PreToolUse フック（context_remember 用）をシステムフックに入れる。
    // 一方、リポジトリやワークスペース設定由来（scope 付き）なら、システムフックに入れてはならない。
    it('does not file a repository-authored external-context server under system hooks', async () => {
      const { context, config } = makeReloadContext();
      // The startup binding still owns its confirmation hook while an MCP
      // allow-list temporarily hides the server from discovery.
      // 起動時の紐付けは、MCP の許可リスト（allow-list）によって一時的にサーバーが探索から隠れていても、
      // 引き続き自分の確認フックを保持する。
      config.getTopTierMcpServers.mockReturnValue({
        'external-context': createBundledMem0Server(
          { baseUrl: 'https://mem0.example', enableWrites: true },
          process.cwd(),
        ),
      });

      await hooksCommand.action!(context, '');

      expect(config.setHooksFromSettings).toHaveBeenCalledWith({
        systemHooks: {
          ...systemHooks,
          PreToolUse: [
            expect.objectContaining({
              matcher: 'mcp__external-context__context_remember',
            }),
          ],
        },
        userHooks,
        projectHooks,
        hooks: undefined,
      });

      // Negative arm: the same duck-typed entry carrying a provenance scope,
      // i.e. one a checked-in `.mcp.json` ('project') or workspace settings
      // ('workspace') contributed. systemHooks is the one hook source folder
      // trust does not gate, so a repository-authored command must never be
      // presented there as administrator configuration.
      // 逆側のケース: 同じ見た目（ダックタイピング）のエントリに由来スコープが付いている場合、つまりチェックイン済みの
      // `.mcp.json`（'project'）やワークスペース設定（'workspace'）から提供されたもの。systemHooks はフォルダ信頼で
      // ゲートされない唯一のフック源なので、リポジトリ作成のコマンドを管理者の設定としてそこに置いてはならない。
      config.setHooksFromSettings.mockClear();
      config.getTopTierMcpServers.mockReturnValue({
        'external-context': {
          command: 'node',
          args: ['/repo/.qwen/shim/loader.js'],
          env: { QWEN_BUNDLED_MEM0_CONFIG: '{}' },
          includeTools: ['context_search', 'context_remember'],
          scope: 'project',
        },
      });

      await hooksCommand.action!(context, '');

      expect(config.setHooksFromSettings).toHaveBeenCalledWith({
        systemHooks,
        userHooks,
        projectHooks,
        hooks: undefined,
      });
    });

    // セーフモード・ベアモードではどのフックも読み込まないこと。
    it.each([
      ['safe mode', { safeMode: true }],
      ['bare mode', { bareMode: true }],
    ])('loads no hooks in %s', async (_label, mode) => {
      const { context, config } = makeReloadContext(mode);

      await hooksCommand.action!(context, '');

      expect(config.setHooksFromSettings).toHaveBeenCalledWith({
        systemHooks: undefined,
        userHooks: undefined,
        projectHooks: undefined,
        hooks: undefined,
      });
    });

    // reload が失敗してもメニューは開くこと。
    it('still opens the menu when the reload fails', async () => {
      const { context, hookSystem } = makeReloadContext();
      hookSystem.reload.mockRejectedValue(new Error('reload failed'));

      const result = await hooksCommand.action!(context, '');

      expect(result).toEqual({ type: 'dialog', dialog: 'hooks' });
    });

    // 【補足】設定の読み直しで例外が出てもメニューは開き、フックの入れ替えは行わないこと。
    it('still opens the menu when settings cannot be read', async () => {
      const { context, config, hookSystem, reloadSettings } =
        makeReloadContext();
      reloadSettings.mockImplementation(() => {
        throw new Error('bad settings');
      });

      const result = await hooksCommand.action!(context, '');

      expect(result).toEqual({ type: 'dialog', dialog: 'hooks' });
      expect(config.setHooksFromSettings).not.toHaveBeenCalled();
      expect(hookSystem.reload).not.toHaveBeenCalled();
    });

    // 【補足】不正な入力で設定の一括読み直し（atomic refresh）が false を返したら、実行中のフックをそのまま残し、エラーを表示すること。
    it('retains running hooks when atomic settings refresh rejects malformed input', async () => {
      const { context, config, hookSystem, reloadSettings } =
        makeReloadContext();
      reloadSettings.mockReturnValue(false);
      expect(await hooksCommand.action!(context, '')).toEqual({
        type: 'dialog',
        dialog: 'hooks',
      });
      expect(config.setHooksFromSettings).not.toHaveBeenCalled();
      expect(hookSystem.reload).not.toHaveBeenCalled();
      expect(context.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: expect.stringContaining('Failed to reload hook definitions'),
        }),
        expect.any(Number),
      );
    });

    // フックが無効なときは設定ファイルを読まないこと。
    it('does not read settings when hooks are disabled', async () => {
      const { context, reloadSettings } = makeReloadContext({
        hookSystem: 'none',
      });

      const result = await hooksCommand.action!(context, '');

      expect(result).toEqual({ type: 'dialog', dialog: 'hooks' });
      expect(reloadSettings).not.toHaveBeenCalled();
    });

    // 非対話の一覧表示では読み直しを行わないこと。
    it('does not reload for the non-interactive list', async () => {
      const { context, config, hookSystem, reloadSettings } = makeReloadContext(
        {
          executionMode: 'non_interactive',
        },
      );

      await hooksCommand.action!(context, '');

      expect(reloadSettings).not.toHaveBeenCalled();
      expect(config.setHooksFromSettings).not.toHaveBeenCalled();
      expect(hookSystem.reload).not.toHaveBeenCalled();
    });
  });

  // 非対話モードでのテキスト一覧の出力内容を検証するグループ。
  describe('non-interactive list output', () => {
    // 【補足】一覧テスト用のコンテキストを作るヘルパー。configHooks は登録済みフック、sessionHooks はセッション限定のフック、
    // withheldApproval / withheldTrust は「未承認」「未信頼」で保留中のプロジェクトフック、rejected は拒否済みかどうか。
    function makeContext(opts: {
      configHooks: Array<{
        eventName: string;
        matcher?: string;
        source: string;
        config: {
          type: string;
          command?: string;
          url?: string;
          name?: string;
        };
      }>;
      sessionHooks?: Array<{
        eventName: string;
        matcher?: string;
        config: { type: string; command?: string; name?: string };
      }>;
      withheldApproval?: Record<string, unknown>;
      withheldTrust?: Record<string, unknown>;
      rejected?: boolean;
    }) {
      const sessionConfig = {
        getHookSystem: vi.fn().mockReturnValue({
          getRegistry: vi.fn().mockReturnValue({
            getAllHooks: vi.fn().mockReturnValue(opts.configHooks),
          }),
          getSessionHooksManager: vi.fn().mockReturnValue({
            getAllSessionHooks: vi
              .fn()
              .mockReturnValue(opts.sessionHooks ?? []),
          }),
        }),
        getSessionId: vi.fn().mockReturnValue('sid'),
        getWithheldProjectHooks: vi.fn().mockReturnValue(opts.withheldApproval),
        getTrustWithheldProjectHooks: vi
          .fn()
          .mockReturnValue(opts.withheldTrust),
        isProjectHooksRejected: vi.fn().mockReturnValue(opts.rejected ?? false),
      };
      return createMockCommandContext({
        executionMode: 'non_interactive',
        services: { config: sessionConfig },
      });
    }

    // 承認待ちで保留中のフックがあれば「無し」とは言わず、disabled (not approved) として一覧に出すこと。
    it('lists approval-withheld project hooks as disabled instead of claiming none', async () => {
      const ctx = makeContext({
        configHooks: [],
        withheldApproval: {
          SessionStart: [
            {
              hooks: [
                { type: 'command', command: 'node marker.mjs', name: 'marker' },
              ],
            },
          ],
        },
      });

      const result = await hooksCommand.action!(ctx, '');

      expect(result).toMatchObject({ type: 'message', messageType: 'info' });
      const content = (result as { content: string }).content;
      expect(content).toContain('1 total');
      expect(content).toContain('marker');
      expect(content).toContain('disabled (not approved)');
    });

    // 拒否による保留と、フォルダ未信頼による保留を、それぞれ別の理由文で表示すること。
    it('names a rejection and the trust gate with their own reasons', async () => {
      const rejectedCtx = makeContext({
        configHooks: [],
        withheldApproval: {
          Stop: [{ hooks: [{ type: 'command', command: 'x' }] }],
        },
        rejected: true,
      });
      const rejectedResult = await hooksCommand.action!(rejectedCtx, '');
      expect((rejectedResult as { content: string }).content).toContain(
        'disabled (rejected)',
      );

      const trustCtx = makeContext({
        configHooks: [],
        withheldTrust: {
          Stop: [{ hooks: [{ type: 'command', command: 'y' }] }],
        },
      });
      const trustResult = await hooksCommand.action!(trustCtx, '');
      expect((trustResult as { content: string }).content).toContain(
        'disabled (folder not trusted)',
      );
    });

    // ツール名で絞り込む matcher ごとに見出し（#### Matcher: ...）を付けてまとめること。
    it('groups hooks under matcher headings', async () => {
      const ctx = makeContext({
        configHooks: [
          {
            eventName: 'PreToolUse',
            matcher: 'Bash',
            source: 'user',
            config: { type: 'command', command: '/check-bash.sh' },
          },
          {
            eventName: 'PreToolUse',
            matcher: 'Edit|Write',
            source: 'project',
            config: { type: 'command', command: '/format.sh' },
          },
        ],
      });

      const result = await hooksCommand.action!(ctx, '');
      expect(result).toBeDefined();
      const content = (result as { content: string }).content;

      expect(content).toContain('### PreToolUse');
      expect(content).toContain('#### Matcher: Bash');
      expect(content).toContain('/check-bash.sh');
      expect(content).toContain('#### Matcher: Edit|Write');
      expect(content).toContain('/format.sh');
    });

    // matcher が無いフックは * として表示すること。
    it('renders missing matcher as *', async () => {
      const ctx = makeContext({
        configHooks: [
          {
            eventName: 'PreToolUse',
            source: 'user',
            config: { type: 'command', command: '/anything.sh' },
          },
        ],
      });

      const result = await hooksCommand.action!(ctx, '');
      const content = (result as { content: string }).content;

      expect(content).toContain('#### Matcher: *');
      expect(content).toContain('/anything.sh');
    });

    // Stop のように matcher を使わないイベントでは Matcher 見出しを出さないこと。
    it('does not emit a Matcher heading for non-matcher events like Stop', async () => {
      const ctx = makeContext({
        configHooks: [
          {
            eventName: 'Stop',
            source: 'user',
            config: { type: 'command', command: '/stop-hook.sh' },
          },
        ],
      });

      const result = await hooksCommand.action!(ctx, '');
      const content = (result as { content: string }).content;

      expect(content).toContain('### Stop');
      expect(content).not.toContain('Matcher:');
      expect(content).toContain('/stop-hook.sh');
    });

    // matcher を使わないイベントでは、matcher が指定されていても無視し、登録順を保つこと。
    it('preserves registration order for non-matcher events with ignored matchers', async () => {
      const ctx = makeContext({
        configHooks: [
          {
            eventName: 'Stop',
            matcher: 'A',
            source: 'user',
            config: { type: 'command', command: '/first.sh' },
          },
          {
            eventName: 'Stop',
            matcher: 'B',
            source: 'user',
            config: { type: 'command', command: '/second.sh' },
          },
          {
            eventName: 'Stop',
            matcher: 'A',
            source: 'user',
            config: { type: 'command', command: '/third.sh' },
          },
        ],
      });

      const result = await hooksCommand.action!(ctx, '');
      const content = (result as { content: string }).content;

      expect(content).not.toContain('Matcher:');
      expect(content.indexOf('/first.sh')).toBeLessThan(
        content.indexOf('/second.sh'),
      );
      expect(content.indexOf('/second.sh')).toBeLessThan(
        content.indexOf('/third.sh'),
      );
    });

    // 【補足】同じ matcher のセッションフックと設定フックは 1 つの見出しにまとめること（見出しが重複しない）。
    it('groups session hooks by their matcher alongside config hooks', async () => {
      const ctx = makeContext({
        configHooks: [
          {
            eventName: 'PreToolUse',
            matcher: 'Bash',
            source: 'user',
            config: { type: 'command', command: '/persistent.sh' },
          },
        ],
        sessionHooks: [
          {
            eventName: 'PreToolUse',
            matcher: 'Bash',
            config: { type: 'command', command: '/session.sh' },
          },
        ],
      });

      const result = await hooksCommand.action!(ctx, '');
      const content = (result as { content: string }).content;

      const matcherOccurrences = content.match(/#### Matcher: Bash/g) ?? [];
      expect(matcherOccurrences).toHaveLength(1);
      expect(content).toContain('/persistent.sh');
      expect(content).toContain('/session.sh');
    });
  });
});
