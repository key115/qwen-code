import {
  DaemonHttpError,
  DaemonPendingPromptLimitError,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: プロンプト送信がデーモン（バックエンドの qwen プロセス）に
// 「受理されたか / 確実に拒否されたか / 不明か」を判定するためのヘルパー。
// 背景: ネットワーク断やタイムアウトでは、サーバーが実はプロンプトを受け取って処理を始めている
// 可能性がある。その場合に UI が「失敗」と決めつけて再送すると二重実行になる。
// そこで「確実に拒否された」と言えるエラーだけを区別し、それ以外は「不明（unknown）」扱いにする。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx、daemon/session/actions.ts、
// hooks/useMcpAppMessages.tsx。

// 【補足】送信前にユーザー操作でキャンセルされたことを表すエラー。
// name を 'AbortError' にしておくことで、fetch の中断（AbortController）と同じ判定
// （error.name === 'AbortError'）で「キャンセル」として扱える。
// `override` は親クラスのプロパティを上書きすることを明示する TypeScript のキーワード（Java の @Override 相当）。
export class PromptDispatchCancelledError extends Error {
  override name = 'AbortError';
}

// 【補足】これらの HTTP ステータスはサーバーが「リクエストを受け付けずに拒否した」ことが確実なもの
// （不正リクエスト、認証/権限エラー、存在しない、競合、サイズ超過、レート制限、未実装）。
// 5xx の多く（500/502/503 等）は処理途中で失敗した可能性があるため含めない。
const DEFINITE_REJECTION_HTTP_STATUSES = new Set([
  400, 401, 403, 404, 409, 413, 429, 501,
]);

// 【補足】true なら「プロンプトは確実に受理されていない」ので、失敗として扱い再送してよい。
// false なら受理された可能性があるので、結果を「不明」として扱う。
// DaemonPendingPromptLimitError は保留中プロンプト数の上限超過による拒否。
export function isDefinitelyRejectedPromptAdmission(error: unknown): boolean {
  return (
    error instanceof PromptDispatchCancelledError ||
    error instanceof DaemonPendingPromptLimitError ||
    (error instanceof DaemonHttpError &&
      DEFINITE_REJECTION_HTTP_STATUSES.has(error.status))
  );
}

// 【補足】MCP アプリ（MCP サーバーが提供する埋め込み UI）からのプロンプト送信用の別名。
// 現状は同じ判定だが、呼び出し元（hooks/useMcpAppMessages.tsx）の意図を名前で明示している。
export function isMcpAppPromptAdmissionRejected(error: unknown): boolean {
  return isDefinitelyRejectedPromptAdmission(error);
}

// 【補足】冪等性キー（idempotency key）を生成する。同じプロンプトを再送しても
// サーバー側でこのキーにより重複を検出し、二重実行を防ぐ。
// crypto.randomUUID が使えない環境（非 HTTPS の古いブラウザ等）では、
// 時刻とランダム値から簡易的な一意文字列を作る。
export function createPromptIdempotencyKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `prompt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
