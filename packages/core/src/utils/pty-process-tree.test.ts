/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: pty-process-tree.ts の collectPtyProcessTree()（疑似端末 pty 上のシェルを
// 終了させる際に、シグナルを送るべきプロセスを漏れなく列挙する関数）の単体テスト。
// 本番では utils/bun-pty.ts や services/web-terminal-registry.ts が、端末を閉じるときに孤児プロセスを
// 残さないために使う。列挙対象は「ルート」「親 pid を辿った子孫」「同じスコープ（Linux はセッション ID、
// macOS は制御端末）に属するプロセス」。
// `ps` は実行せず、spawnSync をモックして ps の出力行を自由に与える。
// 【補足】vi.hoisted() は vi.mock() と同様にファイル先頭へ巻き上げられるため、vi.mock のファクトリ内から
// 参照するモック関数はこの中で作る必要がある（通常の const だと、ファクトリ実行時にまだ未初期化になる）。
const { spawnSync } = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock('node:child_process', () => ({ spawnSync }));

import { collectPtyProcessTree } from './pty-process-tree.js';

// 【補足】スコープ列（sid / tdev）があるのは Linux と macOS だけなので、それ以外ではテスト全体をスキップする。
// A / B は ps の lstart（プロセス開始時刻）の値。開始時刻が異なれば「PID が再利用された別プロセス」とみなす。
const SCOPED = process.platform === 'linux' || process.platform === 'darwin';
const A = 'Tue Oct 21 10:00:00 2026';
const B = 'Tue Oct 21 10:00:01 2026';

// One `ps -A -o pid=,ppid=,<scope>=,lstart=` row.
// `ps -A -o pid=,ppid=,<scope>=,lstart=` の出力 1 行分を作る。
// 【補足】answer() は、次の spawnSync 呼び出し 1 回分の結果としてこれらの行を返すよう設定する。
const row = (pid: number, parentPid: number, scope: string, started = A) =>
  `${pid} ${parentPid} ${scope} ${started}`;
const answer = (...rows: string[]) => {
  spawnSync.mockReturnValueOnce({ status: 0, stdout: `${rows.join('\n')}\n` });
};

describe.skipIf(!SCOPED)('collectPtyProcessTree', () => {
  // 【補足】既定では ps が失敗（status 1）するようにしておき、各テストで answer() により成功結果を積む。
  beforeEach(() => {
    spawnSync.mockReset();
    spawnSync.mockReturnValue({ status: 1, stdout: '' });
  });

  it('lists the root, its descendants and session members in other groups', () => {
    answer(
      row(1, 0, '1'),
      row(2, 0, '0'),
      row(42, 1, '42'),
      row(43, 42, '42'),
      row(44, 43, '42'),
      // A job that outlived its shell: reparented, found by session/tty.
      // シェルより長生きしたジョブ: 親が付け替えられて（reparent）いるが、セッション/tty で見つかる。
      // 【補足】pid 45 の親は 1（init）で、親子関係では辿れないが、スコープ '42' が一致するので対象になる。
      // 一方 pid 99（別スコープ）や pid 1・2 は対象外。
      row(45, 1, '42'),
      row(99, 1, '99'),
    );
    const tree = collectPtyProcessTree(42);
    expect(tree.pids[0]).toBe(42);
    expect([...tree.pids].sort()).toEqual([42, 43, 44, 45]);
    expect(tree.scope).toBe('42');
    expect(tree.started.get(45)).toBe(A);
  });

  // 【補足】前回のスキャン結果（first）を渡して再スキャンする場合、前回のメンバーは開始時刻が同じ間だけ引き継ぐ。
  it('keeps an earlier member only while it is still the same process', () => {
    answer(row(42, 1, '42'), row(45, 42, '42'), row(46, 42, '42'));
    const first = collectPtyProcessTree(42);

    // 45 lost its tty but is the same process; 46 is a recycled pid now in
    // another session.
    // 45 は tty を失ったが同じプロセス。46 は再利用された pid で、今は別のセッションにいる。
    // 【補足】46 の開始時刻が A → B に変わっているので別プロセスと判定され、除外される。
    answer(row(42, 1, '42'), row(45, 1, '??'), row(46, 1, '77', B));
    expect(collectPtyProcessTree(42, first).pids).toEqual([42, 45]);
  });

  // 【補足】第 3 引数 rootReaped=true（ルートのシェルが既に終了・回収済み）の場合: ルート自身は列挙しない。
  // 前回のスコープを再利用するのは Linux（sid）で、かつルートの pid が他プロセスに再利用されていない場合だけ。
  // macOS（tdev）では制御端末が別セッションに渡され得るので再利用しない（前回メンバーの 45 だけが残る）。
  it('drops a reaped root and reuses its scope only where it still names the session', () => {
    answer(row(42, 1, '42'), row(45, 1, '42'));
    const first = collectPtyProcessTree(42);

    // 47 joined the session during the grace period.
    // 47 は猶予期間中にセッションに加わった。
    answer(row(45, 1, '42'), row(47, 1, '42'));
    expect(collectPtyProcessTree(42, first, true).pids).toEqual(
      process.platform === 'linux' ? [45, 47] : [45],
    );

    // The root's pid now leads another process: its scope is not ours.
    // ルートの pid が今は別のプロセスを指している（開始時刻 B）: そのスコープはもう我々のものではない。
    answer(row(42, 1, '42', B), row(45, 1, '42'), row(47, 1, '42'));
    expect(collectPtyProcessTree(42, first, true).pids).toEqual([45]);
  });

  // 【補足】lstart 列に対応しない ps（busybox 等）では 1 回目が失敗し、lstart 無しで再試行する。
  // その場合ツリーは得られるが開始時刻（started）が空なので、次回のスキャンでは何も引き継げない。
  it('falls back to a scan without start times and then carries nothing over', () => {
    spawnSync.mockReturnValueOnce({ status: 1, stdout: '' });
    spawnSync.mockReturnValueOnce({ status: 0, stdout: '42 1 42\n45 1 42\n' });
    const tree = collectPtyProcessTree(42);
    expect(spawnSync.mock.calls.map((call) => call[1])).toEqual([
      ['-A', '-o', expect.stringMatching(/^pid=,ppid=,(sid|tdev)=,lstart=$/)],
      ['-A', '-o', expect.stringMatching(/^pid=,ppid=,(sid|tdev)=$/)],
    ]);
    expect(tree.pids).toEqual([42, 45]);
    expect(tree.started.size).toBe(0);

    // Without a start time a pid cannot be told from a recycled one.
    // 開始時刻が無いと、その pid が再利用されたものかどうかを見分けられない。
    spawnSync.mockReturnValueOnce({
      status: 0,
      stdout: `${row(45, 1, '??')}\n`,
    });
    expect(collectPtyProcessTree(42, tree, true).pids).toEqual([]);
  });

  // 【補足】ps が実行できない環境でも、少なくともルート自身にはシグナルを送れるようにルートだけを返す。
  it('lists only the root when ps cannot run', () => {
    expect(collectPtyProcessTree(42)).toEqual({
      pids: [42],
      scope: undefined,
      started: new Map(),
    });
  });
});
