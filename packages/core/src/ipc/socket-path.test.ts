/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'node:os';
import {
  isLocalIpcPath,
  resolvePeerSocketCandidates,
  MAX_SOCKET_PATH_BYTES,
  resolvePeerSocketPath,
} from './socket-path.js';

// 【補足】このファイルの役割: socket-path.ts の単体テスト。ピアメッセージング受信箱
// （uds-inbox.ts の startPeerInbox()）がバインドする UNIX ソケットパスの候補生成
// （resolvePeerSocketCandidates / resolvePeerSocketPath）と、他プロセスが書いたレジストリ
// レコード由来の接続先を検証する isLocalIpcPath() を確認する。
// パスは XDG_RUNTIME_DIR / TMPDIR 環境変数に依存するため、各テストで環境変数を制御している。

const isWindows = process.platform === 'win32';

const originalRuntimeDir = process.env['XDG_RUNTIME_DIR'];

// 【補足】実行環境の XDG_RUNTIME_DIR に結果が左右されないよう、毎回未設定の状態から始める。
beforeEach(() => {
  delete process.env['XDG_RUNTIME_DIR'];
});

afterEach(() => {
  // packages/core's vitest config does not set `unstubEnvs`, so a test
  // that throws before its own cleanup would otherwise leak its stubs.
  // packages/core の vitest 設定は `unstubEnvs` を有効にしていないので、自前の後始末より前に
  // 例外を投げたテストがあると、vi.stubEnv() による環境変数の差し替えが他のテストへ漏れてしまう。
  vi.unstubAllEnvs();
  if (originalRuntimeDir === undefined) {
    delete process.env['XDG_RUNTIME_DIR'];
  } else {
    process.env['XDG_RUNTIME_DIR'] = originalRuntimeDir;
  }
});

