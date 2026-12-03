/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ArtifactRegistryPersistence,
  PersistedArtifactRegistryState,
} from './artifactRegistryState.js';

// 【補足】このファイルの役割: 成果物レジストリの永続化先として、セッション状態ストア
// （core の SessionStateStore。セッションごとの状態ファイルを「セグメント」単位で読み書きする）
// を使うアダプター（ArtifactRegistryPersistence の実装）を提供する。
// 生成箇所: sessionArtifactRuntime.ts の createSessionArtifactRuntime()。

// 【補足】セッション状態内でこのレジストリが使うセグメント名。形式を変えるときは
// 末尾のバージョン（v1）を上げる想定【推測】。
export const ARTIFACT_REGISTRY_SEGMENT_KEY = 'remote-artifact-registry-v1';

// 【補足】SessionStateStore のうち、ここで必要なメソッドだけを抜き出したインターフェース。
// TypeScript は構造的型付け（structural typing）なので、SessionStateStore が implements を
// 宣言していなくても、同じ形のメソッドを持てばこの型として渡せる（Java の名前的型付けとの違い）。
// テストでは簡単なフェイクオブジェクトに差し替えられる。
export interface SessionStateSegmentStore {
  getSegment(segmentKey: string): Promise<unknown>;
  setSegment(
    segmentKey: string,
    value: unknown,
    options?: { encrypted?: boolean },
  ): Promise<unknown>;
}

export class SessionStateArtifactRegistryPersistence
  implements ArtifactRegistryPersistence
{
  // 【補足】`private readonly store` はパラメータプロパティ。引数宣言だけで同名の
  // private フィールドが作られ代入される（Java のコンストラクタでの this.store = store に相当）。
  constructor(private readonly store: SessionStateSegmentStore) {}

  async load(): Promise<unknown> {
    return this.store.getSegment(ARTIFACT_REGISTRY_SEGMENT_KEY);
  }

  async save(state: PersistedArtifactRegistryState): Promise<void> {
    await this.store.setSegment(ARTIFACT_REGISTRY_SEGMENT_KEY, state);
  }
}
