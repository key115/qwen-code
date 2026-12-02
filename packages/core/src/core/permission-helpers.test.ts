/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { describe, expect, it, vi } from 'vitest';
import {
  applyPermissionRequestHookUpdates,
  buildPermissionCheckContext,
  persistPermissionOutcome,
} from './permission-helpers.js';
import type { PermissionManager } from '../permissions/permission-manager.js';

// 【補足】このファイルの役割: ./permission-helpers.ts のユニットテスト。対象は 3 関数:
// - buildPermissionCheckContext: ツール名と引数から、権限ルール照合用のコンテキスト
//   （toolName / command / cwd / filePath / specifier）を組み立てる
// - persistPermissionOutcome: 確認ダイアログで「常に許可」が選ばれたとき、ルールを settings.json と
//   メモリ上の PermissionManager に保存する
// - applyPermissionRequestHookUpdates: PermissionRequest フック（外部スクリプト）が返したルール追加指示を適用する
// 呼び出し元は ./permissionFlow.ts、packages/cli/src/acp-integration/session/Session.ts など。

// 【補足】buildPermissionCheckContext: 引数の directory を絶対パス化して cwd にすること、
// monitor ツールのコマンドは正規化せず生のまま返す（正規化は PermissionManager の責務）こと、
// ツール固有の引数（notebook_path / server_name）が適切なフィールドに対応付けられることを検証する。
describe('buildPermissionCheckContext', () => {
  it('uses an absolute directory as the permission cwd', () => {
    expect(
      buildPermissionCheckContext(
        'run_shell_command',
        {
          command: 'cat ./secret.txt',
          directory: '/project/subdir',
        },
        '/project',
      ),
    ).toMatchObject({
      toolName: 'run_shell_command',
      command: 'cat ./secret.txt',
      cwd: '/project/subdir',
    });
  });

  it('resolves a relative directory against the target dir', () => {
    expect(
      buildPermissionCheckContext(
        'run_shell_command',
        {
          command: 'cat ./secret.txt',
          directory: 'subdir',
        },
        '/project',
      ),
    ).toMatchObject({
      toolName: 'run_shell_command',
      command: 'cat ./secret.txt',
      cwd: path.resolve('/project', 'subdir'),
    });
  });

  // 【補足】ラッパー（/bin/bash -c '...' や環境変数代入）を含むコマンドでも、ここでは剥がさずに渡す。
  // 2 つ目のテストのように `&& rm -rf` が後続していても同様で、危険な後続コマンドの判定は
  // PermissionManager（PM）側でまとめて行う設計であることを固定している。
  it('returns raw monitor command — normalization is PM responsibility', () => {
    expect(
      buildPermissionCheckContext(
        'monitor',
        {
          command: String.raw`FOO="bar baz" /bin/bash --noprofile -c 'tail -f ./app.log &'`,
          directory: '/project/subdir',
        },
        '/project',
      ),
    ).toMatchObject({
      toolName: 'monitor',
      command: String.raw`FOO="bar baz" /bin/bash --noprofile -c 'tail -f ./app.log &'`,
      cwd: '/project/subdir',
    });
  });

  it('returns raw monitor command with suffix — normalization is PM responsibility', () => {
    expect(
      buildPermissionCheckContext(
        'monitor',
        {
          command: `/bin/bash -c 'tail -f ./app.log' && rm -rf /tmp/owned`,
        },
        '/project',
      ),
    ).toMatchObject({
      toolName: 'monitor',
      command: `/bin/bash -c 'tail -f ./app.log' && rm -rf /tmp/owned`,
    });
  });

  it('uses notebook_path as the file path for notebook_edit', () => {
    expect(
      buildPermissionCheckContext(
        'notebook_edit',
        {
          notebook_path: '/project/analysis.ipynb',
        },
        '/project',
      ),
    ).toMatchObject({
      toolName: 'notebook_edit',
      filePath: '/project/analysis.ipynb',
    });
  });

  it('uses server_name as the literal specifier for read_mcp_resource', () => {
    // Lets a persisted `ReadMcpResource(<server>)` rule match per-server
    // instead of a blanket grant over every configured MCP server.
    // （永続化された `ReadMcpResource(<server>)` ルールが、設定済みの全 MCP サーバーへの包括的な許可
    // ではなく、サーバー単位でマッチするようにする）
    expect(
      buildPermissionCheckContext(
        'read_mcp_resource',
        { server_name: 'asys-mcp', uri: 'asight://x.md' },
        '/project',
      ),
    ).toMatchObject({
      toolName: 'read_mcp_resource',
      specifier: 'asys-mcp',
    });
  });
});

