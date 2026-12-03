import { describe, expect, it, vi } from 'vitest';
import {
  findComposerDraftSession,
  getComposerDraftSession,
  type ComposerDraftContent,
} from './composer-draft-session';
import type { ComposerDraftAttachments } from './composer-draft-attachments';

// 【補足】このファイルの役割: ./composer-draft-session.ts のテスト。同じ下書きキーを使う複数の入力欄
// （例: メイン画面と分割ペイン）が、下書きの内容と添付を共有する「下書きセッション」の振る舞いを検証する。
// 主な観点:
// - 同じキーなら同じセッションオブジェクトを共有し、別キーとは混ざらない
// - 購読者（入力欄）が全員いなくなるとセッションはレジストリから消える
// - IndexedDB からの添付復元（非同期）の途中で行われた追加・削除・クリアが、復元結果で上書きされない
// 実運用では hooks/useComposerCore.ts が getComposerDraftSession / findComposerDraftSession を使う。
//
// 【補足】テスト共通の空の下書き内容と、添付のサンプル（復元される画像 X、新しく追加するファイル Y）。
const content: ComposerDraftContent = {
  text: '',
  inlineTags: [],
  tags: [],
  inputAnnotations: [],
};
const image = { data: 'stored-X', media_type: 'image/png' };
const file = { name: 'Y.txt', media_type: 'text/plain', text: 'new-Y' };

// 【補足】load の完了をテスト側で制御できる添付ストアの偽物。load() は resolve が呼ばれるまで完了しない
// Promise を返すので、「復元待ちの間に入力欄で操作する」状況を作れる。
function heldStore() {
  let resolve!: (value: ComposerDraftAttachments | undefined) => void;
  const loaded = new Promise<ComposerDraftAttachments | undefined>((done) => {
    resolve = done;
  });
  return {
    resolve,
    load: vi.fn(() => loaded),
    save: vi.fn(async () => true),
    delete: vi.fn(async () => true),
  };
}

