/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: permissions/agent-tool-constraints.ts の constrainAgentPermissions のテスト。
// サブエージェント（agent ツールで起動される子エージェント）の権限を、親セッションの権限マネージャより
// 「狭める」ラッパーが正しく働くかを検証する。重点は次の 3 つ:
//   1. 禁止ツール（denies）や Bash コマンド制限（clamp。例: 'Bash(git:*)'）は yolo（全自動許可）モードでも強制される
//   2. 親の判定より先に子の制限が適用され、親がコマンドを書き換えても制限をすり抜けられない
//   3. 子の制限は親や兄弟エージェントに影響しない（ネストした場合は制限が積み重なる＝積集合）
// 併せて、書き込み前の内部読み取り判定（checkInternalRead。file-read.ts）の挙動も確認している。
// 本体は agents/agent-setup.ts から呼ばれる。
import { describe, expect, it, vi } from 'vitest';
import { recheckWithApproval } from '../test-utils/config.js';
import {
  POWERSHELL_TOOL_NAME,
  TOOL_LEGACY_ALIASES,
} from '../tools/tool-names.js';
import { checkInternalRead } from './file-read.js';
import { createPermissionManager } from '../test-utils/config.js';
import { constrainAgentPermissions } from './agent-tool-constraints.js';

// 【補足】テスト用の権限マネージャを作るヘルパー。作業ディレクトリは /repo、既定は yolo モード。
// checkerDeps はスキル/MCP 関連の判定に必要な依存のスタブで、askHandler（ユーザーへの確認）は常に拒否を返す。
function manager(mode: 'default' | 'yolo' | 'acceptEdits' = 'yolo') {
  return createPermissionManager({
    cwd: '/repo',
    permissionMode: mode,
    checkerDeps: {
      skill: {
        isAllowedForMainSession: () => true,
        isDisabled: () => false,
        hasOnlySafeProperties: () => false,
      },
      mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
    },
    askHandler: async () => ({ kind: 'rejected' }),
  });
}
// 【補足】Bash ツール呼び出しの権限リクエストを作るヘルパー。
const request = (command: string) => ({
  toolName: 'Bash',
  input: { command },
  toolUseId: 't',
});

