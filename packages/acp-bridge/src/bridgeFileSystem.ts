/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP エージェント（子プロセス）からの「ファイルを読んで／書いて」要求
// （ACP の fs/read_text_file・fs/write_text_file）を、ブリッジがどう実ファイルへ届けるかを
// 差し替え可能にするためのインターフェース `BridgeFileSystem` だけを定義する。
// - 利用側: packages/acp-bridge/src/bridgeClient.ts の readTextFile()/writeTextFile() が、
//   注入されていればこれに委譲し、無ければ内蔵（inline）の fs プロキシを使う。
// - 実装側: packages/cli/src/serve/bridge-file-system-adapter.ts の
//   createBridgeFileSystemAdapter() が WorkspaceFileSystem をラップして実装し、
//   packages/cli/src/serve/run-qwen-serve.ts / server.ts から `BridgeOptions.fileSystem` として渡される。
// - Java でいえば DI 用のインターフェース（Strategy パターン）。TypeScript は構造的型付けなので、
//   `implements` を書かなくてもメソッドの形が合えばこの型として扱える。
// `import type` は型情報だけを読み込む指定で、コンパイル後の JS には import が残らない。

import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';

/**
 * Injection seam for the ACP fs proxy on `BridgeClient.readTextFile` /
 * `BridgeClient.writeTextFile`. A serve-side adapter wraps
 * `WorkspaceFileSystem` so production `qwen serve` writes pick up the
 * TOCTOU + symlink + trust-gate + audit machinery. Until that adapter
 * ships and `runQwenServe` wires it through `BridgeOptions.fileSystem`,
 * BridgeClient continues to use its inline fs proxy (preserving
 * pre-extraction behavior).
 *
 * Lifted from the inline `fs.writeFile` / `fs.readFile` implementations
 * BridgeClient carried before the extraction. Bridge tests + Mode A
 * embedded callers can omit the field on `BridgeOptions`; BridgeClient
 * falls back to its inline proxy so the pre-lift behavior is preserved
 * verbatim when no provider is injected.
 *
 * Method signatures intentionally mirror the ACP SDK request/response
 * shapes so the adapter does the minimum amount of translation
 * (`{ path, content }` ↔ `WorkspaceFileSystem`'s `ResolvedPath` brand
 * types + options bag).
 *
 * 日本語
 * `BridgeClient.readTextFile` / `BridgeClient.writeTextFile` にある ACP fs プロキシの
 * 差し込み口（injection seam）。serve 側のアダプタが `WorkspaceFileSystem` をラップすることで、
 * 本番の `qwen serve` の書き込みが TOCTOU 対策・symlink 対策・信頼ゲート（trust-gate）・監査（audit）の
 * 仕組みを通るようになる。そのアダプタが出荷され、`runQwenServe` が `BridgeOptions.fileSystem` 経由で
 * 配線するまでは、BridgeClient は内蔵の fs プロキシを使い続ける（切り出し前の挙動を維持）。
 *
 * BridgeClient が切り出し前に持っていた内蔵の `fs.writeFile` / `fs.readFile` 実装から抜き出したもの。
 * ブリッジのテストや Mode A（組み込み）の呼び出し元は `BridgeOptions` でこのフィールドを省略でき、
 * その場合 BridgeClient は内蔵プロキシにフォールバックするので、プロバイダーが注入されないときは
 * 抜き出し前の挙動がそのまま保たれる。
 *
 * メソッドのシグネチャは意図的に ACP SDK の要求／応答の形に合わせてあり、アダプタが行う変換
 * （`{ path, content }` ↔ `WorkspaceFileSystem` の `ResolvedPath` ブランド型 ＋ オプション群）を
 * 最小限にしている。
 *
 * 【注意: 実装との差異】「アダプタが出荷されるまでは…」という記述は古い。基準コミット時点では
 * packages/cli/src/serve/bridge-file-system-adapter.ts が存在し、run-qwen-serve.ts と server.ts が
 * `fileSystem: createBridgeFileSystemAdapter(...)` として既に配線している。内蔵プロキシへの
 * フォールバックは、テストや fileSystem を渡さない組み込み利用時にのみ使われる。
 *
 * 【補足】「ブランド型（brand type）」は、`string & { __brand: 'ResolvedPath' }` のように
 * 実体は string だが型レベルで区別させる TypeScript のテクニック（検証済みパスと未検証パスの
 * 取り違えをコンパイル時に防ぐ）。
 */
