/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK クライアントが指定する「スキル進化（skill evolution）」設定の検証と解釈。
// スキル進化とは、会話の内容を振り返ってスキル（再利用可能な手順書。SKILL.md）の追加・改善案を
// エージェントに提案させる機能（core/src/services/skillEvolutionReviewService.ts が実行する）。sdkMemory.ts と同じ設計（requester: 'sdk'、mode: native / custom、
// generation.turnComplete によるターン完了時の実行制御）になっている。
// 主な利用者: packages/harness/cli/daemon-host.ts から parseSdkEvolutionConfig / resolveSdkSkillEvolutionEnablement が
// 再 export され、製品版の SDK デーモンが使う。テストは sdkSkillEvolution.test.ts。

// 【補足】スキル進化設定の型。
//   - generation.prompt: 提案生成時の指示文、maxSuggestions: 1 回に出す提案数の上限（1〜10）
//   - turnComplete.reviewThreshold: 振り返りを行うスコアの閾値（1〜10 の整数）。core/src/services/turnReviewScoring.ts が
//     ターンの文字量・ツール呼び出し数・ツールの種類数などから点数を付け、この値未満なら振り返りを省く（既定 5）
//   - turnComplete.shouldReviewCallbackId: SDK 側に「振り返るべきか」を問い合わせるコールバックの ID
//   - turnComplete.timeoutMs / onGateError: その問い合わせの待ち時間と、失敗時にスキップするか失敗報告するか
export type SdkSkillEvolutionConfig = {
  requester: 'sdk';
  mode: 'native' | 'custom';
  generation?: {
    enabled?: boolean;
    prompt?: string;
    maxSuggestions?: number;
    turnComplete?: {
      enabled?: boolean;
      reviewThreshold?: number;
      shouldReviewCallbackId?: string;
      timeoutMs?: number;
      onGateError?: 'skip' | 'report_failed';
    };
  };
};

// 【補足】SDK の evolution 設定のルート。現状は skill だけを持つ（将来ほかの対象を追加できる形）。
export type SdkEvolutionConfig = {
  skill?: SdkSkillEvolutionConfig;
};

// 【補足】以下 2 つは sdkMemory.ts にある同名関数と同じ実装（ファイルごとに複製されている）。
// isRecord は「null でも配列でもないオブジェクト」か判定する型ガード（type guard）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

// 【補足】reviewThreshold を検証する。未指定なら undefined、1〜10 の整数以外はエラー。
function reviewThreshold(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 10
  ) {
    throw new Error(
      'evolution.skill.generation.turnComplete.reviewThreshold must be an integer between 1 and 10',
    );
  }
  return value;
}

