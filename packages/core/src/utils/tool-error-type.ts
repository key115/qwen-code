/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A type-safe enum for tool-related errors.
 *
 * 日本語
 * ツール関連エラーを表す型安全な列挙型（enum）。
 *
 * 【補足】このファイルの役割: 各ツール（read_file, edit, shell, web_fetch など）が失敗時に返す
 * ToolResult.error.type の値を一元定義する。値は文字列なので、テレメトリやログ、ダッシュボードの
 * キーとしてそのまま記録される（値を変えると既存の集計が壊れるため、名前と値は互換性上重要）。
 * TypeScript の文字列 enum は Java の enum に近いが、各メンバーが文字列値を持つ点が異なる。
 * packages/core/src/tools/ 配下の各ツールや core/coreToolScheduler.ts など 50 ファイル近くから参照される。
 */
export enum ToolErrorType {
  // General Errors
  // 一般的なエラー
  INVALID_TOOL_PARAMS = 'invalid_tool_params',
  UNKNOWN = 'unknown',
  UNHANDLED_EXCEPTION = 'unhandled_exception',
  TOOL_NOT_REGISTERED = 'tool_not_registered',
  EXECUTION_FAILED = 'execution_failed',
  // A tool call exceeded the per-tool execution timeout and was aborted.
  // ツール呼び出しがツールごとの実行タイムアウトを超え、中断された。
  EXECUTION_TIMEOUT = 'execution_timeout',
  // Try to execute a tool that is excluded due to the approval mode
  // 承認モード（approval mode）により除外されているツールを実行しようとした
  EXECUTION_DENIED = 'execution_denied',

  // File System Errors
  // ファイルシステムのエラー
  FILE_NOT_FOUND = 'file_not_found',
  FILE_WRITE_FAILURE = 'file_write_failure',
  READ_CONTENT_FAILURE = 'read_content_failure',
  ATTEMPT_TO_CREATE_EXISTING_FILE = 'attempt_to_create_existing_file',
  FILE_TOO_LARGE = 'file_too_large',
  PERMISSION_DENIED = 'permission_denied',
  NO_SPACE_LEFT = 'no_space_left',
  TARGET_IS_DIRECTORY = 'target_is_directory',
  PATH_NOT_IN_WORKSPACE = 'path_not_in_workspace',
  SEARCH_PATH_NOT_FOUND = 'search_path_not_found',
  SEARCH_PATH_NOT_A_DIRECTORY = 'search_path_not_a_directory',

