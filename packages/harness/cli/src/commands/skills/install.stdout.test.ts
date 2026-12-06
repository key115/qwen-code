/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * End-to-end guard for the reported defect: running
 * `qwen skills install --scope project <source>` must accept the short
 * `-s` flag and the `project` alias, and it must print its result to stdout
 * instead of only writing to the run diagnostic log.
 *
 * Unlike the other skills tests this file keeps the real `coreEvents` and the
 * real `initializeOutputListenersAndFlush` drain, and only intercepts the
 * final `writeToStdout` / `writeToStderr` sinks.
 */
// 報告された不具合の E2E 回帰テスト。
// `qwen skills install --scope project <source>` は
// 短いフラグ `-s` と別名 `project` を受け付け、
// 診断ログだけでなく標準出力にも結果を表示する必要がある。
// 他のスキルテストと異なり、ここでは実際の `coreEvents` と
// `initializeOutputListenersAndFlush` の通知処理を使い、最終出力先の `writeToStdout` と
// `writeToStderr` だけを差し替える。

// 【補足】このファイルの役割（上のコメントの補足）: 出力経路の流れは
//   コマンド処理 → coreEvents.emitFeedback → 出力リスナー（utils/outputListeners.ts）→ writeToStdout/Stderr
// となっており、最後の書き出し関数だけを差し替えることで「途中の経路が正しくつながっているか」まで検証する。
// 以前は結果が診断ログにしか書かれず、端末に何も表示されない不具合があった（上記の「報告された不具合」）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import stripAnsi from 'strip-ansi';

// 【補足】書き出された文字列を配列に溜める偽の writeToStdout / writeToStderr。
// vi.hoisted で作るのは、下の vi.mock ファクトリー（巻き上げで先に実行される）から参照するため。
const { stdoutWrites, stderrWrites, writeToStdout, writeToStderr } = vi.hoisted(
  () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
      stdoutWrites: stdout,
      stderrWrites: stderr,
      writeToStdout: vi.fn((chunk: unknown) => {
        if (typeof chunk === 'string') stdout.push(chunk);
        return true;
      }),
      writeToStderr: vi.fn((chunk: unknown) => {
        if (typeof chunk === 'string') stderr.push(chunk);
        return true;
      }),
    };
  },
);

// 【補足】実際のスキルインストール（ファイルのコピー・ダウンロード）を行う関数のモック。
const mockInstallSkill = vi.hoisted(() => vi.fn());

// 【補足】core は本物（coreEvents を含む）を使い、最終的な出力先関数だけを差し替える。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    writeToStdout,
    writeToStderr,
  };
});

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

vi.mock('../../utils/skillUtils.js', () => ({
  installSkill: mockInstallSkill,
}));

// 【補足】インストール時の同意確認（第三者のスキルを導入してよいか）を常に「同意済み」にする。
vi.mock('../../utils/skillConsent.js', () => ({
  requestConsentNonInteractive: vi.fn(async () => true),
  skillsConsentString: vi.fn(async () => 'Mock Consent String'),
}));

import { createSkillsCommand } from './index.js';

// 【補足】溜めた標準出力を連結し、ANSI 色コードを除いた平文にして返すヘルパー。
function capturedStdout(): string {
  return stripAnsi(stdoutWrites.join(''));
}

describe('skills install stdout visibility', () => {
  // 【補足】書き出し記録を空にし、インストールは 1 件成功（demo-skill）を返すように設定する。
  // `length = 0` は配列の中身をその場で空にする JavaScript の慣用句（参照は保ったまま）。
  beforeEach(() => {
    vi.clearAllMocks();
    stdoutWrites.length = 0;
    stderrWrites.length = 0;
    mockInstallSkill.mockResolvedValue([
      { name: 'demo-skill', location: '/workspace/.qwen/skills/demo-skill' },
    ]);
  });

  // 【補足】`-s project` が内部では 'workspace' スコープとして installSkill に渡り、
  // 成功メッセージとスコープ名が stdout に表示されること。
  // installSkill の引数は (ソース, スコープ, サブパス, 進捗ログ関数, 同意確認関数)。
  it('prints the success message on stdout and treats project as workspace', async () => {
    await createSkillsCommand().parseAsync(
      ['install', '-s', 'project', '/tmp/demo-skill', '--consent'],
      { from: 'user' },
    );

    expect(mockInstallSkill).toHaveBeenCalledWith(
      '/tmp/demo-skill',
      'workspace',
      undefined,
      expect.any(Function),
      expect.any(Function),
    );
    expect(capturedStdout()).toContain(
      'Successfully installed skill: demo-skill',
    );
    expect(capturedStdout()).toContain('scope: workspace');
  });

  // 【補足】従来の長い形式 --scope workspace も引き続き使えること（後方互換）。
  it('still accepts the long --scope workspace form', async () => {
    await createSkillsCommand().parseAsync(
      ['install', '--scope', 'workspace', '/tmp/demo-skill', '--consent'],
      { from: 'user' },
    );

    expect(mockInstallSkill).toHaveBeenCalledWith(
      '/tmp/demo-skill',
      'workspace',
      undefined,
      expect.any(Function),
      expect.any(Function),
    );
    expect(capturedStdout()).toContain(
      'Successfully installed skill: demo-skill',
    );
  });

  // 【補足】インストール失敗時はエラー内容が stderr に表示されること。
  it('reports install failures on stderr', async () => {
    mockInstallSkill.mockRejectedValue(new Error('Install failed'));

    await createSkillsCommand().parseAsync(
      ['install', '/tmp/demo-skill', '--consent'],
      { from: 'user' },
    );

    expect(stripAnsi(stderrWrites.join(''))).toContain('Install failed');
  });
});
