/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK の daemon 用 ACP トランスポート共通ユーティリティ
// （src/daemon/acpTransportUtils.ts）の単体テスト。
// - mergeHeaders: トランスポートが持つ既定ヘッダー（認証トークン等）と、呼び出し側が
//   fetch の init.headers で渡したヘッダーを合成する関数。
// - jsonRpcErrorToHttpStatusWithData: JSON-RPC のエラーコード／data を HTTP ステータスへ
//   変換する関数（ACP-over-HTTP の応答を REST 風のエラーとして扱うために使う）。
import { describe, expect, it } from 'vitest';
import {
  jsonRpcErrorToHttpStatusWithData,
  mergeHeaders,
} from '../../src/daemon/acpTransportUtils.js';

// 【補足】HTTP ヘッダー名は大文字小文字を区別しない。素朴にオブジェクトをスプレッドで合成すると
// 'Authorization' と 'authorization' が別キーとして両方残り、どちらが送られるか不定になる。
// そのため Headers クラスを通して正規化しているか、を検証する。
describe('mergeHeaders', () => {
  // 【補足】HeadersInit は「プレーンオブジェクト／[名前, 値] タプル配列／Headers インスタンス」の
  // 3 形式を取り得るユニオン型。it.each で 3 形式すべてを同じテストに流す。
  const callerHeaders: Array<[string, HeadersInit]> = [
    ['object', { authorization: 'Bearer caller' }],
    ['tuples', [['authorization', 'Bearer caller']]],
    ['Headers', new Headers({ authorization: 'Bearer caller' })],
  ];

  it.each(callerHeaders)(
    'uses caller headers with different casing (%s)',
    (_name, headers) => {
      const defaults = { Authorization: 'Bearer transport' };
      const merged = new Headers(mergeHeaders(defaults, headers));
      // 【補足】呼び出し側の値が優先されること、かつ既定ヘッダーの元オブジェクトが
      // 破壊的に書き換えられていないこと（他リクエストへの副作用がないこと）を確認する。
      expect(merged.get('authorization')).toBe('Bearer caller');
      expect(defaults).toEqual({ Authorization: 'Bearer transport' });
    },
  );

  it('overrides matching names and preserves unrelated transport headers', () => {
    const headers = new Headers(
      mergeHeaders(
        { Authorization: 'Bearer transport', Accept: 'application/json' },
        { Authorization: 'Bearer caller', 'X-Request-ID': 'request-1' },
      ),
    );
    expect(headers.get('authorization')).toBe('Bearer caller');
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('x-request-id')).toBe('request-1');
  });

  it('keeps transport headers when caller headers are absent', () => {
    expect(
      mergeHeaders({ Authorization: 'Bearer transport' }, undefined),
    ).toEqual({
      Authorization: 'Bearer transport',
    });
  });
});

// 【補足】セッションがアーカイブ済み／競合／アーカイブ処理中の場合は、JSON-RPC の汎用内部エラー
// (-32603) であっても data.errorKind を見て HTTP 409 Conflict に変換されることを検証する。
// これにより SDK 利用者は「サーバー障害（500）」と「セッション状態の衝突（409）」を区別できる。
describe('jsonRpcErrorToHttpStatusWithData', () => {
  it.each(['session_archived', 'session_conflict', 'session_archiving'])(
    'maps %s to HTTP 409',
    (errorKind) => {
      expect(
        jsonRpcErrorToHttpStatusWithData(-32603, {
          errorKind,
          sessionId: 's-1',
        }),
      ).toBe(409);
    },
  );
});
