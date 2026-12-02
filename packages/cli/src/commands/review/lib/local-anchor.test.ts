/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The pure halves of the local anchor. The cache is model-written prose-gated
// JSON, so `readLocalCache` is an untrusted-input boundary (malformed → null,
// never a throw and never a skip), and the byte slicer is pinned against the
// re-encode hazard: it must reproduce the exact bytes of the sections it keeps.
// ローカル基準点のうち外部状態に依存しない部分。
// キャッシュはモデルが文章での判定を経て書いた JSON なので、readLocalCache は信頼しない入力として扱う。
// 不正なら null で、例外にもスキップにもならない。
// バイト列を切り出す関数についても、再エンコードによる変質を防ぎ、残す節のバイトが完全に元どおりか確かめる。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  UNHASHABLE,
  changedSince,
  isPathProvablyAbsent,
  readLocalCache,
  stateIdOf,
} from './local-anchor.js';
import { sliceDiffByLines } from './diff-plan.js';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type PathLike,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Spy-mode interception so the Windows-shaped arms below can force the leaf
// lstat verdict; everything else delegates to the real implementation.
// スパイを使い、下の Windows と同じ形のケースだけ末端の lstat の結果を指定できるようにする。
// 他の呼び出しは実際の実装へ渡す。
vi.mock('node:fs', { spy: true });

const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');

describe('stateIdOf', () => {
  it('is order-independent over files and sensitive to every field', () => {
    const a = stateIdOf('head1', { 'a.ts': 'h1', 'b.ts': 'h2' });
    expect(stateIdOf('head1', { 'b.ts': 'h2', 'a.ts': 'h1' })).toBe(a);
    expect(stateIdOf('head2', { 'a.ts': 'h1', 'b.ts': 'h2' })).not.toBe(a);
    expect(stateIdOf('head1', { 'a.ts': 'hX', 'b.ts': 'h2' })).not.toBe(a);
    expect(stateIdOf(null, { 'a.ts': 'h1', 'b.ts': 'h2' })).not.toBe(a);
  });

  it('field separators prevent adjacency collisions', () => {
    expect(stateIdOf('h', { ab: 'c' })).not.toBe(stateIdOf('h', { a: 'bc' }));
  });
});

describe('changedSince', () => {
  it('reports modified, added, and removed paths — nothing else', () => {
    const changed = changedSince(
      { 'same.ts': 'h1', 'mod.ts': 'h2', 'gone.ts': 'h3' },
      { 'same.ts': 'h1', 'mod.ts': 'hX', 'new.ts': 'h4' },
    );
    expect(changed.sort()).toEqual(['gone.ts', 'mod.ts', 'new.ts']);
  });

  it('UNHASHABLE never compares equal — not even to itself', () => {
    // "Could not capture it twice" is not "unchanged": a submodule pointer,
    // a mangled filename, an unreadable file all re-enter scope every round.
    // 2回とも取得できなかったことは、未変更の証明にはならない。
    // サブモジュールへの参照、変形したファイル名、読み取れないファイルはすべて毎ラウンド対象へ戻す。
    expect(changedSince({ sub: UNHASHABLE }, { sub: UNHASHABLE })).toEqual([
      'sub',
    ]);
  });

  it('a legacy string identity still compares as an ordinary stable value', () => {
    // Older caches may carry values no current producer emits ('absent',
    // bare oids); they compare as opaque strings — equal is equal.
    // 古いキャッシュには現在の書き手が出さない absent や oid だけの値が入る場合がある。
    // 意味を解釈せず文字列として比べ、値が同じなら等しいとする。
    expect(
      changedSince({ 'del.ts': 'absent' }, { 'del.ts': 'absent' }),
    ).toEqual([]);
  });

  it('prototype-member names behave as ordinary keys in the comparison', () => {
    expect(changedSince({ toString: 'h1' }, { toString: 'h1' })).toEqual([]);
    expect(changedSince({ toString: 'h1' }, {})).toEqual(['toString']);
  });
});

