/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Replay scripts: a stand-in model that answers each case with the reference
 * document, so the deterministic run measures the runtime and host, not a
 * model. Turns are derived from the conversation in each request, never from
 * a global counter, so side requests cannot advance a script.
 *
 * 日本語
 * replay スクリプト: 各ケースに参照ドキュメントで応答する代役モデル。これにより決定的な実行で、
 * モデルではなくランタイムとホストを計測する。ターンは各リクエスト内の会話から導き出し、グローバルな
 * カウンターは決して使わない。そのため副リクエストがスクリプトを先へ進めてしまうことはない。
 *
 * 【補足】このファイルの役割: replay.test.ts が startAcceptanceEnv({ mode: { kind: 'replay', script } })
 * に渡す ReplayScript をケースごとに提供する。応答の判断材料は「会話の最後がツール結果か」
 * 「これまでに表示ツールを何回呼んだか」「最新のユーザー発話の内容」だけ。
 * 表示するドキュメントは reference-documents.ts で定義されている。
 */

import {
  fakeToolCall,
  type FakeOpenAIResponse,
} from '../fake-openai-server.js';
import { parseSubmittedInputs } from './cases.js';
import { SHOW_TOOL, showCalls, type RecordedRequest } from './harness.js';
import {
  COMPARATOR_RESET_PROMPT,
  COMPARATOR_SUPPORT_PROMPT,
} from './prompts.js';
import {
  activityFormDocument,
  billSplitterDocument,
  checklistDocument,
  comparatorDocument,
  type GeneratedUiDocument,
} from './reference-documents.js';

// 【補足】会話の最後がツール結果なら、ツール実行（カード表示）直後の続きの応答を求められている。
function lastIsToolResult(request: RecordedRequest): boolean {
  return request.messages[request.messages.length - 1]?.role === 'tool';
}

// 【補足】表示ツール（generated_ui_show）を呼ぶ応答を作る。呼び出し ID は会話内の呼び出し回数から
// `call_show_1`, `call_show_2`, ... と決定的に振る（同じ会話なら同じ ID になる）。
function show(
  request: RecordedRequest,
  document: GeneratedUiDocument,
): FakeOpenAIResponse {
  return {
    toolCalls: [
      fakeToolCall(
        SHOW_TOOL,
        { ...document },
        `call_show_${showCalls(request) + 1}`,
      ),
    ],
  };
}

/** One card for the first prompt, then a short reply. （最初のプロンプトにはカードを 1 枚出し、その後は短い返答をする。） */
// 【補足】関数を返す高階関数。返された関数が ReplayScript として使われる。
function singleCard(document: GeneratedUiDocument) {
  return (request: RecordedRequest): FakeOpenAIResponse => {
    if (lastIsToolResult(request)) return { content: 'The view is ready.' };
    if (showCalls(request) === 0) return show(request, document);
    return { content: 'Noted.' };
  };
}

export const billSplitterReplay = singleCard(billSplitterDocument);
export const checklistReplay = singleCard(checklistDocument);

/**
 * How long the stand-in model takes to answer a submission. An instant answer
 * finished the turn before the host reported the message as admitted, so the
 * card showed the acceptance as unconfirmed; no real model run has been that
 * fast. Answering after a model-like pause keeps that race out of the
 * baseline.
 *
 * 日本語
 * 代役モデルが送信（submission）に答えるまでの時間。即答すると、ホストがメッセージを受理済みと報告する前に
 * ターンが終わってしまい、カードには受理が未確認と表示された。実モデルでそこまで速かった実行はない。
 * モデルらしい間を置いてから答えることで、その競合をベースラインから排除する。
 */
export const SUBMISSION_REPLY_DELAY_MS = 3_000;

