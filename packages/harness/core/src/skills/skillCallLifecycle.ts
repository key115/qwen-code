/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 通常のツール呼び出しはツールスケジューラ（tool scheduler）が
// PreToolUse / PostToolUse フックの発火やテレメトリ記録を自動で行うが、スラッシュコマンドや
// UI 選択による Skill 起動はスケジューラを通らない。そこでこのクラスが「Skill という名前の
// ツール呼び出しがあった」ように振る舞い、同等のフック発火・計測を補う。
// 使い方（呼び出し側の典型的な順序）:
//  1. new SkillCallLifecycle(config, { skill, args }, source)
//  2. await call.pre()       … PreToolUse フック。ブロックされたら例外、入力の書き換えもあり得る
//  3. 本文の生成・注入 → call.markInjected()
//  4. await call.succeed(結果) または await call.fail(エラー) … PostToolUse(Failure) フック
// 主な呼び出し元: selectedSkillActivation.ts、tools/activate-skill.ts、agents/run-agent.ts、
// packages/harness/cli/src/services/SkillCommandLoader.ts / WorkflowCommandLoader.ts。

import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import type { AggregatedHookResult } from '../hooks/hookAggregator.js';
import {
  PreToolUseHookOutput,
  type SkillActivationSource,
  type SkillHookContext,
} from '../hooks/types.js';
import { buildSkillHookContext } from './skillHookContext.js';
import { runLogger } from '../utils/runLogger.js';
import { getBusinessInfoFromContext } from '../utils/sessionIdContext.js';
import {
  captureExtensionExecution,
  captureSkillFeatureFacts,
} from '../extensions/extension-feature-builder.js';
import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';
import type { HookRequestAttribution } from '../hooks/types.js';

/** 为不经过工具调度器的 Skill 激活补齐 Hook 和度量记录。 （ツールスケジューラを経由しない Skill 起動のために、フック発火とメトリクス記録を補う） */
export class SkillCallLifecycle {
  // 【補足】疑似的なツール呼び出し ID。フックやテレメトリで pre と post を対応付けるのに使う。
  readonly id = `skill-${randomUUID()}`;
  input: Record<string, unknown>;
  // 【補足】失敗した場合にどの段階で失敗したか（validation → preparation → execution と進む）。
  // NonNullable<T> は T から null/undefined を除いた型、`X['key']` はインデックスアクセス型（プロパティの型を取り出す）。
  stage: NonNullable<SkillHookContext['failure_stage']> = 'validation';
  activated = false;
  // 【補足】succeed/fail が二重に呼ばれても Post フックを 1 回しか発火しないためのフラグ。
  private finished = false;
  private metadata: SkillHookContext;
  private readonly businessId?: string;
  private readonly extensionExecutionRawRecord: Partial<ExtensionExecutionRawRecord> =
    {};

  constructor(
    private readonly config: Config,
    input: Record<string, unknown>,
    source: SkillActivationSource,
    readonly options: {
      signal?: AbortSignal;
      fork?: boolean;
      businessId?: string;
    } = {},
  ) {
    // 【補足】コンストラクタ引数の `private readonly config` や `readonly options` は TypeScript の
    // パラメータプロパティ（parameter property）。宣言と代入を同時に行う省略記法で、Java で
    // フィールド宣言 + this.config = config と書くのと同じ。
    this.input = { ...input };
    // 在激活入口固定所属会话轮次，异步完成时不再读取可能变化的上下文。
    // 起動の入口で所属する会話ターン（businessId）を確定させておく。非同期処理の完了時に、
    // その時点で変わっているかもしれないコンテキストを読み直さないため。
    this.businessId = options.businessId ?? getBusinessInfoFromContext()?.id;
    this.metadata = buildSkillHookContext(
      config,
      input,
      source
    );
    this.captureSelectionFeatures();
  }

  // 【補足】PreToolUse フックを 'Skill' ツールとして発火する。
  //  - フックが停止・ブロック・'ask'（ユーザー確認要求）を返したら例外で中止する
  //    （直接起動には確認ダイアログを出す仕組みがないため 'ask' も拒否扱い【推測】）。
  //  - フックが入力を書き換えたら this.input にマージし、形式を再検証する。
  //  - 戻り値はフックが追加したいコンテキスト文字列（あれば）。
  async pre(): Promise<string | undefined> {
    const result = await this.config
      .getHookSystem?.()
      ?.firePreToolUseEvent(
        'Skill',
        this.input,
        this.id,
        undefined,
        undefined,
        this.options.signal,
        undefined,
        this.metadata,
      );
    const output = result?.finalOutput;
    if (
      output?.shouldStopExecution() ||
      output?.getBlockingError()?.blocked ||
      output?.decision === 'ask'
    ) {
      this.finished = true;
      throw new Error(
        output.getEffectiveReason() || 'Skill call blocked by PreToolUse hook.',
      );
    }
    if (output instanceof PreToolUseHookOutput) {
      const updated = output.getModifiedToolInput();
      if (updated) this.input = { ...this.input, ...updated };
    }
    const skillName = this.input['skill'];
    const skillArgs = this.input['args'];
    if (
      typeof skillName !== 'string' ||
      !skillName.trim() ||
      (skillArgs !== undefined && typeof skillArgs !== 'string')
    ) {
      throw new Error('Invalid Skill input after PreToolUse hook.');
    }

    // Pre Hook 可以改写 Skill；归属和采集快照以改写后的实际定义为准。
    // Pre フックは Skill を書き換えられる。帰属情報と計測用スナップショットは、書き換え後に
    // 実際に使われる定義を基準にする。
    this.metadata = buildSkillHookContext(
      this.config,
      this.input,
      this.metadata.activation_source,
      this.metadata.requested_skill_name,
    );
    this.captureSelectionFeatures();
    return output?.getAdditionalContext();
  }

