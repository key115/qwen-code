/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { ModelImageBlock, ModelInputContentBlock, ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { restoreReadFileState } from '../restore-context-helpers.js';
import type {
  AttachmentData,
  AttachmentToolUseContext,
} from '../types.js';
import { createImageMetadataText } from '../../utils/imageReader.js';
import { READ_FILE_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import { SHELL_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import { systemReminder } from '../message-helpers.js';
import { userMessage } from '../message-helpers.js';
import type { ImageDimensions } from '../../utils/imageReader.js';

// 【補足】このファイルの役割:
// - ファイル・画像・PDF・ディレクトリに関する添付クラスを定義する。主な生成元は
//   generators/file-generators.ts（@メンションの解決 processAtMentionedFiles() と、
//   外部変更の検出 getChangedFiles()）。
// - 多くの添付は「Read ツールを呼んだ結果」を装った合成テキスト（[tool_use: ...] と
//   [tool_result: ...] の組）として <system-reminder> に入れてモデルへ渡す。モデルが
//   ファイル内容を「自分で読んだもの」と同じように扱えるようにするため。
// - restoreAttachmentContext() では restoreReadFileState() により ctx.readFileState
//   （どのファイルをどの mtime・範囲で読んだか）を再開時に復元する。これが外部変更検出や
//   重複読み込み防止の基準になる。

/**
 * A file that was read (at-mention or from tool call).
 * Normalized as a synthetic FileReadTool use+result pair wrapped in
 * <system-reminder>.
 *
 * 日本語
 * 読み込まれたファイル（@メンション、またはツール呼び出しから）。
 * <system-reminder> に包んだ、FileReadTool の呼び出しと結果の合成ペアとして正規化される。
 */
export class FileAttachment extends BaseAttachment {
  readonly type = 'file' as const;
  declare filename: string;
  declare content: string;
  declare truncated?: boolean;
  declare displayPath: string;
  /** File modification time captured when this content entered context. （この内容がコンテキストに入った時点のファイル更新時刻） */
  declare mtime?: number;
  /** One-based starting line and requested line count for an explicit range. （明示的な範囲指定のときの、1 始まりの開始行と要求行数） */
  declare offset?: number;
  declare limit?: number;

  constructor(data: AttachmentData<FileAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(
    ctx: AttachmentToolUseContext,
    cwd?: string,
  ): void {
    restoreReadFileState(ctx, this, this.content, cwd ?? ctx.cwd);
  }

  // 【補足】合成の Read ペアを <system-reminder> で送り、切り詰められていれば
  // 「先頭の N 行だけ。続きは Read ツールで」という注記を追加で送る。
  override toUserMessages(): ModelStreamUserMessage[] {
    const pair = syntheticFileReadPair(this);
    const messages = [systemReminder(pair)];
    if (this.truncated) {
      messages.push(truncatedFileNote(this));
    }
    return messages;
  }
}

/**
 * An image file referenced via @mention.
 * Normalized as a synthetic FileReadTool use+result pair wrapped in
 * <system-reminder>.
 *
 * 日本語
 * @メンションで参照された画像ファイル。
 * <system-reminder> に包んだ、FileReadTool の呼び出しと結果の合成ペアとして正規化される。
 * 【補足】実際には説明テキストと画像ブロックを 1 つの user メッセージに並べて送る。
 */
export class ImageFileAttachment extends BaseAttachment {
  readonly type = 'image_file' as const;
  declare filename: string;
  /** base64-encoded image data. （base64 エンコードされた画像データ） */
  declare base64?: string;
  /** Uploaded image URL. （アップロード済み画像の URL） */
  declare url?: string;
  /** MIME type e.g. 'image/jpeg', 'image/png'. （MIME タイプ。例: 'image/jpeg'、'image/png'） */
  declare mediaType: string;
  declare displayPath: string;
  /** Original file size in bytes (before any compression). （元のファイルサイズ（バイト、圧縮前）） */
  declare originalSize: number;
  /** File modification time captured when this image entered context. （この画像がコンテキストに入った時点のファイル更新時刻） */
  declare mtime?: number;
  /** Resize dimensions — present only when image was scaled down by sharp. （リサイズ後の寸法 — sharp（画像処理ライブラリ）で縮小したときだけ存在する） */
  declare dimensions?: ImageDimensions;

  constructor(data: AttachmentData<ImageFileAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(
    ctx: AttachmentToolUseContext,
    cwd?: string,
  ): void {
    restoreReadFileState(ctx, this, '', cwd ?? ctx.cwd);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    const imageSource = resolveImageSource(this);
    if (!imageSource) {
      return [];
    }

    // Single user message: system-reminder description + inline image block.
    // 1 つの user メッセージ: system-reminder の説明文 ＋ インラインの画像ブロック。
    const content: ModelInputContentBlock[] = [
      {
        type: 'text',
        text: `<system-reminder>\n[tool_use: ${READ_FILE_TOOL_NAME} { path: "${this.filename}" }]\n[tool_result: image attached below]\n</system-reminder>`,
      },
      {
        type: 'image',
        source: imageSource,
      },
    ];

    if (this.dimensions) {
      const metaText = createImageMetadataText(
        this.dimensions,
        this.displayPath,
      );
      if (metaText) {
        content.push({ type: 'text', text: metaText });
      }
    }

    return [{ role: 'user', content }];
  }

  // 【補足】URL があれば画像は URL で参照できるので、保存時は重い base64 を除いたコピーにする。
  // `const { base64: _base64, ...data } = this` は「base64 を取り除いた残りを data に集める」
  // 分割代入（先頭の _ は未使用変数であることを示す命名）。
  override prepareForTranscript(): ImageFileAttachment {
    if (!this.url) return this;
    const { base64: _base64, ...data } = this;
    return new ImageFileAttachment(data);
  }
}

/**
 * An image file referenced explicitly by the user that could not be decoded.
 * Normalized as a model-visible explanation without an image content block.
 *
 * 日本語
 * ユーザーが明示的に参照したが、デコードできなかった画像ファイル。
 * 画像ブロックを含まない、モデル向けの説明文として正規化される。
 */
export class InvalidImageFileAttachment extends BaseAttachment {
  readonly type = 'invalid_image_file' as const;
  declare filename: string;
  declare displayPath: string;
  declare reason: string;

  constructor(data: AttachmentData<InvalidImageFileAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      userMessage(
        `The image \`${this.filename}\` was not attached because its pixel data could not be decoded completely. ` +
          `Ask the user to export the original image as a new JPEG or PNG file before trying again. ` +
          `Image processing error: ${this.reason}`,
      ),
    ];
  }
}

/**
 * A file that is already in the LLM context and hasn't changed.
 * NOT sent to the provider (normalizeAttachmentForAPI returns []).
 * Used for deduplication tracking.
 *
 * 日本語
 * すでに LLM のコンテキストにあり、変更もされていないファイル。
 * プロバイダーには送らない（normalizeAttachmentForAPI は [] を返す）。
 * 重複排除の追跡に使う。
 */
export class AlreadyReadFileAttachment extends BaseAttachment {
  readonly type = 'already_read_file' as const;
  declare filename: string;
  declare content: string;
  declare truncated?: boolean;
  declare displayPath: string;
  /** File modification time associated with the cached content. （キャッシュされた内容に対応するファイル更新時刻） */
  declare mtime?: number;

  constructor(data: AttachmentData<AlreadyReadFileAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(
    ctx: AttachmentToolUseContext,
    cwd?: string,
  ): void {
    restoreReadFileState(ctx, this, this.content, cwd ?? ctx.cwd);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Not sent — file already in context and unchanged.
    // 送らない — ファイルはすでにコンテキストにあり、変更もない。
    return [];
  }
}

/**
 * A file that was too large after compact and needs to be re-read.
 * Compact mode fallback when file exceeds token limit.
 * Normalized as a user message advising the model to re-read.
 *
 * 日本語
 * コンパクション後に大きすぎたため、再読み込みが必要なファイル。
 * ファイルがトークン上限を超えたときのコンパクションモードでの代替手段。
 * モデルに再読み込みを勧める user メッセージとして正規化される。
 */
export class CompactFileReferenceAttachment extends BaseAttachment {
  readonly type = 'compact_file_reference' as const;
  declare filename: string;
  declare displayPath: string;

  constructor(data: AttachmentData<CompactFileReferenceAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      userMessage(
        `Note: The file \`${this.filename}\` was read before context compaction. ` +
          `Please use the FileRead tool to re-read it if needed.`,
      ),
    ];
  }
}

/**
 * A large PDF file — model should use paginated FileReadTool calls.
 * Normalized as a user message with page-count constraints.
 *
 * 日本語
 * 大きな PDF ファイル — モデルはページ範囲を指定した FileReadTool 呼び出しを使うべき。
 * ページ数の制約を伝える user メッセージとして正規化される。
 */
export class PDFReferenceAttachment extends BaseAttachment {
  readonly type = 'pdf_reference' as const;
  declare filename: string;
  declare pageCount: number;
  declare fileSize: number;
  // bytes
  // （上の fileSize の単位）バイト
  declare displayPath: string;

  constructor(data: AttachmentData<PDFReferenceAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      userMessage(
        `Note: \`${this.filename}\` is a PDF file with ${this.pageCount} pages ` +
          `(${(this.fileSize / 1024).toFixed(1)} KB). ` +
          `Please use the FileRead tool with page range parameters to read specific sections.`,
      ),
    ];
  }
}

/**
 * A small PDF file rendered as page images for @mention inline context.
 * Larger PDFs use PDFReferenceAttachment so the model can read ranges.
 *
 * 日本語
 * @メンションのインライン文脈として、ページ画像に描画した小さな PDF ファイル。
 * より大きな PDF は、モデルが範囲を指定して読めるよう PDFReferenceAttachment を使う。
 */
export class PDFFileAttachment extends BaseAttachment {
  readonly type = 'pdf_file' as const;
  declare filename: string;
  declare pageCount: number;
  declare fileSize: number;
  // bytes
  // （上の fileSize の単位）バイト
  declare displayPath: string;
  declare pages: Array<{
    base64?: string;
    url?: string;
    mediaType: string;
  }>;

  constructor(data: AttachmentData<PDFFileAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              `<system-reminder>\n[tool_use: ${READ_FILE_TOOL_NAME} { path: "${this.filename}" }]\n` +
              `[tool_result: PDF ${this.displayPath} (${(this.fileSize / 1024).toFixed(1)} KB, ${this.pageCount} pages) rendered as page images below]\n</system-reminder>`,
          },
          ...this.pages.flatMap((page) => {
            const source = resolveImageSource(page);
            return source ? [{ type: 'image' as const, source }] : [];
          }),
        ],
      },
    ];
  }

  // 【補足】URL と base64 の両方を持つページだけ base64 を除く。1 ページも変わらなければ
  // 新しいインスタンスを作らずに自分自身を返す。
  override prepareForTranscript(): PDFFileAttachment {
    let changed = false;
    const pages = this.pages.map((page) => {
      if (!page.url || page.base64 === undefined) return page;
      changed = true;
      const { base64: _base64, ...rest } = page;
      return rest;
    });
    return changed ? new PDFFileAttachment({ ...this, pages }) : this;
  }
}

