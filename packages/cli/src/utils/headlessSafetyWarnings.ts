/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export const HEADLESS_YOLO_NO_SANDBOX_WARNING =
  'Warning: running headless with --yolo / approval-mode=yolo and no sandbox. ' +
  "All tool calls (shell, write, edit) auto-execute at this process's privilege level. " +
  'Configure tools.executionSandbox on Linux or a supported legacy sandbox via --sandbox / QWEN_SANDBOX, or set ' +
  'QWEN_CODE_SUPPRESS_YOLO_WARNING=1 to silence this notice.';

/**
 * Returns a warning line to emit when running in YOLO without a sandbox in a
 * non-interactive run, or `null` when no warning is warranted: sandbox is
 * configured, we're already inside a sandbox, approval mode is not YOLO, or
 * the user explicitly suppressed the notice.
 *
 * The call site (llm.tsx) is responsible for gating on
 * `!config.isInteractive()` — this helper deliberately ignores interactivity
 * so it stays pure and unit-testable.
 *
 * The `env` argument is injectable for tests; production callers omit it and
 * fall through to `process.env`.
 *
 * 日本語
 * 非対話でサンドボックスなしの YOLO モードを実行する場合に、出力する警告を返す。
 * サンドボックスが設定済み、すでにサンドボックス内、承認モードが YOLO 以外、
 * またはユーザーが通知を明示的に無効にした場合は `null` を返す。
 * 呼び出し元（llm.tsx）が `!config.isInteractive()` を確認する。
 * このヘルパーは純粋関数として単体テストできるよう、意図的に対話モードを確認しない。
 * テストでは `env` を注入できる。本番の呼び出し元は省略し、`process.env` が使われる。
 */
export function getHeadlessYoloSafetyWarning(
  config: {
    getApprovalMode(): string | undefined;
    getSandbox(): unknown;
    getShellExecutionSandbox(): unknown;
  },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  // Keep this literal in sync with ApprovalMode.YOLO without importing core at runtime.
  //
  // 日本語
  // 実行時に core をインポートせず、このリテラルを ApprovalMode.YOLO とそろえる。
  if (config.getApprovalMode() !== 'yolo') return null;
  if (config.getSandbox()) return null;
  if (config.getShellExecutionSandbox()) return null;
  // `SANDBOX` is set by the sandbox transport itself: macOS seatbelt sets
  // it to `sandbox-exec`, Docker/Podman to the container name (e.g.
  // `qwen-code-sandbox`). Match the rest of the codebase
  // (sandboxConfig.ts, llm.tsx, Footer.tsx, prompts.ts, …) which all
  // treat any non-empty value as "inside a sandbox". A strict 1/true
  // check here misfires inside real sandboxes, where the helper would
  // wrongly emit a "no sandbox" warning despite the run being contained.
  //
  // 日本語
  // `SANDBOX` はサンドボックスを起動する処理自身が設定する。
  // macOS の seatbelt なら `sandbox-exec`、Docker や Podman ならコンテナ名
  // （例として `qwen-code-sandbox`）が入る。リポジトリのほかの箇所
  // （sandboxConfig.ts、llm.tsx、Footer.tsx、prompts.ts など）と同様に、
  // 空でなければサンドボックス内とみなす。1 または true に限定すると、
  // 実際のサンドボックス内でも判定に失敗し、
  // 隔離されているのにサンドボックスなしと警告してしまう。
  if (env['SANDBOX']) return null;
  if (isTruthyEnv(env['QWEN_CODE_SUPPRESS_YOLO_WARNING'])) return null;
  return HEADLESS_YOLO_NO_SANDBOX_WARNING;
}

function isTruthyEnv(val: string | undefined): boolean {
  return val === '1' || val === 'true';
}
