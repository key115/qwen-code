/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
} from '@qwen-code/qwen-code-core';
import type { ChannelFactory } from './channel.js';
import { channelFactoryForwardsChildEnv } from './child-env-forwarding.js';
import {
  createSpawnChannelFactory,
  defaultSpawnChannelFactory,
} from './spawnChannel.js';
import { createAcpSessionBridge } from './bridge.js';
import { attestChannelFactoryForwardsChildEnv } from './internal/testUtils.js';

// 【補足】このファイルの役割: child-env-forwarding.ts（「このチャネルファクトリーは childEnvOverrides
// ＝子プロセス用の環境変数上書きを本当に子へ転送する」という印を WeakSet で管理する仕組み）と、
// それを使うブリッジの「必須リース証明（mandatoryLeaseAttested）」を検証する。
// 必須リース証明は session-control-plane.ts で AND 条件として計算される:
//   1. childEnvOverrides に Conversations ランタイムの正確なマーカー値がある
//   2. かつ、設定されたファクトリーが転送の印を持つ
// どちらかが欠けると false。子がリース無しで動いているのにデーモンが「保護済み」と誤認するのを防ぐ。

// 【補足】Conversations ランタイムを有効にする環境変数マーカー（正確なキーと値の組）。
// `as const` はリテラル型として固定し、読み取り専用にする TypeScript の構文。
const MARKER_OVERRIDES = {
  [PRIVATE_CONVERSATIONS_RUNTIME_ENV]: PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
} as const;

// 【補足】印の無い任意のファクトリー（呼ばれたら失敗する）。形（型）だけ合っていても印が無ければ
// 転送を保証できない、というケースの代表として使う。
const neverSpawns: ChannelFactory = async () => {
  throw new Error('never spawned');
};

// 【補足】転送の印そのものの付与・判定を検証する。
describe('child-env forwarding capability', () => {
  // 【補足】本番のファクトリー生成関数（spawnChannel.ts の createSpawnChannelFactory）が作るものは、
  // オプションの有無にかかわらず必ず印が付いていることを確認。
  it('marks every factory produced by createSpawnChannelFactory', () => {
    expect(channelFactoryForwardsChildEnv(createSpawnChannelFactory())).toBe(
      true,
    );
    expect(
      channelFactoryForwardsChildEnv(
        createSpawnChannelFactory({ onDiagnosticLine: () => undefined }),
      ),
    ).toBe(true);
  });

  // 【補足】既定のファクトリー（defaultSpawnChannelFactory）も同じ生成関数で作られるので印がある。
  it('marks the default factory because the same helper creates it', () => {
    expect(channelFactoryForwardsChildEnv(defaultSpawnChannelFactory)).toBe(
      true,
    );
  });

  // 【補足】型が ChannelFactory と一致するだけの任意の関数には印が無い（構造的型付けでは判定しない）。
  it('does not mark an arbitrary factory shape', () => {
    expect(channelFactoryForwardsChildEnv(neverSpawns)).toBe(false);
  });

  // 【補足】テスト用の偽ファクトリーは、テスト用の差し込み口（internal/testUtils.ts の
  // attestChannelFactoryForwardsChildEnv）で明示的に印を付けたときだけ true になる。
  it('lets a test fake attest deliberately through the test seam', () => {
    const fake: ChannelFactory = async () => {
      throw new Error('never spawned');
    };
    expect(channelFactoryForwardsChildEnv(fake)).toBe(false);
    attestChannelFactoryForwardsChildEnv(fake);
    expect(channelFactoryForwardsChildEnv(fake)).toBe(true);
  });
});

// 【補足】ブリッジ生成時に計算される mandatoryLeaseAttested の AND 条件を、組み合わせごとに検証する。
describe('bridge mandatory-lease attestation', () => {
  // 【補足】正確なマーカー + 既定（印付き）ファクトリー → true。channelFactory 省略時は既定のものが使われる。
  it('attests when the exact marker meets a forwarding factory', () => {
    const bridge = createAcpSessionBridge({
      boundWorkspace: '/work/conversations',
      childEnvOverrides: { ...MARKER_OVERRIDES },
    });
    expect(bridge.mandatoryLeaseAttested).toBe(true);
  });

  // 【補足】マーカーがあっても、印の無いファクトリーでは false（上書きが子に届く保証が無い）。
  it('does not attest a marker-shaped map with an unattested factory', () => {
    const bridge = createAcpSessionBridge({
      boundWorkspace: '/work/conversations',
      childEnvOverrides: { ...MARKER_OVERRIDES },
      channelFactory: neverSpawns,
    });
    expect(bridge.mandatoryLeaseAttested).toBe(false);
  });

  // 【補足】印付きファクトリーでも、マーカーが無い、または値が正確でない（'yes'）場合は false。
  it('does not attest a forwarding factory without the exact marker', () => {
    expect(
      createAcpSessionBridge({
        boundWorkspace: '/work/conversations',
      }).mandatoryLeaseAttested,
    ).toBe(false);
    expect(
      createAcpSessionBridge({
        boundWorkspace: '/work/conversations',
        childEnvOverrides: {
          [PRIVATE_CONVERSATIONS_RUNTIME_ENV]: 'yes',
        },
      }).mandatoryLeaseAttested,
    ).toBe(false);
  });

  // 【補足】明示的に印を付けたテスト用ファクトリー + 正確なマーカー → true（テストで必須リース経路を通すための手段）。
  it('attests a deliberately marked test factory carrying the marker', () => {
    const fake: ChannelFactory = async () => {
      throw new Error('never spawned');
    };
    attestChannelFactoryForwardsChildEnv(fake);
    const bridge = createAcpSessionBridge({
      boundWorkspace: '/work/conversations',
      childEnvOverrides: { ...MARKER_OVERRIDES },
      channelFactory: fake,
    });
    expect(bridge.mandatoryLeaseAttested).toBe(true);
  });
});
