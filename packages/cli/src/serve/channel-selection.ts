// 【補足】このファイルの役割: `qwen serve --channel <name>`（および設定 `serve.channels`、管理 API）で
// 指定されたチャネル名のリストを、ServeChannelSelection（./types.ts）に正規化するヘルパー。
// - 'all' は「全チャネル」を意味する特別な名前で、他の名前とは併用できない。
// 主な呼び出し元: ./channel-startup-restore.ts、./routes/workspace-channel-control.ts、
// ../commands/channel/daemon-worker.ts、./channel-worker-supervisor.ts、./channel-management-service.ts。
// （このファイルにはライセンスヘッダーが無い）

import type { ServeChannelSelection } from './types.js';

// 【補足】前後の空白を除いて 'all' かどうかを判定する。
export function isAllChannelSelectionName(name: string): boolean {
  return name.trim() === 'all';
}

// 【補足】生のチャネル名配列を正規化する。
//  - undefined / 空配列 → undefined（チャネル指定なし）
//  - 空文字（空白のみ）の名前 → エラー（label はエラーメッセージ用。既定 '--channel'）
//  - 重複は除去し、出現順を保つ
//  - 'all' を含む場合: 単独なら { mode: 'all' }、他の名前と混在ならエラー
//  - それ以外 → { mode: 'names', names }
// 戻り値の ServeChannelSelection は `mode` で判別するユニオン型。
export function normalizeServeChannelSelection(
  rawChannels: string[] | undefined,
  label = '--channel',
): ServeChannelSelection | undefined {
  if (rawChannels === undefined || rawChannels.length === 0) {
    return undefined;
  }

  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawChannels) {
    const name = raw.trim();
    if (!name) {
      throw new Error(`${label} requires a non-empty channel name.`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }

  if (names.some(isAllChannelSelectionName)) {
    if (names.length > 1) {
      throw new Error(`${label} all cannot be combined with channel names.`);
    }
    return { mode: 'all' };
  }

  return { mode: 'names', names };
}

// 【補足】正規化済みの選択を名前の配列に戻す（'all' モードは ['all']）。ワーカー起動引数
// （`--channel=<name>`）や pidfile 等に書き出す用途。names はコピーして返すので呼び出し側が変更しても安全。
export function channelSelectionNames(
  selection: ServeChannelSelection,
): string[] {
  return selection.mode === 'all' ? ['all'] : [...selection.names];
}
