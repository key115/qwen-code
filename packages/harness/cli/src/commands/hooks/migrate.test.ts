/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/hooks/migrate.ts の `qwen hooks migrate --from-claude`
// （handleMigrateFromClaude / createMigrateCommand）を検証するユニットテスト。
// Claude Code の .claude/settings(.local).json に書かれたフック設定を読み取り、
// この CLI のプロジェクト設定（.qwen/settings.json の hooks）へ移す処理を対象とする。
// 検証の観点:
//   - 移行元ファイルの有無・優先順位（settings.local.json が優先）・JSON（コメント付き含む）の解析
//   - イベント種別・matcher・timeout・sequential などの各項目が保持されること
//   - $CLAUDE_PROJECT_DIR → $QWEN_PROJECT_DIR への置換
//   - 既存フックとのマージ、保存失敗時のエラー処理、終了コード
// 実ファイルには触れず、node:fs と設定サービスをすべてモックして入出力だけを観察する。
// 【補足】import 群の途中に vi.mock がある点に注意。vi.mock は巻き上げ（hoist）されて
// どの import よりも先に実行されるため、記述位置に関係なくモックが効く。
import { resolveCommandSettings as loadSettings } from '../../config/createCliSettingsService.js';
vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(),
}));
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
  type MockInstance,
} from 'vitest';
import * as fs from 'node:fs';
import { SettingScope } from '../../config/settings.js';
import { runLogger, CONFIG_DIR } from '@qwen-code/core';
import { createMigrateCommand, handleMigrateFromClaude } from './migrate.js';
import { exitCli } from '../../utils/exitCli.js';

// 【補足】node:fs を自動モック化し、existsSync / readFileSync の戻り値をテストごとに指定する。
// exitCli はプロセス終了を伴うため、呼ばれた引数（終了コード）だけ記録するモックにする。
vi.mock('node:fs');
vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

// 【補足】settings.js は本物（vi.importActual）を使い SettingScope などの定数は残しつつ、
// loadSettings だけをモック関数に差し替える部分モック。Java の Mockito.spy に近い使い方。
vi.mock('../../config/settings.js', async () => {
  const actual = await vi.importActual('../../config/settings.js');
  return {
    ...actual,
    loadSettings: vi.fn(),
  };
});

// 【補足】vi.mocked(fs) は型だけを「モック済み」に変える補助関数で、実行時の値はそのまま。
// これにより mockedFs.existsSync.mockReturnValue(...) を型エラーなしで書ける。
const mockedLoadSettings = loadSettings as Mock;
const mockedFs = vi.mocked(fs);

