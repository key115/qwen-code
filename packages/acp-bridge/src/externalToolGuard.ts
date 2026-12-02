/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「外部ツールガード（external tool guard）」機能で、デーモン
// （`qwen serve`）と ACP 子プロセス（`qwen --acp`）の間で共有する定数と検証関数を集めた場所。
// ツールガードとは、ツール実行（特にシェルコマンド）の前に許可/拒否を判定する仕組み。
// - 送信側: packages/cli/src/serve/run-qwen-serve.ts が子プロセスの環境変数にマーカーを設定する。
// - 受信側: packages/cli/src/acp-integration/acpAgent.ts がマーカーを読み取って削除し、
//   initialize 応答の `_meta` で準備完了を返す。
// - 確認側: channel-handshake.ts が応答の `_meta` を検査、bridgeClient.ts が拒否理由を検証する。
// core パッケージに依存しないよう、値はここに文字列で直接定義している。

/**
 * Private, non-secret activation marker passed only from `qwen serve` to its
 * authenticated ACP child. The child consumes and deletes it before any tool,
 * hook, MCP server, or sub-agent can inherit the process environment.
 *
 * 日本語
 * `qwen serve` から認証済みの ACP 子プロセスにだけ渡される、非公開だが秘密ではない有効化マーカー
 * （環境変数名）。子プロセスは、ツール・フック・MCP サーバー・サブエージェントがプロセス環境を
 * 継承する前に、この値を読み取って削除する。
 * 【補足】削除は acpAgent.ts の `delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_ENV]` で行う。
 * 残っていると、子が起動したシェル等が「ガード有効」と誤認したり値を悪用したりできるため。
 */
export const PRIVATE_EXTERNAL_TOOL_GUARD_ENV =
  'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD';

/**
 * Private, non-secret marker passed from `qwen serve` to its ACP child only
 * when a real external tool guard provider is attached. Without it the child
 * still installs the managed guard plumbing (the daemon's built-in policy
 * needs it), but resolves every non-shell tool locally and keeps `/fork` and
 * agent-backed workspace memory available: those features are only disabled
 * for the external provider's v1 contract, which cannot observe hidden-agent
 * execution.
 *
 * 日本語
 * 本物の外部ツールガード・プロバイダーが接続されているときにだけ、`qwen serve` から ACP 子
 * プロセスへ渡される、非公開だが秘密ではないマーカー。これが無い場合でも子プロセスは管理用の
 * ガード配線をインストールする（デーモン組み込みのポリシーがそれを必要とするため）が、シェル以外の
 * ツールはすべてローカルで解決し、`/fork` やエージェントによるワークスペースメモリも利用可能のまま
 * にする。これらの機能が無効になるのは外部プロバイダーの v1 契約の場合だけで、その契約では
 * 隠れたエージェント（hidden-agent）の実行を観測できないためである。
 */
export const PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV =
  'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER';

/**
 * ACP initialize-response metadata proving that the child consumed the
 * private activation marker and installed the required executor callback.
 *
 * 日本語
 * 子プロセスが非公開の有効化マーカーを消費し、必要な実行コールバック（executor callback）を
 * インストールしたことを証明する、ACP initialize 応答のメタデータキー。
 * 【補足】channel-handshake.ts が `response._meta?.[EXTERNAL_TOOL_GUARD_READY_META_KEY]` を
 * 確認し、ガード必須なのに応答が無ければ子プロセスを信用しない。
 */
export const EXTERNAL_TOOL_GUARD_READY_META_KEY =
  'qwen-code/external-tool-guard-ready';

/**
 * The guard acknowledgment value the ACP child returns for
 * `EXTERNAL_TOOL_GUARD_READY_META_KEY`, and the private activation marker
 * value `qwen serve` passes to the child, when the guard is required.
 *
 * 日本語
 * ガードが必須のとき、ACP 子プロセスが `EXTERNAL_TOOL_GUARD_READY_META_KEY` に対して返す
 * 確認（acknowledgment）値であり、同時に `qwen serve` が子に渡す非公開の有効化マーカーの値でもある。
 * 【補足】末尾の `-v1` はプロトコルのバージョン。将来の非互換変更時に値を変えて区別する【推測】。
 */
