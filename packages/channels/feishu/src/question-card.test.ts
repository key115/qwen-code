import { describe, expect, it } from 'vitest';
import type {
  ChannelUserInputRequestContext,
  ChannelUserQuestion,
} from '@qwen-code/channel-base';
import {
  buildQuestionCard,
  buildQuestionTerminalCard,
  parseQuestionAction,
  parseQuestionAnswers,
} from './question-card.js';

// 【補足】このファイルの役割: question-card.ts のユニットテスト。エージェントがユーザーに選択式の質問を
// するとき（AskUserQuestion 系のユーザー入力リクエスト）に Feishu（飛書 / Lark）へ送る
// インタラクティブカードの「組み立て」と、ボタン押下時のコールバックの「解析」を検証する。
//   - buildQuestionCard: 回答前のフォーム付きカード
//   - buildQuestionTerminalCard: 処理中/提出済み/取消後の操作不能なカード
//   - parseQuestionAction: Feishu からのカードコールバックを submit / cancel / unhandled に分類
//   - parseQuestionAnswers: フォーム値を検証し、answerKey → 回答文字列 に正規化
// 状態管理を担う question-card-controller.ts はこれらを利用する（そちらは question-card-controller.test.ts で検証）。
// UI 文言（提交 = 送信、取消 = キャンセル、已提交 = 送信済み、已取消 = キャンセル済み）は中国語。

// 【補足】カード JSON の中身をテストで参照するための最小限の型。実装の戻り値は Record<string, unknown> なので
// `as unknown as QuestionCard` でキャストして使う（TypeScript の型は実行時に影響しない）。
interface CardElement {
  tag: string;
  name?: string;
  value?: Record<string, unknown>;
  options?: Array<{
    value: string;
    text?: { tag?: string; content?: string };
  }>;
  elements?: CardElement[];
  content?: string;
  form_action_type?: string;
  text_size?: string;
}

interface QuestionCard {
  schema: string;
  body: { elements: CardElement[] };
}

// 【補足】テスト用の質問 2 件: 単一選択（region）と複数選択（sources, multiSelect: true）。
// answerKey はフォームの入力欄名（name）および回答結果のキーとして使われる。
const questions: ChannelUserQuestion[] = [
  {
    answerKey: 'region',
    header: 'Region',
    question: 'Which region should I use?',
    options: [
      { label: 'Beijing', description: 'Use the Beijing region.' },
      { label: 'Shanghai', description: 'Use the Shanghai region.' },
    ],
    multiSelect: false,
  },
  {
    answerKey: 'sources',
    header: 'Sources',
    question: 'Which sources should I inspect?',
    options: [
      { label: 'Logs', description: 'Inspect application logs.' },
      { label: 'Metrics', description: 'Inspect service metrics.' },
    ],
    multiSelect: true,
  },
];

// 【補足】Pick<T, K> は型 T から指定したプロパティだけを取り出した型を作る TypeScript のユーティリティ型。
// requestId はカードとコールバックを結び付ける ID（ボタン名や operation_id に埋め込まれる）。
const context: Pick<
  ChannelUserInputRequestContext,
  'requestId' | 'questions' | 'sourceLabel'
> = {
  requestId: 'request-1',
  questions,
};

// 【補足】カード本文がちょうど 1 つの form 要素であることを検証し、その form を返すヘルパー。
function form(card: Record<string, unknown>): CardElement {
  const elements = (card as unknown as QuestionCard).body.elements;
  expect(elements).toHaveLength(1);
  expect(elements[0]?.tag).toBe('form');
  return elements[0]!;
}

