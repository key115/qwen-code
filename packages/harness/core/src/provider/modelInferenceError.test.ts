/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelInferenceError.ts の classifyClientError() を検証するユニットテスト。
// classifyClientError() は、LLM API 呼び出しで発生したエラー（HTTP エラー・通信エラー等）を
// 'prompt_too_long'（入力が長すぎる＝PTL）、'auth'、'quota_exhausted'、'invalid_request' などの「種類（kind）」に分類する。
// 特に 'prompt_too_long' は重要で、compression-v2/ptl-retry.ts や fork-compact.ts がこの kind を見て
// 「会話履歴を圧縮（compaction）して再試行する」判断をする。プロバイダーごとにエラー文言がバラバラなので、
// 様々な表現を PTL と正しく判定できること、逆に無関係なエラーを PTL と誤判定しないことを確認している。
// 主な呼び出し元: provider/modelStreamResponseFactory.ts、provider/impl/customModelProvider.ts、provider/qoder/qoderProvider.ts。
import { describe, expect, it } from 'vitest';
import { ClientError } from '../client/clientError.js';
import { classifyClientError } from './modelInferenceError.js';

describe('Provider prompt-too-long classification', () => {
  // 【補足】ClientError 以外のエラー（素の Error・文字列・status だけ持つオブジェクト）も、
  // メッセージ文言または HTTP 413（Payload Too Large）から PTL と判定できることを確認。
  it.each([new Error('Too many tokens'), 'Prompt is too long', { status: 413 }])(
    'normalizes unclassified transport failures before consumption: %s', (error) => {
      expect(classifyClientError(error).kind).toBe('prompt_too_long');
    },
  );
  // 【補足】各社 API が返す「長すぎる」系メッセージの実例一覧。HTTP 400（汎用の不正リクエスト）でも、
  // 本文の文言から PTL へ格上げされることを確認する。新しいプロバイダーの文言を追加したらここにも追加する想定。
  it.each([
    'Too many tokens in request',
    'Request payload size exceeds the limit',
    'Input tokens exceed the configured limit of 922000 tokens',
    'Prompt is too long',
    'Prompt exceeds max length',
    'Input is too long',
    'Maximum context length exceeded',
    'Content too large for model',
    'Range of input length should be [1, 983616]',
    'INVALID_ARGUMENT: requested token count is invalid',
  ])('classifies message: %s', (message) => {
    expect(classifyClientError(new ClientError(message, { statusCode: 400 })).kind)
      .toBe('prompt_too_long');
  });

  // 【補足】ClientError 自体のメッセージは汎用的（'Request failed'）でも、レスポンス本文（responseBody）の
  // JSON 内 error.message を読んで PTL と判定すること、さらに code・status・requestId（障害調査用の情報）が結果に残ることを確認。
  it('uses the upstream error.message and preserves diagnostic fields', () => {
    expect(classifyClientError(new ClientError('Request failed', {
      statusCode: 400,
      requestId: 'request-id',
      responseBody: JSON.stringify({ error: {
        code: 'invalid_parameter_error', message: 'Range of input length should be [1, 983616]',
      } }),
    }))).toMatchObject({ kind: 'prompt_too_long', status: 400,
      code: 'invalid_parameter_error', requestId: 'request-id' });
  });

  // 【補足】明示的なエラーコード（insufficient_quota → 残高不足、authentication_error → 認証）は、
  // メッセージ文言（'Too many tokens'）より優先されることを確認。文言だけ見て PTL と誤判定し、無駄に圧縮・再試行するのを防ぐため。
  it('keeps explicit quota and authentication classifications ahead of text', () => {
    for (const [code, kind] of [['insufficient_quota', 'quota_exhausted'], ['authentication_error', 'auth']]) {
      expect(classifyClientError(new ClientError('Too many tokens', { code, statusCode: 400 })).kind).toBe(kind);
    }
  });

  // 【補足】文言にキーワードが無くても、PTL を意味するワイヤー上のエラーコード（context_length_exceeded）や HTTP 413 で PTL と判定できることを確認。
  it('classifies explicit PTL wire codes and HTTP 413 without keywords', () => {
    expect(classifyClientError(new ClientError('Rejected', { code: 'context_length_exceeded', statusCode: 400 })).kind).toBe('prompt_too_long');
    expect(classifyClientError(new ClientError('Rejected', { statusCode: 413 })).kind).toBe('prompt_too_long');
  });

  // 【補足】PTL と無関係な 400 エラー（ツールスキーマ不正など）は invalid_request のまま残ることを確認（誤検知の防止）。
  it('keeps unrelated validation failures as invalid_request', () => {
    expect(classifyClientError(new ClientError('Invalid tool schema', { statusCode: 400 })).kind).toBe('invalid_request');
  });
});
