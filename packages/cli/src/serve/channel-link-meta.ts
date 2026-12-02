/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネルのイベントジャーナル（event journal）画面で、各行を GitHub の
// PR/Issue ページへリンクするためのメタ情報（type / baseUrl / webOrigin）を、設定から抽出する。
// トークン等の秘密情報は決して含めない。
// 呼び出し元: ./routes/workspace-channel-management.ts（イベント一覧の HTTP ルート）。
// 所有判定には ./channel-workspace-grouping.ts の resolveChannelOwnerCwd() を使い、ワーカーの
// グルーピングと同じ基準でワークスペース分離を保つ。

import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import { resolveGithubWebOrigin } from '@qwen-code/channel-github/web-origin';
import { resolveChannelOwnerCwd } from './channel-workspace-grouping.js';

/**
 * Non-secret metadata the channel events page needs to link a journal row to
 * its PR/issue web page. Only these fields ever leave the daemon here;
 * tokens and every other config field stay out. `webOrigin` is the resolved
 * GitHub web origin, emitted so browser clients concatenate a ready origin
 * instead of re-deriving the API-root mapping (the browser bundle cannot
 * import the Node-only channel package).
 *
 * 日本語
 * チャネルのイベント画面が、ジャーナルの行をその PR/Issue の Web ページへリンクするのに必要な、
 * 秘密でないメタデータ。ここからデーモンの外に出るのはこれらのフィールドだけで、トークンや他の
 * 設定フィールドは含めない。`webOrigin` は解決済みの GitHub Web オリジンで、ブラウザ側が API ルートの
 * 対応付けを再計算せず、そのままオリジンを連結できるように出力する（ブラウザ向けバンドルは
 * Node 専用のチャネルパッケージを import できないため）。
 */
export interface ChannelLinkMeta {
  type?: string;
  baseUrl?: string;
  webOrigin?: string;
}

/**
 * Link metadata for the channels named in a workspace's event journal,
 * resolved from the MERGED (system + user + workspace) settings the channel
 * workers run with. The management listing is scope-local, so a channel
 * configured in user/system settings with `cwd` pointing at this workspace
 * has no entry there even though its journal rows appear on this page.
 *
 * Workspace isolation mirrors the worker grouping: a channel owns this
 * workspace iff its resolved cwd canonicalizes back to it, so a user-scope
 * channel aimed at another project never leaks its metadata here.
 *
 * `loadChannels` must be a side-effect-free merged view (the route builds it
 * with `readSettingsSnapshot` on the runtime's effective environment): the
 * default `loadSettings(cwd)` would write the queried workspace's `.env`
 * into the daemon's process-global environment and could rewrite a corrupt
 * workspace settings file — both unacceptable on a read-only polling route.
 *
 * 日本語
 * ワークスペースのイベントジャーナルに現れるチャネルのリンク用メタデータを、チャネルワーカーが実際に
 * 使うマージ済み（system + user + workspace）設定から解決する。管理一覧はスコープ単位なので、
 * user/system 設定に書かれ `cwd` がこのワークスペースを指すチャネルは、ジャーナル行がこのページに
 * 出ていても管理一覧には載らない。
 *
 * ワークスペースの分離はワーカーのグルーピングと同じ: チャネルがこのワークスペースを所有するのは、
 * 解決した cwd を正規化（canonicalize）した結果がこのワークスペースに一致する場合に限る。したがって
 * 別プロジェクトを向いた user スコープのチャネルのメタデータがここに漏れることはない。
 *
 * `loadChannels` は副作用の無いマージ済みビューでなければならない（ルート側はランタイムの実効環境で
 * `readSettingsSnapshot` を使って作る）。既定の `loadSettings(cwd)` は、問い合わせたワークスペースの
 * `.env` をデーモンのプロセス全体の環境変数に書き込み、壊れたワークスペース設定ファイルを書き換える
 * 可能性もある — どちらも読み取り専用のポーリング用ルートでは許されない。
 *
 * 【補足】引数: events はジャーナル行（channel 名だけ使う）、workspaceCwd は対象ワークスペース、
 * loadChannels は cwd → 設定の `channels` オブジェクト。戻り値はチャネル名 → ChannelLinkMeta のマップ。
 * 処理: (1) イベントに出たチャネル名を集める (2) 設定に存在しオブジェクトであるものだけ対象
 * (3) 所有 cwd がこのワークスペースでなければ除外 (4) type/baseUrl と、github なら webOrigin を詰める。
 */
export function channelLinkMetaForEvents(
  events: ReadonlyArray<{ channel: string }>,
  workspaceCwd: string,
  loadChannels: (cwd: string) => Record<string, unknown>,
): Record<string, ChannelLinkMeta> {
  const names = new Set(events.map((event) => event.channel));
  if (names.size === 0) return {};
  const merged = loadChannels(workspaceCwd);
  const ownerCwd = canonicalizeWorkspace(workspaceCwd);
  const entries: Array<[string, ChannelLinkMeta]> = [];
  for (const name of names) {
    // 【補足】Object.hasOwn で自身のプロパティだけを見る（"toString" などプロトタイプ由来の名前を除外）。
    if (!Object.hasOwn(merged, name)) continue;
    const entry = merged[name];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const config = entry as Record<string, unknown>;
    const rawCwd = config['cwd'];
    try {
      const resolved = resolveChannelOwnerCwd(
        typeof rawCwd === 'string' && rawCwd.length > 0 ? rawCwd : undefined,
        workspaceCwd,
      );
      if (resolved !== ownerCwd) continue;
    } catch {
      // A cwd that cannot be canonicalized (e.g. EACCES) cannot own this
      // workspace; same treatment as the worker grouping.
      // 正規化できない cwd（例: EACCES）はこのワークスペースを所有できない。ワーカーのグルーピングと同じ扱い。
      continue;
    }
    const meta: ChannelLinkMeta = {};
    if (typeof config['type'] === 'string') meta.type = config['type'];
    if (typeof config['baseUrl'] === 'string') meta.baseUrl = config['baseUrl'];
    if (config['type'] === 'github') {
      meta.webOrigin = resolveGithubWebOrigin(config['baseUrl']);
    }
    if (Object.keys(meta).length > 0) entries.push([name, meta]);
  }
  // Object.fromEntries defines own properties, so a journal channel named
  // "__proto__" becomes a plain data key instead of polluting the prototype.
  // Object.fromEntries は自身のプロパティとして定義するので、ジャーナル上のチャネル名が
  // "__proto__" でもただのデータキーになり、プロトタイプ汚染（prototype pollution）は起きない。
  return Object.fromEntries(entries);
}