// 【補足】persistPermissionOutcome: 「常に許可」系の結果（ProceedAlways / ProceedAlwaysProject /
// ProceedAlwaysUser）を受けてルールを保存する。persist（ディスク書き込み）と addPersistentRule
// （メモリ反映）はどちらも vi.fn() のモックで、呼ばれたか・引数は何かで振る舞いを確認する。
describe('persistPermissionOutcome', () => {
  // 【補足】edit（ファイル編集）の「常に許可」は、そのセッション中の自動編集承認を意味するもので、
  // `Write(**)` のような強いプロジェクトルールとして永続化してはならないことを確認する。
  // `as never` は部分的なモックを任意の型として渡すための型強制。
  it('never treats edit always-allow as a persistent project rule', async () => {
    const persist = vi.fn();
    const addPersistentRule = vi.fn();

    await persistPermissionOutcome(
      ToolConfirmationOutcome.ProceedAlways,
      {
        type: 'edit',
        title: 'Confirm edit',
        fileName: 'example.ts',
        filePath: '/project/example.ts',
        fileDiff: '',
        originalContent: null,
        newContent: 'updated',
        onConfirm: async () => undefined,
      },
      persist,
      { addPersistentRule } as never,
      { permissionRules: ['Write(**)'] },
    );

    expect(persist).not.toHaveBeenCalled();
    expect(addPersistentRule).not.toHaveBeenCalled();
  });

  // 【補足】非同期の書き込み途中でキャンセルされた場合の検証。手順:
  // 1. persist が「手動で解決するまで終わらない Promise（barrier）」を返すようにする
  // 2. 1 件目の書き込みが始まったのを vi.waitFor で待つ
  // 3. AbortController を中断し、barrier を解決して書き込みを完了させる
  // 4. isActive コールバック（!aborted）が false になったため、メモリ反映も 2 件目の書き込みも行われない
  // `let release!: () => void` の `!` は「後で必ず代入される」ことを型チェッカーに伝える確定代入アサーション。
  it('stops permission updates after cancellation while a rule is being persisted', async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const persist = vi.fn(() => barrier);
    const addPersistentRule = vi.fn();
    const controller = new AbortController();
    const saving = persistPermissionOutcome(
      ToolConfirmationOutcome.ProceedAlwaysProject,
      {
        type: 'exec',
        title: 'Confirm shell',
        command: 'echo one',
        rootCommand: 'echo',
        permissionRules: ['Bash(echo one)', 'Bash(echo two)'],
        onConfirm: async () => undefined,
      },
      persist,
      { addPersistentRule } as never,
      undefined,
      () => !controller.signal.aborted,
    );
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    controller.abort();
    release();
    await saving;
    expect(persist).toHaveBeenCalledOnce();
    expect(addPersistentRule).not.toHaveBeenCalled();
  });

  // 【補足】旧来の ProceedAlways（スコープ指定なし）でも、シェル実行（exec）なら従来どおり
  // プロジェクトスコープに allow ルールとして保存される（後方互換）ことを確認する。
  it('keeps legacy exec always-allow project persistence', async () => {
    const persist = vi.fn();

    await persistPermissionOutcome(
      ToolConfirmationOutcome.ProceedAlways,
      {
        type: 'exec',
        title: 'Confirm shell',
        command: 'git status',
        rootCommand: 'git',
        permissionRules: ['Bash(git status)'],
        onConfirm: async () => undefined,
      },
      persist,
      undefined,
    );

    expect(persist).toHaveBeenCalledWith(
      'project',
      'allow',
      'Bash(git status)',
    );
  });
});

