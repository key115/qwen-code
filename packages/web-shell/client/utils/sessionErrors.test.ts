import { describe, expect, it } from 'vitest';
import {
  isSessionDisconnectedError,
  isTransientSessionReadError,
} from './sessionErrors';

// 【補足】このファイルの役割: utils/sessionErrors.ts のエラー分類関数のテスト。
// Web Shell はデーモン（バックエンドの常駐プロセス）とセッション単位で通信するが、
// 再接続中などには一時的な読み取りエラーが起こる。これをユーザーにエラー表示すると
// 雑音になるため、「一時的なエラー（黙って再試行してよい）」と「本物の失敗（報告すべき）」を区別する。
// 呼び出し元: daemon/session/actions.ts、components/artifacts/ContextUsagePanel.tsx、
// TokenUsagePanel.tsx など。

describe('isSessionDisconnectedError', () => {
  // 【補足】"Daemon session is not connected" がそのままでも、"Get tasks failed: ..." のように
  // 前置きで包まれていても検出する。fetch failed やタイムアウトは「切断」とはみなさない。
  it('matches direct and wrapped disconnected-session errors', () => {
    expect(
      isSessionDisconnectedError(new Error('Daemon session is not connected')),
    ).toBe(true);
    expect(isSessionDisconnectedError(new TypeError('fetch failed'))).toBe(
      false,
    );
    expect(
      isSessionDisconnectedError(
        new Error('Get tasks failed: Daemon session is not connected'),
      ),
    ).toBe(true);
    expect(isSessionDisconnectedError(new Error('Get tasks timed out'))).toBe(
      false,
    );
  });
});

describe('isTransientSessionReadError', () => {
  // 【補足】一時的とみなす 3 系統: セッション切断、トランスポート切断（エラー名 DaemonTransportClosedError で判定）、
  // ネットワーク失敗（Node の "fetch failed" とブラウザの "Failed to fetch" の両方）。
  it('covers the disconnected, transport-closed and fetch-failed sets', () => {
    expect(
      isTransientSessionReadError(new Error('Daemon session is not connected')),
    ).toBe(true);
    const closed = new Error('transport closed');
    closed.name = 'DaemonTransportClosedError';
    expect(isTransientSessionReadError(closed)).toBe(true);
    expect(isTransientSessionReadError(new TypeError('fetch failed'))).toBe(
      true,
    );
    expect(isTransientSessionReadError(new Error('Failed to fetch'))).toBe(
      true,
    );
  });

  // 【補足】メッセージに "transport" を含むだけ、あるいはタイムアウトは一時的扱いにせず、報告対象に残す
  // （緩すぎる判定で本物の障害を握りつぶさないため）。
  it('leaves real failures reportable', () => {
    expect(
      isTransientSessionReadError(new Error('private transport detail')),
    ).toBe(false);
    expect(isTransientSessionReadError(new Error('Get tasks timed out'))).toBe(
      false,
    );
  });
});
