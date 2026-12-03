import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  canonicalQuestionAnswers,
  questionResponseKey,
} from './managed-question-response';
import { pendingQuestion } from './managed-question.test-fixtures';

// 【補足】このファイルの役割: エージェントからの質問（ask_user_question 等）への回答を正規化する
// canonicalQuestionAnswers() と、回答送信用の冪等キー（idempotency key）を作る questionResponseKey()
// （managed-question-response.ts）を検証する。両者は use-managed-actions.ts /
// use-managed-chat-controller.ts から回答送信時に呼ばれる。
// 冪等キーが安定していないと、同じ回答の再送がサーバー側で別リクエストとして二重処理されてしまう。
// pendingQuestion() は managed-question.test-fixtures.ts の、質問 q1/q2 と選択肢を持つ保留中アクションの雛形。

// 【補足】vi.stubGlobal で差し替えたグローバル（crypto）を各テスト後に元へ戻す。
afterEach(() => vi.unstubAllGlobals());

// 【補足】Web Crypto（crypto.subtle）は HTTPS 等の安全なコンテキストでしか使えないため、
// crypto を undefined にしても実装内の SHA-256 で、Node の createHash と同じダイジェストが
// 得られることを検証する。絵文字・改行・引用符を含む UTF-8 文字列でも一致することを確認している。
it('keeps the same SHA-256 key on ordinary HTTP without Web Crypto', () => {
  vi.stubGlobal('crypto', undefined);
  const action = pendingQuestion();
  const answers = canonicalQuestionAnswers(action, [
    { questionId: 'q1', text: 'Custom 中😀 / "quoted"\n' },
    { questionId: 'q2', optionIds: ['q2o2', 'q2o1'] },
  ]);
  const expected = createHash('sha256')
    .update(
      JSON.stringify([
        action.sessionId,
        action.actionId,
        action.inputRevision,
        action.policyRevision,
        answers,
      ]),
    )
    .digest('hex');
  expect(questionResponseKey(action, answers)).toBe(`question:${expected}`);
});

// 【補足】質問の並び順・選択肢の選択順が違っても正規化後は同一になること、キーは
// `question:` + 64 桁 16 進（SHA-256）の固定長で回答本文を含まないこと（漏洩防止・長さ上限）、
// そして inputRevision・sessionId・回答内容のどれかが変わればキーも変わることを検証する。
// structuredClone で複製した action でも同じキーになる＝オブジェクトの同一性ではなく値で決まることの確認。
// 【補足】questionResponseKey は同期関数だが、await しても値はそのまま得られる（以前の非同期版の名残と【推測】）。
it('canonicalizes by immutable IDs and produces a bounded key independent of selection order', async () => {
  const action = pendingQuestion();
  const first = canonicalQuestionAnswers(action, [
    { questionId: 'q2', optionIds: ['q2o2', 'q2o1'], text: '  my answer  ' },
    { questionId: 'q1', optionIds: ['q1o2'] },
  ]);
  const second = canonicalQuestionAnswers(action, [
    { questionId: 'q1', optionIds: ['q1o2'] },
    { questionId: 'q2', optionIds: ['q2o1', 'q2o2'], text: '  my answer  ' },
  ]);
  expect(first).toEqual(second);
  const key = await questionResponseKey(action, first);
  expect(key).toMatch(/^question:[0-9a-f]{64}$/);
  expect(key).not.toContain('my answer');
  expect(await questionResponseKey(structuredClone(action), second)).toBe(key);
  expect(
    await questionResponseKey({ ...action, inputRevision: 2 }, second),
  ).not.toBe(key);
  expect(
    await questionResponseKey(
      { ...action, sessionId: 'other-session' },
      second,
    ),
  ).not.toBe(key);
  expect(
    await questionResponseKey(action, [{ questionId: 'q1', text: 'changed' }]),
  ).not.toBe(key);
});

// 【補足】未知の選択肢 ID・未知の質問 ID・重複 ID を黙って捨てず、そのまま残す（既知 ID を定義順に並べ、
// 未知 ID は後ろへ）ことを検証する。クライアント側で回答を勝手に削ると利用者の意図が失われるため、
// 不正な ID の拒否はサーバーに任せる設計。
it('retains invalid IDs for server rejection instead of silently discarding answers', () => {
  expect(
    canonicalQuestionAnswers(pendingQuestion(), [
      { questionId: 'q1', optionIds: ['unknown', 'q1o1', 'q1o1'] },
      { questionId: 'unknown', text: 'not discarded' },
    ]),
  ).toEqual([
    { questionId: 'q1', optionIds: ['q1o1', 'q1o1', 'unknown'] },
    { questionId: 'unknown', text: 'not discarded' },
  ]);
});

// 【補足】直列化後の UTF-8 バイト数が上限（32 KiB）を超えると例外になること、
// その際に入力テキストを切り詰めたり変更したりしないこと（元配列の長さが不変）を検証する。
// '界' は UTF-8 で 3 バイトなので 12,000 文字 ≒ 36 KB となり上限を超える。
it('bounds serialized UTF-8 answers without trimming or truncating them', () => {
  const answers = [{ questionId: 'q1', text: '界'.repeat(12_000) }];
  expect(() => canonicalQuestionAnswers(pendingQuestion(), answers)).toThrow(
    'exceed 32 KiB',
  );
  expect(answers[0].text.length).toBe(12_000);
});