/**
 * A text file that was modified externally after the last read.
 * Normalized as: "Note: {file} was modified since last read..."
 *
 * 日本語
 * 最後に読んだ後で外部から変更されたテキストファイル。
 * 「Note: {file} was modified since last read...」という形に正規化される。
 */
export class EditedTextFileAttachment extends BaseAttachment {
  readonly type = 'edited_text_file' as const;
  declare filename: string;
  /** Diff snippet or modified content fragment. （差分の抜粋、または変更後の内容の断片） */
  declare snippet: string;
  // 【補足】切り詰めの理由: 'file' = 1 ファイルあたりの上限、'budget' = 全変更ファイル合計の
  // 注入予算、'read_limit' = Read ツールのサイズ／トークン上限（この場合は内容を一切含めない）。
  declare truncationReason?: 'file' | 'budget' | 'read_limit';
  /** Full content retained in the transcript for resume change detection. （再開時の変更検出のためにトランスクリプトに保持する全内容） */
  declare content?: string;
  /** File modification time captured after detecting the edit. （変更を検出した後に取得したファイル更新時刻） */
  declare mtime?: number;

  constructor(data: AttachmentData<EditedTextFileAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(
    ctx: AttachmentToolUseContext,
    cwd?: string,
  ): void {
    restoreReadFileState(ctx, this, this.content, cwd ?? ctx.cwd);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Also covers auto-memory MEMORY.md updates. Those files are seeded into
    // readFileState at startup, so mid-session index writes flow through the
    // ordinary changed-file attachment path instead of a memory-specific type.
    //
    // 日本語
    // 自動メモリの MEMORY.md の更新もここで扱う。これらのファイルは起動時に
    // readFileState へ登録されるので、セッション途中のインデックス書き込みは、メモリ専用の
    // 型ではなく通常の変更ファイル添付の経路を流れる。
    return [
      userMessage(
        `Note: The file \`${this.filename}\` was modified since it was last read.\n` +
          (this.truncationReason === 'read_limit'
            ? 'Changed content was not included because it exceeded the Read size or token limit. Use Read with offset and limit to inspect the file.'
            : `Modified content:\n${this.snippet}` +
              (this.truncationReason
                ? `\nNote: Changes were ${this.snippet ? 'truncated' : 'omitted'} because the ${this.truncationReason === 'budget' ? 'total changed-file injection budget' : 'single-file injection limit'} was reached. This is not the complete file. Use Read with offset and limit to inspect more.`
                : '')),
      ),
    ];
  }
}

/**
 * An image file that was modified externally after the last read.
 * NOT sent to the provider (UI notification only).
 *
 * 日本語
 * 最後に読んだ後で外部から変更された画像ファイル。
 * プロバイダーには送らない（UI 通知のみ）。
 */
export class EditedImageFileAttachment extends BaseAttachment {
  readonly type = 'edited_image_file' as const;
  declare filename: string;
  declare content: string;
  /** File modification time captured after detecting the edit. （変更を検出した後に取得したファイル更新時刻） */
  declare mtime?: number;

