/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureNativesExtracted } from './bunNativesBootstrap.js';
import { BUN_NATIVE_EXTRACTION_FAILURE_MARKER } from './bunNativesConstants.js';

// 【補足】このファイルの役割: bunNativesBootstrap.ts の ensureNativesExtracted()（Bun 単一バイナリに
// 埋め込まれた .node ネイティブモジュールを tmpdir へ展開する処理）の単体テスト。
// 起動時に extractAndHook() から呼ばれる関数で、ここでは「.ready マーカーの展開キーによる再利用/再展開の判定」と
// 「共有ディレクトリが置き換えられないときの pid 付きフォールバック先」を検証する。
// Vitest 実行時は埋め込みファイル一覧（generated/embedded-natives-bun.ts）が空のスタブなので、
// 展開されるのはマーカーだけ。実ファイルがある場合は bunNativesBootstrap.purgedTree.test.ts が担当する。
// 実ファイルシステム（mkdtempSync で作った一時ディレクトリ）を使い、fs はモックしない。
//
// 【補足】isPosixNonRoot: 書き込み禁止ディレクトリで「削除できない」状態を再現するテストは、
// Windows では chmod の意味が異なり、root では権限を無視して削除できてしまうため、その環境では skip する。
const READY_MARKER = '.ready';
const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown';
const isPosixNonRoot = process.platform !== 'win32' && uid !== 0;

describe('ensureNativesExtracted', () => {
  let base: string;
  let runtimeDir: string;

  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), 'test-natives-test-'));
    runtimeDir = path.join(base, 'cli-natives-vtest-user');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Restore permissions tweaked by the locked-dir test so cleanup succeeds.
    // ロックされたディレクトリを模したテストで変更した権限を戻し、後片付けが成功するようにする。
    try {
      chmodSync(runtimeDir, 0o700);
    } catch {
      // dir may not exist
      // ディレクトリが存在しない場合もある
    }
    rmSync(base, { recursive: true, force: true });
  });

  // 【補足】初回展開: 戻り値は展開先そのもので、.ready マーカーに展開キー（バイナリの版を表す値）が書かれる。
  // 次回起動時はこのキーを比較して再利用するかを決める。
  it('extracts a fresh tree and writes the ready marker', () => {
    const result = ensureNativesExtracted(runtimeDir, uid, 'key-1');

    expect(result).toBe(runtimeDir);
    expect(readFileSync(path.join(runtimeDir, READY_MARKER), 'utf8')).toBe(
      'key-1',
    );
  });

  // 【補足】キーが一致する既存ツリーは再利用される（毎回展開すると起動が遅くなるため）。
  // sentinel（目印ファイル）が残っていれば作り直されていないと分かる。
  it('reuses an existing valid tree without re-extracting', () => {
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(runtimeDir, READY_MARKER), 'key-1', {
      mode: 0o600,
    });
    const sentinel = path.join(runtimeDir, 'sentinel.txt');
    writeFileSync(sentinel, 'keep me');

    const result = ensureNativesExtracted(runtimeDir, uid, 'key-1');

    expect(result).toBe(runtimeDir);
    // A re-extraction would have replaced the tree and dropped the sentinel.
    // 再展開されていればツリーごと置き換わり、sentinel は消えているはず。
    expect(existsSync(sentinel)).toBe(true);
  });

  // 【補足】CLI を更新するとキーが変わる。古いキーのツリーを使うと別バージョンの .node を読み込んでしまうので、
  // ツリーを捨てて展開し直し、マーカーも新しいキーで書き直すことを確認する。
  it('re-extracts when the ready marker is stale', () => {
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(runtimeDir, READY_MARKER), 'old-key', {
      mode: 0o600,
    });
    const sentinel = path.join(runtimeDir, 'sentinel.txt');
    writeFileSync(sentinel, 'stale');

    const result = ensureNativesExtracted(runtimeDir, uid, 'new-key');

    expect(result).toBe(runtimeDir);
    expect(readFileSync(path.join(runtimeDir, READY_MARKER), 'utf8')).toBe(
      'new-key',
    );
    expect(existsSync(sentinel)).toBe(false);
  });

  it.skipIf(!isPosixNonRoot)(
    'falls back to a process-private dir when the runtime dir cannot be replaced',
    () => {
      // Simulate the reported failure: a stale runtime dir that rmSync cannot
      // delete (Windows file locks / foreign ownership), so renameSync onto it
      // keeps failing. We model the lock with a write-protected directory.
      // 報告された障害を再現する: rmSync で削除できない古い runtime ディレクトリ（Windows のファイルロックや
      // 他ユーザー所有が原因）があり、その上への renameSync が失敗し続ける。ロックは書き込み禁止の
      // ディレクトリで模擬する。
      // 【補足】0o500（読み取り・実行のみ）にすると中の blocker を消せず、規定回数のリトライ後に
      // 実装は「最後の手段」として `${runtimeDir}-p<pid>-<時刻>` という別ディレクトリへ展開する。
      // stderr は警告が出ていないことを確認するためにスパイし、出力自体は捨てる。
      mkdirSync(path.join(runtimeDir, 'blocker'), {
        recursive: true,
        mode: 0o700,
      });
      chmodSync(runtimeDir, 0o500);

      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      const result = ensureNativesExtracted(runtimeDir, uid, 'key-1');

      expect(result).not.toBeNull();
      expect(result).not.toBe(runtimeDir);
      expect(result!.startsWith(`${runtimeDir}-p${process.pid}-`)).toBe(true);
      expect(readFileSync(path.join(result!, READY_MARKER), 'utf8')).toBe(
        'key-1',
      );
      // The fallback succeeded, so no user-facing warning must be emitted.
      // フォールバックは成功したので、ユーザー向けの警告は出してはいけない。
      const warnings = stderrSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes(BUN_NATIVE_EXTRACTION_FAILURE_MARKER));
      expect(warnings).toEqual([]);
    },
  );
});
