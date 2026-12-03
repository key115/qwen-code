/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { RUNTIME_SNAPSHOT_PREFIX } from '@qwen-code/qwen-code-core';
import {
  DISCONTINUED_MESSAGES,
  isDiscontinuedModel,
  parseAcpModelId,
  QWEN_OAUTH_AUTH_TYPE,
  RUNTIME_PREFIX,
} from './discontinuedModel.js';

// 【補足】このファイルの役割: discontinuedModel.ts（提供終了した Qwen OAuth 無料枠モデルの判定）のテスト。
// ACP サーバーはモデル ID を `モデルID(認証種別)` 形式で送り、ランタイムスナップショットには
// さらに `$runtime|認証種別|` が前置される。この文字列の分解（parseAcpModelId）と、
// 「提供終了扱いにするか」の判定（isDiscontinuedModel）を具体的な ID で検証する。
// 判定を誤ると、使えるモデルが UI から消えたり、逆に使えないモデルが選べてしまったりする。
// 呼び出し元: webview/providers/WebViewProvider.ts、webview/EmbeddedApp.tsx。

// 【補足】webview バンドルは core を import できないため RUNTIME_PREFIX を複製している。
// core 側の定数が変わったときに気付けるよう、両者が一致することをここで固定する（同期漏れ検知テスト）。
describe('RUNTIME_PREFIX', () => {
  it('stays in sync with core RUNTIME_SNAPSHOT_PREFIX', () => {
    expect(RUNTIME_PREFIX).toBe(RUNTIME_SNAPSHOT_PREFIX);
  });
});

// 【補足】parseAcpModelId: 末尾の `(認証種別)` だけを取り外して baseModelId / authType に分け、
// 先頭が `$runtime|` なら isRuntime=true にする。中間にある括弧は残す（末尾に固定した正規表現で処理）ことや、
// 前後の空白を除去することも確認している。
describe('parseAcpModelId', () => {
  it('extracts authType and base model id from a registry entry', () => {
    expect(parseAcpModelId('qwen3-coder-plus(qwen-oauth)')).toEqual({
      baseModelId: 'qwen3-coder-plus',
      authType: 'qwen-oauth',
      isRuntime: false,
    });
  });

  it('marks runtime snapshots and still strips the trailing wrapper', () => {
    expect(
      parseAcpModelId('$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)'),
    ).toEqual({
      baseModelId: '$runtime|qwen-oauth|qwen3-coder-plus',
      authType: 'qwen-oauth',
      isRuntime: true,
    });
  });

  it('preserves inner parens and only strips the anchored trailing wrapper', () => {
    expect(parseAcpModelId('foo(bar)(openai)')).toEqual({
      baseModelId: 'foo(bar)',
      authType: 'openai',
      isRuntime: false,
    });
  });

  it('returns the raw id when no trailing wrapper is present', () => {
    expect(parseAcpModelId('plain-model-id')).toEqual({
      baseModelId: 'plain-model-id',
      isRuntime: false,
    });
  });

  it('trims surrounding whitespace before parsing', () => {
    expect(parseAcpModelId('  gpt-4(openai)  ')).toEqual({
      baseModelId: 'gpt-4',
      authType: 'openai',
      isRuntime: false,
    });
  });
});

// 【補足】isDiscontinuedModel: 「qwen-oauth 認証」かつ「ランタイムスナップショットではない」登録済みモデルだけを
// 提供終了とみなす。ランタイムスナップショット、他のプロバイダー、空・非文字列、括弧なしの ID は false。
// `undefined as unknown as string` は型チェックを回避して不正な値を渡すための二段キャスト（実行時の頑健性の確認用）。
describe('isDiscontinuedModel', () => {
  it('flags a non-runtime Qwen OAuth registry entry as discontinued', () => {
    expect(isDiscontinuedModel('qwen3-coder-plus(qwen-oauth)')).toBe(true);
  });

  it('does NOT flag a runtime Qwen OAuth snapshot as discontinued', () => {
    expect(
      isDiscontinuedModel('$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)'),
    ).toBe(false);
  });

  it('does NOT flag other providers', () => {
    expect(isDiscontinuedModel('gpt-4(openai)')).toBe(false);
    expect(isDiscontinuedModel('claude-sonnet-4-6(anthropic)')).toBe(false);
    expect(isDiscontinuedModel('gemini-2.5-pro(gemini)')).toBe(false);
  });

  it('returns false for empty / non-string ids', () => {
    expect(isDiscontinuedModel('')).toBe(false);
    expect(isDiscontinuedModel(undefined as unknown as string)).toBe(false);
    expect(isDiscontinuedModel(null as unknown as string)).toBe(false);
  });

  it('returns false when the wrapper is absent (defensive)', () => {
    expect(isDiscontinuedModel('qwen3-coder-plus')).toBe(false);
  });
});

// 【補足】UI に表示するバッジ・説明・ブロック時エラー文言の内容を確認する（提供終了日 2026-04-15 を含むこと等）。
describe('DISCONTINUED_MESSAGES', () => {
  it('exposes the three user-facing strings', () => {
    expect(DISCONTINUED_MESSAGES.badge).toBe('(Discontinued)');
    expect(DISCONTINUED_MESSAGES.description).toMatch(/Discontinued/);
    expect(DISCONTINUED_MESSAGES.blockedError).toContain('2026-04-15');
  });
});

// 【補足】ACP サーバー側がエンコードに使う認証種別の文字列と一致しなければ判定が常に外れるため、値を固定する。
describe('QWEN_OAUTH_AUTH_TYPE', () => {
  it('matches the encoded value used by the ACP server', () => {
    expect(QWEN_OAUTH_AUTH_TYPE).toBe('qwen-oauth');
  });
});
