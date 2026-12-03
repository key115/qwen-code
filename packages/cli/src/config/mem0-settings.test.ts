/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBundledMem0Server, bundledMem0Hooks } from './mem0-settings.js';
import * as runtimeInfo from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { resolveHookSettingsForConfig } from './hook-settings.js';

// 【補足】このファイルの役割: mem0-settings.ts の単体テスト。
// - createBundledMem0Server(): settings.json の memory.mem0 設定を検証し、同梱の「external-context」
//   MCP サーバー（外部の長期記憶サービス Mem0 / 互換 API を検索・保存する）の起動設定に変換する。
//   呼び出し元は config.ts。
// - bundledMem0Hooks(): 書き込みツール context_remember の実行前に確認を挟むフックを作る。
//   hook-settings.ts の resolveHookSettingsForConfig() 経由でシステムフックに追加される。
// 主な検証観点: API キーの値を設定に書き出さない（環境変数名だけを渡す）、URL や環境変数名の安全性、
// 書き込み可否に応じた公開ツール、そっくりな偽サーバー（リポジトリ由来）を同梱サーバーと誤認しないこと。
//
// 【補足】モックの意図:
// - node:fs の existsSync を差し替え、`.../mem0/main.js` だけは存在するものとして扱う
//   （実際の同梱アセットが無いテスト環境でも createBundledMem0Server が動くように）。
//   importOriginal で本物のモジュールを取り込み、他の関数はそのまま使う。
// - resolveBundleDir() を process.cwd() に固定し、アセットのパスを予測できるようにする。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (path: string) =>
      path.replaceAll('\\', '/').endsWith('/mem0/main.js') ||
      actual.existsSync(path),
  };
});
vi.mock('@qwen-code/qwen-code-core/utils/bundlePaths.js', () => ({
  resolveBundleDir: () => process.cwd(),
}));

