/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  getConversationMetering,
  withConversationMetering,
  recordScopedCredits,
  recordScopedInputTokens,
} from './conversation-metering.js';

// 【補足】このファイルの役割: conversation-metering.ts（会話単位の利用量計測 = metering）の単体テスト。
// 計測対象は「クレジット（credits = 課金額）」と「contentLength（メインエージェントの直近の入力トークン数）」。
// 帰属先（どのランタイム owner / sessionId / businessId / role に記録するか）は
// AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ Node.js の仕組み。Java の ThreadLocal に近い）で
// 運ばれ、withConversationMetering() で包んだ非同期ジェネレーター内の記録だけが集計される。
// 実際の呼び出し元: packages/harness/core/src/event-bus/query/query-stream.ts と
// event-bus/llm/inference-round.ts（LLM 呼び出しの結果を記録する側）。
// このテストは「並行実行しても帰属が混ざらないこと」と「トークン数の更新ルール」を固定する。

describe(
  'internal conversation metering',
  () => {
    // 【補足】5 本の計測付き処理を Promise.all で並行実行し、帰属が混ざらないことを検証する。
    //   - owner/'a'/main(1) と owner/'a'/subagent(2) → 同じ business 'a' に合算され credits=3
    //     （サブエージェントの費用も元の業務会話に計上される）
    //   - owner/'b'/main(4) → 'b' に別集計
    //   - role=undefined（要約などの補助呼び出し = auxiliary call を想定）→ 記録されない
    //   - 別 owner の 'a'/main(8) → owner と同じ requestId 'r1' でも other 側にのみ記録される
    // 各処理は同じ requestId で recordScopedCredits を 2 回呼ぶが、重複計上されないことも確認している。
    // contentLength はメイン（role='main'）の入力トークン 100 のみ（サブエージェント分は含まない）。
    it(
      'isolates concurrent businesses and owners and excludes auxiliary calls',
      async () => {
        const owner = {};
        const other = {};
        // 【補足】指定の帰属情報で withConversationMetering を実行し、中で費用とトークンを記録するヘルパー。
        // `await Promise.resolve()` で一度イベントループに処理を返し、他の並行処理と
        // 実行が入り混じる状況（インターリーブ）を作っている。
        const run = (
          businessId: string,
          role: 'main' | 'subagent' | undefined,
          credits: number,
          requestId: string,
          target = owner,
        ) =>
          (async () => {
            for await (const _ of withConversationMetering(
              { owner: target, sessionId: 's', businessId, role },
              async function*() {
                await Promise.resolve();
                recordScopedCredits(
                  's',
                  requestId,
                  credits
                );
                recordScopedCredits(
                  's',
                  requestId,
                  credits
                );
                recordScopedInputTokens(100);
                yield 1;
              },
            )) {
              /* consume */
              // （中身を読み捨てて、ジェネレーターを最後まで回す）
            }
          })();
        await Promise.all([
          run(
            'a',
            'main',
            1,
            'r1'
          ),
          run(
            'a',
            'subagent',
            2,
            'r2'
          ),
          run(
            'b',
            'main',
            4,
            'r3'
          ),
          run(
            'a',
            undefined,
            100,
            'r4'
          ),
          run(
            'a',
            'main',
            8,
            'r1',
            other
          ),
        ]);
        expect(getConversationMetering(owner).snapshot('s')).toEqual([
          ['a', { credits: 3, contentLength: 100 }],
          ['b', { credits: 4, contentLength: 100 }],
        ]);
        expect(getConversationMetering(other).snapshot('s')).toEqual([
          ['a', { credits: 8, contentLength: 100 }],
        ]);
        expect(getConversationMetering(owner).snapshot('other')).toEqual([]);
      }
    );
    // 【補足】contentLength（メインの入力トークン数）の更新ルールを検証する:
    //   1. 有効な値（10）は完了順に上書きされる（累積ではなく「最新値」）
    //   2. undefined（不明）や NaN は無視し、直前の有効値 10 を残す
    //   3. サブエージェントの値（99）は無視する
    //   4. 0 は「不明」とは区別され、有効な値として 0 に上書きされる
    //   5. snapshot() はコピーを返すので、取得済みの before は後の更新で変わらない
    //   6. clearSession() でそのセッションの計測が消える
    it(
      'updates valid raw main tokens in completion order and keeps unknown separate from zero',
      async () => {
        const owner = {};
        const run = async (
          role: 'main' | 'subagent',
          tokens?: number
        ) => {
          for await (const _ of withConversationMetering(
            { owner, sessionId: 's', businessId: 'b', role },
            async function*() {
              recordScopedInputTokens(tokens);
              yield 1;
            },
          )) {
            /* consume */
            // （中身を読み捨てて、ジェネレーターを最後まで回す）
          }
        };
        await run(
          'main',
          10
        );
        await run('main');
        await run(
          'main',
          NaN
        );
        await run(
          'subagent',
          99
        );
        const before = getConversationMetering(owner).snapshot('s');
        expect(before).toEqual([['b', { contentLength: 10 }]]);
        await run(
          'main',
          0
        );
        expect(before).toEqual([['b', { contentLength: 10 }]]);
        expect(getConversationMetering(owner).snapshot('s')).toEqual([
          ['b', { contentLength: 0 }],
        ]);
        getConversationMetering(owner).clearSession('s');
        expect(getConversationMetering(owner).snapshot('s')).toEqual([]);
      }
    );
  }
);
