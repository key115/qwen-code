/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type {
  DaemonChannelStartupRequest,
  DaemonChannelUpsertRequest,
  DaemonRevisionRequest,
} from '@qwen-code/sdk/daemon';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type {
  DaemonChannelPairingActions,
  DaemonChannelQrLoginHandlers,
  DaemonChannelsResource,
  DaemonResourceOptions,
} from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

// 【補足】このファイルの役割: ワークスペースの Channel（Telegram・DingTalk 等の外部チャット連携。実装は packages/channels/*）
// の設定一覧（catalog = 利用可能な Channel 種別、snapshot = 設定済みインスタンス）を読み込み、
// 作成/更新・削除・自動起動設定・起動/停止/再起動、ペアリング（利用者の承認）、QR ログインの操作を返す React フック。
// daemon-react-sdk.ts では useChannels として公開され、components/channels/ 配下
// （ChannelQrLogin.tsx、ChannelPairingRequests.tsx、ChannelEventsPage.tsx など）が利用する。
// 対象ワークスペースが Provider と異なる場合は client.workspaceByCwd() のクライアント経由で
// workspace-qualified ルートを呼び、同じなら DaemonWorkspaceProvider の actions を使う。

// 【補足】読み込み結果に「どのワークスペースのデータか」を付けた型。ワークスペース切り替え直後に
// 古いワークスペースのデータを表示しないための判定（下の current）に使う。
interface WorkspaceChannelsResource extends DaemonChannelsResource {
  workspaceCwd: string;
}

interface DaemonChannelsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
  /**
   * This tab's daemon-registered client id. QR-login routes use it to attribute
   * a login to the tab that created it, so a peer tab neither reattaches nor
   * cancels it. Omitted when no session is attached, which keeps the previous
   * id-less behaviour rather than sending an id the daemon would reject.
   *
   * 日本語
   * このタブがデーモンに登録しているクライアント ID。QR ログインのルートはこれを使ってログインを
   * 作成元のタブに紐付けるので、別タブ（peer tab）がそのログインに再接続したりキャンセルしたりすることはない。
   * セッションが接続されていないときは省略され、デーモンが拒否するような ID を送る代わりに
   * 従来の ID なしの挙動を保つ。
   */
  clientId?: string;
}

