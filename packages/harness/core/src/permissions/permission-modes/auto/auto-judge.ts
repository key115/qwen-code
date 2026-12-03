/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  classifyAutoModeAction,
  type AutoModeClassifierResult,
  type ClassifierInvokeFn,
  type ClassifierSnapshot,
} from './classifier.js';
import { classifyJevAutoModeAction } from './jev-classifier.js';
import type { JevQuestionMode } from './jev-settings.js';
import type { Judge } from '../../../judgment/types.js';
import type { ClassifierConversation } from './classifier-conversation.js';

// 【補足】このファイルの役割: auto モードで「このツール呼び出しを通すか止めるか」を判定する
// 判定器（judge）の共通インターフェースと 2 つの実装を定義する。
// - LlmAutoJudge: LLM 分類器（classifier.ts の classifyAutoModeAction）で判定する標準実装。
// - JevAutoJudge: 外部の Judge（judgment/types.ts）を使う JEV 方式（jev-classifier.ts）で判定する実装。
// どちらも auto-classifier.ts でセッションごとに生成される（AutoSessionJudges）。

// 【補足】判定器の共通契約。snapshot は判定対象（ツール呼び出しや会話の要約）のスナップショット、
// signal は中断用の AbortSignal。collectRequestMetadata が true ならリクエスト ID などを結果に含める。
export interface AutoJudge {
  judge(
    snapshot: ClassifierSnapshot,
    signal: AbortSignal,
    collectRequestMetadata?: boolean,
    conversation?: ClassifierConversation,
  ): Promise<AutoModeClassifierResult>;
}

// 【補足】セッションが持つ判定器の組。設定により片方だけのこともあるので両方オプショナル。
export interface AutoSessionJudges {
  readonly llm?: AutoJudge;
  readonly jev?: JevAutoJudge;
}

// 【補足】`constructor(private readonly invoke …)` は TypeScript のパラメータプロパティ構文で、
// 引数宣言と同時に同名の private フィールドを定義・代入する（Java で書くフィールド宣言＋代入の省略形）。
export class LlmAutoJudge implements AutoJudge {
  constructor(private readonly invoke: ClassifierInvokeFn) {}

  judge(
    snapshot: ClassifierSnapshot,
    signal: AbortSignal,
    collectRequestMetadata = false,
    conversation?: ClassifierConversation,
  ) {
    return classifyAutoModeAction(
      {
        ...snapshot,
        // 【補足】スプレッド構文でスナップショットを浅くコピーし、runtime.invokeFn だけを
        // このインスタンスの LLM 呼び出し関数に差し替える（元の snapshot は変更しない）。
        runtime: { ...snapshot.runtime, invokeFn: this.invoke },
      },
      signal,
      collectRequestMetadata,
      conversation,
    );
  }
}

// 【補足】JEV 方式の判定器。Judge の生成はコストが高い（非同期）ため、セッション ID ごとに
// Promise をキャッシュする。executionMode が 'shadow' のときは判定結果を記録用に使い、
// 実際の許可/拒否には使わない（影実行）【推測】。
export class JevAutoJudge implements AutoJudge {
  private readonly judges = new Map<string, Promise<Judge | undefined>>();

  constructor(
    private readonly options: {
      createJudge: () => Promise<Judge | undefined>;
      getSessionId: () => string;
      getWorkspace: () => string;
      getQuestionMode?: () => JevQuestionMode | undefined;
      executionMode?: 'primary' | 'shadow';
    },
  ) {}

  // 【補足】Promise 自体をキャッシュするので、同時に複数回呼ばれても createJudge() は 1 回だけ走る。
  // 生成が失敗した場合はキャッシュから消して、次回呼び出しで作り直せるようにする
  // （失敗した Promise を永久にキャッシュし続けないため）。
  getJudge(): Promise<Judge | undefined> {
    const sessionId = this.options.getSessionId();
    let judge = this.judges.get(sessionId);
    if (!judge) {
      judge = this.options.createJudge().catch((error: unknown) => {
        this.judges.delete(sessionId);
        throw error;
      });
      this.judges.set(sessionId, judge);
    }
    return judge;
  }

  judge(snapshot: ClassifierSnapshot, signal: AbortSignal) {
    return classifyJevAutoModeAction(
      () => this.getJudge(),
      snapshot,
      signal,
      this.options.getWorkspace(),
      this.options.getQuestionMode?.(),
      this.options.executionMode,
    );
  }
}
