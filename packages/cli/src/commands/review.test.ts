/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Argv, CommandModule } from 'yargs';
import { reviewCommand } from './review.js';

// 【補足】このファイルの役割: `qwen review`（packages/cli/src/commands/review.ts の reviewCommand）の
// サブコマンド登録一覧を固定（pin）するテスト。これらは /review スキルが内部で呼ぶヘルパー群
// （差分取得、PR 情報取得、指摘の集約・投稿など）で、一覧が変わるとスキル側の手順が壊れる。

// Guards the `qwen review` subcommand surface. The `deterministic` subcommand
// was the internal backend for the /review skill's old Step 3; when that step
// was removed it became orphaned and was deleted. This test ensures it stays
// gone and the remaining internal helpers stay registered, so a future edit
// can't silently re-add `deterministic`, drop one of the others, or let the
// `describe` / demand text drift.
// qwen review のサブコマンド構成を検証する。
// deterministic は /review スキルの旧手順3の内部処理で、手順を廃止した際に用途がなくなったため削除した。
// 将来の編集で気づかず再登録したり、残すべき内部ヘルパーを外したり、describe や必須指定の案内を実態と食い違わせたりしないようにする。
describe('reviewCommand', () => {
  // 【補足】yargs の代わりに command/demandCommand/version だけを持つスタブを builder に渡し、
  // 登録されたサブコマンド名（command 文字列の先頭語）と demandCommand のメッセージを収集する。
  function inspectBuilder(): { names: string[]; demandMessage: string } {
    const names: string[] = [];
    let demandMessage = '';
    const stub = {
      command: (m: CommandModule) => {
        names.push(String(m.command).split(' ')[0]);
        return stub;
      },
      demandCommand: (_min: number, msg: string) => {
        demandMessage = msg;
        return stub;
      },
      version: () => stub,
    } as unknown as Argv;
    (reviewCommand.builder as (y: Argv) => Argv)(stub);
    return { names, demandMessage };
  }

  function registeredSubcommands(): string[] {
    return inspectBuilder().names;
  }

  // 【補足】toEqual なので順序も含めて完全一致を要求する。追加・削除時はここも意図的に更新する必要がある。
  it('registers exactly the expected internal helper subcommands', () => {
    expect(registeredSubcommands()).toEqual([
      'run',
      'parse-args',
      'match-remote',
      'meta',
      'issue-context',
      'fetch-diff',
      'comment-body',
      'fetch-pr',
      'capture-local',
      'capture-tui',
      'plan-diff',
      'cache-commit',
      'repo-context',
      'pr-context',
      'comment-status',
      'load-rules',
      'agent-prompt',
      'emit-workflow',
      'build-test',
      'base-tree',
      'scratch-tree',
      'test-delta',
      'fix-delta',
      'drive',
      'ab-drive',
      'mock-provider',
      'extract-step',
      'script-lint',
      'dedup-candidates',
      'revert-hunk',
      'resolve-anchors',
      'check-coverage',
      'cost-ledger',
      'presubmit',
      'test-efficacy',
      'test-plan',
      'findings',
      'recover-findings',
      'publish-assets',
      'compose-review',
      'save-artifact',
      'submit',
      'cleanup',
      'watch-repo',
    ]);
  });

  it('the demandCommand message names every registered subcommand', () => {
    // The error message is the one place that enumerates the interface for
    // a user who typed `qwen review` bare; it once omitted plan-diff.
    // 引数なしで qwen review を実行した利用者に、インターフェースの一覧を示すのはこのエラーメッセージだけ。
    // 以前は plan-diff が抜けていた。
    const { names, demandMessage } = inspectBuilder();
    for (const name of names) {
      expect(demandMessage).toContain(name);
    }
  });

  it('does not register the removed `post-suggestions` subcommand', () => {
    expect(registeredSubcommands()).not.toContain('post-suggestions');
  });

  it('does not register the removed `deterministic` subcommand', () => {
    expect(registeredSubcommands()).not.toContain('deterministic');
  });

  it('describe no longer mentions deterministic analysis', () => {
    expect(reviewCommand.describe).not.toMatch(/deterministic/i);
  });
});
