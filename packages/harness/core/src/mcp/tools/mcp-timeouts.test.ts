/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENV_MCP_TOOL_IDLE_TIMEOUT,
  McpToolIdleWatchdog,
  MCP_REMOTE_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC,
  MCP_REQUEST_TIMEOUT_DEFAULT_MSEC,
  MCP_STDIO_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC,
  MCP_TOOL_HARD_TIMEOUT_DEFAULT_MSEC,
  MCP_TOOL_TIMEOUT_MAX_MSEC,
  resolveMcpRequestTimeoutMs,
  resolveMcpToolHardTimeoutMs,
  resolveMcpToolIdleTimeoutMs,
} from './mcp-timeouts.js';

// 【補足】このファイルの役割: mcp-timeouts.ts の MCP タイムアウト方針（ポリシー）の単体テスト。
// MCP には 3 種類のタイムアウトがある:
//   - リクエストタイムアウト: tools/list 等の通常リクエスト（既定 30 秒、環境変数 MCP_TIMEOUT で変更）
//   - ハードタイムアウト: 1 回のツール実行の絶対上限（既定は約 27.7 時間 = 実質無制限、
//     サーバー設定の timeout または環境変数 MCP_TOOL_TIMEOUT で変更）
//   - アイドルタイムアウト: 進捗通知（progress）が途絶えた時間の上限
//     （stdio は 30 分、リモート（http/sse/ws）は 5 分、プロセス内 SDK サーバーは無効）
// 後半では、アイドルタイムアウトを実装する McpToolIdleWatchdog の動作（タイマー・リセット・一時停止）を検証する。

// 【補足】テスト用の環境変数オブジェクトを作るヘルパー。実際の process.env を汚さずに値を注入するため。
function env(values: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return values;
}

describe('MCP timeout policy', () => {
  describe('request timeout', () => {
    // 【補足】未設定なら既定値（30 秒）、正の数値が設定されていればその値を使うことを確認。
    it('uses a 30 second default and accepts a positive MCP_TIMEOUT', () => {
      expect(resolveMcpRequestTimeoutMs(env())).toBe(
        MCP_REQUEST_TIMEOUT_DEFAULT_MSEC,
      );
      expect(resolveMcpRequestTimeoutMs(env({ MCP_TIMEOUT: '45000' }))).toBe(
        45_000,
      );
    });

    // 【補足】0 や数値でない値は設定ミスとみなして無視し、既定値に戻る（0 で即タイムアウトになる事故を防ぐ）。
    it('ignores non-positive and invalid MCP_TIMEOUT values', () => {
      expect(resolveMcpRequestTimeoutMs(env({ MCP_TIMEOUT: '0' }))).toBe(
        MCP_REQUEST_TIMEOUT_DEFAULT_MSEC,
      );
      expect(resolveMcpRequestTimeoutMs(env({ MCP_TIMEOUT: 'invalid' }))).toBe(
        MCP_REQUEST_TIMEOUT_DEFAULT_MSEC,
      );
    });
  });

  describe('tool hard timeout', () => {
    // 【補足】優先順位: サーバー個別設定（settings の mcpServers.<name>.timeout）> 環境変数 > 既定値。
    it('prefers a valid server timeout over MCP_TOOL_TIMEOUT', () => {
      expect(
        resolveMcpToolHardTimeoutMs(
          { timeout: 1_500 },
          env({ MCP_TOOL_TIMEOUT: '2000' }),
        ),
      ).toBe(1_500);
    });

    // 【補足】1 秒未満（MCP_TOOL_TIMEOUT_MIN_MSEC 未満）のサーバー設定は不正として無視し、
    // 次の候補（環境変数、なければ既定値）にフォールバックすることを確認。
    it('ignores a server timeout below one second', () => {
      expect(resolveMcpToolHardTimeoutMs({ timeout: 999 }, env())).toBe(
        MCP_TOOL_HARD_TIMEOUT_DEFAULT_MSEC,
      );
      expect(
        resolveMcpToolHardTimeoutMs(
          { timeout: 999 },
          env({ MCP_TOOL_TIMEOUT: '2000' }),
        ),
      ).toBe(2_000);
    });

    // 【補足】サーバー設定が無い場合は MCP_TOOL_TIMEOUT を使い、未設定や 0 なら長い既定値を使う。
    it('uses MCP_TOOL_TIMEOUT and otherwise falls back to the long default', () => {
      expect(
        resolveMcpToolHardTimeoutMs(
          undefined,
          env({ MCP_TOOL_TIMEOUT: '2000' }),
        ),
      ).toBe(2_000);
      expect(resolveMcpToolHardTimeoutMs(undefined, env())).toBe(
        MCP_TOOL_HARD_TIMEOUT_DEFAULT_MSEC,
      );
      expect(
        resolveMcpToolHardTimeoutMs(
          undefined,
          env({ MCP_TOOL_TIMEOUT: '0' }),
        ),
      ).toBe(MCP_TOOL_HARD_TIMEOUT_DEFAULT_MSEC);
    });

    // 【補足】Node.js の setTimeout は 2^31-1 ミリ秒（約 24.8 日）を超える値を与えると即時（1ms）発火してしまう。
    // そのため上限値 MCP_TOOL_TIMEOUT_MAX_MSEC に丸められる（clamp）ことを確認。
    it('clamps the hard timeout to the Node timer range', () => {
      expect(
        resolveMcpToolHardTimeoutMs(
          { timeout: MCP_TOOL_TIMEOUT_MAX_MSEC + 100_000 },
          env(),
        ),
      ).toBe(MCP_TOOL_TIMEOUT_MAX_MSEC);
    });
  });

  describe('tool idle timeout', () => {
    // 【補足】接続方式（transport）ごとの既定値: command を持つ stdio サーバーは 30 分、http などリモートは 5 分。
    it('uses transport-specific defaults', () => {
      expect(
        resolveMcpToolIdleTimeoutMs({ command: 'server' }, env()),
      ).toBe(MCP_STDIO_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC);
      expect(
        resolveMcpToolIdleTimeoutMs(
          { type: 'http', url: 'https://example.com/mcp' },
          env(),
        ),
      ).toBe(MCP_REMOTE_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC);
    });

    // 【補足】サーバー個別の timeout はアイドル時間にも適用される（長くも短くもできる）。
    // アイドル時間がハードタイムアウトを超えても意味がないので、ハードタイムアウトが上限になる。
    it('lets a valid server timeout extend idle but caps it at hard timeout', () => {
      expect(
        resolveMcpToolIdleTimeoutMs(
          {
            type: 'http',
            url: 'https://example.com/mcp',
            timeout: 1_200_000,
          },
          env(),
        ),
      ).toBe(1_200_000);
      expect(
        resolveMcpToolIdleTimeoutMs(
          { type: 'http', url: 'https://example.com/mcp', timeout: 1_500 },
          env(),
        ),
      ).toBe(1_500);
    });

    // 【補足】環境変数 ENV_MCP_TOOL_IDLE_TIMEOUT（ブランド接頭辞付きの ..._MCP_TOOL_IDLE_TIMEOUT）で全体を上書きできる。
    // ここでは 0 は「アイドルタイムアウト無効」という意味を持つ（リクエストタイムアウトの 0 とは扱いが異なる点に注意）。
    // 負の値は不正として既定値に戻る。
    it('supports a global override and zero disables idle timeout', () => {
      expect(
        resolveMcpToolIdleTimeoutMs(
          { type: 'http', url: 'https://example.com/mcp' },
          env({ [ENV_MCP_TOOL_IDLE_TIMEOUT]: '600000' }),
        ),
      ).toBe(600_000);
      expect(
        resolveMcpToolIdleTimeoutMs(
          { type: 'http', url: 'https://example.com/mcp' },
          env({ [ENV_MCP_TOOL_IDLE_TIMEOUT]: '0' }),
        ),
      ).toBe(0);
      expect(
        resolveMcpToolIdleTimeoutMs(
          { type: 'http', url: 'https://example.com/mcp' },
          env({ [ENV_MCP_TOOL_IDLE_TIMEOUT]: '-1' }),
        ),
      ).toBe(MCP_REMOTE_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC);
    });

    // 【補足】プロセス内で動く SDK サーバー（type: 'sdk'）は通信断が起きないのでアイドル監視は不要（0 = 無効）。
    it('disables idle timeout for in-process SDK servers', () => {
      expect(resolveMcpToolIdleTimeoutMs({ type: 'sdk' }, env())).toBe(0);
    });
  });
});