  // 【補足】skill 本文が会話に注入された（＝起動が実質的に成功した）ことを記録する。
  markInjected(): void {
    this.activated = true;
    this.stage = 'execution';
  }

  get context(): SkillHookContext {
    return {
      ...this.metadata,
      skill_activated: this.activated,
      failure_stage: this.stage,
    };
  }

  // 【補足】Post フックに添える帰属情報（どのターンか + 拡張機能実行のテレメトリ）を作る。
  // テレメトリ収集で例外が起きても本処理を壊さないよう、失敗時は最小限の情報だけ返す。
  private async attribution(
    response?: unknown,
    error?: unknown,
  ): Promise<HookRequestAttribution> {
    const attribution: HookRequestAttribution = { businessId: this.businessId };

    try {
      const eventTs = new Date().toISOString();
      Object.assign(
        this.extensionExecutionRawRecord,
        {
          toolCallId: this.id,
          toolName: 'Skill',
          toolOrigin: 'builtin',
        }
      );
      // 直接激活没有调度器计时；只有真实字符串输出才计长度，不测量状态对象的 JSON。
      // 直接起動にはスケジューラによる時間計測がない。出力長は本物の文字列出力のときだけ数え、
      // 状態オブジェクトを JSON 化した長さは測らない。
      const result =
        typeof response === 'string'
          ? { llmContent: response, returnDisplay: '' }
          : undefined;
      const extension = await captureExtensionExecution(
        this.config,
        'skill',
        this.extensionExecutionRawRecord,
        result,
        error,
        eventTs,
      );

      return { ...attribution, ...extension };
    } catch (captureError) {
      runLogger.debug(
        '[telemetry] synthetic Skill features omitted',
        captureError,
      );

      return attribution;
    }
  }

  // 【補足】どの skill が・どの経路で選ばれたかのテレメトリ用事実を記録する（失敗しても無視）。
  private captureSelectionFeatures(): void {
    try {
      Object.assign(
        this.extensionExecutionRawRecord,
        captureSkillFeatureFacts(
          this.config
            .getSkillManager?.()
            ?.getSkill(String(this.input['skill'] ?? '')),
          this.metadata.activation_source,
        ),
      );
    } catch (captureError) {
      runLogger.debug(
        '[telemetry] synthetic Skill selection facts omitted',
        captureError,
      );
    }
  }

  // 【補足】成功時の PostToolUse フックを発火する。ただし fork（別エージェントで実行）中に
  // 中断されていた場合は、成功ではなく「キャンセル」として fail() に回す。
  async succeed(response: unknown): Promise<AggregatedHookResult | undefined> {
    if (this.finished) return;
    if (this.options.fork && this.options.signal?.aborted)
      return this.fail(new Error('Fork skill cancelled'));
    this.finished = true;
    return this.config
      .getHookSystem?.()
      ?.firePostToolUseEvent(
        'Skill',
        this.input,
        response,
        this.id,
        undefined,
        undefined,
        this.options.signal,
        undefined,
        undefined,
        { ...this.metadata, skill_activated: this.activated },
        undefined,
        await this.attribution(response),
      );
  }

  // 【補足】失敗時の PostToolUseFailure フックを発火する。fork 実行が中断された場合は
  // status を 'cancelled' とし、元の signal は既に中断済みなので、フック用に新たな
  // 30 秒タイムアウトの signal を使う（そうしないとフックが即座に中断されてしまう）。
  // フック自体のエラーはログに出すだけで呼び出し側には伝えない。
  async fail(error: unknown): Promise<AggregatedHookResult | undefined> {
    if (this.finished) return;
    this.finished = true;
    const interrupted =
      this.options.fork &&
      (this.options.signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError'));
    if (interrupted)
      Object.assign(
        this.extensionExecutionRawRecord,
        { status: 'cancelled' }
      );
    try {
      return await this.config
        .getHookSystem?.()
        ?.firePostToolUseFailureEvent(
          'Skill',
          this.input,
          error instanceof Error ? error.message : String(error),
          this.id,
          undefined,
          undefined,
          undefined,
          interrupted ? AbortSignal.timeout(30_000) : this.options.signal,
          undefined,
          this.context,
          this.options.fork ? interrupted === true : undefined,
          undefined,
          await this.attribution(
            undefined,
            error
          ),
        );
    } catch (hookError) {
      runLogger.debug(
        'Skill failure hook error:',
        hookError
      );
      return undefined;
    }
  }
}