// 【補足】evolution.skill（unknown）を検証して SdkSkillEvolutionConfig に変換する。
// native モード: generation.turnComplete.reviewThreshold だけを受け付け、それ以外のキーがあればエラー（厳格なホワイトリスト）。
// custom モード: roots は受け付けない（読み込み済みスキルから決まるため）。各項目を検証し、enabled の既定値を true で補う。
// 【補足】generation.enabled が false なのに turnComplete が有効だとエラーにする。turnComplete.enabled の既定値は true なので、
// generation.enabled: false と turnComplete を同時に指定する場合は turnComplete.enabled: false を明示する必要がある。
export function parseSdkSkillEvolutionConfig(
  value: unknown,
): SdkSkillEvolutionConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || value['requester'] !== 'sdk') {
    throw new Error('evolution.skill.requester must be "sdk"');
  }
  if (value['mode'] !== 'native' && value['mode'] !== 'custom') {
    throw new Error('evolution.skill.mode must be "native" or "custom"');
  }
  if (value['mode'] === 'native') {
    const rawGeneration = value['generation'];
    if (rawGeneration === undefined) {
      return { requester: 'sdk', mode: 'native' };
    }
    if (!isRecord(rawGeneration)) {
      throw new Error('evolution.skill.generation must be an object');
    }
    if (Object.keys(rawGeneration).some((key) => key !== 'turnComplete')) {
      throw new Error(
        'evolution.skill mode "native" only accepts generation.turnComplete.reviewThreshold',
      );
    }
    const rawTurn = rawGeneration['turnComplete'];
    if (!isRecord(rawTurn)) {
      throw new Error(
        'evolution.skill.generation.turnComplete must be an object',
      );
    }
    if (Object.keys(rawTurn).some((key) => key !== 'reviewThreshold')) {
      throw new Error(
        'evolution.skill mode "native" only accepts generation.turnComplete.reviewThreshold',
      );
    }
    return {
      requester: 'sdk',
      mode: 'native',
      generation: {
        turnComplete: {
          reviewThreshold: reviewThreshold(rawTurn['reviewThreshold']),
        },
      },
    };
  }

  const rawGeneration = value['generation'];
  if (rawGeneration !== undefined && !isRecord(rawGeneration)) {
    throw new Error('evolution.skill.generation must be an object');
  }
  if (rawGeneration === undefined) {
    return { requester: 'sdk', mode: 'custom', generation: undefined };
  }
  if (rawGeneration['roots'] !== undefined) {
    throw new Error(
      'evolution.skill.generation does not accept roots; roots are derived from loaded skills',
    );
  }

  const enabled = rawGeneration['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new Error('evolution.skill.generation.enabled must be boolean');
  }
  const rawPrompt = rawGeneration['prompt'];
  const prompt =
    rawPrompt === undefined
      ? undefined
      : nonEmptyString(rawPrompt, 'evolution.skill.generation.prompt');
  const maxSuggestions = rawGeneration['maxSuggestions'];
  if (
    maxSuggestions !== undefined &&
    (typeof maxSuggestions !== 'number' ||
      !Number.isInteger(maxSuggestions) ||
      maxSuggestions < 1 ||
      maxSuggestions > 10)
  ) {
    throw new Error(
      'evolution.skill.generation.maxSuggestions must be between 1 and 10',
    );
  }

  // 【補足】既存の型定義から入れ子プロパティの型を取り出すインデックスアクセス型。NonNullable は undefined を除く。
  let turnComplete:
    | NonNullable<SdkSkillEvolutionConfig['generation']>['turnComplete']
    | undefined;
  const rawTurn = rawGeneration['turnComplete'];
  if (rawTurn !== undefined) {
    if (!isRecord(rawTurn)) {
      throw new Error(
        'evolution.skill.generation.turnComplete must be an object',
      );
    }
    const turnEnabled = rawTurn['enabled'];
    if (turnEnabled !== undefined && typeof turnEnabled !== 'boolean') {
      throw new Error(
        'evolution.skill.generation.turnComplete.enabled must be boolean',
      );
    }
    const parsedReviewThreshold = reviewThreshold(rawTurn['reviewThreshold']);
    const rawCallbackId = rawTurn['shouldReviewCallbackId'];
    const shouldReviewCallbackId =
      rawCallbackId === undefined
        ? undefined
        : nonEmptyString(
            rawCallbackId,
            'evolution.skill.generation.turnComplete.shouldReviewCallbackId',
          );
    const timeoutMs = rawTurn['timeoutMs'];
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' ||
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0)
    ) {
      throw new Error(
        'evolution.skill.generation.turnComplete.timeoutMs must be a positive finite number',
      );
    }
    const onGateError = rawTurn['onGateError'];
    if (
      onGateError !== undefined &&
      onGateError !== 'skip' &&
      onGateError !== 'report_failed'
    ) {
      throw new Error(
        'evolution.skill.generation.turnComplete.onGateError must be "skip" or "report_failed"',
      );
    }
    turnComplete = {
      enabled: turnEnabled ?? true,
      reviewThreshold: parsedReviewThreshold,
      shouldReviewCallbackId,
      timeoutMs,
      onGateError,
    };
  }
  if (enabled === false && turnComplete?.enabled === true) {
    throw new Error(
      'evolution.skill.generation.turnComplete cannot be enabled when generation.enabled is false',
    );
  }
  return {
    requester: 'sdk',
    mode: 'custom',
    generation: {
      enabled: enabled ?? true,
      prompt,
      maxSuggestions,
      turnComplete,
    },
  };
}

// 【補足】SDK から届いた evolution 設定全体の入口。undefined なら設定なし、オブジェクトでなければエラー。
export function parseSdkEvolutionConfig(
  value: unknown,
): SdkEvolutionConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('evolution must be an object');
  return {
    skill: parseSdkSkillEvolutionConfig(value['skill']),
  };
}

// 【補足】生成とターン完了時の実行が有効か判定する。明示的に false でなければ有効（既定オン）。
// ターン完了時の実行は、生成そのものが有効なときだけ有効になる（sdkMemory.ts の resolveSdkMemoryEnablement と同じ考え方）。
export function resolveSdkSkillEvolutionEnablement(
  config: SdkSkillEvolutionConfig,
): { generationEnabled: boolean; turnCompleteEnabled: boolean } {
  const generationEnabled = config.generation?.enabled !== false;
  return {
    generationEnabled,
    turnCompleteEnabled:
      generationEnabled && config.generation?.turnComplete?.enabled !== false,
  };
}
