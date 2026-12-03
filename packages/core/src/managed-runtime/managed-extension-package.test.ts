/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-extension-package.ts のワイヤー形式パーサーの単体テスト。
// - parseManagedExtensionPin(s): 拡張パッケージのピン（extensionId + リビジョン + ダイジェスト）
// - parseManagedExtensionApplyCommand: 拡張選択や MCP サーバー変更を適用するコマンド
// - parseManagedExtensionEffectiveBundle: 適用後の実効設定バンドル
// 外部（HTTP 経由のクライアントや Java サーバー）から届く値を信頼せず、形式・上限・秘密情報の混入を
// 厳密に拒否できるか、またバンドルが HTTP ストアのインライン上限（http-managed-session-store.ts の
// managedSessionInlineResourceBytes()）に収まるかを確認する。

import { describe, expect, it } from 'vitest';
import {
  parseManagedExtensionApplyCommand,
  parseManagedExtensionEffectiveBundle,
  parseManagedExtensionPin,
  parseManagedExtensionPins,
} from './managed-extension-package.js';
import { managedSessionInlineResourceBytes } from './http-managed-session-store.js';

// 【補足】テスト用の正常なピン。packageDigest は小文字 64 桁 hex（SHA-256）。
const pin = {
  extensionId: 'reviewer',
  packageRevision: 2,
  packageDigest: 'a'.repeat(64),
};

