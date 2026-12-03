/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo } from 'react';
import type { DaemonChannelEventsQuery } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type {
  DaemonChannelEventEntry,
  DaemonChannelEventList,
  DaemonResourceOptions,
} from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

// 【補足】このファイルの役割: ワークスペースの Channel（Telegram・DingTalk・Feishu 等の外部チャットとの連携インスタンス。
// 実装は packages/channels/*）のイベント記録（journal）を定期ポーリングで取得する React フック。
// daemon-react-sdk.ts では useChannelEvents として公開され、components/channels/ChannelEventsPage.tsx が利用する。
// 主な特徴:
//   - 別ワークスペース（workspaceCwd 指定）なら client.workspaceByCwd() のクライアント経由、
//     Provider のワークスペースなら actions.listChannelEvents() 経由で取得する。
//   - タブが非表示の間はポーリングを止める（document.visibilityState）。
//   - 取得結果にクエリキーを付け、表示中の条件と一致しない古いデータを隠す。

// 【補足】ポーリング間隔（ミリ秒）。`5_000` の `_` は数値の区切り文字で、値は 5000（Java と同じ記法）。
/** Channels react within seconds; a diagnostic view can lag a little. （Channel 自体は数秒以内に反応するが、診断ビューは多少遅れてもよい） */
export const CHANNEL_EVENTS_RELOAD_MS = 5_000;

interface DaemonChannelEventsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
  /** Restrict the timeline to one Channel instance. （タイムラインを 1 つの Channel インスタンスに絞り込む） */
  channel?: string;
  // 【補足】`DaemonChannelEventEntry['type'][]` はイベント型の type プロパティ（文字列リテラルのユニオン型）の配列。
  types?: readonly DaemonChannelEventEntry['type'][];
  limit?: number;
}

/** A loaded journal together with the query that produced it. （読み込んだ journal と、それを生成したクエリの組） */
interface ChannelEventsSnapshot {
  queryKey: string;
  list: DaemonChannelEventList;
}

/**
 * A workspace's Channel event journal, polled while `enabled`. The page can
 * also call `reload` for an explicit refresh.
 *
 * 日本語
 * ワークスペースの Channel イベント journal。`enabled` の間はポーリングで取得し続ける。
 * 画面側は明示的な更新のために `reload` を呼ぶこともできる。
 */
