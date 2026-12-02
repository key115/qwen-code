/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The identity a review round runs under — read from the runtime's published
// env slots, in ONE place.
//
// Four boundaries need it (`fetch-pr` stamps the round with it, `submit` and
// the `compose-review` handler certify the posted marker with it, `pr-context`
// rules on whether a recovered anchor is admissible), and the whole point of
// the same-model contract is that they all mean the same string by it. Four
// inline `??` chains would be four chances to drift.
// レビューラウンドで使うモデルの識別子を、ランタイムが公開した環境変数から一か所で取り出す。
// これを読むのは、ラウンドに記録する `fetch-pr`、投稿するマーカーに付ける `submit` と `compose-review` のハンドラー、復元した確認済み範囲の採否を決める `pr-context` の四か所。
// 同一モデルとする条件がすべて同じ文字列を指すことが重要であり、四か所が別々に `??` をつなげると判断のずれを招く。
//
// 【補足】このファイルの役割: 「同じモデルが前回ラウンドでレビュー済みの範囲は再レビューを省略できる」という
// 増分レビューの前提を支える、モデル識別子の取得（roundModelIdFrom）と一致判定（certifierMatchesRound）。
// 呼び出し元: fetch-pr.ts、capture-local.ts、submit.ts、compose-review.ts、pr-context.ts、lib/resume.ts。
// 環境変数 QWEN_CODE_MODEL_IDENTITY / QWEN_CODE_MODEL はレビューを起動したランタイム側が子プロセスに渡す。

/**
 * The identity this round runs under.
 *
 * Prefers the PROVIDER-QUALIFIED id (`<model>@<8-hex of authType+baseUrl>`):
 * a bare model id is unique only inside one provider configuration, so two of
 * them exposing the same name would otherwise pass each other's same-model
 * gate and skip code neither reviewed. Falls back to the bare id for a runtime
 * that publishes no identity — whether the slot is absent or BLANK, which are
 * the same fact said two ways — and to `''`, meaning "unknown" and read by
 * every caller as a mismatch rather than as agreement, for a runtime that
 * publishes neither.
 *
 * The empty case is reachable in normal operation, not just in tests: the
 * identity slot is blanked (not omitted) when a session has none to publish,
 * precisely so a stale value from a parent process cannot ride the spawn-site
 * env spread. An empty string therefore means "this runtime told us nothing",
 * and it must never compare equal to another empty one.
 */
// 現在のラウンドを実行するモデルの識別子。
// プロバイダー情報付き ID（`<model>@<authType+baseUrl に由来する8桁の16進値>`）を優先する。
// 単体のモデル ID は一つのプロバイダー設定内でしか一意でなく、別々の設定が同名モデルを公開すると、それぞれが相手を同一モデルと見なし、どちらもレビューしていないコードを飛ばしてしまう。
// プロバイダー情報が未設定または空なら単体 ID を使い、それもなければ「不明」を示す空文字列を返す。
// 呼び出し元はいずれも空を不一致とする。
// 通常の実行でも、公開できる識別情報がなければ、子の起動時に親の古い環境値を継承しないよう、キーを省略せず空にする。
// 「このランタイムから情報がない」という意味で、別の空文字列とも一致させない。
export function roundModelIdFrom(env: NodeJS.ProcessEnv): string {
  // `??` would be wrong here, and was: it falls back on absent, not on EMPTY,
  // and the identity slot is deliberately written as `''` when a session has
  // none to publish (an omitted key is not withheld — the spawn-site
  // `{...process.env, ...}` spread leaks the parent's stale one). So `??` made
  // a blanked slot mean "this round has no identity at all" rather than "no
  // qualification, use the bare id", and every such round then certified
  // nobody and re-reviewed the full diff for ever after. Blanking must cost
  // the qualification, never the identity.
  // ここで以前使っていた `??` は未設定時だけ代替値を使い、空文字列には使わない。
  // セッションに公開できる値がなければ、子の起動時の `{...process.env, ...}` で親の古い値を渡さないよう、識別子の環境変数に意図的に `''` を書く。
  // その空文字列を `??` で扱うと「修飾情報がないので単体 ID を使う」状態が「識別情報が一切ない」状態になり、どの範囲も確認済みと認められず毎回全面レビューになる。
  // 空のときに失うのはプロバイダーの修飾情報だけで、モデル ID 自体は残す。
  // 【補足】`a ?? b` は a が null/undefined のときだけ b を使う演算子（空文字列 '' はそのまま通る）。
  // そのため `?? ''` で未設定を空にそろえた上で、空かどうかを `!== ''` で明示的に判定している。
  const identity = (env['QWEN_CODE_MODEL_IDENTITY'] ?? '').trim();
  if (identity !== '') return identity;
  return (env['QWEN_CODE_MODEL'] ?? '').trim();
}

/**
 * Is a marker's certifying identity the one running THIS round?
 *
 * Whole-string equality, never a prefix: `qwen3.7-max` must not match
 * `qwen3.7-max@9f8e7d6c`, and two different providers' digests must not match
 * each other — that separation is the only thing the digest buys.
 *
 * Both empty cases are a MISMATCH by construction. An absent `certifier` is a
 * marker written before the field; an empty `running` is a runtime that
 * published no identity at all. Neither knows who reviewed the range, and the
 * fallback for not knowing is always the full review, never a skip.
 */
// マーカーに記録された確認元のモデルが、今回のラウンドのモデルと同じかを文字列全体で比較する。
// 接頭辞だけでは同じと見なさない。
// `qwen3.7-max` と `qwen3.7-max@9f8e7d6c` は別であり、プロバイダーが異なるダイジェストも一致させない。
// 空のケースはいずれも不一致。
// `certifier` がないマーカーはこのフィールドの導入前のもの、`running` が空ならランタイムが識別情報を提供していない。
// 誰がレビューしたか分からないときは範囲をスキップせず、全面レビューに戻す。
export function certifierMatchesRound(
  certifier: string | undefined,
  running: string,
): boolean {
  // 【補足】どちらかが空なら必ず false（安全側＝全面レビュー）。両方空でも一致とはしない。
  const c = certifier?.trim() ?? '';
  return c !== '' && running !== '' && c === running;
}
