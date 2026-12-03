/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MediaResourceRegistry, resolveMediaReference } from './registry.js';

// 【補足】このファイルの役割:
// media-memory/registry.ts の MediaResourceRegistry と resolveMediaReference() のテスト。
// レジストリは「セッション内だけで有効なメディアハンドル（media-<連番>-<乱数 8 桁>）」と
// 永続的な識別子（fileVersionId 等）の対応表。モデルには内部 ID を見せず、
// 推測できないハンドルか、既に読んだファイルの絶対パスだけで参照させる
// セキュリティ境界になっている（Config.getOmniMediaResourceRegistry() でセッションに 1 つ）。
// 検証観点: ハンドル発行の冪等性、同一パスの複数バージョンの解決、発行していない
// ハンドルを解決しないこと、パス表記（Windows・バックスラッシュ・全角コロン）の完全一致。

// 【補足】テスト共通のバインディング（ファイルのあるバージョンとパスの対応）。
// `'video' as const` は型を string ではなくリテラル型 'video' に固定する指定。
const BINDING = {
  fileId: 'f-movie',
  fileVersionId: 'v-movie-1',
  rootFileId: 'f-movie',
  fileRef: '/movies/breaking-surface.mkv',
  mediaType: 'video' as const,
};

describe('MediaResourceRegistry', () => {
  it('mints an opaque handle that resolves back to the binding', () => {
    const registry = new MediaResourceRegistry();
    const bound = registry.bind(BINDING);
    expect(bound.resourceId).toMatch(/^media-1-[0-9a-f]{8}$/);
    expect(registry.resolve(bound.resourceId)).toEqual(bound);
    expect(registry.resolveVersion('v-movie-1')).toEqual(bound);
  });

  // 【補足】同じ fileVersionId を何度 bind しても同じハンドルが返る（冪等）。
  // 想起（recall）呼び出しをまたいで同じメディアを同じハンドルで指し続けるため。
  it('is idempotent per fileVersionId', () => {
    const registry = new MediaResourceRegistry();
    const first = registry.bind(BINDING);
    const second = registry.bind(BINDING);
    expect(second.resourceId).toBe(first.resourceId);
  });

  it('keeps the first binding when a version is rebound with different fields', () => {
    // fileVersionId IS the identity here, so the version wins over the
    // details: the binding a handle was minted with is the one the harness
    // will resolve for the rest of the session. Overwriting `fileRef` in
    // place would silently repoint a handle the model already holds at
    // other bytes; minting a second handle for one version would break the
    // correlation across recall calls that the idempotency exists for.
    //
    // 日本語
    // ここでは fileVersionId こそが同一性（identity）なので、細部よりバージョンが
    // 優先される。ハンドル発行時のバインディングが、セッションの残りの期間ずっと
    // ハーネスが解決するものになる。`fileRef` をその場で上書きすると、モデルが
    // 既に持っているハンドルが黙って別のバイト列を指すようになってしまう。逆に
    // 1 つのバージョンに 2 つ目のハンドルを発行すると、冪等性の目的である
    // 「想起呼び出しをまたいだ対応付け」が壊れる。
    const registry = new MediaResourceRegistry();
    const first = registry.bind(BINDING);
    const second = registry.bind({
      ...BINDING,
      fileRef: '/objects/sha256/promoted.mp4',
      mediaType: 'audio',
    });

    expect(second).toBe(first);
    expect(second).toEqual({ ...BINDING, resourceId: first.resourceId });
    expect(registry.resolve(first.resourceId)).toMatchObject({
      fileRef: BINDING.fileRef,
      mediaType: 'video',
    });
    // The rejected locator was never indexed either, so a path-based
    // recovery cannot resolve it back to this handle.
    // 拒否された場所指定（locator）は索引にも登録されないので、パスによる
    // 逆引きでこのハンドルに解決されることもない。
    expect(
      registry.resolveByFileRef('/objects/sha256/promoted.mp4'),
    ).toBeUndefined();
    expect(registry.resolveByFileRef(BINDING.fileRef)).toBe(first);
  });

  it('issues distinct handles for distinct versions', () => {
    const registry = new MediaResourceRegistry();
    const first = registry.bind(BINDING);
    const second = registry.bind({ ...BINDING, fileVersionId: 'v-movie-2' });
    expect(second.resourceId).not.toBe(first.resourceId);
  });

  it('resolveByFileRef returns the LATEST version bound at a locator', () => {
    // Two versions of the same file at one path (re-read after the bytes
    // changed) mint distinct handles. A path-form annotation names the file,
    // not a version, so the reversal must pick the version the model is
    // currently looking at — the most recently bound one — rather than the
    // first ever bound.
    // 同じパスにある同じファイルの 2 つのバージョン（内容が変わった後に再読込した
    // 場合）には別々のハンドルが発行される。パス形式の注記はバージョンではなく
    // ファイルを指すので、逆引きでは最初に bind したものではなく、モデルが今見ている
    // バージョン（最後に bind したもの）を選ばなければならない。
    const registry = new MediaResourceRegistry();
    const first = registry.bind(BINDING);
    const second = registry.bind({ ...BINDING, fileVersionId: 'v-movie-2' });
    expect(second.resourceId).not.toBe(first.resourceId);
    expect(registry.resolveByFileRef(BINDING.fileRef)).toBe(second);
  });

  it('resolveByFileRef follows a revert to previously-seen bytes', () => {
    // Read bytes A (v-1), edit to B and re-read (v-2), then revert to A and
    // read again. The third read re-delivers v-1 (its versionId is a
    // deterministic function of content), so `bind` must refresh v-1's
    // recency: the model is now looking at A again, so the path must resolve
    // to v-1, NOT the superseded v-2. Without the recency refresh, byVersionId
    // stays in first-mint order [v-1, v-2] and the path wrongly resolves v-2,
    // mis-attributing any subsequent policy execution to stale bytes.
    //
    // 日本語
    // 内容 A を読み（v-1）、B に編集して再読込し（v-2）、その後 A に戻して再度読む。
    // 3 回目の読み込みは v-1 を再び返す（versionId は内容から決定的に決まるため）。
    // よって `bind` は v-1 の新しさ（recency）を更新しなければならない。モデルは
    // 今また A を見ているので、パスは置き換えられた v-2 ではなく v-1 に解決されるべき。
    // 新しさを更新しないと、byVersionId は最初の発行順 [v-1, v-2] のままで、パスが
    // 誤って v-2 に解決され、以後のポリシー実行（文字起こし等）を古い内容に
    // 誤って紐付けてしまう。
    const registry = new MediaResourceRegistry();
    const vA = registry.bind({ ...BINDING, fileVersionId: 'v-movie-1' });
    registry.bind({ ...BINDING, fileVersionId: 'v-movie-2' });
    const vAagain = registry.bind({ ...BINDING, fileVersionId: 'v-movie-1' });
    expect(vAagain).toBe(vA); // idempotent: same handle （冪等: 同じハンドル）
    expect(registry.resolveByFileRef(BINDING.fileRef)).toBe(vA);
  });

  // 【補足】形式が正しくても発行していないハンドルや未知のバージョンは解決しない。
  // また resolve() はハンドル専用で、パスを渡しても解決しない（パスは resolveByFileRef）。
  it('never resolves a handle it did not issue', () => {
    const registry = new MediaResourceRegistry();
    registry.bind(BINDING);
    expect(registry.resolve('media-1-deadbeef')).toBeUndefined();
    expect(registry.resolve('/movies/breaking-surface.mkv')).toBeUndefined();
    expect(registry.resolveVersion('v-unknown')).toBeUndefined();
  });
});

