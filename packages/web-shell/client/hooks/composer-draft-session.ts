// 【補足】このファイルの役割: 同じ下書きキー（storageKey）を使う複数の入力欄（composer）インスタンス間で、
// 下書きの内容（テキスト・タグ・注釈）と添付を共有・同期する「下書きセッション」を管理する。
// 【推測】同じ下書きキーの入力欄が同時に複数マウントされたり、入れ替わりで再マウントされたりしても、
// 内容や復元途中の添付が失われず、一方の編集が他方へ反映されるようにするための仕組み。
// - sessions: キー → ComposerDraftSession のモジュールレベルのレジストリ（購読者がいなくなると削除）
// - 添付は IndexedDB（composer-draft-attachments.ts）から非同期に復元し、その間の変更とマージする
// 主な利用元: hooks/useComposerCore.ts（getComposerDraftSession / findComposerDraftSession、
// subscribe・setIngestionCount・restoreAttachments など）。
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import type {
  InlineTagPlacement,
  PendingComposerDraftReferences,
} from './useComposerCore';
import {
  mergeDraftAttachments,
  subtractDraftAttachments,
  type ComposerDraftAttachments,
  type ComposerDraftAttachmentStore,
} from './composer-draft-attachments';

// 【補足】下書きの内容: 本文、本文中のインラインタグ（@参照などの位置）、入力欄上部のタグ、入力注釈、
// まだ解決していないホスト独自の参照（後で resolveCustomReferences で確定する）。
export interface ComposerDraftContent {
  text: string;
  inlineTags: InlineTagPlacement[];
  tags: WebShellComposerTag[];
  inputAnnotations: DaemonInputAnnotation[];
  pendingCustomReferences?: PendingComposerDraftReferences;
}

// 【補足】購読者へ通知する変更の種類。文字列リテラルとオブジェクト型のユニオン型で、
// { addedReferences } は「参照が追加された」ことを追加分とともに伝える。
export type ComposerDraftChange =
  | 'content'
  | 'attachments'
  | 'clear'
  | { addedReferences: InlineTagPlacement[] };
type Listener = (change: ComposerDraftChange) => void;

const sessions = new Map<string, ComposerDraftSession>();

export function findComposerDraftSession(key: string | undefined) {
  return key ? sessions.get(key) : undefined;
}

// 【補足】キーに対応するセッションを取得し、無ければ与えられた内容で新規作成して登録する
// （find は取得のみ、get は取得または作成）。
export function getComposerDraftSession(
  key: string,
  content: ComposerDraftContent,
  store: ComposerDraftAttachmentStore | null,
): ComposerDraftSession {
  let session = sessions.get(key);
  if (!session) {
    session = new ComposerDraftSession(key, content, store);
    sessions.set(key, session);
  }
  return session;
}

// 【補足】1 つの下書きキーの共有状態。主なフィールド:
// - attachments: 現在の添付 / loading: IndexedDB から復元中 / loaded: 復元完了を待つ Promise
// - pending: 復元中に設定された添付（復元完了時にストア側とマージ）
// - removed: 復元中に削除された添付（ストア側から除き、消したものが復活しないようにする）
// - discardStored: 復元中にクリアされたら、ストアの内容を捨てる
// - ingestionCounts: 購読者（入力欄インスタンス）ごとの「画像取り込み処理中のバッチ数」。
//   Map のキー集合がそのまま購読者一覧を兼ねている。
export class ComposerDraftSession {
  attachments: ComposerDraftAttachments = { images: [], files: [] };
  loading = false;
  loaded: Promise<void> = Promise.resolve();
  private restored = false;
  private pending: ComposerDraftAttachments | undefined;
  private removed: ComposerDraftAttachments = { images: [], files: [] };
  private discardStored = false;
  private ingestionCounts = new Map<Listener, number>();

  // 【補足】全購読者の取り込み中バッチ数の合計（`get` はゲッターで、プロパティのように参照できる）。
  get pendingBatches() {
    return [...this.ingestionCounts.values()].reduce(
      (sum, count) => sum + count,
      0,
    );
  }

  // 【補足】UI に「復元中」と表示すべきか。クリアされて保存分を捨てる場合は復元中とみなさない。
  get restoring() {
    return this.loading && !this.discardStored;
  }

