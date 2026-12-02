/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReasoningEffort } from './reasoning-effort.js';

// 【補足】このファイルの役割: Claude（Anthropic）モデルの ID 文字列からファミリーとバージョンを解析し、
// そのモデルが受け付ける推論努力度（reasoning effort）の段階を判定する。
// 呼び出し元: packages/core/src/core/anthropicContentGenerator/anthropicContentGenerator.ts
// （effort の段階制限、adaptive thinking 対応判定などのリクエスト組み立て時）と、
// packages/core/src/core/reasoning-overrides.ts（モデルごとの推論能力の解決時）。
// 未対応のパラメータを送ると API がエラー（HTTP 400）を返すため、モデルごとの能力判定が必要になる。

// Single source of truth for the Claude family list. Both the `ClaudeModelFamily`
// union and the model-id regex are derived from this array, so adding a family
// updates the type and the parser together — a maintainer can't update one and
// silently leave the other (and the `as ClaudeModelFamily` cast) stale.
//
// 日本語
// Claude のファミリー一覧の唯一の情報源（single source of truth）。`ClaudeModelFamily` ユニオン型と
// モデル ID の正規表現はどちらもこの配列から導出されるため、ファミリーを追加すると型とパーサーが同時に更新される。
// 保守担当者が片方だけ更新して、もう片方（と `as ClaudeModelFamily` キャスト）が古いまま残る事態を防げる。
const CLAUDE_MODEL_FAMILIES = [
  'opus',
  'sonnet',
  'haiku',
  'fable',
  'mythos',
] as const;
// 【補足】`as const` で配列を読み取り専用タプルにし、`[number]` で要素型を取り出して
// 'opus' | 'sonnet' | 'haiku' | 'fable' | 'mythos' というユニオン型を得る。
type ClaudeModelFamily = (typeof CLAUDE_MODEL_FAMILIES)[number];

interface ParsedClaudeModelVersion {
  family: ClaudeModelFamily;
  major: number;
  minor: number;
}

/**
 * Parse a Claude model id into `{ family, major, minor }`, or `null` for
 * non-Claude / unversioned ids. The single source of truth for the capability
 * gating below — both `anthropicSupportedEffortTiers` and
 * `modelSupportsAdaptiveThinking` consume this so the family list and the
 * version-parsing rules can't drift apart when Anthropic ships a new family.
 *
 * The regex is unanchored so reseller-prefixed ids (`bedrock/…`, `vertex_ai/…`,
 * `idealab:…`) match the same Anthropic models on the wire. The minor-version
 * group is capped at one or two digits with a trailing `(?!\d)` so an 8-digit
 * date suffix (`claude-opus-4-20250514` = Opus 4.0) is not mis-parsed as a giant
 * minor version. The `{1,2}` cap alone is not enough — `\d{1,2}` is greedy and
 * still matches `20` from `20250514`; it's the trailing `(?!\d)` negative
 * lookahead that does the real work, forcing the engine to backtrack past any
 * digit-followed match so the optional minor group fails to match entirely.
 * Both together make dated ids with no real minor resolve to `minor = 0`
 * (otherwise `minor` would wrongly clear `atLeast(4, 6)` / `atLeast(4, 7)` gates
 * the model doesn't support — a server 400). Dated ids that do carry a minor,
 * like `claude-opus-4-7-20251101`, still resolve to minor `7`; a bare major
 * (`claude-opus-5`) resolves to minor `0`.
 *
 * 日本語
 * Claude のモデル ID を `{ family, major, minor }` に解析する。Claude 以外やバージョンの無い ID では `null`。
 * 下の能力判定の唯一の情報源で、`anthropicSupportedEffortTiers` と `modelSupportsAdaptiveThinking` の
 * 両方がこれを使うため、Anthropic が新しいファミリーを出してもファミリー一覧とバージョン解析規則がずれない。
 *
 * 正規表現は先頭固定（アンカー）していないので、再販業者の接頭辞付き ID（`bedrock/…`、`vertex_ai/…`、
 * `idealab:…`）も同じ Anthropic モデルとして一致する。マイナーバージョンのグループは 1〜2 桁に制限し、
 * 末尾に `(?!\d)` を付けているので、8 桁の日付接尾辞（`claude-opus-4-20250514` = Opus 4.0）を
 * 巨大なマイナーバージョンと誤解析しない。`{1,2}` の制限だけでは不十分で、`\d{1,2}` は貪欲なので
 * `20250514` の `20` に一致してしまう。実際に効いているのは末尾の否定先読み `(?!\d)` で、
 * 後ろに数字が続く一致をすべてバックトラックさせ、任意のマイナーグループ全体を不一致にする。
 * 両方を組み合わせることで、実際のマイナーが無い日付付き ID は `minor = 0` になる
 * （そうしないと minor が誤って `atLeast(4, 6)` / `atLeast(4, 7)` の判定を通過し、モデルが未対応の
 * 機能を送ってサーバーが 400 を返す）。マイナー付きの日付 ID（`claude-opus-4-7-20251101`）は
 * 正しく minor `7` になり、メジャーのみ（`claude-opus-5`）は minor `0` になる。
 */