// 【補足】resolveMediaReference(registry, ref) はモデルが渡した参照文字列を、
// ハンドル形式 → 絶対パス形式の順に試して解決する。どちらも完全一致のみで、
// エスケープ解除などの変換はしない。
describe('resolveMediaReference', () => {
  const WINDOWS_BINDING = {
    fileId: 'f-win',
    fileVersionId: 'v-win-1',
    rootFileId: 'f-win',
    fileRef: 'C:\\Users\\jane\\clip.mp4',
    mediaType: 'video' as const,
  };

  it('resolves the opaque handle form verbatim', () => {
    const registry = new MediaResourceRegistry();
    const bound = registry.bind(BINDING);
    expect(resolveMediaReference(registry, bound.resourceId)).toBe(bound);
  });

  it('resolves the unescaped absolute-path form (POSIX)', () => {
    const registry = new MediaResourceRegistry();
    const bound = registry.bind(BINDING);
    expect(resolveMediaReference(registry, BINDING.fileRef)).toBe(bound);
  });

  it('resolves a native Windows path VERBATIM (no escaping to reverse)', () => {
    // The path form now rides verbatim under its own 【媒体路径】 marker, so
    // the string the model echoes back is byte-for-byte the fileRef the
    // registry stores — an exact match on every OS, with no unescape step to
    // reorder or collide (displayed == raw).
    // パス形式は現在、専用の【媒体路径】マーカーの下にそのまま（verbatim）載る。
    // そのためモデルが返してくる文字列は、レジストリが保持する fileRef とバイト単位で
    // 同一になる。どの OS でも完全一致し、順序を変えたり衝突させたりするエスケープ
    // 解除の手順は無い（表示 == 生の値）。
    const registry = new MediaResourceRegistry();
    const bound = registry.bind(WINDOWS_BINDING);
    expect(registry.resolveByFileRef('C:\\Users\\jane\\clip.mp4')).toBe(bound);
    expect(resolveMediaReference(registry, WINDOWS_BINDING.fileRef)).toBe(
      bound,
    );
  });

  it('resolves a path containing a literal backslash to its OWN binding', () => {
    // R1-1: `/tmp/proj/a\b` and `/tmp/proj/ab` are DISTINCT files bound in
    // the same session. The old unescape-before-exact ordering turned the
    // reference `/tmp/proj/a\b` into `/tmp/proj/ab` and resolved the WRONG
    // binding. With the path form verbatim and resolution a pure exact lookup,
    // each reference resolves to its own file.
    // R1-1: `/tmp/proj/a\b` と `/tmp/proj/ab` は同じセッションで bind された「別の」
    // ファイル。以前の「完全一致の前にエスケープ解除する」順序では、参照
    // `/tmp/proj/a\b` が `/tmp/proj/ab` に変わり、「間違った」バインディングに
    // 解決されていた。パス形式をそのまま扱い、解決を純粋な完全一致の検索にしたので、
    // それぞれの参照は自分自身のファイルに解決される。
    const registry = new MediaResourceRegistry();
    const backslash = registry.bind({
      ...BINDING,
      fileId: 'f-bs',
      fileVersionId: 'v-bs',
      rootFileId: 'f-bs',
      fileRef: '/tmp/proj/a\\b',
    });
    const plain = registry.bind({
      ...BINDING,
      fileId: 'f-plain',
      fileVersionId: 'v-plain',
      rootFileId: 'f-plain',
      fileRef: '/tmp/proj/ab',
    });
    expect(resolveMediaReference(registry, '/tmp/proj/a\\b')).toBe(backslash);
    expect(resolveMediaReference(registry, '/tmp/proj/ab')).toBe(plain);
  });

  it('resolves a path whose filename contains the full-width colon', () => {
    // R3-10: `：` is the handle grammar's name/payload separator, so the old
    // escaped display turned `报告：final.mkv` into `报告\：final.mkv` and the
    // raw fileRef never matched what the model echoed. The path form now rides
    // verbatim, so a `：` in the filename resolves with no unescaping.
    // R3-10: `：`（全角コロン）はハンドル文法で名前と中身の区切り文字なので、
    // 以前のエスケープ付き表示は `报告：final.mkv` を `报告\：final.mkv` に変えてしまい、
    // 生の fileRef がモデルの返した文字列と一致しなかった。現在パス形式はそのまま
    // 載るので、ファイル名中の `：` もエスケープ解除なしで解決できる。
    const registry = new MediaResourceRegistry();
    const bound = registry.bind({
      ...BINDING,
      fileId: 'f-colon',
      fileVersionId: 'v-colon',
      rootFileId: 'f-colon',
      fileRef: '/movies/报告：final.mkv',
    });
    expect(resolveMediaReference(registry, '/movies/报告：final.mkv')).toBe(
      bound,
    );
  });

  it('returns undefined for a reference that is neither form', () => {
    const registry = new MediaResourceRegistry();
    registry.bind(BINDING);
    expect(resolveMediaReference(registry, 'media-9-deadbeef')).toBeUndefined();
    expect(resolveMediaReference(registry, '/not/bound.mp4')).toBeUndefined();
  });
});