describe('per-agent permission narrowing', () => {
  // 【補足】書き込み前の内部読み取り（write pre-read）は、作業ディレクトリ外への通常の「確認（ask）」相当なら
  // 拒否扱いにしない（denied: false）。ただし自動許可でもない（autoAllowed: false）。ask は実際のツール呼び出し時に尋ねるため。
  it.each(['acceptEdits', 'default'] as const)(
    'does not deny a write pre-read for an ordinary outside-workspace ask (%s)',
    async (mode) => {
      const permission = manager(mode);
      const decision = await checkInternalRead(permission, {
        toolName: 'Read',
        input: { file_path: '/tmp/outside/file.txt' },
        toolUseId: 'write-pre-read',
      });
      expect(decision).toMatchObject({ denied: false, autoAllowed: false });
    },
  );

  // 【補足】一方、ユーザー設定に Read の明示的な deny ルールがあれば、内部読み取りも拒否される。
  it('still blocks a write pre-read on a hard deny rule', async () => {
    const permission = manager('acceptEdits');
    const decision = await checkInternalRead(
      permission,
      {
        toolName: 'Read',
        input: { file_path: '/repo/secret.txt' },
        toolUseId: 'write-pre-read-deny',
      },
      { rules: { allow: {}, deny: { userSettings: ['Read'] }, ask: {} } },
    );
    expect(decision.denied).toBe(true);
  });

  // 【補足】Bash clamp がある場合、PowerShell（とその旧名エイリアス）は clamp を迂回する別のシェルになり得るので丸ごと拒否する。
  // 親の check は一度も呼ばれない（子の制限が親の判定より前に適用される）ことも確認する。
  // テスト用エイリアスをグローバルな TOOL_LEGACY_ALIASES に一時追加し、finally で必ず元に戻す。
  it('blocks PowerShell and its canonical aliases before parent approval and read probes', async () => {
    const parent = manager();
    const check = vi.spyOn(parent, 'check');
    const child = constrainAgentPermissions(parent, [], ['Bash(git:*)']);
    TOOL_LEGACY_ALIASES['test-powershell-alias'] = POWERSHELL_TOOL_NAME;
    try {
      for (const toolName of [POWERSHELL_TOOL_NAME, 'test-powershell-alias']) {
        const input = { ...request('git status'), toolName };
        expect((await child.check(input)).kind).toBe('deny');
        expect(await checkInternalRead(child, input)).toMatchObject({
          denied: true,
          autoAllowed: false,
        });
      }
      expect(check).not.toHaveBeenCalled();
    } finally {
      delete TOOL_LEGACY_ALIASES['test-powershell-alias'];
      check.mockRestore();
    }
  });

  // 【補足】制約が何も無ければ親そのものが返る（ラッパーを作らない）。Bash clamp が無ければ PowerShell は制限されず、親の判定に委ねられる。
  it('does not restrict PowerShell when no Bash clamp exists', async () => {
    const parent = manager();
    expect(constrainAgentPermissions(parent, [], [])).toBe(parent);
    const child = constrainAgentPermissions(parent, ['Write'], []);
    const input = { ...request('git status'), toolName: POWERSHELL_TOOL_NAME };
    const check = vi.spyOn(parent, 'check');
    await child.check(input);
    expect(check).toHaveBeenCalledOnce();
    check.mockRestore();
  });

  // 【補足】clamp（'git status' と 'git diff' のみ許可）は yolo モードでも強制される。
  // && や | で許可コマンドだけをつないだものは許可。; で別コマンドを続ける、別サブコマンド、
  // コマンド置換 $() や ``、プロセス置換 <()、if/for/関数定義などの制御構文、閉じていない引用符は、
  // 安全に解析しきれないか clamp 外のコマンドを実行し得るので拒否する。
  it.each([
    ['git status', 'allow'],
    ['git status && git diff', 'allow'],
    ['git status | git diff', 'allow'],
    ['git status; rm -rf /tmp/test', 'deny'],
    ['git status-no-such-subcommand', 'deny'],
    ['git diff $(rm -rf /tmp/test)', 'deny'],
    ['git diff `rm -rf /tmp/test`', 'deny'],
    ['git diff <(cat /tmp/test)', 'deny'],
    ['if git status; then git diff; fi', 'deny'],
    ['for x in a; do git status; done', 'deny'],
    ['f() { git status; }; f', 'deny'],
    ['git diff "unterminated', 'deny'],
  ])('enforces a clamp even under yolo: %s', async (command, kind) => {
    const parent = manager();
    const child = constrainAgentPermissions(
      parent,
      [],
      ['Bash(git status:*)', 'Bash(git diff:*)'],
    );
    expect((await child.check(request(command))).kind).toBe(kind);
  });

  // 【補足】ネストしたエージェントでは clamp が積集合になる: 親側 'git:*' と子側 'git status:*' / 'ls:*' の共通部分は 'git status' だけ。
  // 兄弟エージェントは自分の clamp（'ls'）だけ、親は制限なし。ルールや権限モードは親と共有される（モード変更が子にも見える）。
  it('intersects inherited clamps and leaves the parent and siblings unchanged', async () => {
    const parent = manager();
    const first = constrainAgentPermissions(parent, ['Write'], ['Bash(git:*)']);
    const nested = constrainAgentPermissions(
      first,
      [],
      ['Bash(git status:*)', 'Bash(ls:*)'],
    );
    const sibling = constrainAgentPermissions(parent, [], ['Bash(ls:*)']);
    expect((await nested.check(request('git status'))).kind).toBe(
      'allow',
    );
    expect((await nested.check(request('git diff'))).kind).toBe(
      'deny',
    );
    expect((await nested.check(request('ls'))).kind).toBe('deny');
    expect((await sibling.check(request('ls'))).kind).toBe('allow');
    expect((await parent.check(request('git diff'))).kind).toBe(
      'allow',
    );
    expect(first.getRules()).toEqual(parent.getRules());
    parent.setPermissionMode('default');
    expect(first.getPermissionMode()).toBe('default');
  });

  // 【補足】親の check が許可しつつコマンドを 'rm -rf' に書き換えて返しても、子は書き換え後の入力を clamp で再検査して拒否する。
  // また親側に Bash の deny ルールがあれば、clamp に合うコマンドでも拒否される（子は権限を広げられない）。
  it('cannot grant permission or allow a rewritten command to escape the clamp', async () => {
    const parent = manager();
    const realCheck = parent.check.bind(parent);
    const check = vi
      .spyOn(parent, 'check')
      .mockImplementation(async (input, options) => ({
        ...(await realCheck(input, options)),
        input: { command: 'rm -rf /tmp/test' },
      }));
    const child = constrainAgentPermissions(parent, [], ['Bash(git:*)']);
    expect((await child.check(request('git status'))).kind).toBe(
      'deny',
    );
    expect(check).toHaveBeenCalledTimes(1);
    check.mockRestore();
    parent.setRules({ allow: {}, deny: { session: ['Bash'] }, ask: {} });
    expect((await child.check(request('git status'))).kind).toBe(
      'deny',
    );
  });

  // 【補足】実行直前の再チェック（recheck）でも clamp が維持されること:
  //   1. 一度承認された後で clamp 外のコマンドに差し替えても、親を呼ぶ前に拒否される
  //   2. 親の判定結果が clamp 外のコマンドに書き換わっていても拒否される
  it('keeps child command constraints before and after the framework execution recheck', async () => {
    const parent = manager();
    const child = constrainAgentPermissions(parent, [], ['Bash(git:*)']);
    const approved = await child.check(request('git status'));
    expect(approved.kind).toBe('allow');
    const recheck = vi.spyOn(parent, 'check');
    try {
      expect((await recheckWithApproval(child, request('rm -rf /tmp/test'), approved)).kind).toBe('deny');
      expect(recheck).not.toHaveBeenCalled();
      recheck.mockResolvedValue({ ...approved, input: { command: 'rm -rf /tmp/test' } });
      expect((await recheckWithApproval(child, request('git status'), approved)).kind).toBe('deny');
      expect(recheck).toHaveBeenCalledOnce();
    } finally {
      recheck.mockRestore();
    }
  });

  // 【補足】ワイルドカード 'mcp__*' による MCP ツール、エイリアス名、旧名（RunWorkflow → Workflow）も、禁止ツールとして拒否される。
  it('denies MCP aliases and legacy tool aliases at the permission boundary', async () => {
    const child = constrainAgentPermissions(manager(), [
      'mcp__*',
      'searchAlias',
      'Workflow',
    ]);
    for (const name of [
      'mcp__repo__search',
      'searchAlias',
      'RunWorkflow',
      'Workflow',
    ]) {
      expect(
        (await child.check({ ...request('ignored'), toolName: name }))
          .kind,
      ).toBe('deny');
    }
  });

  // 【補足】mcp_call（MCP ツールを名前で遅延呼び出しする汎用ツール）の場合、入力の toolName（実際の呼び出し先）を見て禁止判定し、
  // 親の（寛容な）判定に回す前に拒否する。これが無いと mcp_call 経由で禁止 MCP ツールを呼べてしまう。
  it('checks the lazy mcp_call target before any permissive parent decision', async () => {
    const parent = manager();
    const check = vi.spyOn(parent, 'check');
    const child = constrainAgentPermissions(parent, ['mcp__repo']);
    const decision = await child.check({
      toolName: 'mcp_call',
      input: { toolName: 'mcp__repo__write', arguments: {} },
      toolUseId: 'lazy',
    });
    expect(decision.kind).toBe('deny');
    expect(check).not.toHaveBeenCalled();
  });
});
