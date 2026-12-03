// 【補足】このファイルの役割: daemon からモデル設定一覧（modelConfigurations）を
// 取得し、設定変更イベント（settingsVersion の変化）で自動再読み込みするフック。
// 主な利用側: client/App.tsx。
// 汎用の取得処理は client/daemon/workspace/hooks/useDaemonResource.ts、
// イベント連動の再読み込みは useWorkspaceEventReload.ts が担う。
import { useCallback } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonResource } from '../daemon/workspace/hooks/useDaemonResource';
import { useWorkspaceEventReload } from '../daemon/workspace/hooks/useWorkspaceEventReload';
import { useDaemonWorkspaceEventSignals } from '../daemon/session/DaemonSessionProvider';

// 【補足】enabled=false の間は取得も自動読み込みも行わない（画面が非表示の時など）。
// 戻り値は useDaemonResource の結果（data/reload 等）に、models（未取得なら空配列）を加えたもの。
// `??` は null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
export function useModelConfigurations(enabled: boolean) {
  const { client } = useWorkspace();
  const load = useCallback(() => client.modelConfigurations(), [client]);
  const result = useDaemonResource(load, { enabled, autoLoad: enabled });
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(signals?.settingsVersion, result.reload, enabled);
  return { ...result, models: result.data?.models ?? [] };
}
