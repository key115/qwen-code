/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「このチャネルファクトリは childEnvOverrides（子プロセス用の環境変数
// 上書き）を本当に子プロセスへ転送する」という印（attestation）を管理する。
// - 印を付ける: spawnChannel.ts の createSpawnChannelFactory（本番）と、テスト用に
//   internal/testUtils.ts が再エクスポートする attestChannelFactoryForwardsChildEnv。
// - 印を確認する: session-control-plane.ts（Conversations ランタイムの書き込みリース用の
//   来歴マーカーが子プロセスに届くことを保証できるかの判定）。
import type { ChannelFactory } from './channel.js';

/**
 * Package-owned attestation that a channel factory merges its
 * `childEnvOverrides` argument into the spawned child's environment.
 *
 * The Conversations runtime's mandatory writer lease depends on a private
 * provenance marker reaching the ACP child, and only the factory decides
 * whether the bridge's overrides are forwarded. Membership is therefore
 * granted solely by `createSpawnChannelFactory` (the production path that
 * performs the merge through `scrubChildEnv`) or, for tests, by the
 * deliberate `internal/testUtils` seam. This is a contract against
 * accidental same-process miswiring, not a security boundary: embedding
 * code can already construct arbitrary runtime objects.
 *
 * 日本語
 * チャネルファクトリが引数 `childEnvOverrides` を起動した子プロセスの環境変数にマージする
 * ことを、このパッケージ自身が保証する印（attestation）。
 *
 * Conversations ランタイムの必須の書き込みリース（writer lease）は、非公開の来歴
 * （provenance）マーカーが ACP 子プロセスに届くことに依存しているが、ブリッジの上書きを
 * 転送するかどうかを決めるのはファクトリだけである。そのため、この集合への登録は
 * `createSpawnChannelFactory`（`scrubChildEnv` を通してマージを行う本番経路）か、
 * テスト用に意図的に用意した `internal/testUtils` の差し込み口（seam）だけが行う。
 * これは同一プロセス内での誤配線を防ぐための契約であり、セキュリティ境界ではない:
 * 埋め込み側のコードはそもそも任意のランタイムオブジェクトを構築できる。
 * 【補足】WeakSet は関数オブジェクトそのもの（参照）で判定するので、同じ処理内容の別関数を
 * 作っても印は付かない。GC も妨げない。
 */
const forwardingFactories = new WeakSet<ChannelFactory>();

// 【補足】ファクトリに「環境変数上書きを転送する」印を付ける。
export function markChannelFactoryForwardsChildEnv(
  factory: ChannelFactory,
): void {
  forwardingFactories.add(factory);
}

// 【補足】ファクトリに印が付いているかを返す。印が無いファクトリでは来歴マーカーが子に届く保証がない。
export function channelFactoryForwardsChildEnv(
  factory: ChannelFactory,
): boolean {
  return forwardingFactories.has(factory);
}
