// 【補足】このファイルの役割: チャット入力欄のテキスト・添付ファイル・画像を、マネージドエージェント API の
// 入力ブロック配列（ManagedInputBlock[]: input_text / input_file / input_image）へ変換・検証・復元する。
// - encodeManagedInput(): 送信時に呼ばれる（use-managed-chat-controller.ts, ManagedSessionsPage.tsx）。
// - isManagedInput(): 保存済みの未送信入力（pending）を復元する前の検証（ManagedSessionsPage.tsx）。
// - restoreManagedAttachments(): 送信失敗時などに添付をエディタへ戻す。
// 添付はテキストファイル（UTF-8）と PNG/JPEG/GIF/WebP 画像のみで、合計 8 MiB 以内に制限する。
import type { PromptFile, PromptImage } from '../../adapters/promptTypes';
import type { ManagedInputBlock } from './managed-agent-provider';
import type { EditorHandle } from '../../hooks/useComposerCore';

// 【補足】エンコード後の入力全体の上限（8 MiB）。TEXT_EXTENSIONS / TEXT_MIMES は、MIME が
// application/octet-stream 等でも「テキストとして受け付けてよい」拡張子・MIME の許可リスト。
const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'log',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'js',
  'jsx',
  'ts',
  'tsx',
  'py',
  'java',
  'sql',
  'sh',
  'bash',
  'rs',
  'go',
  'c',
  'h',
  'cpp',
  'toml',
  'ini',
  'properties',
  'svg',
]);
const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-yaml',
  'application/yaml',
  'image/svg+xml',
]);

