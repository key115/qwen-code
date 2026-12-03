/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AttachmentData,
  AttachmentToolUseContext,
} from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type { TranscriptAttachment } from '../../protocol/transcript/message.js';

// 【補足】このファイルの役割:
// - すべての添付クラス（models/*-attachments.ts の FileAttachment、PlanModeAttachment など）
//   の抽象基底クラス BaseAttachment を定義する。
// - 各添付は「トランスクリプトに保存されるデータ（自身のプロパティ）」と
//   「振る舞い（プロトタイプ上のメソッド）」を分けて持つ。主な振る舞い:
//   - toUserMessages(): モデルに送る user メッセージへ変換（normalize.ts から呼ばれる）
//   - restoreAttachmentContext(): セッション再開時に ctx の差分追跡状態を復元
//     （transcript-state.ts、compression-v2/post-compact-finalize.ts から呼ばれる）
//   - toTranscript() / prepareForTranscript(): 保存用の形へ変換（factory.ts、transcript-state.ts）
//   - fromTranscript(): 保存データからインスタンスを復元（transcript-conversion.ts）

/** Attachment instances contain transcript data; behavior stays on the prototype. （添付のインスタンスはトランスクリプトのデータを保持し、振る舞いはプロトタイプ側に置く） */
export abstract class BaseAttachment {
  // 【補足】サブクラスが `readonly type = 'file' as const` のように文字列リテラル型で上書きする。
  // この type が判別共用体（Attachment）の判別キーになる。
  abstract readonly type: string;

  // 【補足】受け取ったデータオブジェクトの各プロパティを、自身の列挙可能なプロパティとして
  // コピーする。サブクラスは `declare foo: string;`（実行時にフィールドを生成しない宣言）で
  // 型だけを宣言し、値はここで設定される。Java のようにフィールドを 1 つずつ代入する
  // コンストラクターを書かずに済ませる仕組み。
  protected constructor(data: object) {
    for (const [key, value] of Object.entries(data)) {
      // Persisted fields must never replace the class discriminator or methods.
      // 保存済みのフィールドが、クラスの判別子（type）やメソッドを置き換えてはならない。
      // 【補足】'__proto__' を除外するのはプロトタイプ汚染（prototype pollution）対策。
      // `key in this` はプロトタイプ上のメソッド名も真になるので、メソッドの上書きを防ぐ。
      if (key === 'type' || key === '__proto__' || key in this) continue;
      Object.defineProperty(this, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  // 【補足】この添付をモデル向けの user メッセージ配列に変換する。[] を返せば
  // モデルには送られない（UI 表示専用や重複排除用の添付など）。
  abstract toUserMessages(): ModelStreamUserMessage[];

  /** Replays context effects using the message cwd, or ctx.cwd when omitted. （メッセージの cwd（省略時は ctx.cwd）を使って、ctx への影響を再現する） */
  // 【補足】既定では何もしない。差分追跡を伴う添付（スキル一覧、MCP instructions など）が
  // オーバーライドし、再開時に「すでにモデルへ告知済みの内容」を ctx に復元する。
  restoreAttachmentContext(
    _ctx: AttachmentToolUseContext,
    _cwd?: string,
  ): void {}

  toTranscript(): AttachmentData<this> & TranscriptAttachment {
    // The concrete class fixes the discriminator; only own data is copied.
    // 判別子（type）は具象クラスが決める。コピーされるのは自身のデータだけ。
    // 【補足】`{ ...this }` は自身の列挙可能プロパティだけを浅くコピーする（メソッドは含まれない）。
    // `as unknown as` は型チェックを迂回する二段階キャスト。
    return { ...this } as unknown as AttachmentData<this> &
      TranscriptAttachment;
  }

  // 【補足】保存前の調整用フック。既定は自分自身を返す。画像添付などは URL があれば
  // 大きな base64 を省いたコピーを返すようオーバーライドする。
  prepareForTranscript(): BaseAttachment {
    return this;
  }

  // 【補足】static メソッドの `this` パラメーターは「このメソッドを呼んだクラス（コンストラクター）」
  // を表す TypeScript の書き方。FileAttachment.fromTranscript(data) と呼べば
  // new FileAttachment(data) が返る（ファクトリーメソッドを各サブクラスに書かずに済む）。
  static fromTranscript<TData, TAttachment extends BaseAttachment>(
    this: new (data: TData) => TAttachment,
    data: TData,
  ): TAttachment {
    return new this(data);
  }
}
