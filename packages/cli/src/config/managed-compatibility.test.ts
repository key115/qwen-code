/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import nodeOs from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeTree as describeTreeUnder } from '../test-utils/describe-tree.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { ExtensionStore } from '@qwen-code/qwen-code-core/extension/extension-store.js';
import {
  evaluateManagedCompatibility,
  type ManagedCompatibilityRuntime,
} from './managed-compatibility.js';

// 【補足】このファイルの役割: managed-compatibility.ts の evaluateManagedCompatibility() の単体テスト。
// `qwen serve`（デーモン）は新しいセッションを従来の「Legacy」エンジンと新しい「Managed」エンジンの
// どちらで動かすかを選ぶ。この関数は serve/managed-execution-engine.ts から呼ばれ、ワークスペースの
// 設定・環境変数・拡張機能などを読み取って、Managed で動かしてよいかを 3 種類で答える:
//   - compatible: Managed で実行してよい
//   - deferred: Managed が未対応の機能（MCP サーバー、フック、拡張、LSP、plan モード等）が
//     使われているので Legacy に任せる（reason に理由）
//   - unknown: 設定や環境が読めない・作業ディレクトリ次第で意味が変わる等、判断できない
// テストは実際の一時ディレクトリにユーザー設定・ワークスペース設定・システム設定を書き、
// 環境変数（QWEN_HOME 等）を runtime.environment で与えて、各状況の判定結果を検証する。
//
// 【補足】モックの意図: core の createDebugLogger を差し替え、タグ 'MANAGED_COMPATIBILITY' の
// ロガーの warn だけを compatibilityLog.warn に置き換えて、警告ログの内容を検証できるようにする。
const compatibilityLog = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
      >();
    return {
      ...actual,
      createDebugLogger: (tag?: string) =>
        tag === 'MANAGED_COMPATIBILITY'
          ? { ...actual.createDebugLogger(tag), warn: compatibilityLog.warn }
          : actual.createDebugLogger(tag),
    };
  },
);