// 【補足】活動フォームケースの台本:
//   1. ツール結果の直後 → 「フォームの準備ができた」と返す
//   2. まだカードを出していない → フォームのドキュメントを表示する
//   3. ユーザー発話に送信された入力値（JSON）が含まれる → 3 秒待ってから、
//      `Participants: <人数>` で始まり、全項目を使った返答をする（cases.ts の検査に合わせた形式）
//   4. それ以外 → 短い返答
export async function activityFormReplay(
  request: RecordedRequest,
): Promise<FakeOpenAIResponse> {
  if (lastIsToolResult(request)) return { content: 'The form is ready.' };
  if (showCalls(request) === 0) return show(request, activityFormDocument);
  const inputs = parseSubmittedInputs(request.lastUserText);
  if (Object.keys(inputs).length) {
    await new Promise((resolve) =>
      setTimeout(resolve, SUBMISSION_REPLY_DELAY_MS),
    );
    return {
      content: `Participants: ${inputs['participants']?.value}\nPlan: ${inputs['activity']?.value} on ${inputs['date']?.value} at CNY ${inputs['budget']?.value} per person. Notes: "${inputs['notes']?.value}".`,
    };
  }
  return { content: 'Noted.' };
}

/** The newest card id a tool result in the conversation named. （会話中のツール結果が示した、最も新しいカード ID。） */
// 【補足】ツール結果の content を JSON 文字列化したうえで `cardId":"gc_...` を探す。二重にエスケープされている
// 場合（`cardId\\":\\"...`）にも一致するよう、正規表現でバックスラッシュを任意にしている。
function latestCardId(request: RecordedRequest): string | undefined {
  for (const message of [...request.messages].reverse()) {
    if (message.role !== 'tool') continue;
    const match = /cardId\\?"\s*:\s*\\?"(gc_[A-Za-z0-9_-]{16,64})/.exec(
      JSON.stringify(message.content ?? ''),
    );
    if (match) return match[1];
  }
  return undefined;
}

// 【補足】比較器の初期状態（10 席・月払い・ベーシック）。`as const` で各値をリテラル型として固定する。
const COMPARATOR_INITIAL = {
  seats: 10,
  billing: 'monthly',
  plan: 'basic',
} as const;

// 【補足】比較器ケースの台本（会話を 3 段階で進める）:
//   1. 初回 → サポートなしの比較器を表示
//   2. サポート追加の依頼（プロンプト先頭 12 文字で判定）→ 添付されたビューの値（人数・支払い方法・プラン）を
//      引き継いでサポート付きの比較器を作り、`revises` に直前のカード ID を指定して置き換える
//   3. リセットの依頼 → 初期設定に戻した比較器で、同じく直前のカードを置き換える
export function comparatorReplay(request: RecordedRequest): FakeOpenAIResponse {
  if (lastIsToolResult(request)) return { content: 'Updated.' };
  if (showCalls(request) === 0) {
    return show(
      request,
      comparatorDocument({ ...COMPARATOR_INITIAL, withSupport: false }),
    );
  }
  if (request.lastUserText.includes(COMPARATOR_SUPPORT_PROMPT.slice(0, 12))) {
    // A model sees the attached view values; rebuild from them.
    // モデルには添付されたビューの値が見えるので、それを基に作り直す。
    const inputs = parseSubmittedInputs(request.lastUserText);
    const checked = (prefix: string, values: string[], fallback: string) =>
      values.find((value) => inputs[`${prefix}-${value}`]?.checked) ?? fallback;
    return show(request, {
      ...comparatorDocument({
        seats: Number(inputs['seats']?.value ?? COMPARATOR_INITIAL.seats),
        billing: checked(
          'billing',
          ['monthly', 'annual'],
          COMPARATOR_INITIAL.billing,
        ) as 'monthly' | 'annual',
        plan: checked(
          'plan',
          ['basic', 'pro', 'team'],
          COMPARATOR_INITIAL.plan,
        ) as 'basic' | 'pro' | 'team',
        withSupport: true,
      }),
      revises: latestCardId(request),
    });
  }
  if (request.lastUserText.includes(COMPARATOR_RESET_PROMPT.slice(0, 12))) {
    return show(request, {
      ...comparatorDocument({ ...COMPARATOR_INITIAL, withSupport: false }),
      revises: latestCardId(request),
    });
  }
  return { content: 'Noted.' };
}
