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
import { t } from '../../i18n/index.js';
import { BTW_MAX_INPUT_LENGTH } from '@qwen-code/qwen-code-core/utils/btwUtils.js';
import {
  getBtwSession,
  type BtwOutcome,
} from '@qwen-code/qwen-code-core/agents/btw-session.js';
import { formatBtwToolCallNotice, showBtwRequest } from '../utils/btw-view.js';
import { recordBtwUse } from '../../services/tips/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/btw <question>`（by the way＝ついでに）の定義。
// メイン会話を止めず・汚さずに、会話の文脈を踏まえた「ついでの質問」を別モデル呼び出しで行う。
// 実際の問い合わせと状態管理は packages/core/src/agents/btw-session.ts の BtwSession
// （セッションストア）が担い、対話モードでの表示は ui/utils/btw-view.ts の showBtwRequest() が担当する。
// services/BuiltinCommandLoader.ts で登録される。/advisor（advisor-command.ts）は BtwSession 自体は使わないが、
// 同じフォークエージェント（runForkedAgent）とキャッシュ用パラメーター（buildBtwCacheSafeParams）を流用している。

function formatBtwError(error: string): string {
  return t('Failed to answer btw question: {{error}}', { error });
}

// 【補足】非対話（ACP）モード用。BtwSession の結果（BtwOutcome）をコマンドの戻り値メッセージに変換する。
// BtwOutcome は `kind` プロパティで種類を見分ける判別共用体（discriminated union）で、
// switch の各 case 内では TypeScript が型を絞り込むため outcome.response などに安全にアクセスできる。
function outcomeToMessage(outcome: BtwOutcome): SlashCommandActionReturn {
  switch (outcome.kind) {
    case 'answered':
      return {
        type: 'message',
        messageType: 'info',
        content: outcome.response,
      };
    case 'tool-call':
      return {
        type: 'message',
        messageType: 'info',
        content: formatBtwToolCallNotice(outcome.toolName),
      };
    case 'empty':
      return {
        type: 'message',
        messageType: 'info',
        content: t('No response received.'),
      };
    case 'unavailable':
      return {
        type: 'message',
        messageType: 'error',
        content: formatBtwError(
          t('No conversation context available for /btw'),
        ),
      };
    case 'failed':
      return {
        type: 'message',
        messageType: 'error',
        content: formatBtwError(outcome.error),
      };
    case 'cancelled':
    default:
      return {
        type: 'message',
        messageType: 'error',
        content: formatBtwError(t('Cancelled')),
      };
  }
}

export const btwCommand: SlashCommand = {
  name: 'btw',
  get description() {
    return t(
      'Ask a quick side question without affecting the main conversation',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<void | SlashCommandActionReturn> => {
    const question = args.trim();
    const { config } = context.services;
    const interactive =
      (context.executionMode ?? 'interactive') === 'interactive';

    // 【補足】質問が空の場合: 対話モードで再表示できる過去の /btw（進行中または最新の回答）が
    // あればそれを再表示し、なければ使い方のエラーを返す。
    if (!question) {
      const session = config && interactive ? getBtwSession(config) : null;
      const reopenId = session?.getReopenTargetId();
      if (session && reopenId) {
        showBtwRequest(context.ui, session, reopenId);
        return;
      }
      return {
        type: 'message',
        messageType: 'error',
        content: t('Please provide a question. Usage: /btw <your question>'),
      };
    }

    if (question.length > BTW_MAX_INPUT_LENGTH) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Question too long (max {{max}} chars)', {
          max: String(BTW_MAX_INPUT_LENGTH),
        }),
      };
    }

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

    // 【補足】非対話（ACP）モードでは回答が出るまで await し、結果をメッセージとして返す。
    // context.abortSignal を渡すので、クライアント側のキャンセルで問い合わせも中断される。
    const session = getBtwSession(config);
    if (!interactive) {
      const { done } = session.ask(question, { signal: context.abortSignal });
      return outcomeToMessage(await done);
    }

    // The request runs in the session store, so the main conversation is not
    // blocked and a newer /btw does not cancel this one.
    //
    // 日本語
    // リクエストはセッションストア内で実行されるので、メイン会話はブロックされず、
    // 後から新しい /btw を実行してもこのリクエストはキャンセルされない。
    // 【補足】対話モードでは done を待たずに return する（fire-and-forget）。表示の更新は
    // showBtwRequest() がストアを購読（subscribe）して行う。recordBtwUse() は Tips 機能向けの利用記録。
    recordBtwUse();
    const { id } = session.ask(question);
    showBtwRequest(context.ui, session, id);
  },
};
