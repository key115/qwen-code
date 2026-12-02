/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted（ホスト型ハーネス経由）セッションに送られてくる
// ユーザー入力ブロック配列（text / image / resource）を厳格に検証し、LLM へ渡す
// `Part[]`（@google/genai の入力形式）へ変換する。
// - parseHostedInput(): 入力 JSON 配列を検証して text / parts / attachments に分解する。
//   hosted-harness-session/turn.ts（プロンプト受付）や takeover-routes.ts（ユーザーメッセージの
//   claim 処理）から呼ばれる。
// - readHostedInput(): 永続化済みイベントログから input.accepted を探し、
//   リソースストアに保存された元入力を読み直して parseHostedInput() にかける
//   （hosted-harness-session/turn.ts、wake-recovery.ts から呼ばれる）。
// 不正な入力はすべて例外にする「許可リスト方式」の検証で、外部から届くデータを信用しない設計。
import type { Part } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】Hosted 入力（添付を含む）の上限サイズ 8 MiB。画像 base64 文字列長、
// 入力全体の JSON バイト長、永続化された入力リソースのバイト長の上限として共通に使う。
export const HOSTED_ATTACHMENT_INPUT_BYTES = 8 * 1024 * 1024;
// 【補足】MIME タイプが application/octet-stream の添付でも、拡張子がこの一覧にあれば
// テキストファイルとして受け付ける（ブラウザ等が MIME を判別できなかったケースの救済）。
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
// 【補足】text/* 以外でテキストとして扱ってよい MIME タイプの許可リスト。
const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-yaml',
  'application/yaml',
  'image/svg+xml',
]);

// 【補足】値が「プレーンなオブジェクト」（null・配列でない object）ならそのまま返し、
// それ以外は undefined を返す小さな型ガード的ヘルパー。unknown を安全に絞り込むために使う。
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】Hosted 入力ブロック配列を検証し、LLM 入力用に変換する。
// 戻り値:
// - text: text ブロックを改行で連結した文字列
// - attachments: 画像（inlineData）とテキスト添付（<attachment> で囲んだ text Part）
// - parts: text（空でなければ）+ attachments を並べた、そのまま LLM に送れる Part 配列
// 処理の流れ:
// 1. 配列であり 1〜100 要素であることを確認する。
// 2. 各ブロックを type ごとに検証する。キー数を厳密に比較し、余計なプロパティがあれば拒否する。
// 3. どの形にも当てはまらないブロックは例外にする。
// 4. 添付がある場合のみ、入力全体の JSON バイト長が 8 MiB 以下か確認する。
// 戻り値型を `{...}` で直接書いているのは、Java の匿名レコード的な構造型（structural typing）。
export function parseHostedInput(value: unknown): {
  text: string;
  parts: Part[];
  attachments: Part[];
} {
  if (!Array.isArray(value) || !value.length || value.length > 100)
    throw new Error('Invalid Hosted input.');
  const texts: string[] = [];
  const attachments: Part[] = [];
  for (const block of value) {
    const item = object(block);
    // 【補足】テキストブロック: { type: 'text', text: '...' } の 2 キーのみ・空文字禁止。
    // `item?.['type']` はオプショナルチェーンで、item が undefined でも例外にならず undefined になる。
    if (
      item?.['type'] === 'text' &&
      Object.keys(item).length === 2 &&
      typeof item['text'] === 'string' &&
      item['text'].length > 0
    ) {
      texts.push(item['text']);
      continue;
    }
    // 【補足】画像ブロック: { type: 'image', data: base64, mimeType } の 3 キーのみ。
    // 'image/jpg' は非標準なので 'image/jpeg' に正規化する。
    // 宣言された MIME を鵜呑みにせず、デコード後の先頭バイト（マジックナンバー）で実体を検証する:
    // - PNG: 89 50 4E 47 0D 0A 1A 0A の 8 バイト
    // - JPEG: FF D8 FF
    // - GIF: "GIF87a" / "GIF89a"
    // - WebP: "RIFF" ???? "WEBP"
    // それ以外の MIME は false となり拒否される。さらに再エンコード結果が元文字列と一致するか
    // （= 正規の base64 であるか）も確認し、不正な文字や余計なパディングを排除する。
    if (
      item?.['type'] === 'image' &&
      Object.keys(item).length === 3 &&
      typeof item['data'] === 'string' &&
      typeof item['mimeType'] === 'string'
    ) {
      const data = item['data'];
      const mimeType =
        item['mimeType'] === 'image/jpg' ? 'image/jpeg' : item['mimeType'];
      if (!data || data.length > HOSTED_ATTACHMENT_INPUT_BYTES)
        throw new Error('Invalid Hosted image.');
      const bytes = Buffer.from(data, 'base64');
      const valid =
        mimeType === 'image/png'
          ? bytes.length >= 8 &&
            bytes
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : mimeType === 'image/jpeg'
            ? bytes.length >= 3 &&
              bytes[0] === 255 &&
              bytes[1] === 216 &&
              bytes[2] === 255
            : mimeType === 'image/gif'
              ? ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))
              : mimeType === 'image/webp' &&
                bytes.length >= 12 &&
                bytes.toString('ascii', 0, 4) === 'RIFF' &&
                bytes.toString('ascii', 8, 12) === 'WEBP';
      if (!valid || bytes.toString('base64') !== data)
        throw new Error('Invalid Hosted image.');
      attachments.push({ inlineData: { data, mimeType } });
      continue;
    }
    // 【補足】テキスト添付ブロック: { type: 'resource', resource: { uri, text, mimeType } }。
    // uri は 'managed-input:///<ファイル名>' 形式に限定し、ファイル名部分を URL デコードして検証する:
    // - 空白のみ・255 文字超・'.'/'..'・スラッシュ/バックスラッシュ/制御文字（\p{Cc}）を含む名前は拒否
    //   （パストラバーサル等の防止）
    // - MIME は 'type/subtype' 形式で、text/*・TEXT_MIMES・または octet-stream + テキスト拡張子のみ許可
    // 本文に NUL 文字（\0）を含むものはバイナリとみなして拒否する。
    // 受理した添付は「Attached file "名前" (MIME):」+ <attachment> タグで囲んだテキスト Part にして
    // LLM がファイル境界を判別できるようにする。
    const resource = object(item?.['resource']);
    if (
      item?.['type'] === 'resource' &&
      Object.keys(item).length === 2 &&
      resource &&
      Object.keys(resource).length === 3 &&
      typeof resource['uri'] === 'string' &&
      resource['uri'].startsWith('managed-input:///') &&
      typeof resource['text'] === 'string' &&
      resource['text'].length > 0 &&
      !resource['text'].includes('\0') &&
      typeof resource['mimeType'] === 'string'
    ) {
      const name = decodeURIComponent(
        resource['uri'].slice('managed-input:///'.length),
      );
      const mime = resource['mimeType'];
      if (
        !name.trim() ||
        name.length > 255 ||
        name === '.' ||
        name === '..' ||
        /[/\\\p{Cc}]/u.test(name) ||
        !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(mime) ||
        !(
          mime.startsWith('text/') ||
          TEXT_MIMES.has(mime) ||
          (mime === 'application/octet-stream' &&
            TEXT_EXTENSIONS.has(name.split('.').at(-1)!.toLowerCase()))
        )
      )
        throw new Error('Invalid Hosted text attachment.');
      attachments.push({
        text: `Attached file ${JSON.stringify(name)} (${mime}):\n<attachment>\n${resource['text']}\n</attachment>`,
      });
      continue;
    }
    throw new Error('Invalid Hosted input block.');
  }
  // 【補足】添付がある場合のみ、入力全体の UTF-8 バイト長で 8 MiB 上限を確認する
  // （マルチバイト文字も正しく数えるため文字数ではなく Buffer.byteLength を使う）。
  if (
    attachments.length &&
    Buffer.byteLength(JSON.stringify(value)) > HOSTED_ATTACHMENT_INPUT_BYTES
  )
    throw new Error('Hosted attachment input exceeds 8 MiB.');
  const text = texts.join('\n');
  return {
    text,
    attachments,
    parts: [...(text ? [{ text }] : []), ...attachments],
  };
}

