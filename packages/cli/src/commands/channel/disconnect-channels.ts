// 【補足】このファイルの役割: 起動中の全チャネル（Telegram 等への接続）を停止し、送信中のメッセージ等の
// 後始末（drain）が終わるのを、任意のタイムアウト付きで待つ共通関数。
// 呼び出し元: start.ts の disconnectStartedChannels()（qwen channel start の終了時）と
// daemon-worker.ts（デーモンワーカーの停止時）。
import type { ChannelBase } from '@qwen-code/channel-base';

interface DisconnectChannelsOptions {
  timeoutMs?: number;
  onTimeout?: () => void;
}

// 【補足】処理の流れ:
//   1. 各チャネルに disconnect() を同期的に要求し、waitForDisconnect()（任意実装なので `?.()` で呼ぶ）が
//      返す Promise を集める。1 つのチャネルの例外で他の停止が止まらないよう、個別に try/catch する。
//   2. 全 drain を Promise.all で待つ。個々の失敗は catch で握りつぶし、全体を reject させない。
//   3. timeoutMs 指定時は Promise.race でタイマーと競争させ、先に時間切れになれば onTimeout を呼んで
//      待たずに戻る（停止処理全体がハングしないように）。
// timer.unref() はこのタイマーだけが残っていてもプロセス終了を妨げないようにする Node.js の機能。
// finally で clearTimeout し、drain が先に終わった場合にタイマーが残らないようにしている。
export async function disconnectChannels(
  channels: Iterable<ChannelBase>,
  options: DisconnectChannelsOptions = {},
): Promise<void> {
  const drains: Array<Promise<void>> = [];
  for (const channel of channels) {
    try {
      channel.disconnect();
    } catch {
      // best-effort
      // 可能な範囲で処理する。
    }
    try {
      const drain = channel.waitForDisconnect?.();
      if (drain) drains.push(drain.catch(() => undefined));
    } catch {
      // best-effort
      // 可能な範囲で処理する。
    }
  }
  const draining = Promise.all(drains).then(() => undefined);
  const timeoutMs = options.timeoutMs;
  if (timeoutMs === undefined) {
    await draining;
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      draining,
      new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            options.onTimeout?.();
            resolve();
          },
          Math.max(0, timeoutMs),
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
