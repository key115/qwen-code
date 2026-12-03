// 【補足】このファイルの役割: 入力欄（composer）の未送信の下書きに付いた添付（画像・ファイル）を
// ブラウザの IndexedDB に保存・復元するストアと、添付リスト同士の差分・マージ関数を提供する。
// 下書きのテキストは localStorage、添付はここ（IndexedDB）と保存先を分けている理由は下の JSDoc を参照。
// 主な利用元: hooks/useComposerCore.ts（ストア生成）と hooks/composer-draft-session.ts（復元時のマージ）。
import type { PromptFile, PromptImage } from '../adapters/promptTypes';
import { dedupeAttachmentName } from '../utils/imageIngestion';
import { runIndexedDbRequest, type IndexedDbSchema } from '../utils/indexeddb';

/**
 * Persistence for unsent composer attachments.
 *
 * The draft's text lives in `localStorage`, but an image cannot: the composer
 * accepts files up to 8 MB, and its base64 data URL would exhaust the few
 * megabytes an origin gets there — taking the text draft down with it. This
 * store keeps the same payloads the composer holds (images as base64 data
 * URLs, pasted files as their `File`/text) under the same draft key in
 * IndexedDB, which shares the far larger origin quota.
 *
 * IndexedDB can be unavailable (private mode, partitioned storage) and the
 * browser may evict best-effort data at any time, so every operation fails
 * soft: a miss means "no stored attachments", never an error the composer has
 * to surface.
 *
 * 日本語
 * 未送信の入力欄添付の永続化。
 *
 * 下書きのテキストは `localStorage` に置かれるが、画像はそこに置けない。入力欄は 8 MB までのファイルを
 * 受け付け、その base64 データ URL はオリジンごとに数 MB しかない localStorage の容量を使い切ってしまい、
 * テキストの下書きまで道連れにする。このストアは入力欄が保持するのと同じペイロード（画像は base64 データ URL、
 * 貼り付けたファイルは `File`／テキスト）を、同じ下書きキーで IndexedDB に保存する。IndexedDB は
 * はるかに大きいオリジン全体の容量枠（quota）を使える。
 *
 * IndexedDB は使えないこともあり（プライベートモード、パーティション化されたストレージ）、ブラウザは
 * ベストエフォート扱いのデータをいつでも削除（evict）し得る。そのため全操作はソフトに失敗する:
 * 見つからなければ「保存された添付は無い」という意味であり、入力欄がユーザーに表示すべきエラーにはならない。
 */

// 【補足】IndexedDB のデータベース名・バージョン・オブジェクトストア名。runIndexedDbRequest（utils/indexeddb）が使う。
const SCHEMA: IndexedDbSchema = {
  name: 'qwen-web-shell-composer-drafts',
  version: 1,
  store: 'attachments',
};

export interface ComposerDraftAttachments {
  images: PromptImage[];
  files: PromptFile[];
}

// 【補足】添付ストアのインターフェース。save/delete は成功可否を boolean で返し、load は無ければ undefined。
// どれも例外を投げない（ソフトに失敗する）契約。
export interface ComposerDraftAttachmentStore {
  save(key: string, attachments: ComposerDraftAttachments): Promise<boolean>;
  load(key: string): Promise<ComposerDraftAttachments | undefined>;
  delete(key: string): Promise<boolean>;
}

// 【補足】同一判定: 画像は MIME 種別とデータが一致すれば同じ。ファイルは名前・種別・中身が一致し、
// かつ中身（text か data）が少なくとも一方あるときだけ同じとみなす（中身の無いもの同士は同一扱いしない）。
function sameImage(left: PromptImage, right: PromptImage): boolean {
  return left.media_type === right.media_type && left.data === right.data;
}

function sameFile(left: PromptFile, right: PromptFile): boolean {
  return (
    left.name === right.name &&
    left.media_type === right.media_type &&
    left.text === right.text &&
    left.data === right.data &&
    (left.text !== undefined || left.data !== undefined)
  );
}