  constructor(
    readonly key: string,
    public content: ComposerDraftContent,
    private readonly store: ComposerDraftAttachmentStore | null,
  ) {}

  // 【補足】購読を開始し、解除関数を返す。解除時、その購読者が取り込み中だった場合は合計が変わるので
  // 他の購読者に 'attachments' を通知し、最後の購読者ならレジストリから自分を外す（release）。
  subscribe(listener: Listener): () => void {
    this.ingestionCounts.set(listener, 0);
    return () => {
      const busy = this.ingestionCounts.get(listener);
      this.ingestionCounts.delete(listener);
      if (busy) this.emit('attachments');
      this.release();
    };
  }

  setIngestionCount(listener: Listener, count: number) {
    if (this.ingestionCounts.get(listener) === count) return;
    this.ingestionCounts.set(listener, count);
    this.emit('attachments');
  }

  // 【補足】購読者がおらず復元中でもなければ、レジストリから削除する（復元中は完了時に再度呼ばれる）。
  private release() {
    if (
      !this.ingestionCounts.size &&
      !this.loading &&
      sessions.get(this.key) === this
    )
      sessions.delete(this.key);
  }

  // 【補足】変更を全購読者に通知する。source（変更の発生元）には通知しない（自分の変更が跳ね返らないように）。
  private emit(change: ComposerDraftChange, source?: Listener) {
    for (const listener of this.ingestionCounts.keys()) {
      if (listener !== source) listener(change);
    }
  }

  setContent(content: ComposerDraftContent, source?: Listener) {
    this.content = content;
    this.emit('content', source);
  }

  // 【補足】遅延していたホスト独自参照の解析結果を確定し、インラインタグに追加して通知する。
  resolveCustomReferences(addedReferences: InlineTagPlacement[]) {
    this.content.pendingCustomReferences = undefined;
    if (addedReferences.length === 0) return;
    this.content.inlineTags = [...this.content.inlineTags, ...addedReferences];
    this.emit({ addedReferences });
  }

  // 【補足】添付があれば保存、空なら削除する。`void` は Promise を意図的に待たない（fire-and-forget）印。
  private persist(attachments: ComposerDraftAttachments) {
    if (attachments.images.length || attachments.files.length)
      void this.store?.save(this.key, attachments);
    else void this.store?.delete(this.key);
  }

  // 【補足】添付を更新する。復元中は永続化を保留し、削除された分を removed に記録、
  // clear（送信後のクリアなど）なら保存分を捨てる印を立てる（`||=` は false のときだけ代入）。
  // 復元中でなければ即座に永続化する。
  setAttachments(attachments: ComposerDraftAttachments, clear = false) {
    if (this.loading) {
      const removed = subtractDraftAttachments(this.attachments, attachments);
      this.removed.images.push(...removed.images);
      this.removed.files.push(...removed.files);
      this.pending = attachments;
      this.discardStored ||= clear;
    } else {
      this.persist(attachments);
    }
    this.attachments = attachments;
    this.emit(clear ? 'clear' : 'attachments');
  }

  // 【補足】IndexedDB から添付を 1 回だけ復元する。手順:
  // 1. 既に復元済み／復元中なら何もしない。ストアが無ければ復元済み扱い
  // 2. loading を立てて非同期に load し、開始を通知（UI が復元中表示に切り替わる）
  // 3. 完了時: 保存分から removed を除き（discardStored なら空）、pending（復元中の変更）とマージ
  // 4. 復元中に変更があればマージ結果を永続化し直し、状態をリセットして通知、不要ならレジストリから外す
  restoreAttachments() {
    if (this.restored || this.loading) return;
    if (!this.store) {
      this.restored = true;
      return;
    }
    this.loading = true;
    this.loaded = this.store.load(this.key).then((stored) => {
      this.attachments = mergeDraftAttachments(
        this.pending ?? { images: [], files: [] },
        this.discardStored
          ? { images: [], files: [] }
          : subtractDraftAttachments(
              stored ?? { images: [], files: [] },
              this.removed,
            ),
      );
      if (this.pending) this.persist(this.attachments);
      this.pending = undefined;
      this.removed = { images: [], files: [] };
      this.loading = false;
      this.restored = true;
      this.emit('attachments');
      this.release();
    });
    this.emit('attachments');
  }
}
