/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH ワークスペースモードで、ツール実行をローカルではなく
// リモートホスト上で行う実行環境（ExecutionEnvironment 実装）を提供する。
// packages/cli/src/config/config.ts で SSH ワークスペースが指定されたときに生成され
// configParams.executionEnvironment に設定される。ツール側からは
// packages/core/src/tools/execution-tool.ts / packages/core/src/services/execution-worker.ts を経由して
// prepare → permission → confirmation → confirm → execute → release の順に呼ばれる。
// 実際のリモート操作は packages/core/src/services/ssh-workspace.ts の SshWorkspaceClient が行い、
// リモート側では ssh-workspace-script.ts の Python スクリプトが動く。
// 主な設計: 呼び出し ID ごとの保留状態（invocations）、読み取り済みハッシュ（readHashes）による
// 「読んでから書く」制約、ワークスペース外パスの拒否、出力サイズの上限。

import path from 'node:path';
import {
  buildShellExecWarnings,
  getCommandRoots,
  splitCommands,
} from '../utils/shell-utils.js';
import { extractCommandRules } from '../utils/shellAstParser.js';
import { detectLineEnding } from './fileSystemService.js';
import type { PermissionDecision } from '../permissions/types.js';
import { createPatchSmart } from '../tools/diffOptions.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  ToolConfirmationOutcome,
  type ToolConfirmationPayload,
  type ToolResult,
  type ToolResultDisplay,
} from '../tools/tools.js';
import type {
  ExecutionConfirmation,
  ExecutionEnvironment,
  ExecutionPreparation,
  PreparedExecution,
} from './execution-environment.js';
import {
  SshWorkspaceClient,
  SshWorkspaceError,
  type SshWorkspace,
} from './ssh-workspace.js';

// 【補足】SSH ワークスペースで利用できるツール名の集合。これ以外（MCP やエージェント等）は
// prepare() で「SSH ワークスペースでは利用不可」として拒否される。
// `ReadonlySet` は追加・削除メソッドを型レベルで持たない読み取り専用ビュー（Java の unmodifiableSet に近い）。
export const SSH_EXECUTION_TOOL_NAMES: ReadonlySet<string> = new Set([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.GLOB,
  ToolNames.GREP,
  ToolNames.LS,
  ToolNames.SHELL,
]);

// 【補足】ツール出力の既定文字数上限（設定 outputThreshold が無い場合に使う）。
const MAX_OUTPUT_CHARS = 16_000;

// 【補足】リモートの 'read' 操作の応答。hash は "sha256:..." 形式で、書き込み時の競合検知に使う。
interface RemoteRead {
  content: string;
  hash: string;
  sizeBytes: number;
}

// 【補足】書き込み系ツール（write_file / edit）の変更案。current は現在の内容（新規ファイルなら null）、
// proposed は書き込む予定の内容、hash は読み取り時点の内容ハッシュ（replace 時の expectedHash になる）。
interface Change {
  current: string | null;
  proposed: string;
  hash?: string;
}

// 【補足】prepare() から execute()/release() までの間、呼び出し ID ごとに保持する状態。
// executing は実行中フラグで、実行中の二重実行や release による削除を防ぐ。
interface PendingExecution {
  toolName: string;
  params: Record<string, unknown>;
  change?: Change;
  executing: boolean;
}

// 【補足】params[key] が文字列であることを検査して返す（違えば例外）。
// `Record<string, unknown>` は「任意のキーで値の型が不明なオブジェクト」で、使う前に型を確かめる必要がある。
function stringParam(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') throw new Error(`${key} must be a string.`);
  return value;
}

function isWrite(toolName: string): boolean {
  return toolName === ToolNames.WRITE_FILE || toolName === ToolNames.EDIT;
}

// 【補足】既存ファイルの書式を新しい内容に引き継ぐ。改行コードを一旦 LF に揃え、既存が CRLF なら CRLF に戻し、
// 既存が BOM（U+FEFF）付きなら BOM を付ける。LLM が LF で生成しても元ファイルの改行・BOM が壊れないようにする。
function preserveFileFormat(current: string | null, content: string): string {
  if (current === null) return content;
  let formatted = content.replace(/\r\n/g, '\n');
  if (detectLineEnding(current) === 'crlf')
    formatted = formatted.replace(/\n/g, '\r\n');
  if (current.startsWith('\uFEFF') && !formatted.startsWith('\uFEFF'))
    formatted = `\uFEFF${formatted}`;
  return formatted;
}

