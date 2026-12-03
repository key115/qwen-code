/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Trusted, user-only configuration for the permission judge. （権限判定器向けの、信頼できるユーザー専用設定） */
// 【補足】このファイルの役割: グローバル設定ファイルだけを読み、auto モードで使う分類器の種類
// （'llm' か 'jev'）と JEV 判定器の設定（judgment）を決める。auto-classifier.ts から
// readAutoJudgmentSettings() として呼ばれる。設定が壊れているなどの異常時は 'llm' に戻さず
// 'jev' を返す（ユーザーが選んだかもしれないエンジンを勝手に切り替えない「フェイルクローズ」設計）。
import { readFileSync } from 'node:fs';
import stripJsonComments from 'strip-json-comments';
import { stripBOM } from '../../../utils/stripBom.js';
import { Storage } from '../../../config/storage.js';
import {
  parseJudgmentSettings,
  type JudgmentSettings,
} from '../../../judgment/settings.js';
import { expandEnvVars } from '../../../utils/envExpansion.js';

// 【補足】JEV の質問方式。single=1 つの質問でまとめて判定、multi=jev-multi-policy.ts の
// 複数観点（integrity / risk / restrictions）に分けて判定。
export type JevQuestionMode = 'single' | 'multi';

export interface AutoJudgmentSettings {
  classifier: 'llm' | 'jev';
  jevQuestionMode?: JevQuestionMode;
  judgment?: JudgmentSettings;
}

// Never consume merged workspace settings here: a checkout must not select
// the server deciding whether that checkout's commands may execute.
// ここではマージ済みのワークスペース設定を決して使わないこと。チェックアウトしたリポジトリ自身が、
// 「そのリポジトリのコマンドを実行してよいか判定するサーバー」を選べてはならないため。
//
// 【補足】判定の流れ:
// 1. グローバル設定を読む。ファイルが無い（ENOENT）なら空設定、それ以外の読み込み/パース失敗は 'jev'。
// 2. classifier が明示的に 'llm'、または何も指定が無く既定の judgment も無いなら 'llm'。
// 3. classifier に 'jev' 以外の不正値があれば 'jev'。
// 4. judgment 内の文字列の環境変数（${VAR} 等）を展開し、jevQuestionMode を検証して JEV 設定を返す。
export function readAutoJudgmentSettings(
  options: {
    defaultJudgment?: JudgmentSettings;
    parseJudgment?: (value: unknown) => JudgmentSettings | undefined;
  } = {},
): AutoJudgmentSettings {
  let raw: {
    autoMode?: { classifier?: unknown; jevQuestionMode?: unknown };
    judgment?: unknown;
  };
  try {
    raw = JSON.parse(
      stripJsonComments(
        stripBOM(readFileSync(Storage.getGlobalSettingsPath(), 'utf8')),
      ),
    );
  } catch (error) {
    // Missing user settings use the host default; corrupt/unreadable settings fail closed.
    // ユーザー設定が無いときはホストの既定値を使う。壊れている/読めない設定はフェイルクローズ（安全側）にする。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      return { classifier: 'jev' };
    raw = {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { classifier: 'jev' };
  if (
    raw.autoMode?.classifier === 'llm' ||
    (raw.autoMode?.classifier === undefined &&
      raw.judgment === undefined &&
      !options.defaultJudgment)
  ) {
    return { classifier: 'llm' };
  }
  // Invalid explicit selections fail closed, rather than switching engines.
  // 明示された選択が不正なら、別エンジンに切り替えるのではなくフェイルクローズにする。
  if (
    raw.autoMode?.classifier !== undefined &&
    raw.autoMode.classifier !== 'jev'
  )
    return { classifier: 'jev' };
  try {
    // 【補足】オブジェクト/配列を再帰的にたどり、文字列だけ環境変数を展開する関数。
    const expand = (value: unknown): unknown => {
      if (typeof value === 'string') return expandEnvVars(value, process.env);
      if (Array.isArray(value)) return value.map(expand);
      if (value && typeof value === 'object')
        return Object.fromEntries(
          Object.entries(value).map(([k, v]) => [k, expand(v)]),
        );
      return value;
    };
    const mode = raw.autoMode?.jevQuestionMode;
    if (mode !== undefined && mode !== 'single' && mode !== 'multi')
      return { classifier: 'jev' };
    const judgment =
      raw.judgment === undefined
        ? options.defaultJudgment
        : (options.parseJudgment ?? parseJudgmentSettings)(
            expand(raw.judgment),
          );
    return {
      classifier: 'jev',
      judgment,
      ...(mode === undefined ? {} : { jevQuestionMode: mode }),
    };
  } catch {
    return { classifier: 'jev' };
  }
}
