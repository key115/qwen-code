/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  UPDATE_TOPIC_TOOL_NAME,
  UPDATE_TOPIC_DISPLAY_NAME,
  TOPIC_PARAM_TITLE,
  TOPIC_PARAM_SUMMARY,
  TOPIC_PARAM_STRATEGIC_INTENT,
} from './definitions/coreTools.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type PayloadResult,
  type ToolResult,
} from './tools.js';
import { runLogger } from '../utils/runLogger.js';
import { truncateString } from '../utils/textUtils.js';
import { getUpdateTopicDeclaration } from './definitions/dynamic-declaration-helpers.js';
import type { Config } from '../config/config.js';
import { boundedProducerPayload } from './producer-result-bounds.js';

// 【補足】このファイルの役割: 「トピック更新（update_topic）」ツールの実装。
// モデル（LLM）が自分から呼び出し、いま取り組んでいる話題のタイトル・要約・戦略的意図
// （strategic intent）を宣言するためのツール。結果は UI でのまとまり表示（グルーピング）と、
// モデル自身の作業の焦点合わせ（次ターン以降に意図を思い出させる）に使われる。
// - 登録元: config/config.ts で registry.registerTool(new UpdateTopicTool(this)) される
// - 状態の保存先: config/topicState.ts の TopicState（タイトル変更時にセッションタイトル変更イベントを発行）
// - ツール宣言（名前・説明・パラメータ JSON Schema）: definitions/ 配下の getUpdateTopicDeclaration()

// 【補足】ツール引数の型。キーは定数（TOPIC_PARAM_TITLE 等）を使った計算プロパティ名
// （computed property name）で、JSON Schema 側のパラメータ名と一致させるため定数を共有している。
// 3 つともオプショナル（?）なので、タイトルなしで意図だけを更新する呼び出しもあり得る。
interface UpdateTopicParams {
  [TOPIC_PARAM_TITLE]?: string;
  [TOPIC_PARAM_SUMMARY]?: string;
  [TOPIC_PARAM_STRATEGIC_INTENT]?: string;
}

// 【補足】1 回分のツール呼び出し（invocation）を表すクラス。宣言側（UpdateTopicTool）が
// パラメータ検証後に createInvocation() で生成し、スケジューラが getDescription() で表示用説明を、
// execute() で実処理を呼ぶ（tools.ts の BaseToolInvocation の流れに従う）。
class UpdateTopicInvocation extends BaseToolInvocation<
  UpdateTopicParams,
  ToolResult
> {
  constructor(
    params: UpdateTopicParams,
    toolName: string,
    private readonly config: Config,
  ) {
    super(params, toolName);
  }

  getDescription(): string {
    const title = this.params[TOPIC_PARAM_TITLE];
    const intent = this.params[TOPIC_PARAM_STRATEGIC_INTENT];
    if (title) {
      return `Update topic to: "${title}"`;
    }
    return `Update tactical intent: "${intent || '...'}"`;
  }

  async execute(): Promise<ToolResult> {
    const title = this.params[TOPIC_PARAM_TITLE];
    const summary = this.params[TOPIC_PARAM_SUMMARY];
    const strategicIntent = this.params[TOPIC_PARAM_STRATEGIC_INTENT];

    runLogger.log(
      `[TopicTool] execute called with title="${title ?? ''}", summary="${summary ? truncateString(summary, 80, '...') : ''}", intent="${strategicIntent ?? ''}"`,
    );

    // 【補足】setTopic() で上書きする前に現在のトピックを取得し、「新しいトピックへの切り替えか」
    // を判定する。空白だけのタイトルや同じタイトルの再指定は「新トピック」とみなさない。
    // !!( ... ) は真偽値への明示的な変換（&& の結果が文字列や undefined になり得るため）。
    const activeTopic = this.config.topicState.getTopic();
    const isNewTopic = !!(
      title &&
      title.trim() !== '' &&
      title.trim() !== activeTopic
    );

    // 【補足】setTopic() はタイトルも意図も空のときだけ false を返す。失敗してもツールとしては
    // エラーにせず、警告ログを残して現在の値で結果を組み立てる。
    if (!this.config.topicState.setTopic(title, strategicIntent)) {
      runLogger.warn(`[TopicTool] setTopic returned false`);
    }

    const currentTopic = this.config.topicState.getTopic() || '...';
    const currentIntent =
      strategicIntent || this.config.topicState.getIntent() || '...';

    runLogger.log(
      `[TopicTool] Update: Topic="${currentTopic}", Intent="${currentIntent}", isNew=${isNewTopic}`,
    );

    // 【補足】llmContent はモデルへ返す内容（会話履歴に入る）、returnDisplay はユーザー向け UI に
    // 表示する Markdown。同じ情報を相手に合わせて 2 通りの形式で作る。
    let llmContent = '';
    let returnDisplay = '';

    if (isNewTopic) {
      // Handle New Topic Header & Summary
      // 新しいトピックの見出しと要約を組み立てる
      llmContent = `Current topic: "${currentTopic}"\nTopic summary: ${summary || '...'}`;
      returnDisplay = `## 📂 Topic: **${currentTopic}**\n\n**Summary:**\n${summary || '...'}`;

      if (strategicIntent && strategicIntent.trim()) {
        llmContent += `\n\nStrategic Intent: ${strategicIntent.trim()}`;
        returnDisplay += `\n\n> [!STRATEGY]\n> **Intent:** ${strategicIntent.trim()}`;
      }
    } else {
      // Tactical update only
      // 戦術レベルの更新のみ（トピックは変えず、意図だけを更新・表示する）
      llmContent = `Strategic Intent: ${currentIntent}`;
      returnDisplay = `> [!STRATEGY]\n> **Intent:** ${currentIntent}`;
    }

    // 【補足】toolUseResult はプロデューサー（SDK/外部連携）向けの構造化結果。
    // `satisfies PayloadResult` は「型に適合するか検査するが、推論された型はそのまま残す」
    // TypeScript の構文（Java のキャストとは違い、値の型を変えない）。payload は
    // boundedProducerPayload() でサイズ上限内に収める。
    return {
      llmContent,
      returnDisplay,
      toolUseResult: {
        summary: returnDisplay,
        payload: boundedProducerPayload(summary || strategicIntent || ''),
      } satisfies PayloadResult,
    };
  }
}

/**
 * Tool to update semantic topic context and tactical intent for UI grouping and model focus.
 *
 * 日本語
 * 意味的なトピック（話題）と戦術的な意図を更新するツール。UI でのグルーピングと、
 * モデルが作業の焦点を保つために使う。
 */
export class UpdateTopicTool extends BaseDeclarativeTool<
  UpdateTopicParams,
  ToolResult
> {
  // 【補足】MODEL_ONLY_HINTS: このツールはモデルにだけ宣言し、コードモード（codemode）の
  // スクリプトからは呼べないことを示すヒント（codemode/types.ts で定義）。
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  constructor(private readonly config: Config) {
    const declaration = getUpdateTopicDeclaration();
    super(
      UPDATE_TOPIC_TOOL_NAME,
      UPDATE_TOPIC_DISPLAY_NAME,
      declaration.description ?? '',
      Kind.Think,
      declaration.parametersJsonSchema,
    );
  }

  protected createInvocation(params: UpdateTopicParams): UpdateTopicInvocation {
    return new UpdateTopicInvocation(params, this.name, this.config);
  }
}
