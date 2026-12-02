/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース（作業ディレクトリ）パスの正規化を一手に担う。
// - canonicalizeWorkspace(): 起動時に固定したワークスペースと、各リクエストの workspaceCwd を同じキーに揃える
//   （realpath で大文字小文字・シンボリックリンクを解消）。
// - translateWindowsWorkspaceForPosixSandbox() / translateAndCheckAbsoluteWorkspacePath():
//   Windows ホストから Linux コンテナのサンドボックスへ渡ってきた `C:\…` 形式のパスを `/c/…` に読み替える。
// 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（起動時のワークスペース解決）、
// packages/cli/src/serve/server/request-helpers.ts（HTTP リクエストの cwd 検証）、
// packages/cli/src/serve/server/fs-factory.ts、packages/cli/src/serve/channel-management-service.ts、
// およびブリッジ内部（セッションのワークスペース一致判定）。パッケージ外へは
// `@qwen-code/acp-bridge/workspacePaths` として公開される。

import { existsSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

// 【補足】Windows の絶対パス（`C:\foo` や `C:/foo`）にマッチする正規表現。
// グループ 1 = ドライブ文字、グループ 2 = ドライブ以降の残りのパス。
const WINDOWS_ABSOLUTE_PATH_RE = /^([A-Za-z]):[\\/](.*)$/;

/**
 * Maps a Windows-shaped absolute path to the container mount produced by the
 * host-side sandbox launcher (`C:\work\proj` → `/c/work/proj`, mirroring
 * `getContainerPath` in `cli/src/serve/sandbox.ts`).
 *
 * A Windows host relaunching `qwen serve` into a Linux Docker/Podman sandbox
 * translates the bind mount and `--workdir`, but path-valued CLI arguments
 * (`--workspace C:\…`), client-registered workspaces, and persisted
 * registrations reach the in-container daemon in host shape. Left alone,
 * `path.resolve` on Linux mangles them further (prepends the cwd) and every
 * ACP child spawn fails with `chdir(2) ENOENT` before running anything
 * (#7139).
 *
 * Deliberately conservative — the input is returned unchanged unless ALL of:
 * - the daemon is running on POSIX inside a container sandbox (`SANDBOX` env
 *   set by the launcher; macOS `sandbox-exec` does not remap paths and is
 *   excluded),
 * - the path is Windows-absolute (`<drive>:\…` or `<drive>:/…`),
 * - the translated candidate actually exists (i.e. the drive really is
 *   mounted the way the launcher mounts workspaces).
 *
 * The `opts` seams exist for tests; production callers use the defaults.
 *
 * 日本語
 * Windows 形式の絶対パスを、ホスト側サンドボックス起動処理が作るコンテナ内マウント先に対応付ける
 * （`C:\work\proj` → `/c/work/proj`。`cli/src/serve/sandbox.ts` の `getContainerPath` と同じ規則）。
 *
 * Windows ホストが `qwen serve` を Linux の Docker/Podman サンドボックス内で起動し直すと、
 * バインドマウントと `--workdir` は変換されるが、パスを値に取る CLI 引数（`--workspace C:\…`）、
 * クライアントが登録したワークスペース、永続化された登録情報は、ホスト形式のままコンテナ内デーモンに届く。
 * そのままにすると Linux の `path.resolve` がさらに壊し（先頭に cwd を付ける）、ACP 子プロセスの起動が
 * 何かを実行する前にすべて `chdir(2) ENOENT` で失敗する（#7139）。
 *
 * 意図的に保守的な実装 — 次のすべてを満たさない限り入力をそのまま返す:
 * - デーモンが POSIX 上のコンテナサンドボックス内で動いている（起動処理が `SANDBOX` 環境変数を設定する。
 *   macOS の `sandbox-exec` はパスを読み替えないので除外）、
 * - パスが Windows の絶対パスである（`<drive>:\…` または `<drive>:/…`）、
 * - 変換後の候補パスが実際に存在する（つまり、起動処理がワークスペースをマウントするのと同じ形で
 *   そのドライブが本当にマウントされている）。
 *
 * `opts` の差し替え口はテスト用で、本番の呼び出し元はデフォルト値を使う。
 *
 * 【注意: 実装との差異】この JSDoc は直下の `let sandboxMountExistsOverrideForTest` の前に置かれているため、
 * TypeScript 上はその変数のドキュメントとして扱われる。内容が説明しているのは少し下の
 * translateWindowsWorkspaceForPosixSandbox() である。
 */
// Test-only override for the mount-existence probe: the translated target
// (`/c/…`) sits at the filesystem root, which tests cannot create, and
// cross-package node:fs mocks don't reach this module's binding. Follows
// the `_reset*ForTest` convention.
// 日本語
// マウント存在確認（probe）をテストだけで差し替えるための口: 変換先（`/c/…`）はファイルシステムの
// ルート直下にありテストでは作れず、またパッケージをまたいだ node:fs のモックはこのモジュールが
// 束縛した関数まで届かない。`_reset*ForTest` という命名慣例に従う。
let sandboxMountExistsOverrideForTest: ((p: string) => boolean) | undefined;
export function _setSandboxMountExistsForTest(
  fn?: (p: string) => boolean,
): void {
  sandboxMountExistsOverrideForTest = fn;
}

// 【補足】引数 p = 変換対象のパス。opts は platform（OS 種別）、sandboxEnv（SANDBOX 環境変数の値）、
// exists（存在確認関数）を差し替えるテスト用オプション。戻り値は変換後のパス、または条件外なら p そのもの。
export function translateWindowsWorkspaceForPosixSandbox(
  p: string,
  opts: {
    platform?: NodeJS.Platform;
    sandboxEnv?: string | undefined;
    exists?: (candidate: string) => boolean;
  } = {},
): string {
  const platform = opts.platform ?? process.platform;
  // 【補足】`??` ではなく `in` で判定しているのは、テストが `sandboxEnv: undefined` を明示して
  // 「サンドボックス外」を表現できるようにするため（`??` だと undefined のとき process.env に落ちてしまう）。
  const sandboxEnv =
    'sandboxEnv' in opts ? opts.sandboxEnv : process.env['SANDBOX'];
  const exists = opts.exists ?? sandboxMountExistsOverrideForTest ?? existsSync;
  // 【補足】Windows 上で動いている／サンドボックス外／macOS の sandbox-exec のときは変換不要。
  if (platform === 'win32' || !sandboxEnv || sandboxEnv === 'sandbox-exec') {
    return p;
  }
  const match = WINDOWS_ABSOLUTE_PATH_RE.exec(p);
  if (!match) return p;
  // 【補足】例: `C:\work\proj` → `/c/work/proj`（ドライブ文字を小文字化し、`\` を `/` に置換）。
  const translated = `/${match[1]!.toLowerCase()}/${match[2]!.replace(/\\/g, '/')}`;
  // `..` segments would let the existence probe resolve outside the drive
  // mount (`C:\..\..\etc` -> existsSync('/c/../../etc') === true via /etc),
  // making the "translated candidate actually exists" contract a lie. Not a
  // privilege escalation (downstream workspace binding still rejects it),
  // but refuse to translate anything that escapes the drive prefix.
  // 日本語
  // `..` セグメントがあると、存在確認がドライブのマウント外に解決されうる
  // （`C:\..\..\etc` -> /etc 経由で existsSync('/c/../../etc') === true）ので、
  // 「変換後の候補が実際に存在する」という約束が嘘になる。権限昇格ではない（後段のワークスペース
  // バインド処理がやはり拒否する）が、ドライブ接頭辞の外へ出るものは変換しない。
  const resolvedTranslated = path.posix.resolve(translated);
  if (
    resolvedTranslated !== `/${match[1]!.toLowerCase()}` &&
    !resolvedTranslated.startsWith(`/${match[1]!.toLowerCase()}/`)
  ) {
    return p;
  }
  // 【補足】存在確認は正規化後のパスで行うが、返すのは正規化前の translated。存在しなければ変換せず元の p を返す。
  return exists(resolvedTranslated) ? translated : p;
}

/**
 * Canonicalize a workspace path so the boot-time bound path and every
 * request's `workspaceCwd` collapse to the same key. `path.resolve`
 * alone normalizes `..` and `.` segments and absolutizes, but on
 * case-insensitive filesystems (macOS APFS, Windows NTFS) `/Work/A`
 * and `/work/a` are the same directory yet `resolve` returns them
 * verbatim — without normalization the `boundWorkspace` check would
 * reject every request that spelled the path with different casing
 * and `sessionScope: 'single'` re-attach would silently degrade to
 * "one per spelling".
 *
 * `realpathSync.native` (when the path exists) walks symlinks and returns
 * the on-disk casing; this matches what `config.ts` / `settings.ts` /
 * `sandbox.ts` use for their own workspace resolution. When the path
 * doesn't exist (test fixtures, ahead-of-mkdir flows) we fall back to
 * the resolved-but-uncanonicalized form rather than throwing — the
 * downstream `spawn({cwd})` will fail with a useful ENOENT if the
 * workspace truly doesn't exist.
 *
 * NOTE: This is a **cross-module contract** — `config.ts`,
 * `settings.ts`, `sandbox.ts`, and the bridge layer all need to
 * canonicalize the same way for the bound-workspace check +
 * `sessionScope: 'single'` re-attach to work correctly across paths.
 * The contract: use `realpathSync.native` on the resolved absolute
 * path; fall back to `path.resolve` only when the path doesn't exist
 * yet.
 *
 * Lifted to `@qwen-code/acp-bridge` in #4175 PR 22b so the bridge
 * package owns the cross-module primitive directly.
 * `cli/src/serve/fs/paths.ts` re-exports for callers still pointing
 * at the original location.
 *
 * 日本語
 * ワークスペースパスを正規化（canonicalize）し、起動時にバインドしたパスと各リクエストの
 * `workspaceCwd` が同じキーに収束するようにする。`path.resolve` だけでも `..` や `.` を正規化して
 * 絶対パス化するが、大文字小文字を区別しないファイルシステム（macOS APFS、Windows NTFS）では
 * `/Work/A` と `/work/a` は同じディレクトリなのに `resolve` はそのまま返す — 正規化しないと
 * `boundWorkspace` チェックが綴りの大文字小文字が違うだけのリクエストをすべて拒否し、
 * `sessionScope: 'single'` の再アタッチが黙って「綴りごとに 1 つ」に劣化してしまう。
 *
 * `realpathSync.native`（パスが存在する場合）はシンボリックリンクをたどり、ディスク上の
 * 実際の大文字小文字を返す。これは `config.ts` / `settings.ts` / `sandbox.ts` が自身の
 * ワークスペース解決で使うものと一致する。パスが存在しない場合（テストのフィクスチャ、
 * mkdir 前のフロー）は例外を投げず、resolve 済みだが正規化されていない形にフォールバックする —
 * ワークスペースが本当に存在しなければ、後段の `spawn({cwd})` が有用な ENOENT で失敗する。
 *
 * 注意: これは**モジュール横断の契約**である — `config.ts`、`settings.ts`、`sandbox.ts`、
 * ブリッジ層のすべてが同じ方法で正規化しないと、バウンドワークスペースのチェックと
 * `sessionScope: 'single'` の再アタッチがパスをまたいで正しく動かない。
 * 契約: resolve 済みの絶対パスに `realpathSync.native` を使う。パスがまだ存在しない場合に限り
 * `path.resolve` にフォールバックする。
 *
 * #4175 PR 22b で `@qwen-code/acp-bridge` に移され、このモジュール横断の基本機能をブリッジパッケージが
 * 直接所有するようになった。`cli/src/serve/fs/paths.ts` は、まだ元の場所を参照している呼び出し元のために
 * 再エクスポートしている。
 *
 * 【注意: 実装との差異】この JSDoc は canonicalizeWorkspace() の説明だが、直後に
 * translateAndCheckAbsoluteWorkspacePath() の JSDoc と関数が挟まっているため、エディタのホバー等では
 * どの関数にも紐付かない（TypeScript は関数直前の JSDoc だけを採用する）。
 */
/**
 * Single enforcement point for the workspace-ingestion ordering (#7139):
 * the sandbox translation MUST run before the absolute-path check, because
 * `path.isAbsolute('C:\\…')` is false on POSIX and would reject the
 * host-shaped input before `canonicalizeWorkspace`'s own translation could
 * ever see it. Every ingestion site calls this instead of hand-rolling the
 * translate-then-isAbsolute pair, so a future sixth endpoint cannot forget
 * the ordering.
 *
 * Returns the translated path, or null when it is not absolute — callers
 * keep their own error surface (HTTP 400, AcpParamError, boot Error).
 *
 * 日本語
 * ワークスペース取り込み時の処理順序（#7139）を強制する唯一の場所: サンドボックス用の変換は
 * 絶対パスチェックより**前に**実行しなければならない。POSIX では `path.isAbsolute('C:\\…')` が false なので、
 * `canonicalizeWorkspace` 自身の変換に届く前にホスト形式の入力が拒否されてしまうからである。
 * すべての取り込み箇所は、変換→isAbsolute の組を自前で書く代わりにこれを呼ぶので、
 * 将来 6 つ目のエンドポイントが増えても順序を忘れることはない。
 *
 * 変換後のパスを返す。絶対パスでなければ null を返す — 呼び出し元はそれぞれのエラー形式
 * （HTTP 400、AcpParamError、起動時の Error）を維持する。
 * 【補足】呼び出し元: packages/cli/src/serve/server/request-helpers.ts（HTTP の cwd 検証）、
 * packages/cli/src/serve/run-qwen-serve.ts（起動時の --workspace 解決）など。
 */
export function translateAndCheckAbsoluteWorkspacePath(
  raw: string,
): string | null {
  const translated = translateWindowsWorkspaceForPosixSandbox(raw);
  return path.isAbsolute(translated) ? translated : null;
}

export function canonicalizeWorkspace(p: string): string {
  // #7139: inside a Linux container sandbox, host-shaped Windows workspace
  // paths must be mapped to their bind-mount location BEFORE resolution —
  // `path.resolve('C:\\x')` on POSIX treats the whole string as relative
  // and prepends the cwd.
  // 日本語
  // #7139: Linux コンテナのサンドボックス内では、ホスト形式の Windows ワークスペースパスを
  // resolve の**前に**バインドマウント先へ対応付ける必要がある — POSIX の `path.resolve('C:\\x')` は
  // 文字列全体を相対パスとみなして cwd を前に付けてしまう。
  const resolved = path.resolve(translateWindowsWorkspaceForPosixSandbox(p));
  try {
    // FIXME(stage-2): switch to `fs.promises.realpath` once the
    // bridge call sites become async-friendly. This sync syscall
    // runs on the hot `spawnOrAttach` path and blocks the event
    // loop for one filesystem stat per call. Single-user loopback
    // (Stage 1's design target) doesn't notice; high-concurrency
    // deployments will. Stage 2 in-process refactor removes the
    // entire bridge-side path resolution anyway, but if Stage 2
    // ever lands without that change, switch to the async version.
    // 日本語
    // FIXME(stage-2): ブリッジの呼び出し箇所が非同期に対応したら `fs.promises.realpath` に切り替える。
    // この同期システムコールは頻繁に通る `spawnOrAttach` の経路で実行され、呼び出しごとに
    // ファイルシステムの stat 1 回分イベントループをブロックする。単一ユーザーのループバック
    // （Stage 1 の設計対象）では気にならないが、高並行のデプロイでは効いてくる。Stage 2 の
    // インプロセス化リファクタでブリッジ側のパス解決自体がなくなる予定だが、その変更なしに
    // Stage 2 が入るなら非同期版に切り替えること。
    return realpathSync.native(resolved);
  } catch (err) {
    // Only fall back to path.resolve for ENOENT (path doesn't exist
    // yet). Other filesystem errors (EACCES, EIO, ELOOP) should
    // propagate — swallowing them would hide transient I/O failures
    // behind misleading workspace_mismatch rejections.
    // 日本語
    // path.resolve へのフォールバックは ENOENT（パスがまだ存在しない）の場合だけ。その他の
    // ファイルシステムエラー（EACCES、EIO、ELOOP）はそのまま伝播させる — 握りつぶすと、一時的な
    // I/O 障害が紛らわしい workspace_mismatch 拒否の陰に隠れてしまう。
    if (
      err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === 'ENOENT'
    ) {
      return resolved;
    }
    throw err;
  }
}

// 【補足】複数パスをそれぞれ canonicalizeWorkspace() で正規化し、正規化後に重複するもの
// （例: 大文字小文字違いやシンボリックリンク経由の同一ディレクトリ）を最初の出現だけ残して除く。順序は保持する。
export function canonicalizeWorkspaces(paths: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const canonical = canonicalizeWorkspace(p);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

/**
 * PATH_MAX on Linux is 4096; macOS / BSD is 1024. We use the Linux
 * value as a generous ceiling — anything bigger is either a
 * malformed client request (memory amplification attack against the
 * 400 / stderr / error-message echo paths) or a synthetic test
 * input. The HTTP route's POST /session pre-check rejects bodies past
 * this; `WorkspaceMismatchError` truncates for any caller that
 * skips the pre-check.
 *
 * 日本語
 * PATH_MAX は Linux で 4096、macOS / BSD で 1024。Linux の値を余裕のある上限として使う —
 * それより長いものは、不正なクライアントリクエスト（400 応答 / stderr / エラーメッセージへの
 * エコー経路を狙ったメモリ増幅攻撃）か、人工的なテスト入力のどちらかである。HTTP ルートの
 * POST /session 事前チェックはこれを超える本文を拒否し、事前チェックを経ない呼び出し元に対しては
 * `WorkspaceMismatchError` が切り詰めて表示する。
 * 【補足】参照元: packages/cli/src/serve/server/request-helpers.ts、
 * packages/cli/src/serve/workspace-registration-store.ts。
 */
export const MAX_WORKSPACE_PATH_LENGTH = 4096;