describe('evaluateManagedCompatibility', () => {
  let root: string;
  let workspace: string;
  let qwenHome: string;
  let requestCwd: string;
  let runtime: ManagedCompatibilityRuntime & {
    workspaceCwd: string;
    workspaceTrusted: boolean;
    forwardedArgs: string[];
    liveMcpServers: boolean;
  };

  // 【補足】各テストで新しい一時ディレクトリを作り、その下に workspace / qwen-home / system を用意する。
  // realpathSync で macOS の /var → /private/var のようなシンボリックリンクを解決し、パス比較のずれを防ぐ。
  // runtime は「セッションホスト（子プロセス）から見たランタイム」の情報で、各テストが必要に応じて書き換える。
  beforeEach(() => {
    compatibilityLog.warn.mockClear();
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-managed-compat-')),
    );
    workspace = path.join(root, 'workspace');
    qwenHome = path.join(root, 'qwen-home');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(path.join(root, 'system'), { recursive: true });
    requestCwd = workspace;
    runtime = {
      workspaceCwd: workspace,
      workspaceTrusted: true,
      environment: {
        QWEN_HOME: qwenHome,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
          root,
          'system',
          'settings.json',
        ),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
          root,
          'system',
          'system-defaults.json',
        ),
      },
      forwardedArgs: [],
      liveMcpServers: false,
      hasLiveMcpServers() {
        return this.liveMcpServers;
      },
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 【補足】設定ファイルの場所を返す小さな補助関数群と、拡張ストアを作る store()。
  const writeJson = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const userSettings = () => path.join(qwenHome, 'settings.json');
  const workspaceSettings = () =>
    path.join(workspace, '.qwen', 'settings.json');
  const systemSettings = () => path.join(root, 'system', 'settings.json');
  const systemDefaults = () =>
    path.join(root, 'system', 'system-defaults.json');
  const store = () =>
    new ExtensionStore({
      extensionsDir: path.join(qwenHome, 'extensions'),
      storeDir: path.join(qwenHome, 'extension-store'),
    });

  const describeTree = () => describeTreeUnder(root);

  // Every evaluation must leave the tree and the process environment exactly
  // as it found them, whatever it answers.
  //
  // 日本語
  // どの判定結果でも、評価後のファイルツリーとプロセスの環境は、
  // 評価前と完全に一致しなければならない。
  const evaluate = async (approvalMode?: ApprovalMode) => {
    const treeBefore = describeTree();
    const environmentBefore = { ...process.env };
    const result = await evaluateManagedCompatibility(
      { workspaceCwd: requestCwd, ...(approvalMode ? { approvalMode } : {}) },
      runtime,
    );
    expect(describeTree()).toEqual(treeBefore);
    expect(process.env).toEqual(environmentBefore);
    return result;
  };

  // 【補足】何も設定していない信頼済みワークスペースは compatible。
  it('accepts an empty trusted workspace', async () => {
    await expect(evaluate()).resolves.toEqual({ status: 'compatible' });
  });

  it('accepts ordinary configuration', async () => {
    writeJson(userSettings(), {
      $version: 3,
      ui: { theme: 'Default' },
      hooks: { enabled: true, disabled: ['retired-hook'] },
    });
    writeJson(workspaceSettings(), { hooks: { PreToolUse: [] } });
    await store().ensureInitialized([]);
    await store().readSnapshot();

    await expect(evaluate(ApprovalMode.YOLO)).resolves.toEqual({
      status: 'compatible',
    });
  });

  // 【補足】deferred になる状況の一覧。各行は [説明, 状況を作る関数 arrange, 期待する reason]。
  // it.each<[...]> の型引数で各行のタプル型を指定している。
  // 未信頼ワークスペース、デーモンが転送する特殊な引数、MCP サーバー（どのスコープの設定でも、
  // 実行中に追加されたものも、.mcp.json も）、ツール探索コマンド、フック、plan モード、拡張機能など。
  it.each<[string, () => void | Promise<void>, string]>([
    [
      'an untrusted workspace',
      () => {
        runtime.workspaceTrusted = false;
      },
      'the workspace is not trusted',
    ],
    [
      'restored user questions',
      () => {
        runtime.forwardedArgs = ['--restore-ask-user-question'];
      },
      'the daemon restores unanswered user questions',
    ],
    [
      'a known argument forwarded after an unknown one',
      () => {
        runtime.forwardedArgs = [
          '--managed-extensions',
          '/opt/extensions',
          '--restore-ask-user-question',
        ];
      },
      'the daemon restores unanswered user questions',
    ],
    [
      'live MCP servers',
      () => {
        runtime.liveMcpServers = true;
      },
      'MCP servers were added to the running workspace',
    ],
    [
      'user MCP servers',
      () =>
        writeJson(userSettings(), {
          mcpServers: { demo: { command: 'demo' } },
        }),
      'MCP servers are configured in settings',
    ],
    [
      'workspace MCP servers',
      () =>
        writeJson(workspaceSettings(), {
          mcpServers: { demo: { command: 'demo' } },
        }),
      'MCP servers are configured in settings',
    ],
    [
      'system MCP servers',
      () =>
        writeJson(systemSettings(), {
          mcpServers: { demo: { command: 'demo' } },
        }),
      'MCP servers are configured in settings',
    ],
    [
      'system default MCP servers',
      () =>
        writeJson(systemDefaults(), {
          mcpServers: { demo: { command: 'demo' } },
        }),
      'MCP servers are configured in settings',
    ],
    [
      'an MCP server command',
      () => writeJson(userSettings(), { mcp: { serverCommand: 'demo' } }),
      'an MCP server command is configured',
    ],
    [
      // A host's process.env returns nothing for a name like an array index,
      // so the host keeps `$0` as it is.
      //
      // 日本語
      // 配列の添字のような名前をホストの process.env から検索しても値は得られない。
      // そのため、ホストは `$0` をそのまま保持する。
      'an MCP server command with a placeholder a host keeps',
      () => {
        runtime = {
          ...runtime,
          environment: { ...runtime.environment, '0': '' },
        };
        writeJson(userSettings(), { mcp: { serverCommand: '$0' } });
      },
      'an MCP server command is configured',
    ],
    [
      'a tool discovery command',
      () =>
        writeJson(workspaceSettings(), { tools: { discoveryCommand: 'demo' } }),
      'a tool discovery or call command is configured',
    ],
    [
      'a tool call command',
      () => writeJson(userSettings(), { tools: { callCommand: 'demo' } }),
      'a tool discovery or call command is configured',
    ],
    [
      'user hooks',
      () =>
        writeJson(userSettings(), {
          hooks: { PreToolUse: [{ hooks: [{ type: 'command' }] }] },
        }),
      'hooks are configured in settings',
    ],
    [
      'project hooks',
      () =>
        writeJson(workspaceSettings(), {
          hooks: { Stop: [{ hooks: [{ type: 'command' }] }] },
        }),
      'hooks are configured in settings',
    ],
    [
      'system hooks',
      () =>
        writeJson(systemSettings(), {
          hooks: { SessionStart: [{ hooks: [{ type: 'command' }] }] },
        }),
      'hooks are configured in settings',
    ],
    [
      'a hooks entry that is not a list',
      () => writeJson(userSettings(), { hooks: { PreToolUse: {} } }),
      'hooks are configured in settings',
    ],
    [
      'plan mode from settings',
      () => writeJson(userSettings(), { tools: { approvalMode: 'plan' } }),
      'plan mode needs tools the engine does not provide',
    ],
    [
      'plan mode spelled another way in settings',
      () =>
        writeJson(workspaceSettings(), { tools: { approvalMode: ' Plan ' } }),
      'plan mode needs tools the engine does not provide',
    ],
    [
      'project MCP servers',
      () =>
        writeJson(path.join(workspace, '.mcp.json'), {
          mcpServers: { demo: { command: 'demo' } },
        }),
      'MCP servers are configured in the project MCP file',
    ],
    [
      'an installed extension',
      () =>
        fs.mkdirSync(path.join(qwenHome, 'extensions', 'demo'), {
          recursive: true,
        }),
      'extensions are installed',
    ],
  ])('defers %s', async (_name, arrange, reason) => {
    await arrange();

    await expect(evaluate()).resolves.toEqual({ status: 'deferred', reason });
  });

  it('certifies a forwarded LSP flag that the runtime resolves off', async () => {
    // Only the kill switch produces this combination: the daemon still
    // forwards `--experimental-lsp`, but every child inherits
    // QWEN_CODE_DISABLE_LSP and resolves LSP off, so deferring would strand
    // the session for a capability that will not start.
    //
    // 日本語
    // この組み合わせになるのは無効化スイッチを使った場合だけ。
    // デーモンは `--experimental-lsp` を渡すが、子プロセスはすべて
    // QWEN_CODE_DISABLE_LSP を継承して LSP を無効にする。
    // 起動しない機能を理由に判定結果を deferred にすると、セッションを開始できなくなる。
    runtime.forwardedArgs = ['--experimental-lsp'];
    runtime = {
      ...runtime,
      environment: {
        ...runtime.environment,
        QWEN_CODE_DISABLE_LSP: '1',
      },
    };

    await expect(evaluate()).resolves.toEqual({ status: 'compatible' });
  });

  // 【補足】以下 3 件は LSP の有効化判定（lsp-opt-in.ts の isLspOptedIn を使用）に関するテスト。
  it('defers when a user-scoped setting enables LSP', async () => {
    writeJson(userSettings(), { tools: { lspEnabled: true } });

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'the daemon enables LSP for its sessions',
    });
  });

  it('defers when the runtime environment enables LSP', async () => {
    runtime = {
      ...runtime,
      environment: {
        ...runtime.environment,
        QWEN_CODE_ENABLE_LSP: '1',
      },
    };

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'the daemon enables LSP for its sessions',
    });
  });

  it('re-reads LSP enablement after the settings file changes', async () => {
    // A daemon caches nothing between evaluations: a settings write that
    // arrives after the runtime was constructed must be seen by the next
    // selection, not only by the next process.
    //
    // 日本語
    // デーモンは評価間でキャッシュしない。ランタイムを構築した後の
    // 設定の書き込みは、次のプロセスを待たずに
    // 次の選択で反映されなければならない。
    await expect(evaluate()).resolves.toEqual({ status: 'compatible' });

    writeJson(userSettings(), { tools: { lspEnabled: true } });

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'the daemon enables LSP for its sessions',
    });
  });

  // 【補足】plan モードは Managed エンジンが提供しないツールを必要とするので deferred。
  // ただしセッション要求で別の承認モードを指定すれば、設定ファイルの plan モードは上書きされる。
  it('defers plan mode requested by the session', async () => {
    await expect(evaluate(ApprovalMode.PLAN)).resolves.toEqual({
      status: 'deferred',
      reason: 'plan mode needs tools the engine does not provide',
    });
  });

  it('lets a requested approval mode replace plan mode from settings', async () => {
    writeJson(userSettings(), { tools: { approvalMode: 'plan' } });

    await expect(evaluate(ApprovalMode.DEFAULT)).resolves.toEqual({
      status: 'compatible',
    });
  });

  it('defers a session outside the runtime workspace', async () => {
    fs.mkdirSync(path.join(root, 'other'));
    requestCwd = path.join(root, 'other');

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'the session directory is not the runtime workspace',
    });
  });

  // 【補足】unknown になる状況の一覧。ディレクトリやホームが解決できない、未知の引数、環境変数が読めない、
  // 設定の場所が相対パス（＝子プロセスの作業ディレクトリ次第で別の場所を指す）、設定ファイルが壊れている、
  // 拡張ストアがロックされている等。安全側に倒して「判断できない」と答える。
  it.each<[string, () => void | Promise<void>, string]>([
    [
      'a session directory that cannot be resolved',
      () => {
        requestCwd = path.join(root, 'missing');
      },
      'the session or workspace directory could not be resolved',
    ],
    [
      'a workspace that cannot be resolved',
      () => {
        runtime = { ...runtime, workspaceCwd: path.join(root, 'missing') };
      },
      'the session or workspace directory could not be resolved',
    ],
    [
      'a forwarded argument the evaluation does not know',
      () => {
        runtime.forwardedArgs = ['--managed-extensions', '/opt/extensions'];
      },
      'the daemon forwards an argument the evaluation does not know',
    ],
    [
      'a runtime without an environment',
      () => {
        runtime = {
          ...runtime,
          environment: undefined as unknown as NodeJS.ProcessEnv,
        };
      },
      'the home directory or the environment could not be read',
    ],
    [
      'an environment that cannot be read',
      () => {
        const environment = { ...runtime.environment };
        Object.defineProperty(environment, 'QWEN_HOME', {
          enumerable: true,
          get() {
            throw new Error('unreadable');
          },
        });
        runtime = { ...runtime, environment };
      },
      'the home directory or the environment could not be read',
    ],
    [
      // The environment is read before the home directory is checked.
      //
      // 日本語
      // ホームディレクトリを確認する前に、環境変数を読む。
      'an environment that cannot be read, with a relative home directory',
      () => {
        vi.stubEnv('HOME', 'home');
        vi.stubEnv('USERPROFILE', 'home');
        const environment = { ...runtime.environment };
        Object.defineProperty(environment, 'QWEN_HOME', {
          enumerable: true,
          get() {
            throw new Error('unreadable');
          },
        });
        runtime = { ...runtime, environment };
      },
      'the home directory or the environment could not be read',
    ],
    [
      // A session host would receive QWEN_HOME=alt=home, a relative path.
      //
      // 日本語
      // セッションホストが受け取る QWEN_HOME=alt=home は相対パス。
      'a variable name that contains =',
      () => {
        vi.stubEnv('HOME', root);
        vi.stubEnv('USERPROFILE', root);
        const { QWEN_HOME: _home, ...environment } = runtime.environment;
        runtime = {
          ...runtime,
          environment: { ...environment, 'QWEN_HOME=alt': 'home' },
        };
      },
      'the home directory or the environment could not be read',
    ],
    [
      'a home directory that does not exist',
      () => {
        vi.stubEnv('HOME', path.join(root, 'missing'));
        vi.stubEnv('USERPROFILE', path.join(root, 'missing'));
      },
      'the home directory or the environment could not be read',
    ],
    [
      // The home directory is read before the locations are checked.
      //
      // 日本語
      // 各設定位置を確認する前に、ホームディレクトリを読む。
      'a home directory that does not exist, with a relative QWEN_HOME',
      () => {
        vi.stubEnv('HOME', path.join(root, 'missing'));
        vi.stubEnv('USERPROFILE', path.join(root, 'missing'));
        runtime = {
          ...runtime,
          environment: { ...runtime.environment, QWEN_HOME: 'qwen-home' },
        };
      },
      'the home directory or the environment could not be read',
    ],
    [
      'a relative QWEN_HOME',
      () => {
        runtime = {
          ...runtime,
          environment: { ...runtime.environment, QWEN_HOME: 'qwen-home' },
        };
      },
      'a settings location in the environment depends on the working directory',
    ],
    [
      // Spawn passes on inherited keys too.
      //
      // 日本語
      // 起動する子には継承したキーも渡す。
      'an inherited relative QWEN_HOME',
      () => {
        vi.stubEnv('HOME', root);
        vi.stubEnv('USERPROFILE', root);
        const { QWEN_HOME: _home, ...environment } = runtime.environment;
        runtime = {
          ...runtime,
          environment: Object.assign(
            Object.create({ QWEN_HOME: 'qwen-home' }) as NodeJS.ProcessEnv,
            environment,
          ),
        };
      },
      'a settings location in the environment depends on the working directory',
    ],
    [
      'a relative system settings path',
      () => {
        runtime = {
          ...runtime,
          environment: {
            ...runtime.environment,
            QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
              'system',
              'settings.json',
            ),
          },
        };
      },
      'a settings location in the environment depends on the working directory',
    ],
    [
      // The system paths are used as they are, so `~` is not the home here.
      //
      // 日本語
      // システムのパスはそのまま使う。この場合、`~` はホームに展開されない。
      'a system defaults path that starts with ~',
      () => {
        runtime = {
          ...runtime,
          environment: {
            ...runtime.environment,
            QWEN_CODE_SYSTEM_DEFAULTS_PATH: '~/system-defaults.json',
          },
        };
      },
      'a settings location in the environment depends on the working directory',
    ],
    [
      // Only `~`, `~/` and `~\` expand against the home directory.
      //
      // 日本語
      // ホームディレクトリを基準に展開するのは `~`、`~/`、`~\` だけ。
      'a QWEN_HOME that starts with ~ and a name',
      () => {
        runtime = {
          ...runtime,
          environment: { ...runtime.environment, QWEN_HOME: '~qh' },
        };
      },
      'a settings location in the environment depends on the working directory',
    ],
    [
      // A session host receives 123 as the relative path "123".
      //
      // 日本語
      // セッションホストは 123 を相対パスの文字列 "123" として受け取る。
      'a settings location whose string form is relative',
      () => {
        runtime = {
          ...runtime,
          environment: {
            ...runtime.environment,
            QWEN_HOME: 123 as unknown as string,
          },
        };
      },
      'a settings location in the environment depends on the working directory',
    ],
    [
      // The location is checked before the settings are read.
      //
      // 日本語
      // 設定を読む前に、その位置を確認する。
      'a relative location with settings that cannot be read',
      () => {
        runtime = {
          ...runtime,
          environment: { ...runtime.environment, QWEN_HOME: 'qwen-home' },
        };
        fs.writeFileSync(workspaceSettings(), '{ "ui": ');
      },
      'a settings location in the environment depends on the working directory',
    ],
    [
      'unreadable settings',
      () => fs.writeFileSync(workspaceSettings(), '{ "ui": '),
      'the settings could not be read',
    ],
    [
      'an approval mode in settings that session creation rejects',
      () => writeJson(userSettings(), { tools: { approvalMode: 'bogus' } }),
      'the approval mode in settings is not valid',
    ],
    [
      'an unreadable project MCP file',
      () => fs.mkdirSync(path.join(workspace, '.mcp.json')),
      'the project MCP file could not be read or is malformed',
    ],
    [
      'a project MCP file that does not parse',
      () => fs.writeFileSync(path.join(workspace, '.mcp.json'), '{'),
      'the project MCP file could not be read or is malformed',
    ],
    [
      'a project MCP file without a servers object',
      () => writeJson(path.join(workspace, '.mcp.json'), {}),
      'the project MCP file could not be read or is malformed',
    ],
    [
      'a locked extension store',
      async () => {
        await store().ensureInitialized([]);
        fs.mkdirSync(path.join(qwenHome, 'extension-store', 'lock.lock'));
      },
      'the extension store is locked',
    ],
  ])('reports %s as unknown', async (_name, arrange, reason) => {
    await arrange();

    await expect(evaluate()).resolves.toEqual({ status: 'unknown', reason });
  });

  // 【補足】QWEN_HOME が ~ / ~/ / ~\ で始まる場合はホームディレクトリ基準で展開して読むことを確認
  // （ここでは拡張を置いて deferred になることで、正しい場所を読んだと判定している）。
  it.each([
    ['~/qwen-home', ''],
    ['~\\qwen-home', ''],
    ['~', 'qwen-home'],
  ])(
    'reads a QWEN_HOME of %s from the home directory',
    async (location, homeBelowRoot) => {
      const home = path.join(root, homeBelowRoot);
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      runtime = {
        ...runtime,
        environment: { ...runtime.environment, QWEN_HOME: location },
      };
      fs.mkdirSync(path.join(qwenHome, 'extensions', 'demo'), {
        recursive: true,
      });

      await expect(evaluate()).resolves.toEqual({
        status: 'deferred',
        reason: 'extensions are installed',
      });
    },
  );

  it.each<[string, string | undefined]>([
    ['an unset', undefined],
    ['an empty', ''],
  ])('reads the home directory for %s QWEN_HOME', async (_name, value) => {
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    const { QWEN_HOME: _home, ...environment } = runtime.environment;
    runtime = {
      ...runtime,
      environment:
        value === undefined
          ? environment
          : { ...environment, QWEN_HOME: value },
    };
    fs.mkdirSync(path.join(root, '.qwen', 'extensions', 'demo'), {
      recursive: true,
    });

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'extensions are installed',
    });
  });

  it('reads an empty system defaults path as unset', async () => {
    runtime = {
      ...runtime,
      environment: {
        ...runtime.environment,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: '',
      },
    };
    // Unset, the defaults sit beside the system settings file.
    //
    // 日本語
    // 未設定なら、既定値ファイルはシステム設定ファイルと同じディレクトリにある。
    writeJson(systemDefaults(), { mcpServers: { demo: { command: 'demo' } } });

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'MCP servers are configured in settings',
    });
  });

  // Settings loading resolves the home directory for the user directory and to
  // tell whether the workspace is the home directory.
  //
  // 日本語
  // 設定の読み込みでは、ユーザー設定のディレクトリを求め、
  // ワークスペースがホームと同じか判断するために、ホームディレクトリを解決する。
  it.each<[string, string, () => NodeJS.ProcessEnv]>([
    ['a relative home directory without QWEN_HOME', 'home', () => ({})],
    [
      'a relative home directory with a QWEN_HOME under ~',
      'home',
      () => ({ QWEN_HOME: '~/qwen-home' }),
    ],
    [
      'a relative home directory with an absolute QWEN_HOME',
      'home',
      () => ({ QWEN_HOME: qwenHome }),
    ],
    ['an empty home directory without QWEN_HOME', '', () => ({})],
    [
      'an empty home directory with a QWEN_HOME under ~',
      '',
      () => ({ QWEN_HOME: '~/qwen-home' }),
    ],
  ])('reports %s as unknown', async (_name, home, locations) => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const { QWEN_HOME: _home, ...environment } = runtime.environment;
    runtime = { ...runtime, environment: { ...environment, ...locations() } };

    await expect(evaluate()).resolves.toEqual({
      status: 'unknown',
      // libuv rejects a USERPROFILE shorter than three characters instead of
      // falling back to the user profile, so on Windows os.homedir() throws
      // for an empty one.
      //
      // 日本語
      // libuv は 3 文字未満の USERPROFILE をユーザープロファイルへフォールバックせず拒否する。
      // そのため Windows の os.homedir() では、
      // 空の値も例外になる。
      reason:
        home === '' && process.platform === 'win32'
          ? 'the home directory or the environment could not be read'
          : 'a settings location in the environment depends on the working directory',
    });
  });

  // 【補足】getter で例外を投げる環境変数を作り、unknown の理由と警告ログの内容を検証する。
  it('logs why the home directory or the environment could not be read', async () => {
    const environment = { ...runtime.environment };
    Object.defineProperty(environment, 'QWEN_HOME', {
      enumerable: true,
      get() {
        throw new Error('unreadable');
      },
    });
    runtime = { ...runtime, environment };

    await expect(evaluate()).resolves.toEqual({
      status: 'unknown',
      reason: 'the home directory or the environment could not be read',
    });
    expect(compatibilityLog.warn).toHaveBeenCalledWith(
      'The home directory or the environment could not be read:',
      expect.objectContaining({
        message:
          'The environment variable "QWEN_HOME" cannot be read: unreadable',
      }),
    );
  });

  // 【補足】読むたびに値が変わる getter を使い、環境変数を 1 回だけ読むこと（判定中に値が食い違わないこと）を確認。
  it('reads the environment once', async () => {
    // Read again, QWEN_HOME would name a relative directory.
    //
    // 日本語
    // QWEN_HOME を再度読み出すと、相対ディレクトリを指す。
    let reads = 0;
    const { QWEN_HOME: _home, ...environment } = runtime.environment;
    runtime = {
      ...runtime,
      environment: {
        ...environment,
        get QWEN_HOME() {
          reads += 1;
          return reads === 1 ? qwenHome : 'qwen-home';
        },
      },
    };
    fs.mkdirSync(path.join(qwenHome, 'extensions', 'demo'), {
      recursive: true,
    });

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'extensions are installed',
    });
    expect(reads).toBe(1);
  });

  // 【補足】os.homedir() を例外にして unknown になることを確認する。ESM では import した名前付き
  // エクスポートが元の値を保持するため、syncBuiltinESMExports() で書き換えを反映させ、finally で元に戻す。
  it('reports a home directory that cannot be looked up as unknown', async () => {
    // As on Windows for a USERPROFILE shorter than three characters. Builtin
    // named exports follow the module object only after a sync.
    //
    // 日本語
    // Windows で USERPROFILE が 3 文字未満の場合と同様。
    // 組み込みモジュールの名前付きエクスポートには、同期後にだけモジュールオブジェクトの変更が反映される。
    const homedir = nodeOs.homedir;
    nodeOs.homedir = () => {
      throw new Error('no home directory');
    };
    syncBuiltinESMExports();
    try {
      await expect(evaluate()).resolves.toEqual({
        status: 'unknown',
        reason: 'the home directory or the environment could not be read',
      });
    } finally {
      nodeOs.homedir = homedir;
      syncBuiltinESMExports();
    }
  });

  // Runs `check` as if on Windows. Only the platform checks change: paths
  // still follow the host's own rules.
  //
  // 日本語
  // Windows 上とみなして `check` を実行する。変えるのはプラットフォームの判定だけで、
  // パスは引き続き実行ホスト自身の規則に従う。
  const onWindows = async (check: () => Promise<void>) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await check();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  };

  // A path to a place that exists, which Windows counts as fully qualified:
  // Linux and macOS read `//x` as `/x`, and Windows reads it as a UNC path.
  //
  // 日本語
  // 実在し、Windows でも完全修飾とみなされるパス。
  // Linux と macOS は `//x` を `/x` として扱い、Windows は UNC パスとして扱う。
  const windowsPath = (location: string) =>
    process.platform === 'win32' ? location : `/${location}`;
  const stubWindowsHome = () => {
    vi.stubEnv('HOME', windowsPath(root));
    vi.stubEnv('USERPROFILE', windowsPath(root));
  };
  // System settings paths with a drive root that do not exist, so that the
  // platform's own defaults are not read.
  //
  // 日本語
  // 存在しないドライブのルートをシステム設定のパスに指定し、
  // 実行環境のシステムの既定値を読み込まないようにする。
  const windowsSystemPaths = {
    QWEN_CODE_SYSTEM_SETTINGS_PATH: 'C:\\qwen-system\\settings.json',
    QWEN_CODE_SYSTEM_DEFAULTS_PATH: 'C:\\qwen-system\\system-defaults.json',
  };

  // 【補足】Windows では、ドライブ名のない /path や C:path（ドライブ相対）は完全修飾パスではなく、
  // また環境変数名は大文字小文字を区別しないため小文字の qwen_home も有効な設定として扱われる。
  // そうした「作業ディレクトリ次第で意味が変わる」設定は unknown になることを確認する。
  it.each<[string, NodeJS.ProcessEnv]>([
    ['a rooted path without a drive', { QWEN_HOME: '/qwen-home' }],
    ['a rooted path with a backslash', { QWEN_HOME: '\\qwen-home' }],
    ['a drive-relative path', { QWEN_HOME: 'C:qwen-home' }],
    [
      'a system path without a drive',
      { QWEN_CODE_SYSTEM_SETTINGS_PATH: '/etc/qwen/settings.json' },
    ],
    ['a relative path spelled in lower case', { qwen_home: 'qwen-home' }],
    [
      'a system settings path spelled in lower case',
      { qwen_code_system_settings_path: 'qwen-settings.json' },
    ],
    [
      'a system defaults path spelled in mixed case',
      { Qwen_Code_System_Defaults_Path: 'qwen-defaults.json' },
    ],
  ])('reports %s on Windows as unknown', async (_name, environment) => {
    // Only the location under test: the test tree's own paths have no drive
    // and would count on Windows too, and so would a home without one.
    //
    // 日本語
    // テスト対象の場所だけを検証する。テストツリーのパス自体も、
    // ドライブなしのホームも、Windows ではドライブなしのパスとして判定にかかるため。
    stubWindowsHome();
    runtime = { ...runtime, environment };

    await onWindows(async () => {
      await expect(evaluate()).resolves.toEqual({
        status: 'unknown',
        reason:
          'a settings location in the environment depends on the working directory',
      });
    });
  });

  it('reads a value that is not a string as the string a session host receives', async () => {
    // Read as unset, QWEN_HOME would give the home directory's .qwen instead.
    //
    // 日本語
    // QWEN_HOME を未設定と扱うと、代わりにホームディレクトリの .qwen を使うことになる。
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    runtime = {
      ...runtime,
      environment: {
        ...runtime.environment,
        QWEN_HOME: [qwenHome] as unknown as string,
      },
    };
    fs.mkdirSync(path.join(qwenHome, 'extensions', 'demo'), {
      recursive: true,
    });

    await expect(evaluate()).resolves.toEqual({
      status: 'deferred',
      reason: 'extensions are installed',
    });
  });

  // 【補足】C:\ のようなドライブルート付きの完全修飾パスなら問題なしとして compatible。
  it('does not count a Windows location with a drive root', async () => {
    stubWindowsHome();
    runtime = {
      ...runtime,
      environment: { QWEN_HOME: 'C:\\qwen-home', ...windowsSystemPaths },
    };

    await onWindows(async () => {
      await expect(evaluate()).resolves.toEqual({ status: 'compatible' });
    });
  });

  it('reads a location spelled in another case on Windows', async () => {
    stubWindowsHome();
    runtime = {
      ...runtime,
      environment: { qwen_home: windowsPath(qwenHome), ...windowsSystemPaths },
    };
    fs.mkdirSync(path.join(qwenHome, 'extensions', 'demo'), {
      recursive: true,
    });

    await onWindows(async () => {
      await expect(evaluate()).resolves.toEqual({
        status: 'deferred',
        reason: 'extensions are installed',
      });
    });
  });

  it('reports a home directory without a drive on Windows as unknown', async () => {
    // The tree's root has no drive elsewhere; on Windows, drop its drive.
    //
    // 日本語
    // ほかの OS ではツリーのルートにドライブがないため、Windows ではドライブ部分を除く。
    const home = process.platform === 'win32' ? root.slice(2) : root;
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    runtime = { ...runtime, environment: {} };

    await onWindows(async () => {
      await expect(evaluate()).resolves.toEqual({
        status: 'unknown',
        reason:
          'a settings location in the environment depends on the working directory',
      });
    });
  });

  it('reports an invalid approval mode in settings even when the session requests one', async () => {
    writeJson(userSettings(), { tools: { approvalMode: 'bogus' } });

    await expect(evaluate(ApprovalMode.DEFAULT)).resolves.toEqual({
      status: 'unknown',
      reason: 'the approval mode in settings is not valid',
    });
  });
});
