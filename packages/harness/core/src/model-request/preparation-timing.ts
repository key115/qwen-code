/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// ユーザーがプロンプトを送信してから、実際にモデルへリクエストを送るまでの「準備時間」
// （コンテキスト組み立て、添付処理など）を計測するための入れ物。
// event-bus/query/query-stream.ts がメイン会話のクエリ開始時に生成し、CLI 側
// （cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、
// cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts）からも作られる。
// 実際の計測ロジックは utils/turnTiming.ts の TurnTiming に委ねている。
import { TurnTiming } from '../utils/turnTiming.js';

export class RequestPreparationTiming {
  readonly turn: TurnTiming;

  // 【補足】submittedAt は送信時刻（performance.now() 基準のミリ秒）。now は現在時刻を返す
  // 関数で、既定値は performance.now()（単調増加する高精度時計）。テストでは偽の時計を差し込める。
  constructor(submittedAt: number, now: () => number = () => performance.now()) {
    this.turn = new TurnTiming(submittedAt, now);
  }
}
