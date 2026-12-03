import { describe, expect, it, vi } from 'vitest';
import {
  createComposerDraftAttachmentStore,
  mergeDraftAttachments,
  type ComposerDraftAttachments,
} from './composer-draft-attachments';
import { createFakeIndexedDB } from '../test/fake-indexeddb';

// 【補足】このファイルの役割: ./composer-draft-attachments.ts のテスト。
// - createComposerDraftAttachmentStore: 入力欄の未送信下書きの添付（画像・ファイル）を IndexedDB に保存・読込・削除するストア
// - mergeDraftAttachments: 入力欄の現在の添付と、IndexedDB から復元した添付を重複なくマージする関数
// IndexedDB は使えない環境（プライベートモード等）があるため、失敗しても例外にせず「保存なし」として扱う
// （fail soft）ことを重点的に検証する。IndexedDB は ../test/fake-indexeddb.ts の偽実装で置き換える。
//
// 【補足】下書きキー（セッションごとの下書きを区別する文字列）と、保存に使う添付のサンプル
// （画像は base64 データ、ファイルは貼り付けたテキスト）。
const DRAFT_KEY = 'qwen-web-shell-session-draft:session-a';

const attachments: ComposerDraftAttachments = {
  images: [{ data: 'aGVsbG8=', media_type: 'image/png' }],
  files: [
    { name: 'notes.txt', media_type: 'text/plain', text: 'hello', size: 5 },
  ],
};