// 【補足】McpToolIdleWatchdog は一定時間 touch()（進捗通知の受信）が無いと AbortSignal を中断（abort）させる見張り役。
// vi.useFakeTimers() で偽のタイマーに置き換え、advanceTimersByTimeAsync() で時間を任意に進めて検証する
// （実時間を待たずにタイマー動作をテストできる）。
describe('McpToolIdleWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】何も起きずに指定時間が経つと signal が中断され、理由に 'MCP tool idle timeout' が含まれる。
  it('aborts after an idle interval', async () => {
    const watchdog = new McpToolIdleWatchdog(1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(watchdog.signal.aborted).toBe(true);
    expect(String(watchdog.signal.reason)).toContain('MCP tool idle timeout');
  });

  // 【補足】900ms 時点で touch() するとタイマーが最初からやり直しになる。
  // その後 900ms（合計 1800ms）ではまだ中断されず、touch から 1000ms 経った時点で中断される。
  it('resets on progress', async () => {
    const watchdog = new McpToolIdleWatchdog(1_000);

    await vi.advanceTimersByTimeAsync(900);
    watchdog.touch();
    await vi.advanceTimersByTimeAsync(900);
    expect(watchdog.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    expect(watchdog.signal.aborted).toBe(true);
  });

  // 【補足】elicitation（MCP サーバーがユーザーに追加入力を求める仕組み）でユーザーの回答を待っている間は、
  // サーバーが無応答なのは正常なので pause() で監視を止める。resume() 後は残り時間ではなく
  // 丸々 1 回分（1000ms）からやり直すことを、999ms / 1000ms の境界で確認している。
  it('pauses during elicitation and restarts a full interval on resume', async () => {
    const watchdog = new McpToolIdleWatchdog(1_000);

    await vi.advanceTimersByTimeAsync(900);
    watchdog.pause();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(watchdog.signal.aborted).toBe(false);

    watchdog.resume();
    await vi.advanceTimersByTimeAsync(999);
    expect(watchdog.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(watchdog.signal.aborted).toBe(true);
  });
});
