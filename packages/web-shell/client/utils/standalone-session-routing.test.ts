import { describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonClient,
  type DaemonCapabilities,
} from '@qwen-code/sdk/daemon';

import { keepWorkspaceSplitSessionIds } from './standalone-session-routing';

// 【補足】このファイルの役割: utils/standalone-session-routing.ts の keepWorkspaceSplitSessionIds() のテスト。
// 分割ビュー（split view: 複数セッションを並べて表示）に復元するセッション ID のうち、
// ワークスペースに属するものだけを残す関数（App.tsx から呼ばれる）。
// デーモンには「ワークスペースに属さない独立セッション（standalone session）」もあり、
// それはワークスペースの分割ビューに入れてはいけない。判定はデーモンへの問い合わせで行う:
//   - getStandaloneSession が成功 → standalone なので除外
//   - 404 standalone_session_not_found → 「確実に standalone ではない」のでワークスペースとして残す
//   - それ以外のエラー → 判定不能。除外しつつ transientFailures で呼び出し側に報告
// DaemonClient は vi.fn() を持つ最小限のオブジェクトを `as unknown as DaemonClient` で
// 型キャストしている（必要なメソッドだけのスタブ。TypeScript では二段キャストで型チェックを回避する）。

// 【補足】standalone セッション機能をサポートすると宣言しているデーモンの能力情報（capabilities）。
const capable = {
  features: [STANDALONE_SESSIONS_CAPABILITY],
} as DaemonCapabilities;

describe('keepWorkspaceSplitSessionIds', () => {
  // 【補足】能力情報がまだ取得できていない（undefined）間は、安全側（fail closed）に倒して何も残さず、
  // デーモンにも問い合わせない。誤って standalone セッションを分割ビューに入れるのを防ぐため。
  it('fails closed while capabilities are unresolved', async () => {
    const getStandaloneSession = vi.fn();

    await expect(
      keepWorkspaceSplitSessionIds(
        { getStandaloneSession } as unknown as DaemonClient,
        undefined,
        ['workspace-session'],
      ),
    ).resolves.toEqual({ kept: [], transientFailures: [] });
    expect(getStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】standalone 機能を持たない旧デーモンでは全 ID がワークスペースのものなので、
  // 重複だけ除いてそのまま残す（問い合わせ不要）。
  it('preserves legacy workspace ids when standalone is unsupported', async () => {
    const getStandaloneSession = vi.fn();

    await expect(
      keepWorkspaceSplitSessionIds(
        { getStandaloneSession } as unknown as DaemonClient,
        { features: [] } as unknown as DaemonCapabilities,
        ['one', 'one', 'two'],
      ),
    ).resolves.toEqual({ kept: ['one', 'two'], transientFailures: [] });
    expect(getStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】3 種類の応答をモックで返し分ける: 'standalone' は成功（除外）、'workspace' は 404（残す）、
  // 'unknown' は 500（除外して transientFailures に報告）。
  it('keeps only ids proven absent and reports transient failures', async () => {
    const getStandaloneSession = vi.fn(async (sessionId: string) => {
      if (sessionId === 'standalone') {
        return { state: 'creating', sessionId };
      }
      if (sessionId === 'workspace') {
        throw new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'not found',
        );
      }
      throw new DaemonHttpError(500, { code: 'internal_error' }, 'unavailable');
    });

    await expect(
      keepWorkspaceSplitSessionIds(
        { getStandaloneSession } as unknown as DaemonClient,
        capable,
        ['standalone', 'workspace', 'unknown'],
      ),
    ).resolves.toEqual({ kept: ['workspace'], transientFailures: ['unknown'] });
  });

  // 【補足】第 4 引数で判定関数（classifier）を差し替えた場合、既定のデーモン問い合わせは使わず、
  // 差し替えた関数の結果をそのまま採用すること（依存性注入: DI でテストや別経路を可能にする）。
  it('uses the injected classifier verbatim', async () => {
    const classify = vi.fn(async () => 'workspace' as const);

    await expect(
      keepWorkspaceSplitSessionIds(
        { getStandaloneSession: vi.fn() } as unknown as DaemonClient,
        capable,
        ['one'],
        classify,
      ),
    ).resolves.toEqual({ kept: ['one'], transientFailures: [] });
    expect(classify).toHaveBeenCalledExactlyOnceWith('one');
  });
});
