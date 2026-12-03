/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FileReadCache（fileReadCache.ts）の単体テスト。
// FileReadCache はセッション中に「モデルがどのファイルを Read / 書き込みしたか」と、その時点の
// (mtime, size) を覚えておくメモリ上のキャッシュ。用途は 2 つ:
//   1. Edit / WriteFile が「モデルが実際に見たファイルを編集しているか」を確認する（read-before-write）
//   2. 未変更ファイルの再 Read を `file_unchanged` プレースホルダーで省略し、トークンを節約する（高速経路）
// エントリーのキーはパスではなく `${dev}:${ino}`（inode）。ハードリンクやシンボリックリンクも同一ファイルとして扱う。
// check() の結果: fresh（記録時と一致）/ stale（mtime か size が変化）/ unknown（未記録）/
// unverifiable（ino が 0 などで同一性を確認できない）。
// キャッシュ自体はファイルシステムに触れないので、大半のテストは偽の Stats（makeStats）で動かせる。
// 主な利用者: packages/core/src/tools/read-file.ts、edit.ts、write-file.ts、priorReadEnforcement.ts。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stats } from 'node:fs';
import {
  FileReadCache,
  type FileReadEntry,
  type FileReadRecordOpts,
} from './fileReadCache.js';

/**
 * Build a Stats-shaped object with the fields the cache actually reads.
 * Avoids hitting the filesystem in the bulk of unit tests.
 *
 * 日本語
 * キャッシュが実際に読むフィールドだけを持つ Stats 形のオブジェクトを作る。
 * 大半の単体テストでファイルシステムにアクセスしないで済むようにする。
 */
function makeStats(overrides: Partial<Stats> = {}): Stats {
  const base = {
    dev: 1,
    ino: 100,
    mtimeMs: 1_000_000,
    size: 42,
  };
  return { ...base, ...overrides } as Stats;
}

