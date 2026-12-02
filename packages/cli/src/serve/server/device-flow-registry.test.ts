/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeviceFlowRegistry } from './device-flow-registry.js';
import {
  brandSecret,
  type DeviceFlowProvider,
  type DeviceFlowProviderId,
} from '../auth/device-flow.js';
import type { WorkspaceEventPublisher } from '../acp-session-bridge.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: ./device-flow-registry.ts の createDeviceFlowRegistry() が、OAuth デバイスフローの
// イベント（例: auth_device_flow_started）を resolveEventBridges() が返す「すべてのブリッジ」
// （プライマリ＋信頼済みセカンダリのワークスペースランタイム）へ配信（ファンアウト）することを確認する。
// 本番では packages/cli/src/serve/server.ts の setupDeviceFlowRegistry() 経由で組み立てられる。
// 【補足】stderr への書き込み（writeStderrLine）をモックにして、配信失敗時のログ出力を検証できるようにし、
// かつテスト出力を汚さないようにする。vi.mock はファイル先頭に巻き上げ（hoist）られて import より先に効く。
vi.mock('../../utils/stdioHelpers.js', () => ({ writeStderrLine: vi.fn() }));

const PROVIDER_ID = 'qwen-oauth' as DeviceFlowProviderId;

// Minimal provider whose `start` resolves synchronously (no real IdP), so the
// registry emits its `started` event and the event sink fans it out.
// `start` が即座に解決する最小限のプロバイダー（本物の IdP＝認証基盤には接続しない）。
// これによりレジストリが `started` イベントを発行し、イベントシンクがそれをファンアウトする。
// 【補足】brandSecret() は deviceCode を「秘密値」ラッパー（BrandedSecret）に包むヘルパー。
// toString() が '[redacted]' を返すので、ログ等にうっかり値が出ない。
// なお上の `as DeviceFlowProviderId` は文字列をリテラル型ユニオン（'qwen-oauth'）として扱うための型アサーション。
function fakeProvider(): DeviceFlowProvider {
  return {
    providerId: PROVIDER_ID,
    async start() {
      return {
        deviceCode: brandSecret('device-code'),
        userCode: 'USER-CODE',
        verificationUri: 'https://idp.example/verify',
        expiresIn: 600,
      };
    },
    async poll(_state: unknown, _opts: { signal: AbortSignal }) {
      // Never resolves the flow — the fan-out under test happens on `start`.
      // フローを完了させない（常に pending）。検証対象のファンアウトは `start` 時点で起きるため。
      return { kind: 'pending' as const };
    },
  };
}

// 【補足】ブリッジ（ワークスペースへのイベント発行口）の偽物。戻り値の型は交差型（`&`）で
// 「WorkspaceEventPublisher であり、かつ publishWorkspaceEvent が vi.fn() のモックである」ことを表し、
// テスト側で mockImplementation や toHaveBeenCalledWith を型安全に使えるようにしている。
function fakeBridge(): WorkspaceEventPublisher & {
  publishWorkspaceEvent: ReturnType<typeof vi.fn>;
} {
  return {
    publishWorkspaceEvent: vi.fn(),
  };
}

describe('createDeviceFlowRegistry device-flow event fan-out', () => {
  let dispose: (() => void) | undefined;

  afterEach(() => {
    // Clear the registry's poll timer so the fake `pending` poll doesn't leak.
    // レジストリのポーリングタイマーを止め、偽の `pending` ポーリングがテスト後に残り続けないようにする。
    dispose?.();
    dispose = undefined;
  });

  // 【補足】resolveEventBridges が [a, b] を返すとき、start() で発生した started イベントが両方に届くこと。
  it('fans a device-flow event out to every resolved bridge', async () => {
    const a = fakeBridge();
    const b = fakeBridge();
    const { deviceFlowRegistry } = createDeviceFlowRegistry({
      bridge: a,
      providers: [fakeProvider()],
      resolveEventBridges: () => [a, b],
    });
    dispose = () => deviceFlowRegistry.dispose();

    await deviceFlowRegistry.start({ providerId: PROVIDER_ID });

    for (const bridge of [a, b]) {
      expect(bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'auth_device_flow_started' }),
      );
    }
  });

  // 【補足】ブリッジ a が例外を投げても b には配信され、start() 自体は reject せず、
  // a の失敗内容は stderr に記録されること（ベストエフォート配信。1 つの失敗が他やレジストリの状態遷移を止めない）。
  it('keeps delivering to the other bridges when one throws', async () => {
    const a = fakeBridge();
    a.publishWorkspaceEvent.mockImplementation(() => {
      throw new Error('bridge A delivery failed');
    });
    const b = fakeBridge();
    const { deviceFlowRegistry } = createDeviceFlowRegistry({
      bridge: a,
      providers: [fakeProvider()],
      resolveEventBridges: () => [a, b],
    });
    dispose = () => deviceFlowRegistry.dispose();

    // Must not reject even though bridge A throws (best-effort fan-out).
    // ブリッジ A が例外を投げても reject してはならない（ベストエフォートのファンアウト）。
    await deviceFlowRegistry.start({ providerId: PROVIDER_ID });

    expect(a.publishWorkspaceEvent).toHaveBeenCalled();
    expect(b.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'auth_device_flow_started' }),
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('bridge A delivery failed'),
    );
  });

  // 【補足】resolveEventBridges を省略した場合は、従来どおり単一の bridge にだけ配信されること（後方互換）。
  it('falls back to the single bridge when no resolver is provided', async () => {
    const only = fakeBridge();
    const { deviceFlowRegistry } = createDeviceFlowRegistry({
      bridge: only,
      providers: [fakeProvider()],
    });
    dispose = () => deviceFlowRegistry.dispose();

    await deviceFlowRegistry.start({ providerId: PROVIDER_ID });

    expect(only.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'auth_device_flow_started' }),
    );
  });
});
