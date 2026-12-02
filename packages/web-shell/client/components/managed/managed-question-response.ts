// 【補足】このファイルの役割: エージェントからの「ユーザーへの質問」（ask_user_question ツールなどの
// 質問アクション）に対する回答を、UI の下書きから API 用の回答配列へ変換・正規化・検証し、
// 冪等キーを生成する。use-managed-chat-controller.ts、use-managed-actions.ts、ManagedSessionsPage.tsx から使われる。
import { sha256 } from '@noble/hashes/sha256';
import type {
  ManagedAgentPendingQuestionAction,
  ManagedAgentQuestionAnswer,
} from './managed-agent-provider';

// 【補足】回答全体の JSON は 32 KiB、自由記述 1 件は 8192 文字までという上限（サーバー側の制限に合わせる）。
export const MAX_MANAGED_QUESTION_ANSWER_BYTES = 32 * 1024;
export const MAX_MANAGED_QUESTION_TEXT_LENGTH = 8192;

// 【補足】UI 上の下書き。質問 ID → { 選択された選択肢 ID 群, 自由記述テキスト }。
export type ManagedQuestionDraft = Record<
  string,
  { optionIds: string[]; text: string }
>;

// 【補足】下書きから回答配列を作る。質問に実在する選択肢だけを質問定義の順で残し、
// 選択も（空白以外の）テキストも無い質問は回答に含めない。flatMap で「0 件または 1 件」を返して平坦化している。
export function managedQuestionAnswersFromDraft(
  action: ManagedAgentPendingQuestionAction,
  draft: ManagedQuestionDraft,
): ManagedAgentQuestionAnswer[] {
  return action.questions.flatMap((question) => {
    const entry = draft[question.id];
    const optionIds = question.options
      .filter((option) => entry?.optionIds.includes(option.id))
      .map((option) => option.id);
    const text = entry?.text;
    if (!optionIds.length && !text?.trim()) return [];
    return [
      {
        questionId: question.id,
        ...(optionIds.length ? { optionIds } : {}),
        ...(text?.trim() ? { text } : {}),
      },
    ];
  });
}

// 【補足】上限超過チェック（送信ボタンの無効化などに使う）。
export function exceedsManagedQuestionAnswerLimits(
  answers: readonly ManagedAgentQuestionAnswer[],
): boolean {
  return (
    answers.some(
      (answer) => (answer.text?.length ?? 0) > MAX_MANAGED_QUESTION_TEXT_LENGTH,
    ) ||
    new TextEncoder().encode(JSON.stringify(answers)).byteLength >
      MAX_MANAGED_QUESTION_ANSWER_BYTES
  );
}

// 【補足】回答を正規形（canonical form）に並べ替える: 質問は定義順、選択肢 ID も定義順に整列する。
// 同じ内容の回答なら常に同じ JSON になるため、questionResponseKey() の冪等キーが安定する。
// 上限超過時は code='question_answer_too_large' を付けた Error を投げる（Object.assign でプロパティ追加）。
export function canonicalQuestionAnswers(
  action: ManagedAgentPendingQuestionAction,
  answers: readonly ManagedAgentQuestionAnswer[],
): ManagedAgentQuestionAnswer[] {
  const questionOrder = new Map(
    action.questions.map((question, index) => [question.id, index]),
  );
  const ordered = answers.map((answer) => {
    const question = action.questions.find(
      (candidate) => candidate.id === answer.questionId,
    );
    const optionOrder = new Map(
      question?.options.map((option, index) => [option.id, index]),
    );
    return {
      questionId: answer.questionId,
      ...(answer.optionIds === undefined
        ? {}
        : {
            optionIds: [...answer.optionIds].sort(
              (a, b) =>
                (optionOrder.get(a) ?? Infinity) -
                (optionOrder.get(b) ?? Infinity),
            ),
          }),
      ...(answer.text === undefined ? {} : { text: answer.text }),
    };
  });
  ordered.sort(
    (a, b) =>
      (questionOrder.get(a.questionId) ?? Infinity) -
      (questionOrder.get(b.questionId) ?? Infinity),
  );
  if (
    new TextEncoder().encode(JSON.stringify(ordered)).byteLength >
    MAX_MANAGED_QUESTION_ANSWER_BYTES
  ) {
    throw Object.assign(new Error('Question answers exceed 32 KiB'), {
      code: 'question_answer_too_large',
    });
  }
  return ordered;
}

// 【補足】回答送信用の冪等キー（idempotencyKey）を作る。セッション・アクション・入力/ポリシーの
// リビジョンと正規化済み回答を JSON 化して SHA-256 を取り、`question:<16進>` 形式にする。
// 同じ回答の再送は同じキーになるのでサーバー側で二重処理されず、内容が違えば別キーになる。
export function questionResponseKey(
  action: ManagedAgentPendingQuestionAction,
  answers: readonly ManagedAgentQuestionAnswer[],
): string {
  const digest = sha256(
    new TextEncoder().encode(
      JSON.stringify([
        action.sessionId,
        action.actionId,
        action.inputRevision,
        action.policyRevision,
        answers,
      ]),
    ),
  );
  return `question:${Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')}`;
}