  constructor(data: AttachmentData<EditedImageFileAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(
    ctx: AttachmentToolUseContext,
    cwd?: string,
  ): void {
    restoreReadFileState(ctx, this, this.content, cwd ?? ctx.cwd);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // UI notification only — not sent to provider.
    // UI 通知のみ — プロバイダーには送らない。
    return [];
  }
}

/**
 * A directory listing (from @mention of a directory path).
 * Normalized as a synthetic Bash ls use+result pair wrapped in
 * <system-reminder>.
 *
 * 日本語
 * ディレクトリの一覧（ディレクトリパスへの @メンションから）。
 * <system-reminder> に包んだ、Bash の ls 呼び出しと結果の合成ペアとして正規化される。
 */
export class DirectoryAttachment extends BaseAttachment {
  readonly type = 'directory' as const;
  declare path: string;
  /** Output of ls command. （ls コマンドの出力） */
  declare content: string;
  declare displayPath: string;

  constructor(data: AttachmentData<DirectoryAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [systemReminder(syntheticDirectoryListPair(this))];
  }
}

// 【補足】以下はモジュール内部のヘルパー（export していない）。
// syntheticToolPair(): 「[tool_use: ツール名 { 引数 }]」と「[tool_result: <content>…</content>]」の
// 2 行からなる、ツール呼び出しを模したテキストを作る。
function syntheticToolPair(
  toolName: string,
  params: string,
  content: string,
): string {
  return `[tool_use: ${toolName} { ${params} }]\n[tool_result: <content>\n${content}\n</content>]`;
}

function syntheticFileReadPair(attachment: FileAttachment): string {
  return syntheticToolPair(
    READ_FILE_TOOL_NAME,
    `path: "${attachment.filename}"` +
      (attachment.offset !== undefined
        ? `, offset: ${attachment.offset}`
        : '') +
      (attachment.limit !== undefined ? `, limit: ${attachment.limit}` : ''),
    attachment.content,
  );
}

// 【補足】切り詰めの注記。「ユーザーにはこの切り詰めを伝えるな」とモデルに指示している点に注意。
function truncatedFileNote(attachment: FileAttachment): ModelStreamUserMessage {
  return userMessage(
    `Note: The file ${attachment.filename} was too large and has been truncated to the first ${attachment.content.split('\n').length} lines. ` +
      `Don't tell the user about this truncation. Use ${READ_FILE_TOOL_NAME} to read more of the file if you need.`,
  );
}

function syntheticDirectoryListPair(attachment: DirectoryAttachment): string {
  return syntheticToolPair(
    SHELL_TOOL_NAME,
    `command: "ls -la ${attachment.path}"`,
    attachment.content,
  );
}

// 【補足】画像の参照元を決める。URL があれば URL を優先し、無ければ base64、
// どちらも無ければ null（呼び出し側はその画像を送らない）。
function resolveImageSource(item: {
  url?: string;
  base64?: string;
  mediaType: string;
}): ModelImageBlock['source'] | null {
  if (item.url) return { type: 'url', url: item.url };
  if (item.base64)
    return { type: 'base64', mediaType: item.mediaType, data: item.base64 };
  return null;
}