// 【補足】SSH ワークスペース用の ExecutionEnvironment 実装。フィールドの役割:
//   - client: リモートで Python スクリプトを起動して操作する SshWorkspaceClient。
//   - invocations: prepare 済みで未完了の呼び出し（ID → PendingExecution）。最大 256 件。
//   - readHashes: read_file で読んだファイルのパス → 内容ハッシュ。write/edit 前に
//     「最新内容を読んでいるか」を確かめるために使う（読んでいない・変わっていれば拒否）。
//   - shutdown: dispose() で abort される AbortController。各操作のシグナルに合成され、破棄後の操作を止める。
// コンストラクタ引数 `private readonly workspace` のように書くと、引数宣言と同時にフィールドが定義される
// （TypeScript のパラメータプロパティ。Java でコンストラクタ内に this.x = x を書くのと同等）。
export class SshExecutionEnvironment implements ExecutionEnvironment {
  readonly toolNames = SSH_EXECUTION_TOOL_NAMES;
  private readonly client: SshWorkspaceClient;
  private readonly shellDefaultTimeoutMs: number;
  private readonly invocations = new Map<string, PendingExecution>();
  private readonly readHashes = new Map<string, string>();
  private readonly shutdown = new AbortController();

  constructor(
    private readonly workspace: SshWorkspace,
    private readonly localWorkspace: string,
    private readonly settings: {
      outputThreshold?: number;
      shellDefaultTimeoutMs?: number;
      customIgnoreFiles?: readonly string[];
    } = {},
  ) {
    this.client = new SshWorkspaceClient(workspace, settings.customIgnoreFiles);
    // 【補足】シェルの既定タイムアウトは 0〜2^31-1 ミリ秒（setTimeout の上限）の整数のみ採用し、
    // それ以外（未指定や不正値）は 120 秒にする。
    const timeout = settings.shellDefaultTimeoutMs;
    this.shellDefaultTimeoutMs =
      timeout !== undefined &&
      Number.isInteger(timeout) &&
      timeout >= 0 &&
      timeout <= 2_147_483_647
        ? timeout
        : 120_000;
  }

  // 【補足】出力が上限を超えたら先頭半分と末尾半分だけを残し、間に切り詰めた旨の案内を挟む。
  // 上限が 0 以下なら切り詰めない。
  private bounded(text: string): string {
    const limit = this.settings.outputThreshold ?? MAX_OUTPUT_CHARS;
    if (limit <= 0 || text.length <= limit) return text;
    const head = Math.ceil(limit / 2);
    const tail = Math.floor(limit / 2);
    return `${text.slice(0, head)}\n[SSH output truncated; use offset/limit for reads or narrow the request.]\n${tail ? text.slice(-tail) : ''}`;
  }

  private result(text: string): ToolResult {
    const output = this.bounded(text);
    return {
      llmContent: output,
      returnDisplay: output,
      outputBudgetApplied: true,
      // `bounded` may have cut this body under the environment's own
      // threshold; the pre-cut size is gone, so declare it unknown rather
      // than let the scheduler measure the cut body as the raw size
      // (#13652 R5-1). The cut itself is still known (#14742).
      // `bounded` はこの環境自身の閾値で本文を切り詰めている可能性がある。切り詰め前のサイズは
      // もう分からないので、スケジューラが切り詰め後の本文を生のサイズとして測らないよう「不明」と
      // 宣言する（#13652 R5-1）。切り詰めが行われたこと自体は分かっている（#14742）。
      // 【補足】`...(条件 ? {} : {...})` はスプレッド構文で、条件に応じてプロパティを追加するイディオム。
      // outputBudgetApplied: true は「この結果には既に出力サイズ制限を適用済み」とスケジューラへ伝える。
      ...(output === text
        ? {}
        : { rawOutputSize: null, truncatedByProducer: true }),
      persistedOutputFiles: [],
      resultFilePaths: [],
    };
  }

  // 【補足】呼び出し側の中断シグナル（AbortSignal）と、この環境の破棄シグナルを AbortSignal.any で合成する。
  // どちらかが中断済みなら即座に例外を投げる（throwIfAborted）。
  private signal(signal: AbortSignal): AbortSignal {
    const combined = AbortSignal.any([signal, this.shutdown.signal]);
    combined.throwIfAborted();
    return combined;
  }