// 【補足】多重集合（multiset）の差: items から overlap の要素を 1 対 1 で取り除く。
// 例: items=[A, A, B], overlap=[A] → [A, B]（同じ画像が 2 枚あれば 1 枚だけ消える）。
// `<T>` はジェネリクスで、Java の `<T>` と同様に要素型を抽象化している。
function subtract<T>(items: T[], overlap: T[], same: (a: T, b: T) => boolean) {
  const remaining = [...overlap];
  return items.filter((item) => {
    const index = remaining.findIndex((other) => same(item, other));
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
}

// 【補足】画像とファイルそれぞれについて subtract を適用する。composer-draft-session.ts で
// 「復元中に削除された添付」を保存済み添付から除くのに使われる。
export function subtractDraftAttachments(
  attachments: ComposerDraftAttachments,
  overlap: ComposerDraftAttachments,
): ComposerDraftAttachments {
  return {
    images: subtract(attachments.images, overlap.images, sameImage),
    files: subtract(attachments.files, overlap.files, sameFile),
  };
}

/**
 * Combines what the composer already holds with what the store returned.
 *
 * A restore resolves after other code may have staged attachments for the same
 * draft (a cancelled queued prompt, a host-driven restore). Keep both sides;
 * a filename collision does not mean the payloads are the same.
 * Returns `current` unchanged when the store adds nothing.
 *
 * 日本語
 * 入力欄が既に保持している添付と、ストアが返した添付を結合する。
 *
 * 復元が完了する前に、他のコードが同じ下書きに添付を置いている場合がある（キャンセルされたキュー済み
 * プロンプト、ホスト主導の復元など）。両方を残す。ファイル名が衝突しても中身が同じとは限らない。
 * ストアが何も追加しない場合は `current` をそのまま（同一オブジェクトで）返す。
 * 【補足】ストア側から current と重複するものを除いた残りを追加し、ファイル名が重なる場合は
 * dedupeAttachmentName で別名（例: "a.txt" → "a (1).txt"）にする。同一オブジェクトを返すのは、
 * React の state 更新で不要な再描画を避けるため。
 */
export function mergeDraftAttachments(
  current: ComposerDraftAttachments,
  stored: ComposerDraftAttachments,
): ComposerDraftAttachments {
  const additions = subtractDraftAttachments(stored, current);
  const fileNames = new Set(current.files.map((file) => file.name));
  const images = [...current.images, ...additions.images];
  const files = [...current.files];
  for (const file of additions.files) {
    const name = dedupeAttachmentName(file.name, fileNames);
    fileNames.add(name);
    files.push(name === file.name ? file : { ...file, name });
  }
  return images.length === current.images.length &&
    files.length === current.files.length
    ? current
    : { images, files };
}

// 【補足】IndexedDB から読んだ値は unknown（壊れている・旧形式の可能性がある）なので、型ガード
// （`value is PromptImage`）で形を検査し、正しい要素だけを残す。
function isPromptImage(value: unknown): value is PromptImage {
  if (!value || typeof value !== 'object') return false;
  const image = value as Partial<PromptImage>;
  return typeof image.data === 'string' && typeof image.media_type === 'string';
}

function isPromptFile(value: unknown): value is PromptFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as Partial<PromptFile>;
  return typeof file.name === 'string' && typeof file.media_type === 'string';
}

function readStoredAttachments(
  stored: unknown,
): ComposerDraftAttachments | undefined {
  if (!stored || typeof stored !== 'object') return undefined;
  const { images, files } = stored as Partial<ComposerDraftAttachments>;
  return {
    images: Array.isArray(images) ? images.filter(isPromptImage) : [],
    files: Array.isArray(files) ? files.filter(isPromptFile) : [],
  };
}

// 【補足】IndexedDB を使う添付ストアを生成する。IndexedDB が無い環境（SSR やテスト）では null を返し、
// 呼び出し側は添付の永続化をしない。引数 idb はテストで偽の IDBFactory を注入するためのもの。
export function createComposerDraftAttachmentStore(
  idb: IDBFactory | undefined = typeof indexedDB === 'undefined'
    ? undefined
    : indexedDB,
): ComposerDraftAttachmentStore | null {
  if (!idb) return null;
  return {
    async save(key, attachments) {
      try {
        await runIndexedDbRequest(idb, SCHEMA, 'readwrite', (store) =>
          store.put(attachments, key),
        );
        return true;
      } catch {
        // Quota, eviction mid-write, or a partitioned storage context: the
        // draft keeps its text, the attachments simply do not survive.
        // 容量超過、書き込み途中の削除、パーティション化されたストレージ環境など。下書きのテキストは残り、
        // 添付だけが保存されないだけ。
        return false;
      }
    },
    async load(key) {
      try {
        const stored = await runIndexedDbRequest<unknown>(
          idb,
          SCHEMA,
          'readonly',
          (store) => store.get(key),
        );
        return readStoredAttachments(stored);
      } catch {
        return undefined;
      }
    },
    async delete(key) {
      try {
        await runIndexedDbRequest(idb, SCHEMA, 'readwrite', (store) =>
          store.delete(key),
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}
