/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CodeModeSetting } from '../../codemode/settings.js';
import { BRAND_NAME } from '../../config/brand.js';
import { renderLeanToolCallRule } from '../snippets.js';
import type { PromptSectionDescriptor } from '../types.js';

// 【補足】このファイルの役割: bundle='lean'（軽量版 system prompt）専用の中核節を定義する。
// lean は小さなモデルや簡易モード向けに、full 版（./core-full.ts）の複数節を短く 2 節に圧縮したもの:
// - 'core.harness.lean': 出力は Markdown で表示される、権限で拒否されたら同じ呼び出しを繰り返さない、
//   <system-reminder> はハーネスが挿入したもの、専用ツールを優先、`file_path:line_number` で参照、等。
// - 'core.action_caution.lean': 取り消しにくい操作は確認する、外部送信は公開と同じ、結果は正直に報告。
// bundle の選択は ../bundle-resolver.ts の resolvePromptPolicy() が行う。
// eligibleBundles: LEAN_ONLY により、full のときはこれらの節は除外される。
const LEAN_ONLY = ['lean'] as const;

// 【補足】Code Mode（../../codemode/）の設定でツール呼び出しルールの文言が変わるため、
// codeMode を引数に取り、'off' 以外のときはルールを別の箇条書き行にしている。
const renderLeanHarness = (codeMode: CodeModeSetting) => `# Harness
 - Text you output outside of tool use is displayed to the user as GitHub-flavored Markdown in a terminal.
 - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.
 - \`<system-reminder>\` tags in messages and tool results are injected by the ${BRAND_NAME} harness, not the user. Hooks may intercept tool calls; treat hook output as user feedback.
 - Prefer dedicated file/search tools over shell commands when one fits.${codeMode === 'off' ? ' ' : '\n - '}${renderLeanToolCallRule(codeMode)}
 - Reference code as \`file_path:line_number\` — it's clickable.`;

const LEAN_ACTION_CAUTION = `For actions that are hard to reverse or outward-facing, confirm first unless durably authorized or explicitly told to proceed without asking; approval in one context doesn't extend to the next. Sending content to an external service publishes it; it may be cached or indexed even if later deleted. Before deleting or overwriting, look at the target. If what you find contradicts how it was described, or you didn't create it, surface that instead of proceeding. Report outcomes faithfully: if tests fail, say so with the output; if a step was skipped, say that; when something is done and verified, state it plainly without hedging.`;

export const CORE_LEAN_SECTIONS: readonly PromptSectionDescriptor[] = [
  {
    id: 'core.harness.lean',
    version: 1,
    systemBlock: 'stable',
    order: 50,
    eligibleBundles: LEAN_ONLY,
    // 【補足】codeMode が 'off'（または未設定）のときは空文字 → キャッシュキーは 'core.harness.lean@1' のまま。
    // それ以外はモード名を付けて別キャッシュにする。引数の `{ renderInputs }` は分割代入（destructuring）。
    cacheVariant: ({ renderInputs }) =>
      renderInputs.codeMode === 'off' ? '' : (renderInputs.codeMode ?? ''),
    render: ({ renderInputs }) =>
      renderLeanHarness(renderInputs.codeMode ?? 'off'),
  },
  {
    id: 'core.action_caution.lean',
    version: 1,
    systemBlock: 'stable',
    order: 110,
    eligibleBundles: LEAN_ONLY,
    render: () => LEAN_ACTION_CAUTION,
  },
];
