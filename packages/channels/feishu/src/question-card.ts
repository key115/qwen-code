// 【補足】このファイルの役割: エージェントがユーザーに選択式の質問をするとき
// （ChannelBase の「ユーザー入力リクエスト」、例: AskUserQuestion 系ツール）に、Feishu の
// インタラクティブカード（フォーム + セレクトボックス + 提交/取消ボタン）として表示するための
// 純粋関数群。状態は持たない。
// - buildQuestionCard: 質問カード（回答前）を作る
// - buildQuestionTerminalCard: 処理中/提出済み/取消/期限切れの「終端」カードを作る（元のカードを差し替える）
// - parseQuestionAction: Feishu からのカードコールバックを解析して submit / cancel を判別する
// - parseQuestionAnswers: フォームの値を検証して「answerKey → 回答文字列」に変換する
// 呼び出し元: question-card-controller.ts の FeishuQuestionCardController（状態管理はそちら）。
// UI 文言は中国語（Feishu の主な利用者向け）。
import type {
  ChannelUserInputRequestContext,
  ChannelUserQuestion,
} from '@qwen-code/channel-base';

// 【補足】カードの終端表示の種類。'processing' は「回答を受け付けて処理中」の一時表示で、
// それ以外は確定状態。TypeScript の文字列リテラルのユニオン型で、Java の enum に近い使い方。
export type FeishuQuestionTerminalState =
  | 'processing'
  | 'submitted'
  | 'cancelled'
  | 'expired';

// 【補足】parseQuestionAction() の結果。`kind` で分岐する判別可能ユニオン（discriminated union）で、
// `if (a.kind === 'submit')` と書くと TypeScript がその分岐内で a の型を自動で絞り込む
// （Java の sealed interface + パターンマッチに近い）。
// - submit: 提交ボタン。formValue にフォームの入力値が入る
// - cancel: 取消ボタン
// - unhandled: 質問カード以外のコールバック（呼び出し側は別の処理に回す）
// operatorId / chatId / messageId は、押した人・チャット・カードが元のものと一致するかの照合に使う。
export type FeishuQuestionAction =
  | {
      kind: 'submit';
      requestId: string;
      operatorId?: string;
      chatId?: string;
      messageId?: string;
      formValue?: Record<string, unknown>;
    }
  | {
      kind: 'cancel';
      requestId: string;
      operatorId?: string;
      chatId?: string;
      messageId?: string;
    }
  | { kind: 'unhandled' };

// 【補足】終端状態ごとの表示ラベル（中国語）: 処理中… / 提出済み / 取消済み / 期限切れ。
// `Record<K, V>` はキー K・値 V のオブジェクト型（Java の Map<K, V> に近いが実体は普通のオブジェクト）。
// K がユニオン型なので、全状態のラベルが揃っていないとコンパイルエラーになる。
export const terminalLabels: Record<FeishuQuestionTerminalState, string> = {
  processing: '正在处理...',
  submitted: '已提交',
  cancelled: '已取消',
  expired: '已过期',
};

// 【補足】回答前の質問カード（Feishu カード JSON schema 2.0）を作る。構成:
// 1. sourceLabel（どのセッション/タスクからの質問かを示すラベル）があれば先頭に表示（Markdown エスケープ済み）
// 2. 質問ごとに「見出し + 質問文 + 各選択肢の説明」の markdown 要素と、選択用の
//    select_static（単一選択）/ multi_select_static（複数選択）要素。name に answerKey を使うので、
//    送信時のフォーム値は { answerKey: 選んだ label } の形になる
// 3. 提交（submit）ボタン: form_action_type: 'submit' でフォーム全体の値を送る
//    取消（cancel）ボタン
// ボタンの name と value の両方に requestId を埋め込み、コールバック時に parseQuestionAction() が照合する。
// 全体を 1 つの form 要素で包む（フォームの値をまとめて送るため）。
// `Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを取り出すユーティリティ型（必要な情報だけを要求する）。
export function buildQuestionCard(
  context: Pick<
    ChannelUserInputRequestContext,
    'requestId' | 'questions' | 'sourceLabel'
  >,
): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [];

  if (context.sourceLabel) {
    elements.push({
      tag: 'markdown',
      content: escapeQuestionMarkdown(context.sourceLabel),
    });
  }

  for (const question of context.questions) {
    const descriptions = question.options
      .map((option) => `> **${option.label}**: ${option.description}`)
      .join('\n');
    elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: `**${question.header}**\n> ${question.question}\n\n${descriptions}`,
    });
    elements.push({
      tag: question.multiSelect ? 'multi_select_static' : 'select_static',
      name: question.answerKey,
      options: question.options.map((option) => ({
        text: { tag: 'plain_text', content: option.label },
        value: option.label,
      })),
    });
  }

  elements.push(
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '提交' },
      type: 'primary',
      name: `qwen_ask_submit_${context.requestId}`,
      form_action_type: 'submit',
      value: {
        action: 'qwen_ask_submit',
        operation_id: context.requestId,
      },
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '取消' },
      name: `qwen_ask_cancel_${context.requestId}`,
      value: {
        action: 'qwen_ask_cancel',
        operation_id: context.requestId,
      },
    },
  );

  return {
    schema: '2.0',
    body: { elements: [{ tag: 'form', name: 'qwen_ask_form', elements }] },
  };
}