  // 【補足】ツール引数のパスをリモートの絶対パス（POSIX 形式）に変換する。
  //   1. ローカルの作業ディレクトリ（localWorkspace）配下の絶対パスなら、そこからの相対パスに直す
  //      （LLM がローカルの cwd を基準に絶対パスを指定してくる場合への対応）。
  //   2. リモートのワークスペースディレクトリを基準に解決する。
  //   3. 解決結果がワークスペース外（.. で始まる）なら例外。
  // 最終的な安全性検査（シンボリックリンク等）はリモートの Python スクリプト側でも行われる。
  private remotePath(value: string): string {
    if (value.includes('\0')) throw new Error('Invalid SSH workspace path.');
    const anchor = path.resolve(this.localWorkspace);
    if (path.isAbsolute(value)) {
      const relative = path.relative(anchor, value);
      if (
        relative === '' ||
        (!path.isAbsolute(relative) &&
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`))
      ) {
        value = relative.split(path.sep).join('/');
      }
    }
    const resolved = path.posix.resolve(this.workspace.directory, value);
    const relative = path.posix.relative(this.workspace.directory, resolved);
    if (relative === '..' || relative.startsWith('../')) {
      throw new Error('Path is outside the SSH workspace.');
    }
    return resolved;
  }

  // 【補足】保留中の呼び出しを ID で取り出す。破棄済み・未知の ID・実行中なら例外。
  private pending(id: string): PendingExecution {
    this.shutdown.signal.throwIfAborted();
    const pending = this.invocations.get(id);
    if (!pending) throw new Error(`Unknown SSH tool invocation: ${id}`);
    if (pending.executing) throw new Error('SSH tool is already executing.');
    return pending;
  }

  // 【補足】ツール呼び出しの準備段階。処理の流れ:
  //   1. SSH 対応ツールか、重複 ID でないか、保留数が上限（256）未満かを検査する。
  //   2. params を structuredClone（ディープコピー）し、パス引数（shell は directory、read/write/edit は
  //      file_path、その他は path）をリモート絶対パスに変換する。
  //   3. ツールごとの非対応オプション（バックグラウンド実行、PDF ページ指定、LS の独自フィルタ等）を拒否する。
  //   4. 書き込み系ならリモートの現在内容を読んで変更案（Change）を作る。ユーザーが確認画面で内容を
  //      修正した場合（request.modification）は、その修正を変更案に反映する。
  //   5. 確認画面に出す説明（description）と対象パス（locations）を返す。
  // 途中で例外が出た場合は invocations から登録を取り消す。
  async prepare(
    request: ExecutionPreparation,
    signal: AbortSignal,
  ): Promise<PreparedExecution> {
    signal = this.signal(signal);
    if (!this.toolNames.has(request.toolName)) {
      throw new Error(
        `Tool is unavailable for SSH workspaces: ${request.toolName}`,
      );
    }
    if (this.invocations.has(request.id))
      throw new Error('Duplicate SSH invocation.');
    if (this.invocations.size >= 256)
      throw new Error('Too many pending SSH tools.');
    const params = structuredClone(request.params);
    const field =
      request.toolName === ToolNames.SHELL
        ? 'directory'
        : isWrite(request.toolName) || request.toolName === ToolNames.READ_FILE
          ? 'file_path'
          : 'path';
    params[field] = this.remotePath(
      params[field] === undefined ? '' : stringParam(params, field),
    );
    if (request.toolName === ToolNames.SHELL) {
      stringParam(params, 'command');
      if (params['is_background'])
        throw new Error('Background SSH commands are unavailable.');
      this.nonNegativeInteger(params, 'timeout');
      if (params['timeout'] === 0)
        throw new Error('SSH commands require a positive timeout.');
    }
    if (request.toolName === ToolNames.READ_FILE) {
      if (params['pages'] !== undefined)
        throw new Error(
          'SSH read_file supports UTF-8 text, not PDF page extraction.',
        );
      this.nonNegativeInteger(params, 'offset');
      this.nonNegativeInteger(params, 'limit');
    }
    if (request.toolName === ToolNames.GREP)
      this.nonNegativeInteger(params, 'limit');
    if (request.toolName === ToolNames.LS) {
      if (
        params['ignore'] !== undefined ||
        params['file_filtering_options'] !== undefined
      ) {
        throw new Error(
          'Custom directory filtering is unavailable for SSH workspaces.',
        );
      }
    }
    if (params['record_as_artifact'] === true)
      throw new Error('SSH artifact registration is unavailable.');
    const pending: PendingExecution = {
      toolName: request.toolName,
      params,
      executing: false,
    };
    this.invocations.set(request.id, pending);
    try {
      if (isWrite(request.toolName)) {
        pending.change = await this.prepareChange(
          request.toolName,
          params,
          signal,
        );
        if (request.modification) {
          if (
            request.modification.oldContent !== (pending.change.current ?? '')
          ) {
            throw new Error(
              'The file changed while modifying the proposal. Read it again.',
            );
          }
          pending.change.proposed = preserveFileFormat(
            pending.change.current,
            request.modification.newContent,
          );
          params['modified_by_user'] = true;
          if (request.toolName === ToolNames.WRITE_FILE) {
            params['content'] = request.modification.newContent;
          } else {
            params['old_string'] = pending.change.current ?? '';
            params['new_string'] = request.modification.newContent;
          }
        }
      } else if (request.modification) {
        throw new Error('This SSH tool does not support modification.');
      }
      // 【補足】await 中に中断や release() が起きている可能性があるため、戻る前に再確認する。
      signal.throwIfAborted();
      if (!this.invocations.has(request.id))
        throw new Error('SSH invocation was released.');
      return {
        params,
        description: `${request.toolName} on ${this.workspace.host}: ${String(params[field])}`,
        locations: [{ path: String(params[field]) }],
      };
    } catch (error) {
      this.invocations.delete(request.id);
      throw error;
    }
  }

  // 【補足】params[key] が未指定、または 0〜2^31-1 の安全な整数であることを検査する。
  private nonNegativeInteger(
    params: Record<string, unknown>,
    key: string,
  ): void {
    const value = params[key];
    if (
      value !== undefined &&
      (typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > 2_147_483_647)
    ) {
      throw new Error(`${key} must be a non-negative 32-bit integer.`);
    }
  }

  // 【補足】write_file / edit の変更案を作る。
  //   - リモートの現在内容を読む（存在しなければ read は undefined のまま＝新規作成）。
  //   - 既存ファイルなのに readHashes のハッシュと一致しない（未読、または前回読んだ後に変更された）
  //     場合は拒否し、先に read_file で読み直すよう促す。古い内容を前提にした上書きを防ぐため。
  //   - write_file: 渡された content をそのまま提案内容にする（書式は既存ファイルに合わせる）。
  //   - edit: old_string を new_string に置換する。見つからない・複数一致（replace_all なし）なら拒否。
  //     新規ファイルの場合は old_string が空であることを要求する。
  private async prepareChange(
    toolName: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Change> {
    const filePath = this.remotePath(stringParam(params, 'file_path'));
    let read: RemoteRead | undefined;
    try {
      read = await this.client.request<RemoteRead>(
        'read',
        { path: filePath },
        signal,
      );
    } catch (error) {
      if (
        !(error instanceof SshWorkspaceError) ||
        error.code !== 'path_not_found'
      )
        throw error;
    }
    if (read && this.readHashes.get(filePath) !== read.hash) {
      throw new Error(
        'Read the remote file with read_file before editing or overwriting it; it is unread or changed since the last read.',
      );
    }
    if (toolName === ToolNames.WRITE_FILE) {
      return {
        current: read?.content ?? null,
        proposed: preserveFileFormat(
          read?.content ?? null,
          stringParam(params, 'content'),
        ),
        hash: read?.hash,
      };
    }
    const oldString = stringParam(params, 'old_string');
    const newString = stringParam(params, 'new_string');
    if (!read) {
      if (oldString !== '') throw new Error('Remote file does not exist.');
      return { current: null, proposed: newString };
    }
    if (!oldString)
      throw new Error('old_string must not be empty for an existing file.');
    // 【補足】CRLF を LF に揃えた上で old_string で分割する。分割数 1 は不一致、3 以上は複数一致。
    // pieces.join(newString) で全一致箇所を置換した結果になる。
    const pieces = read.content
      .replace(/\r\n/g, '\n')
      .split(oldString.replace(/\r\n/g, '\n'));
    if (pieces.length === 1)
      throw new Error('old_string was not found in the remote file.');
    if (pieces.length > 2 && params['replace_all'] !== true)
      throw new Error(
        'old_string matches multiple locations; use replace_all or a unique match.',
      );
    return {
      current: read.content,
      proposed: preserveFileFormat(read.content, pieces.join(newString)),
      hash: read.hash,
    };
  }

  // 【補足】権限判定。書き込み系とシェルは常にユーザー確認（'ask'）、読み取り系は許可（'allow'）。
  async permission(
    id: string,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    this.signal(signal);
    const { toolName } = this.pending(id);
    return isWrite(toolName) || toolName === ToolNames.SHELL ? 'ask' : 'allow';
  }

  // 【補足】確認ダイアログの内容を作る。
  //   - 書き込み系: 現在内容と提案内容の差分（unified diff）を表示する 'edit' 型。IDE の差分表示は使わない。
  //   - シェル: 'exec' 型。コマンドを分割して権限ルール（`Bash(...)` 形式、"常に許可" の保存に使う）を抽出し、
  //     危険なコマンドの警告と「接続が切れてもリモートでコマンドが動き続ける可能性」の警告を付ける。
  //   - その他（読み取り）: 'info' 型。
  async confirmation(
    id: string,
    signal: AbortSignal,
  ): Promise<ExecutionConfirmation> {
    this.signal(signal);
    const { toolName, params, change } = this.pending(id);
    if (change) {
      const filePath = stringParam(params, 'file_path');
      const fileName = path.posix.basename(filePath);
      return {
        type: 'edit',
        title: `Confirm SSH edit on ${this.workspace.host}: ${filePath}`,
        fileName,
        filePath,
        originalContent: change.current,
        newContent: change.proposed,
        fileDiff: createPatchSmart(
          fileName,
          change.current ?? '',
          change.proposed,
          'Current',
          'Proposed',
        ),
        skipIdeDiff: true,
      };
    }
    if (toolName === ToolNames.SHELL) {
      const command = stringParam(params, 'command');
      const rules = await Promise.all(
        splitCommands(command).map(async (part) => {
          try {
            const extracted = await extractCommandRules(part);
            return extracted.length ? extracted : [part];
          } catch {
            return [part];
          }
        }),
      );
      return {
        type: 'exec',
        title: `Run on ${this.workspace.host}: ${String(params['directory'])}`,
        command,
        rootCommand: [...new Set(getCommandRoots(command))].join(', '),
        permissionRules: [...new Set(rules.flat())].map(
          (rule) => `Bash(${rule})`,
        ),
        warnings: [
          ...(buildShellExecWarnings(command, command) ?? []),
          'This command runs on the SSH host. If the connection is interrupted, the remote command may continue running.',
        ],
      };
    }
    return {
      type: 'info',
      title: 'SSH workspace access',
      prompt: `Read from ${this.workspace.host}: ${String(params['file_path'] ?? params['path'])}`,
    };
  }

  // 【補足】ユーザーの確認結果を反映する。キャンセルなら保留を削除し、確認画面で内容が編集された
  // （payload.newContent がある）場合は変更案を差し替える（書き込み系以外では拒否）。
  async confirm(
    id: string,
    outcome: ToolConfirmationOutcome,
    payload: ToolConfirmationPayload | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    this.signal(signal);
    const pending = this.pending(id);
    if (outcome === ToolConfirmationOutcome.Cancel) {
      this.invocations.delete(id);
    } else if (payload?.newContent !== undefined) {
      if (!pending.change)
        throw new Error('This SSH tool cannot accept modified file content.');
      pending.change.proposed = preserveFileFormat(
        pending.change.current,
        payload.newContent,
      );
    }
  }

  // 【補足】実際にリモートで実行する。ツール種別ごとの処理:
  //   - 書き込み系: 'write' 操作。新規なら mode='create'（親ディレクトリも作成）、既存なら mode='replace' で
  //     expectedHash を付け、読んだ後に他から変更されていれば失敗させる（楽観的排他制御）。
  //     書き込み後のハッシュを readHashes に記録し、続けて同じファイルを編集できるようにする。
  //   - read_file: 'read' 操作で全文を取得し、offset/limit（行単位）で切り出す。ハッシュを記録する。
  //   - shell: client.execute() でリモート実行。コマンドが任意のファイルを変更しうるので、実行前後で
  //     readHashes を全消去する（次の書き込み前に読み直しを強制する）。updateOutput があれば逐次出力を流す。
  //   - ls / glob / grep: 'list' / 'glob' / 'grep' 操作の結果を整形する（検索は大文字小文字を区別しない）。
  // 終了時（成功・失敗とも）に invocations から削除する。
  async execute(
    id: string,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    signal = this.signal(signal);
    const pending = this.pending(id);
    pending.executing = true;
    const { toolName, params, change } = pending;
    try {
      if (change) {
        const filePath = stringParam(params, 'file_path');
        const written = await this.client.request<{ hash: string }>(
          'write',
          {
            path: filePath,
            content: change.proposed,
            mode: change.current === null ? 'create' : 'replace',
            ...(change.hash ? { expectedHash: change.hash } : {}),
            createParents: change.current === null,
          },
          signal,
        );
        this.readHashes.set(filePath, written.hash);
        return this.result(`Wrote ${filePath} on ${this.workspace.host}.`);
      }
      if (toolName === ToolNames.READ_FILE) {
        const filePath = stringParam(params, 'file_path');
        const read = await this.client.request<RemoteRead>(
          'read',
          { path: filePath },
          signal,
        );
        const offset = (params['offset'] as number | undefined) ?? 0;
        const limit = params['limit'] as number | undefined;
        const lines = read.content.split('\n');
        const content = lines
          .slice(offset, limit === undefined ? undefined : offset + limit)
          .join('\n');
        this.readHashes.set(filePath, read.hash);
        return this.result(content);
      }
      if (toolName === ToolNames.SHELL) {
        this.readHashes.clear();
        try {
          let liveOutput = '';
          const shell = await this.client.execute(
            stringParam(params, 'command'),
            {
              directory: stringParam(params, 'directory'),
              signal,
              timeoutMs:
                (params['timeout'] as number | undefined) ??
                this.shellDefaultTimeoutMs,
              onOutput: updateOutput
                ? (chunk) => {
                    liveOutput = this.bounded(liveOutput + chunk);
                    updateOutput(liveOutput);
                  }
                : undefined,
            },
          );
          const output = this.result(
            `Exit code: ${shell.exitCode}\n${shell.stdout}${shell.stderr ? `\n${shell.stderr}` : ''}`,
          );
          return output;
        } finally {
          this.readHashes.clear();
        }
      }
      const searchPath = stringParam(params, 'path');
      if (toolName === ToolNames.LS) {
        const entries = await this.client.request<
          Array<{ name: string; kind: string; ignored: boolean }>
        >('list', { path: searchPath }, signal);
        return this.result(
          entries
            .filter((entry) => !entry.ignored)
            .map(
              (entry) =>
                `${entry.kind === 'directory' ? '[DIR] ' : ''}${entry.name}`,
            )
            .join('\n'),
        );
      }
      const search = await this.client.request<{
        paths?: string[];
        text?: string;
        truncated: boolean;
      }>(
        toolName === ToolNames.GLOB ? 'glob' : 'grep',
        {
          path: searchPath,
          pattern: stringParam(params, 'pattern'),
          caseSensitive: false,
          ...(params['glob'] === undefined
            ? {}
            : { glob: stringParam(params, 'glob') }),
          ...(params['limit'] === undefined ? {} : { limit: params['limit'] }),
        },
        signal,
      );
      return this.result(
        `${search.paths?.join('\n') ?? search.text ?? ''}${search.truncated ? '\n[Search truncated; narrow the query.]' : ''}`,
      );
    } finally {
      this.invocations.delete(id);
    }
  }

  // 【補足】確認画面で「内容を修正する」操作のために、現在内容と提案内容を返す（保留状態は作らない）。
  async modificationContent(
    toolName: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ current: string; proposed: string }> {
    if (!isWrite(toolName))
      throw new Error('This SSH tool does not support modification.');
    const change = await this.prepareChange(
      toolName,
      params,
      this.signal(signal),
    );
    return { current: change.current ?? '', proposed: change.proposed };
  }

  // 【補足】実行されずに終わった呼び出しの保留状態を解放する。実行中のものは execute() の finally で消えるので触らない。
  async release(id: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.invocations.get(id)?.executing) this.invocations.delete(id);
  }

  // 【補足】読み取り済みハッシュのキャッシュを無効化する。paths 指定時はそのパスだけ、未指定なら全件。
  // ファイルが外部で変更された可能性があるとき、次の書き込み前に読み直しを強制するために呼ばれる。
  async invalidateReadCache(paths?: readonly string[]): Promise<void> {
    if (paths) {
      for (const filePath of paths)
        this.readHashes.delete(this.remotePath(filePath));
    } else {
      this.readHashes.clear();
    }
  }

  // 【補足】環境を破棄する。shutdown を abort して進行中・今後の操作を中断させ、クライアントを閉じ、状態を消去する。
  async dispose(): Promise<void> {
    this.shutdown.abort(new Error('SSH execution environment is disposed.'));
    this.client.dispose();
    this.invocations.clear();
    this.readHashes.clear();
  }
}
