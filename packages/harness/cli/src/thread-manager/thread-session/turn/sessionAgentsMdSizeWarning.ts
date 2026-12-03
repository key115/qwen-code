/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * AGENTS.md 体积超限的瞬时状态桥：把 `AgentsMdSizeEvaluated` 通知成体积告警。
 * 门禁：init 之后、本会话、`notifyWarning` 不为 false、已越阈值且加载状态为
 * complete/partial；帧体字段是对宿主的 wire 契约。
 *
 * 日本語
 * AGENTS.md のサイズ超過を伝える一時的な状態ブリッジ: `AgentsMdSizeEvaluated` イベントを
 * サイズ警告として通知する。通知の条件（ゲート）: init の後であること、このセッションのイベントで
 * あること、`notifyWarning` が false でないこと、しきい値を超えていること、読み込み状態が
 * complete/partial であること。フレーム本体のフィールドはホストとのワイヤー契約である。
 */
// 【補足】このファイルの役割: core のグローバルイベントバス（coreEvents）を購読し、AGENTS.md
// （プロジェクトのメモリ/指示ファイル）が大きすぎてコンテキストを圧迫する場合に
// `system/agents_md_size_warning` フレームをホストへ送る。
// - 呼び出し元: thread-session/threadSession.ts（セッション開始時に installSessionAgentsMdSizeWarning()、
//   init フレーム送出後に onInitialized()、終了時に dispose()）。

import { randomUUID } from 'node:crypto';
import {
  CoreEvent,
  coreEvents,
  type AgentsMdSizeEvaluatedPayload,
  type AgentsMdSizeSnapshot,
  type Config,
  type SDKAgentsMdSizeWarningMessage,
} from '@qwen-code/core';

export interface SessionAgentsMdSizeWarningBridge {
  /** Publish the current snapshot once the init frame has been emitted. */
  // 初期化フレームの送信後、現在のスナップショットを公開する。
  onInitialized(): void;
  dispose(): void;
}

export function installSessionAgentsMdSizeWarning(options: {
  readonly config: Config;
  readonly emit: (message: SDKAgentsMdSizeWarningMessage) => void;
}): SessionAgentsMdSizeWarningBridge {
  // 【補足】init フレームの前に警告を出すとホストが受け取れない（または順序が崩れる）ため、
  // onInitialized() が呼ばれるまではイベントを受けても送らない。その時点の状態は onInitialized() で改めて送る。
  let initialized = false;

  // 【補足】publish: スナップショットがしきい値超過かつ complete/partial の時だけフレームを送る。
  // `?.` はオプショナルチェーンで、snapshot が undefined なら thresholdReached も undefined（偽）になる。
  const publish = (snapshot?: AgentsMdSizeSnapshot): void => {
    if (
      !snapshot?.thresholdReached ||
      (snapshot.loadStatus !== 'complete' && snapshot.loadStatus !== 'partial')
    ) {
      return;
    }
    options.emit({
      type: 'system',
      subtype: 'agents_md_size_warning',
      code: 'AGENTS_MD_SIZE_THRESHOLD_REACHED',
      severity: 'warning',
      total_bytes: snapshot.totalBytes,
      threshold_bytes: snapshot.thresholdBytes,
      threshold_source: snapshot.thresholdSource,
      files: snapshot.files.map(({ path, bytes }) => ({ path, bytes })),
      load_status: snapshot.loadStatus,
      truncated: false,
      uuid: randomUUID(),
      session_id: options.config.getSessionId(),
    });
  };

  // 【補足】coreEvents はプロセス全体で共有されるイベントバスなので、payload.sessionId で
  // 自セッションのイベントだけに絞る。購読は dispose() で必ず解除する（解除しないとリークする）。
  const handle = (payload: AgentsMdSizeEvaluatedPayload): void => {
    if (
      initialized &&
      payload.sessionId === options.config.getSessionId() &&
      payload.notifyWarning !== false
    ) {
      publish(payload.snapshot);
    }
  };

  coreEvents.on(CoreEvent.AgentsMdSizeEvaluated, handle);

  return {
    onInitialized() {
      initialized = true;
      publish(
        options.config.getMemoryContextManager()?.getAgentsMdSizeSnapshot?.(),
      );
    },
    dispose() {
      coreEvents.off(CoreEvent.AgentsMdSizeEvaluated, handle);
    },
  };
}