describe('migrate command', () => {
  let mockSetValue: Mock;
  let mockMutateScope: Mock;
  let debugLoggerLogSpy: MockInstance;
  let debugLoggerErrorSpy: MockInstance;
  let originalCwd: () => string;

  // 【補足】各テスト共通の準備:
  //   1. すべてのモックをリセット
  //   2. mutateScope（設定スコープを書き換える API）を偽装し、mutation コールバック内の
  //      set(['hooks', イベント名], 値) を hooks オブジェクトに集め、最後に mockSetValue に渡す。
  //      → テストは mockSetValue.mock.calls[0][2] で「保存されたフック全体」を取り出して検査できる。
  //   3. runLogger の log / error をスパイして出力メッセージを検証可能にする
  //   4. process.cwd を固定パスに差し替え、.claude ディレクトリの探索先を決定的にする
  beforeEach(() => {
    vi.resetAllMocks();

    mockSetValue = vi.fn();
    mockMutateScope = vi.fn((_scope, mutation) => {
      const hooks: Record<string, unknown> = {};
      mutation({
        set: (path: string[], value: unknown) => {
          hooks[path[1]] = value;
        },
      });
      mockSetValue(SettingScope.Project, 'hooks', hooks);
      return true;
    });
    debugLoggerLogSpy = vi.spyOn(runLogger, 'log').mockImplementation(() => {});
    debugLoggerErrorSpy = vi
      .spyOn(runLogger, 'error')
      .mockImplementation(() => {});

    // Mock process.cwd()
    // process.cwd() をモックに置き換える。
    originalCwd = process.cwd;
    process.cwd = vi.fn(() => '/test/project');

    mockedLoadSettings.mockReturnValue({
      merged: {
        hooks: {},
      },
      setValue: mockSetValue,
      mutateScope: mockMutateScope,
      project: { path: `/test/project/${CONFIG_DIR}` },
    });
  });

  // 【補足】cwd を元に戻し、spyOn で差し替えた関数を本物へ復元する（他テストへの影響防止）。
  afterEach(() => {
    process.cwd = originalCwd;
    vi.restoreAllMocks();
  });

  // 【補足】it.each は表形式のパラメーター化テスト（JUnit の @ParameterizedTest 相当）。
  // 中国語のケース名は順に「保存成功」「保存失敗」「移行対象なし」「移行元ファイルなし」「移行元の解析失敗」。
  // コマンド経由（parseAsync）で実行し、exitCli に渡る終了コードが実際の結果を反映することを確認する。
  // 失敗時（code !== 0）に「Migration complete!」と誤って表示しないことも併せて検証する。
  // 「移行対象なし」が 0 で終わるのは、エラーではなく単に何もしなかっただけだから。
  // parseAsync の { from: 'user' } は「argv にノードやスクリプト名が含まれていない」ことを commander に伝える指定。
  it.each([
    {
      name: '保存成功',
      source: '{"hooks":{"PreToolUse":[]}}',
      exists: true,
      saved: true,
      code: 0,
    },
    {
      name: '保存失败',
      source: '{"hooks":{"PreToolUse":[]}}',
      exists: true,
      saved: false,
      code: 1,
    },
    {
      name: '没有待迁移内容',
      source: '{}',
      exists: true,
      saved: true,
      code: 0,
    },
    { name: '源文件不存在', source: '{}', exists: false, saved: true, code: 1 },
    {
      name: '源文件解析失败',
      source: '{bad',
      exists: true,
      saved: true,
      code: 1,
    },
  ])('$name 时退出码反映真实结果', async ({ source, exists, saved, code }) => {
    mockedFs.existsSync.mockReturnValue(exists);
    mockedFs.readFileSync.mockReturnValue(source);
    mockMutateScope.mockReturnValue(saved);

    await createMigrateCommand().parseAsync(['--from-claude'], {
      from: 'user',
    });

    expect(exitCli).toHaveBeenCalledWith(code);
    if (code !== 0) {
      expect(debugLoggerLogSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('Migration complete!'),
      );
    }
  });

  // 【補足】.claude 配下に設定ファイルが無い場合、エラーメッセージを出して何も保存しないこと。
  it('should log error when no Claude settings files exist', async () => {
    mockedFs.existsSync.mockReturnValue(false);

    await handleMigrateFromClaude();

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      'No Claude Code settings found in .claude directory. Expected settings.json or settings.local.json',
    );
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  // 【補足】settings.json だけが存在するケース（existsSync はパス末尾で判定）。
  // matcher / command / type / timeout がそのまま移行され、進捗メッセージが出力されることを確認。
  it('should migrate hooks from settings.json when it exists', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [
              {
                type: 'command',
                command: 'echo "Before Edit"',
                timeout: 30,
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockImplementation((path) =>
      path.toString().endsWith('settings.json'),
    );

    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Project,
      'hooks',
      expect.objectContaining({
        PreToolUse: expect.arrayContaining([
          expect.objectContaining({
            matcher: 'Edit',
            hooks: expect.arrayContaining([
              expect.objectContaining({
                command: 'echo "Before Edit"',
                type: 'command',
                timeout: 30,
              }),
            ]),
          }),
        ]),
      }),
    );

    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('Found Claude Code settings'),
    );
    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('Migrating 1 hook event'),
    );
    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      `✓ Hooks successfully migrated to ${CONFIG_DIR}/settings.json`,
    );
  });

  // 【補足】両方存在する場合は個人用の settings.local.json を読むこと（readFileSync の引数で確認）。
  it('should prefer settings.local.json over settings.json', async () => {
    const localSettings = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo "Local session start"',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(localSettings));

    await handleMigrateFromClaude();

    expect(mockedFs.readFileSync).toHaveBeenCalledWith(
      expect.stringContaining('settings.local.json'),
      'utf-8',
    );
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Project,
      'hooks',
      expect.objectContaining({
        SessionStart: expect.any(Array),
      }),
    );
  });

  // 【補足】サポートする 9 種類のフックイベントがすべて移行先に存在することを確認。
  it('should migrate all supported event types', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo 1' }] }],
        PostToolUse: [{ hooks: [{ type: 'command', command: 'echo 2' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo 3' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo 4' }] }],
        SubAgentStop: [{ hooks: [{ type: 'command', command: 'echo 5' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo 6' }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: 'echo 7' }] }],
        PreCompact: [{ hooks: [{ type: 'command', command: 'echo 8' }] }],
        Notification: [{ hooks: [{ type: 'command', command: 'echo 9' }] }],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];

    expect(migratedHooks).toHaveProperty('PreToolUse');
    expect(migratedHooks).toHaveProperty('PostToolUse');
    expect(migratedHooks).toHaveProperty('UserPromptSubmit');
    expect(migratedHooks).toHaveProperty('Stop');
    expect(migratedHooks).toHaveProperty('SubAgentStop');
    expect(migratedHooks).toHaveProperty('SessionStart');
    expect(migratedHooks).toHaveProperty('SessionEnd');
    expect(migratedHooks).toHaveProperty('PreCompact');
    expect(migratedHooks).toHaveProperty('Notification');
  });

  // 【補足】matcher 内のツール名変換の検証。期待値が入力と同じなのは、
  // これらのツール名が移行先でも同名のまま通用するため（変換しても値が変わらない）。
  it('should transform tool names in matchers', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit|Bash|Read|Write|Glob|Grep',
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.PreToolUse[0].matcher).toBe(
      'Edit|Bash|Read|Write|Glob|Grep',
    );
  });

  // 【補足】フックのシェルコマンド内の環境変数名を移行先の名前に置換すること。
  // 置換しないとフック実行時に変数が空になり、意図しないディレクトリでコマンドが動いてしまう。
  it('should replace $CLAUDE_PROJECT_DIR with $QWEN_PROJECT_DIR during migration', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'cd $CLAUDE_PROJECT_DIR && ls',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.PreToolUse[0].hooks[0].command).toBe(
      'cd $QWEN_PROJECT_DIR && ls',
    );
  });

  // 【補足】sequential（フックを順番に実行するフラグ）が保持されること。
  it('should preserve sequential flag', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            sequential: true,
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.PreToolUse[0].sequential).toBe(true);
  });

  // 【補足】フックごとの timeout（秒）が保持されること。
  it('should preserve timeout values', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo "test"',
                timeout: 60,
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.PreToolUse[0].hooks[0].timeout).toBe(60);
  });

  // 【補足】移行先に既存のフック（PostToolUse）がある場合、上書きせず追加でマージされること。
  // mutateScope を個別に差し替え、既存値を持つ next オブジェクトに set が書き込む形で再現している。
  it('should merge with existing Gemini hooks', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "claude"' }],
          },
        ],
      },
    };

    mockedLoadSettings.mockReturnValue({
      merged: {
        hooks: {
          PostToolUse: [
            {
              hooks: [{ type: 'command', command: 'echo "existing"' }],
            },
          ],
        },
      },
      setValue: mockSetValue,
      mutateScope: vi.fn((_scope, mutation) => {
        const next: Record<string, unknown> = {
          PostToolUse: [
            {
              hooks: [{ type: 'command', command: 'echo "existing"' }],
            },
          ],
        };
        mutation({
          set: (path: string[], value: unknown) => {
            next[path[1]] = value;
          },
        });
        mockSetValue(SettingScope.Project, 'hooks', next);
        return true;
      }),
      project: { path: `/test/project/${CONFIG_DIR}` },
    });

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks).toHaveProperty('PreToolUse');
    expect(migratedHooks).toHaveProperty('PostToolUse');
    expect(migratedHooks.PostToolUse[0].hooks[0].command).toBe(
      'echo "existing"',
    );
    expect(migratedHooks.PreToolUse[0].hooks[0].command).toBe('echo "claude"');
  });

  // 【補足】Claude の設定ファイルには // や /* */ コメントが入ることがあるため、
  // コメント付き JSON（JSONC）も解析できることを確認する。
  // 下のテンプレート文字列内のコメントはテストデータ（ファイル内容）であり、ソースのコメントではない。
  it('should handle JSON with comments', async () => {
    const claudeSettingsWithComments = `{
      // This is a comment
      "hooks": {
        /* Block comment */
        "PreToolUse": [
          {
            "hooks": [
              {
                "type": "command",
                "command": "echo test" // Inline comment
              }
            ]
          }
        ]
      }
    }`;

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(claudeSettingsWithComments);

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Project,
      'hooks',
      expect.objectContaining({
        PreToolUse: expect.any(Array),
      }),
    );
  });

  // 【補足】壊れた JSON でも例外で落ちず、「Error reading」を含むエラーを出して保存しないこと。
  it('should handle malformed JSON gracefully', async () => {
    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue('{ invalid json }');

    await handleMigrateFromClaude();

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error reading'),
    );
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  // 【補足】hooks キーが無い設定では「移行対象なし」と案内し、保存しないこと。
  it('should log info when no hooks are found in Claude settings', async () => {
    const claudeSettings = {
      someOtherSetting: 'value',
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      'No hooks found in Claude Code settings to migrate.',
    );
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  // 【補足】mutateScope が false（書き込み失敗）を返した場合にエラーメッセージを出すこと。
  it('should handle settings mutation failures gracefully', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));
    mockMutateScope.mockReturnValue(false);

    await handleMigrateFromClaude();

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      'Error saving migrated hooks: settings write failed',
    );
  });

  // 【補足】command が欠けた不完全なフックでも落ちずに、そのままの形で移行されること。
  it('should handle hooks with matcher but no command', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [
              {
                type: 'command',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.PreToolUse[0].matcher).toBe('Edit');
    expect(migratedHooks.PreToolUse[0].hooks[0].type).toBe('command');
  });

  // 【補足】空の hooks 配列は空のまま保持されること。
  it('should handle empty hooks array', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.PreToolUse[0].hooks).toEqual([]);
  });

  // 【補足】イベント設定が配列でない（不正形式）場合はそのイベントだけ飛ばし、他は移行すること。
  it('should handle non-array event config gracefully', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: 'not an array',
        PostToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks).not.toHaveProperty('PreToolUse');
    expect(migratedHooks).toHaveProperty('PostToolUse');
  });

  // 【補足】成功時に、保存先と「移行結果を確認してください」という案内が出力されること。
  it('should display migration instructions after successful migration', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      `✓ Hooks successfully migrated to ${CONFIG_DIR}/settings.json`,
    );
    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      `\nMigration complete! Please review the migrated hooks in ${CONFIG_DIR}/settings.json`,
    );
  });
});