// 【補足】入力ブロックを、エージェントへ転送される際の内部表現（resource / image / text）に変換する。
// isManagedInput() のサイズ上限チェックで「実際に転送される JSON のバイト数」を見積もるためだけに使う。
// ファイル名は URI 用にエンコードし、encodeURIComponent が残す !'()~ も %XX へ変換している。
// 【推測】サーバー側（Java）の変換結果とバイト数を一致させるため。
function privateBlock(block: ManagedInputBlock) {
  if (block.type === 'input_file')
    return {
      type: 'resource',
      resource: {
        uri: `managed-input:///${encodeURIComponent(block.name).replace(/[!'()~]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        mimeType: block.mime_type,
        text: block.text,
      },
    };
  if (block.type === 'input_image')
    return {
      type: 'image',
      data: block.data,
      mimeType:
        block.mime_type === 'image/jpg' ? 'image/jpeg' : block.mime_type,
    };
  return { type: 'text', text: block.text };
}

// 【補足】入力ブロック配列の厳格な型ガード。ブロック種別ごとに検証する:
// - text / input_text: キーは type と text の 2 つだけ、text は空でない文字列。
// - input_file: キーは 4 つ、ファイル名は 255 文字以内で `/` `\\` 制御文字や `.` `..` を含まない、
//   MIME はテキスト系（または octet-stream で拡張子がテキスト系）、本文は空でなく NUL を含まない。
// - input_image: キーは 3 つ、Base64 が正規形（atob→btoa で一致）で、先頭バイト（マジックナンバー）が
//   宣言された MIME（PNG/JPEG/GIF/WebP）と一致すること。
// 最後に、添付がある場合は転送表現の合計バイト数が上限以内かを確認する。atob 等の例外は false 扱い。
export function isManagedInput(value: unknown): value is ManagedInputBlock[] {
  if (!Array.isArray(value) || value.length > 100) return false;
  try {
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        return false;
      const block = item as Record<string, unknown>;
      if (block['type'] === 'input_text' || block['type'] === 'text') {
        if (
          Object.keys(block).length !== 2 ||
          typeof block['text'] !== 'string' ||
          !block['text']
        )
          return false;
      } else if (block['type'] === 'input_file') {
        const name = block['name'];
        const mime = block['mime_type'];
        if (
          Object.keys(block).length !== 4 ||
          typeof name !== 'string' ||
          !name.trim() ||
          name.length > 255 ||
          name === '.' ||
          name === '..' ||
          /[/\\\p{Cc}]/u.test(name) ||
          typeof mime !== 'string' ||
          !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(mime) ||
          !(
            mime.startsWith('text/') ||
            TEXT_MIMES.has(mime) ||
            (mime === 'application/octet-stream' &&
              TEXT_EXTENSIONS.has(name.split('.').at(-1)!.toLowerCase()))
          ) ||
          typeof block['text'] !== 'string' ||
          !block['text'] ||
          block['text'].includes('\0')
        )
          return false;
      } else if (block['type'] === 'input_image') {
        if (
          Object.keys(block).length !== 3 ||
          typeof block['data'] !== 'string' ||
          !block['data'] ||
          block['data'].length > MAX_INPUT_BYTES
        )
          return false;
        const bytes = atob(block['data']);
        if (btoa(bytes) !== block['data']) return false;
        const valid =
          block['mime_type'] === 'image/png'
            ? bytes.startsWith('\x89PNG\r\n\x1a\n')
            : block['mime_type'] === 'image/jpeg' ||
                block['mime_type'] === 'image/jpg'
              ? bytes.startsWith('\xff\xd8\xff')
              : block['mime_type'] === 'image/gif'
                ? bytes.startsWith('GIF87a') || bytes.startsWith('GIF89a')
                : block['mime_type'] === 'image/webp' &&
                  bytes.startsWith('RIFF') &&
                  bytes.slice(8, 12) === 'WEBP';
        if (!valid) return false;
      } else return false;
    }
    return (
      !value.some(
        (block) => block.type === 'input_file' || block.type === 'input_image',
      ) ||
      new TextEncoder().encode(JSON.stringify(value.map(privateBlock)))
        .length <= MAX_INPUT_BYTES
    );
  } catch {
    return false;
  }
}

// 【補足】入力欄の内容をブロック配列へ変換する非同期関数。
// 1. テキストがあれば input_text を先頭に置く。
// 2. ファイルは text が無ければ Blob を厳格な UTF-8 デコード（fatal: true）で読み、失敗したら
//    「バイナリは非対応」のエラーにする。MIME はパラメータ（;charset=...）を除いて小文字化。
// 3. 画像は image/jpg を image/jpeg に正規化し、4 形式以外は拒否。
// 4. 最後に isManagedInput() で全体を検証し、通らなければ利用者向けのエラーを投げる。
export async function encodeManagedInput(
  text: string,
  images: readonly PromptImage[] = [],
  files: readonly PromptFile[] = [],
): Promise<ManagedInputBlock[]> {
  const blocks: ManagedInputBlock[] = text
    ? [{ type: 'input_text', text }]
    : [];
  for (const file of files) {
    if (file.data && file.data.size > MAX_INPUT_BYTES)
      throw new Error(
        'Attachments and text together must fit within 8 MiB of encoded input.',
      );
    let contents = file.text;
    if (contents === undefined && file.data) {
      try {
        contents = new TextDecoder('utf-8', { fatal: true }).decode(
          await file.data.arrayBuffer(),
        );
      } catch {
        throw new Error(
          'This file is not valid UTF-8 text. PDF, Office, audio and video files are not supported.',
        );
      }
    }
    blocks.push({
      type: 'input_file',
      name: file.name,
      mime_type:
        file.media_type.split(';')[0]?.trim().toLowerCase() ||
        'application/octet-stream',
      text: contents ?? '',
    });
  }
  for (const image of images) {
    const mime =
      image.media_type === 'image/jpg' ? 'image/jpeg' : image.media_type;
    if (
      mime !== 'image/png' &&
      mime !== 'image/jpeg' &&
      mime !== 'image/gif' &&
      mime !== 'image/webp'
    )
      throw new Error('Only PNG, JPEG, GIF and WebP images are supported.');
    blocks.push({
      type: 'input_image',
      data: image.data,
      mime_type: mime,
    });
  }
  if (!isManagedInput(blocks))
    throw new Error(
      'Use a nonempty UTF-8 text file or a valid PNG, JPEG, GIF or WebP image. Attachments and text together must fit within 8 MiB of encoded input.',
    );
  return blocks;
}

// 【補足】ブロック配列からテキスト部分だけを改行で連結して取り出す（表示や再編集用）。
export function managedInputText(input: readonly ManagedInputBlock[]): string {
  return input
    .flatMap((block) =>
      block.type === 'input_text' || block.type === 'text' ? [block.text] : [],
    )
    .join('\n');
}

// 【補足】入力ブロック中の画像・ファイルをエディタの添付として復元する。
// エディタが無い、復元すべき添付が無い、または既に添付がある（ユーザーが別の添付を付けた）場合は何もしない。
export function restoreManagedAttachments(
  editor: EditorHandle | null,
  input?: readonly ManagedInputBlock[],
): void {
  if (
    !editor ||
    !input?.some(
      (block) => block.type === 'input_image' || block.type === 'input_file',
    ) ||
    editor.hasAttachments()
  )
    return;
  editor.restoreImages(
    input.flatMap((block) =>
      block.type === 'input_image'
        ? [
            {
              data: block.data,
              media_type:
                block.mime_type === 'image/jpg'
                  ? 'image/jpeg'
                  : block.mime_type,
            },
          ]
        : [],
    ),
  );
  editor.restoreFiles(
    input.flatMap((block) =>
      block.type === 'input_file'
        ? [{ name: block.name, media_type: block.mime_type, text: block.text }]
        : [],
    ),
  );
}