export interface BridgeFileSystem {
  /**
   * Read a UTF-8 text file. Honors ACP's `line` / `limit` window
   * semantics (1-based line, inclusive limit). The adapter is
   * expected to surface boundary / trust / encoding errors as
   * thrown JS errors — the bridge's existing error-mapping path
   * (`mapDomainErrorToErrorKind`) will classify them downstream.
   *
   * Adapter MUST replicate the inline proxy's two defensive
   * gates (the inline path is fully bypassed when a fileSystem is
   * injected):
   *   1. Reject non-regular files (sockets / pipes / char devices
   *      / procfs / sysfs entries can produce unbounded data on
   *      read despite reporting `stats.size === 0`). Inline path
   *      throws with `describeStatKind(stats)` in the message.
   *   2. Bound memory and returned content. The inline fallback caps
   *      full buffering at `READ_FILE_SIZE_CAP = 100 MiB`; production
   *      adapters may instead stream finite line windows from larger
   *      files, but must retain a hard output cap.
   *
   * 日本語
   * UTF-8 のテキストファイルを読む。ACP の `line` / `limit` による範囲指定の意味
   * （1 始まりの行番号、limit は行数で端を含む）を守る。アダプタは境界・信頼・文字コードの
   * エラーを JS の例外として投げることが期待され、ブリッジ既存のエラー対応付け経路
   * （`mapDomainErrorToErrorKind`）が下流でそれらを分類する。
   *
   * アダプタは内蔵プロキシの 2 つの防御ゲートを必ず再現しなければならない
   * （fileSystem が注入されると内蔵経路は完全に迂回されるため）:
   *   1. 通常ファイル以外を拒否する（ソケット／パイプ／キャラクタデバイス／procfs・sysfs の
   *      エントリは `stats.size === 0` と報告しても読むと無制限にデータを返しうる）。
   *      内蔵経路はメッセージに `describeStatKind(stats)` を含めて例外を投げる。
   *   2. メモリと返す内容の量に上限を設ける。内蔵のフォールバックは全体のバッファリングを
   *      `READ_FILE_SIZE_CAP = 100 MiB` で打ち切る。本番のアダプタは代わりに大きなファイルから
   *      有限の行範囲をストリーム読み込みしてもよいが、出力のハードな上限は維持しなければならない。
   *
   * 【補足】戻り値は Promise（Java の CompletableFuture に相当）。呼び出し元は await で待つ。
   * `mapDomainErrorToErrorKind` は packages/acp-bridge/src/status.ts に定義されている。
   */
  readText(params: ReadTextFileRequest): Promise<ReadTextFileResponse>;

