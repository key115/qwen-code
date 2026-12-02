/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: authMethods.ts の buildAuthMethods()（ACP の initialize 応答等で
// クライアントに提示する認証方式一覧を作る）と pickAuthMethodsForAuthRequired()（認証が必要な
// エラー（authRequired）を返す際に、選択中の認証タイプに合う方式だけを提示する）の単体テスト。
// 呼び出し元: acpAgent.ts と session-model-persistence.ts の RequestError.authRequired 生成箇所。
// 現状は OpenAI 互換 API キー方式（USE_OPENAI）1 つだけを広告する仕様であることを固定している。
import { describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core';
import {
  buildAuthMethods,
  pickAuthMethodsForAuthRequired,
} from './authMethods.js';

describe('ACP auth methods', () => {
  it('advertises one shared OpenAI key method', () => {
    // 【補足】広告される認証方式が OpenAI キー方式 1 件だけであること。
    const authMethods = buildAuthMethods();

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('uses the shared OpenAI method for a Responses session', () => {
    // 【補足】'openai-responses'（OpenAI Responses API）は独立した方式を持たないため、
    // 一致なし → 全方式（＝共有の OpenAI 方式）へのフォールバックになることを確認する。
    expect(pickAuthMethodsForAuthRequired('openai-responses')).toEqual(
      buildAuthMethods(),
    );
  });

  it('selects only the OpenAI method for a stored openai selection', () => {
    // 【補足】保存済みの選択が 'openai' なら、それに一致する方式だけが返る。
    const authMethods = pickAuthMethodsForAuthRequired('openai');

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('falls back to working methods for a stored discontinued Qwen OAuth selection', () => {
    // 【補足】提供終了した Qwen OAuth が設定に残っていても、利用可能な方式（OpenAI）を提示し、
    // ユーザーが認証不能で行き詰まらないことを確認する。
    const authMethods = pickAuthMethodsForAuthRequired('qwen-oauth');

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('falls back to working methods for an unknown stored selection', () => {
    // 【補足】未知の認証タイプ文字列でも空配列にはならず、全方式にフォールバックする。
    const authMethods = pickAuthMethodsForAuthRequired('not-a-real-auth-type');

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });
});
