import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AndroidDeviceManager, AndroidRobot } from '../src/android';
import { createMcpServer } from '../src/server';

// 【補足】このファイルの役割: MCP ツール mobile_ui_dump（src/server.ts）が、UIAutomator の XML（UI 階層）を
// 加工せずそのまま返す/保存することを検証する。実端末は使わず、MCP サーバーとクライアントをメモリ内で接続して呼ぶ。
//
// 【補足】テストの流れ:
// 1. AndroidDeviceManager / AndroidRobot の prototype メソッドを差し替え（モンキーパッチ）、
//    架空の端末 'test-device' と固定 XML を返すようにする（Java でいうモック/スタブを手で作る形）
// 2. 相対座標モード（MOBILE_MCP_COORDINATE_SPACE）を無効化。有効だと座標の書き換えが入る可能性があるため、
//    bounds="[12,34][1080,2160]" の絶対座標が保たれることを確かめたい
// 3. InMemoryTransport.createLinkedPair() でクライアント/サーバー用の対のトランスポートを作り、stdio などを使わずに接続
// 4. 戻り値の text が XML と完全一致すること、output_path 指定時にファイルへ同じ内容が書かれることを確認
// 5. finally で一時ファイル削除・接続クローズ・prototype と環境変数の復元を行い、他テストへ影響を残さない
test('mobile_ui_dump preserves absolute bounds from UIAutomator', async () => {
  const originalGetConnectedDevices =
    AndroidDeviceManager.prototype.getConnectedDevices;
  const originalDumpUiHierarchy = AndroidRobot.prototype.dumpUiHierarchy;
  const originalCoordinateSpace = process.env.MOBILE_MCP_COORDINATE_SPACE;
  const xml =
    '<hierarchy><node text="OK" bounds="[12,34][1080,2160]"/></hierarchy>';
  // 【補足】出力先は一時ディレクトリ。サーバー側の validateOutputPath()（src/utils.ts）は許可ディレクトリ配下かを
  // シンボリックリンク解決後のパスで判定する。macOS では /tmp が /private/tmp へのリンクなので実体パスを直接使っている。
  const outputDirectory =
    process.platform === 'darwin' ? '/private/tmp' : os.tmpdir();
  const outputPath = path.join(
    outputDirectory,
    `mobile-ui-dump-${crypto.randomUUID()}.xml`,
  );

  AndroidDeviceManager.prototype.getConnectedDevices = () => [
    { deviceId: 'test-device', deviceType: 'mobile' },
  ];
  AndroidRobot.prototype.dumpUiHierarchy = async () => xml;
  delete process.env.MOBILE_MCP_COORDINATE_SPACE;

  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: 'mobile_ui_dump',
      arguments: { device: 'test-device' },
    });

    expect(result.content).toContainEqual({ type: 'text', text: xml });

    await client.callTool({
      name: 'mobile_ui_dump',
      arguments: { device: 'test-device', output_path: outputPath },
    });

    expect(fs.readFileSync(outputPath, 'utf-8')).toBe(xml);
  } finally {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }
    await client.close();
    await server.close();
    AndroidDeviceManager.prototype.getConnectedDevices =
      originalGetConnectedDevices;
    AndroidRobot.prototype.dumpUiHierarchy = originalDumpUiHierarchy;
    if (originalCoordinateSpace === undefined) {
      delete process.env.MOBILE_MCP_COORDINATE_SPACE;
    } else {
      process.env.MOBILE_MCP_COORDINATE_SPACE = originalCoordinateSpace;
    }
  }
});
