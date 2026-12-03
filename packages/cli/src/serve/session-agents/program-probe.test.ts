/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./program-probe.ts（claude / codex CLI がインストール済みで最低バージョンを
// 満たすかを調べるプローブ）の単体テスト。実際のファイルシステムや子プロセスは使わず、
// probeAgentPrograms のテスト用差し替え口（isExecutable / runVersion / platform / now）に偽物を渡す。
// パスは join() で組み立て、テストを実行する OS の区切り文字に合わせている。

import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearAgentProgramProbeCache,
  findOnPath,
  parseSemver,
  probeAgentPrograms,
  PROGRAM_PROBE_CACHE_MS,
} from './program-probe.js';

const BIN = join('/', 'opt', 'bin');

// 【補足】プローブを偽の環境で実行するヘルパー。
// - files: 「実行可能ファイルとして存在する」とみなすパスの一覧。
// - versions: 実行ファイルパス → `--version` の出力（Error なら実行失敗を模擬）。
// - env / now: 環境変数と現在時刻（キャッシュの有効期限テスト用）。
// 戻り値の calls には `--version` が実際に呼ばれた実行ファイルが記録され、キャッシュヒット判定に使う。
function probeWith(
  files: string[],
  versions: Record<string, string | Error>,
  env: NodeJS.ProcessEnv = { PATH: BIN },
  now = () => 0,
) {
  const calls: string[] = [];
  const result = probeAgentPrograms({
    env,
    platform: 'linux',
    isExecutable: (file) => files.includes(file),
    runVersion: async (executable) => {
      calls.push(executable);
      const answer = versions[executable];
      if (answer instanceof Error) throw answer;
      return answer ?? '';
    },
    now,
  });
  return { result, calls };
}

describe('probeAgentPrograms', () => {
  // 【補足】プローブ結果はモジュール内の Map に 60 秒キャッシュされるため、テスト間で漏れないよう毎回消す。
  beforeEach(() => clearAgentProgramProbeCache());

  // 【補足】基本ケース: qwen は常に available（このプロセス自身のため）。claude は最低バージョン以上なので available、
  // codex 0.99.0 は最低 0.100.0 未満なので available: false と理由が付く。
  // バージョン比較が文字列比較ではなく数値比較（99 < 100）であることもここで確かめている。

  it('reports qwen always, and claude / codex by PATH and version floor', async () => {
    const claude = join(BIN, 'claude');
    const codex = join(BIN, 'codex');
    const { result } = probeWith([claude, codex], {
      [claude]: '2.1.289 (Claude Code)\n',
      [codex]: 'codex-cli 0.99.0\n',
    });
    expect(await result).toEqual([
      { program: 'qwen', available: true },
      { program: 'claude', version: '2.1.289 (Claude Code)', available: true },
      {
        program: 'codex',
        version: 'codex-cli 0.99.0',
        available: false,
        reason: expect.stringContaining('below the minimum 0.100.0'),
      },
    ]);
  });

  // 【補足】失敗系: claude は見つかるが `--version` が例外（タイムアウト等）→ 理由にエラーメッセージを含む。
  // codex は PATH 上に無い → 'codex was not found on PATH.'。配列は [qwen, claude, codex] の順。
  it('reports a missing program and a failing --version', async () => {
    const claude = join(BIN, 'claude');
    const { result } = probeWith([claude], {
      [claude]: new Error('timed out'),
    });
    const probes = await result;
    expect(probes[1]).toMatchObject({
      program: 'claude',
      available: false,
      reason: expect.stringContaining('timed out'),
    });
    expect(probes[2]).toMatchObject({
      program: 'codex',
      available: false,
      reason: 'codex was not found on PATH.',
    });
  });

  // 【補足】環境変数による実行ファイルパスの上書きを検証する。claude は指定パスが使われ（PATH 検索しない）、
  // codex は指定パスが存在しないので、理由に環境変数名 QWEN_AGENT_CODEX_PATH が示される。
  // calls が [custom] だけ＝存在しない codex には `--version` を呼ばないことも確認している。
  it('honours QWEN_AGENT_CLAUDE_PATH / QWEN_AGENT_CODEX_PATH', async () => {
    const custom = join('/', 'custom', 'claude-dev');
    const { result, calls } = probeWith(
      [custom],
      { [custom]: 'claude 2.0.0' },
      {
        PATH: BIN,
        QWEN_AGENT_CLAUDE_PATH: custom,
        QWEN_AGENT_CODEX_PATH: '/nope/codex',
      },
    );
    const probes = await result;
    expect(calls).toEqual([custom]);
    expect(probes[1]).toMatchObject({ program: 'claude', available: true });
    expect(probes[2]).toMatchObject({
      program: 'codex',
      available: false,
      reason: expect.stringContaining('QWEN_AGENT_CODEX_PATH'),
    });
  });

  // 【補足】x.y.z を含まない出力（ナイトリービルド等）は締め出さず available: true とする方針の確認
  // （program-probe.ts の TODO(multi-agent) にある意図的な緩さ）。
  it('treats an unparsable version as available', async () => {
    const codex = join(BIN, 'codex');
    const { result } = probeWith([codex], { [codex]: 'nightly build' });
    expect((await result)[2]).toEqual({
      program: 'codex',
      version: 'nightly build',
      available: true,
    });
  });

  // 【補足】キャッシュの検証。時刻 0 で 1 回目を実行し、同じ時刻・同じ env の 2 回目は `--version` を呼ばない（calls が空）。
  // 時刻を PROGRAM_PROBE_CACHE_MS（60 秒）まで進めると期限切れとなり、3 回目は再び `--version` を呼ぶ。
  it('caches for 60s per environment', async () => {
    const claude = join(BIN, 'claude');
    let clock = 0;
    const first = probeWith(
      [claude],
      { [claude]: '2.1.0' },
      { PATH: BIN },
      () => clock,
    );
    await first.result;
    const second = probeWith(
      [claude],
      { [claude]: '2.1.0' },
      { PATH: BIN },
      () => clock,
    );
    await second.result;
    expect(second.calls).toEqual([]);
    clock = PROGRAM_PROBE_CACHE_MS;
    const third = probeWith(
      [claude],
      { [claude]: '2.1.0' },
      { PATH: BIN },
      () => clock,
    );
    await third.result;
    expect(third.calls).toEqual([claude]);
  });
});

