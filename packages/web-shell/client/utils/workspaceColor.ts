/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonSessionGroupPresetColor,
} from '@qwen-code/sdk/daemon';
import accentStyles from '../components/WorkspaceAccent.module.css';

// Reuse the sidebar session-group palette so a workspace's accent speaks the
// same visual language as the group dots (see WebShellSidebar.module.css /
// SessionOverviewPanel.module.css, which mirror the same six presets). Ordered
// for contrast in the common two/three-workspace split — the first picks are
// the most distinct — and cycled once a daemon has more than six workspaces.
//
// 日本語
// サイドバーのセッショングループ用パレットを再利用し、ワークスペースのアクセント色がグループの
// ドットと同じ視覚言語になるようにする（WebShellSidebar.module.css / SessionOverviewPanel.module.css
// も同じ 6 色のプリセットを持つ）。よくある 2〜3 ワークスペース構成でのコントラストを重視して
// 並べており（最初の数色が最も区別しやすい）、6 個を超えたら循環させる。
// 【補足】`as const` で配列を読み取り専用のリテラル型（'blue' | 'green' | ...）にし、
// `satisfies` で「プリセット色の型に適合すること」だけを検査する（型自体は広げない）。
const WORKSPACE_ACCENT_COLORS = [
  'blue',
  'green',
  'purple',
  'orange',
  'yellow',
  'red',
] as const satisfies readonly DaemonSessionGroupPresetColor[];

// 【補足】このファイルの役割: ワークスペースごとに安定したアクセント色を割り当てる。
// components/ChatPane.tsx が workspaceAccentColor() を呼び、分割ビュー（SplitView）の各ペインの
// 縁取り色などに使う。同じワークスペースのペインは同じ色、違うワークスペースは違う色になる。

// Compile-time exhaustiveness guard: every DaemonSessionGroupPresetColor must
// appear in the list above (and have a matching class in
// WorkspaceAccent.module.css). Adding a preset color to the type without
// extending this list fails to compile here — instead of silently dropping
// that color's accent (accentStyles[color] → undefined) at runtime.
//
// 日本語
// コンパイル時の網羅性チェック: DaemonSessionGroupPresetColor のすべての色が上のリストに含まれて
// いなければならない（かつ WorkspaceAccent.module.css に対応するクラスが必要）。型にプリセット色を
// 追加してこのリストを更新し忘れると、実行時にその色のアクセントが黙って消える
// （accentStyles[color] → undefined）のではなく、ここでコンパイルエラーになる。
// 【補足】仕組み: Exclude<全色, リスト内の色> で「リストに無い色」の型を作り、それが never（空）で
// なければ AssertNever<T extends never> の制約違反になる。実行時コードは生成されない型だけの仕掛け。
type AssertNever<T extends never> = T;
type _AccentColorsAreExhaustive = AssertNever<
  Exclude<
    DaemonSessionGroupPresetColor,
    (typeof WORKSPACE_ACCENT_COLORS)[number]
  >
>;

// Runtime companion to the compile-time guard above: the guard proves every
// color is listed, but CSS modules are typed as `Record<string, string>`, so a
// renamed or removed class in WorkspaceAccent.module.css would still slip
// through as `accentStyles[color] === undefined` — a silent missing accent with
// no error. Fail loudly in dev; in production log a diagnostic (rather than stay
// silent) but don't throw and take the app down for a purely cosmetic gap.
//
// 日本語
// 上のコンパイル時チェックを実行時に補うもの。型チェックで全色が列挙されていることは保証されるが、
// CSS Modules は `Record<string, string>` 型なので、WorkspaceAccent.module.css のクラス名変更や削除は
// `accentStyles[color] === undefined` としてすり抜け、エラーも無くアクセントが消えるだけになる。
// 開発時（DEV）は例外で大きく失敗させ、本番では（黙らずに）診断ログを出すが、見た目だけの欠落で
// アプリ全体を落とさないよう例外は投げない。
// 【補足】このループはモジュール読み込み時に 1 回だけ実行される（ESM のトップレベルコード）。
for (const color of WORKSPACE_ACCENT_COLORS) {
  if (accentStyles[color]) continue;
  const message = `WorkspaceAccent.module.css is missing a class for the "${color}" accent`;
  if (import.meta.env.DEV) throw new Error(message);
  else console.error(message);
}

// A cheap deterministic string hash, only used when a cwd isn't in the
// advertised `workspaces[]` yet (e.g. a pane whose runtime resolves after
// mount), so its accent still stays stable across renders instead of flickering.
//
// 日本語
// 安価で決定的な文字列ハッシュ。cwd が広告済みの `workspaces[]` にまだ無い場合
// （例: マウント後にランタイムが解決されるペイン）にだけ使い、描画のたびに色がちらつかず安定させる。
// 【補足】Java の String.hashCode() と同じ 31 倍方式。`| 0` で 32 ビット整数に切り詰めてオーバーフローを
// 抑え、Math.abs で負数を正にする。
function hashCwd(cwd: string): number {
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) {
    hash = (hash * 31 + cwd.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * A stable accent color for a workspace, so split-view panes in the same
 * workspace share a color and different workspaces read apart at a glance.
 * Keyed by the workspace's position in the daemon's `workspaces[]` (stable per
 * daemon), so the primary workspace always gets the first color; falls back to
 * a deterministic hash of the cwd when the list doesn't include it. Returns
 * `undefined` for a missing cwd so callers can skip the accent entirely.
 *
 * 日本語
 * ワークスペースの安定したアクセント色。分割ビューで同じワークスペースのペインは同じ色、
 * 異なるワークスペースは一目で区別できる。デーモンの `workspaces[]` 内の位置（デーモンごとに安定）を
 * キーにするので、プライマリワークスペースは常に最初の色になる。一覧に無い場合は cwd の決定的
 * ハッシュで代用する。cwd が無ければ `undefined` を返し、呼び出し側がアクセント自体を省略できる。
 */
export function workspaceAccentColor(
  cwd: string | undefined,
  capabilities: DaemonCapabilities | undefined,
): DaemonSessionGroupPresetColor | undefined {
  if (!cwd) return undefined;
  const workspaces = capabilities?.workspaces ?? [];
  const index = workspaces.findIndex((workspace) => workspace.cwd === cwd);
  const slot = index >= 0 ? index : hashCwd(cwd);
  return WORKSPACE_ACCENT_COLORS[slot % WORKSPACE_ACCENT_COLORS.length];
}