export function useDaemonChannelEvents(
  options: DaemonChannelEventsOptions = {},
) {
  const {
    actions,
    client,
    workspaceCwd: providerWorkspaceCwd,
  } = useDaemonWorkspace();
  const { workspaceCwd: requestedWorkspaceCwd, ...resourceOptions } = options;
  const workspaceCwd = requestedWorkspaceCwd ?? providerWorkspaceCwd;
  const usesProviderWorkspace = workspaceCwd === providerWorkspaceCwd;
  // 【補足】Provider と別のワークスペースを対象にする場合だけ、そのワークスペース専用のクライアント
  // （workspace-qualified ルート `/workspaces/<id>/...` を叩く WorkspaceDaemonClient）を作る。
  // useMemo で cwd が変わらない限り同じインスタンスを再利用する。
  const workspaceClient = useMemo(
    () =>
      workspaceCwd && !usesProviderWorkspace
        ? client.workspaceByCwd(workspaceCwd)
        : undefined,
    [client, usesProviderWorkspace, workspaceCwd],
  );
  const enabled =
    resourceOptions.enabled !== false && workspaceCwd !== undefined;
  const { channel, limit } = resourceOptions;
  // An array literal from props changes identity on every render, which would
  // restart the poll on each one; the joined key keeps it stable.
  //
  // 日本語
  // props で渡される配列リテラルはレンダーごとに別オブジェクト（参照が変わる）になり、そのままでは
  // 毎回ポーリングが再始動してしまう。カンマで連結した文字列キーにすることで値が同じなら安定させる。
  const typesKey = (resourceOptions.types ?? []).join(',');
  const types = useMemo(
    () =>
      typesKey
        ? (typesKey.split(',') as DaemonChannelEventEntry['type'][])
        : undefined,
    [typesKey],
  );

  // The resource keeps its previous data while a new query is in flight or
  // after it fails, so every snapshot is tagged with the query that produced
  // it and mismatched data is masked — otherwise the last workspace's rows
  // (and their Channel names) would show under the newly selected one.
  // NUL cannot appear in any part: the management route rejects control
  // characters in an instance name, journal names are sanitized, and a
  // filesystem path cannot contain it.
  //
  // 日本語
  // リソースは新しいクエリの実行中や失敗後も前回のデータを保持し続けるため、各スナップショットに
  // それを生成したクエリのタグを付け、条件が一致しないデータは隠す。そうしないと、直前のワークスペースの行
  // （とその Channel 名）が新しく選択したワークスペースの下に表示されてしまう。
  // 区切り文字の NUL（\u0000）はどの要素にも現れ得ない: 管理ルートはインスタンス名の制御文字を拒否し、
  // journal 名はサニタイズされ、ファイルシステムのパスにも NUL は含められないため。
  const queryKey = [
    workspaceCwd ?? '',
    channel ?? '',
    typesKey,
    limit ?? '',
  ].join('\u0000');

  const load = useCallback(async (): Promise<ChannelEventsSnapshot> => {
    if (!workspaceCwd) {
      throw new Error('Channel events require a workspace.');
    }
    // 【補足】条件付きスプレッド `...(cond ? { key } : {})` で、指定がある項目だけをクエリに含める
    // （undefined のプロパティを送らないための TypeScript/JavaScript の定番パターン）。
    const query: DaemonChannelEventsQuery = {
      ...(limit !== undefined ? { limit } : {}),
      ...(channel ? { channels: [channel] } : {}),
      ...(types ? { types } : {}),
    };
    const list = workspaceClient
      ? await workspaceClient.workspaceChannelEvents(query)
      : await actions.listChannelEvents(query);
    return { queryKey, list };
  }, [actions, channel, limit, queryKey, types, workspaceClient, workspaceCwd]);
  // 【補足】autoLoad は無効化し、読み込みタイミングは下の effect のポーリングだけで制御する。
  const resource = useDaemonResource(load, {
    ...resourceOptions,
    autoLoad: false,
    enabled,
  });
  const { reload } = resource;

  // 【補足】ポーリングの本体。setInterval ではなく「1 回読み込み → 完了後に次のタイマーを張る」
  // setTimeout の連鎖にしているので、遅いレスポンスでもリクエストが重ならない。
  // reload（= 対象ワークスペースやクエリ）が変わると effect が作り直され、即座に読み込み直す。
  // クリーンアップで cancelled=true にし、タイマーとイベントリスナーを解除する。
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let inFlight = false;
    let timer = 0;
    const schedule = () => {
      // A forgotten background tab must not keep reading journals on a daemon
      // that is also serving sessions. Check again when the timer fires: the
      // tab can go hidden after the timer was armed.
      //
      // 日本語
      // 放置されたバックグラウンドタブが、セッション処理も担っているデーモンの journal を読み続けてはならない。
      // タイマー発火時にも再確認する: タイマーを張った後にタブが非表示になることがあるため。
      if (document.visibilityState === 'hidden') return;
      timer = window.setTimeout(() => {
        if (document.visibilityState === 'hidden') return;
        void run();
      }, CHANNEL_EVENTS_RELOAD_MS);
    };
    const run = async () => {
      // One cycle at a time. Restoring visibility while a request is pending
      // would otherwise start a second run: both settle, both call schedule(),
      // and only the last timer handle is kept — the other polls forever, so
      // ordinary tab switches on a slow response multiply journal reads.
      //
      // 日本語
      // 1 サイクルずつ実行する。リクエスト待ちの間にタブが再表示されると 2 本目の run が始まってしまい、
      // 両方が完了して両方が schedule() を呼ぶ。保持されるタイマーハンドルは最後の 1 つだけなので、
      // もう一方は永遠にポーリングし続ける。つまり遅いレスポンス中の普通のタブ切り替えで journal の読み込みが増殖する。
      if (inFlight) return;
      inFlight = true;
      try {
        await reload();
      } finally {
        inFlight = false;
      }
      if (cancelled) return;
      schedule();
    };
    // 【補足】タブが再表示されたら待機中のタイマーを捨てて即座に読み込む（非表示中は schedule が止まっているため）。
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') return;
      window.clearTimeout(timer);
      void run();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (document.visibilityState !== 'hidden') void run();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, reload]);

  // 【補足】現在のクエリと一致するスナップショットだけを data として返す（不一致なら undefined）。
  const data =
    resource.data?.queryKey === queryKey ? resource.data.list : undefined;
  return { ...resource, data };
}