describe('createComposerDraftAttachmentStore', () => {
  // 【補足】保存したものをそのまま読み戻せる（往復）ことの基本確認。
  it('round-trips images and pasted files under one draft key', async () => {
    const { factory } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;

    expect(await store.save(DRAFT_KEY, attachments)).toBe(true);
    expect(await store.load(DRAFT_KEY)).toEqual(attachments);
  });

  // 【補足】テキストでなく File オブジェクト（バイナリ）として保持している添付も、形を変えずに保存・復元できる。
  it('keeps a File payload from a pasted file', async () => {
    const { factory } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;
    const file = new File(['png'], 'photo.png', { type: 'image/png' });

    await store.save(DRAFT_KEY, {
      images: [],
      files: [{ name: file.name, media_type: file.type, data: file, size: 3 }],
    });
    const restored = await store.load(DRAFT_KEY);

    expect(restored?.files).toHaveLength(1);
    expect(restored?.files[0]).toMatchObject({
      name: 'photo.png',
      media_type: 'image/png',
      size: 3,
    });
    // The fake stores by reference, so this proves the store did not reshape
    // the payload; a browser would hand back a structured clone instead.
    // 偽実装は参照のまま保存するので、これはストアがペイロードを作り変えていないことの証明になる。
    // 実際のブラウザなら構造化複製（structured clone）されたコピーが返される。
    expect(restored?.files[0]?.data).toBe(file);
  });

  // 【補足】セッション（下書きキー）ごとに保存が分かれ、他のセッションの添付と混ざらない。
  it('keeps each draft isolated', async () => {
    const { factory } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;
    const other: ComposerDraftAttachments = {
      images: [{ data: 'b3RoZXI=', media_type: 'image/webp' }],
      files: [],
    };
    await store.save(DRAFT_KEY, attachments);
    await store.save('qwen-web-shell-session-draft:session-b', other);

    expect(await store.load(DRAFT_KEY)).toEqual(attachments);
    expect(await store.load('qwen-web-shell-session-draft:session-b')).toEqual(
      other,
    );
  });

  it('treats a missing record as undefined', async () => {
    const { factory } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;
    expect(await store.load(DRAFT_KEY)).toBeUndefined();
  });

  it('deletes the stored record', async () => {
    const { factory } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;
    await store.save(DRAFT_KEY, attachments);
    expect(await store.load(DRAFT_KEY)).toEqual(attachments);

    expect(await store.delete(DRAFT_KEY)).toBe(true);
    expect(await store.load(DRAFT_KEY)).toBeUndefined();
  });

  // 【補足】初回でオブジェクトストア 'attachments' を作成し、操作ごとに DB 接続を閉じる
  // 【推測】開きっぱなしにすると、別タブでのバージョン更新（スキーマ変更）をブロックしてしまうため。
  it('creates its object store and closes the connection per operation', async () => {
    const { factory, db } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;

    await store.save(DRAFT_KEY, attachments);
    expect(db.objectStoreNames.contains('attachments')).toBe(true);
    const close = vi.spyOn(db, 'close');
    await store.load(DRAFT_KEY);
    expect(close).toHaveBeenCalledTimes(1);
  });

  // 【補足】古い形式や壊れたデータ（ここでは文字列 'stale'）は無視して undefined を返す。
  it('ignores a record that does not look like attachments', async () => {
    const { factory, db } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;
    db.seed('attachments', DRAFT_KEY, 'stale');

    expect(await store.load(DRAFT_KEY)).toBeUndefined();
  });

  // 【補足】レコード全体は有効でも、形が合わない個々の要素（data が数値の画像、数値の 5）だけを除外する。
  it('drops individual entries that do not match the payload shape', async () => {
    const { factory, db } = createFakeIndexedDB();
    const store = createComposerDraftAttachmentStore(factory)!;
    db.seed('attachments', DRAFT_KEY, {
      images: [{ data: 1, media_type: 'image/png' }],
      files: [{ name: 'ok.txt', media_type: 'text/plain' }, 5],
    });

    expect(await store.load(DRAFT_KEY)).toEqual({
      images: [],
      files: [{ name: 'ok.txt', media_type: 'text/plain' }],
    });
  });

  it('fails soft when IndexedDB cannot be opened', async () => {
    const { factory } = createFakeIndexedDB({ failOpen: true });
    const store = createComposerDraftAttachmentStore(factory)!;

    // Attachments are an optimization: an unavailable store means the draft
    // keeps only its text, never an error the composer has to surface.
    // 添付は最適化にすぎない。ストアが使えなければ下書きはテキストだけを保持し、
    // 入力欄が表示しなければならないエラーにはしない。
    // 【補足】open 自体が失敗する場合、save/delete は false、load は undefined になる。
    expect(await store.save(DRAFT_KEY, attachments)).toBe(false);
    expect(await store.load(DRAFT_KEY)).toBeUndefined();
    expect(await store.delete(DRAFT_KEY)).toBe(false);
  });

  // 【補足】個々のリクエストが失敗しても例外にせず false/undefined を返し、どの操作でも接続は必ず閉じる（close 3 回）。
  it('fails soft when a request fails, including delete', async () => {
    const { factory, db } = createFakeIndexedDB({ failRequests: true });
    const close = vi.spyOn(db, 'close');
    const store = createComposerDraftAttachmentStore(factory)!;

    expect(await store.save(DRAFT_KEY, attachments)).toBe(false);
    expect(await store.load(DRAFT_KEY)).toBeUndefined();
    expect(await store.delete(DRAFT_KEY)).toBe(false);
    expect(close).toHaveBeenCalledTimes(3);
  });

  it('closes a connection whose open succeeds after being blocked', async () => {
    const { factory, db } = createFakeIndexedDB({ blockedThenSuccess: true });
    const store = createComposerDraftAttachmentStore(factory)!;

    // The blocked event rejects the open (fail-soft); the success that can
    // still follow must close the fresh connection instead of leaking it.
    // blocked イベント（他タブが古いバージョンで接続中）で open は拒否される（fail soft）。その後に
    // 遅れて success が来ることがあるので、その新しい接続はリークさせずに閉じなければならない。
    expect(await store.load(DRAFT_KEY)).toBeUndefined();
    expect(db.closed).toBe(true);
  });

  // 【補足】グローバルの indexedDB が存在しない環境では、ストア自体を作らず null を返す。
  // 呼び出し側（useComposerCore.ts）は null なら添付の永続化を行わない。
  it('reports an unavailable store as null', () => {
    vi.stubGlobal('indexedDB', undefined);
    try {
      expect(createComposerDraftAttachmentStore()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// 【補足】mergeDraftAttachments(現在の添付, 保存済みの添付) のテスト。
// current は入力欄にいまある添付、stored は IndexedDB から復元した添付。中身が同じものは 1 つにまとめ、
// 名前だけ同じで中身が違うファイルは消さずに "名前 (1).拡張子" として両方残す。
describe('mergeDraftAttachments', () => {
  const current: ComposerDraftAttachments = {
    images: [{ data: 'Y3VycmVudA==', media_type: 'image/png' }],
    files: [{ name: 'current.txt', media_type: 'text/plain', text: 'now' }],
  };
  const stored: ComposerDraftAttachments = {
    images: [
      { data: 'c3RvcmVk', media_type: 'image/png' },
      { data: 'Y3VycmVudA==', media_type: 'image/png' },
    ],
    files: [
      { name: 'stored.txt', media_type: 'text/plain', text: 'old' },
      { name: 'current.txt', media_type: 'text/plain', text: 'older' },
    ],
  };

  // 【補足】同じ画像は重複させずに 1 つ、名前が衝突する別内容のファイル（'now' と 'older'）は
  // 'current (1).txt' に改名して両方残す。現在の添付が先、保存分が後ろに並ぶ。
  it('merges images and preserves different files with colliding names', () => {
    expect(mergeDraftAttachments(current, stored)).toEqual({
      images: [
        { data: 'Y3VycmVudA==', media_type: 'image/png' },
        { data: 'c3RvcmVk', media_type: 'image/png' },
      ],
      files: [
        { name: 'current.txt', media_type: 'text/plain', text: 'now' },
        { name: 'stored.txt', media_type: 'text/plain', text: 'old' },
        { name: 'current (1).txt', media_type: 'text/plain', text: 'older' },
      ],
    });
  });

  // 【補足】保存分に新しいものが無ければ、現在のオブジェクトをそのまま返す（toBe で同一参照を確認）。
  // 同一参照を返すことで、React の再レンダリングを無駄に起こさない。
  it('returns the composer set unchanged when the store adds nothing', () => {
    expect(
      mergeDraftAttachments(current, {
        images: [current.images[0]!],
        files: [],
      }),
    ).toBe(current);
  });
  // 【補足】中身が同じテキストファイルは別オブジェクトでも重複カードにしない。
  it('merges identical text payloads without duplicating their cards', () => {
    expect(
      mergeDraftAttachments(current, {
        images: [],
        files: [{ ...current.files[0]! }],
      }),
    ).toBe(current);
  });

  // 【補足】同じ添付を意図的に 2 回付けた場合（同じスナップショット内の重複）は消さない。
  // マージで重複除去するのは「両方に存在する分」だけで、個数は多い方に合わせる（ファイルの 2 個目は名前衝突として改名される）。
  it('preserves repeated payloads within either snapshot', () => {
    const image = current.images[0]!;
    const file = current.files[0]!;
    const repeated = { images: [image, image], files: [file, file] };
    expect(mergeDraftAttachments(repeated, repeated)).toBe(repeated);
    expect(
      mergeDraftAttachments({ images: [image], files: [file] }, repeated),
    ).toEqual({
      images: [image, image],
      files: [file, { ...file, name: 'current (1).txt' }],
    });
    expect(mergeDraftAttachments({ images: [], files: [] }, repeated)).toEqual({
      images: [image, image],
      files: [file, { ...file, name: 'current (1).txt' }],
    });
  });
  // 【補足】名前・MIME が同じでもバイナリ（File）は中身を比較しないため別物として両方残し、後ろを改名する。
  it('preserves binary files with matching names and metadata', () => {
    const older = new File(['old'], 'notes.bin', {
      type: 'application/octet-stream',
    });
    const newer = new File(['new'], 'notes.bin', {
      type: 'application/octet-stream',
    });
    const merged = mergeDraftAttachments(
      {
        images: [],
        files: [{ name: newer.name, media_type: newer.type, data: newer }],
      },
      {
        images: [],
        files: [{ name: older.name, media_type: older.type, data: older }],
      },
    );
    expect(merged.files.map((file) => file.name)).toEqual([
      'notes.bin',
      'notes (1).bin',
    ]);
    expect(merged.files[0]?.data).toBe(newer);
    expect(merged.files[1]?.data).toBe(older);
  });
});