  // Edit-specific Errors
  // Edit ツール固有のエラー
  EDIT_PREPARATION_FAILURE = 'edit_preparation_failure',
  EDIT_NO_OCCURRENCE_FOUND = 'edit_no_occurrence_found',
  EDIT_EXPECTED_OCCURRENCE_MISMATCH = 'edit_expected_occurrence_mismatch',
  EDIT_NO_CHANGE = 'edit_no_change',
  EDIT_NO_CHANGE_LLM_JUDGEMENT = 'edit_no_change_llm_judgement',
  // Returned when Edit / WriteFile is asked to mutate a file in a
  // state the session-scoped FileReadCache cannot vouch for. Three
  // cases share this code:
  //
  //   1. The file has not been read this session via ReadFile (the
  //      original "model never saw the bytes" case).
  //   2. The file was read only as a partial / ranged / truncated
  //      view, so the model has not seen the full text content the
  //      mutation could touch.
  //   3. The file is a structural dead end that no amount of
  //      re-reading can change: non-text payloads (binary / image /
  //      audio / video / PDF / notebook). read_file returns these as
  //      structured values that Edit / WriteFile cannot mutate safely;
  //      the rejection message tells the model to use a different tool
  //      (shell with a binary-aware writer).
  //
  // Despite the `EDIT_` prefix this code is shared between EditTool
  // and WriteFileTool: the boundary it guards is "the model is about
  // to mutate bytes it has not legitimately seen", which both tools
  // can hit. The prefix is kept for backwards-compatibility with
  // logs/dashboards already keyed on it; consumers that need to
  // distinguish edit-vs-write should look at the originating tool
  // name in the surrounding ToolCallEvent rather than the error
  // code itself.
  //
  // Note for operators routing alerts: a single `edit_requires_prior_read`
  // signal can mean any of the three cases above. If per-cause monitoring
  // becomes important, splitting this into separate codes (e.g.
  // `EDIT_NO_PRIOR_READ`, `EDIT_PARTIAL_PRIOR_READ`,
  // `EDIT_TARGET_NOT_TEXT_EDITABLE`) is a follow-up; for now the
  // originating tool name and the message text already disambiguate.
  //
  // 日本語
  // Edit / WriteFile が、セッション単位の FileReadCache が保証できない状態のファイルを変更しようと
  // したときに返す。次の 3 つのケースがこのコードを共有する:
  //
  //   1. このセッションで ReadFile によりファイルが読まれていない（元々の
  //      「モデルが中身を一度も見ていない」ケース）。
  //   2. ファイルが部分的/範囲指定/切り詰めた表示でしか読まれておらず、変更が及び得る
  //      テキスト全体をモデルが見ていない。
  //   3. ファイルが、何度読み直しても変わらない構造的な行き止まりである: テキスト以外の内容
  //      （バイナリ / 画像 / 音声 / 動画 / PDF / ノートブック）。read_file はこれらを Edit / WriteFile が
  //      安全に変更できない構造化された値として返す。拒否メッセージは、別のツール（バイナリを扱える
  //      書き込み手段を使ったシェル）を使うようモデルに伝える。
  //
  // `EDIT_` という接頭辞だが、このコードは EditTool と WriteFileTool で共有されている。これが守る境界は
  // 「モデルが正当に見ていないバイトを変更しようとしている」であり、両ツールとも該当し得る。接頭辞は
  // 既にこれをキーにしているログ/ダッシュボードとの後方互換性のために残している。edit と write を
  // 区別したい利用側は、エラーコード自体ではなく周辺の ToolCallEvent にある発生元のツール名を見ること。
  //
  // アラートを振り分ける運用者への注記: `edit_requires_prior_read` という 1 つのシグナルは、上記 3 ケースの
  // いずれも意味し得る。原因ごとの監視が重要になれば、別々のコード（例: `EDIT_NO_PRIOR_READ`、
  // `EDIT_PARTIAL_PRIOR_READ`、`EDIT_TARGET_NOT_TEXT_EDITABLE`）に分割するのが今後の対応である。
  // 現時点では、発生元のツール名とメッセージ本文で既に区別できる。
  //
  // 【補足】「読んでいないファイルを LLM が推測で書き換える」事故を防ぐための安全装置。
  EDIT_REQUIRES_PRIOR_READ = 'edit_requires_prior_read',
  // Returned when Edit / WriteFile is asked to mutate a file the model
  // *has* read this session, but the on-disk bytes have changed since
  // (mtime or size differs from the recorded fingerprint). The model
  // is expected to re-read with ReadFile to refresh its mental model
  // before retrying the edit.
  //
  // 日本語
  // Edit / WriteFile が、このセッションでモデルが「読んだことのある」ファイルを変更しようとしたが、
  // その後ディスク上の内容が変わっている（記録した指紋と mtime またはサイズが異なる）場合に返す。
  // モデルは編集を再試行する前に ReadFile で読み直し、把握している内容を更新することが期待される。
  FILE_CHANGED_SINCE_READ = 'file_changed_since_read',
  // Returned when Edit / WriteFile cannot determine whether the model
  // has read a file because `fs.stat` itself failed for a reason
  // other than ENOENT (typically EACCES, EBUSY, or an NFS hiccup).
  // Distinct from EDIT_REQUIRES_PRIOR_READ ("definitely not read")
  // because the model may have legitimately read the file — we just
  // cannot verify. Operators monitoring on error codes can route this
  // separately.
  //
  // 日本語
  // `fs.stat` 自体が ENOENT 以外の理由（典型的には EACCES、EBUSY、NFS の一時的な不調）で失敗したため、
  // モデルがファイルを読んだかどうかを Edit / WriteFile が判断できないときに返す。
  // EDIT_REQUIRES_PRIOR_READ（「確実に読んでいない」）とは区別している。モデルは正当に読んでいる
  // 可能性があり、単に検証できないだけだからである。エラーコードで監視している運用者は、これを別に振り分けられる。
  PRIOR_READ_VERIFICATION_FAILED = 'prior_read_verification_failed',
  // Returned when a path resolves but is not a regular file (FIFO / socket /
  // character or block device). Re-reading cannot make these editable, so this
  // is distinct from EDIT_REQUIRES_PRIOR_READ to avoid read/edit retry loops.
  //
  // 日本語
  // パスは解決できるが通常ファイルではない（FIFO / ソケット / キャラクタデバイス・ブロックデバイス）場合に返す。
  // 読み直しても編集可能にはならないので、読み込み/編集の再試行ループを避けるため EDIT_REQUIRES_PRIOR_READ と区別している。
  TARGET_NOT_REGULAR_FILE = 'target_not_regular_file',

