import { describe, expect, it } from 'vitest';
import {
  DaemonHttpError,
  DaemonPendingPromptLimitError,
} from '@qwen-code/sdk/daemon';
import {
  createPromptIdempotencyKey,
  isDefinitelyRejectedPromptAdmission,
  isMcpAppPromptAdmissionRejected,
  PromptDispatchCancelledError,
} from './promptAdmission';

// 【補足】このファイルの役割: utils/promptAdmission.ts のテスト。
// プロンプトをデーモンへ送信（admission＝受け付け）した結果を分類する関数群。
// 送信に失敗したとき、「確実に拒否された（＝デーモンは受け取っていない）」のか
// 「受け付けられたか不明（タイムアウト・通信断・5xx など）」なのかで後処理が変わる:
//   - 確実に拒否 → 入力欄に下書きを戻す・再送してよい
//   - 不明 → デーモン側で実行されている可能性があるので、勝手に再送すると二重実行になる
// - isMcpAppPromptAdmissionRejected: MCP App（MCP サーバーが提供する UI）経由のプロンプト用
//   （hooks/useMcpAppMessages.tsx から呼ばれる）。
// - isDefinitelyRejectedPromptAdmission: 通常のプロンプト用（App.tsx、ChatPane.tsx、daemon/session/actions.ts）。
// - createPromptIdempotencyKey: 冪等キー（idempotency key）。同じキーの再送をサーバーが重複排除できるようにする。

describe('MCP App admission rejection', () => {
  // 【補足】4xx（408/499 を除く）と 501 は「サーバーが明確に断った」ので拒否確定。
  it.each([400, 401, 403, 404, 409, 413, 429, 501])(
    'recognizes HTTP %s rejection',
    (status) => {
      expect(
        isMcpAppPromptAdmissionRejected(
          new DaemonHttpError(status, undefined, 'refused'),
        ),
      ).toBe(true);
    },
  );

  // 【補足】408（リクエストタイムアウト）・499（クライアント切断）・5xx は、サーバーが処理途中だった
  // 可能性があるため「不明」扱い（false）。
  it.each([408, 499, 500, 502, 503])(
    'leaves HTTP %s acceptance unknown',
    (status) => {
      expect(
        isMcpAppPromptAdmissionRejected(
          new DaemonHttpError(status, undefined, 'uncertain'),
        ),
      ).toBe(false);
    },
  );

  // 【補足】送信前にクライアント側で取り消した（PromptDispatchCancelledError）、または保留キューが
  // 上限に達した（DaemonPendingPromptLimitError）場合は、デーモンに届いていないので拒否確定。
  // 一方 AbortError（中断）や "Failed to fetch"（通信断）は、届いたかどうか分からないので不明。
  it('distinguishes a pre-dispatch veto from an aborted or lost HTTP response', () => {
    expect(
      isMcpAppPromptAdmissionRejected(
        new PromptDispatchCancelledError('source changed'),
      ),
    ).toBe(true);
    expect(
      isMcpAppPromptAdmissionRejected(
        new DaemonPendingPromptLimitError('session-a', 10, 10),
      ),
    ).toBe(true);
    expect(
      isMcpAppPromptAdmissionRejected(
        new DOMException('Aborted', 'AbortError'),
      ),
    ).toBe(false);
    expect(
      isMcpAppPromptAdmissionRejected(new TypeError('Failed to fetch')),
    ).toBe(false);
  });
});

// 【補足】通常プロンプト用の判定も、上の MCP App 用と同じ分類規則であることを確認する（504 も不明扱い）。
describe('isDefinitelyRejectedPromptAdmission', () => {
  it.each([400, 401, 403, 404, 409, 413, 429, 501])(
    'classifies HTTP %s as definitely rejected',
    (status) => {
      expect(
        isDefinitelyRejectedPromptAdmission(
          new DaemonHttpError(status, undefined, 'rejected'),
        ),
      ).toBe(true);
    },
  );

  it.each([408, 499, 500, 502, 503, 504])(
    'classifies HTTP %s as unknown',
    (status) => {
      expect(
        isDefinitelyRejectedPromptAdmission(
          new DaemonHttpError(status, undefined, 'unknown'),
        ),
      ).toBe(false);
    },
  );

  it('classifies pre-dispatch vetoes and queue limit errors as definitely rejected', () => {
    expect(
      isDefinitelyRejectedPromptAdmission(
        new PromptDispatchCancelledError('source changed'),
      ),
    ).toBe(true);
    expect(
      isDefinitelyRejectedPromptAdmission(
        new DaemonPendingPromptLimitError('session-a', 10, 10),
      ),
    ).toBe(true);
  });

  // 【補足】3xx（リダイレクト）はエラーステータスではないので拒否とはみなさない。
  it('does not classify a non-error status as a rejection', () => {
    expect(
      isDefinitelyRejectedPromptAdmission(
        new DaemonHttpError(302, undefined, 'redirect'),
      ),
    ).toBe(false);
  });

  it('classifies aborts and transport errors as unknown', () => {
    expect(
      isDefinitelyRejectedPromptAdmission(
        new DOMException('Aborted', 'AbortError'),
      ),
    ).toBe(false);
    expect(
      isDefinitelyRejectedPromptAdmission(new TypeError('disconnected')),
    ).toBe(false);
  });
});

describe('createPromptIdempotencyKey', () => {
  // 【補足】キーは空でなく、サーバー側の長さ上限（200 文字）以内で、呼ぶたびに異なること。
  it('returns unique non-empty keys within the server length cap', () => {
    const first = createPromptIdempotencyKey();
    const second = createPromptIdempotencyKey();
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThanOrEqual(200);
    expect(second.length).toBeGreaterThan(0);
    expect(second.length).toBeLessThanOrEqual(200);
    expect(first).not.toBe(second);
  });
});