describe('Managed extension pins', () => {
  // 【補足】パース結果が入力のコピーであり（入力を後から書き換えても影響しない）、
  // Object.freeze で凍結（Java の不変オブジェクト相当）されていることを検証する。
  it('copies and freezes the complete package and settings identity', () => {
    const input = { ...pin, settingsRevision: 3 };
    const parsed = parseManagedExtensionPin(input);
    input.packageRevision = 4;
    expect(parsed).toEqual({ ...pin, settingsRevision: 3 });
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it.each([
    { ...pin, packageRevision: 0 },
    { ...pin, packageRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...pin, packageDigest: 'A'.repeat(64) },
    { ...pin, extensionId: '../other-workspace' },
    { ...pin, settingsRevision: 0 },
    { ...pin, settings: { secret: 'must-not-be-in-a-pin' } },
    // 【補足】リビジョン 0 や安全な整数範囲外、大文字のダイジェスト、パストラバーサルを含む ID、
    // そしてピンに含めてはいけない設定値（秘密情報になり得る settings）を拒否することを検証する。
  ])('rejects an invalid or non-public pin %j', (input) => {
    expect(() => parseManagedExtensionPin(input)).toThrow();
  });

  // 【補足】同じ extensionId が重複した一覧は「後勝ち」で黙って選ばず、エラーにすることを検証する。
  // 空配列は正当（拡張なし）。
  it('rejects duplicate identities instead of selecting the last version', () => {
    expect(() =>
      parseManagedExtensionPins([pin, { ...pin, packageRevision: 3 }]),
    ).toThrow(/duplicate/u);
    expect(parseManagedExtensionPins([])).toEqual([]);
  });
});

describe('Managed extension apply commands', () => {
  const command = {
    operationId: '11111111-1111-4111-8111-111111111111',
    actorKey: 'b'.repeat(64),
    expectedRevision: 0,
    extensions: [pin],
  };

  // 【補足】適用コマンドの extensions は差分ではなく「選択の全置換」なので、
  // 空配列（全拡張の解除）もそのまま保持されることを検証する。
  it('retains a complete replacement selection, including an empty one', () => {
    expect(parseManagedExtensionApplyCommand(command)).toEqual(command);
    expect(
      parseManagedExtensionApplyCommand({ ...command, extensions: [] })
        .extensions,
    ).toEqual([]);
  });

  it.each([
    { ...command, expectedRevision: -1 },
    { ...command, operationId: 'retry-with-new-operation' },
    { ...command, actorKey: '' },
    { ...command, force: true },
    // 【補足】負の期待リビジョン、UUID でない operationId、空の actorKey、未知のフィールド（force）を拒否する。
  ])('refuses invalid operation identity or revision %j', (input) => {
    expect(() => parseManagedExtensionApplyCommand(input)).toThrow();
  });

  // 【補足】MCP サーバー選択の上限（有効な＝live なエントリ 32 件）について、
  // 削除済みの墓標（tombstone、state='removed'）は上限に数えないことを検証する。
  it('charges only live MCP selections against the 32-entry capacity', () => {
    const server = (index: number, state: string) => ({
      serverId: `server-${index}`,
      serverRevision: 1,
      definitionDigest: 'c'.repeat(64),
      state,
    });
    const mcpChangeFor = (servers: unknown[]) => ({
      ...command,
      mcpChange: {
        action: 'add',
        serverId: 'server-0',
        expectedRevision: 0,
        servers,
      },
    });
    // 32 live + 1 tombstone: the tombstone does not count against the cap.
    // 有効 32 件 + 墓標 1 件: 墓標は上限に数えない。
    const accepted = parseManagedExtensionApplyCommand(
      mcpChangeFor([
        ...Array.from({ length: 32 }, (_, index) => server(index, 'disabled')),
        server(32, 'removed'),
      ]),
    );
    expect(accepted.mcpChange?.servers).toHaveLength(33);
    // 33 live (all disabled, so the 16-enabled quota cannot fire): rejected.
    // 有効 33 件（すべて disabled なので「enabled は 16 件まで」の制限は発動しない）: 拒否される。
    expect(() =>
      parseManagedExtensionApplyCommand(
        mcpChangeFor(
          Array.from({ length: 33 }, (_, index) => server(index, 'disabled')),
        ),
      ),
    ).toThrow(/MCP selection/);
  });

  // 【補足】墓標を含めた MCP スナップショット全体の上限（MAX_MCP_SELECTION_ENTRIES = 96 件）を検証する。
  // 有効 32 + 墓標 64 = 96 件は受理、墓標が 65 件で 97 件になると拒否される。
  it('bounds the retained MCP snapshot including tombstones', () => {
    const server = (index: number, state: string) => ({
      serverId: `server-${index}`,
      serverRevision: 1,
      definitionDigest: 'c'.repeat(64),
      state,
    });
    const mcpChangeFor = (servers: unknown[]) => ({
      ...command,
      mcpChange: {
        action: 'add',
        serverId: 'server-0',
        expectedRevision: 0,
        servers,
      },
    });
    const atTotal = parseManagedExtensionApplyCommand(
      mcpChangeFor([
        ...Array.from({ length: 32 }, (_, index) => server(index, 'disabled')),
        ...Array.from({ length: 64 }, (_, index) =>
          server(32 + index, 'removed'),
        ),
      ]),
    );
    expect(atTotal.mcpChange?.servers).toHaveLength(96);
    expect(() =>
      parseManagedExtensionApplyCommand(
        mcpChangeFor([
          ...Array.from({ length: 32 }, (_, index) =>
            server(index, 'disabled'),
          ),
          ...Array.from({ length: 65 }, (_, index) =>
            server(32 + index, 'removed'),
          ),
        ]),
      ),
    ).toThrow(/MCP selection/);
  });

  // 【補足】ID を最大長（128 文字）、リビジョンを最大値近くにした「最悪ケース」のバンドルでも
  // JSON のバイト数がインラインリソース上限に収まること、適用コマンド側の mcpChange が
  // バンドルに二重に埋め込まれていないことを検証する。
  it('composes the retained snapshot once, inside the bundle byte limit', () => {
    const widestId = (prefix: string, index: number) =>
      `${prefix}${index}`.padEnd(128, 'x');
    const pin = (serverId: string) => ({
      serverId,
      serverRevision: 9_007_199_254_740_990,
      definitionDigest: 'a'.repeat(64),
    });
    const bundle = parseManagedExtensionEffectiveBundle({
      kind: 'managed-extension-config-bundle',
      formatVersion: 1,
      configRevision: 1,
      executionMode: 'linux-cgroup',
      mcpRevision: 1,
      independentMcpSelections: Array.from({ length: 96 }, (_, index) => ({
        ...pin(widestId(index < 32 ? 'live-' : 'removed-', index)),
        state: index === 0 ? 'enabled' : index < 32 ? 'disabled' : 'removed',
      })),
      baseMcpServers: Array.from({ length: 16 }, (_, index) =>
        pin(widestId('base-', index)),
      ),
      baseHookCatalog: null,
      packages: Array.from({ length: 32 }, (_, index) => ({
        pin: {
          extensionId: widestId('package-', index),
          packageRevision: 9_007_199_254_740_990,
          packageDigest: 'a'.repeat(64),
        },
        assetRoot: `extension://${widestId('package-', index)}/`,
        contributionsRef: {
          resourceId: widestId('contributions-', index),
          kind: 'managed-extension-contributions',
          schemaVersion: 1,
          byteLength: 4096,
          digest: 'a'.repeat(64),
        },
        degradedComponents: ['mcp', 'hooks'],
      })),
      mcpServers: Array.from({ length: 32 }, (_, index) =>
        pin(widestId('live-', index)),
      ),
      hookCatalog: null,
    });
    expect(JSON.stringify(bundle)).not.toContain('mcpChange');
    const bytes = Buffer.byteLength(JSON.stringify(bundle));
    expect(bytes).toBeLessThanOrEqual(
      managedSessionInlineResourceBytes('managed-extension-config-bundle'),
    );
  });

  // 【補足】バンドルの JSON バイト数を具体値（66259 / 57812）で固定（pin）するテスト。
  // スキーマ変更でサイズが変わればこのテストが落ち、上限との関係を見直すきっかけになる。
  it('pins the fully-optioned byte boundary and the reachable content-only shape', () => {
    const widestId = (prefix: string, index: number) =>
      `${prefix}${index}`.padEnd(128, 'x');
    const pin = (serverId: string) => ({
      serverId,
      serverRevision: 9_007_199_254_740_990,
      definitionDigest: 'a'.repeat(64),
    });
    const bundle = (contentOnly: boolean) => ({
      kind: 'managed-extension-config-bundle',
      formatVersion: 1,
      configRevision: 1,
      executionMode: 'linux-cgroup',
      mcpRevision: 1,
      independentMcpSelections: Array.from({ length: 96 }, (_, index) => ({
        ...pin(widestId(index < 32 ? 'live-' : 'removed-', index)),
        state: index === 0 ? 'enabled' : index < 32 ? 'disabled' : 'removed',
      })),
      baseMcpServers: Array.from({ length: 16 }, (_, index) =>
        pin(widestId('base-', index)),
      ),
      baseHookCatalog: null,
      packages: Array.from({ length: 32 }, (_, index) => ({
        pin: {
          extensionId: widestId('package-', index),
          packageRevision: 9_007_199_254_740_990,
          packageDigest: 'a'.repeat(64),
          settingsRevision: 9_007_199_254_740_990,
        },
        assetRoot: `extension://${widestId('package-', index)}/`,
        contributionsRef: {
          resourceId: widestId('contributions-', index),
          kind: 'managed-extension-contributions',
          schemaVersion: 1,
          byteLength: 4096,
          digest: 'a'.repeat(64),
        },
        degradedComponents: ['mcp', 'hooks'],
      })),
      mcpServers: contentOnly
        ? []
        : Array.from({ length: 32 }, (_, index) =>
            pin(widestId('live-', index)),
          ),
      hookCatalog: null,
    });
    const limit = managedSessionInlineResourceBytes(
      'managed-extension-config-bundle',
    );
    // The fully-optioned staged shape (settingsRevision on every package pin
    // plus a full effective MCP list) exceeds the inline bound; the
    // publish-time capacity guard rejects that corner fail-closed, as it did
    // before this field existed for other oversized shapes.
    //
    // 日本語
    // 全オプションを載せた段階形（全パッケージピンに settingsRevision があり、かつ実効 MCP 一覧が満杯）は
    // インライン上限を超える。この境界ケースは publish 時の容量ガードが安全側（fail-closed）で拒否する。
    // これは、このフィールドが追加される前から他の過大な形に対して行われていた扱いと同じである。
    const fullyOptioned = parseManagedExtensionEffectiveBundle(bundle(false));
    expect(Buffer.byteLength(JSON.stringify(fullyOptioned))).toBe(66259);
    expect(66259).toBeGreaterThan(limit);
    // Content-only always prepares an empty effective MCP list, so its
    // reachable worst case stays inside the bound.
    // コンテンツのみ（content-only）のモードは常に空の実効 MCP 一覧を用意するので、
    // 実際に到達し得る最悪ケースは上限内に収まる。
    const contentOnly = parseManagedExtensionEffectiveBundle(bundle(true));
    expect(Buffer.byteLength(JSON.stringify(contentOnly))).toBe(57812);
    expect(57812).toBeLessThanOrEqual(limit);
  });
});

// 【補足】パッケージビューの degradedComponents（その拡張で機能低下した構成要素。'mcp' / 'hooks'）の
// 正規化と検証のテスト。
describe('Managed extension package degradation', () => {
  const packageView = (degraded?: unknown) => ({
    pin,
    assetRoot: `extension://${pin.extensionId}/`,
    contributionsRef: {
      resourceId: 'contributions-1',
      kind: 'managed-extension-contributions',
      schemaVersion: 1,
      byteLength: 64,
      digest: 'b'.repeat(64),
    },
    ...(degraded === undefined ? {} : { degradedComponents: degraded }),
  });
  const bundleWith = (packages: unknown[]) => ({
    kind: 'managed-extension-config-bundle',
    formatVersion: 1,
    configRevision: 1,
    executionMode: 'developer-process-group',
    mcpRevision: 0,
    independentMcpSelections: [],
    baseMcpServers: [],
    baseHookCatalog: null,
    packages,
    mcpServers: [],
    hookCatalog: null,
  });

  // 【補足】入力順にかかわらず正規順（mcp → hooks）に並べ替えられることを検証する。
  it('normalizes degraded components to canonical order', () => {
    const bundle = parseManagedExtensionEffectiveBundle(
      bundleWith([packageView(['hooks', 'mcp'])]),
    );
    expect(bundle.packages[0]!.degradedComponents).toEqual(['mcp', 'hooks']);
    expect(
      parseManagedExtensionEffectiveBundle(bundleWith([packageView(['hooks'])]))
        .packages[0]!.degradedComponents,
    ).toEqual(['hooks']);
  });

  // 【補足】機能低下がない場合はフィールド自体が出力 JSON に含まれないことを検証する（空配列にはしない）。
  it('omits the field for packages without degradation', () => {
    const bundle = parseManagedExtensionEffectiveBundle(
      bundleWith([packageView()]),
    );
    expect(bundle.packages[0]!.degradedComponents).toBeUndefined();
    expect(JSON.stringify(bundle)).not.toContain('degradedComponents');
  });

  it.each([
    [['skills']],
    [['mcp', 'mcp']],
    [['mcp', 'hooks', 'mcp']],
    ['mcp'],
    [[null]],
    // 【補足】未知の要素名、重複、配列でない値、null 要素を拒否する。
  ])('rejects invalid degradation %j', (degraded) => {
    expect(() =>
      parseManagedExtensionEffectiveBundle(bundleWith([packageView(degraded)])),
    ).toThrow(/degradation/u);
  });
});
