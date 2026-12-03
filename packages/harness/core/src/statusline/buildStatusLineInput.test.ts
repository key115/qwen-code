/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { buildStatusLineInput } from './buildStatusLineInput.js';

// 【補足】このファイルの役割: buildStatusLineInput() のテスト。
// ステータスライン（status line）は、ユーザーが設定したシェルコマンドを実行し、その出力を TUI 下部に表示する機能。
// buildStatusLineInput() はそのコマンドの標準入力に JSON で渡す情報（セッション ID、モデル、作業ディレクトリ、
// トークン使用量など）を組み立てる。この JSON の形は利用者のスクリプトが読む「公開の契約」なので、
// キー名（snake_case）や「値が無い項目はキーごと省く」といった仕様を細かく固定している。
// 呼び出し元: packages/harness/cli/src/ui/components/StatusLine.tsx。

// 【補足】全テストで使う必須パラメーター（camelCase）。出力では snake_case に変換される。
const baseParams = {
  sessionId: 'sess-1',
  cwd: '/work',
  projectDir: '/work',
  modelId: 'ultimate',
  modelDisplayName: 'Ultimate',
};

describe('buildStatusLineInput', () => {
  // 【補足】必須項目だけ渡したときの最小構成の JSON を検証する。cost や rate_limits などの任意項目は出力されない。
  it('emits the basic skeleton without optional fields', () => {
    const input = buildStatusLineInput(baseParams);
    expect(input).toEqual({
      session_id: 'sess-1',
      cwd: '/work',
      model: {
        id: 'ultimate',
        display_name: 'Ultimate',
      },
      workspace: {
        current_dir: '/work',
        project_dir: '/work',
      },
    });
    expect(input.cost).toBeUndefined();
    expect(
      (input as unknown as Record<string, unknown>)['rate_limits'],
    ).toBeUndefined();
  });

  // 【補足】追加/削除行数（AI が編集したコードの差分量）を渡すと cost 項目に入ること。
  it('includes diff cost stats when provided', () => {
    const input = buildStatusLineInput({
      ...baseParams,
      totalLinesAdded: 1,
      totalLinesRemoved: 2,
    });
    expect(input.cost).toEqual({
      total_lines_added: 1,
      total_lines_removed: 2,
    });
  });

  // 【補足】片方だけ渡された場合、もう片方は 0 で補い、スクリプト側が undefined を扱わずに済むようにする。
  it('defaults missing diff cost stats to zero', () => {
    const input = buildStatusLineInput({
      ...baseParams,
      totalLinesAdded: 3,
    });
    expect(input.cost).toEqual({
      total_lines_added: 3,
      total_lines_removed: 0,
    });
  });

  // 【補足】コンテキストウィンドウ（モデルが一度に扱えるトークン量）の使用状況が context_window に入ること。
  // ステータスラインで「残り 90%」のような表示を作るための情報。
  it('includes context window stats when provided', () => {
    const input = buildStatusLineInput({
      ...baseParams,
      totalInputTokens: 100,
      totalOutputTokens: 20,
      contextWindowSize: 1000,
      usedPercentage: 10,
      remainingPercentage: 90,
    });
    expect(input.context_window).toEqual({
      total_input_tokens: 100,
      total_output_tokens: 20,
      context_window_size: 1000,
      used_percentage: 10,
      remaining_percentage: 90,
    });
  });

  // 【補足】会話記録ファイル（transcript, JSONL 形式）のパスと現在の権限モードが出力されること。
  it('includes the transcript path and permission mode when provided', () => {
    const input = buildStatusLineInput({
      ...baseParams,
      transcriptPath: '/tmp/sessions/sess-1.jsonl',
      permissionMode: 'acceptEdits',
    });
    expect(input.transcript_path).toBe('/tmp/sessions/sess-1.jsonl');
    expect(input.permission_mode).toBe('acceptEdits');
  });

  // 【補足】値が無い任意項目は null や undefined ではなく、キー自体を出力しないこと（toHaveProperty で確認）。
  // JSON.stringify は undefined のキーを省くが、オブジェクト上にキーが残っていると利用側の判定が紛らわしくなるため。
  it('omits the session identity extras that have no value', () => {
    const input = buildStatusLineInput(baseParams);
    expect(input).not.toHaveProperty('transcript_path');
    expect(input).not.toHaveProperty('permission_mode');
    expect(input).not.toHaveProperty('session_name');
    expect(input).not.toHaveProperty('version');
    expect(input).not.toHaveProperty('agent');
    expect(input).not.toHaveProperty('worktree');
    expect(input).not.toHaveProperty('credits');
    expect(input.workspace).not.toHaveProperty('added_dirs');
  });

  // 【補足】git worktree（同じリポジトリの別ブランチを別ディレクトリに展開する機能）上のセッションでは、
  // current_dir は worktree のパス、project_dir は元のプロジェクトのパスと、別々の値になること。
  it('reports a project_dir distinct from current_dir for worktree sessions', () => {
    const input = buildStatusLineInput({
      ...baseParams,
      cwd: '/work/.worktrees/feature',
      projectDir: '/work',
      worktree: {
        name: 'feature',
        path: '/work/.worktrees/feature',
        branch: 'feature',
        original_cwd: '/work',
        original_branch: 'main',
      },
    });
    expect(input.workspace.current_dir).toBe('/work/.worktrees/feature');
    expect(input.workspace.project_dir).toBe('/work');
    expect(input.worktree?.original_branch).toBe('main');
  });

  // 【補足】追加ディレクトリの配列は同じ参照を使い回さず（エイリアスしない）、コピーして出力すること。
  // 元は Object.freeze された読み取り専用配列なので、出力側を誰かが書き換えても元データが壊れないようにする。
  it('copies added_dirs so a readonly workspace list is not aliased', () => {
    const dirs: readonly string[] = Object.freeze(['/work', '/other']);
    const input = buildStatusLineInput({ ...baseParams, addedDirs: dirs });
    expect(input.workspace.added_dirs).toEqual(['/work', '/other']);
    expect(input.workspace.added_dirs).not.toBe(dirs);
  });

  // 【補足】セッション名、CLI のバージョン、エージェント名（agent: { name }）が出力されること。
  it('includes session name, version and agent name when provided', () => {
    const input = buildStatusLineInput({
      ...baseParams,
      sessionName: 'Refactor the parser',
      version: '1.2.3',
      agentName: 'reviewer',
    });
    expect(input.session_name).toBe('Refactor the parser');
    expect(input.version).toBe('1.2.3');
    expect(input.agent).toEqual({ name: 'reviewer' });
  });

  // 【補足】公開契約に無い余分なフィールド（製品独自の拡張値など）を渡しても、そのまま出力に漏れないこと。
  // パラメーターを丸ごとスプレッドせず、項目を明示的に選んで組み立てていることの確認。
  // `Parameters<typeof fn>[0]` は関数の第 1 引数の型を取り出すユーティリティ型。
  it('ignores extension fields outside the public input contract', () => {
    const input = buildStatusLineInput({
      ...baseParams,
      productValue: { amount: 5 },
    } as Parameters<typeof buildStatusLineInput>[0]);
    expect(input).not.toHaveProperty('productValue');
    expect(input.cost).toBeUndefined();
  });
});
