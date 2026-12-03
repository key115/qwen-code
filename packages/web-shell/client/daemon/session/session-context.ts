/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonSessionClient,
  DaemonStandaloneSession,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonProductSessionContext,
  DaemonStandaloneConnectionState,
} from './types.js';

// 【補足】このファイルの役割: 「セッションコンテキスト」（このセッションがどの種類の実行環境に属するか）
// の解決・比較・判定ヘルパー群。種類は types.ts の DaemonProductSessionContext（判別共用体 / discriminated union）:
//   - workspace: 特定プロジェクトディレクトリ（cwd）に紐づく通常セッション
//   - standalone: プロジェクトに属さない単独セッション（作業ディレクトリをデーモンが用意）
//   - live: デーモン自身が持つ Live ワークスペースのセッション
//   - undefined: 旧来（legacy）の、コンテキスト情報を持たないセッション
// 主な呼び出し元: DaemonSessionProvider.tsx（props の解決、Live ワークスペースの特定）、
// actions.ts（操作対象コンテキストの解決）、App.tsx / components/sidebar/StandaloneRecents.tsx（書き込み権エラー判定）。

// 【補足】パス比較用の正規化。バックスラッシュ（Windows 区切り）を `/` に、末尾の `/` を除去。
// 空文字になったら（ルート `/` だった場合）'/' を返す。
function normalizeWorkspaceCwd(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

// 【補足】DaemonSessionProvider に渡された sessionContext / workspaceCwd props の整合性を検証して
// 最終的なコンテキストを返す。
//   - sessionContext 未指定: workspaceCwd（無ければ親から継承した cwd）があれば workspace とみなす
//   - workspace 指定: cwd 必須。workspaceCwd も指定されていれば正規化後に一致しなければエラー
//   - standalone / live 指定: workspaceCwd との併用は矛盾なのでエラー
export function resolveProviderSessionContext(
  sessionContext: DaemonProductSessionContext | undefined,
  workspaceCwd: string | undefined,
  inheritedWorkspaceCwd: string | undefined,
): DaemonProductSessionContext | undefined {
  if (!sessionContext) {
    const cwd = workspaceCwd ?? inheritedWorkspaceCwd;
    return cwd ? { kind: 'workspace', cwd } : undefined;
  }
  if (sessionContext.kind === 'workspace') {
    if (!sessionContext.cwd) {
      throw new Error('Workspace session context requires a cwd');
    }
    if (
      workspaceCwd !== undefined &&
      normalizeWorkspaceCwd(workspaceCwd) !==
        normalizeWorkspaceCwd(sessionContext.cwd)
    ) {
      throw new Error('sessionContext.cwd conflicts with workspaceCwd');
    }
    return sessionContext;
  }
  if (workspaceCwd !== undefined) {
    throw new Error(
      `${sessionContext.kind} session context cannot include workspaceCwd`,
    );
  }
  return sessionContext;
}

// 【補足】actions.ts の個別操作（セッション作成・ロード等）で引数として渡されたコンテキストを解決する。
// 引数で何も指定されなかった場合だけ fallback（現在の接続のコンテキスト）の cwd を継承し、
// それでも決まらなければ fallback そのもの（standalone/live 等）を使う。
export function resolveActionSessionContext(
  sessionContext: DaemonProductSessionContext | undefined,
  workspaceCwd: string | undefined,
  fallback: DaemonProductSessionContext | undefined,
): DaemonProductSessionContext | undefined {
  return (
    resolveProviderSessionContext(
      sessionContext,
      workspaceCwd,
      sessionContext || workspaceCwd
        ? undefined
        : fallback?.kind === 'workspace'
          ? fallback.cwd
          : undefined,
    ) ?? fallback
  );
}

/**
 * The Live workspace is the daemon's own, and it announces it by tagging that
 * entry `kind: 'live'` — a tag no daemon old enough to lack Live session
 * routing has ever sent. That tag is therefore the whole precondition.
 *
 * It deliberately does not ask for `multi_workspace_sessions`. That feature
 * counts *user* workspaces (`listEntries()` drops the Live entry as internal),
 * so a daemon serving a single project withholds it while still advertising
 * the Live workspace in the very same payload — and a Live session could not
 * be opened at all. The checks below are what actually keep this safe.
 *
 * 日本語
 * Live ワークスペースはデーモン自身が持つものであり、デーモンはそのエントリに `kind: 'live'` という
 * タグを付けて告知する。Live セッションのルーティングを持たないほど古いデーモンは、このタグを
 * 一度も送ったことがない。したがって、このタグの存在だけが前提条件のすべてである。
 *
 * あえて `multi_workspace_sessions` 機能フラグは要求しない。この機能は「ユーザーの」ワークスペースを
 * 数えるもので（`listEntries()` は Live エントリを内部用として除外する）、単一プロジェクトを提供する
 * デーモンはこのフラグを出さないにもかかわらず、同じペイロード内で Live ワークスペースは告知している。
 * フラグを要求すると Live セッションをまったく開けなくなってしまう。安全性を実際に担保しているのは
 * 以下のチェックである。
 *
 * 【補足】チェック内容: (1) kind='live' のエントリがちょうど 1 つ、(2) trusted=true かつ primary=false、
 * id と cwd が空でない文字列、(3) 同じ id のエントリも、正規化後に同じ cwd を持つエントリも 1 つだけ。
 * どれかに反しなければ cwd を返し、反すれば例外を投げる（なりすましや曖昧なルーティングを防ぐため）。
 * DaemonSessionProvider.tsx の接続処理（capabilities 取得後）から呼ばれる。
 */
export function resolveLiveSessionWorkspaceCwd(
  capabilities: DaemonCapabilities,
): string {
  const workspaces = Array.isArray(capabilities.workspaces)
    ? capabilities.workspaces
    : [];
  const liveWorkspaces = workspaces.filter(
    (workspace) => workspace.kind === 'live',
  );
  if (liveWorkspaces.length !== 1) {
    throw new Error(
      liveWorkspaces.length === 0
        ? 'Daemon does not advertise a Live session runtime'
        : 'Daemon advertises multiple Live session runtimes',
    );
  }
  // 【補足】末尾の `!` は非 null アサーション。長さ 1 を確認済みなので undefined でないとコンパイラに伝える。
  const workspace = liveWorkspaces[0]!;
  if (
    workspace.trusted !== true ||
    workspace.primary !== false ||
    typeof workspace.id !== 'string' ||
    workspace.id.length === 0 ||
    typeof workspace.cwd !== 'string' ||
    workspace.cwd.length === 0
  ) {
    throw new Error('Daemon Live session runtime is not uniquely trusted');
  }
  const normalizedWorkspaceCwd = normalizeWorkspaceCwd(workspace.cwd);
  if (
    workspaces.filter((entry) => entry.id === workspace.id).length !== 1 ||
    workspaces.filter(
      (entry) =>
        typeof entry.cwd === 'string' &&
        entry.cwd.length > 0 &&
        normalizeWorkspaceCwd(entry.cwd) === normalizedWorkspaceCwd,
    ).length !== 1
  ) {
    throw new Error('Daemon Live session runtime is not uniquely trusted');
  }
  return workspace.cwd;
}

// 【補足】コンテキストを比較用の文字列キーに変換する。workspace は `workspace:<正規化 cwd>`、
// standalone/live は種類名、undefined は 'legacy'。actions.ts の captureConfigOwner() 等で同一性判定に使う。
export function sessionContextKey(
  context: DaemonProductSessionContext | undefined,
): string {
  return context?.kind === 'workspace'
    ? `workspace:${normalizeWorkspaceCwd(context.cwd)}`
    : (context?.kind ?? 'legacy');
}

// 【補足】セッション復元時、要求されたコンテキストと実際に復元されたセッションのコンテキストが合っているか。
// 要求が未指定なら、legacy（undefined）か workspace のセッションなら一致とみなす。
export function restoreSessionContextMatches(
  requested: DaemonProductSessionContext | undefined,
  active: DaemonProductSessionContext | undefined,
): boolean {
  if (requested === undefined) {
    return active === undefined || active.kind === 'workspace';
  }
  return sessionContextKey(requested) === sessionContextKey(active);
}

// 【補足】エラーオブジェクトの body がプレーンなオブジェクトなら返す。`'body' in error` で
// プロパティの存在を確認すると、TypeScript はその後 error.body へのアクセスを許可する（型の絞り込み）。
function getDaemonErrorBody(
  error: unknown,
): Record<string, unknown> | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('body' in error) ||
    typeof error.body !== 'object' ||
    error.body === null ||
    Array.isArray(error.body)
  ) {
    return undefined;
  }
  return error.body as Record<string, unknown>;
}

