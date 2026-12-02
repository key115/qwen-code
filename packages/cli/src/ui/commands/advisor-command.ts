/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { MessageType } from '../types.js';
import { t } from '../../i18n/index.js';
import { SettingScope } from '../../config/settings.js';
import {
  checkAdvisorModelAvailability,
  isAdvisorModelEligible,
} from '../../config/advisor-model.js';
import {
  BTW_MAX_INPUT_LENGTH,
  buildBtwCacheSafeParams,
  runForkedAgent,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: スラッシュコマンド `/advisor` の定義。2 つの機能を持つ。
//   1. Advisor モデルの設定: `/advisor <model-id>` で設定、`/advisor off` で無効化、
//      引数なしなら対話モードではモデル選択ダイアログ（'advisor-model'）を開く。
//      設定は Config.setAdvisorModel()（packages/core/src/config/config.ts）に反映され、
//      ユーザー設定 `advisorModel` にも永続化される。
//   2. セカンドオピニオン: `/advisor review [focus]` で、ここまでの会話を別モデル（レビュアー）に
//      渡し、判定・リスク・検証不足・推奨アクションの 4 項目を JSON で返させて表示する。
//      メイン会話は中断せず、結果はユーザーにだけ表示される（会話履歴には入らない）。
// services/BuiltinCommandLoader.ts で登録される。レビュー実行は /btw（btwCommand.ts）と同じ
// 「フォークエージェント（runForkedAgent）」の仕組みを使う。

// 【補足】レビュー結果として LLM に返させる JSON の JSON Schema。
// runForkedAgent() の jsonSchema に渡され、構造化出力（structured output）として強制される。
// `as const` を付けるとオブジェクト全体が読み取り専用のリテラル型になり、値が型として保持される。
const ADVISOR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', minLength: 1 },
    risks: { type: 'string', minLength: 1 },
    missingEvidence: { type: 'string', minLength: 1 },
    recommendation: { type: 'string', minLength: 1 },
  },
  required: ['verdict', 'risks', 'missingEvidence', 'recommendation'],
} as const;

interface AdvisorReview {
  verdict: string;
  risks: string;
  missingEvidence: string;
  recommendation: string;
}

// 【補足】レビュアーに送るユーザーメッセージ（プロンプト）を組み立てる。
// 「ツールを使えない」「実装はしない」「会話内の証拠だけに基づく」といった制約と出力形式を
// <system-reminder> で囲んで指示し、末尾にユーザー指定の観点（focus）を付ける。
// focus が空なら「上の会話をレビューせよ」という既定文を使う。
function buildAdvisorPrompt(focus: string): string {
  return [
    '<system-reminder>',
    'You are acting as an ADVISOR — an independent senior reviewer giving a second opinion on the conversation so far. The transcript above may be truncated to the most recent turns; treat what is shown as the evidence available to you.',
    '',
    'CRITICAL CONSTRAINTS:',
    '- You have NO tools. Base every claim strictly on evidence present in the transcript; never claim to have verified something you could not observe.',
    '- Do not perform the task or write the implementation. Review only.',
    '- Be direct about problems: flawed assumptions, premature conclusions, unverified claims, risky next steps.',
    '- The main conversation is NOT interrupted; your review is shown to the user only.',
    '',
    'Return exactly one JSON object with these string fields and no markdown fence, preamble, extra key, or commentary:',
    '- verdict: one short paragraph stating whether the current approach or conclusion is sound.',
    '- risks: concrete risks or flawed assumptions, each citing transcript evidence. Write "None found" if none.',
    '- missingEvidence: claims asserted but not verified in the visible transcript (earlier verification may exist outside the shown window).',
    '- recommendation: the single most valuable next action.',
    '</system-reminder>',
    '',
    focus || 'Review the conversation above.',
  ].join('\n');
}

