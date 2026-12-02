import type { ManagedModelPreset } from './managed-agent-provider';
import type { JavaManagedAgentProviderOptions } from './java-managed-agent-provider';

// 【補足】このファイルの役割: ローカル開発（Vite dev サーバー）時に、URL クエリと VITE_* 環境変数から
// Java マネージドエージェントプロバイダーの一部オプションを組み立てる。client/main.tsx から呼ばれる。
// 本番ではホストアプリが同じオプションを直接渡すため、この関数は使われない。
//
// 【補足】処理の流れ:
// 1. `?tenant=` クエリからテナント ID（既定 'local-java-demo'）、環境変数から操作者 ID を得る。
// 2. VITE_MANAGED_AGENT_MODEL_PRESETS（JSON 配列）を検証し、不正なら起動時に例外を投げる。
// 3. modelId（無ければ agentId）の重複も禁止する。
// 4. productScope（保存領域の名前空間）、認証代わりのヘッダー（X-Qwen-Tenant-Id 等）、
//    ワークスペース紐付け有効化フラグ（`?managedWorkspace=1` または環境変数）を返す。

/** Local Vite configuration; the production host supplies these provider options directly. （ローカル Vite 用の設定。本番ではホスト側がこれらのプロバイダーオプションを直接渡す） */
export function managedDevelopmentOptions(
  params: URLSearchParams,
  env: {
    VITE_MANAGED_AGENT_ACTOR_ID?: string;
    VITE_MANAGED_AGENT_MODEL_PRESETS?: string;
    VITE_MANAGED_AGENT_WORKSPACE_BINDING?: string;
  },
): Pick<
  JavaManagedAgentProviderOptions,
  'productScope' | 'getHeaders' | 'enableWorkspaceBinding' | 'modelPresets'
> {
  const tenantId = params.get('tenant')?.trim() || 'local-java-demo';
  const actorId = env.VITE_MANAGED_AGENT_ACTOR_ID?.trim();
  const raw: unknown = env.VITE_MANAGED_AGENT_MODEL_PRESETS
    ? JSON.parse(env.VITE_MANAGED_AGENT_MODEL_PRESETS)
    : [];
  if (
    !Array.isArray(raw) ||
    raw.some((item: unknown) => {
      if (typeof item !== 'object' || item === null) return true;
      const preset = item as Record<string, unknown>;
      return (
        typeof preset['agentId'] !== 'string' ||
        !preset['agentId'].trim() ||
        (preset['modelId'] !== undefined &&
          (typeof preset['modelId'] !== 'string' ||
            !preset['modelId'].trim())) ||
        typeof preset['label'] !== 'string' ||
        !preset['label'].trim()
      );
    })
  )
    throw new Error(
      'VITE_MANAGED_AGENT_MODEL_PRESETS must be an array of {agentId, label}',
    );
  const modelPresets = raw as ManagedModelPreset[];
  if (
    new Set(modelPresets.map((item) => item.modelId ?? item.agentId)).size !==
    modelPresets.length
  )
    throw new Error('Managed model preset agentId values must be unique');
  return {
    productScope: actorId ? JSON.stringify([tenantId, actorId]) : tenantId,
    getHeaders: () => ({
      'X-Qwen-Tenant-Id': tenantId,
      ...(actorId ? { 'X-Qwen-Actor-Id': actorId } : {}),
    }),
    enableWorkspaceBinding:
      params.get('managedWorkspace') === '1' ||
      env.VITE_MANAGED_AGENT_WORKSPACE_BINDING === 'true',
    modelPresets,
  };
}