// 【補足】applyPermissionRequestHookUpdates: フックの出力は信頼できない外部入力なので、
// 形式不正・未対応のエントリをスキップしつつ、正しいエントリだけを適用することを検証する。
describe('applyPermissionRequestHookUpdates', () => {
  // 【補足】テスト用セットアップ。persist（ディスク永続化）と PermissionManager の各メソッドをモックし、
  // sourceType でセッション種別（'standalone' など）を切り替えられる apply 関数を返す。
  // apply の第 2 引数 signal は既定で中断されない新しい AbortSignal。
  const setup = (sourceType?: string) => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const pm = {
      addSessionAllowRule: vi.fn(),
      addSessionDenyRule: vi.fn(),
      addSessionAskRule: vi.fn(),
      addPersistentRule: vi.fn(),
    };
    const apply = (updates: unknown[], signal = new AbortController().signal) =>
      applyPermissionRequestHookUpdates(
        updates,
        {
          getOnPersistPermissionRule: () => persist,
          getPermissionManager: () => pm as unknown as PermissionManager,
          getSessionSourceType: () => sourceType,
        },
        signal,
      );
    return { persist, pm, apply };
  };
  // 【補足】フックが返す `addRules` エントリを作るヘルパー（rules 省略時は Bash(npm test) の 1 件）。
  const addRules = (
    behavior: string,
    destination: string,
    rules: unknown[] = [{ toolName: 'Bash', ruleContent: 'npm test' }],
  ) => ({ type: 'addRules', rules, behavior, destination });

  // 【補足】destination が 'session' のルールはメモリ上のセッションルールにだけ追加され、
  // ディスクにも永続ルールにも書かれないこと。ruleContent が無いルールはツール名だけ（WebFetch）になる。
  it('adds session rules in memory only', async () => {
    const { persist, pm, apply } = setup();
    await apply([
      addRules('allow', 'session'),
      addRules('deny', 'session', [{ toolName: 'Bash', ruleContent: 'rm *' }]),
      addRules('ask', 'session', [{ toolName: 'WebFetch' }]),
    ]);
    expect(pm.addSessionAllowRule).toHaveBeenCalledWith('Bash(npm test)');
    expect(pm.addSessionDenyRule).toHaveBeenCalledWith('Bash(rm *)');
    expect(pm.addSessionAskRule).toHaveBeenCalledWith('WebFetch');
    expect(persist).not.toHaveBeenCalled();
    expect(pm.addPersistentRule).not.toHaveBeenCalled();
  });

  // 【補足】destination 名と保存スコープの対応表を検証する（localSettings も project 扱い）。
  it.each([
    ['projectSettings', 'project'],
    ['localSettings', 'project'],
    ['userSettings', 'user'],
  ])('persists %s rules to the %s scope', async (destination, scope) => {
    const { persist, pm, apply } = setup();
    await apply([addRules('deny', destination)]);
    expect(persist).toHaveBeenCalledWith(scope, 'deny', 'Bash(npm test)');
    expect(pm.addPersistentRule).toHaveBeenCalledWith('Bash(npm test)', 'deny');
  });

  // 【補足】addRules 以外の種類（setMode）・未知の destination・未知の behavior・rules 配列の欠落・
  // toolName の欠落・null 要素をすべて無視し、例外も投げないことを確認する。
  it('skips unsupported entries and rules without a tool name', async () => {
    const { persist, pm, apply } = setup();
    await apply([
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      addRules('allow', 'elsewhere'),
      addRules('maybe', 'session'),
      { type: 'addRules', behavior: 'allow', destination: 'session' },
      addRules('allow', 'session', [{ ruleContent: 'npm test' }, null]),
      null,
    ]);
    expect(pm.addSessionAllowRule).not.toHaveBeenCalled();
    expect(pm.addSessionAskRule).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  // 【補足】ruleContent が不正（false / null / 空白 / 空文字）な場合に、それを「ruleContent 無し」と
  // 解釈して `WebFetch` ツール全体を許可してしまう、という権限昇格を防ぐことを検証する。
  it('skips malformed rule content without granting access to a whole tool', async () => {
    const { persist, pm, apply } = setup();
    const malformedRules = [
      { toolName: 'WebFetch', ruleContent: false },
      { toolName: 'WebFetch', ruleContent: null },
      { toolName: 'WebFetch', ruleContent: ' ' },
      { toolName: 'WebFetch', ruleContent: '' },
    ];
    await apply([
      addRules('allow', 'session', malformedRules),
      addRules('allow', 'userSettings', malformedRules),
    ]);
    expect(pm.addSessionAllowRule).not.toHaveBeenCalled();
    expect(pm.addPersistentRule).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  // 【補足】standalone セッション（プロジェクトに紐付かない実行形態【推測】）では、プロジェクトスコープへの
  // 書き込み（projectSettings / localSettings）を行わず、user と session のみ適用されること。
  it('allows only user and session rule destinations in standalone sessions', async () => {
    const { persist, pm, apply } = setup('standalone');
    await apply([
      addRules('allow', 'projectSettings'),
      addRules('deny', 'localSettings'),
      addRules('ask', 'userSettings'),
      addRules('allow', 'session'),
    ]);
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      'user',
      'ask',
      'Bash(npm test)',
    );
    expect(pm.addPersistentRule).toHaveBeenCalledExactlyOnceWith(
      'Bash(npm test)',
      'ask',
    );
    expect(pm.addSessionAllowRule).toHaveBeenCalledExactlyOnceWith(
      'Bash(npm test)',
    );
  });

  // 【補足】1 件目の永続化中に AbortSignal が中断されたら、その後のメモリ反映や後続エントリの適用を
  // 一切行わないことを確認する（mockImplementationOnce で書き込み中に abort() を呼ぶ）。
  it('stops applying rules when the tool call is cancelled during a write', async () => {
    const { persist, pm, apply } = setup();
    const controller = new AbortController();
    persist.mockImplementationOnce(async () => controller.abort());
    await apply(
      [addRules('allow', 'projectSettings'), addRules('allow', 'session')],
      controller.signal,
    );
    expect(persist).toHaveBeenCalledOnce();
    expect(pm.addPersistentRule).not.toHaveBeenCalled();
    expect(pm.addSessionAllowRule).not.toHaveBeenCalled();
  });

  // 【補足】1 件目の書き込みが失敗（読み取り専用の設定など）しても、そのルールはメモリにも反映せず、
  // 2 件目以降の処理は継続することを確認する。
  it('keeps going when a rule cannot be persisted', async () => {
    const { persist, pm, apply } = setup();
    persist.mockRejectedValueOnce(new Error('read-only settings'));
    await apply([
      addRules('allow', 'projectSettings', [
        { toolName: 'Bash', ruleContent: 'npm test' },
        { toolName: 'Bash', ruleContent: 'npm run lint' },
      ]),
    ]);
    expect(pm.addPersistentRule).toHaveBeenCalledOnce();
    expect(pm.addPersistentRule).toHaveBeenCalledWith(
      'Bash(npm run lint)',
      'allow',
    );
  });
});