  // Notebook-specific Errors
  // ノートブック（Jupyter .ipynb）固有のエラー
  NOTEBOOK_EDIT_FAILURE = 'notebook_edit_failure',
  NOTEBOOK_INVALID_JSON = 'notebook_invalid_json',
  NOTEBOOK_CELL_NOT_FOUND = 'notebook_cell_not_found',

  // Glob-specific Errors
  // Glob ツール固有のエラー
  GLOB_EXECUTION_ERROR = 'glob_execution_error',

  // Grep-specific Errors
  // Grep ツール固有のエラー
  GREP_EXECUTION_ERROR = 'grep_execution_error',

  // Ls-specific Errors
  // Ls ツール固有のエラー
  LS_EXECUTION_ERROR = 'ls_execution_error',
  PATH_IS_NOT_A_DIRECTORY = 'path_is_not_a_directory',

  // MCP-specific Errors
  // MCP ツール固有のエラー
  MCP_TOOL_ERROR = 'mcp_tool_error',

  // Memory-specific Errors
  // メモリツール固有のエラー
  MEMORY_TOOL_EXECUTION_ERROR = 'memory_tool_execution_error',

  // Shell errors
  // シェルのエラー
  SHELL_EXECUTE_ERROR = 'shell_execute_error',

  // DiscoveredTool-specific Errors
  // 探索で発見されたツール（DiscoveredTool）固有のエラー
  DISCOVERED_TOOL_EXECUTION_ERROR = 'discovered_tool_execution_error',

  // WebFetch-specific Errors
  // WebFetch ツール固有のエラー
  WEB_FETCH_NO_URL_IN_PROMPT = 'web_fetch_no_url_in_prompt',
  WEB_FETCH_FALLBACK_FAILED = 'web_fetch_fallback_failed',
  WEB_FETCH_PROCESSING_ERROR = 'web_fetch_processing_error',

  // WebSearch-specific Errors
  // WebSearch ツール固有のエラー
  WEB_SEARCH_RATE_LIMITED = 'web_search_rate_limited',
  WEB_SEARCH_BACKEND_FAILED = 'web_search_backend_failed',
  WEB_SEARCH_NO_RESULTS = 'web_search_no_results',
  WEB_SEARCH_NO_SEARCH_PERFORMED = 'web_search_no_search_performed',

  // Truncation Errors
  // 出力の切り詰めに関するエラー
  OUTPUT_TRUNCATED = 'output_truncated',

  // TaskStop-specific Errors
  // TaskStop ツール固有のエラー
  TASK_STOP_NOT_FOUND = 'task_stop_not_found',
  TASK_STOP_NOT_RUNNING = 'task_stop_not_running',
  TASK_STOP_NOT_CANCELLABLE = 'task_stop_not_cancellable',
  TASK_STOP_INTERNAL_ERROR = 'task_stop_internal_error',

  // SendMessage-specific Errors
  // SendMessage ツール固有のエラー
  SEND_MESSAGE_NOT_FOUND = 'send_message_not_found',
  SEND_MESSAGE_NOT_RUNNING = 'send_message_not_running',
}
