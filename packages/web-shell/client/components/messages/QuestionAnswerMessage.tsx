import type { ACPToolCall } from '../../adapters/types';
import type { getQuestionAnswerResult } from './toolFormatting';
import flashStyles from '../MessageLocateFlash.module.css';
import messageStyles from './UserMessage.module.css';
import styles from './QuestionAnswerMessage.module.css';

// 【補足】このファイルの役割: エージェントがユーザーに質問するツール（ask_user_question）に対して、
// ユーザーが回答した内容をユーザー発言の吹き出しと同じ見た目で表示するコンポーネント。
// - result は ./toolFormatting.ts の getQuestionAnswerResult(tool) の戻り値（null を除いたもの）で、
//   ツール出力（rawOutput）が `type: 'ask_user_question_answers'` の形のときに
//   { text, answers: [{ question, answer }] } が得られる。
// - 呼び出し元: packages/web-shell/client/components/MessageItem.tsx（回答済みの質問ツールの表示）。
// - 質問と回答の組があれば定義リスト（<dl>）で並べ、無ければ text をそのまま表示する。
// - data-transcript-tool-call-id はトランスクリプト内の位置特定（ジャンプ）用の属性。
// 【補足】`NonNullable<ReturnType<typeof getQuestionAnswerResult>>` は、関数の戻り値型から null を除いた型。
// `import type` で関数の「型だけ」を取り込んでいるので、実行時にはこの import は消える。
export function QuestionAnswerMessage({
  tool,
  result,
  isLocateFlashing = false,
}: {
  tool: ACPToolCall;
  result: NonNullable<ReturnType<typeof getQuestionAnswerResult>>;
  isLocateFlashing?: boolean;
}) {
  const { text, answers } = result;
  return (
    <div
      className={messageStyles.chatMessageRow}
      data-transcript-tool-call-id={tool.callId}
    >
      <div className={messageStyles.chatMessageColumn}>
        <div
          className={`${messageStyles.chatBubble} ${styles.bubble} ${
            isLocateFlashing ? flashStyles.flash : ''
          }`}
        >
          {answers.length > 0 ? (
            <dl className={styles.answers}>
              {answers.map(({ question, answer }, index) => (
                <div key={index}>
                  <dt className={styles.question}>{question}</dt>
                  <dd className={styles.answer}>{answer}</dd>
                </div>
              ))}
            </dl>
          ) : (
            text
          )}
        </div>
      </div>
    </div>
  );
}