// 【補足】エラー body の code（文字列）を取り出す。例: 'working_directory_missing'
export function getDaemonErrorCode(error: unknown): string | undefined {
  const code = getDaemonErrorBody(error)?.['code'];
  return typeof code === 'string' ? code : undefined;
}

// 【補足】セッションの書き込み権（writer）が得られない系のエラーコードか。
// 別クライアントが書き込み中（conflict）、書き込み不可（unavailable）、書き込み権喪失（lost）、
// トランスクリプトが外部で変更された（transcript_changed）の 4 種。App.tsx や StandaloneRecents.tsx が
// 読み取り専用表示や再試行抑止の判断に使う。
export function isSessionWriterBlockedCode(code: string | undefined): boolean {
  return (
    code === 'session_writer_conflict' ||
    code === 'session_writer_unavailable' ||
    code === 'session_writer_lost' ||
    code === 'session_transcript_changed'
  );
}

// 【補足】デーモンが body.retryable === false と明示した場合のみ true（未指定は再試行可能扱い）。
export function isDaemonErrorExplicitlyNonRetryable(error: unknown): boolean {
  return getDaemonErrorBody(error)?.['retryable'] === false;
}

// 【補足】standalone セッションなら、接続状態に載せる出力ディレクトリと作業ディレクトリ情報を取り出す。
// どちらかが欠けていれば undefined。`Partial<T>` は T の全プロパティを省略可能にしたユーティリティ型。
export function getStandaloneConnectionState(
  session: DaemonSessionClient['session'] | undefined,
): DaemonStandaloneConnectionState | undefined {
  if (!isStandaloneDaemonSession(session)) return undefined;
  const standalone = session as Partial<DaemonStandaloneSession>;
  if (
    standalone.projectlessOutputDirectory === undefined ||
    standalone.workingDirectory === undefined
  ) {
    return undefined;
  }
  return {
    projectlessOutputDirectory: standalone.projectlessOutputDirectory,
    workingDirectory: standalone.workingDirectory,
  };
}

// 【補足】sourceType と context.kind の両方が 'standalone' なら standalone セッションと判定する。
export function isStandaloneDaemonSession(
  session: DaemonSessionClient['session'] | undefined,
): boolean {
  if (!session) return false;
  const standalone = session as Partial<DaemonStandaloneSession>;
  return (
    standalone.sourceType === 'standalone' &&
    standalone.context?.kind === 'standalone'
  );
}

// 【補足】セッションクライアントから DaemonProductSessionContext を逆算する
// （standalone なら { kind: 'standalone' }、workspaceCwd があれば workspace、それ以外は undefined）。
export function daemonClientSessionContext(
  client: DaemonSessionClient | undefined,
): DaemonProductSessionContext | undefined {
  if (!client) return undefined;
  if (isStandaloneDaemonSession(client.session)) {
    return { kind: 'standalone' };
  }
  const cwd = client.workspaceCwd;
  return cwd ? { kind: 'workspace', cwd } : undefined;
}
