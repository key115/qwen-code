/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが入力したテキスト・画像・添付ファイルを、デーモンへ送る
// プロンプトのコンテンツブロック配列（ACP の PromptContentBlock[]: text / image / resource）に変換する。
// 主な呼び出し元: daemon/session/actions.ts のプロンプト送信処理（添付をアップロードできない場合の
// インライン送信、アップロード成功後のテキスト差し替えなど）。公開 API としても再エクスポートされる。
import type { PromptContentBlock } from '@qwen-code/sdk/daemon';
import type { DaemonPromptFile, DaemonPromptImage } from './types.js';

// 【補足】添付名から `attachment:///<URL エンコード済み名>` 形式の URI を作る。
// actions.ts ではアップロード後の attachmentId を渡して URI 化することもある。
export function attachmentUriForName(name: string): string {
  return `attachment:///${encodeURIComponent(name)}`;
}

// 【補足】本文の末尾に、添付 URI を `@attachment:///...` というトークン行として追記する。
// 例: text="見て", uris=["attachment:///a.txt"] → "見て\n\n@attachment:///a.txt"
// 添付が無い場合、または先頭が `/`（スラッシュコマンド）の場合は本文をそのまま返す。
// 本文が空白のみならトークン行だけを返す。
export function withAttachmentTokens(
  text: string,
  attachmentUris: readonly string[],
): string {
  if (attachmentUris.length === 0 || text.trimStart().startsWith('/')) {
    return text;
  }
  const tokenText = attachmentUris.map((uri) => `@${uri}`).join('\n');
  return text.trim().length > 0
    ? `${text.trimEnd()}\n\n${tokenText}`
    : tokenText;
}

// 【補足】Base64 文字列（`data:image/png;base64,...` 形式の data URL でも、生の Base64 でも可）の
// 画像データをデコードして Blob（ブラウザのバイナリオブジェクト）にする。
// actions.ts で session.uploadAttachment() に渡すために使う。
// MIME タイプは mimeType → mediaType → media_type の順で探し、無ければ 'image/*'。
// 【補足】`??` は null/undefined のときだけ右辺を使う演算子（|| と違い空文字や 0 は通す）。
export function daemonPromptImageToBlob(image: DaemonPromptImage): Blob {
  const comma = image.data.indexOf(',');
  const encoded =
    image.data.startsWith('data:') && comma >= 0
      ? image.data.slice(comma + 1)
      : image.data;
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], {
    type: image.mimeType ?? image.mediaType ?? image.media_type ?? 'image/*',
  });
}

// 【補足】テキスト・画像・ファイルをまとめて PromptContentBlock[] に変換するメイン関数。
// 生成順: [0] トークン行付きテキスト → 画像ブロック群 → resource ブロック群（ファイル本文を埋め込み）。
// ファイルの text が未取得（undefined）なら TypeError を投げる（バイナリ等で中身を読めなかった場合）。
// 【補足】`= []` は引数のデフォルト値（Java のオーバーロードの代わりに使える）。
export function toDaemonPromptContent(
  text: string,
  images: readonly DaemonPromptImage[] = [],
  files: readonly DaemonPromptFile[] = [],
): PromptContentBlock[] {
  // Token lines keep a visible trace in the daemon-recorded transcript
  // (which stores text blocks only). Slash commands resolve attachment blocks
  // separately from their expanded text, so they do not need token lines.
  //
  // 日本語
  // トークン行は、デーモンが記録するトランスクリプト（テキストブロックしか保存しない）に
  // 添付があったことの目に見える痕跡を残すためのもの。スラッシュコマンドは添付ブロックを
  // 展開後テキストとは別に解決するので、トークン行は不要。
  const withTokens = withAttachmentTokens(
    text,
    files.map((file) => attachmentUriForName(file.name)),
  );
  const prompt: PromptContentBlock[] = [{ type: 'text', text: withTokens }];

  for (const image of images) {
    const mimeType = image.mimeType ?? image.mediaType ?? image.media_type;
    // Omit 'image/*' (unknown type) to preserve legacy behavior where
    // untyped images are sent without mimeType to the daemon.
    // 'image/*'（種類不明）は省略する。型の無い画像は mimeType なしでデーモンに送るという
    // 従来の挙動を維持するため。
    if (mimeType && mimeType !== 'image/*') {
      prompt.push({
        type: 'image',
        data: image.data,
        mimeType,
      });
    } else {
      prompt.push({
        type: 'image',
        data: image.data,
      });
    }
  }

  for (const file of files) {
    if (file.text === undefined) {
      throw new TypeError(
        `File attachment content is unavailable: ${file.name}`,
      );
    }
    const mimeType = file.mimeType ?? file.mediaType ?? file.media_type;
    prompt.push({
      type: 'resource',
      resource: {
        uri: attachmentUriForName(file.name),
        // 【補足】条件付きスプレッド: mimeType があるときだけ mimeType プロパティを追加する。
        ...(mimeType ? { mimeType } : {}),
        text: file.text,
      },
    });
  }

  return prompt;
}
