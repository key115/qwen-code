/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-extension-contributions.ts の
// publishManagedExtensionContributions() / readManagedExtensionContributions() の単体テスト。
// 拡張機能の貢献物（contributions）を 64 KiB パートに分割して永続化し、
// 読み戻し時にパートごとのダイジェスト照合で改ざん・破損を検出できることを確認する。
// 実際のストア（ManagedSessionResourceStore）の代わりに、下の store() が
// メモリ上の Map で publish / read を模倣する。

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import {
  publishManagedExtensionContributions,
  readManagedExtensionContributions,
} from './managed-extension-contributions.js';

// 【補足】インメモリのリソースストアのフェイク。publish は連番の resourceId
// （resource-0, resource-1, ...）を払い出し、本物と同様に SHA-256 ダイジェスト付きの
// 永続参照（ManagedSessionDurableRef）を返す。data を公開しているので、
// テストから保存済みバイト列を直接覗いたり書き換えたりできる。
function store() {
  const data = new Map<string, Buffer>();
  return {
    data,
    async publish(
      kind: string,
      bytes: Buffer,
    ): Promise<ManagedSessionDurableRef> {
      const resourceId = `resource-${data.size}`;
      data.set(resourceId, bytes);
      return {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
    },
    async read(ref: ManagedSessionDurableRef) {
      return data.get(ref.resourceId)!;
    },
  };
}

describe('Managed extension contribution resource closure', () => {
  // 【補足】'文'（UTF-8 で 3 バイト）× 60,000 ≒ 180 KB の本文を publish し、
  // (1) 保存された各パートが 64 KiB 以下であること、(2) 読み戻した結果が元と完全一致することを検証する。
  // マルチバイト文字がパート境界で分断されても、バイト列として連結してから JSON.parse するため
  // 文字化けしないことを確かめるのが目的。
  it('preserves UTF-8 bodies across 64 KiB parts', async () => {
    const resources = store();
    const contributions = {
      skills: [],
      commands: [],
      agents: [],
      context: [{ path: 'QWEN.md', body: '文'.repeat(60_000) }],
      mcpServers: {},
      hooks: {},
      settings: [],
    };
    const ref = await publishManagedExtensionContributions(
      resources,
      contributions,
    );
    expect(
      [...resources.data.values()].every((bytes) => bytes.length <= 64 * 1024),
    ).toBe(true);
    expect(await readManagedExtensionContributions(resources, ref)).toEqual(
      contributions,
    );
  });

  // 【補足】最初に publish されたパート（resource-0）の中身を保存後に書き換え、
  // 読み戻し時にパートのダイジェスト不一致として例外になることを検証する（改ざん・破損検出）。
  it('rejects a part whose stored bytes changed', async () => {
    const resources = store();
    const ref = await publishManagedExtensionContributions(resources, {
      skills: [],
      commands: [],
      agents: [],
      context: [],
      mcpServers: {},
      hooks: {},
      settings: [],
    });
    resources.data.set('resource-0', Buffer.from('changed'));
    await expect(
      readManagedExtensionContributions(resources, ref),
    ).rejects.toThrow('part does not match');
  });
});
