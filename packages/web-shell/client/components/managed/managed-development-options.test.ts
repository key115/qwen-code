import { describe, expect, it } from 'vitest';
import { managedDevelopmentOptions } from './managed-development-options';

// 【補足】このファイルの役割: ローカル開発（Vite dev サーバー）用に URL クエリと VITE_* 環境変数から
// Java マネージドエージェントプロバイダーのオプションを組み立てる managedDevelopmentOptions()
// （managed-development-options.ts、client/main.tsx から呼ばれる）を検証する。
// テナント/操作者ヘッダー、productScope（保存領域の名前空間）、モデルプリセットの検証ルールが対象。

describe('managedDevelopmentOptions', () => {
  // 【補足】`?tenant=demo` だけの従来設定では、productScope はテナント ID そのもの、
  // ヘッダーはテナント ID のみ、ワークスペース紐付けは無効のままであることを確認する（後方互換）。
  // `getHeaders?.()` はオプショナルチェーン付き呼び出しで、関数が undefined なら呼ばずに undefined を返す。
  it('keeps the tenant-only legacy development configuration', () => {
    const options = managedDevelopmentOptions(
      new URLSearchParams('tenant=demo'),
      {},
    );
    expect(options.productScope).toBe('demo');
    expect(options.getHeaders?.()).toEqual({ 'X-Qwen-Tenant-Id': 'demo' });
    expect(options.enableWorkspaceBinding).toBe(false);
  });

  // 【補足】操作者 ID（actor）がある場合、productScope が [tenant, actor] の JSON になり、
  // X-Qwen-Actor-Id ヘッダーが付き、`?managedWorkspace=1` で紐付けが有効になることを検証する。
  // 最後の expect は、別の操作者なら productScope が変わる＝ローカル保存データが混ざらないことの確認。
  it('scopes authorized Workspace selection by tenant and actor', () => {
    const options = managedDevelopmentOptions(
      new URLSearchParams('tenant=demo&managedWorkspace=1'),
      {
        VITE_MANAGED_AGENT_ACTOR_ID: 'owner',
        VITE_MANAGED_AGENT_MODEL_PRESETS:
          '[{"agentId":"agent-a","label":"Model A"}]',
      },
    );
    expect(options.enableWorkspaceBinding).toBe(true);
    expect(options.productScope).toBe(JSON.stringify(['demo', 'owner']));
    expect(options.getHeaders?.()).toEqual({
      'X-Qwen-Tenant-Id': 'demo',
      'X-Qwen-Actor-Id': 'owner',
    });
    expect(options.modelPresets).toEqual([
      { agentId: 'agent-a', label: 'Model A' },
    ]);
    expect(
      managedDevelopmentOptions(new URLSearchParams('tenant=demo'), {
        VITE_MANAGED_AGENT_ACTOR_ID: 'another-owner',
      }).productScope,
    ).not.toBe(options.productScope);
  });

  // 【補足】it.each はパラメーター化テスト（JUnit の @ParameterizedTest 相当）。%s に各値が入る。
  // 配列でない値・label 欠落・空白だけの label・agentId 重複を、起動時に例外で拒否することを検証する。
  it.each([
    '{}',
    '[{"agentId":"a"}]',
    '[{"agentId":"a","label":" "}]',
    '[{"agentId":"a","label":"A"},{"agentId":"a","label":"B"}]',
  ])('refuses malformed or ambiguous preset configuration %s', (value) => {
    expect(() =>
      managedDevelopmentOptions(new URLSearchParams(), {
        VITE_MANAGED_AGENT_MODEL_PRESETS: value,
      }),
    ).toThrow();
  });
});
