/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「このワークスペース（DaemonClient）で Live Voice 通話中か」という
// 在席状態（presence）を、React の外側で保持する小さなストア。
// - 書き込み: live/useLiveVoice.ts が接続中・接続完了・切断時に setLivePresence() を呼ぶ。
// - 読み取り: components/sidebar/WebShellSidebar.tsx が useLivePresence() でサイドバーに通話中表示を出す。
// 別コンポーネント間で状態を共有するため、React の state ではなくモジュール変数＋購読者リストを使う。
import { useSyncExternalStore } from 'react';
import type { DaemonClient, DaemonLiveStatus } from '@qwen-code/sdk/daemon';

// 【補足】state は 'connecting'（接続処理中）か、デーモンが返す通話状態のいずれか（ユニオン型）。
// coordinator は通話を取りまとめているセッション情報。
export interface LivePresence {
  callId?: string;
  state: 'connecting' | DaemonLiveStatus['state'];
  coordinator?: DaemonLiveStatus['coordinator'];
}

interface Entry {
  snapshot: LivePresence | undefined;
  listeners: Set<() => void>;
}

// 【補足】WeakMap はキー（DaemonClient）が他から参照されなくなると自動で GC されるマップ。
// Java の WeakHashMap に相当し、ワークスペースが閉じられた後にエントリが残り続けるのを防ぐ。
const entries = new WeakMap<DaemonClient, Entry>();

function entry(client: DaemonClient): Entry {
  let current = entries.get(client);
  if (!current) {
    current = { snapshot: undefined, listeners: new Set() };
    entries.set(client, current);
  }
  return current;
}

export function setLivePresence(
  client: DaemonClient,
  presence: LivePresence | undefined,
): void {
  const current = entry(client);
  // 【補足】意味のある差分（callId・state・coordinator のセッション ID）が無ければ通知しない。
  // 不要な再描画を防ぐため。
  if (
    current.snapshot?.callId === presence?.callId &&
    current.snapshot?.state === presence?.state &&
    current.snapshot?.coordinator?.sessionId ===
      presence?.coordinator?.sessionId
  ) {
    return;
  }
  current.snapshot = presence;
  current.listeners.forEach((listener) => listener());
}

export function getLivePresence(
  client: DaemonClient,
): LivePresence | undefined {
  return entry(client).snapshot;
}

export function useLivePresence(
  client: DaemonClient,
): LivePresence | undefined {
  // 【補足】useSyncExternalStore は React 外部のストアを購読する公式フック。
  // 第 1 引数: 購読関数（変化時に呼ぶ listener を登録し、解除関数を返す）
  // 第 2 引数: 現在のスナップショットを返す関数（値が変わったときだけ再描画される）
  return useSyncExternalStore(
    (listener) => {
      const current = entry(client);
      current.listeners.add(listener);
      return () => current.listeners.delete(listener);
    },
    () => entry(client).snapshot,
  );
}
