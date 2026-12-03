/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Optional knobs for {@link SessionManager} read operations — where to read
 * from, how deep to project, and how sessions are presented in the result.
 *
 * One type parameterizes all four load methods: `list`, `loadLatest`,
 * `loadById`, `loadByIndex` share the same read-policy dimensions.
 *
 * 日本語
 * SessionManager の読み取り操作に渡す任意の調整項目 — どこから読むか、どこまで深く射影するか、
 * 結果のセッションをどう表示用に整えるか。
 *
 * 1 つの型で 4 つの読み込みメソッドすべてを設定する: `list`, `loadLatest`, `loadById`, `loadByIndex`
 * は同じ読み取りポリシーの軸を共有する。
 *
 * 【補足】このファイルの役割: SessionManager の list・listAll・load 系・info に共通のオプション型と、
 * listAll 用のフィルター関数型 SessionFilter を定義する。
 * 用語: bucket（バケット）= ~/.qwen/projects/<サニタイズ済みプロジェクトパス> のような、
 * 1 プロジェクト分の <sessionId>.jsonl を格納するディレクトリ。
 */

/**
 * Filter predicate used by {@link SessionManager.listAll} to decide which
 * project buckets to enter and which session files to read.
 *
 * `entryPath` is the absolute filesystem path of the entry being considered:
 * the bucket directory path when `sessionId` is omitted, and the full path to
 * the `sessionId.jsonl` file when `sessionId` is present. It is NOT the exact
 * `projectDir` stored inside the transcript metadata.
 *
 * 日本語
 * SessionManager.listAll が「どのプロジェクトバケットに入るか」「どのセッションファイルを読むか」を
 * 決めるのに使うフィルター述語。
 *
 * `entryPath` は判定対象のエントリーの絶対パス: `sessionId` が無いときはバケットディレクトリのパス、
 * `sessionId` があるときは `sessionId.jsonl` ファイルのフルパス。トランスクリプトのメタデータ内に
 * 保存された `projectDir` そのものではない点に注意。
 * 【補足】TypeScript では関数の型を `(引数) => 戻り値` で直接書ける（Java の Predicate<T> に相当）。
 */
export type SessionFilter = (options: {
  /** Omitting `sessionId` means the callback is deciding bucket entry. （`sessionId` が省略されている＝バケットに入るかどうかの判定中） */
  readonly sessionId?: string;
  readonly entryPath: string;
}) => boolean;

/** Options controlling how sessions are read and projected. （セッションの読み込み方・射影の仕方を制御するオプション） */
export interface SessionLoadOptions {
  /**
   * Overrides the physical bucket directory to read. By default the bucket
   * is derived by sanitizing `projectDir` under the config home; this
   * bypasses that forward derivation.
   *
   * Reverse-addressing callers only (worktree discovery, all-projects
   * browser): they start from a bucket directory enumerated on disk and
   * merely guess `projectDir` from the transcripts' recorded cwd. That
   * guess can legitimately disagree with the bucket physically holding
   * the files (enter-worktree relocation moves a file across buckets but
   * never rewrites its historical entries; fork copies keep the original
   * chain). For such callers `projectDir` is an annotation value while
   * this option is the read address.
   *
   * Omit it in every forward-addressing call: the bucket then follows
   * from `projectDir`.
   *
   * 日本語
   * 読み込む物理的なバケットディレクトリを上書きする。既定では、設定ホーム配下で `projectDir` を
   * サニタイズしてバケットを導出するが、このオプションはその「正方向の導出」をバイパスする。
   *
   * 使うのは「逆方向に辿る」呼び出し側だけ（worktree の探索、全プロジェクト一覧ブラウザ）。
   * これらはディスク上で列挙したバケットディレクトリから出発し、トランスクリプトに記録された cwd から
   * `projectDir` を推測しているに過ぎない。この推測は、実際にファイルを保持しているバケットと
   * 食い違うことが正当にあり得る（worktree へ入る際の移動はファイルをバケット間で移すが過去の
   * エントリーは書き換えない。フォークのコピーも元のチェーンを保持する）。こうした呼び出し側にとって
   * `projectDir` は注記用の値で、読み込み先のアドレスはこのオプションのほうになる。
   *
   * 正方向の呼び出しでは必ず省略すること。そうすればバケットは `projectDir` から決まる。
   */
  readonly bucketDir?: string;
  /**
   * Marks the given session as current
   * (`Session.isCurrentSession()`), e.g. for highlighting in pickers or
   * annotating the resumed session.
   *
   * 日本語
   * 指定セッションを「現在のセッション」としてマークする（`Session.isCurrentSession()` が true になる）。
   * 例: 選択画面でのハイライトや、再開したセッションへの注記に使う。
   */
  readonly currentSessionId?: string;
  /**
   * Projects searchable text for every session
   * (`Session.getSearchableMessages()` / `getFullContent()`). Off by
   * default: the projection holds the full conversation text in memory
   * per session.
   *
   * 日本語
   * 全セッションについて検索用テキストを射影する（`Session.getSearchableMessages()` /
   * `getFullContent()`）。既定はオフ。オンにするとセッションごとに会話全文をメモリに保持するため。
   */
  readonly includeFullContent?: boolean;
  /**
   * Sessions that must be treated as nonexistent for this read — a
   * session whose writer is currently open (e.g. mid-fork) may be in an
   * intermediate state. `list` skips them; `loadById` throws
   * SESSION_NOT_FOUND for them.
   *
   * 日本語
   * 今回の読み込みでは「存在しない」ものとして扱うセッション。ライターが開いている最中のセッション
   * （例: フォーク途中）は中間状態かもしれないため。`list` はこれらを飛ばし、`loadById` は
   * SESSION_NOT_FOUND を投げる。
   */
  readonly excludeSessionIds?: readonly string[];
  /**
   * Optional filter for {@link SessionManager.listAll}. When provided it is
   * invoked twice:
   * 1. Once per project bucket with `sessionId` omitted, to decide whether to
   *    enter the bucket.
   * 2. Once per session file with both `sessionId` and `entryPath` populated,
   *    to decide whether to read that `sessionId.jsonl`.
   *
   * `entryPath` is the absolute filesystem path of the bucket directory (step
   * 1) or the `sessionId.jsonl` file (step 2).
   *
   * 日本語
   * SessionManager.listAll 用の任意フィルター。指定すると 2 段階で呼ばれる:
   * 1. プロジェクトバケットごとに 1 回、`sessionId` 無しで呼ばれ、そのバケットに入るかを決める。
   * 2. セッションファイルごとに 1 回、`sessionId` と `entryPath` の両方付きで呼ばれ、
   *    その `sessionId.jsonl` を読むかを決める。
   *
   * `entryPath` はバケットディレクトリ（手順 1）または `sessionId.jsonl` ファイル（手順 2）の絶対パス。
   * 【補足】手順 1 で false を返せばバケット内のファイルを一切開かずに済むので、大量プロジェクトでも速い。
   */
  readonly filter?: SessionFilter;
}