describe('readLocalCache', () => {
  const write = (content: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'local-anchor-'));
    const p = join(dir, 'cache.json');
    writeFileSync(p, content);
    return p;
  };

  it('round-trips a valid cache, optional lastModelId included', () => {
    const cache = {
      v: 1,
      target: 'local',
      headSha: 'abc',
      files: { 'a.ts': 'h1' },
      stateId: 's1',
      lastModelId: 'm1',
      round: 2, // model-written extras must not fail validation（モデルが加えた追加の項目だけで検証を失敗させない。）
    };
    const p = write(JSON.stringify(cache));
    const parsed = readLocalCache(p)!;
    expect(parsed.files).toEqual({ 'a.ts': 'h1' });
    expect(parsed.lastModelId).toBe('m1');
    expect(parsed.headSha).toBe('abc');
    rmSync(join(p, '..'), { recursive: true, force: true });
  });

  it('null on every malformation — absent file, bad JSON, wrong shapes', () => {
    expect(readLocalCache('/no/such/file.json')).toBeNull();
    for (const bad of [
      'null', // JSON.parse succeeds; the object guard must still refuse（JSON.parse が成功しても、オブジェクトの検査では拒否する。）
      JSON.stringify({
        v: 1,
        target: 't',
        headSha: null,
        files: {},
        stateId: 5,
      }),
      JSON.stringify({
        v: 1,
        target: 't',
        headSha: null,
        files: 'x',
        stateId: 's',
      }),
      'not json',
      JSON.stringify({
        v: 2,
        target: 't',
        headSha: null,
        files: {},
        stateId: 's',
      }),
      JSON.stringify({ v: 1, headSha: null, files: {}, stateId: 's' }),
      JSON.stringify({
        v: 1,
        target: 't',
        headSha: 5,
        files: {},
        stateId: 's',
      }),
      JSON.stringify({
        v: 1,
        target: 't',
        headSha: null,
        files: { a: 5 },
        stateId: 's',
      }),
      JSON.stringify({
        v: 1,
        target: 't',
        headSha: null,
        files: null,
        stateId: 's',
      }),
      // typeof [] === 'object': an array-shaped map must refuse, not pass
      // with index-string keys.
      // 配列も typeof の結果は object。
      // 配列を添字の文字列をキーにしたマップとして通さずに拒否する。
      JSON.stringify({
        v: 1,
        target: 't',
        headSha: null,
        files: ['blob-a'],
        stateId: 's',
      }),
    ]) {
      const p = write(bad);
      expect(readLocalCache(p)).toBeNull();
      rmSync(join(p, '..'), { recursive: true, force: true });
    }
  });
});

describe('sliceDiffByLines', () => {
  it('keeps exact bytes of the kept ranges, in line order', () => {
    const diff = Buffer.from('l1\nl2\nl3\nl4\nl5\n', 'utf8');
    const out = sliceDiffByLines(diff, [
      { startLine: 4, endLine: 5 },
      { startLine: 1, endLine: 2 },
    ]);
    expect(out.toString('utf8')).toBe('l1\nl2\nl4\nl5\n');
  });

  it('does not re-encode: non-UTF-8 bytes survive verbatim', () => {
    // 0x80 alone is invalid UTF-8; a decode/re-encode would replace it.
    // 単独の 0x80 は不正な UTF-8 であり、デコードしてエンコードし直すと別のバイトになる。
    const diff = Buffer.concat([
      Buffer.from('keep '),
      Buffer.from([0x80, 0x81]),
      Buffer.from('\ndrop\n'),
    ]);
    const out = sliceDiffByLines(diff, [{ startLine: 1, endLine: 1 }]);
    expect([...out.subarray(5, 7)]).toEqual([0x80, 0x81]);
    expect(out.toString('latin1')).not.toContain('drop');
  });

  it('preserves lone \\r bytes — the CRLF-normalising idiom must never touch this path', () => {
    // All three text wrappers in lib/git.ts apply `.replace(/\\r\\n/g, '\\n')`;
    // a regression routing the slice through one of them rewrites every hunk
    // touching a CRLF file.
    // lib/git.ts のテキスト用ラッパー三つはすべて CRLF を LF に置換する。
    // 差分の切り出しをこの経路に変えると、CRLF ファイルに触れるすべてのハンクが書き換わる。
    const diff = Buffer.from('a\r\nb\nkeep\r\n', 'utf8');
    const out = sliceDiffByLines(diff, [{ startLine: 1, endLine: 3 }]);
    expect([...out]).toEqual([...diff]);
  });

  it('a range past the last line clamps to the buffer end', () => {
    const diff = Buffer.from('a\nb', 'utf8'); // no trailing newline（末尾に改行がない。）
    expect(
      sliceDiffByLines(diff, [{ startLine: 2, endLine: 9 }]).toString('utf8'),
    ).toBe('b');
  });
});