// 【補足】LLM が返した JSON オブジェクトを検証し、Markdown（見出し付き）の表示用テキストに変換する。
// 4 項目ちょうど・すべて空でない文字列であることを確認し、満たさなければ例外を投げる
// （呼び出し元の action() で catch され、formatAdvisorError() でエラー表示になる）。
function formatAdvisorReview(
  value: Record<string, unknown> | undefined,
): string {
  const fields = ['verdict', 'risks', 'missingEvidence', 'recommendation'];
  if (
    !value ||
    Object.keys(value).length !== fields.length ||
    fields.some((field) => {
      const fieldValue = value[field];
      return typeof fieldValue !== 'string' || fieldValue.trim().length === 0;
    })
  ) {
    throw new Error('Advisor returned invalid structured output.');
  }

  // 【補足】`as unknown as T` は TypeScript の二段キャスト。直接変換できない型同士を
  // 強制的に変換する書き方で、上の検証を済ませた後なので安全とみなしている。
  const review = value as unknown as AdvisorReview;

  return [
    '## Verdict',
    review.verdict.trim(),
    '## Risks',
    review.risks.trim(),
    '## Missing evidence',
    review.missingEvidence.trim(),
    '## Recommendation',
    review.recommendation.trim(),
  ].join('\n\n');
}

// 【補足】構造化出力（jsonResult）が得られなかった場合のフォールバック。
// モデルのテキスト応答から最初の `{` ～最後の `}` を切り出して JSON.parse する。
// 先に配列 `[` が現れる応答や、オブジェクト以外（配列・null など）は undefined を返す。
// パース失敗も例外にせず undefined を返し、formatAdvisorReview() 側で「不正な出力」として扱わせる。
function parseJsonObjectText(
  text: string | null | undefined,
): Record<string, unknown> | undefined {
  const value = text?.trim();
  if (!value) return undefined;

  const firstStructuredChar = value.search(/[[{]/);
  if (firstStructuredChar !== -1 && value[firstStructuredChar] === '[') {
    return undefined;
  }
  const first = value.indexOf('{');
  const last = value.lastIndexOf('}');
  if (first === -1 || last <= first) return undefined;

  try {
    const parsed = JSON.parse(value.slice(first, last + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function formatAdvisorError(error: unknown): string {
  return t('Advisor review failed: {{error}}', {
    error:
      error instanceof Error ? error.message : String(error || 'Unknown error'),
  });
}

function unavailableModelMessage(
  modelName: string,
  availableModelIds: string[],
): string {
  const configured =
    availableModelIds.length > 0
      ? t('Configured models: {{models}}.', {
          models: availableModelIds.join(', '),
        })
      : t('No models are configured.');
  return [
    `Advisor model '${modelName}' is not configured.`,
    configured,
    'Configure models in settings.modelProviders, or run /advisor without arguments to choose a model.',
  ].join('\n');
}

// 【補足】`/advisor <model-id>` / `/advisor off` の処理本体。
// 1. セッションの実行ポリシーでモデル選択の永続化が禁止されていればエラー
// 2. model 指定時は、設定済みモデル（settings.modelProviders）に存在するか確認
// 3. Config に反映（advisor ツールが無効化されていると false が返る）
// 4. ユーザースコープの設定に保存（off のときは空文字列を保存）
async function setAdvisorModel(
  context: CommandContext,
  model: string | undefined,
): Promise<SlashCommandActionReturn> {
  if (context.executionPolicy?.persistModelSelection === false) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('This model selection is not available in this session.'),
    };
  }

  const { config, settings } = context.services;
  if (!config) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Advisor configuration is unavailable.'),
    };
  }

  if (model) {
    const availability = checkAdvisorModelAvailability(config, model);
    if (!availability.available) {
      return {
        type: 'message',
        messageType: 'error',
        content: unavailableModelMessage(model, availability.availableModelIds),
      };
    }
  }

  const applied = await config.setAdvisorModel(model);
  if (applied === false) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Advisor configuration is unavailable.'),
    };
  }
  settings.setValue(SettingScope.User, 'advisorModel', model ?? '');
  return {
    type: 'message',
    messageType: 'info',
    content: model
      ? t('Advisor set to {{model}}', { model })
      : t('Advisor disabled'),
  };
}

