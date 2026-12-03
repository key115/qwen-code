/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: git worktree（作業ツリー）で作業していたセッションを終了するときに出る確認ダイアログ
// （WorktreeExitDialog.tsx）のテスト。ダイアログは git コマンドで未コミット変更や新しいコミット数を調べ、
// worktree を残す（Keep）か削除する（Remove）かをユーザーに選ばせる。
// git の実行（execFile）はモックし、初期描画と「新規コミット数を数える範囲」の正しさだけを単体テストで確認する。
import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { WorktreeExitDialog } from './WorktreeExitDialog.js';

// Stub `node:child_process.execFile` so a render here doesn't actually
// spawn `git` against the synthetic worktreePath in props. The default
// vi.fn() never invokes the callback, which keeps the dialog in its
// loading state — perfect for asserting the initial render frame
// without depending on async useEffect resolution (which is brittle
// under ink-testing-library; see PR #4174 reviewer notes on dialog
// dirty-state coverage).
//
// 日本語
// `node:child_process.execFile` をスタブ化し、ここでの描画が props の架空の worktreePath に対して
// 実際に `git` を起動しないようにする。既定の vi.fn() はコールバックを一切呼ばないので、ダイアログは
// 読み込み中の状態のままになる。これは初期描画フレームを検証するのに好都合で、非同期の useEffect の
// 完了（ink-testing-library 上では不安定）に依存せずに済む（ダイアログの dirty 状態のカバレッジについては
// PR #4174 のレビュアーのメモを参照）。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

// useKeypress only matters for the Escape handler, which we don't
// exercise in unit tests (it's covered by the E2E Group E suite).
//
// 日本語
// useKeypress が関係するのは Escape キーの処理だけで、それは単体テストでは扱わない
// （E2E の Group E スイートでカバーしている）。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

// 【補足】ダイアログに渡す共通 props。originalHeadCommit は worktree 作成前の元のチェックアウトの HEAD（40 桁のダミー SHA）。
const baseProps = {
  slug: 'test-feature',
  branch: 'worktree-test-feature',
  worktreePath: '/tmp/repo/.qwen/worktrees/test-feature',
  originalHeadCommit: 'a'.repeat(40),
  onKeep: vi.fn(),
  onRemove: vi.fn(),
  onCancel: vi.fn(),
};

describe('WorktreeExitDialog', () => {
  // 【補足】git の調査結果が返る前は「Checking worktree status」（読み込み中）を表示することを確認。
  it('renders the loading frame before git probes resolve', () => {
    const { lastFrame } = render(<WorktreeExitDialog {...baseProps} />);
    expect(lastFrame()).toContain('Checking worktree status');
  });

  // 【補足】新規コミット数を数える git rev-list の範囲が「worktreeBase..HEAD」になっていることを確認する回帰テスト（R5-4 はレビュー指摘番号）。
  it('ranges the new-commit count from worktreeBase, not originalHeadCommit (R5-4)', async () => {
    // originalHeadCommit is the original checkout's HEAD (repo top); the
    // worktree was created at worktreeBase, which may be ahead of it. The
    // count must range from the creation base or it includes commits the
    // worktree never had (shown on a destructive Remove button).
    //
    // 日本語
    // originalHeadCommit は元のチェックアウトの HEAD（リポジトリの最新）であり、worktree は worktreeBase の
    // 時点で作られている（それより先に進んでいることがある）。数える範囲は作成時の基点から始めなければならず、
    // そうしないと worktree が一度も持っていなかったコミットまで数えてしまう（その数は破壊的な Remove ボタンに表示される）。
    const { execFile } = await import('node:child_process');
    const mockExec = vi.mocked(execFile);
    // 【補足】execFile のモック実装: どの git コマンドにも標準出力 '5\n' を返す（Node のコールバック形式 cb(err, stdout)）。
    // `as never` は execFile の複雑なオーバーロード型との不一致を黙らせるための型アサーション。
    mockExec.mockImplementation(((
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (err: null, stdout: string) => void,
    ) => {
      cb(null, '5\n');
    }) as never);
    // Drop calls recorded by earlier renders so the assertion below sees
    // only this render's probes.
    //
    // 日本語
    // それ以前の描画で記録された呼び出しを消し、下のアサーションがこの描画での調査呼び出しだけを見るようにする。
    mockExec.mockClear();
    try {
      const worktreeBase = 'b'.repeat(40);
      render(<WorktreeExitDialog {...baseProps} worktreeBase={worktreeBase} />);
      // Let the mount effect issue its git probes.
      // 訳: マウント時の effect が git の調査コマンドを発行するのを待つ。
      await new Promise((resolve) => setTimeout(resolve, 10));
      const revListCall = mockExec.mock.calls.find(
        (c) => Array.isArray(c[1]) && (c[1] as string[]).includes('rev-list'),
      );
      expect(revListCall).toBeDefined();
      const args = revListCall![1] as string[];
      expect(args).toContain(`${worktreeBase}..HEAD`);
      expect(args).not.toContain(`${baseProps.originalHeadCommit}..HEAD`);
    } finally {
      mockExec.mockReset();
    }
  });
});

// NOTE: the dialog's post-load states (dirty counts, Remove label
// variants, probe-error banner) are covered by the E2E Group E suite
// in docs/e2e-tests/worktree-phase-c.md. Mocking execFile + driving
// React state transitions through ink-testing-library is brittle for
// this dialog because the useEffect awaits two Promises and ink's
// re-render scheduling didn't fire reliably from the test harness; the
// E2E run exercises the actual git subprocesses end-to-end.
//
// 日本語
// 注意: ダイアログの読み込み完了後の状態（dirty の件数、Remove ラベルのバリエーション、調査エラーのバナー）は、
// docs/e2e-tests/worktree-phase-c.md の E2E Group E スイートでカバーしている。execFile をモックして
// ink-testing-library 経由で React の状態遷移を進める方法は、このダイアログでは不安定である。
// useEffect が 2 つの Promise を await しており、テストハーネスからは Ink の再描画スケジュールが確実に
// 発火しなかったためだ。E2E の実行では実際の git サブプロセスを端から端まで動かして検証している。