// 【補足】終端カードを作る。質問ごとに、回答があれば「見出し + 回答」、なければ「見出し + 質問文」を並べ、
// 先頭に状態ラベル（terminalLabels）を太字で出す。ボタンやセレクトは含まないので、もう操作できない。
// claim() のコールバック応答（カードの即時差し替え）や projectTerminal()（カードのパッチ更新）で使われる。
// 【補足】header / question / answer はエスケープせずに埋め込んでいる（sourceLabel だけエスケープ）。
export function buildQuestionTerminalCard(
  questions: ChannelUserQuestion[],
  state: FeishuQuestionTerminalState,
  answers?: Record<string, string>,
  sourceLabel?: string,
): Record<string, unknown> {
  const details = questions
    .map((question) => {
      const answer = answers?.[question.answerKey];
      return answer
        ? `**${question.header}**\n${answer}`
        : `**${question.header}**\n${question.question}`;
    })
    .join('\n\n');

  return {
    schema: '2.0',
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `${sourceLabel ? `${escapeQuestionMarkdown(sourceLabel)}\n\n` : ''}**${terminalLabels[state]}**\n\n${details}`,
        },
      ],
    },
  };
}

// 【補足】Feishu の Markdown として解釈されないようにエスケープする。
// HTML の特殊文字（& < >）を実体参照に変え（`<at>` メンションタグなどを無効化）、
// Markdown の記号（\ ` * _ [ ] { } ( ) # + . ! | > ~ -）の前にバックスラッシュを付ける。
// 正規表現の `u` フラグは Unicode モード。
function escapeQuestionMarkdown(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/([\\`*_[\]{}()#+.!|>~-])/gu, '\\$1');
}

// 【補足】unknown 型の値が「配列でないオブジェクト」ならそのまま Record として返し、そうでなければ undefined。
// 外部（Feishu のコールバック）から来た信頼できない JSON を安全に辿るための小さな型ガード的ヘルパー。
function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// 【補足】空でない文字列ならその値、それ以外は undefined を返す。
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

// 【補足】Feishu のカードアクションコールバック（card.action.trigger のペイロード）を解析する。
// 手順:
// 1. 通常は action.value の { action: 'qwen_ask_submit' | 'qwen_ask_cancel', operation_id: requestId } を読む。
// 2. value が無い場合（【推測】フォーム送信ボタンでは value が届かないことがある）は、
//    ボタンの name（`qwen_ask_submit_<requestId>` / `qwen_ask_cancel_<requestId>`）から復元する。
// 3. requestId・action 種別・name のどれかが欠ければ unhandled（質問カード以外のコールバック）。
// 4. operator.open_id（押した人）と、context（無ければトップレベル）の open_chat_id / open_message_id を取り出す。
// 5. name が `qwen_ask_<種別>_<requestId>` と完全一致する場合だけ submit / cancel とみなす
//    （value と name の両方の整合を要求して、偽造や取り違えを避ける）。
// 6. submit の場合は action.form_value（フォームの入力値）も返す。
// `...(cond ? { x } : {})` は値があるときだけプロパティを含めるスプレッド構文の定番パターン。
export function parseQuestionAction(data: unknown): FeishuQuestionAction {
  const payload = record(data);
  const action = record(payload?.['action']);
  const rawValue = action?.['value'];
  const value = record(rawValue);
  let requestId = nonEmptyString(value?.['operation_id']);
  let actionId = nonEmptyString(value?.['action']);
  const name = action?.['name'];

  if (
    rawValue === undefined &&
    typeof name === 'string' &&
    name.startsWith('qwen_ask_submit_')
  ) {
    requestId = nonEmptyString(name.slice('qwen_ask_submit_'.length));
    actionId = requestId ? 'qwen_ask_submit' : undefined;
  }

  if (
    rawValue === undefined &&
    typeof name === 'string' &&
    name.startsWith('qwen_ask_cancel_')
  ) {
    requestId = nonEmptyString(name.slice('qwen_ask_cancel_'.length));
    actionId = requestId ? 'qwen_ask_cancel' : undefined;
  }

  if (!requestId || !actionId || typeof name !== 'string') {
    return { kind: 'unhandled' };
  }

  const operator = record(payload?.['operator']);
  const operatorId = nonEmptyString(operator?.['open_id']);
  const operatorResult = operatorId ? { operatorId } : undefined;
  const context = record(payload?.['context']);
  const chatId =
    nonEmptyString(context?.['open_chat_id']) ??
    nonEmptyString(payload?.['open_chat_id']);
  const messageId =
    nonEmptyString(context?.['open_message_id']) ??
    nonEmptyString(payload?.['open_message_id']);
  const correlation = {
    ...(chatId ? { chatId } : {}),
    ...(messageId ? { messageId } : {}),
  };

  if (
    actionId === 'qwen_ask_submit' &&
    name === `qwen_ask_submit_${requestId}`
  ) {
    const formValue = record(action?.['form_value']);
    return {
      kind: 'submit',
      requestId,
      ...operatorResult,
      ...correlation,
      ...(formValue ? { formValue } : {}),
    };
  }

  if (
    actionId === 'qwen_ask_cancel' &&
    name === `qwen_ask_cancel_${requestId}`
  ) {
    return { kind: 'cancel', requestId, ...operatorResult, ...correlation };
  }

  return { kind: 'unhandled' };
}

// 【補足】フォーム値を検証して { answerKey: 回答 } に変換する。少しでも不正なら undefined
// （呼び出し側は「有効な答えを全部選んでください」と警告トーストを返す）。
// 検証内容:
// - 送られたキーの集合が質問の answerKey の集合とちょうど一致すること（過不足なし）
// - 複数選択: 値は配列、または JSON 配列文字列（Feishu の送り方の違いを吸収）。重複不可、1 つ以上
// - 単一選択: 空でない文字列 1 つ
// - すべての値が、その質問の選択肢 label のいずれかであること（任意文字列の注入を防ぐ）
// 複数選択の回答は ', ' 区切りの 1 文字列にまとめる。
export function parseQuestionAnswers(
  questions: ChannelUserQuestion[],
  formValue: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!formValue) return undefined;

  const answerKeys = new Set(questions.map((question) => question.answerKey));
  const submittedKeys = Object.keys(formValue);
  if (
    submittedKeys.length !== questions.length ||
    submittedKeys.some((key) => !answerKeys.has(key))
  ) {
    return undefined;
  }

  const answers: Record<string, string> = {};
  for (const question of questions) {
    const rawAnswer = formValue[question.answerKey];
    let values: unknown[];

    if (question.multiSelect) {
      if (Array.isArray(rawAnswer)) {
        values = rawAnswer;
      } else if (typeof rawAnswer === 'string') {
        try {
          const parsed = JSON.parse(rawAnswer) as unknown;
          if (!Array.isArray(parsed)) return undefined;
          values = parsed;
        } catch {
          return undefined;
        }
      } else {
        return undefined;
      }
    } else if (typeof rawAnswer === 'string' && rawAnswer) {
      values = [rawAnswer];
    } else {
      return undefined;
    }

    if (
      values.length === 0 ||
      (!question.multiSelect && values.length !== 1) ||
      (question.multiSelect && new Set(values).size !== values.length) ||
      values.some(
        (value) =>
          typeof value !== 'string' ||
          !question.options.some((option) => option.label === value),
      )
    ) {
      return undefined;
    }

    answers[question.answerKey] = values.join(', ');
  }

  return answers;
}
