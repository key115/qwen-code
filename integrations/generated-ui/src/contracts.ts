/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
/* eslint-disable import/no-internal-modules -- Noble exposes hashing through public subpath exports, not its root. */
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
/* eslint-enable import/no-internal-modules */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

// 【補足】このファイルの役割: MCP サーバー（Node 側）と App（ブラウザ側）の両方が共有する「契約」。
// - generated_ui_show の入力スキーマ（showInputSchema）と、ツール結果に埋め込むドキュメント形式（documentSchema）
// - サーバー側で結果を作る createShowResult()（src/mcp.ts から呼ばれる）
// - App 側で受け取った結果を検証する parseToolResult()（src/app/controller.ts の ViewController.receive() から呼ばれる）
// ドキュメント内容の SHA-256 ハッシュを documentId にし、App 側で再計算して一致を確かめることで、
// 途中で改ざん・破損した結果を描画しないようにしている。
// （上の eslint-disable/enable は、@noble/hashes がサブパス export でしか API を公開していないための例外指定）

// 【補足】App リソースの URI。APP_URI は手動インストール版拡張（従来互換）、BUNDLED_APP_URI は Qwen Code 同梱版。
// META_KEY はツール結果の _meta の中でドキュメント本体を入れるキー名。
// MAX_RESULT_* はツール結果全体（JSON 文字列化後）の文字数・UTF-8 バイト数の上限。
export const APP_URI = 'ui://generated-ui/view-v1.html';
export const BUNDLED_APP_URI = 'ui://qwen-code-generated-ui/view-v1.html';
export const META_KEY = 'qwen/generated-ui';
export const MAX_RESULT_CHARS = 24_000;
export const MAX_RESULT_BYTES = 24_000;
/** Names one card for its saved view state; not part of the document hash. （カードの保存状態をひも付ける ID。ドキュメントのハッシュ計算には含めない） */
export const CARD_ID = /^gc_[A-Za-z0-9_-]{16,64}$/;
// 【補足】CARD_ID は "gc_" + URL-safe Base64 の 16〜64 文字（mintCardId() が作る形式）。
// NON_BLANK_TEXT は「空白やゼロ幅文字（ZWNJ/ZWJ）以外を 1 文字でも含む」判定用。見た目が空のタイトル/要約を弾く。
const NON_BLANK_TEXT = /[^\s\u200c\u200d]/u;
const textSchema = z.string({
  error: (issue) =>
    issue.code === 'invalid_type' ? 'Expected text.' : undefined,
});

// 【補足】generated_ui_show の入力スキーマ。各フィールドの文字数上限は README の表と一致する。
// revises は任意（optional）で、過去カードの cardId を渡すと「そのカードを置き換える新カード」として扱われる。
// .strict() は未知のキーを拒否する指定（Java で言えば余計なプロパティを許さないデシリアライズ設定）。
export const showInputSchema = z
  .object({
    title: textSchema.min(1).max(120),
    summary: textSchema.min(1).max(2000),
    html: textSchema.min(1).max(12_000),
    css: textSchema.max(6000),
    javascript: textSchema.max(12_000),
    revises: z
      .string({ error: 'Expected the cardId of an earlier card.' })
      .regex(CARD_ID, 'Expected the cardId of an earlier card.')
      .optional(),
  })
  .strict();

// 【補足】z.infer はスキーマから TypeScript の型を自動生成する。スキーマと型を二重管理しなくて済む。
export type ShowInput = z.infer<typeof showInputSchema>;

// 【補足】ツール結果の _meta に入る「ドキュメント」本体のスキーマ。入力 + schemaVersion + documentId（"g1_" + SHA-256 の 16 進）
// + cardId。App はこれを読んで HTML/CSS/JS を描画・実行する。
export const documentSchema = showInputSchema.extend({
  schemaVersion: z.literal(1),
  documentId: z.string().regex(/^g1_[0-9a-f]{64}$/),
  // Results recorded before card ids existed have none and do not persist.
  // カード ID 導入前に記録された結果には cardId が無く、状態は保存されない。
  cardId: z.string().regex(CARD_ID).optional(),
});

export type GeneratedDocument = z.infer<typeof documentSchema>;

// 【補足】structuredContent（ホストやモデルから見える構造化結果）に載せる公開部分。
// HTML/CSS/JS は含めず、識別子・タイトル・要約・cardId だけにしている。
const publicResultSchema = documentSchema.pick({
  schemaVersion: true,
  documentId: true,
  title: true,
  summary: true,
  cardId: true,
});

// 【補足】App 側で受け取ったツール結果全体の形。content はちょうど 1 要素のテキスト（タプル型）でなければならず、
// isError が付く場合は false のみ許す。parseToolResult() で使う。
const resultSchema = z
  .object({
    content: z.tuple([
      z.object({ type: z.literal('text'), text: z.string() }).strict(),
    ]),
    structuredContent: publicResultSchema,
    _meta: z.object({ [META_KEY]: documentSchema }).strict(),
    isError: z.literal(false).optional(),
  })
  .strict();

// 【補足】ハッシュ計算用の正規化シリアライズ。キー順を固定し、revises/cardId は含めない。
// そのため「同じ内容のカード」は同じ documentId になる（カード単位の区別は cardId が担う）。
export function serializeDocument(input: ShowInput): string {
  return JSON.stringify({
    schemaVersion: 1,
    title: input.title,
    summary: input.summary,
    html: input.html,
    css: input.css,
    javascript: input.javascript,
  });
}

