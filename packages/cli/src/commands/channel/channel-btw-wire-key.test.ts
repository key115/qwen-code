import { describe, expect, it } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { CHANNEL_BTW_METHOD } from '@qwen-code/channel-base';

// 【補足】このファイルの役割: チャネル側（packages/channels/base/src/ChannelAgentBridge.ts の
// CHANNEL_BTW_METHOD）と ACP ブリッジ側（packages/acp-bridge/src/status.ts の
// SERVE_CONTROL_EXT_METHODS.sessionBtw）で、BTW（"by the way" = 実行中ターンへの割り込み補足）用の
// ACP 拡張メソッド名が一致していることを固定する通信契約（wire contract）テスト。
// 2 つのパッケージは互いに依存しておらず定数を共有できないため、両方を import できる cli パッケージで照合する。
// 不一致だと AcpBridge.ts の extMethod(CHANNEL_BTW_METHOD, ...) がデーモン側で未知のメソッドとして失敗する。

describe('channel BTW wire contract', () => {
  // 【補足】文字列値（'qwen/control/session/btw'）が完全一致することだけを検証する。
  it('matches the ACP method', () => {
    expect(CHANNEL_BTW_METHOD).toBe(SERVE_CONTROL_EXT_METHODS.sessionBtw);
  });
});