export const EXTERNAL_TOOL_GUARD_REQUIRED_VALUE = 'required-v1';

/**
 * The provider-attached marker value `qwen serve` passes to the child when a
 * real external tool guard provider is configured.
 *
 * 日本語
 * 本物の外部ツールガード・プロバイダーが設定されているときに、`qwen serve` が子プロセスへ渡す
 * 「プロバイダー接続済み」マーカーの値。
 */
export const EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE = 'attached-v1';

/**
 * Tools whose arguments carry a shell command line the host runs on the
 * session's behalf. The daemon's built-in policy inspects exactly these, and
 * the ACP child resolves every other tool locally when no external provider
 * is attached. Pinned to `ToolNames.SHELL`/`ToolNames.MONITOR` in
 * `@qwen-code/qwen-code-core`, which this package deliberately does not
 * depend on; `daemon-git-worktree-guard.test.ts` asserts the values still
 * match so a rename cannot silently unhook a tool from the guard.
 *
 * 日本語
 * 引数に、ホストがセッションに代わって実行するシェルのコマンドラインを含むツール群。デーモン
 * 組み込みのポリシーはまさにこれらだけを検査し、外部プロバイダーが接続されていないとき、ACP 子
 * プロセスはそれ以外のツールをすべてローカルで解決する。値は `@qwen-code/qwen-code-core` の
 * `ToolNames.SHELL`/`ToolNames.MONITOR` に合わせてあるが、このパッケージは意図的に core に
 * 依存しない。そのため `daemon-git-worktree-guard.test.ts` で値が一致し続けることを検証し、
 * 名前変更によってツールが黙ってガードから外れることを防いでいる。
 * 【補足】`ReadonlySet<string>` は読み取り専用ビューの型（Java の Collections.unmodifiableSet に
 * 近いが、TypeScript では型チェック上の制約のみで実行時には普通の Set）。
 */
export const SHELL_EXECUTING_TOOL_NAMES: ReadonlySet<string> = new Set([
  'monitor',
  'run_shell_command',
]);

/** Daemon-local bearer token for the loopback external Tool Guard provider. （ループバック上の外部ツールガード・プロバイダー用の、デーモンローカルなベアラートークンを入れる環境変数名） */
export const EXTERNAL_TOOL_GUARD_TOKEN_ENV =
  'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN';

/** Maximum length of an external tool guard denial reason. （外部ツールガードの拒否理由の最大文字数） */
export const EXTERNAL_TOOL_GUARD_MAX_DENIAL_REASON_CHARS = 500;

/**
 * Control characters that could forge log lines or break rendering when a
 * token or denial reason is displayed.
 *
 * 日本語
 * トークンや拒否理由を表示するときに、ログ行の偽装や表示の崩れを引き起こしうる制御文字を
 * 含むかどうかを判定する。
 * 【補足】対象は C0 制御文字（0x00〜0x1F。改行・タブを含む）、DEL と C1 制御文字（0x7F〜0x9F）、
 * Unicode の行区切り U+2028 / 段落区切り U+2029。例えば改行を含む理由文字列を許すと、
 * ログに偽の行を差し込めてしまう（ログインジェクション）。
 */
export function containsUnsafeExternalToolGuardControlCharacter(
  value: string,
): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    );
  });
}

/** Validates a denial reason returned by an external tool guard provider. （外部ツールガード・プロバイダーが返した拒否理由を検証する） */
// 【補足】戻り値の型 `reason is string` は TypeScript の「型ガード（type guard）」。true を返した
// 分岐では、呼び出し側で `reason` が string 型として扱われる（Java の instanceof 後のキャスト不要版）。
// 条件: 文字列であり、空白のみでなく、500 文字以内で、危険な制御文字を含まないこと。
// 呼び出し元: bridgeClient.ts（プロバイダーから受け取った拒否理由の検証）。
export function isValidExternalToolGuardDenialReason(
  reason: unknown,
): reason is string {
  return (
    typeof reason === 'string' &&
    reason.trim().length > 0 &&
    reason.length <= EXTERNAL_TOOL_GUARD_MAX_DENIAL_REASON_CHARS &&
    !containsUnsafeExternalToolGuardControlCharacter(reason)
  );
}