export function hashDocument(input: ShowInput): string {
  return `g1_${bytesToHex(sha256(utf8ToBytes(serializeDocument(input))))}`;
}

// 【補足】暗号論的乱数 16 バイトから cardId を作る。Base64 の "+" "/" を "-" "_" に置換し末尾 "=" を落として
// URL-safe 形式にする（例: gc_q3Zx...）。作るたびに異なるので、同じ内容のカードでも状態を別々に保存できる。
function mintCardId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `gc_${base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

// 【補足】結果オブジェクトを JSON 化して、24,000 文字かつ 24,000 UTF-8 バイト以内かを確認する。
// 日本語などマルチバイト文字は 1 文字で 3 バイトになるため、文字数とバイト数の両方を見ている。
// 作成時（createShowResult）と受信時（parseToolResult）の両方で呼ばれる。
function checkResultBudget(value: unknown): void {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error('Invalid generated view result.');
  }
  if (
    serialized === undefined ||
    serialized.length > MAX_RESULT_CHARS ||
    utf8ToBytes(serialized).byteLength > MAX_RESULT_BYTES
  ) {
    throw new Error('Generated view result exceeds its 24,000-byte budget.');
  }
}

// 【補足】タイトル/要約から制御文字（Cc）・書式文字（Cf。双方向制御や不可視文字）・行/段落区切り（Zl/Zp）を除去する。
// ただし改行・タブ・ZWNJ/ZWJ（絵文字結合や一部言語の表記に必要）は残す。
// 不可視文字で表示内容を偽装・並べ替えされる攻撃を防ぐ目的。
function sweep(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    ['\n', '\t', '\u200c', '\u200d'].includes(character) ? character : '',
  );
}

// 【補足】ツール結果の content（テキスト）に入れる「読めるフォールバック」。App を描画できないクライアントや
// モデル自身が読む文字列で、タイトルと要約を改行でつないだもの。
function summaryText(input: ShowInput): string {
  return sweep(`${input.title}\n${input.summary}`);
}

// 【補足】generated_ui_show の入力から MCP ツール結果（CallToolResult）を作る。src/mcp.ts のツールハンドラーから呼ばれる。
// 手順:
//   1. スキーマ検証（不正なら例外 → mcp.ts で INVALID_DOCUMENT として返す）
//   2. タイトル/要約を sweep() し、空に見えるなら拒否
//   3. ハッシュ（documentId）と新しい cardId を付けたドキュメントを作る
//   4. content（読めるテキスト）/ structuredContent（公開情報）/ _meta（App 用の全文）の 3 か所に詰める
//   5. サイズ予算を超えていないか確認
export function createShowResult(input: unknown): CallToolResult {
  const parsed = showInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error('Invalid generated view document.');
  }
  // Sanitize once so the readable fallback, structuredContent and the hashed
  // snapshot all carry the same inert title/summary.
  //
  // 日本語
  // サニタイズは 1 回だけ行い、読めるフォールバック・structuredContent・ハッシュ対象のスナップショットの
  // すべてが同じ無害なタイトル/要約を持つようにする（parseToolResult() の一致チェックが通るために必要）。
  const data: ShowInput = {
    ...parsed.data,
    title: sweep(parsed.data.title),
    summary: sweep(parsed.data.summary),
  };
  if (!NON_BLANK_TEXT.test(data.title) || !NON_BLANK_TEXT.test(data.summary)) {
    throw new Error('Invalid generated view document.');
  }
  const document: GeneratedDocument = {
    schemaVersion: 1,
    documentId: hashDocument(data),
    cardId: mintCardId(),
    ...data,
  };
  const result: CallToolResult = {
    content: [{ type: 'text', text: summaryText(document) }],
    structuredContent: {
      schemaVersion: document.schemaVersion,
      documentId: document.documentId,
      title: document.title,
      summary: document.summary,
      cardId: document.cardId,
    },
    _meta: { [META_KEY]: document },
  };
  checkResultBudget(result);
  return result;
}

// 【補足】App（iframe）側で、ホストから届いたツール結果を検証してドキュメントを取り出す。
// src/app/controller.ts の ViewController.receive() から呼ばれる。次の全条件を満たさないと例外にする:
//   - サイズ予算内で resultSchema に合う
//   - documentId がドキュメント内容の再計算ハッシュと一致（改ざん・破損検出）
//   - structuredContent と _meta のタイトル/要約/ID が一致し、content のテキストも summaryText() と一致
//   - タイトル/要約が空でなく、sweep() 済み（不可視文字を含まない）
// 例外になった場合、App はカードを描画せずエラー表示に切り替える。
export function parseToolResult(value: unknown): GeneratedDocument {
  checkResultBudget(value);
  const parsed = resultSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('Invalid or unsupported generated view result.');
  }
  const result = parsed.data;
  const document = result._meta[META_KEY];
  const summary = result.structuredContent;
  if (
    hashDocument(document) !== document.documentId ||
    summary.documentId !== document.documentId ||
    summary.title !== document.title ||
    summary.summary !== document.summary ||
    // Results recorded before revisions name no card in structured content.
    // （revises 機能の導入前に記録された結果は structuredContent に cardId を持たないので、その場合は比較しない）
    (summary.cardId !== undefined && summary.cardId !== document.cardId) ||
    !NON_BLANK_TEXT.test(document.title) ||
    !NON_BLANK_TEXT.test(document.summary) ||
    sweep(document.title) !== document.title ||
    sweep(document.summary) !== document.summary ||
    result.content[0].text !== summaryText(document)
  ) {
    throw new Error('Generated view snapshot does not match its identity.');
  }
  return document;
}