export function parseClaudeModelVersion(
  model: string,
): ParsedClaudeModelVersion | null {
  // The minor separator accepts both `-` (Anthropic canonical, e.g.
  // `claude-opus-4-8`) and `.` (LiteLLM/Vertex/Bedrock alias convention, e.g.
  // `claude-opus-4.8`). Without the `.` branch a dotted alias parses as
  // `{major, minor:0}`, silently disabling adaptive thinking, the
  // temperature-rejection gate, and the version-gated effort tiers for 4.6+
  // models — which surfaces as a server 400 the first time the harness sends
  // `thinking.type.enabled` to an Opus 4.7+ / 5.x model group.
  //
  // 日本語
  // マイナーの区切り文字は `-`（Anthropic 公式表記、例 `claude-opus-4-8`）と `.`（LiteLLM/Vertex/Bedrock の
  // 別名の慣習、例 `claude-opus-4.8`）の両方を受け付ける。`.` の分岐が無いとドット表記の別名が
  // `{major, minor:0}` と解析され、4.6 以降のモデル向けの adaptive thinking、temperature 拒否判定、
  // バージョン依存の effort 段階が気付かれないまま無効になる。その結果、Opus 4.7+ / 5.x のモデルグループへ
  // 初めて `thinking.type.enabled` を送った時点でサーバーの 400 エラーとして表面化する。
  // 【補足】キャプチャ: [1] = ファミリー名、[2] = メジャー、[3] = マイナー（省略時は 0 として扱う）。
  const match = model
    .toLowerCase()
    .match(
      new RegExp(
        `claude-(${CLAUDE_MODEL_FAMILIES.join(
          '|',
        )})-(\\d+)(?:[-.](\\d{1,2})(?!\\d))?`,
      ),
    );
  if (!match) {
    return null;
  }
  return {
    family: match[1] as ClaudeModelFamily,
    major: Number.parseInt(match[2], 10),
    minor: match[3] ? Number.parseInt(match[3], 10) : 0,
  };
}

/**
 * The reasoning-effort tiers a real Anthropic model accepts on
 * `output_config.effort`. Every effort-capable model takes low/medium/high; the
 * extra-strong tiers are gated by model version per the Anthropic docs
 * (https://platform.claude.com/docs/en/build-with-claude/effort):
 *   - `max`:   Opus/Sonnet 4.6+ and every 5.x family (Fable 5, Mythos 5, …).
 *   - `xhigh`: Opus 4.7+ and every 5.x family (NOT Sonnet 4.6 / Opus 4.6).
 *
 * Unknown/unversioned ids fall back to low/medium/high so we never send a tier
 * the server might 400 on. Effort levels above what the model supports are
 * clamped by the caller via clampReasoningEffort.
 *
 * 日本語
 * 実際の Anthropic モデルが `output_config.effort` で受け付ける推論努力度の段階。effort 対応モデルは
 * すべて low/medium/high を受け付け、より強い段階は Anthropic のドキュメントに従いモデルのバージョンで制限される:
 *   - `max`:   Opus/Sonnet 4.6 以降と、すべての 5.x ファミリー（Fable 5、Mythos 5 など）
 *   - `xhigh`: Opus 4.7 以降と、すべての 5.x ファミリー（Sonnet 4.6 / Opus 4.6 は対象外）
 *
 * 不明・バージョン無しの ID は low/medium/high にフォールバックし、サーバーが 400 を返しうる段階を決して送らない。
 * モデルの対応範囲を超える effort は、呼び出し側が clampReasoningEffort で丸める。
 */
export function anthropicSupportedEffortTiers(
  model: string,
): ReasoningEffort[] {
  const tiers: ReasoningEffort[] = ['low', 'medium', 'high'];
  const parsed = parseClaudeModelVersion(model);
  if (!parsed) {
    return tiers;
  }
  const { family, major, minor } = parsed;
  // 【補足】atLeast(4, 7) は「バージョンが 4.7 以上か」を判定するローカル関数（アロー関数のクロージャ）。
  const atLeast = (maj: number, min: number) =>
    major > maj || (major === maj && minor >= min);

  // xhigh: Opus 4.7+ and all 5.x families.
  // xhigh: Opus 4.7 以降と、すべての 5.x ファミリー。
  if (major >= 5 || (family === 'opus' && atLeast(4, 7))) {
    tiers.push('xhigh');
  }
  // max: 4.6+ (opus/sonnet only) and all 5.x families. The 4.x branch is
  // family-guarded to match the documented support above — haiku 4.x never
  // gains `max` (a server 400), while every 5.x family still does via major>=5.
  //
  // 日本語
  // max: 4.6 以降（opus/sonnet のみ）と、すべての 5.x ファミリー。4.x の分岐は上記のドキュメント記載の
  // 対応範囲に合わせてファミリーで制限している。haiku 4.x には `max` を付けない（サーバーが 400 を返す）が、
  // 5.x のファミリーは major>=5 の条件ですべて対象になる。
  if (
    major >= 5 ||
    ((family === 'opus' || family === 'sonnet') && atLeast(4, 6))
  ) {
    tiers.push('max');
  }
  return tiers;
}
