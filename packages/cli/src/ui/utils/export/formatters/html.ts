/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/export html`（`/export` の既定形式）の出力を担うフォーマッター。
// 処理の流れ:
//   1. toHtml() が元の会話レコードと正規化済みデータから「エクスポート用トランスクリプト文書」
//      （export-transcript-document.ts の V1/V2 形式。描画用に整えた JSON 構造）を組み立てる。
//   2. renderExportTranscriptDocumentToHtml() がスキーマ・レンダラーのバージョンと上限値を検証する。
//   3. @qwen-code/web-templates がビルド時に生成した HTML テンプレートへ、CSP 用 nonce と
//      文書 JSON（<script id="transcript-document"> の中身）を埋め込み、単一 HTML ファイルにする。
// 実際の描画はブラウザ側でテンプレート内の JS が JSON を読み取って行う（サーバー側で HTML を組み立てない）。
// 呼び出し元: packages/cli/src/ui/commands/exportCommand.ts の exportSessionAction()（format: 'toHtml'）、
// packages/cli/src/serve/server/session-export.ts の EXPORT_FORMATS。

import type { ExportSessionData } from '../types.js';
import { randomBytes } from 'node:crypto';
import {
  EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION,
  EXPORT_TRANSCRIPT_HTML_TEMPLATE,
  EXPORT_TRANSCRIPT_RENDERER_LIMITS,
  EXPORT_TRANSCRIPT_RENDERER_VERSION,
} from '@qwen-code/web-templates';
import {
  assertExportTranscriptDocumentV1,
  assertExportTranscriptDocumentV2,
  createExportTranscriptDocumentV1,
  createExportTranscriptDocumentV2,
  EXPORT_TRANSCRIPT_LIMITS_V1,
  type ExportTranscriptDocumentV1,
  type ExportTranscriptDocumentV2,
} from '../export-transcript-document.js';
import { escapeJsonForHtmlScriptData } from '../html-script-data.js';

// 【補足】任意のテンプレート文字列の <script id="transcript-document"> 要素の中身を、
// document を JSON 化したもので置き換える。index.ts から公開 API として再エクスポートされている。
export function injectDocumentIntoHtmlTemplate(
  template: string,
  document: unknown,
): string {
  return injectJsonScript(template, 'transcript-document', document);
}

// 【補足】組み立て済みのトランスクリプト文書を検証してから HTML 文字列にする。
// 検証項目（いずれかに失敗すると Error を投げ、壊れた/互換性のない HTML を出力しない）:
//   - schemaVersion がテンプレート（ブラウザ側レンダラー）の対応上限を超えていないか
//   - assertExportTranscriptDocumentV1/V2 で文書構造そのものが正しいか
//   - 文書に記録された rendererVersion が、同梱テンプレートのバージョンと一致するか
//   - CLI 側（EXPORT_TRANSCRIPT_LIMITS_V1）とテンプレート側の上限値（ブロック数・バイト数）が一致するか
//     （両パッケージのビルドがずれていないことの確認）
// 引数の型 `A | B` はユニオン型。schemaVersion の値で V1/V2 を判別して処理を分けている。
export function renderExportTranscriptDocumentToHtml(
  document: ExportTranscriptDocumentV1 | ExportTranscriptDocumentV2,
): string {
  if (document.schemaVersion > EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION) {
    throw new Error(
      `Export transcript schema version ${document.schemaVersion} exceeds the renderer ceiling of ${EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION}.`,
    );
  }
  if (document.schemaVersion === 1) {
    assertExportTranscriptDocumentV1(document);
  } else {
    assertExportTranscriptDocumentV2(document);
  }
  if (document.rendererVersion !== EXPORT_TRANSCRIPT_RENDERER_VERSION) {
    throw new Error('Export transcript renderer version mismatch.');
  }
  if (
    EXPORT_TRANSCRIPT_RENDERER_LIMITS.maxBlocks !==
      EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks ||
    EXPORT_TRANSCRIPT_RENDERER_LIMITS.maxEnvelopeBytes !==
      EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes
  ) {
    throw new Error('Export transcript renderer limits mismatch.');
  }
  // 【補足】CSP（Content Security Policy）の nonce を出力ごとに乱数（16 バイト）で生成する。
  // テンプレート内の許可されたスクリプト/スタイルだけが実行され、会話内容に紛れ込んだ
  // スクリプトは実行されないようにするための防御。
  const nonce = randomBytes(16).toString('base64url');
  const template = injectDocumentNonce(EXPORT_TRANSCRIPT_HTML_TEMPLATE, nonce);
  return injectDocumentIntoHtmlTemplate(template, document);
}

// 【補足】テンプレート中のプレースホルダー `__EXPORT_NONCE__` をすべて実際の nonce に置換する。
// プレースホルダーが無いテンプレートは CSP が機能しないため、黙って続行せずエラーにする。
function injectDocumentNonce(template: string, nonce: string): string {
  if (!template.includes('__EXPORT_NONCE__')) {
    throw new Error('Export HTML template is missing its CSP nonce slot.');
  }
  return template.replaceAll('__EXPORT_NONCE__', nonce);
}

// 【補足】`id="<elementId>"` を持つ <script> 要素の開始タグ末尾 `>` から `</script>` までを、
// data の JSON 文字列で丸ごと置き換える。HTML パーサーは使わず indexOf による文字列探索で行う。
// escapeJsonForHtmlScriptData() は `</script` を `<\/script` に、`<`・`>`・`&` を `\u003c` 形式（JSON の Unicode エスケープ）へ置換し、
// 会話内容に含まれる文字列で <script> 要素が途中終了する（HTML インジェクション）のを防ぐ。
// 置換結果は template.slice で前後を連結して作る（String.replace の置換文字列だと JSON 中の `$&` 等が
// 特殊パターンとして解釈されてしまうが、slice による連結ならその心配がない）。
function injectJsonScript(
  template: string,
  elementId: string,
  data: unknown,
): string {
  const jsonData = JSON.stringify(data);
  const escapedJsonData = escapeJsonForHtmlScriptData(jsonData);
  const idAttribute = `id="${elementId}"`;
  const idIndex = template.indexOf(idAttribute);
  if (idIndex === -1) {
    throw new Error(`Export HTML template is missing ${elementId}.`);
  }
  const openTagEnd = template.indexOf('>', idIndex);
  if (openTagEnd === -1) {
    throw new Error(`Export HTML template has an invalid ${elementId} tag.`);
  }
  const closeTagStart = template.indexOf('</script>', openTagEnd);
  if (closeTagStart === -1) {
    throw new Error(`Export HTML template has an unclosed ${elementId} tag.`);
  }
  return `${template.slice(0, openTagEnd + 1)}${escapedJsonData}${template.slice(closeTagStart)}`;
}

/**
 * Converts ExportSessionData to HTML format.
 *
 * 日本語
 * ExportSessionData を HTML 形式に変換する。
 * 【補足】他の形式と違い、正規化済みデータに加えて元の会話レコード（originalRecords、
 * チャット記録 JSONL の生レコード列）も受け取る。HTML 用の文書はブロック列を元レコードから直接
 * 投影して組み立て、sessionData は開始時刻とメタデータにだけ使うため。`readonly unknown[]` は「変更不可・要素型未確定の配列」。
 * EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION（web-templates の生成コードの定数、現在 2）が 1 なら
 * V1 文書、それ以外なら V2 文書を作る。テンプレート側が対応する最新スキーマに合わせるための分岐。
 */
export function toHtml(
  sessionData: ExportSessionData,
  originalRecords: readonly unknown[],
): string {
  const options = {
    rendererVersion: EXPORT_TRANSCRIPT_RENDERER_VERSION,
    exportedAt: sessionData.metadata?.exportTime ?? new Date().toISOString(),
  };
  const document =
    EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION === 1
      ? createExportTranscriptDocumentV1(originalRecords, sessionData, options)
      : createExportTranscriptDocumentV2(originalRecords, sessionData, options);
  return renderExportTranscriptDocumentToHtml(document);
}
