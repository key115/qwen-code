/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ./github-prs.ts の resolveGhBinary()（実行する GitHub CLI `gh` の
// パスを決める関数）のうち、PATH で gh が見つからないときのフォールバック候補の選び方を検証するテスト。
// - macOS の launchd 等から起動された daemon（packages/cli/src/serve/）は PATH が最小限で、
//   Homebrew の /opt/homebrew/bin などを含まない。そのままだと gh を起動できず PR 連携が動かないため、
//   既知のインストール先を順に探す。
// - 実在ファイルに依存しないよう、node:fs の existsSync だけをモックして「どのパスに gh があるか」を制御する。
//   github-prs.test.ts とファイルを分けているのは、そちらでは existsSync を本物のまま使っており、
//   existsSync を常にモックすると他のテストに影響するため【推測】。

// Only existence is stubbed: which candidate the resolver picks is decided by
// real files on the host, so the fallback list itself needs a controlled probe.
// 存在判定だけをスタブ化する。リゾルバがどの候補を選ぶかはホスト上の実ファイルで決まってしまうので、
// フォールバック候補の一覧そのものを検証するには、制御された存在チェックが必要。
// 【補足】`...(await importOriginal())` で本物の node:fs を展開し、existsSync だけ上書きする部分モック。
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(),
}));

// 【補足】どの gh バイナリを選んだかはデバッグログでしか観測できないので、ロガーを差し替えて検証する。
// vi.hoisted は巻き上げられた vi.mock ファクトリから参照できるよう、変数も先に初期化する仕組み。
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

import { existsSync } from 'node:fs';
import { resolveGhBinary } from './github-prs.js';

// 【補足】vi.mocked は型だけを Mock 型に見せる（実行時は何もしない）ヘルパー。
// CWD は gh を起動する作業ディレクトリ。PATH の相対要素はここを基準に解決される。
const mockExistsSync = vi.mocked(existsSync);
const CWD = '/nonexistent';

// 【補足】各テストは「どのパスに gh があることにするか」を mockExistsSync で決め、選ばれるバイナリを確認する。
describe('resolveGhBinary fallback candidates', () => {
  beforeEach(() => {
    // 【補足】既定では「どこにも gh が無い」状態から始める。
    mockExistsSync.mockReset();
    mockExistsSync.mockReturnValue(false);
    mockDebugLogger.debug.mockReset();
  });

  it('selects the first installed package-manager binary', () => {
    // A launchd-shaped daemon's PATH carries none of these; the fallback is
    // the only way its gh legs (PR binding, panels) keep working.
    // launchd 形式の daemon の PATH にはこれらのどれも含まれない。フォールバックが、
    // その gh 経由の機能（PR の紐付け、パネル）を動かし続ける唯一の手段。
    mockExistsSync.mockImplementation(
      (candidate) => candidate === '/opt/homebrew/bin/gh',
    );
    expect(
      resolveGhBinary({ PATH: '/nonexistent', HOME: '/nonexistent' }, CWD),
    ).toBe('/opt/homebrew/bin/gh');
    // Which binary ran is otherwise unobservable.
    // どのバイナリが実行されたかは、ほかに観測する手段がない。
    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      'gh not on PATH; using fallback binary',
      { binary: '/opt/homebrew/bin/gh' },
    );
  });

  it('prefers the per-user install over a package-manager candidate', () => {
    // A host can carry both a system gh and a newer official-installer gh;
    // the docstring's "per-user install leads" contract must decide.
    // ホストにはシステムの gh と、より新しい公式インストーラー版の gh の両方があり得る。
    // docstring の「ユーザー単位のインストールを優先する」という約束どおりに決まらなければならない。
    const home = '/Users/alice';
    mockExistsSync.mockImplementation(
      (candidate) =>
        candidate === `${home}/.local/bin/gh` ||
        candidate === '/usr/local/bin/gh',
    );
    expect(resolveGhBinary({ PATH: '/nonexistent', HOME: home }, CWD)).toBe(
      `${home}/.local/bin/gh`,
    );
  });

  // 【補足】HOME が空だと候補が相対パス `.local/bin/gh` になり、起動ディレクトリ次第で
  // 意図しないファイルを実行しかねない。その候補は使わず素の 'gh' を返すことを確認する。
  it('never returns a relative per-user candidate for an empty HOME', () => {
    mockExistsSync.mockImplementation(
      (candidate) => candidate === '.local/bin/gh',
    );
    expect(resolveGhBinary({ PATH: '/nonexistent', HOME: '' }, CWD)).toBe('gh');
    expect(mockDebugLogger.debug).not.toHaveBeenCalled();
  });

  // 【補足】どこにも無ければ 'gh' のまま返し、呼び出し側の「gh が無い（cli_unavailable）」処理に任せる。
  it('keeps the bare name when no candidate exists', () => {
    expect(
      resolveGhBinary({ PATH: '/nonexistent', HOME: '/nonexistent' }, CWD),
    ).toBe('gh');
    expect(mockDebugLogger.debug).not.toHaveBeenCalled();
  });

  // 【補足】PATH=bin のような相対要素は、このプロセスではなく子プロセスの cwd 基準（/nonexistent/bin）で
  // 解決されることの確認。PATH で見つかれば 'gh' を返し、フォールバックのログも出さない。
  it('logs nothing when PATH resolves gh', () => {
    mockExistsSync.mockImplementation(
      (candidate) => candidate === `${CWD}/bin/gh`,
    );
    expect(resolveGhBinary({ PATH: 'bin', HOME: '/nonexistent' }, CWD)).toBe(
      'gh',
    );
    expect(mockDebugLogger.debug).not.toHaveBeenCalled();
  });
});
