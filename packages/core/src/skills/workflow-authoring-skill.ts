/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview How the model reaches the bundled `workflow-authoring`
 * reference in this session.
 *
 * The authoring reference is a bundled skill rather than tool-description
 * prose because only the turn that actually writes a script needs it, while a
 * tool description is paid for on every turn. That trade needs the Workflow
 * tool to know which of four situations it is in — point at the skill, point
 * at it through the tool_search + tool_call bridge, inline it, or carry
 * nothing — and that decision is the same for every bundled reference, so it
 * lives in {@link file://./bundled-reference.ts} and this file only names the
 * skill.
 *
 * The decision is made once, when the Workflow tool is constructed, and
 * recorded on it. Every other surface that talks about the reference — the
 * failure hint, the keyword reminder — reads that record instead of asking
 * again, so a mid-session `/skills` toggle cannot make them disagree with the
 * description the model is holding.
 *
 * 日本語
 * このセッションでモデルが同梱の `workflow-authoring` リファレンスにどうやって到達するかを定める。
 *
 * このオーサリング用リファレンスがツール説明文ではなく同梱スキルになっているのは、
 * 実際にスクリプトを書くターンだけがそれを必要とする一方、ツール説明文は毎ターン
 * （トークンとして）コストがかかるからである。このトレードオフのためには、Workflow ツールが
 * 自分が 4 つの状況のどれにいるか — スキルを案内する、tool_search + tool_call ブリッジ経由で
 * スキルを案内する、インラインで埋め込む、何も載せない — を知る必要がある。その判断はどの同梱
 * リファレンスでも同じなので {@link file://./bundled-reference.ts} に置かれ、このファイルは
 * スキル名を指定するだけである。
 *
 * 判断は Workflow ツールの構築時に 1 回だけ行われ、ツール上に記録される。リファレンスに言及する
 * 他のすべての箇所（失敗時のヒント、キーワードリマインダー）は再度問い合わせずにその記録を読むので、
 * セッション途中で `/skills` を切り替えても、モデルが保持している説明文と食い違うことがない。
 *
 * 【補足】主な利用元: packages/core/src/tools/workflow/workflow.ts（Workflow ツール）と
 * packages/core/src/core/workflow-intent.ts。
 */

import type { Config } from '../config/config.js';
import {
  readBundledReference,
  resolveBundledReferenceRoute,
  resolveBundledReferenceSurface,
  type BundledReference,
  type BundledReferenceRoute,
  type BundledReferenceSurface,
} from './bundled-reference.js';

export {
  isToolHiddenBehindToolSearch,
  toolSearchBridgeSentence,
} from './bundled-reference.js';

/** Name of the bundled authoring reference, as the model would invoke it. （モデルが呼び出すときの、同梱オーサリングリファレンスの名前） */
export const WORKFLOW_AUTHORING_SKILL_NAME = 'workflow-authoring';

/** The reference as the Skill tool would load it. （Skill ツールが読み込む形でのリファレンス） */
export type WorkflowAuthoringReference = BundledReference;

/**
 * How the reference reaches the model in this session. See
 * {@link BundledReferenceRoute} for what each value means.
 *
 * 日本語
 * このセッションでリファレンスがモデルに届く経路。各値の意味は {@link BundledReferenceRoute} を参照。
 * 【補足】以下の型はいずれも bundled-reference.ts の汎用型への型エイリアス（Java には無い仕組み）。
 */
export type WorkflowAuthoringRoute = BundledReferenceRoute;

/**
 * What the Workflow tool's description holds about the reference. See
 * {@link BundledReferenceSurface}.
 *
 * The Workflow tool records this when it is built; the failure hint and the
 * keyword reminder read that record rather than calling this again.
 *
 * 日本語
 * Workflow ツールの説明文がリファレンスについて何を保持しているか。{@link BundledReferenceSurface} を参照。
 *
 * Workflow ツールは構築時にこれを記録し、失敗時のヒントとキーワードリマインダーは
 * これを再度呼ぶのではなくその記録を読む。
 */
export type WorkflowAuthoringSurface = BundledReferenceSurface;

// 【補足】以下 3 関数は bundled-reference.ts の汎用関数にスキル名 'workflow-authoring' を固定して委譲する薄いラッパー。
// read...: スキル本文を読む（無ければ null）、resolve...Route / Surface: 上記の経路・説明文の状態を判定する。
export function readWorkflowAuthoringReference(): WorkflowAuthoringReference | null {
  return readBundledReference(WORKFLOW_AUTHORING_SKILL_NAME);
}

export function resolveWorkflowAuthoringRoute(
  config: Config,
): WorkflowAuthoringRoute {
  return resolveBundledReferenceRoute(config, WORKFLOW_AUTHORING_SKILL_NAME);
}

export function resolveWorkflowAuthoringSurface(
  config: Config,
): WorkflowAuthoringSurface {
  return resolveBundledReferenceSurface(config, WORKFLOW_AUTHORING_SKILL_NAME);
}
