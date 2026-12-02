import { describe, expect, it } from 'vitest';
import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';
import {
  CHANNEL_PROMPT_META_KEY as BRIDGE_CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY as BRIDGE_CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY as BRIDGE_CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';

// The channel bridges write the channel-turn classification under the
// channel-base key and the daemon-side strip/re-injection reads it under
// the acp-bridge key; the packages have no dependency path between them,
// so pin the wire contract here where both packages are importable.
// チャネルのブリッジはターンの分類を channel-base のキーで書き、デーモンが取り除いて再挿入する側では acp-bridge のキーで読む。
// 両パッケージは互いに依存しないため、両方をインポートできるここで通信の取り決めを検証する。
describe('channel prompt classification wire key', () => {
  it('is identical across channel-base and acp-bridge', () => {
    expect(CHANNEL_PROMPT_META_KEY).toBe(BRIDGE_CHANNEL_PROMPT_META_KEY);
    expect(CHANNEL_OUTPUT_MODE_META_KEY).toBe(
      BRIDGE_CHANNEL_OUTPUT_MODE_META_KEY,
    );
    // The launch origin of a channel turn rides the same strip/re-inject
    // path; a mismatch would drop detached workflow approvals and output.
    // チャネルターンの起動元も同じ経路で取り除いて再挿入する。
    // キーが一致しないと切り離して実行するワークフローの承認や出力が失われる。
    expect(CHANNEL_WORKFLOW_ORIGIN_META_KEY).toBe(
      BRIDGE_CHANNEL_WORKFLOW_ORIGIN_META_KEY,
    );
  });
});