  /**
   * Atomically replace `params.path` with `params.content`. Returns
   * the ACP-shaped empty response on success; throws an `FsError`
   * (classified downstream by `mapDomainErrorToErrorKind`) on
   * boundary, trust, or I/O failure.
   *
   * Adapter MUST provide:
   *   - **Write-then-rename atomicity** — a SIGKILL / OOM mid-write
   *     does NOT leave the target truncated.
   *   - **Target mode preservation** — editing a `0o600` secret
   *     keeps it at `0o600`; an executable `+x` bit is retained.
   *   - **`0o600` default for new files** — NOT umask defaults (the
   *     write syscall's `mode` arg bypasses umask). This is the
   *     security posture for agent-driven writes where the agent's
   *     intent about the file's audience is unknown.
   *   - **Symlink rejection** — paths whose target is a symlink
   *     surface `symlink_escape`. This is a **divergence from the
   *     pre-F1 inline `BridgeClient.writeTextFile` proxy** which
   *     resolved symlinks and wrote through to their target;
   *     production now matches the more conservative
   *     HTTP `POST /file` posture. Agents that previously
   *     relied on writing through symlinked dotfiles will need
   *     to address the resolved path directly.
   *   - **Workspace boundary enforcement by default** — paths outside the
   *     bound workspace surface `path_outside_workspace`. A daemon-owned,
   *     same-host adapter may implement the narrow built-in-tool exception
   *     described below; generic adapters must not infer it.
   *
   * Owner/group preservation is best-effort and platform-dependent
   * (POSIX `chown` requires root for cross-user changes; Windows
   * lacks the concept entirely). The contract does NOT require it.
   *
   * The serve-side adapter satisfies this via
   * `WorkspaceFileSystem.writeTextOverwrite`, which does atomic
   * tmp+rename with mode preservation + `0o600` default + symlink
   * reject inside a per-path lock. Only daemon-created same-host adapters may
   * additionally accept strict, versioned provenance attached after a
   * built-in tool enters `execute()` and use an equivalent host writer for an
   * external absolute path. That provenance is an internal routing marker,
   * not a portable authorization token or an extension to generic ACP.
   *
   * 日本語
   * `params.path` を `params.content` でアトミックに置き換える。成功時は ACP の形をした空の
   * 応答を返し、境界・信頼・I/O の失敗時は `FsError`（下流で `mapDomainErrorToErrorKind` が分類）を投げる。
   *
   * アダプタは次を必ず提供しなければならない:
   *   - **書き込み後リネームによる原子性（write-then-rename atomicity）** — 書き込み途中の
   *     SIGKILL や OOM で対象ファイルが途中で切れた状態にならない。
   *   - **対象ファイルのモード（パーミッション）維持** — `0o600` の秘密ファイルを編集しても
   *     `0o600` のまま、実行ビット `+x` も保持される。
   *   - **新規ファイルの既定は `0o600`** — umask の既定値ではない（write システムコールの `mode`
   *     引数は umask を迂回する）。エージェントがファイルを誰に見せるつもりか分からない、
   *     エージェント主導の書き込みに対するセキュリティ上の姿勢。
   *   - **symlink の拒否** — 対象が symlink のパスは `symlink_escape` を返す。これは
   *     **F1 以前の内蔵 `BridgeClient.writeTextFile` プロキシとの相違点**で、旧プロキシは
   *     symlink を解決してリンク先へ書き込んでいた。本番は現在、より保守的な HTTP `POST /file`
   *     の姿勢に合わせている。以前 symlink された dotfile への書き込みに依存していたエージェントは、
   *     解決後のパスを直接指定する必要がある。
   *   - **既定でワークスペース境界を強制** — 紐付いたワークスペースの外のパスは
   *     `path_outside_workspace` を返す。デーモン所有で同一ホストのアダプタは、下記の限定的な
   *     組み込みツール用の例外を実装してもよいが、汎用アダプタがそれを推測で適用してはならない。
   *
   * 所有者／グループの維持はベストエフォートでプラットフォーム依存（POSIX の `chown` は
   * 別ユーザーへの変更に root が必要で、Windows にはその概念自体が無い）。契約上は必須ではない。
   *
   * serve 側のアダプタは `WorkspaceFileSystem.writeTextOverwrite` によってこれを満たす。これは
   * パスごとのロックの中で、アトミックな一時ファイル＋リネーム、モード維持、`0o600` 既定、
   * symlink 拒否を行う。デーモンが作成した同一ホストのアダプタに限り、組み込みツールが
   * `execute()` に入った後に付与される厳格でバージョン付きの来歴情報（provenance）を追加で受け入れ、
   * 外部の絶対パスに対して同等のホスト側書き込み処理を使ってよい。その来歴情報は内部の
   * ルーティング用マーカーであり、持ち運び可能な認可トークンでも、汎用 ACP の拡張でもない。
   *
   * 【補足】write-then-rename: 同じディレクトリの一時ファイルに全内容を書いてから rename(2) で
   * 置き換える。rename は同一ファイルシステム内でアトミックなので、読み手は常に旧内容か
   * 新内容の完全な状態しか見ない。
   */
  writeText(params: WriteTextFileRequest): Promise<WriteTextFileResponse>;
}