// 【補足】`/advisor review` の中核。メイン会話のスナップショットを複製したフォークエージェントで
// レビュアーモデルに 1 回問い合わせ、表示用テキストと実際に使われたモデル名を返す。
// abortSignal（中断シグナル）はユーザーが Esc 等で取り消したときに LLM 通信を止めるために渡す。
async function askAdvisor(
  context: CommandContext,
  focus: string,
  abortSignal: AbortSignal,
): Promise<{ text: string; model: string }> {
  const { config } = context.services;
  if (!config) throw new Error(t('Config not loaded.'));

  const cacheSafeParams = buildBtwCacheSafeParams(config);
  if (
    !cacheSafeParams ||
    config.getLlmClient().getHistoryForForkWindow().length === 0
  ) {
    throw new Error(t('No conversation context available for /advisor'));
  }

  const advisorModel = config.getAdvisorModel();

  // Tools are always stripped (NO_TOOLS), matching /btw and the "You have NO
  // tools" framing of the advisor prompt. This accepts a cache-prefix miss in
  // exchange for guaranteeing the reviewer cannot answer with tool calls that
  // would be discarded and surface as an empty review.
  //
  // 日本語
  // ツールは常に取り除く（NO_TOOLS）。これは /btw の挙動、および advisor プロンプトの
  // 「You have NO tools（ツールは無い）」という前提に合わせたもの。キャッシュの先頭一致（prefix）が
  // 外れることは受け入れる代わりに、レビュアーがツール呼び出しで応答してしまい、それが捨てられて
  // 空のレビューとして表示される事態を確実に防ぐ。
  // 【補足】disableModelFallbacks: true は、指定モデルが使えないときに別モデルへ自動で
  // 切り替えない設定。ユーザーが選んだレビュアー以外の意見が混ざるのを避ける【推測】。
  const result = await runForkedAgent({
    config,
    userMessage: buildAdvisorPrompt(focus),
    cacheSafeParams,
    jsonSchema: ADVISOR_SCHEMA,
    ...(advisorModel ? { model: advisorModel } : {}),
    abortSignal,
    disableModelFallbacks: true,
  });

  return {
    text: formatAdvisorReview(
      result.jsonResult ?? parseJsonObjectText(result.text),
    ),
    model: result.model,
  };
}

