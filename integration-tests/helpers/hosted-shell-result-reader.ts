/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェル出力保持ゲートの「事後検証用リーダー」スクリプト。
// managed-agent-server の HostedWorkspaceToolTurnIT.java（Java の結合テスト）が、hosted-workspace-tool-turn-driver.ts
// の実行後（さらに Broker とシェル出力の生成プロセスが停止したことを確認した後）に
// `node --import tsx integration-tests/helpers/hosted-shell-result-reader.ts <結果JSON>` として別プロセスで起動する。
// 結果 JSON はドライバーが config.resultFile に書き出したもの。daemon とは独立した新しいライターとして HTTP セッションストアを開き、
// 保持（retain）されたツール結果のマニフェストと stdout/stderr の全バイトを読み直してダイジェストを照合する。
// 成功時は標準出力に HOSTED_SHELL_RETAINED_OUTPUT_OK を出し、Java 側がこの文字列の有無で合否を判定する。
// 【補足】ファイル全体がトップレベル await（ESM のモジュール直下で await できる機能）で書かれた
// スクリプトで、export は無い。assert が失敗すると例外でプロセスが非 0 終了する。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { ResourceToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import { parseToolResultManifestBytes } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】argv[2] はドライバーが書き出した結果 JSON のパス。storeUrl は HTTP セッションストアのベース URL、
// outputs は検証対象のツール出力（マニフェスト参照・実行呼び出し ID・期待ダイジェスト等）。
// `as {...}` は型アサーション（Java のキャストに近いが実行時チェックはしない）。
const config = JSON.parse(await readFile(process.argv[2], 'utf8')) as {
  storeUrl: string;
  outputs: Array<{
    sessionKey: ManagedSessionKey;
    manifestRef: ManagedSessionDurableRef;
    executionCallId: string;
    turnId: string;
    stdoutBytes: number;
    stdoutDigest: string;
    stderrDigest: string;
  }>;
};
assert.equal(config.outputs.length, 1);
for (const output of config.outputs) {
  // 【補足】各出力ごとにストアのクライアントを作る。writerId に新しい UUID を与えることで、
  // daemon とは別のライターとして読みに行く（再起動後の別プロセスからでも読めることの確認）。
  const stores = createHttpManagedSessionStores({
    baseUrl: config.storeUrl,
    sessionKey: output.sessionKey,
    writerId: randomUUID(),
  });
  await stores.journalStore.open({ sessionKey: output.sessionKey });
  const reader = new ResourceToolResultSegmentStore(stores.toolResultResources);
  try {
    // 【補足】マニフェスト（ツール結果の目録: テナント/セッション/呼び出し ID/ストリーム一覧/ダイジェスト）を
    // リソースストアから読み、識別情報と captureStatus === 'complete'（取りこぼしなく保存完了）を確認する。
    // contents は stdout と stderr の 2 ストリーム。
    const manifest = parseToolResultManifestBytes(
      await stores.resourceStore.read(output.manifestRef),
    );
    assert.equal(manifest.tenantId, output.sessionKey.tenantId);
    assert.equal(manifest.sessionId, output.sessionKey.sessionId);
    assert.equal(manifest.executionCallId, output.executionCallId);
    assert.equal(manifest.turnId, output.turnId);
    assert.equal(manifest.captureStatus, 'complete');
    assert.equal(manifest.contents.length, 2);
    for (const stream of manifest.contents) {
      // 【補足】16 MiB ずつ readRange() で範囲読み出しし、SHA-256 を逐次計算する（巨大出力でもメモリを
      // 使い切らないため）。expectedIdentity でマニフェストの同一性も読み出し側に検証させる。
      const digest = createHash('sha256');
      for (
        let offset = 0;
        offset < stream.byteLength;
        offset += 16 * 1024 * 1024
      ) {
        const range = await reader.readRange({
          manifestRef: output.manifestRef,
          expectedIdentity: manifest,
          streamId: stream.streamId,
          offset,
          length: Math.min(16 * 1024 * 1024, stream.byteLength - offset),
        });
        assert.equal(range.status, 'ok');
        if (range.status === 'ok') digest.update(range.result);
      }
      const actual = digest.digest('hex');
      assert.equal(actual, stream.digest);
      assert.equal(
        actual,
        stream.streamId === 'stdout'
          ? output.stdoutDigest
          : output.stderrDigest,
      );
      if (stream.streamId === 'stdout')
        assert.equal(stream.byteLength, output.stdoutBytes);
      // 【補足】末尾 12 バイトが `${streamId}-tail\0`（例: "stdout-tail\0"）であることを確認し、
      // 出力の最後まで切り詰めずに保存されていることを検証する。末尾マーカーは
      // hosted-workspace-tool-turn-driver.ts がエージェントに実行させるシェルコマンド側で書き出している。
      const tail = await reader.readRange({
        manifestRef: output.manifestRef,
        expectedIdentity: manifest,
        streamId: stream.streamId,
        offset: stream.byteLength - 12,
        length: 12,
      });
      assert.equal(tail.status, 'ok');
      if (tail.status === 'ok')
        assert.equal(tail.result.toString(), `${stream.streamId}-tail\0`);
    }
  } finally {
    // 【補足】成否にかかわらずリーダーとストア接続を閉じる（Java の try-finally と同じ）。
    await reader.close();
    await stores.close();
  }
}
console.log('HOSTED_SHELL_RETAINED_OUTPUT_OK');
