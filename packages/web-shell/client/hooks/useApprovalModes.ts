// 【補足】このファイルの役割: 入力欄の承認モード（approval mode: ツール実行をどこまで自動承認するか）の
// 選択肢として、ユーザーに提示してよいモード一覧を求めるフック。
// - ホストアプリが allowedApprovalModes を props で明示していればそれを優先する
// - そうでなければ、デーモンからワークスペース設定 `ui.allowedApprovalModes` を読み、運用者が制限した
//   許可リスト（allowlist）に従う。読み込み失敗時に制限を黙って解除しない（fail closed）のがポイント。
// 主な利用元: App.tsx と components/ChatPane.tsx。
import { useEffect, useMemo, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  useWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  QUALIFIED_CORE_FEATURE,
  WORKSPACE_SETTINGS_FEATURE,
} from '../voice/voice-workspace-target';
import {
  resolveApprovalModes,
  type WebShellApprovalMode,
} from '../utils/planMode';

const NO_APPROVAL_MODES: readonly WebShellApprovalMode[] = [];

// 【補足】どのクライアント・作業ディレクトリ（cwd）に対して読んだ設定かを記録する。
// クライアントや cwd が切り替わった直後に、別ワークスペースの古い値を誤って使わないため。
interface ScopedSetting {
  client: DaemonClient;
  cwd: string;
  failed: boolean;
  // Present once a read for this client+cwd has succeeded, so a rejected
  // reload can keep the last-known-good value.
  // この client+cwd に対する読み込みが一度でも成功したら値が入る。再読み込みが失敗しても、
  // 最後に正常だった値を保持できるようにするため。
  value?: { effective: unknown };
}

export function useApprovalModes(
  cwd: string | undefined,
  allowedApprovalModes: readonly WebShellApprovalMode[] | undefined,
): readonly WebShellApprovalMode[] {
  const { client, capabilities, status } = useWorkspace();
  const settingsVersion = useWorkspaceEventSignals()?.settingsVersion;
  const [setting, setSetting] = useState<ScopedSetting>();
  // The qualified settings route is registered only by daemons advertising
  // these features; against an older daemon keep the default list rather
  // than failing closed on a route that will never appear.
  // 修飾付き（qualified）設定ルートは、これらの機能を公開しているデーモンだけが登録する。古いデーモンに対しては、
  // 決して現れないルートのために選択肢を空にする（fail closed）のではなく、デフォルトの一覧を維持する。
  const scopedSettingsSupported = [
    QUALIFIED_CORE_FEATURE,
    WORKSPACE_SETTINGS_FEATURE,
  ].every((feature) => capabilities?.features?.includes(feature));
  useEffect(() => {
    if (allowedApprovalModes !== undefined || !cwd || !scopedSettingsSupported)
      return;
    // A reconnect re-runs this effect and so retries a failed read; skip the
    // doomed request while the workspace is still reconnecting.
    // 再接続するとこの effect が再実行され、失敗した読み込みも再試行される。ワークスペースが再接続中のあいだは、
    // 失敗が確実なリクエストを送らない。
    // 【補足】settingsVersion（設定変更イベントの通し番号）が依存配列にあるので、設定が変わるたびに読み直す。
    // cancelled フラグは、effect が再実行・アンマウントされた後に届いた古い応答で state を更新しないためのもの。
    if (status !== 'connected') return;
    let cancelled = false;
    void client
      .workspaceByCwd(cwd)
      .workspaceSettings()
      .then((status) => {
        if (!cancelled)
          setSetting({
            client,
            cwd,
            failed: false,
            value: {
              effective: status.settings.find(
                (entry) => entry.key === 'ui.allowedApprovalModes',
              )?.values.effective,
            },
          });
      })
      .catch(() => {
        if (cancelled) return;
        setSetting((previous) => ({
          client,
          cwd,
          failed: true,
          value:
            previous?.client === client && previous.cwd === cwd
              ? previous.value
              : undefined,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [
    allowedApprovalModes,
    client,
    cwd,
    scopedSettingsSupported,
    settingsVersion,
    status,
  ]);
  return useMemo(() => {
    if (allowedApprovalModes !== undefined)
      return resolveApprovalModes(allowedApprovalModes);
    const scoped =
      setting?.client === client && setting.cwd === cwd ? setting : undefined;
    // A rejection is not "no allowlist": resolving it to the default list
    // would silently drop the operator's restriction, so a failed first read
    // offers nothing and a failed reload keeps the last-known-good list. The
    // next settings event re-runs the effect above and retries the read.
    // 読み込みの拒否（失敗）は「許可リストが無い」ことを意味しない。それをデフォルト一覧として扱うと、
    // 運用者が設定した制限を黙って捨てることになる。そのため初回の読み込みが失敗したら何も提示せず、
    // 再読み込みが失敗した場合は最後に正常だった一覧を保つ。次の設定イベントで上の effect が再実行され、
    // 読み込みが再試行される。
    if (scoped?.failed && !scoped.value) return NO_APPROVAL_MODES;
    return resolveApprovalModes(scoped?.value?.effective);
  }, [allowedApprovalModes, client, cwd, setting]);
}
