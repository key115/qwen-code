/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「別のクライアント（別タブや別端末）から同じセッションに
// プロンプトが送られた」ことを、アプリ内の別の場所へ知らせる簡易な Pub/Sub（発行/購読）。
// - 発行側: daemon/session/DaemonSessionProvider.tsx。受信したイベントの送信元クライアント ID が
//   自分と異なるとき publishSidechannelRemotePrompt() を呼ぶ（daemon/remotePromptSidechannel.ts 経由）。
// - 購読側: hooks/useComposerCore.ts。通知を受けると入力履歴をサーバーと同期し直し、
//   他端末で送ったプロンプトも ↑キーの履歴に出るようにする。
// React の状態を経由せずモジュールレベルの Set で配るため、再レンダーを起こさず軽量。
export interface RemotePromptSidechannelEvent {
  sessionId: string;
  kind: 'prompt';
}

type RemotePromptListener = (event: RemotePromptSidechannelEvent) => void;

const listeners = new Set<RemotePromptListener>();

// 【補足】購読を登録し、「購読解除する関数」を返す。React の useEffect の戻り値として
// そのまま使え、コンポーネントのアンマウント時に自動で解除される。
export function subscribeSidechannelRemotePrompt(
  listener: RemotePromptListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishSidechannelRemotePrompt(
  event: RemotePromptSidechannelEvent,
): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Sidechannel listeners are best-effort; never disrupt session delivery.
      // サイドチャネルのリスナーはベストエフォート。リスナーの例外でセッションのイベント配信を止めない。
    }
  }
}
