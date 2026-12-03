/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  TrajectoryPageLoader,
  TrajectoryPageResult,
} from './useTrajectoryWindow';

// 【補足】このファイルの役割: デーモンのトランスクリプト API（セッションの会話記録をページ単位で返す）を
// 呼ぶ「ページローダー関数」を、(クライアント, セッション) ごとに 1 つだけ作って使い回す。
// - App.tsx / components/artifacts/TrajectoryPanel.tsx が createTrajectoryPageLoader() でローダーを作り、
//   trajectory/useTrajectoryWindow.ts がそれを呼んでページを読み込む。

/**
 * The one client method this view needs. Narrower than `DaemonClient` so the
 * trajectory modules stay independent of the rest of its surface.
 *
 * 日本語
 * この画面が必要とする唯一のクライアントメソッド。`DaemonClient` より狭いインターフェースにして、
 * トラジェクトリ関連モジュールがクライアントの他の機能に依存しないようにしている。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、このメソッドを持つオブジェクトなら
 * DaemonClient でもテスト用のモックでも、implements 宣言なしでそのまま渡せる（Java の名目的型付けとの違い）。
 */
export interface TrajectoryTranscriptClient {
  getSessionTranscriptPage(
    sessionId: string,
    opts: {
      direction?: 'backward';
      limit?: number;
      cursor?: string;
    },
  ): Promise<TrajectoryPageResult>;
}

// 【補足】ローダー関数 → それが読むセッション ID/スコープ の対応表。trajectoryLoaderIdentity() で
// 「このローダーはどのセッションのものか」を逆引きするため（ライブストアとの突き合わせなどに使う）。
// WeakMap なので、ローダーが不要になれば自動的に GC される。
const IDENTITIES = new WeakMap<
  TrajectoryPageLoader,
  { sessionId: string; scope?: string }
>();

export function trajectoryLoaderIdentity(
  loader: TrajectoryPageLoader | undefined,
) {
  return loader ? IDENTITIES.get(loader) : undefined;
}

// 【補足】クライアント → (セッションキー → ローダー) のキャッシュ。同じ組み合わせなら同じ関数を返すため。
const LOADERS = new WeakMap<
  TrajectoryTranscriptClient,
  Map<string, TrajectoryPageLoader>
>();

/**
 * A page loader for one session, stable per (client, session).
 *
 * Identity matters: the loader is the window hook's effect dependency, so a
 * fresh function on every render would refetch the newest page on every render.
 *
 * Reads walk backward from the newest page, which is the one the reader wants —
 * the newest turn is the one they just watched run — following the cursor each
 * page hands back. It deliberately goes through the raw
 * client rather than
 * `DaemonSessionClient.getTranscriptPage`, which hydrates attachments and would
 * fetch image bytes this table never shows, and it never asks for the
 * `summary` projection, which rewrites the event stream the timing frames sit
 * in.
 *
 * 日本語
 * 1 セッション用のページローダー。(クライアント, セッション) ごとに同一の関数を返す。
 *
 * 関数の同一性が重要: ローダーはウィンドウ Hook（useTrajectoryWindow）の effect の依存値なので、
 * レンダーごとに新しい関数を作ると、レンダーのたびに最新ページを再取得してしまう。
 *
 * 読み込みは最新ページから過去に向かって進む。読み手が見たいのは最新ページ（たった今実行を見ていた
 * 最新ターン）であり、各ページが返すカーソルを辿って遡る。意図的に生のクライアントを使い、
 * `DaemonSessionClient.getTranscriptPage` は使わない: そちらは添付ファイルを展開（hydrate）するため、
 * この表では決して表示しない画像のバイト列まで取得してしまう。また `summary` 投影も要求しない:
 * それはタイミングフレームが載っているイベントストリームを書き換えてしまうため。
 */
export function createTrajectoryPageLoader(
  client: TrajectoryTranscriptClient,
  sessionId: string,
  scope?: string,
): TrajectoryPageLoader {
  let bySession = LOADERS.get(client);
  if (!bySession) {
    bySession = new Map();
    LOADERS.set(client, bySession);
  }
  const key = JSON.stringify([sessionId, scope ?? null]);
  const existing = bySession.get(key);
  if (existing) return existing;
  // A cursor already carries its direction, and the daemon refuses one sent
  // alongside `direction` as an invalid combination — so it is one or the
  // other, never both.
  // （カーソル自体が方向を持っており、デーモンは `direction` と一緒に送られたカーソルを不正な組み合わせとして
  //  拒否する。だからどちらか一方だけを送り、両方は決して送らない）
  const loader: TrajectoryPageLoader = ({ limit, cursor }) =>
    client.getSessionTranscriptPage(sessionId, {
      ...(cursor !== undefined ? { cursor } : { direction: 'backward' }),
      limit,
    });
  bySession.set(key, loader);
  IDENTITIES.set(loader, { sessionId, scope });
  return loader;
}