/** Fake timers pinned to a fixed instant for the enclosing describe. （外側の describe の間、固定の時刻に固定した偽タイマー） */
// 【補足】vi.useFakeTimers() で Date.now() を固定値にし、lastReadAt / lastWriteAt の比較を決定的にする。
function useFixedClock() {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-29T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

describe('FileReadCache', () => {
  let cache: FileReadCache;
  beforeEach(() => {
    cache = new FileReadCache();
  });
  // 【補足】以下はテスト共通のヘルパー。read は既定で「全体（full）かつキャッシュ可能（テキスト）」な読み込みとして記録する。
  const read = (
    absPath: string,
    stats: Stats,
    opts: FileReadRecordOpts = { full: true, cacheable: true },
  ) => cache.recordRead(absPath, stats, opts);
  // Full reads of `/x/<prefix>-<i>.ts` at ino i for i in [from, to]. （`/x/<prefix>-<i>.ts` を ino i として、i が [from, to] の範囲で全体読み込みする）
  const readRange = (prefix: string, from: number, to: number) => {
    for (let i = from; i <= to; i++) {
      read(`/x/${prefix}-${i}.ts`, makeStats({ ino: i }));
    }
  };
  // Asserts `stats` checks as `state` and returns the attached entry. （`stats` を check した結果が `state` であることを検証し、付いているエントリーを返す）
  function entryWhen(state: 'fresh' | 'stale', stats: Stats): FileReadEntry {
    const result = cache.check(stats);
    expect(result.state).toBe(state);
    return (result as { entry: FileReadEntry }).entry;
  }
  const fresh = (stats: Stats) => entryWhen('fresh', stats);

  // 【補足】dropEntries()（メモリ逼迫時の削除）はエントリーを消すだけで世代番号を進めない。clear()（履歴の
  // 書き換え時）は世代番号も進め、進行中の非同期読み込みが古い結果を記録しないようにする。両者の違いの確認。
  it('drops local entries without advancing history invalidation generation', () => {
    const stats = makeStats();
    read('/file', stats);
    const generation = cache.getClearGeneration();
    cache.dropEntries();
    expect(cache.check(stats).state).toBe('unknown');
    expect(cache.getClearGeneration()).toBe(generation);
    cache.clear();
    expect(cache.getClearGeneration()).toBe(generation + 1);
  });

  // 【補足】readBaselineNeedsRefresh（復旧された Edit が、モデルがまだ読んでいない外部変更を含めて書いた状態）の検証。
  // このフラグは、inode が置き換わる書き込みや通常の書き込みを経ても残り、非キャッシュ対象（非テキスト）の読み込みでは
  // 解除されず、テキストの読み込み（部分読み込みでも可）でようやく解除されること。
  it('keeps recovered-write baseline state across inode replacement until a text Read', () => {
    const original = makeStats();
    read('/x/file', original);
    const replaced = makeStats({ ino: 101, mtimeMs: 2_000_000 });
    cache.recordWrite('/x/file', replaced, { readBaselineNeedsRefresh: true });
    expect(fresh(replaced).readBaselineNeedsRefresh).toBe(true);
    expect(fresh(replaced).readResidentInHistory).toBe(false);
    expect(fresh(replaced).lastReadWasFull).toBe(false);
    cache.recordWrite('/x/file', replaced);
    expect(fresh(replaced).readBaselineNeedsRefresh).toBe(true);
    read('/x/file', replaced, { full: false, cacheable: false });
    expect(fresh(replaced).readBaselineNeedsRefresh).toBe(true);
    read('/x/file', replaced, { full: false, cacheable: true });
    expect(fresh(replaced).readBaselineNeedsRefresh).toBe(false);
    expect(fresh(replaced).lastReadWasFull).toBe(false);
    expect(fresh(replaced).readResidentInHistory).toBe(false);
    read('/x/file', replaced);
    expect(fresh(replaced).lastReadWasFull).toBe(true);
    expect(fresh(replaced).readResidentInHistory).toBe(true);
  });

  // 【補足】inode キーの作り方と、同一性を検証できない ino 0（FAT/exFAT や一部の SMB で発生）の扱い。
  describe('inodeKey', () => {
    it('combines dev and ino into a stable string', () => {
      expect(FileReadCache.inodeKey(makeStats({ dev: 7, ino: 99 }))).toBe(
        '7:99',
      );
    });

    it('treats different (dev, ino) as different keys', () => {
      const a = FileReadCache.inodeKey(makeStats({ dev: 1, ino: 2 }));
      const b = FileReadCache.inodeKey(makeStats({ dev: 2, ino: 1 }));
      expect(a).not.toBe(b);
    });

    it('treats ino 0 as unverifiable identity', () => {
      expect(FileReadCache.hasVerifiableIdentity(makeStats({ ino: 0 }))).toBe(
        false,
      );
      expect(FileReadCache.hasVerifiableIdentity(makeStats({ ino: 1 }))).toBe(
        true,
      );
    });

    it('treats a bigint ino 0 as unverifiable identity', () => {
      // `stat(..., { bigint: true })` is used elsewhere in the repo, and
      // `0n !== 0` is true, so the check must not be a raw `!==`.
      // `stat(..., { bigint: true })` はリポジトリ内の他の場所で使われており、`0n !== 0` は true になるので、
      // 判定を単純な `!==` にしてはならない。
      // 【補足】0n は BigInt リテラル。number の 0 とは厳密等価にならない（Java の Long と int の比較とは異なる）。
      const bigintStats = makeStats({
        ino: 0n as unknown as number,
      });
      expect(FileReadCache.hasVerifiableIdentity(bigintStats)).toBe(false);
    });
  });

  // 【補足】check() の 4 状態（unknown / fresh / stale / unverifiable）の判定条件。
  describe('check', () => {
    it('returns unknown for a never-seen file', () => {
      expect(cache.check(makeStats()).state).toBe('unknown');
    });

    it('returns fresh after a recordRead with matching stats', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats);
      expect(cache.check(stats).state).toBe('fresh');
    });

    it('returns stale when mtime differs', () => {
      read('/x/foo.ts', makeStats({ mtimeMs: 1000 }));
      expect(cache.check(makeStats({ mtimeMs: 2000 })).state).toBe('stale');
    });

    it('returns stale when size differs', () => {
      read('/x/foo.ts', makeStats({ size: 100 }));
      expect(cache.check(makeStats({ size: 200 })).state).toBe('stale');
    });

    it('returns unknown — not stale — when only the inode differs', () => {
      // rm + recreate: same path, brand-new inode. The cache is keyed by
      // inode, so the new file is a stranger; Edit / WriteFile callers treat
      // this as "must read first", safer than "stale" (which implies "you
      // knew an earlier version of this exact file").
      //
      // 日本語
      // rm して作り直し: 同じパスで、まったく新しい inode。キャッシュは inode をキーにしているので、新しいファイルは
      // 見知らぬもの。Edit / WriteFile の呼び出し側はこれを「先に読む必要がある」として扱う。これは「stale」
      // （「まさにこのファイルの以前の版を知っていた」ことを含意する）より安全。
      read('/x/foo.ts', makeStats({ ino: 100 }));
      expect(cache.check(makeStats({ ino: 200 })).state).toBe('unknown');
    });

    it('returns unverifiable for ino 0 even after a read was recorded', () => {
      const stats = makeStats({ dev: 7, ino: 0 });
      const entry = read('/x/foo.ts', stats);

      expect(entry.inodeKey).toBe('7:0');
      expect(cache.size()).toBe(0);
      expect(cache.check(stats).state).toBe('unverifiable');
    });

    it('attaches the entry on fresh and stale results', () => {
      read('/x/foo.ts', makeStats());
      expect(fresh(makeStats()).realPath).toBe('/x/foo.ts');
      expect(entryWhen('stale', makeStats({ size: 999 })).realPath).toBe(
        '/x/foo.ts',
      );
    });
  });

  // 【補足】recordRead の検証。特に lastReadWasFull（全体を読んだか）と lastReadCacheable（テキストとして読んだか）が
  // 「一度 true になったら、同じ内容の間は部分読み込みで false に戻さない（sticky-on-true）」こと、
  // ただし内容が変わっていたらリセットすることが重要。
  describe('recordRead', () => {
    useFixedClock();

    it('sets lastReadAt to the current time', () => {
      expect(read('/x/foo.ts', makeStats()).lastReadAt).toBe(Date.now());
    });

    it('does not let ino 0 reads collide across paths', () => {
      const first = makeStats({ dev: 9, ino: 0, size: 10 });
      const second = makeStats({ dev: 9, ino: 0, size: 20 });

      read('/x/a.ts', first);
      read('/x/b.ts', second);

      expect(cache.size()).toBe(0);
      expect(cache.check(first).state).toBe('unverifiable');
      expect(cache.check(second).state).toBe('unverifiable');
    });

    // 【補足】ino 0 の読み込みでも呼び出し側にはエントリーオブジェクトが返るが、キャッシュ本体には登録されない
    // （返されたオブジェクトを書き換えてもキャッシュに影響しない）こと。
    it('returns a detached entry for an ino 0 read', () => {
      const stats = makeStats({ dev: 9, ino: 0 });
      read('/x/a.ts', stats).readResidentInHistory = true;

      expect(cache.size()).toBe(0);
      expect(cache.check(stats).state).toBe('unverifiable');
    });

    it('preserves full vs ranged read distinction', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats, { full: false, cacheable: true });
      expect(fresh(stats).lastReadWasFull).toBe(false);
    });

    it('preserves earlier lastReadWasFull on a subsequent partial read (sticky-on-true)', () => {
      // Prior-read enforcement asks "has the model seen these bytes (or
      // fully authored them)?"; after a full read, an offset/limit read must
      // not revoke the right to mutate. Pre-fix this caused the
      // `WriteFile(create) → ReadFile(offset/limit) → Edit` regression
      // flagged by the maintainer review.
      //
      // 日本語
      // 事前読み込みの強制（prior-read enforcement）が問うのは「モデルはこのバイトを見たか（または全部自分で書いたか）」。
      // 全体を読んだ後の offset/limit 読み込みが、変更する権利を取り消してはならない。修正前はこれが原因で、
      // メンテナーのレビューで指摘された `WriteFile(create) → ReadFile(offset/limit) → Edit` の退行が起きていた。
      const stats = makeStats();
      read('/x/foo.ts', stats);
      read('/x/foo.ts', stats, { full: false, cacheable: true });
      expect(fresh(stats).lastReadWasFull).toBe(true);
    });

    it('does NOT preserve lastReadWasFull when a drifted (mutated) fingerprint arrives', () => {
      // Maintainer-review regression: T0 full read at fingerprint X → T1
      // external write advances on-disk to Y → T2 partial read at Y.
      // Sticky-on-true kept lastReadWasFull=true from T0 though it described
      // different bytes, so a follow-up Edit ran against bytes the model had
      // only seen the first 10 lines of.
      //
      // 日本語
      // メンテナーのレビューで見つかった退行: T0 に指紋 X で全体読み込み → T1 に外部の書き込みでディスク上が Y に進む →
      // T2 に Y で部分読み込み。sticky-on-true が、別のバイトを表していたにもかかわらず T0 の lastReadWasFull=true を
      // 保持したため、後続の Edit が、モデルが先頭 10 行しか見ていないバイトに対して実行されてしまった。
      read('/x/foo.ts', makeStats({ mtimeMs: 1000, size: 100 }));
      // Drift: external write advances mtime+size. （ずれ: 外部の書き込みで mtime と size が進む）
      read('/x/foo.ts', makeStats({ mtimeMs: 2000, size: 200 }), {
        full: false,
        cacheable: true,
      });
      // Reset to this read's actual shape, not sticky-on-true from the
      // prior full read of different bytes.
      // 別のバイトに対する以前の全体読み込みから sticky-on-true を引き継がず、今回の読み込みの実際の形にリセットする。
      expect(
        fresh(makeStats({ mtimeMs: 2000, size: 200 })).lastReadWasFull,
      ).toBe(false);
    });

    it('preserves earlier lastReadCacheable on a subsequent non-cacheable read', () => {
      // Symmetric to lastReadWasFull: a model that read a file as text and
      // later as a structured payload (image, PDF, etc.; uncommon for one
      // inode) keeps the right to edit the bytes it saw as text.
      // lastReadWasFull と対称: テキストとして読んだ後で構造化ペイロード（画像、PDF など。1 つの inode では珍しい）と
      // して読んだモデルは、テキストとして見たバイトを編集する権利を保持する。
      const stats = makeStats();
      read('/x/foo.ts', stats);
      read('/x/foo.ts', stats, { full: true, cacheable: false });
      expect(fresh(stats).lastReadCacheable).toBe(true);
    });

    it('does not set lastWriteAt', () => {
      expect(read('/x/foo.ts', makeStats()).lastWriteAt).toBeUndefined();
    });

    // 【補足】画像・PDF・ノートブックのような非テキストの読み込みは cacheable=false として記録する
    // （同じ内容を再 Read されてもプレースホルダーで省略できないため）。
    it('records cacheable=false for non-text reads (image / pdf / notebook)', () => {
      const stats = makeStats();
      read('/x/img.png', stats, { full: true, cacheable: false });
      expect(fresh(stats).lastReadCacheable).toBe(false);
    });

    it('flips cacheable to true on a subsequent text read of the same inode', () => {
      // Pathological-but-possible: first read as PDF base64, then rewritten
      // to plain text and re-Read (stale → fresh via a new recordRead). The
      // cacheable flag must track the most recent Read.
      //
      // 日本語
      // 異常だがありうるケース: 最初は PDF の base64 として読み、その後プレーンテキストに書き換えられて再 Read された
      // （新しい recordRead で stale → fresh）。cacheable フラグは直近の Read を追従しなければならない。
      const stats = makeStats();
      read('/x/file', stats, { full: true, cacheable: false });
      read('/x/file', stats);
      expect(fresh(stats).lastReadCacheable).toBe(true);
    });

    it('updates realPath when the same inode is recorded under a different path', () => {
      // e.g. the file was first read via a symlink, then via its real path. （例: 最初はシンボリックリンク経由で読み、次に実パスで読んだ）
      const stats = makeStats();
      read('/x/symlink.ts', stats);
      read('/x/real.ts', stats);
      expect(fresh(stats).realPath).toBe('/x/real.ts');
    });
  });

  // 【補足】recordWrite の検証。モデル自身が書いた内容は「全部見た」とみなし、読み込みメタデータ
  // （lastReadAt / lastReadWasFull / lastReadCacheable）も書き込み時点で更新する。
  // これにより「作成 → 編集 → 編集」のような連続した編集が、事前読み込みチェックで拒否されない。
  describe('recordWrite', () => {
    useFixedClock();

    it('sets lastWriteAt to the current time', () => {
      const entry = cache.recordWrite('/x/foo.ts', makeStats());
      expect(entry.lastWriteAt).toBe(Date.now());
    });

    it('does not cache writes with ino 0', () => {
      const stats = makeStats({ dev: 7, ino: 0 });

      const entry = cache.recordWrite('/x/foo.ts', stats);

      expect(entry.lastWriteAt).toBe(Date.now());
      expect(cache.size()).toBe(0);
      expect(cache.check(stats).state).toBe('unverifiable');
    });

    it('seeds read metadata when recording a write on a brand-new entry', () => {
      // The model authored the bytes it just wrote, which counts as having
      // seen the full text for the *next* Edit's prior-read check. Without
      // this, a create→edit→edit chain would reject the second edit because
      // lastReadWasFull / lastReadCacheable were unset on the new entry.
      //
      // 日本語
      // モデルは今書いたバイトを自分で作ったので、*次の* Edit の事前読み込みチェックにおいては全文を見たものとみなせる。
      // これが無いと、作成 → 編集 → 編集の連鎖で、新しいエントリーの lastReadWasFull / lastReadCacheable が未設定のため
      // 2 回目の編集が拒否されてしまう。
      const entry = cache.recordWrite('/x/foo.ts', makeStats());
      expect(entry.lastReadAt).toBeDefined();
      expect(entry.lastReadAt).toBe(entry.lastWriteAt);
      expect(entry.lastReadWasFull).toBe(true);
      expect(entry.lastReadCacheable).toBe(true);
    });

    it('refreshes mtime+size so a follow-up Edit sees fresh', () => {
      // Regression guard: without the refresh, the second Edit in a chain
      // sees the post-write mtime as "stale" against the pre-write
      // fingerprint and rejects its own caller's previous edit.
      //
      // 日本語
      // 退行防止: 更新しないと、連鎖の 2 回目の Edit が、書き込み後の mtime を書き込み前の指紋と比べて「stale」と判定し、
      // 自分の呼び出し元による直前の編集を拒否してしまう。
      read('/x/foo.ts', makeStats({ mtimeMs: 1000, size: 10 }));
      cache.recordWrite('/x/foo.ts', makeStats({ mtimeMs: 2000, size: 20 }));
      expect(cache.check(makeStats({ mtimeMs: 2000, size: 20 })).state).toBe(
        'fresh',
      );
    });

    it('refreshes lastReadAt to match the write — the author saw all bytes', () => {
      // recordWrite always re-stamps the read metadata: the model authored
      // the bytes, so it has seen the full current content regardless of any
      // earlier partial / ranged / non-cacheable read.
      //
      // 日本語
      // recordWrite は常に読み込みメタデータを付け直す: モデルがそのバイトを書いたので、それ以前の部分読み込み /
      // 範囲読み込み / 非キャッシュ読み込みに関係なく、現在の内容全体を見ている。
      read('/x/foo.ts', makeStats());
      const readTime = Date.now();
      vi.advanceTimersByTime(5_000);
      const entry = cache.recordWrite(
        '/x/foo.ts',
        makeStats({ mtimeMs: 9999 }),
      );
      expect(entry.lastWriteAt).toBeGreaterThan(readTime);
      expect(entry.lastReadAt).toBe(entry.lastWriteAt);
    });

    it('upgrades lastReadWasFull / lastReadCacheable after a full write', () => {
      // Reviewer-flagged gap: ReadFile(limit=10) → WriteFile(full) → Edit.
      // Pre-fix the partial read's lastReadWasFull=false survived the write
      // and the Edit was rejected with EDIT_REQUIRES_PRIOR_READ.
      //
      // 日本語
      // レビューで指摘された抜け: ReadFile(limit=10) → WriteFile(全体) → Edit。修正前は部分読み込みの
      // lastReadWasFull=false が書き込み後も残り、Edit が EDIT_REQUIRES_PRIOR_READ で拒否されていた。
      const stats = makeStats();
      read('/x/foo.ts', stats, { full: false, cacheable: true });
      expect(fresh(stats).lastReadWasFull).toBe(false);
      cache.recordWrite('/x/foo.ts', makeStats({ mtimeMs: 2000 }));
      const afterWrite = fresh(makeStats({ mtimeMs: 2000 }));
      expect(afterWrite.lastReadWasFull).toBe(true);
      expect(afterWrite.lastReadCacheable).toBe(true);
    });

    // 【補足】ノートブック（.ipynb）のような構造化された書き込みは、全体を書いたが非キャッシュ（cacheable: false）として記録できる。
    it('can record structured writes as non-cacheable', () => {
      const entry = cache.recordWrite('/x/notebook.ipynb', makeStats(), {
        cacheable: false,
      });

      expect(entry.lastReadWasFull).toBe(true);
      expect(entry.lastReadCacheable).toBe(false);
      expect(entry.lastReadAt).toBe(entry.lastWriteAt);
    });
  });

  // 【補足】lastReadAt と lastWriteAt の大小関係で「最後の操作が読み込みか書き込みか」を判定できることの確認。
  describe('read-then-write-then-read ordering', () => {
    useFixedClock();

    it('records lastWriteAt === lastReadAt after Read → Write', () => {
      // recordWrite refreshes the read metadata to the write time (the model
      // authored the bytes). ReadFile's file_unchanged fast-path therefore
      // checks `lastReadAt > lastWriteAt` strictly: equal timestamps mean
      // "the last operation was a write", so a follow-up Read re-emits the
      // bytes rather than serving a placeholder.
      //
      // 日本語
      // recordWrite は読み込みメタデータを書き込み時刻に更新する（モデルがバイトを書いたので）。そのため ReadFile の
      // file_unchanged 高速経路は `lastReadAt > lastWriteAt` を厳密に判定する: 時刻が等しいのは「最後の操作が書き込み」
      // という意味なので、後続の Read はプレースホルダーを返さずにバイトを再出力する。
      // 【補足】書き込んだ内容はツール結果として履歴に全文が載らないことがあるため、書き込み直後の Read では本文を返す必要がある。
      read('/x/foo.ts', makeStats({ mtimeMs: 1000 }));
      vi.advanceTimersByTime(1);
      cache.recordWrite('/x/foo.ts', makeStats({ mtimeMs: 2000 }));
      const { lastReadAt, lastWriteAt } = fresh(makeStats({ mtimeMs: 2000 }));
      expect(lastReadAt).toBeDefined();
      expect(lastWriteAt).toBeDefined();
      expect(lastReadAt).toBe(lastWriteAt);
    });

    it('records lastReadAt > lastWriteAt after Read → Write → Read', () => {
      read('/x/foo.ts', makeStats({ mtimeMs: 1000 }));
      vi.advanceTimersByTime(1);
      cache.recordWrite('/x/foo.ts', makeStats({ mtimeMs: 2000 }));
      vi.advanceTimersByTime(1);
      read('/x/foo.ts', makeStats({ mtimeMs: 2000 }));
      const { lastReadAt, lastWriteAt } = fresh(makeStats({ mtimeMs: 2000 }));
      expect(lastReadAt!).toBeGreaterThan(lastWriteAt!);
    });
  });

  // 【補足】別ファイル（別 inode、または同じ ino でも別 dev）が互いに干渉しないこと。
  describe('isolation between files', () => {
    it('keeps unrelated entries independent', () => {
      const a = makeStats({ ino: 1 });
      const b = makeStats({ ino: 2 });
      read('/x/a.ts', a);
      expect(cache.check(b).state).toBe('unknown');
      read('/x/b.ts', b);
      expect(cache.check(a).state).toBe('fresh');
      expect(cache.check(b).state).toBe('fresh');
    });

    it('treats same ino across different devs as separate files', () => {
      read('/x/a', makeStats({ dev: 1, ino: 5 }));
      expect(cache.check(makeStats({ dev: 2, ino: 5 })).state).toBe('unknown');
    });
  });

  // 【補足】個別削除（invalidate）・全削除（clear）・件数（size）の基本動作。
  describe('invalidate / clear / size', () => {
    it('size reflects the count of tracked entries', () => {
      expect(cache.size()).toBe(0);
      read('/x/a', makeStats({ ino: 1 }));
      read('/x/b', makeStats({ ino: 2 }));
      expect(cache.size()).toBe(2);
    });

    it('invalidate removes the entry for the given Stats', () => {
      const stats = makeStats();
      read('/x/a', stats);
      cache.invalidate(stats);
      expect(cache.check(stats).state).toBe('unknown');
      expect(cache.size()).toBe(0);
    });

    it('invalidate is a no-op for entries that were never recorded', () => {
      expect(() => cache.invalidate(makeStats())).not.toThrow();
      expect(cache.size()).toBe(0);
    });

    it('clear drops every entry', () => {
      read('/x/a', makeStats({ ino: 1 }));
      read('/x/b', makeStats({ ino: 2 }));
      cache.clear();
      expect(cache.size()).toBe(0);
      expect(cache.check(makeStats({ ino: 1 })).state).toBe('unknown');
    });
  });

  describe('with real filesystem stats', () => {
    // One end-to-end check that dev+ino keying works against
    // node:fs.statSync: the rest of the suite uses synthetic Stats, so this
    // guards against relying on a field real platforms don't populate.
    //
    // 日本語
    // dev+ino のキーが node:fs.statSync に対して機能することを確かめる、唯一のエンドツーエンドの確認。
    // スイートの他の部分は合成した Stats を使うので、実際のプラットフォームが値を入れないフィールドに
    // 依存してしまうことを防ぐ。
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-'));
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('treats two paths sharing one inode (hardlink) as the same entry', () => {
      const original = path.join(tmpDir, 'original.txt');
      const link = path.join(tmpDir, 'link.txt');
      fs.writeFileSync(original, 'hello');
      fs.linkSync(original, link);

      read(original, fs.statSync(original));
      // Same inode reached via a different path — must hit the same entry. （別のパスから到達した同じ inode ― 同じエントリーに当たらなければならない）
      expect(cache.check(fs.statSync(link)).state).toBe('fresh');
    });

    it('detects external modification as stale', () => {
      const file = path.join(tmpDir, 'mut.txt');
      fs.writeFileSync(file, 'one');
      read(file, fs.statSync(file));

      // Bump mtime explicitly; on some filesystems a same-second rewrite
      // would not change mtime, which would mask the test.
      // mtime を明示的に進める。一部のファイルシステムでは同じ秒内の書き直しで mtime が変わらず、テストが成り立たなくなる。
      const future = new Date(Date.now() + 60_000);
      fs.writeFileSync(file, 'one-plus-more');
      fs.utimesSync(file, future, future);

      expect(cache.check(fs.statSync(file)).state).toBe('stale');
    });
  });

  // 【補足】offset/limit 付きの範囲読み込みの記録（lastReadRange）と、それが履歴に残っているか（lastReadRangeResident）の検証。
  // 同じ範囲を未変更ファイルに対して再 Read したとき、プレースホルダーで省略するために使う。
  // 引数なしの読み込みや非テキストの読み込みでは範囲を記録しない。
  describe('lastReadRange / ranged fast-path view', () => {
    const range = { offset: 5, limit: 3 };

    it('records the request range for a satisfied ranged read', () => {
      const entry = read('/x/foo.ts', makeStats(), {
        full: false,
        cacheable: true,
        range,
      });
      expect(entry.lastReadRange).toEqual(range);
      expect(entry.lastReadRangeResident).toBe(true);
    });

    it('records no view for a no-args read', () => {
      const entry = read('/x/foo.ts', makeStats());
      expect(entry.lastReadRange).toBeUndefined();
      expect(entry.lastReadRangeResident).toBe(false);
    });

    it('records no view for non-text reads', () => {
      const entry = read('/x/foo.png', makeStats(), {
        full: false,
        cacheable: false,
        range,
      });
      expect(entry.lastReadRange).toBeUndefined();
      expect(entry.lastReadRangeResident).toBe(false);
    });

    it('lets the most recent read overwrite the view', () => {
      read('/x/foo.ts', makeStats(), { full: false, cacheable: true, range });
      const entry = read('/x/foo.ts', makeStats());
      expect(entry.lastReadRange).toBeUndefined();
      expect(entry.lastReadRangeResident).toBe(false);
    });

    it('markReadEvictedFromHistory disarms the ranged view too', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats, { full: false, cacheable: true, range });
      expect(cache.markReadEvictedFromHistory(stats)).toBe(true);
      expect(fresh(stats).lastReadRangeResident).toBe(false);
    });

    it('markAllReadsEvictedFromHistory disarms the ranged view too', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats, { full: false, cacheable: true, range });
      cache.markAllReadsEvictedFromHistory();
      expect(fresh(stats).lastReadRangeResident).toBe(false);
    });
  });

  // 【補足】issue #4239 関連: マイクロコンパクション（アイドル時に古いツール結果を履歴から消す処理）で
  // 読み込み結果が消えたとき、高速経路（プレースホルダー）だけを無効化し、Edit 等に必要な
  // 「読んだことがある」という権利は残すこと。以前は権利ごと消していたため、編集が誤ってブロックされていた。
  describe('readResidentInHistory / markReadEvictedFromHistory (issue #4239)', () => {
    it('a fresh recordRead is resident in history', () => {
      expect(read('/x/foo.ts', makeStats()).readResidentInHistory).toBe(true);
    });

    it('a fresh recordWrite is resident in history', () => {
      const entry = cache.recordWrite('/x/foo.ts', makeStats());
      expect(entry.readResidentInHistory).toBe(true);
    });

    it('markReadEvictedFromHistory disarms only the fast-path, preserving read-before-write state', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats);

      expect(cache.markReadEvictedFromHistory(stats)).toBe(true);

      const entry = fresh(stats);
      // Fast-path disarmed... （高速経路は無効化される…）
      expect(entry.readResidentInHistory).toBe(false);
      // ...but everything read-before-write depends on is intact. （…が、read-before-write が依存するものはすべて無傷）
      expect(entry.lastReadAt).toBeDefined();
      expect(entry.lastReadWasFull).toBe(true);
      expect(entry.lastReadCacheable).toBe(true);
    });

    // 【補足】markAllReadsEvictedFromHistory（どのファイルが消えたか特定できない切り詰め時に使う）は、
    // 全エントリーの高速経路を無効化するが、権利は残し、clear() と違って世代番号も進めないこと。
    it('disarms unknown truncated reads without revoking rights', () => {
      const stats = makeStats();
      const otherStats = makeStats({ ino: 101 });
      const entry = read('/x/foo.ts', stats);
      const other = read('/x/other.ts', otherStats);
      const generation = cache.getClearGeneration();
      cache.markAllReadsEvictedFromHistory();
      expect(fresh(stats)).toBe(entry);
      expect(entry.readResidentInHistory).toBe(false);
      expect(entry.lastReadAt).toBeDefined();
      expect(entry.lastReadWasFull).toBe(true);
      expect(entry.lastReadCacheable).toBe(true);
      expect(other.readResidentInHistory).toBe(false);
      expect(cache.getClearGeneration()).toBe(generation);
    });

    it('returns false (caller must fall back to clear) when there is no entry for the stats', () => {
      // No entry, or stats resolved to a different inode than recorded
      // — the caller treats this like an unstattable path.
      // エントリーが無い、または stats が記録時と別の inode に解決された ― 呼び出し側はこれを stat できないパスと同様に扱う。
      expect(cache.markReadEvictedFromHistory(makeStats())).toBe(false);
      expect(cache.check(makeStats()).state).toBe('unknown');

      // Entry exists under inode A; a stat for inode B must not match. （エントリーは inode A で存在する。inode B の stat が一致してはならない）
      read('/x/foo.ts', makeStats({ ino: 1 }));
      expect(cache.markReadEvictedFromHistory(makeStats({ ino: 2 }))).toBe(
        false,
      );
    });

    // 【補足】invalidateByPath: markReadEvictedFromHistory が false を返した（inode が変わった）とき、
    // 呼び出し側は元のパスでエントリーを削除できる。相対パスも解決して照合する。
    it('invalidates a stale resident entry by its last observed path', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats);

      expect(cache.invalidateByPath('/x/foo.ts')).toBe(true);
      expect(cache.check(stats).state).toBe('unknown');
    });

    it('invalidates by a relative path that resolves to the recorded path', () => {
      const stats = makeStats();
      const relative = path.join('x', 'foo.ts');
      read(path.resolve(relative), stats);

      expect(cache.invalidateByPath(relative)).toBe(true);
      expect(cache.check(stats).state).toBe('unknown');
    });

    it('returns false when no entry was recorded for the path', () => {
      read('/x/foo.ts', makeStats());

      expect(cache.invalidateByPath('/x/other.ts')).toBe(false);
      expect(cache.size()).toBe(1);
    });

    it('a subsequent real read re-arms the fast-path (resident again)', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats);
      cache.markReadEvictedFromHistory(stats);

      // The model voluntarily re-read the file: its bytes are back in
      // history, so the fast-path is honest again.
      // モデルが自発的にファイルを再読み込みした: そのバイトが履歴に戻ったので、高速経路は再び正直になる。
      read('/x/foo.ts', stats);
      expect(fresh(stats).readResidentInHistory).toBe(true);
    });

    it('a subsequent write re-arms the fast-path (resident again)', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats);
      cache.markReadEvictedFromHistory(stats);

      cache.recordWrite('/x/foo.ts', makeStats({ mtimeMs: 2000 }));
      expect(fresh(makeStats({ mtimeMs: 2000 })).readResidentInHistory).toBe(
        true,
      );
    });

    it('a PARTIAL read does NOT re-arm an evicted full read', () => {
      // Regression for the Codex P2: after microcompaction blanks a full
      // read, a later partial read of the unchanged file used to re-arm
      // readResidentInHistory while lastReadWasFull stayed sticky-true, so a
      // follow-up full Read got a file_unchanged placeholder pointing at
      // bytes no longer in history (only a slice is resident).
      //
      // 日本語
      // Codex の P2 指摘に対する回帰テスト: マイクロコンパクションが全体読み込みを空にした後、未変更ファイルを後から
      // 部分読み込みすると、以前は readResidentInHistory が再有効化される一方で lastReadWasFull は sticky-true のまま
      // だった。そのため後続の全体 Read が、もう履歴に無いバイト（履歴にあるのは一部分だけ）を指す
      // file_unchanged プレースホルダーを受け取ってしまった。
      const stats = makeStats();
      read('/x/foo.ts', stats);
      cache.markReadEvictedFromHistory(stats);

      // Same unchanged bytes, but only a slice read this time. （同じ未変更のバイトだが、今回は一部分だけ読む）
      read('/x/foo.ts', stats, { full: false, cacheable: true });

      const entry = fresh(stats);
      // Still disarmed — the full bytes are NOT back in history. （無効のまま ― 全体のバイトは履歴に戻っていない）
      expect(entry.readResidentInHistory).toBe(false);
      // lastReadWasFull stays sticky-true (read-rights preserved). （lastReadWasFull は sticky-true のまま（読み込み権は保持））
      expect(entry.lastReadWasFull).toBe(true);
    });

    it('a partial read leaves a still-resident full read armed', () => {
      const stats = makeStats();
      read('/x/foo.ts', stats);
      // No eviction — the full read is still in history. （追い出しなし ― 全体読み込みはまだ履歴にある）
      read('/x/foo.ts', stats, { full: false, cacheable: true });
      expect(fresh(stats).readResidentInHistory).toBe(true);
    });
  });

  // 【補足】件数上限 MAX_ENTRIES（4096）を超えたら、最も長く使われていないエントリーから追い出す（LRU 的な動作）。
  // 再度記録されたエントリーは「最近使われた」扱いで追い出し順の後ろへ回る。
  describe('eviction', () => {
    it('evicts the oldest entry when the cache exceeds MAX_ENTRIES', () => {
      // Fill cache to capacity (MAX_ENTRIES = 4096). （容量いっぱい（MAX_ENTRIES = 4096）まで埋める）
      readRange('file', 1, 4096);
      expect(cache.size()).toBe(4096);

      // The 4097th write triggers eviction of the oldest (ino=1). （4097 件目の書き込みで最古のもの（ino=1）が追い出される）
      cache.recordWrite('/x/file-new.ts', makeStats({ ino: 4097 }));
      expect(cache.size()).toBeLessThanOrEqual(4096);
      expect(cache.check(makeStats({ ino: 1 })).state).toBe('unknown');
      expect(cache.check(makeStats({ ino: 4097 })).state).toBe('fresh');
    });

    it('keeps size at MAX_ENTRIES after multiple overflows', () => {
      // Add MAX_ENTRIES + 100 distinct inodes. （MAX_ENTRIES + 100 個の異なる inode を追加する）
      readRange('file', 1, 4196);
      expect(cache.size()).toBeLessThanOrEqual(4096);
    });

    it('should have bumped entries survive eviction', () => {
      // Fill to capacity. （容量いっぱいまで埋める）
      readRange('file', 1, 4096);

      // Frequently update ino=1 — after bump lands this moves it to the
      // back of the eviction queue.
      // ino=1 を何度も更新する ― 更新が反映されると、追い出し待ち行列の後ろへ移動する。
      for (let i = 0; i < 10; i++) read('/x/file-1.ts', makeStats({ ino: 1 }));

      // Add 50 new entries — they push the *least* recently bumped out. （新しいエントリーを 50 個追加 ― 最も最近更新されていないものが押し出される）
      readRange('file', 4096, 4145);

      expect(cache.size()).toBeLessThanOrEqual(4096);
      expect(cache.check(makeStats({ ino: 1 })).state).not.toBe('unknown');
    });
  });

  // 【補足】evictNotAccessedSince(分): 指定分数より長くアクセス（読み込み・書き込み）されていないエントリーを削除する。
  // メモリ逼迫時に packages/core/src/services/memoryPressureMonitor.ts から呼ばれる。
  // 1 分未満や負の値では何も削除しない（誤って全削除しないための安全策）。
  describe('evictNotAccessedSince', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('evicts entries with lastReadAt before the cutoff', () => {
      const now = 2_000_000_000;
      const old = now - 100 * 60_000; // 100 minutes ago （100 分前の時刻）
      const recent = now - 5 * 60_000; // 5 minutes ago （5 分前の時刻）

      const oldStats = makeStats({ ino: 1 });
      const recentStats = makeStats({ ino: 2 });

      vi.useFakeTimers();
      vi.setSystemTime(old);
      read('/x/old.ts', oldStats);

      vi.setSystemTime(recent);
      read('/x/recent.ts', recentStats);

      // Now set time to "now" and evict entries older than 30 minutes （時刻を「現在」にして、30 分より古いエントリーを追い出す）
      vi.setSystemTime(now);

      const evicted = cache.evictNotAccessedSince(30);
      expect(evicted).toBe(1);
      expect(cache.check(oldStats).state).toBe('unknown');
      expect(cache.check(recentStats).state).toBe('fresh');
    });

    it('evicts entries that were only written, never read', () => {
      vi.useFakeTimers();

      const pastWrite = 1000; // some fixed timestamp in the past （過去の固定タイムスタンプ）
      vi.setSystemTime(pastWrite);
      cache.recordWrite('/x/old-write.ts', makeStats({ ino: 2 }));

      // Advance time by 120 minutes （時刻を 120 分進める）
      vi.setSystemTime(pastWrite + 120 * 60_000);

      const evicted = cache.evictNotAccessedSince(60);
      expect(evicted).toBe(1);
      expect(cache.size()).toBe(0);
    });

    it('preserves recently accessed entries', () => {
      vi.useFakeTimers();

      const now = Date.now();
      vi.setSystemTime(now);

      read('/x/recent.ts', makeStats({ ino: 1 }));

      const evicted = cache.evictNotAccessedSince(30);
      expect(evicted).toBe(0);
      expect(cache.size()).toBe(1);
    });

    it('returns correct eviction count', () => {
      vi.useFakeTimers();

      const now = Date.now();
      vi.setSystemTime(now);

      // 3 recent entries （最近のエントリー 3 つ）
      readRange('recent', 1, 3);

      // Jump 120 minutes back, add 2 old entries （120 分前に戻して、古いエントリーを 2 つ追加）
      vi.setSystemTime(now - 120 * 60_000);
      readRange('old', 10, 11);

      // Back to now （現在に戻す）
      vi.setSystemTime(now);

      const evicted = cache.evictNotAccessedSince(60);
      expect(evicted).toBe(2);
      expect(cache.size()).toBe(3);
    });

    it('returns 0 for empty cache', () => {
      expect(cache.evictNotAccessedSince(30)).toBe(0);
    });

    it('does not evict entries for sub-minute windows', () => {
      read('/x/recent.ts', makeStats({ ino: 1 }));

      expect(cache.evictNotAccessedSince(0)).toBe(0);
      expect(cache.evictNotAccessedSince(-30)).toBe(0);
      expect(cache.evictNotAccessedSince(0.0000001)).toBe(0);
      expect(cache.size()).toBe(1);
    });
  });
});
