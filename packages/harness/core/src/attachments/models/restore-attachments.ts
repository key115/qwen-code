/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { systemReminder } from '../message-helpers.js';
import type { FileState } from '../../utils/fileStateCache.js';
import { READ_FILE_TOOL_NAME } from '../../tools/tool-names.js';
import type { FileReadResult } from '../../tools/tools.js';
import { addLineNumbers } from '../../utils/lineNumbers.js';
import type { ToolResultContentPart } from '../../tools/tool-result-message.js';

// 【補足】このファイルの役割:
// - コンパクション（会話履歴の要約・圧縮）で消えた「以前に読んだファイルの内容」を、
//   圧縮後のコンテキストに再提示する PostCompactRestoredFilesAttachment を定義する。
// - 生成元: compression-v2/post-compact-finalize.ts（圧縮の最終段）。ツール実行途中の圧縮では
//   ctx にキューされ、generators/restore-generators.ts 経由で get-attachments.ts の
//   inter-turn 経路から取り出される。
// - 再提示は「Read ツールを呼んだ」「その結果はこうだった」という 2 つの
//   <system-reminder> の組として送る。

/**
 * Previously read files restored after context compaction.
 * Event-driven: drained from ctx.postCompactCandidates (one-shot per compact).
 * Ported from the disabled runPostCompactRestoreStage_DISABLED in
 * compression-v2/post-compact-finalize.ts.
 *
 * 日本語
 * コンテキストのコンパクション後に復元される、以前読んだファイル群。
 * イベント駆動: ctx.postCompactCandidates から取り出される（コンパクションごとに 1 回）。
 * compression-v2/post-compact-finalize.ts の、無効化された runPostCompactRestoreStage_DISABLED
 * から移植したもの。
 * 【注意: 実装との差異】現在のソースに runPostCompactRestoreStage_DISABLED という関数は
 * 見当たらない（移植元の名前として残っている記述）。
 */
export class PostCompactRestoredFilesAttachment extends BaseAttachment {
  readonly type = 'post_compact_restored_files' as const;
  // 【補足】復元するファイルごとの情報。形式は 3 通り:
  //   - referenceOnly: 大きすぎて本文を載せず「必要なら Read で読み直せ」とだけ伝える
  //   - formattedParts: ノートブック等、テキストと画像が混在する Read 結果
  //   - それ以外: formattedContent（Read の正式な出力）か、旧データなら content に行番号を付けたもの
  declare files: Array<{
    filePath: string;
    content: string;
    truncated: boolean;
    /** The file exceeded restoration limits; no file body joins the context. （ファイルが復元の上限を超えたため、本文はコンテキストに入れない） */
    referenceOnly?: boolean;
    /** Canonical model output and structured payload from the actual Read. （実際の Read による正式なモデル向け出力と構造化データ） */
    formattedContent?: string;
    /** Notebook Read output may contain interleaved text and images. （ノートブックの Read 出力は、テキストと画像が交互に並ぶことがある） */
    formattedParts?: ToolResultContentPart[];
    readResult?: FileReadResult;
    displayPath?: string;
    /** Metadata for the restored disk read; timestamp is the file's mtime. （復元のためのディスク読み込みのメタデータ。timestamp はファイルの mtime） */
    readState?: Pick<
      FileState,
      | 'timestamp'
      | 'offset'
      | 'limit'
      | 'isPartialView'
      | 'contentNotInModelContext'
    >;
  }>;

  constructor(data: AttachmentData<PostCompactRestoredFilesAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.files.length === 0) return [];
    return this.files.flatMap((file) => {
      if (file.referenceOnly) return [systemReminder(formatRestoredFile(file))];
      if (file.formattedParts !== undefined) {
        const call = systemReminder(
          `Called the ${READ_FILE_TOOL_NAME} tool with the following input: ${JSON.stringify({ file_path: file.filePath })}`,
        );
        const parts = file.formattedParts;
        // Like a normal synthetic Read result, preserve image blocks instead
        // of JSON-encoding their base64 into model-visible text.
        // 通常の合成 Read 結果と同様に、画像ブロックの base64 を JSON 化して
        // モデルが見るテキストに混ぜるのではなく、画像ブロックのまま保持する。
        const result = parts.some((part) => part.type === 'image')
          ? {
              role: 'user' as const,
              content: parts.map((part) =>
                part.type === 'text'
                  ? {
                      ...part,
                      text: `<system-reminder>\n${part.text}\n</system-reminder>`,
                    }
                  : { ...part },
              ),
            }
          : systemReminder(
              `Result of calling the ${READ_FILE_TOOL_NAME} tool:\n${JSON.stringify(parts)}`,
            );
        return [call, result];
      }
      // 【補足】formatRestoredFile() の 1 行目が「呼び出し」、残りが「結果」。
      // `[call, ...result]` は先頭要素と残りの配列に分ける分割代入。
      const [call, ...result] = formatRestoredFile(file).split('\n');
      return [systemReminder(call), systemReminder(result.join('\n'))];
    });
  }
}

/** Keep the file wording separate from the unchanged attachment envelope. （ファイルの文面を、変わらない添付の外枠とは分けて保つ） */
// 【補足】復元ファイル 1 件分の文面（「Read を呼んだ」＋「結果」）を作る。
// export されているが、現時点で src 内の他ファイルからの利用は見当たらない（このファイル内でのみ使用）。
export function formatRestoredFile(
  file: Pick<
    PostCompactRestoredFilesAttachment['files'][number],
    'filePath' | 'content' | 'truncated' | 'referenceOnly' | 'formattedContent'
  >,
): string {
  if (file.referenceOnly) {
    return `Note: ${file.filePath} was read before the last conversation was summarized, but the contents are too large to include. Use ${READ_FILE_TOOL_NAME} tool if you need to access it.`;
  }
  // Legacy transcripts lack formattedContent. Fresh restores always use Read's output.
  // 旧いトランスクリプトには formattedContent が無い。新しい復元では常に Read の出力を使う。
  const content =
    file.formattedContent ??
    (file.content
      ? addLineNumbers({ content: file.content, startLine: 1 })
      : '<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>');
  const pair =
    `Called the ${READ_FILE_TOOL_NAME} tool with the following input: ${JSON.stringify({ file_path: file.filePath })}\n` +
    `Result of calling the ${READ_FILE_TOOL_NAME} tool:\n${content}`;
  return `${pair}${file.truncated ? '\n[Truncated]' : ''}`;
}