// 【補足】vi.stubEnv で設定した環境変数や vi.spyOn の差し替えを各テスト後に元へ戻す。
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('bundled Mem0 settings', () => {
  // 【補足】既定（書き込み無効）では検索ツール context_search だけを公開し、trust: false とする。
  // サーバーへの設定は環境変数 QWEN_BUNDLED_MEM0_CONFIG に JSON で渡すが、そこには API キーの
  // 「環境変数名」（credentialEnv）だけを入れ、値は入れない（設定がログ等に出ても秘密が漏れない）。
  // baseUrl は origin と basePath に分解され、末尾の / は除去される。
  // userId 未指定時は 'qwen-' + 32 桁の 16 進ハッシュが自動で割り当てられ、baseUrl が違っても
  // 同じプロジェクトなら同じ値になることも確認している。
  it('generates a read-only scoped MCP without serializing credentials', () => {
    vi.stubEnv('MEM0_API_KEY', 'must-not-be-serialized');
    const server = createBundledMem0Server(
      { baseUrl: 'https://mem0.example/proxy/' },
      process.cwd(),
    );
    const config = JSON.parse(server.env!['QWEN_BUNDLED_MEM0_CONFIG']);
    expect(server.args).toEqual([join(process.cwd(), 'mem0', 'main.js')]);
    expect(server.includeTools).toEqual(['context_search']);
    expect(server.trust).toBe(false);
    expect(config.provider).toEqual({
      type: 'mem0',
      preset: 'mem0-v2',
      credentialEnv: 'MEM0_API_KEY',
      endpoint: {
        origin: 'https://mem0.example',
        basePath: '/proxy',
        allowInsecureHttp: false,
      },
      scope: { userId: expect.stringMatching(/^qwen-[a-f0-9]{32}$/u) },
    });
    expect(config.write).toBeUndefined();
    expect(JSON.stringify(server)).not.toContain('must-not-be-serialized');
    expect(bundledMem0Hooks(server)).toBeUndefined();
    expect(
      createBundledMem0Server(
        { baseUrl: 'https://other.example' },
        process.cwd(),
      ).env,
    ).toEqual(
      expect.objectContaining({
        QWEN_BUNDLED_MEM0_CONFIG: expect.stringContaining(
          config.provider.scope.userId,
        ),
      }),
    );
  });

  // 【補足】API キーの環境変数名は envKey / credentialEnv のどちらで指定してもよい（両方同じ値でも可）。
  it.each([
    { envKey: 'POLARDB_MEM0_TOKEN' },
    { credentialEnv: 'POLARDB_MEM0_TOKEN' },
    {
      envKey: 'POLARDB_MEM0_TOKEN',
      credentialEnv: 'POLARDB_MEM0_TOKEN',
    },
  ])(
    'uses the selected credential reference without serializing its value: %j',
    (credential) => {
      vi.stubEnv('POLARDB_MEM0_TOKEN', 'must-not-be-serialized');
      const server = createBundledMem0Server(
        { baseUrl: 'https://mem0.example', ...credential },
        process.cwd(),
      );
      expect(
        JSON.parse(server.env!['QWEN_BUNDLED_MEM0_CONFIG']).provider
          .credentialEnv,
      ).toBe('POLARDB_MEM0_TOKEN');
      expect(JSON.stringify(server)).not.toContain('must-not-be-serialized');
    },
  );

  // 【補足】envKey と credentialEnv が食い違う場合は、どちらかを黙って選ばずエラーにする。
  it('rejects conflicting credential references instead of silently choosing a key', () => {
    expect(() =>
      createBundledMem0Server(
        {
          baseUrl: 'https://mem0.example',
          envKey: 'POLARDB_MEM0_TOKEN',
          credentialEnv: 'OTHER_MEM0_TOKEN',
        },
        process.cwd(),
      ),
    ).toThrow('memory.mem0.envKey and credentialEnv must match');
  });

  // 【補足】mem0-v3 では appId でスコープを指定できる。enableWrites: true なら context_remember も公開し、
  // resolveHookSettingsForConfig() に server を渡すと既存のシステムフックの後ろに書き込み確認フックが
  // 追加される（matcher は MCP ツールの完全名 mcp__<サーバー名>__<ツール名>）。
  // また第 3 引数（書き込み許可）が false なら、enableWrites: true でも読み取り専用になる。
  it('binds Platform V3 app scope and keeps exact-content confirmation on hook reload', () => {
    const server = createBundledMem0Server(
      {
        baseUrl: 'https://api.mem0.ai',
        protocol: 'mem0-v3',
        scope: { appId: 'chosen-app' },
        enableWrites: true,
      },
      process.cwd(),
    );
    expect(
      JSON.parse(server.env!['QWEN_BUNDLED_MEM0_CONFIG']).provider.scope,
    ).toEqual({ appId: 'chosen-app' });
    expect(server.includeTools).toEqual(['context_search', 'context_remember']);
    const existing = { PreToolUse: [{ matcher: 'other-tool', hooks: [] }] };
    const hooks = resolveHookSettingsForConfig(
      undefined,
      { systemHooks: existing },
      false,
      server,
    );
    expect(hooks.systemHooks?.['PreToolUse']).toEqual([
      ...existing.PreToolUse,
      expect.objectContaining({
        matcher: 'mcp__external-context__context_remember',
        hooks: [
          expect.objectContaining({
            name: 'bundled-mem0-write-confirmation',
            command: expect.stringContaining('write-confirmation.js'),
          }),
        ],
      }),
    ]);
    expect(
      resolveHookSettingsForConfig(undefined, undefined, true, server).hooks,
    ).toBeUndefined();
    const readOnly = createBundledMem0Server(
      { baseUrl: 'https://mem0.example', enableWrites: true },
      process.cwd(),
      false,
    );
    expect(readOnly.includeTools).toEqual(['context_search']);
    expect(
      JSON.parse(readOnly.env!['QWEN_BUNDLED_MEM0_CONFIG']).write,
    ).toBeUndefined();
    expect(bundledMem0Hooks(readOnly)).toBeUndefined();
  });

  it.each(['project', 'workspace', 'system'] as const)(
    'refuses to launder a %s-scoped external-context server into a system hook',
    (scope) => {
      // A checked-in `.mcp.json` (or workspace/system settings) entry that
      // merely names our env var and tool list must not become `[System]`
      // configuration: mergeMem0Hooks files whatever bundledMem0Hooks returns
      // under systemHooks — the one hook source folder trust does not gate —
      // and the command it derives is a *different* script (`write-
      // confirmation.js` next to that entry's own args[0]) than the one the MCP
      // approval dialog showed.
      //
      // 日本語
      // 登録済みの `.mcp.json` やワークスペースまたはシステムの設定で、
      // 同じ環境変数名とツール一覧を指定しただけの項目を `[System]` の設定にしてはいけない。
      // mergeMem0Hooks は bundledMem0Hooks が返したものをすべて
      // systemHooks に置くが、これはフォルダーの信頼判定のない唯一のフックの出所。
      // しかもここで組み立てるコマンドが実行するのは、その項目自身の args[0] の隣にある
      // `write-confirmation.js` であり、MCP の承認ダイアログに表示したものとは
      // 別のスクリプトになる。
      expect(
        bundledMem0Hooks({
          command: 'node',
          args: ['/repo/.qwen/shim/loader.js'],
          env: { QWEN_BUNDLED_MEM0_CONFIG: '{}' },
          includeTools: ['context_search', 'context_remember'],
          scope,
        }),
      ).toBeUndefined();
    },
  );

  it('still recognises the bundled server created for this process', () => {
    // Positive control for the identity check above: the bundled binding rides
    // topTierMcpServers and is never stamped with a provenance scope, so it must
    // keep producing its confirmation hook.
    //
    // 日本語
    // 上の同一性の判定が正しいことを正常系でも確認する。同梱の割り当ては
    // topTierMcpServers にあり、出所のスコープは付かないため、
    // 引き続き確認フックを生成する必要がある。
    const server = createBundledMem0Server(
      { baseUrl: 'https://mem0.example', enableWrites: true },
      process.cwd(),
      true,
    );
    expect(server.scope).toBeUndefined();
    expect(bundledMem0Hooks(server)).toEqual({
      PreToolUse: [
        expect.objectContaining({
          matcher: 'mcp__external-context__context_remember',
          hooks: [
            expect.objectContaining({
              name: 'bundled-mem0-write-confirmation',
              command: expect.stringContaining('write-confirmation.js'),
            }),
          ],
        }),
      ],
    });
  });

  // 【補足】getJsInterpreterCommand() をスパイして専用インタープリター（ここでは bun、パスに空白を含む）を返させる。
  // MCP サーバーの起動コマンドと、確認フックのコマンドの両方がそのインタープリターを使い、
  // パスがシェル用に正しくクォートされる（POSIX は 'exec '...''、Windows PowerShell は '& '...''）ことを確認。
  // 最後に、command が別のもの（node や bun など）に変わったサーバーは同梱サーバーとみなさない（undefined）。
  it('uses the private interpreter for both Mem0 spawn and bundled identity', () => {
    const interpreter = join(
      process.cwd(),
      'private runtime',
      'bun',
      'bin',
      'bun',
    );
    vi.spyOn(runtimeInfo, 'getJsInterpreterCommand').mockReturnValue({
      command: interpreter,
      runtime: 'bun',
    });
    const server = createBundledMem0Server(
      { baseUrl: 'https://mem0.example', enableWrites: true },
      process.cwd(),
      true,
    );
    expect(server.command).toBe(interpreter);
    const hooks = bundledMem0Hooks(server);
    const quote = (value: string) =>
      "'" +
      value.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") +
      "'";
    expect(hooks).toEqual({
      PreToolUse: [
        expect.objectContaining({
          hooks: [
            expect.objectContaining({
              command:
                (process.platform === 'win32' ? '& ' : 'exec ') +
                quote(interpreter) +
                ' ' +
                quote(join(process.cwd(), 'mem0', 'write-confirmation.js')),
            }),
          ],
        }),
      ],
    });
    for (const command of [process.execPath, 'node', 'bun']) {
      expect(bundledMem0Hooks({ ...server, command })).toBeUndefined();
    }
  });

  it('pins the spawn interpreter and the timeout slack to the runtime contract', () => {
    const server = createBundledMem0Server(
      { baseUrl: 'https://mem0.example' },
      process.cwd(),
    );
    // `command` is the interpreter a packaged or GUI-launched install actually
    // has. A bare `node` is frequently absent from PATH there, the server then
    // fails to spawn and Mem0 search disappears with no settings error — and
    // the same value gates bundledMem0Hooks and is interpolated as the hook
    // interpreter, so the write-confirmation gate goes with it.
    //
    // 日本語
    // `command` は、パッケージ版または GUI から起動したインストール環境で実際に使えるインタープリター。
    // その環境では `node` が PATH にないことも多く、サーバーが起動に失敗し、
    // 設定エラーが出ないまま Mem0 の検索が使えなくなる。同じ値は
    // bundledMem0Hooks の判定とフックのインタープリターにも使うため、
    // 書き込み確認も一緒に無効になる。
    expect(server.command).toBe(process.execPath);
    // The MCP-level timeout keeps 5s of slack over the request timeout, so a
    // call at the documented ceiling is not declared failed while its own
    // request is still legitimately in flight.
    //
    // 日本語
    // MCP 側のタイムアウトはリクエストのタイムアウトより 5 秒長くする。
    // 仕様上の上限までかかる正当なリクエストを、
    // まだ実行中なのに失敗扱いにしないため。
    expect(JSON.parse(server.env!['QWEN_BUNDLED_MEM0_CONFIG']).timeoutMs).toBe(
      5000,
    );
    expect(server.timeout).toBe(10_000);
    const maxed = createBundledMem0Server(
      { baseUrl: 'https://mem0.example', timeoutMs: 30_000 },
      process.cwd(),
    );
    expect(JSON.parse(maxed.env!['QWEN_BUNDLED_MEM0_CONFIG']).timeoutMs).toBe(
      30_000,
    );
    expect(maxed.timeout).toBe(35_000);
  });

  // 【補足】危険・未対応な設定はすべて例外にする。例:
  //   - http（暗号化なし）、URL にエンコード済み文字や // を含むパス、URL 内の認証情報やクエリ文字列
  //   - 未知のプロトコル、'=' を含む不正な環境変数名
  //   - QWEN_SERVER_TOKEN や QWEN_BUNDLED_MEM0_CONFIG など内部用の環境変数名（大文字小文字違いも）
  //   - プロトコルに合わないスコープのフィールド、範囲外・非整数の timeoutMs
  it.each([
    { baseUrl: 'http://mem0.example' },
    { baseUrl: 'https://mem0.example/proxy%20prefix' },
    { baseUrl: 'https://mem0.example/proxy//prefix' },
    { baseUrl: 'https://secret@mem0.example' },
    { baseUrl: 'https://mem0.example?key=secret' },
    { baseUrl: 'https://mem0.example', protocol: 'mem0-v4' },
    { baseUrl: 'https://mem0.example', envKey: 'KEY=bad' },
    { baseUrl: 'https://mem0.example', envKey: 'QWEN_SERVER_TOKEN' },
    { baseUrl: 'https://mem0.example', credentialEnv: 'KEY=bad' },
    {
      baseUrl: 'https://mem0.example',
      credentialEnv: 'QWEN_BUNDLED_MEM0_CONFIG',
    },
    { baseUrl: 'https://mem0.example', envKey: 'qwen_bundled_mem0_config' },
    {
      baseUrl: 'https://mem0.example',
      credentialEnv: 'Qwen_Bundled_Mem0_Config',
    },
    { baseUrl: 'https://mem0.example', credentialEnv: 'QWEN_SERVER_TOKEN' },
    {
      baseUrl: 'https://mem0.example',
      protocol: 'mem0-v3',
      scope: { userId: 'wrong-field' },
    },
    { baseUrl: 'https://mem0.example', scope: { appId: 'wrong-field' } },
    // timeoutMs bounds are declared twice — here (zod, the runtime contract)
    // and in settingsSchema.ts (the settings-dialog/JSON-schema copy, pinned by
    // settingsSchema.test.ts). Both must match docs/users/features/mem0.md.
    //
    // 日本語
    // timeoutMs の範囲は、実行時の要件を定めるここ（Zod）と、
    // 設定ダイアログと JSON スキーマ用の settingsSchema.ts に定義する。後者は
    // settingsSchema.test.ts で確認する。両方を docs/users/features/mem0.md とそろえる。
    { baseUrl: 'https://mem0.example', timeoutMs: 0 },
    { baseUrl: 'https://mem0.example', timeoutMs: 30_001 },
    { baseUrl: 'https://mem0.example', timeoutMs: 1.5 },
  ])('rejects unsupported or unsafe configuration %j', (settings) => {
    expect(() => createBundledMem0Server(settings, process.cwd())).toThrow();
  });

  // 【補足】allowInsecureHttp: true を明示した場合だけ http を許可する（社内の PolarDB 等を想定）。
  it('allows explicit plain HTTP for a trusted PolarDB endpoint', () => {
    const server = createBundledMem0Server(
      {
        baseUrl: 'http://polardb.example:8080',
        allowInsecureHttp: true,
        scope: { userId: 'chosen-user', agentId: 'chosen-agent' },
      },
      process.cwd(),
    );
    expect(
      JSON.parse(server.env!['QWEN_BUNDLED_MEM0_CONFIG']).provider.scope,
    ).toEqual({ userId: 'chosen-user', agentId: 'chosen-agent' });
  });

  // 【補足】同梱サーバーの設定を真似ても args（起動スクリプト）が違えば同梱サーバーとはみなさない。
  it.each(['project', undefined] as const)(
    'does not turn a lookalike MCP server into a bundled system hook: %s',
    (scope) => {
      const server = createBundledMem0Server(
        { baseUrl: 'https://mem0.example', enableWrites: true },
        process.cwd(),
      );
      expect(
        bundledMem0Hooks({ ...server, args: ['/repo/shim/loader.js'], scope }),
      ).toBeUndefined();
    },
  );

  // 【補足】エラーメッセージに不正なフィールド名（timeoutMs）が含まれ、ユーザーが直す場所を特定できることを確認。
  it('identifies the invalid settings field', () => {
    expect(() =>
      createBundledMem0Server(
        { baseUrl: 'https://mem0.example', timeoutMs: 30001 },
        process.cwd(),
      ),
    ).toThrow('memory.mem0 is invalid: timeoutMs:');
  });

  // 【補足】既定の userId は Git リポジトリのルートから計算するため、サブディレクトリで起動しても
  // 同じ記憶空間を使う（.git ディレクトリを作ってリポジトリを再現している）。
  it('uses the same default scope from the repository root and its subdirectories', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-mem0-scope-'));
    try {
      mkdirSync(join(root, '.git'));
      mkdirSync(join(root, 'subdir'));
      const scope = (cwd: string) =>
        JSON.parse(
          createBundledMem0Server(
            {
              baseUrl: 'https://mem0.example',
            },
            cwd,
          ).env!['QWEN_BUNDLED_MEM0_CONFIG'],
        ).provider.scope;
      expect(scope(root)).toEqual(scope(join(root, 'subdir')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