describe('Feishu question cards', () => {
  // 【補足】全質問が 1 つの Card V2（schema '2.0'）フォームにまとめられ、各質問が
  // 「説明の markdown + セレクト（単一は select_static、複数は multi_select_static）」の順に並び、
  // 最後に送信・キャンセルの 2 ボタンが付くこと。選択肢の value はラベル文字列そのもの。
  it('projects all questions into one Card V2 form', () => {
    const card = buildQuestionCard(context);
    const questionForm = form(card);
    const elements = questionForm.elements!;

    const selects = elements.filter((element) =>
      ['select_static', 'multi_select_static'].includes(element.tag),
    );

    expect((card as unknown as QuestionCard).schema).toBe('2.0');
    expect(questionForm.name).toBe('qwen_ask_form');
    expect(elements).toMatchObject([
      { tag: 'markdown' },
      { tag: 'select_static', name: 'region' },
      { tag: 'markdown' },
      { tag: 'multi_select_static', name: 'sources' },
      { tag: 'button' },
      { tag: 'button' },
    ]);
    expect(selects).toMatchObject([
      {
        tag: 'select_static',
        name: 'region',
        options: [
          { value: 'Beijing', text: { tag: 'plain_text', content: 'Beijing' } },
          {
            value: 'Shanghai',
            text: { tag: 'plain_text', content: 'Shanghai' },
          },
        ],
      },
      {
        tag: 'multi_select_static',
        name: 'sources',
        options: [
          { value: 'Logs', text: { tag: 'plain_text', content: 'Logs' } },
          { value: 'Metrics', text: { tag: 'plain_text', content: 'Metrics' } },
        ],
      },
    ]);
  });

  // 【補足】sourceLabel（どのエージェント/セッションからの質問かを示すラベル）は Markdown 記号
  // （[ ] _ *）をエスケープして表示する。外部由来の文字列で書式が崩れたり意図しない装飾がされたりしないようにするため。
  it('renders one escaped source label in initial and terminal cards', () => {
    const questionForm = form(
      buildQuestionCard({ ...context, sourceLabel: '[review_*]' }),
    );
    expect(questionForm.elements?.[0]).toMatchObject({
      tag: 'markdown',
      content: '\\[review\\_\\*\\]',
    });

    const terminal = buildQuestionTerminalCard(
      questions,
      'cancelled',
      undefined,
      '[review_*]',
    ) as unknown as QuestionCard;
    expect(terminal.body.elements[0]?.content).toContain(
      '\\[review\\_\\*\\]\n\n**已取消**',
    );
  });

  // 【補足】Feishu の Markdown では `<at id=...></at>` が @メンション（通知）として解釈される。
  // ラベルに仕込まれたメンションで他ユーザーに通知が飛ばないよう、< > & を HTML エンティティに変換することを確認する。
  it('neutralizes Feishu mention markup in source labels', () => {
    const sourceLabel = '[Alice <at id=ou_other></at> & review]';
    const questionForm = form(buildQuestionCard({ ...context, sourceLabel }));
    const terminal = buildQuestionTerminalCard(
      questions,
      'cancelled',
      undefined,
      sourceLabel,
    ) as unknown as QuestionCard;

    expect(questionForm.elements?.[0]?.content).toContain(
      String.raw`&lt;at id=ou\_other&gt;&lt;/at&gt; &amp;`,
    );
    expect(questionForm.elements?.[0]?.content).not.toContain('<at');
    expect(terminal.body.elements[0]?.content).not.toContain('<at');
  });

  // 【補足】送信・キャンセルボタンの name と value.operation_id に requestId が埋め込まれていること。
  // コールバックを受けたとき、どの質問リクエストへの回答かを特定するため。送信ボタンだけが
  // form_action_type: 'submit'（フォームの入力値を一緒に送る）を持つ。
  it('includes correlated submit and cancel actions', () => {
    const elements = form(buildQuestionCard(context)).elements!;

    const submit = elements.find(
      (element) => element.name === 'qwen_ask_submit_request-1',
    );
    const cancel = elements.find(
      (element) => element.value?.['action'] === 'qwen_ask_cancel',
    );

    expect(submit).toMatchObject({
      tag: 'button',
      text: { tag: 'plain_text', content: '提交' },
      name: 'qwen_ask_submit_request-1',
      value: {
        action: 'qwen_ask_submit',
        operation_id: 'request-1',
      },
      form_action_type: 'submit',
    });
    expect(cancel).toMatchObject({
      tag: 'button',
      text: { tag: 'plain_text', content: '取消' },
      name: 'qwen_ask_cancel_request-1',
      value: {
        action: 'qwen_ask_cancel',
        operation_id: 'request-1',
      },
    });
    expect(cancel?.form_action_type).toBeUndefined();
  });

  // 【補足】各質問の見出し（太字）・質問文・選択肢の説明が、小さな文字（text_size: 'notation'）の Markdown で表示されること。
  it('renders option descriptions as Markdown notes', () => {
    const elements = form(buildQuestionCard(context)).elements!;
    const markdown = elements
      .filter((element) => element.tag === 'markdown')
      .map((element) => element.content)
      .join('\n');

    expect(markdown).toContain('Use the Beijing region.');
    expect(markdown).toContain('Inspect service metrics.');
    expect(markdown).toContain('**Region**');
    expect(markdown).toContain('Which region should I use?');
    expect(markdown).toContain('**Sources**');
    expect(markdown).toContain('Which sources should I inspect?');
    expect(
      elements.find((element) => element.tag === 'markdown'),
    ).toMatchObject({ text_size: 'notation' });
  });

  // 【補足】回答確定後のカード（終端カード）にはフォームもボタンも無く、二重送信できないこと。
  // 状態（已提交）と各質問への回答が表示される。
  it('makes terminal cards non-interactive', () => {
    const card = buildQuestionTerminalCard(questions, 'submitted', {
      region: 'Beijing',
      sources: 'Logs, Metrics',
    });
    const elements = (card as unknown as QuestionCard).body.elements;

    expect((card as unknown as QuestionCard).schema).toBe('2.0');
    expect(elements.some((element) => element.tag === 'form')).toBe(false);
    expect(elements.some((element) => element.tag === 'button')).toBe(false);
    const content = elements.map((element) => element.content ?? '').join('\n');
    expect(content).toContain('已提交');
    expect(content).toContain('**Region**\nBeijing');
    expect(content).toContain('**Sources**\nLogs, Metrics');
  });

  // 【補足】回答を受け付けてから（claim）確定する（finalization）までの間に表示する「正在处理...（処理中）」カード。
  // コントローラー側の状態遷移は question-card-controller.test.ts で検証する。
  it('renders the processing projection between claim and finalization', () => {
    const card = buildQuestionTerminalCard(questions, 'processing', {
      region: 'Beijing',
      sources: 'Logs',
    });
    const elements = (card as unknown as QuestionCard).body.elements;
    const content = elements.map((element) => element.content ?? '').join('\n');

    expect(content).toContain('正在处理...');
    expect(content).toContain('**Region**\nBeijing');
  });

  // 【補足】キャンセル等で回答が無い終端カードでは、回答の代わりに質問文を表示する。
  it('falls back to the question text when a terminal card has no answers', () => {
    const card = buildQuestionTerminalCard(questions, 'cancelled');
    const elements = (card as unknown as QuestionCard).body.elements;
    const content = elements.map((element) => element.content ?? '').join('\n');

    expect(content).toContain('已取消');
    expect(content).toContain('Which region should I use?');
    expect(content).toContain('Which sources should I inspect?');
  });

  // 【補足】ここから parseQuestionAction() のテスト。Feishu のカードコールバックは、チャット ID や
  // メッセージ ID がトップレベルにある形式と context の下にある形式の両方がありうるため、どちらも解析できること。
  it('parses a submitted form with top-level message context', () => {
    expect(
      parseQuestionAction({
        open_chat_id: 'oc_1',
        open_message_id: 'om_1',
        operator: { open_id: 'ou_1' },
        action: {
          name: 'qwen_ask_submit_request-1',
          value: {
            action: 'qwen_ask_submit',
            operation_id: 'request-1',
          },
          form_value: { region: 'Beijing' },
        },
      }),
    ).toEqual({
      kind: 'submit',
      requestId: 'request-1',
      operatorId: 'ou_1',
      chatId: 'oc_1',
      messageId: 'om_1',
      formValue: { region: 'Beijing' },
    });
  });

  // 【補足】フォーム送信時、Feishu がボタンの value を付けずに送ってくる場合がある。その場合でも
  // ボタン名（qwen_ask_submit_<requestId>）から操作と requestId を復元できること。
  it('recovers a form submission when Feishu omits the button value', () => {
    expect(
      parseQuestionAction({
        context: { open_chat_id: 'oc_1', open_message_id: 'om_1' },
        operator: { open_id: 'ou_1' },
        action: {
          name: 'qwen_ask_submit_request-1',
          form_value: { region: 'Beijing' },
        },
      }),
    ).toEqual({
      kind: 'submit',
      requestId: 'request-1',
      operatorId: 'ou_1',
      chatId: 'oc_1',
      messageId: 'om_1',
      formValue: { region: 'Beijing' },
    });
  });

  // 【補足】context の下とトップレベルの両方に ID がある場合は、context の値を優先すること。
  it('parses cancellation with nested message context', () => {
    expect(
      parseQuestionAction({
        open_chat_id: 'oc_fallback',
        open_message_id: 'om_fallback',
        context: { open_chat_id: 'oc_1', open_message_id: 'om_1' },
        operator: { open_id: 'ou_1' },
        action: {
          name: 'qwen_ask_cancel_request-1',
          value: {
            action: 'qwen_ask_cancel',
            operation_id: 'request-1',
          },
        },
      }),
    ).toEqual({
      kind: 'cancel',
      requestId: 'request-1',
      operatorId: 'ou_1',
      chatId: 'oc_1',
      messageId: 'om_1',
    });
  });

  it('recovers a cancellation when Feishu omits the button value', () => {
    expect(
      parseQuestionAction({
        context: { open_chat_id: 'oc_1', open_message_id: 'om_1' },
        operator: { open_id: 'ou_1' },
        action: {
          name: 'qwen_ask_cancel_request-1',
        },
      }),
    ).toEqual({
      kind: 'cancel',
      requestId: 'request-1',
      operatorId: 'ou_1',
      chatId: 'oc_1',
      messageId: 'om_1',
    });
  });

  // 【補足】チャット ID 等や操作者 ID が無い（空）場合でも、kind と requestId だけで結果を返すこと。
  it('parses an action without optional correlation or operator fields', () => {
    expect(
      parseQuestionAction({
        operator: { open_id: '' },
        action: {
          name: 'qwen_ask_cancel_request-1',
          value: {
            action: 'qwen_ask_cancel',
            operation_id: 'request-1',
          },
        },
      }),
    ).toEqual({ kind: 'cancel', requestId: 'request-1' });
  });

  // 【補足】operation_id が無い、ボタン名の requestId と operation_id が食い違う、action が別物（stop）など、
  // 不正・無関係なコールバックは 'unhandled' として扱い、質問カードの処理として横取りしないこと。
  // unhandled の場合、呼び出し側（FeishuAdapter）は停止ボタンなど他のカード処理に回す。
  it.each([
    {
      action: {
        name: 'qwen_ask_submit_request-1',
        value: { action: 'qwen_ask_submit' },
      },
    },
    {
      action: {
        name: 'qwen_ask_submit_wrong-request',
        value: {
          action: 'qwen_ask_submit',
          operation_id: 'request-1',
        },
      },
    },
    {
      action: {
        name: 'qwen_ask_cancel_request-1',
        value: { action: 'stop', operation_id: 'request-1' },
      },
    },
    {
      action: {
        name: 'qwen_ask_cancel_wrong-request',
        value: {
          action: 'qwen_ask_cancel',
          operation_id: 'request-1',
        },
      },
    },
  ])('does not claim unrelated or malformed actions', (data) => {
    expect(parseQuestionAction(data)).toEqual({ kind: 'unhandled' });
  });

  // 【補足】ここから parseQuestionAnswers() のテスト。複数選択の値は配列、または JSON 配列の文字列
  // （'["Metrics", "Logs"]'）のどちらでも届きうるので、どちらも「, 」区切りの文字列に正規化すること。
  it('normalizes single and multi-select answers', () => {
    expect(
      parseQuestionAnswers(questions, {
        region: 'Beijing',
        sources: ['Logs', 'Metrics'],
      }),
    ).toEqual({ region: 'Beijing', sources: 'Logs, Metrics' });
    expect(
      parseQuestionAnswers(questions, {
        region: 'Shanghai',
        sources: '["Metrics", "Logs"]',
      }),
    ).toEqual({ region: 'Shanghai', sources: 'Metrics, Logs' });
  });

  // 【補足】未回答の質問がある、選択肢に無い値、単一選択に配列、重複、余計なキー、空の複数選択、
  // 配列でない JSON や壊れた JSON、数値など、不完全・不正なフォーム値はすべて undefined（拒否）にすること。
  // カードの値は改ざん可能なので、エージェントへ渡す前に厳密に検証する必要がある。
  it.each([
    undefined,
    { region: 'Beijing' },
    { region: 'Unknown', sources: ['Logs'] },
    { region: ['Beijing'], sources: ['Logs'] },
    { region: ['Beijing', 'Beijing'], sources: ['Logs'] },
    { region: 'Beijing', sources: ['Logs', 'Logs'] },
    { region: 'Beijing', sources: ['Logs'], extra: 'value' },
    { region: 'Beijing', sources: [] },
    { region: 'Beijing', sources: '[]' },
    { region: 'Beijing', sources: '"Logs"' },
    { region: 'Beijing', sources: 'not-json' },
    { region: 'Beijing', sources: '{"a":1}' },
    { region: 'Beijing', sources: 42 },
  ])('rejects incomplete or invalid form values', (formValue) => {
    expect(parseQuestionAnswers(questions, formValue)).toBeUndefined();
  });
});