// 【補足】findOnPath の Windows 固有の挙動のテスト。platform に 'win32' を渡して Linux 上でも検証できる。
describe('findOnPath', () => {
  // 【補足】Windows の環境変数名は `Path` 表記もあり得る（大文字小文字を区別しない）。PATH を ';' で区切り、
  // PATHEXT の拡張子（.EXE, .CMD）を付けて探し、npm の claude.CMD を見つけることを確認する。
  it('uses PATHEXT on Windows', () => {
    const found = findOnPath(
      'claude',
      { Path: 'C:\\npm;C:\\other', PATHEXT: '.EXE;.CMD' },
      'win32',
      (file) => file === join('C:\\npm', 'claude.CMD'),
    );
    expect(found).toBe(join('C:\\npm', 'claude.CMD'));
  });

  // 【補足】npm は claude.cmd の隣に拡張子なしの sh スクリプト（Windows では実行不可）も置く。
  // 両方存在しても、cmd.exe と同じく PATHEXT 付きの候補を先に選ぶことを確認する。
  it("prefers a PATHEXT match over npm's extension-less sh shim on Windows", () => {
    const files = new Set([
      join('C:\\npm', 'claude'),
      join('C:\\npm', 'claude.CMD'),
    ]);
    const found = findOnPath(
      'claude',
      { Path: 'C:\\npm', PATHEXT: '.EXE;.CMD' },
      'win32',
      (file) => files.has(file),
    );
    expect(found).toBe(join('C:\\npm', 'claude.CMD'));
  });
});

// 【補足】parseSemver はテキスト中の最初の x.y.z（先頭の v は任意）を数値タプルで返し、無ければ undefined。
describe('parseSemver', () => {
  it('reads the first x.y.z', () => {
    expect(parseSemver('codex-cli 0.118.0')).toEqual([0, 118, 0]);
    expect(parseSemver('v2.1.5 (Claude Code)')).toEqual([2, 1, 5]);
    expect(parseSemver('dev')).toBeUndefined();
  });
});