// POSIX-only: the resolver builds paths with path.join and the
// expectations assume forward slashes; on Windows the whole feature is
// out of scope (see isLocalIpcPath), like the sibling socket suites.
// POSIX 専用: リゾルバは path.join でパスを組み立て、期待値はスラッシュ区切りを前提にしている。
// Windows ではこの機能全体が対象外（isLocalIpcPath 参照）で、兄弟のソケット系テストと同じ扱い。
describe.skipIf(isWindows)('resolvePeerSocketPath', () => {
  // 【補足】XDG_RUNTIME_DIR があれば、その下の固定名 'qwen-socks/<pid>.sock' が第一候補になる
  // （ユーザー専用の tmpfs なのでランダム名は不要）。
  it('prefers XDG_RUNTIME_DIR', () => {
    process.env['XDG_RUNTIME_DIR'] = '/run/user/1000';
    expect(resolvePeerSocketPath(4242)).toBe(
      '/run/user/1000/qwen-socks/4242.sock',
    );
  });

  it('falls back to an unpredictable per-session temp-dir path', () => {
    // A shared temp dir needs a random name: a fixed or uid-derived one
    // is a cross-user lockout or a pre-creatable DoS target.
    // 共有の一時ディレクトリではランダムな名前が必要。固定名や uid 由来の名前だと、別ユーザーが
    // 先に作って締め出したり（lockout）、事前に作成されて DoS の標的になったりする。
    // 【補足】そのため 2 回呼ぶと別のノンス（16 桁の 16 進数）になること（first !== second）も確認している。
    // replace(/\/+/g, '/') は os.tmpdir() の末尾スラッシュ等による '//' を正規化するため。
    const tmpPrefix = `${os.tmpdir()}/`.replace(/\/+/g, '/');
    const first = resolvePeerSocketPath(4242).replace(/\/+/g, '/');
    const second = resolvePeerSocketPath(4242).replace(/\/+/g, '/');
    for (const resolved of [first, second]) {
      expect(resolved.startsWith(tmpPrefix)).toBe(true);
      expect(resolved).toMatch(/\/qwen-socks-[0-9a-f]{16}\/4242\.sock$/);
    }
    expect(first).not.toBe(second);
  });

  // 【補足】XDG_RUNTIME_DIR も TMPDIR も長すぎて sun_path（MAX_SOCKET_PATH_BYTES = 103 バイト）に
  // 収まらない場合、最後の砦である短い /tmp/qwen-socks-<nonce>/ が選ばれることを検証する。
  // TMPDIR は try/finally で元の値に戻している。
  it('falls back to a short /tmp path when the preferred one cannot be bound', () => {
    process.env['XDG_RUNTIME_DIR'] = `/run/${'d'.repeat(120)}`;
    const originalTmpdir = process.env['TMPDIR'];
    process.env['TMPDIR'] = `/${'t'.repeat(110)}`;
    try {
      const resolved = resolvePeerSocketPath(4242);
      expect(resolved).toMatch(/^\/tmp\/qwen-socks-[0-9a-f]{16}\/4242\.sock$/);
      expect(Buffer.byteLength(resolved)).toBeLessThanOrEqual(
        MAX_SOCKET_PATH_BYTES,
      );
    } finally {
      if (originalTmpdir === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = originalTmpdir;
    }
  });

  it('keeps a path that is exactly at the limit', () => {
    // Build a runtime dir that lands the full path on the boundary.
    // フルパスがちょうど境界値（上限ぴったり）になるランタイムディレクトリを組み立てる。
    // 【補足】上限「以下」なら採用される（< ではなく <=）ことを確かめる境界値テスト。
    // '/' + 'd' × (dirLength - 1) で dirLength バイトになり、suffix と合わせて 103 バイトちょうど。
    const suffix = '/qwen-socks/4242.sock';
    const dirLength = MAX_SOCKET_PATH_BYTES - suffix.length;
    process.env['XDG_RUNTIME_DIR'] = '/' + 'd'.repeat(dirLength - 1);
    const resolved = resolvePeerSocketPath(4242);
    expect(Buffer.byteLength(resolved)).toBe(MAX_SOCKET_PATH_BYTES);
    expect(resolved.startsWith('/tmp/qwen-socks-')).toBe(false);
  });
});

// 【補足】isLocalIpcPath(): 他プロセスが書いたレジストリレコードの ipcPath を接続前に検証する
// セキュリティ上の入力チェック。相対パス・UNC 風パス・NUL 入り・空/非文字列を拒否することを確認する。
describe('isLocalIpcPath', () => {
  it.skipIf(isWindows)('accepts an absolute posix path', () => {
    expect(isLocalIpcPath('/run/user/1000/qwen-socks/1.sock')).toBe(true);
  });

  it('rejects relative paths', () => {
    expect(isLocalIpcPath('qwen-socks/1.sock')).toBe(false);
    expect(isLocalIpcPath('./1.sock')).toBe(false);
    expect(isLocalIpcPath('../../etc/1.sock')).toBe(false);
  });

  it('rejects UNC-looking paths that could dial another host', () => {
    expect(isLocalIpcPath('//server/pipe/qwen')).toBe(false);
  });

  // 【補足】NUL は JS の文字列チェックを通っても libc 内でパスを切り詰めるため、
  // '/tmp/a' として解釈されるような細工を防ぐ。
  it('rejects a path containing a NUL', () => {
    expect(isLocalIpcPath('/tmp/a\0/../../etc/passwd')).toBe(false);
  });

  // 【補足】`as unknown as string` は型チェックを回避して、実行時に不正な型（undefined/数値）を渡すための
  // 二段キャスト（Java の強制キャストに近いが、TypeScript では実行時の変換・検査は一切行われない）。
  it('rejects empty and non-string input', () => {
    expect(isLocalIpcPath('')).toBe(false);
    expect(isLocalIpcPath(undefined as unknown as string)).toBe(false);
    expect(isLocalIpcPath(42 as unknown as string)).toBe(false);
  });
});

// 【補足】resolvePeerSocketCandidates(): startPeerInbox() が順に試すバインド候補の一覧。
// 順序・重複除去・長さ上限による除外を検証する。
describe.skipIf(isWindows)('resolvePeerSocketCandidates', () => {
  it('lists the runtime directory first, then a nonce directory under tmpdir, then /tmp', () => {
    vi.stubEnv('XDG_RUNTIME_DIR', '/run/user/1000');
    vi.stubEnv('TMPDIR', '/var/tmp');
    try {
      const candidates = resolvePeerSocketCandidates(42);
      expect(candidates[0]).toBe('/run/user/1000/qwen-socks/42.sock');
      expect(candidates[1]).toMatch(
        /^\/var\/tmp\/qwen-socks-[0-9a-f]{16}\/42\.sock$/,
      );
      expect(candidates[2]).toMatch(
        /^\/tmp\/qwen-socks-[0-9a-f]{16}\/42\.sock$/,
      );
      // The same nonce for both fallbacks: one session, one directory name.
      // 2 つのフォールバックは同じノンスを使う: 1 セッションにつきディレクトリ名は 1 つ。
      expect(candidates[1]!.split('/')[3]).toBe(candidates[2]!.split('/')[2]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】120 文字の XDG_RUNTIME_DIR は sun_path に収まらないので候補から外され、
  // 残る候補はすべて 103 バイト以下であることを確認する。
  it('drops candidates that cannot fit in sun_path', () => {
    vi.stubEnv('XDG_RUNTIME_DIR', '/' + 'r'.repeat(120));
    vi.stubEnv('TMPDIR', undefined);
    try {
      const candidates = resolvePeerSocketCandidates(42);
      expect(candidates.some((c) => c.startsWith('/rrr'))).toBe(false);
      expect(candidates.every((c) => Buffer.byteLength(c) <= 103)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('deduplicates the /tmp fallback', () => {
    // TMPDIR is named, not unset: deleting it does not make os.tmpdir()
    // return /tmp, it only moves libuv on to TMP, then TEMP. A shell
    // exporting either (Nix and Guix shells, some container images) would
    // yield three distinct candidates and fail this assertion without any
    // change to the resolver. Construct the duplicate rather than hope
    // the environment supplies it.
    //
    // 日本語
    // TMPDIR は未設定にするのではなく明示的に指定する。削除しても os.tmpdir() が /tmp を返すように
    // なるわけではなく、libuv が次に TMP、その次に TEMP を見るようになるだけ。どちらかを export する
    // シェル（Nix や Guix のシェル、一部のコンテナイメージ）では、リゾルバに何の変更もなくても候補が
    // 3 つの別々の値になり、このアサーションが失敗してしまう。環境が重複を用意してくれることを
    // 期待するのではなく、重複を自分で作る。
    // 【補足】TMPDIR=/tmp なので候補 2 と 3 が同一になり、重複除去されて計 2 件になることを検証する。
    vi.stubEnv('XDG_RUNTIME_DIR', '/run/user/1000');
    vi.stubEnv('TMPDIR', '/tmp');
    try {
      const candidates = resolvePeerSocketCandidates(42);
      expect(candidates).toHaveLength(2);
      expect(new Set(candidates).size).toBe(candidates.length);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】XDG_RUNTIME_DIR なし・TMPDIR が長すぎる場合、tmpdir 候補は除外され
  // /tmp の候補 1 件だけが残ることを確認する。
  it('drops an over-long temp-dir candidate and keeps the short /tmp one', () => {
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    vi.stubEnv('TMPDIR', '/' + 't'.repeat(200));
    try {
      const candidates = resolvePeerSocketCandidates(42);
      expect(candidates).toHaveLength(1);
      expect(candidates.at(-1)).toMatch(/^\/tmp\/qwen-socks-/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
