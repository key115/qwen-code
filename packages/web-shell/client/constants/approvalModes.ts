/**
 * Neutral mirror of the SDK's permission-mode vocabulary, for shared
 * composer code that must not value-import the daemon SDK. The parity test
 * pins this list against `DAEMON_APPROVAL_MODES`; update both together.
 *
 * 日本語
 * SDK の権限モード（permission mode）の語彙を中立的に写し取ったもの。デーモン SDK を
 * 値として import してはならない共有コンポーザー（composer）コード向け。パリティテスト
 * （approvalModes.test.ts）がこの一覧を `DAEMON_APPROVAL_MODES` と突き合わせて固定しているので、
 * 両方を一緒に更新すること。
 *
 * 【補足】このファイルの役割: Web Shell の承認モード（plan / default / auto-edit / auto / yolo）
 * の一覧と型を定義する。主な利用者は client/utils/planMode.ts や
 * client/components/managed/managed-agent-provider.ts。
 * 【補足】`as const` を付けると配列が readonly のリテラル型タプルになり、各要素が string ではなく
 * 'plan' などの文字列リテラル型として保持される（Java の enum に近い使い方ができる）。
 */
export const APPROVAL_MODES = [
  'plan',
  'default',
  'auto-edit',
  'auto',
  'yolo',
] as const;

// 【補足】`(typeof X)[number]` は配列要素の型を取り出すイディオム。結果は
// 'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo' のユニオン型（union type）になる。
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
