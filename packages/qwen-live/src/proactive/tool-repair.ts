/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen Live の音声アシスタントが「口では約束/取消を言ったのに、
// 実際には Proactive（能動通知）ツールを呼んでいない」状態を検出し、修復（repair）用の指示文を提供する。
// - detectProactiveRepairIntent(): アシスタント自身の最終発話テキスト（transcript）を正規表現で調べ、
//   修復の種類（'mutation' = タスク作成漏れ / 'cancel' = 取消漏れ）を返す。
// - PROACTIVE_*_REPAIR_INSTRUCTION: 修復時に Realtime モデルへ送る中国語の指示文（実行時の値なので変更不可）。
// 呼び出し元: packages/qwen-live/src/orchestrator/live-session.ts の proactiveRepairForResponse() /
// requestProactiveRepair()。検出されると、ツールを限定した「修復応答」をモデルに再要求する。
// これがないと、ユーザーは「リマインドします」と言われたのに実際には何も起きない、という事故が起こる。

// 【補足】修復の種類。TypeScript の文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// 'mutation' = 提醒/監視タスクを作ると約束したのに作っていない、'cancel' = 止めたと言ったのに止めていない。
export type ProactiveRepairKind = 'mutation' | 'cancel';

// 【補足】「我会…提醒/盯着…」のような「これから見張る/知らせる」という約束表現を検出する正規表現（中国語）。
// 前半が主語＋意志（我会/我来/小助手会…）、後半（24 文字以内）が監視・通知系の動詞。
// フラグ i = 大文字小文字無視、u = Unicode モード。

const PROACTIVE_PROMISE =
  /(?:(?:我会|我来|我帮你|我就|到时我)|(?:奴才|小的|本助手|小助手|这边).{0,8}(?:会|来|帮你|帮您|就|马上|立马|立刻|及时)).{0,24}(?:看着|盯着|听着|监听|监测|监控|监督|提醒|通知|叫|纠正|警告)/iu;

// 【補足】「已经停止了监控」「好的，取消提醒」のような「停止/取消を完了した」という主張を検出する正規表現。
// 3 パターンの OR: (1) 完了副詞＋動詞＋対象、(2) 対象＋完了形の動詞、(3) 承諾語＋動詞＋対象。
const PROACTIVE_CANCEL_CLAIM =
  /(?:已(?:经)?|成功|刚刚)(?:为你)?(?:停止|取消|关闭|删除|结束).{0,18}(?:描述|解说|监控|监测|观察|监听|提醒|任务)|(?:描述|解说|监控|监测|观察|监听|提醒|任务).{0,12}(?:已(?:经)?(?:停止|取消|关闭|删除|结束)(?:了|完成)?|(?:成功)?(?:停止|取消|关闭|删除|结束)(?:了|完成))|(?:好的|好|可以).{0,8}(?:停止|取消|关闭|删除|结束).{0,18}(?:描述|解说|监控|监测|观察|监听|提醒|任务)/iu;

// 【補足】否定表現（できない/しない/失敗した等）。これを含む発話は「約束・完了主張ではない」とみなし、
// 誤検出による不要な修復を防ぐ。
const NEGATIVE_PROMISE = /不能|不会|无法|没有成功|没能/u;
const NEGATIVE_CANCEL = /不能|无法|没有成功|没能|未能|尚未|还没/u;

// 【補足】作成漏れ修復の指示文（中国語）。要旨: 「直前の実際のマイク要求を再確認せよ。応答後も続く
// リマインド/観察を約束したのにタスクを作っていない。元の音声意図を自分で判断し直し、該当する提醒ツールを
// 1 つだけ呼べ。文字は出力せず、口約束もするな」。
export const PROACTIVE_MUTATION_REPAIR_INSTRUCTION =
  '请重新检查紧邻的真实麦克风请求。你刚才承诺了回复结束后仍需继续' +
  '进行的提醒或观察，却没有创建相应任务。请由你自己重新判断原始音频' +
  '意图，现在只调用一个匹配的提醒工具；不要输出文字，也不要口头承诺。';

// 【補足】取消漏れ修復の指示文（中国語）。要旨: 「停止/取消したと言ったのに実行していない。
// 元の意図を判断し直し、cancel_proactive_task だけを呼べ。文字出力も停止済みの主張もするな」。
export const PROACTIVE_CANCEL_REPAIR_INSTRUCTION =
  '请重新检查紧邻的真实麦克风请求。你刚才声称已经停止或取消了一个' +
  'Proactive任务，却没有执行停止操作。请由你自己重新判断原始音频意图，' +
  '现在只调用cancel_proactive_task；不要输出文字，也不要声称已经停止。';

/** Inspect only the assistant's own final transcript, never user ASR. （アシスタント自身の最終発話テキストだけを検査し、ユーザー音声の音声認識結果（ASR）は決して見ない） */
// 【補足】判定手順:
// 1. 文字列以外（undefined 等）なら undefined（修復不要）。引数が unknown 型なのは、Map から取った値を
//    そのまま渡せるようにするため。TypeScript の unknown は Java の Object に近く、使う前に型チェックが必要。
// 2. 取消主張があり否定表現がなければ 'cancel'（取消の方を優先判定）。
// 3. 約束表現があり否定表現がなければ 'mutation'。
// 4. どちらでもなければ undefined。
// ユーザー発話を見ないのは、ユーザーが「提醒我」と言っただけで修復が走る誤動作を避けるため【推測】。
export function detectProactiveRepairIntent(
  assistantTranscript: unknown,
): ProactiveRepairKind | undefined {
  if (typeof assistantTranscript !== 'string') return undefined;
  if (
    PROACTIVE_CANCEL_CLAIM.test(assistantTranscript) &&
    !NEGATIVE_CANCEL.test(assistantTranscript)
  ) {
    return 'cancel';
  }
  if (
    PROACTIVE_PROMISE.test(assistantTranscript) &&
    !NEGATIVE_PROMISE.test(assistantTranscript)
  ) {
    return 'mutation';
  }
  return undefined;
}