describe('same-session composer draft', () => {
  // 【補足】取り込み中（画像の変換など）のバッチ数は購読者ごとに数えて合計（1+2=3）で共有する。
  // 購読者が抜けるとその分が差し引かれ、残りの購読者に 'attachments' の変更通知が届く。
  it('shares pending ingestion and releases it when its view leaves', () => {
    const a = getComposerDraftSession('busy', content, null);
    const main = vi.fn();
    const pane = vi.fn();
    const leaveMain = a.subscribe(main);
    const leavePane = a.subscribe(pane);
    a.setIngestionCount(main, 1);
    a.setIngestionCount(pane, 2);
    expect(a.pendingBatches).toBe(3);
    pane.mockClear();
    leaveMain();
    expect(a.pendingBatches).toBe(2);
    expect(pane).toHaveBeenCalledWith('attachments');
    a.setIngestionCount(pane, 0);
    expect(a.pendingBatches).toBe(0);
    leavePane();
  });

  // 【補足】ある入力欄の編集は同じキーの他の購読者にだけ 'content' として通知され、
  // 編集した本人（main）や別キーの購読者には通知されない。全員抜けるとセッションは破棄される。
  it('shares live content only with subscribers of the same key', () => {
    const a = getComposerDraftSession('shared-a', content, null);
    const main = vi.fn();
    const pane = vi.fn();
    const leaveMain = a.subscribe(main);
    const leavePane = a.subscribe(pane);
    const b = getComposerDraftSession('shared-b', content, null);
    const other = vi.fn();
    const leaveOther = b.subscribe(other);
    expect(getComposerDraftSession('shared-a', content, null)).toBe(a);
    const edited = { ...content, text: 'new text' };
    a.setContent(edited, main);
    expect(a.content).toBe(edited);
    expect(pane).toHaveBeenCalledWith('content');
    expect(main).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    expect(b.content.text).toBe('');
    leaveMain();
    leavePane();
    leaveOther();
    expect(findComposerDraftSession('shared-a')).toBeUndefined();
    expect(findComposerDraftSession('shared-b')).toBeUndefined();
  });

  // 【補足】同じキーで restoreAttachments を 2 回呼んでも IndexedDB の読込は 1 回だけ。
  // 読込待ちの間に追加したファイルと、復元された画像がマージされ、その結果が保存し直される。
  it('shares one read and merges additions made by both views', async () => {
    const store = heldStore();
    const a = getComposerDraftSession('loading', content, store);
    const leave = a.subscribe(vi.fn());
    a.restoreAttachments();
    getComposerDraftSession('loading', content, store).restoreAttachments();
    expect(store.load).toHaveBeenCalledTimes(1);
    a.setAttachments({ images: [], files: [file] });
    store.resolve({ images: [image], files: [] });
    await a.loaded;
    expect(a.attachments).toEqual({ images: [image], files: [file] });
    expect(store.save).toHaveBeenCalledWith('loading', a.attachments);
    leave();
  });

  // 【補足】明示的なクリア（第 2 引数 true）は購読者に 'clear' として伝わり、復元待ちを打ち切る。
  // その後に読込が完了しても、捨てたはずの古い添付（画像）は復活しない。
  it('propagates explicit clear without restoring the discarded archive', async () => {
    const store = heldStore();
    const a = getComposerDraftSession('clear-loading', content, store);
    const listener = vi.fn();
    const leave = a.subscribe(listener);
    a.restoreAttachments();
    a.setAttachments({ images: [], files: [] }, true);
    expect(listener).toHaveBeenCalledWith('clear');
    expect(a.restoring).toBe(false);
    a.setAttachments({ images: [], files: [file] });
    store.resolve({ images: [image], files: [] });
    await a.loaded;
    expect(a.attachments).toEqual({ images: [], files: [file] });
    leave();
  });

  // 【補足】復元待ちの間に、保存分と同じ内容の添付を付けてから外した場合、復元結果にそれが含まれていても
  // 戻さない（ユーザーの削除操作を尊重する）。中身の比較は値で行うので、別オブジェクト（{ ...image }）でも同一とみなす。
  it('keeps removals of overlapping host payloads while restoration is pending', async () => {
    const store = heldStore();
    const a = getComposerDraftSession('remove-overlap', content, store);
    const leave = a.subscribe(vi.fn());
    a.restoreAttachments();
    const other = { ...file, name: 'Z.txt', text: 'Z bytes' };
    a.setAttachments({ images: [image], files: [file, other] });
    a.setAttachments({ images: [], files: [other] });
    store.resolve({
      images: [{ ...image }],
      files: [{ ...file }, { ...other }],
    });
    await a.loaded;
    expect(a.attachments).toEqual({ images: [], files: [other] });
    expect(store.save).toHaveBeenCalledWith(a.key, a.attachments);
    leave();
  });

  // 【補足】復元待ちの間に「新しく付けて外した」ファイルは保存分と無関係なので、
  // 保存分（画像）はそのまま復元される。削除の判定を巻き込みすぎないことの確認。
  it('keeps the unread archive when only a different new chip was removed', async () => {
    const store = heldStore();
    const a = getComposerDraftSession('remove-new-chip', content, store);
    const leave = a.subscribe(vi.fn());
    a.restoreAttachments();
    a.setAttachments({ images: [], files: [file] });
    a.setAttachments({ images: [], files: [] });
    store.resolve({ images: [image], files: [] });
    await a.loaded;
    expect(a.attachments).toEqual({ images: [image], files: [] });
    leave();
  });

  // 【補足】読込中に最後の購読者が抜けても、読込が終わるまではセッションを残す（結果を保存し直す必要があるため）。
  // 読込完了後にレジストリから消え、メモリ上のペイロードが解放される。
  it('keeps a pending read through an unmount and releases its payload after completion', async () => {
    const store = heldStore();
    const a = getComposerDraftSession('unmounted-loading', content, store);
    const leave = a.subscribe(vi.fn());
    a.restoreAttachments();
    leave();
    expect(findComposerDraftSession(a.key)).toBe(a);
    store.resolve({ images: [image], files: [] });
    await a.loaded;
    expect(findComposerDraftSession(a.key)).toBeUndefined();
  });

  // 【補足】ストアが null（IndexedDB なし）でも、メモリ上の添付は使え、restoreAttachments は何もせずに終わる。
  it('keeps in-memory attachments usable without IndexedDB', () => {
    const a = getComposerDraftSession('no-store', content, null);
    const leave = a.subscribe(vi.fn());
    a.setAttachments({ images: [image], files: [file] });
    a.restoreAttachments();
    expect(a.restoring).toBe(false);
    expect(a.attachments).toEqual({ images: [image], files: [file] });
    leave();
  });
});
