/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dws-environment.ts の dwsProcessEnvironment() が、外部 CLI `dws` に渡す
// 環境変数を許可リスト方式で絞り込めているかを検証するテスト。
// 子プロセスに親の環境変数を丸ごと渡すと、モデルの API キー等が dws 側に漏れるため重要なセキュリティ検査。
import { describe, expect, it } from 'vitest';
import { dwsProcessEnvironment } from './dws-environment.js';

describe('DWS process environment', () => {
  // 【補足】入力には「残すべきもの」と「捨てるべきもの」を混ぜている:
  // - 残す: HOME / Path（Windows 風の大小文字混在名でも大文字比較で通る）/ プロキシ / ロケール /
  //   CA 証明書 / DWS_* / XDG_* / AONE_SANDBOX_ID。
  // - 捨てる: OPENAI_API_KEY・QWEN_SERVER_TOKEN・OTHER_CHANNEL_SECRET（無関係な秘密情報）。
  // さらに DWS_AGENT_PRODUCT は入力の 'openclaw' ではなく常に 'qwen-code' で上書きされ、
  // NO_COLOR=1（カラー出力を抑えて JSON 解析を安定させる）が追加されることも確認している。
  it('keeps runtime and DWS settings without forwarding unrelated secrets', () => {
    expect(
      dwsProcessEnvironment({
        HOME: '/srv/qwen',
        Path: '/usr/local/bin:/usr/bin',
        HTTPS_PROXY: 'http://proxy.example',
        LC_ALL: 'en_US.UTF-8',
        NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
        DWS_DISABLE_KEYCHAIN: '1',
        DWS_AGENT_PRODUCT: 'openclaw',
        AONE_SANDBOX_ID: 'sandbox-id',
        XDG_DATA_HOME: '/srv/qwen/data',
        OPENAI_API_KEY: 'model-secret',
        QWEN_SERVER_TOKEN: 'daemon-secret',
        OTHER_CHANNEL_SECRET: 'channel-secret',
      }),
    ).toEqual({
      HOME: '/srv/qwen',
      Path: '/usr/local/bin:/usr/bin',
      HTTPS_PROXY: 'http://proxy.example',
      LC_ALL: 'en_US.UTF-8',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
      DWS_DISABLE_KEYCHAIN: '1',
      DWS_AGENT_PRODUCT: 'qwen-code',
      AONE_SANDBOX_ID: 'sandbox-id',
      XDG_DATA_HOME: '/srv/qwen/data',
      NO_COLOR: '1',
    });
  });
});