describe('isPathProvablyAbsent', () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'local-anchor-absent-'));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('treats ENOENT under an existing directory as genuine absence', () => {
    mkdirSync(join(repo, 'src'));
    expect(isPathProvablyAbsent(repo, join('src', 'missing.ts'))).toBe(true);
  });

  it('keeps an existing path present', () => {
    writeFileSync(join(repo, 'present.ts'), 'x\n');
    expect(isPathProvablyAbsent(repo, 'present.ts')).toBe(false);
  });

  it('refuses absence under a regular-file component — unmeasurable, not absent', () => {
    // POSIX raises ENOTDIR for the leaf; Windows raises ENOENT and the
    // ancestor walk finds the regular FILE as nearest existing ancestor.
    // Either way the answer is false (R19-2: only ENOENT-proven absence may
    // exempt a flagged path).
    // 末端の前に通常ファイルがある場合、POSIX では末端で ENOTDIR、Windows では ENOENT が発生し、祖先をたどると最寄りの実在する要素は通常ファイルになる。
    // どちらも結果は偽である。
    // R19-2 のとおり、ビット付きのパスを除外できるのは ENOENT によって不在を確認できた場合だけ。
    writeFileSync(join(repo, 'f'), 'a regular file, not a directory\n');
    expect(isPathProvablyAbsent(repo, join('f', 'missing.ts'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'a symlink-to-directory ancestor still proves absence',
    () => {
      mkdirSync(join(repo, 'target'));
      symlinkSync(join(repo, 'target'), join(repo, 'link'));
      expect(isPathProvablyAbsent(repo, join('link', 'missing.ts'))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a broken symlink ancestor is walked past, not mistaken for a file',
    () => {
      symlinkSync(join(repo, 'nowhere'), join(repo, 'broken'));
      expect(isPathProvablyAbsent(repo, join('broken', 'missing.ts'))).toBe(
        true,
      );
    },
  );

  // Platform-independent arms of the Windows-shaped walk. On POSIX a leaf
  // under a regular-file component raises ENOTDIR and exits BEFORE the
  // ancestor walk, so only a spied lstatSync can force the ENOENT leaf
  // shape Windows reports for that same path — the exact shape a future
  // "leaf ENOENT ⇒ absent" simplification would restore while every
  // real-fs test on every POSIX lane stays green (the R19-3 incident).
  // Windows の祖先探索に相当する分岐を、プラットフォームに依存せず確かめる。
  // POSIX では途中に通常ファイルがあると末端の ENOTDIR で祖先探索の前に抜ける。
  // 同じパスで Windows が返す ENOENT を作るには lstatSync のスパイが必要である。
  // 将来「末端が ENOENT なら不在」と簡略化されても、POSIX 上の実ファイルテストはすべて通り得る。
  // これが R19-3 で起きたこと。
  const errno = (code: string) => Object.assign(new Error(code), { code });

  const withLeafErrno = (leaf: string, code: string, run: () => void) => {
    vi.mocked(lstatSync).mockImplementation(((p: PathLike) => {
      if (p === leaf) throw errno(code);
      return realFs.lstatSync(p);
    }) as unknown as typeof lstatSync);
    try {
      run();
    } finally {
      vi.mocked(lstatSync).mockRestore();
    }
  };

  it('Windows shape: an ENOENT leaf below a regular-file ancestor stays unmeasurable', () => {
    writeFileSync(join(repo, 'f'), 'a regular file, not a directory\n');
    const leaf = join(repo, 'f', 'missing.ts');
    withLeafErrno(leaf, 'ENOENT', () => {
      expect(isPathProvablyAbsent(repo, join('f', 'missing.ts'))).toBe(false);
    });
  });

  it('Windows shape: an ENOENT leaf below a directory ancestor is genuine absence', () => {
    mkdirSync(join(repo, 'src'));
    const leaf = join(repo, 'src', 'missing.ts');
    withLeafErrno(leaf, 'ENOENT', () => {
      expect(isPathProvablyAbsent(repo, join('src', 'missing.ts'))).toBe(true);
    });
  });

  it('a non-ENOENT leaf error is never absence', () => {
    writeFileSync(join(repo, 'locked.ts'), 'x\n');
    const leaf = join(repo, 'locked.ts');
    withLeafErrno(leaf, 'EACCES', () => {
      expect(isPathProvablyAbsent(repo, 'locked.ts')).toBe(false);
    });
  });

  // R1-6: one enumeration shares its ancestor probes.
  // R1-6。
  // 一度の列挙では、祖先を調べた結果を共有する。
  it('probes a shared missing ancestor chain once, not once per path', () => {
    // The whole `a/` subtree is unmaterialized, as out-of-cone paths are in
    // a sparse checkout: without the shared memo, every path re-walks the
    // same missing chain all the way to the repo root.
    // スパースチェックアウトの範囲外と同様、a/ の下はすべてディスクに展開されていない。
    // メモを共有しないと、各パスについて同じ存在しない祖先をリポジトリルートまでたどり直すことになる。
    const memo = new Map<string, boolean>();
    vi.mocked(statSync).mockClear();
    expect(isPathProvablyAbsent(repo, join('a', 'b', 'x.ts'), memo)).toBe(true);
    expect(isPathProvablyAbsent(repo, join('a', 'b', 'y.ts'), memo)).toBe(true);
    expect(isPathProvablyAbsent(repo, join('a', 'c', 'z.ts'), memo)).toBe(true);
    // The first path probes a/b, a, then the existing repo root; the second
    // hits the memoized a/b at once; the third probes only a/c before the
    // memoized a. Without the memo this is 9 ancestor probes (3 per path).
    // 最初のパスは a/b、a、実在するリポジトリルートを調べる。
    // 次はすぐ a/b の記録を使い、三つ目は a/c だけを調べて a の記録に達する。
    // メモがなければ各パス3回、計9回の祖先照会になる。
    expect(vi.mocked(statSync).mock.calls).toHaveLength(4);
    // The memo stores only ancestor-walk verdicts — never the leaf lstat.
    // メモするのは祖先探索の結果だけで、末端の lstat は保存しない。
    expect(memo.has(join(repo, 'a', 'b', 'x.ts'))).toBe(false);
  });

  it('a non-ENOENT ancestor probe stays unmeasurable, even through the memo', () => {
    mkdirSync(join(repo, 'src'));
    const locked = join(repo, 'src');
    vi.mocked(statSync).mockImplementation(((p: PathLike) => {
      if (p === locked) throw errno('EACCES');
      return realFs.statSync(p);
    }) as unknown as typeof statSync);
    try {
      const memo = new Map<string, boolean>();
      expect(isPathProvablyAbsent(repo, join('src', 'x.ts'), memo)).toBe(false);
      // The memoized verdict for the EACCES ancestor IS the refusal: a
      // sibling path sharing the chain answers the same without re-probing.
      // EACCES になった祖先の判定は拒否としてメモする。
      // 同じ祖先を持つ他のパスは再照会せず同じ結果を得る。
      expect(memo.get(locked)).toBe(false);
      vi.mocked(statSync).mockClear();
      expect(isPathProvablyAbsent(repo, join('src', 'y.ts'), memo)).toBe(false);
      expect(vi.mocked(statSync).mock.calls).toHaveLength(0);
    } finally {
      vi.mocked(statSync).mockRestore();
    }
  });
});