export const advisorCommand: SlashCommand = {
  name: 'advisor',
  get description() {
    return t('Configure the Advisor model');
  },
  argumentHint: '[<model-id>|off|review [focus]]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  // 【補足】入力補完。固定候補（off / review）と、Advisor に使える設定済みモデル ID を
  // 入力中の接頭辞（prefix）で絞り込んで返す。`review ` 以降は自由文の観点なのでモデル候補は出さない。
  completion: async (context, partialArg) => {
    const prefix = partialArg.trim();
    const fixed = [
      { value: 'off', description: t('Disable Advisor') },
      {
        value: 'review',
        description: t(
          'Get a second opinion on the current conversation from a reviewer model',
        ),
      },
    ].filter(({ value }) => value.startsWith(prefix));
    if (!context.services.config || prefix.startsWith('review ')) return fixed;
    return [
      ...fixed,
      ...context.services.config
        .getAllConfiguredModels()
        .filter((model) => isAdvisorModelEligible(model))
        .map((model) => model.id)
        .filter((id) => id.startsWith(prefix)),
    ];
  },
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<void | SlashCommandActionReturn> => {
    // 【補足】引数の先頭語でサブコマンドを判定する。`const [a = '', ...rest] = ...` は
    // 配列の分割代入（既定値つき）と残余要素の取り出しで、Java にはない構文。
    const value = context.invocation?.args?.trim() || args.trim();
    const [subcommand = '', ...rest] = value.split(/\s+/);
    const isReview = subcommand === 'review';

    if (!isReview) {
      if (!value) {
        // 【補足】引数なし: 非対話モードでは現在の設定と使用回数を文字列で返し、
        // 対話モードではモデル選択ダイアログを開く。
        // 【推測】getAdvisorModel() の値は '\0' 区切りで付加情報を持つことがあるため、先頭部分だけ表示している。
        if (context.executionMode !== 'interactive') {
          return {
            type: 'message',
            messageType: 'info',
            content: [
              `Advisor: ${context.services.config?.getAdvisorModel()?.split('\0')[0] ?? 'off'}`,
              `Session calls: ${context.services.config?.getAdvisorUseCount() ?? 0} / ${context.services.config?.getAdvisorMaxUses() || 'unlimited'}`,
              'Each consultation sends the conversation to the selected provider and consumes additional tokens.',
              'Use /advisor <model-id> or /advisor off.',
            ].join('\n'),
          };
        }
        return { type: 'dialog', dialog: 'advisor-model' };
      }
      return setAdvisorModel(
        context,
        value.toLowerCase() === 'off' ? undefined : value,
      );
    }

    // 【補足】ここからは `review` サブコマンド。focus は /btw と同じ最大長で制限する。
    const focus = rest.join(' ').trim();

    if (focus.length > BTW_MAX_INPUT_LENGTH) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Focus too long (max {{max}} chars)', {
          max: String(BTW_MAX_INPUT_LENGTH),
        }),
      };
    }

    const { config } = context.services;
    const { ui } = context;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    if (!config.getModel()) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('No model configured.'),
      };
    }

    const abortSignal = context.abortSignal ?? new AbortController().signal;
    const executionMode = context.executionMode ?? 'interactive';

    // 【補足】非対話モードではスピナー表示などの UI 操作ができないため、結果を直接メッセージとして返す。
    if (executionMode !== 'interactive') {
      try {
        const review = await askAdvisor(context, focus, abortSignal);
        return { type: 'message', messageType: 'info', content: review.text };
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatAdvisorError(error),
        };
      }
    }

    // Mirror /recap's guard: pendingItem alone misses an in-flight main turn,
    // which isIdleRef covers. Without it the advisor would review a stale
    // snapshot and park a blocking pendingItem on top of a live turn.
    //
    // 日本語
    // /recap と同じガード。pendingItem だけでは進行中のメインターン（モデル応答待ち）を検出できず、
    // それは isIdleRef で補う。このガードが無いと、advisor が古いスナップショットをレビューし、
    // 進行中のターンの上に表示をふさぐ pendingItem を居座らせてしまう。
    const turnInFlight = !ui.isIdleRef.current || ui.pendingItem !== null;
    if (turnInFlight) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Another operation is in progress, wait for it to complete before running /advisor',
        ),
      };
    }

    // 【補足】対話モード: 「Consulting advisor...」を保留中アイテムとして表示し、
    // 完了したら ADVISOR 型の履歴項目を追加する。中断（abort）された場合は何も表示せず終了し、
    // finally で保留表示を消す（中断時は呼び出し側が後始末する前提で触らない）。
    try {
      ui.setPendingItem({
        type: MessageType.INFO,
        text: t('Consulting advisor...'),
      });

      const review = await askAdvisor(context, focus, abortSignal);

      if (abortSignal.aborted) return;

      ui.addItem(
        { type: MessageType.ADVISOR, text: review.text, model: review.model },
        Date.now(),
      );
    } catch (error) {
      if (abortSignal.aborted) return;

      ui.addItem(
        { type: MessageType.ERROR, text: formatAdvisorError(error) },
        Date.now(),
      );
    } finally {
      if (!abortSignal.aborted) ui.setPendingItem(null);
    }
  },
};
