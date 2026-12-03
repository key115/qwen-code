/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Covers the "half-purged natives tree" scenario: OS temp cleaners (e.g.
 * macOS dirhelper) delete individual extracted .node files by access time
 * while leaving the runtime dir and its .ready marker behind. The extractor
 * must treat such a tree as broken and re-extract instead of reusing it —
 * otherwise the first sharp import fails and poisons the module cache with
 * a permanent "T is not a function" TypeError.
 *
 * Uses a mocked EMBEDDED_NATIVES map (the real generated file is an empty
 * stub in dev/Vitest runs, which would make the file-presence check vacuous).
 *
 * 日本語
 * 「半分だけ消されたネイティブ（natives）ツリー」のシナリオを検証する。OS の一時ファイル掃除ツール
 * （例: macOS の dirhelper）は、展開済みの .node ファイルをアクセス日時に基づいて個別に削除するが、
 * runtime ディレクトリと .ready マーカーは残してしまう。展開処理（extractor）はそのようなツリーを
 * 壊れたものとして扱い、再利用せずに展開し直さなければならない。
 * そうしないと最初の sharp の import が失敗し、モジュールキャッシュに「T is not a function」という
 * TypeError が恒久的に残って（キャッシュが汚染されて）しまう。
 *
 * EMBEDDED_NATIVES マップはモックしたものを使う（本物の生成ファイルは dev/Vitest 実行時には空のスタブなので、
 * そのままだと「ファイルが存在するか」のチェックが何も確認しない空振りになる）。
 *
 * 【補足】このファイルの役割: bunNativesBootstrap.ts の ensureNativesExtracted() のうち、
 * 「.ready マーカーは正しいが実ファイルが欠けている」場合の再展開を検証するテスト。
 * 隣の bunNativesBootstrap.test.ts はモックなし（埋め込みファイル 0 件）でマーカー周りを検証しており、
 * こちらは埋め込みファイルを 1 件持つ状態を作って「ファイル存在チェック」まで踏み込む。
 */

import {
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

// 【補足】NATIVE_REL_KEY は埋め込みネイティブの相対パス（展開先ディレクトリからの位置）。
// vi.hoisted() で包むのは、下の vi.mock() のファクトリがファイル先頭へ巻き上げ（hoist）られて
// 通常の const より先に実行されるため。巻き上げ後でも参照できるよう、値自体も一緒に巻き上げておく。
const NATIVE_REL_KEY = vi.hoisted(
  () => 'node_modules/@img/fake-sharp/lib/fake-sharp.node',
);
// 【補足】READY_MARKER は実装側が展開完了時に書く「展開キー」入りのマーカーファイル名。
const READY_MARKER = '.ready';
const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown';

// The mock factory is hoisted, so the embedded source path is resolved
// lazily via a getter reading an env var set in beforeEach.
// モックのファクトリは巻き上げ（hoist）されるので、埋め込み元ファイルのパスは beforeEach で設定する
// 環境変数を読む getter 経由で遅延評価する。
// 【補足】ファクトリ実行時点では一時ディレクトリがまだ作られていないため、値を直接埋め込めない。
// getter にしておけば、実装がパスを参照した瞬間（テスト本体の実行中）の値が返る。
vi.mock('../generated/embedded-natives-bun.js', () => ({
  EMBEDDED_NATIVES: {
    [NATIVE_REL_KEY]: {
      get path(): string {
        return process.env['CLI_TEST_NATIVE_SRC'] ?? '';
      },
      mode: 0o755,
    },
  },
}));

import { ensureNativesExtracted } from './bunNativesBootstrap.js';

describe('ensureNativesExtracted with embedded native files', () => {
  let base: string;
  let runtimeDir: string;
  let nativeSrc: string;

  // 【補足】テストごとに独立した一時ディレクトリを作り、そこに「埋め込みネイティブの中身」に見立てた
  // ダミーファイル（nativeSrc）を置く。runtimeDir は展開先で、まだ存在しない状態から始める。
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), 'test-natives-purge-test-'));
    runtimeDir = path.join(base, 'cli-natives-vtest-user');
    nativeSrc = path.join(base, 'embedded-fake-sharp.node');
    writeFileSync(nativeSrc, 'native-binary-bytes');
    process.env['CLI_TEST_NATIVE_SRC'] = nativeSrc;
  });

  afterEach(() => {
    delete process.env['CLI_TEST_NATIVE_SRC'];
    rmSync(base, { recursive: true, force: true });
  });

  // 【補足】展開先が空のとき、埋め込みファイルが相対キー（node_modules/...）どおりの位置へ
  // 中身ごとコピーされることを確認する。
  it('extracts the embedded native file into a fresh tree', () => {
    const result = ensureNativesExtracted(runtimeDir, uid, 'key-1');

    expect(result).toBe(runtimeDir);
    expect(readFileSync(path.join(runtimeDir, NATIVE_REL_KEY), 'utf8')).toBe(
      'native-binary-bytes',
    );
  });

  // 【補足】マーカーも実ファイルも揃っていれば再展開しない（起動を速くするための高速経路）。
  // 後から置いた sentinel（目印）ファイルが残っていれば「ツリーを作り直していない」と判定できる。
  it('reuses a complete tree whose marker and native files are intact', () => {
    expect(ensureNativesExtracted(runtimeDir, uid, 'key-1')).toBe(runtimeDir);
    const sentinel = path.join(runtimeDir, 'sentinel.txt');
    writeFileSync(sentinel, 'keep me');

    const result = ensureNativesExtracted(runtimeDir, uid, 'key-1');

    expect(result).toBe(runtimeDir);
    // A re-extraction would have replaced the tree and dropped the sentinel.
    // 再展開されていればツリーごと置き換わり、sentinel は消えているはず。
    expect(existsSync(sentinel)).toBe(true);
  });

  // 【補足】このファイルの本題。マーカーの展開キーは一致しているのに .node ファイルだけ無い状態を作り、
  // 実装がマーカーを信用せず実ファイルの存在まで確認して、ツリーを丸ごと作り直すことを検証する。
  it('re-extracts when the marker matches but a native file was purged', () => {
    // Simulate a tmp cleaner: valid marker, but the .node file is gone.
    // 一時ファイル掃除ツールを再現: マーカーは有効だが、.node ファイルが消えている。
    mkdirSync(path.join(runtimeDir, path.dirname(NATIVE_REL_KEY)), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(path.join(runtimeDir, READY_MARKER), 'key-1', {
      mode: 0o600,
    });
    const sentinel = path.join(runtimeDir, 'sentinel.txt');
    writeFileSync(sentinel, 'stale');

    const result = ensureNativesExtracted(runtimeDir, uid, 'key-1');

    expect(result).toBe(runtimeDir);
    expect(existsSync(path.join(runtimeDir, NATIVE_REL_KEY))).toBe(true);
    expect(readFileSync(path.join(runtimeDir, READY_MARKER), 'utf8')).toBe(
      'key-1',
    );
    // The half-purged tree must have been wiped, not reused.
    // 半分消されたツリーは再利用されず、一掃されていなければならない。
    expect(existsSync(sentinel)).toBe(false);
  });
});