// 【補足】promptId に対応する入力を、セッションの永続イベントログから復元する。
// 1. コミット済みイベント（シーケンス 1〜committedSequence）から、inputId が promptId と一致する
//    最後の 'input.accepted' イベントを探す（findLast は配列を末尾から検索する ES2023 のメソッド）。
// 2. その source が 'hosted-harness' でなければ（通常の ACP 経由入力など）fallbackText をそのまま
//    1 つの text Part として返す。
// 3. Hosted 入力なら contentRef（永続リソースへの参照）を検証し、種類・スキーマ版・サイズが
//    想定どおりかを確認してから、resources.read() で本体を読み JSON として parseHostedInput() にかける。
// 戻り値型 `ReturnType<typeof parseHostedInput>` は「parseHostedInput の戻り値の型」を流用する
// TypeScript のユーティリティ型。
export async function readHostedInput(
  session: ManagedSession,
  promptId: string,
  fallbackText: string,
): Promise<ReturnType<typeof parseHostedInput>> {
  const accepted = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['inputId'] === promptId,
    );
  if (accepted?.payload['source'] !== 'hosted-harness')
    return {
      text: fallbackText,
      parts: [{ text: fallbackText }],
      attachments: [],
    };
  const ref = assertManagedSessionDurableRef(
    accepted.payload['contentRef'],
    'Hosted input',
  );
  if (
    ref.kind !== 'managed-input' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > HOSTED_ATTACHMENT_INPUT_BYTES
  )
    throw new Error('Invalid Hosted input reference.');
  return parseHostedInput(
    JSON.parse((await session.resources.read(ref)).toString('utf8')),
  );
}
