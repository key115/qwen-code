// 【補足】このファイルの役割: 承認モード（ツール実行時にユーザー確認をどこまで求めるか）と
// プランモード（/plan: 実行前に計画だけ立てさせるモード）の切り替えロジック。
// Web Shell では plan を他の承認モードとは独立したオン/オフとして扱い、
// 承認モードの巡回（Shift+Tab 等）からは除外している。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx、hooks/useApprovalModes.ts。
import { APPROVAL_MODES } from '../constants/approvalModes.js';

// 【補足】`Exclude<A, 'plan'>` はユニオン型 A から 'plan' を除いた型を作る TypeScript の組み込み型。
// 結果: 'default' | 'auto-edit' | 'auto' | 'yolo'。
export type WebShellApprovalMode = Exclude<
  (typeof APPROVAL_MODES)[number],
  'plan'
>;

export const EXECUTION_APPROVAL_MODES = APPROVAL_MODES.filter(
  (mode) => mode !== 'plan',
);

// 【補足】サーバー（デーモン）から受け取った「利用可能な承認モード」一覧を検証して返す。
// 配列でなければ全モードを許可し、配列なら既知のモードのうち含まれるものだけに絞る
// （並び順は常に EXECUTION_APPROVAL_MODES の順になる）。
export function resolveApprovalModes(
  value: unknown,
): readonly WebShellApprovalMode[] {
  if (!Array.isArray(value)) return EXECUTION_APPROVAL_MODES;
  return EXECUTION_APPROVAL_MODES.filter((mode) => value.includes(mode));
}

export function nextApprovalMode(
  available: readonly WebShellApprovalMode[],
  current: string,
): WebShellApprovalMode | undefined {
  // findIndex, not indexOf: narrowing `current` to the tuple member type
  // silently degrades when the SDK's declaration bundle leaves its
  // permission-mode import dangling, and the build must survive both states.
  // indexOf ではなく findIndex を使う。indexOf だと `current` をタプル要素の型に絞り込む必要があるが、
  // SDK の型宣言バンドルで権限モードの import が解決されないままになると、その絞り込みが黙って
  // 崩れる。ビルドはどちらの状態でも通らなければならない。
  // 【補足】現在のモードの次を循環的に返す（末尾の次は先頭）。current が一覧にない場合は
  // idx = -1 なので先頭を返す。次が自分自身（候補が 1 つだけ）なら undefined。
  const idx = available.findIndex((mode) => mode === current);
  const next = available[(idx + 1) % available.length];
  return next && next !== current ? next : undefined;
}

// 【補足】`/plan` コマンドの引数を解釈する。
// - 引数なし: 現在の状態を反転（トグル）
// - "on" / "off" / "exit": 明示的にオン / オフ
// - それ以外: プランモードをオンにし、引数をそのままプロンプトとして送る
//   （例: `/plan ログイン機能を追加` → プランモードで「ログイン機能を追加」を依頼）
export function parsePlanCommand(
  args: string,
  enabled: boolean,
): { enabled: boolean; prompt?: string } {
  const prompt = args.trim();
  switch (prompt.toLowerCase()) {
    case '':
      return { enabled: !enabled };
    case 'on':
      return { enabled: true };
    case 'off':
    case 'exit':
      return { enabled: false };
    default:
      return { enabled: true, prompt };
  }
}