export function useDaemonChannels(options: DaemonChannelsOptions = {}) {
  const {
    actions,
    client,
    workspaceCwd: providerWorkspaceCwd,
  } = useDaemonWorkspace();
  const {
    workspaceCwd: requestedWorkspaceCwd,
    clientId,
    ...resourceOptions
  } = options;
  const workspaceCwd = requestedWorkspaceCwd ?? providerWorkspaceCwd;
  const usesProviderWorkspace = workspaceCwd === providerWorkspaceCwd;
  const workspaceClient = useMemo(
    () =>
      workspaceCwd && !usesProviderWorkspace
        ? client.workspaceByCwd(workspaceCwd)
        : undefined,
    [client, usesProviderWorkspace, workspaceCwd],
  );
  const enabled =
    resourceOptions.enabled !== false && workspaceCwd !== undefined;
  // 【補足】別ワークスペースの場合は Channel 種別一覧と設定スナップショットを Promise.all で並列取得する
  // （Promise.all は全 Promise の完了を待ち、結果を配列で返す。1 つでも失敗すれば全体が失敗）。
  const load = useCallback(async (): Promise<WorkspaceChannelsResource> => {
    if (!workspaceCwd) {
      throw new Error('Channel management requires a workspace.');
    }
    const data = workspaceClient
      ? await Promise.all([
          workspaceClient.workspaceChannelTypes(),
          workspaceClient.workspaceChannels(),
        ]).then(([catalog, snapshot]) => ({ catalog, snapshot }))
      : await actions.loadChannels();
    return {
      ...data,
      workspaceCwd,
    };
  }, [actions, workspaceClient, workspaceCwd]);
  const resource = useDaemonResource(load, {
    ...resourceOptions,
    autoLoad: false,
    enabled,
  });
  const resourceReload = resource.reload;
  // 【補足】requestedRef: 一度でも reload が呼ばれた（＝画面がこのデータを必要とした）かの印。
  // previousWorkspaceRef: 前回読み込んだワークスペース。autoLoad でなくても、一度読み込んだ後に
  // ワークスペースが切り替わったら自動で読み直すために使う。
  const requestedRef = useRef(false);
  const previousWorkspaceRef = useRef(workspaceCwd);
  const reload = useCallback(async () => {
    requestedRef.current = true;
    return resourceReload();
  }, [resourceReload]);
  // 【補足】mutate からは常に最新の reload を呼びたいが、mutate の依存配列に reload を入れると
  // 操作関数がすべて作り直されるため、ref 経由で最新値を参照する（React の「最新値 ref」パターン）。
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  // 【補足】autoLoad 指定時は有効化・ワークスペース変更のたびに読み込む。autoLoad でない場合は、
  // 既に一度読み込まれていて（requestedRef）ワークスペースが変わったときだけ読み直す。
  useEffect(() => {
    const workspaceChanged = previousWorkspaceRef.current !== workspaceCwd;
    if (
      !enabled ||
      (resourceOptions.autoLoad !== true &&
        !(workspaceChanged && requestedRef.current))
    ) {
      return;
    }
    previousWorkspaceRef.current = workspaceCwd;
    void reload();
  }, [enabled, reload, resourceOptions.autoLoad, workspaceCwd]);

  // 【補足】変更系操作の共通ラッパー: 操作を実行し、成功したら一覧を読み直してから結果を返す。
  // 操作が失敗（reject）した場合は再読み込みせず例外がそのまま呼び出し側に伝わる。
  // `async <T>(...)` はジェネリックなアロー関数で、操作の戻り値型をそのまま返す。
  const mutate = useCallback(
    async <T>(operation: () => Promise<T>): Promise<T> => {
      const result = await operation();
      await reloadRef.current();
      return result;
    },
    [],
  );
  const createOrUpdate = useCallback(
    (name: string, request: DaemonChannelUpsertRequest) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.upsertWorkspaceChannel(name, request)
          : actions.upsertChannel(name, request),
      ),
    [actions, mutate, workspaceClient],
  );
  const remove = useCallback(
    (name: string, request: DaemonRevisionRequest) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.deleteWorkspaceChannel(name, request)
          : actions.removeChannel(name, request),
      ),
    [actions, mutate, workspaceClient],
  );
  const setStartup = useCallback(
    (name: string, request: DaemonChannelStartupRequest) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.setWorkspaceChannelStartup(name, request)
          : actions.setChannelStartup(name, request),
      ),
    [actions, mutate, workspaceClient],
  );
  const start = useCallback(
    (name: string) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.startWorkspaceChannel(name)
          : actions.startChannel(name),
      ),
    [actions, mutate, workspaceClient],
  );
  const stop = useCallback(
    (name: string) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.stopWorkspaceChannel(name)
          : actions.stopChannel(name),
      ),
    [actions, mutate, workspaceClient],
  );
  const restart = useCallback(
    (name: string) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.restartWorkspaceChannel(name)
          : actions.restartChannel(name),
      ),
    [actions, mutate, workspaceClient],
  );
  // 【補足】表示中のワークスペースと一致するデータだけを採用する（切り替え直後に古いデータを見せない）。
  const current =
    resource.data?.workspaceCwd === workspaceCwd ? resource.data : undefined;
  // 【補足】ペアリング操作: Channel 経由で話しかけてきた外部ユーザーを承認するための
  // 一覧（list）・承認（approve）・承認済み一覧（approvals）・取り消し（revoke）。
  // 別ワークスペースならそのクライアントのメソッドに対応付け、同じなら actions のものをそのまま使う。
  const pairing = useMemo<DaemonChannelPairingActions>(
    () =>
      workspaceClient
        ? {
            list: (name) =>
              workspaceClient.workspaceChannelPairingRequests(name),
            approve: (name, code) =>
              workspaceClient.approveWorkspaceChannelPairing(name, { code }),
            approvals: (name) =>
              workspaceClient.workspaceChannelPairingApprovals(name),
            revoke: (name, request) =>
              workspaceClient.revokeWorkspaceChannelPairingApproval(
                name,
                request,
              ),
          }
        : actions.channelPairing,
    [actions.channelPairing, workspaceClient],
  );

  // 【補足】QR ログイン操作（WeChat 等 QR コードでログインする Channel 向け【推測】）。
  // どの経路でもこのタブの clientId を必ず付けて呼ぶので、呼び出し側は ID を指定できない
  // （types.ts の DaemonChannelQrLoginHandlers のコメント参照）。release（ページ離脱時に keepalive 付きで送る）
  // だけは別ワークスペースでも actions 側の実装に workspaceCwd を渡して使う
  // （keepalive 送信の実装が actions 側にしか無いため【推測】）。
  const qrLogin = useMemo<DaemonChannelQrLoginHandlers>(() => {
    return workspaceClient
      ? {
          start: (name) =>
            workspaceClient.startWorkspaceChannelQrLogin(name, { clientId }),
          state: (loginId) =>
            workspaceClient.workspaceChannelQrLogin(loginId, { clientId }),
          cancel: (loginId) =>
            workspaceClient.cancelWorkspaceChannelQrLogin(loginId, {
              clientId,
            }),
          release: (loginId) =>
            actions.channelQrLogin.release(loginId, clientId, workspaceCwd),
        }
      : {
          start: (name) => actions.channelQrLogin.start(name, clientId),
          state: (loginId) => actions.channelQrLogin.state(loginId, clientId),
          cancel: (loginId) => actions.channelQrLogin.cancel(loginId, clientId),
          release: (loginId) =>
            actions.channelQrLogin.release(loginId, clientId, workspaceCwd),
        };
  }, [actions.channelQrLogin, workspaceClient, clientId, workspaceCwd]);

  return {
    data: current
      ? { catalog: current.catalog, snapshot: current.snapshot }
      : undefined,
    loading: resource.loading,
    error: resource.error,
    reload,
    catalog: current?.catalog ?? [],
    snapshot: current?.snapshot,
    channels: current?.snapshot.instances ?? {},
    createOrUpdate,
    remove,
    setStartup,
    start,
    stop,
    restart,
    pairing,
    qrLogin,
  };
}
