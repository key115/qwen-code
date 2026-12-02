/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ExecutionEnvironment インターフェース（execution-environment.ts）の
// ローカル実装。ファイル読み書き・編集・検索・シェル実行などの「実行系ツール」を、
// 準備（prepare）→ 権限判定（permission）→ 確認（confirmation/confirm）→ 実行（execute）→ 解放（release）
// という段階的な API で操作できるようにする。ツール呼び出しを別プロセスや別ホストに分離するための土台。
// 主な呼び出し元:
//   - packages/core/src/services/execution-worker.ts の createExecutionWorkerEnvironment()（ワーカープロセス側）
//   - packages/cli/src/serve/managed-runtime-session-worker.ts（Managed セッション。run オプションで実行先を差し替え）
//   - packages/core/src/config/config.ts（createExecutionTools() でツール一覧を生成）
import { stat } from 'node:fs/promises';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { EditTool } from '../tools/edit.js';
import { GlobTool } from '../tools/glob.js';
import { GrepTool } from '../tools/grep.js';
import { LSTool } from '../tools/ls.js';
import { isModifiableDeclarativeTool } from '../tools/modifiable-tool.js';
import { NotebookEditTool } from '../tools/notebook-edit.js';
import { ReadFileTool } from '../tools/read-file.js';
import { ShellTool } from '../tools/shell.js';
import { TaskStopTool } from '../tools/task-stop.js';
import {
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
  type AnyToolInvocation,
  type ToolCallConfirmationDetails,
  type ToolConfirmationPayload,
  type ToolResult,
  type ToolResultDisplay,
} from '../tools/tools.js';
import { WriteFileTool } from '../tools/write-file.js';
import {
  stableJson,
  type ExecutionConfirmation,
  type ExecutionEnvironment,
  type ExecutionPreparation,
  type PreparedExecution,
} from './execution-environment.js';

// 【補足】実行系ツールのインスタンスを生成し、ツール名 → ツールの Map にして返す。
// 対象は Read/Write/Edit/NotebookEdit/Glob/Grep/LS/Shell/TaskStop の 9 種。
export function createExecutionTools(
  config: Config,
): Map<string, AnyDeclarativeTool> {
  const tools: AnyDeclarativeTool[] = [
    new ReadFileTool(config),
    new WriteFileTool(config),
    new EditTool(config),
    new NotebookEditTool(config),
    new GlobTool(config),
    new GrepTool(config),
    new LSTool(config),
    new ShellTool(config),
    new TaskStopTool(config),
  ];
  return new Map(tools.map((tool) => [tool.name, tool]));
}

// 【補足】prepare() 済みで、まだ実行・解放されていない呼び出し 1 件の状態。
// confirmation には確認ダイアログ情報（onConfirm コールバック付き）を保持し、confirm() で使う。
// executing は実行中フラグで、実行中に別操作（permission/confirm など）を受け付けないために使う。
interface PendingExecution {
  toolName: string;
  invocation: AnyToolInvocation;
  confirmation?: ToolCallConfirmationDetails;
  executing: boolean;
  /** The scheduler's function-call id, when the call carries one. （呼び出しが持っている場合の、スケジューラーの関数呼び出し ID。） */
  callId?: string;
}

/**
 * Runs a call this environment prepared, with its final parameters, in place
 * of the prepared invocation's own `execute()`.
 *
 * 日本語
 * この環境が準備した呼び出しを、確定したパラメータで、準備済み invocation 自身の `execute()` の
 * 代わりに実行する関数。
 * 【補足】Managed セッションでは、これを使って実際の実行を別のワーカープロセスに委譲する。
 */
export type PreparedExecutionRunner = (
  call: {
    readonly id: string;
    readonly toolName: string;
    readonly params: Record<string, unknown>;
    /** The scheduler's function-call id, when the call carries one. （呼び出しが持っている場合の、スケジューラーの関数呼び出し ID。） */
    readonly callId?: string;
  },
  signal: AbortSignal,
  updateOutput?: (output: ToolResultDisplay) => void,
) => Promise<ToolResult>;

export interface LocalExecutionEnvironmentOptions {
  /** The tools it prepares; every execution tool by default. （準備対象のツール。既定ではすべての実行系ツール。） */
  readonly toolNames?: ReadonlySet<string>;
  /** Where prepared calls run; in this process by default. （準備した呼び出しの実行先。既定ではこのプロセス内。） */
  readonly run?: PreparedExecutionRunner;
}

// 【補足】ExecutionEnvironment のローカル実装本体。状態として以下を持つ:
//   - tools: 利用可能なツール（toolNames 指定時はそれ以外を削除）
//   - invocations: 準備済み呼び出し（id → PendingExecution）。上限 256 件
//   - controllers: 実行中の AbortController。dispose() 時に一括中断する
//   - disposed: 破棄済みフラグ。破棄後の操作はすべて例外にする
// `constructor(private readonly config: Config, ...)` は TypeScript のパラメータプロパティで、
// 引数宣言だけでフィールド定義と代入を兼ねる（Java では明示的なフィールド＋代入が必要）。
export class LocalExecutionEnvironment implements ExecutionEnvironment {
  readonly toolNames?: ReadonlySet<string>;
  private readonly tools: Map<string, AnyDeclarativeTool>;
  private readonly invocations = new Map<string, PendingExecution>();
  private readonly controllers = new Set<AbortController>();
  private readonly run?: PreparedExecutionRunner;
  private disposed = false;

  constructor(
    private readonly config: Config,
    options: LocalExecutionEnvironmentOptions = {},
  ) {
    this.toolNames = options.toolNames;
    this.run = options.run;
    this.tools = createExecutionTools(config);
    if (options.toolNames) {
      for (const name of this.tools.keys()) {
        if (!options.toolNames.has(name)) this.tools.delete(name);
      }
    }
  }

  private tool(name: string): AnyDeclarativeTool {
    if (this.disposed) throw new Error('Execution environment is disposed.');
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unsupported execution tool: ${name}`);
    return tool;
  }

  private pending(id: string): PendingExecution {
    if (this.disposed) throw new Error('Execution environment is disposed.');
    const pending = this.invocations.get(id);
    if (!pending) throw new Error(`Unknown execution invocation: ${id}`);
    if (pending.executing) throw new Error(`Invocation is executing: ${id}`);
    return pending;
  }

  /**
   * The declaration of one admitted tool, as the model sees it: its name,
   * description and parameter schema. An environment that dispatched the
   * tool elsewhere publishes this so the durable record names what the host
   * approved.
   *
   * 日本語
   * 許可されたツール 1 つの宣言を、モデルから見える形（名前・説明・パラメータスキーマ）で返す。
   * ツールを別の場所へディスパッチする環境はこれを公開し、永続記録にホストが承認した内容を残す。
   */
  toolDefinition(name: string): Record<string, unknown> {
    const {
      name: toolName,
      description,
      parametersJsonSchema,
    } = this.tool(name).schema;
    return { name: toolName, description, parametersJsonSchema };
  }

  // 【補足】ツール呼び出しを準備する（まだ実行しない）。手順:
  //   1. 重複 id や保留件数（256 件）の上限をチェック
  //   2. パラメータを structuredClone でディープコピー（呼び出し元のオブジェクトを汚さない）
  //   3. ユーザーが確認画面で内容を編集した場合（modification）は、編集後の内容から
  //      パラメータを作り直す（編集可能なツールのみ）
  //   4. tool.build() で検証済み invocation を作り、保留表に登録
  //   5. 確定パラメータ・説明文・影響するファイル位置を返す
  async prepare(
    request: ExecutionPreparation,
    signal: AbortSignal,
  ): Promise<PreparedExecution> {
    signal.throwIfAborted();
    const tool = this.tool(request.toolName);
    if (this.invocations.has(request.id))
      throw new Error(`Duplicate invocation: ${request.id}`);
    if (this.invocations.size >= 256)
      throw new Error('Too many pending execution invocations.');
    let params: object = structuredClone(request.params);
    if (request.modification) {
      if (!isModifiableDeclarativeTool(tool))
        throw new Error('Tool does not support modification.');
      params = tool
        .getModifyContext(signal)
        .createUpdatedParams(
          request.modification.oldContent,
          request.modification.newContent,
          params,
        );
    }
    const invocation = tool.build(params);
    this.invocations.set(request.id, {
      toolName: request.toolName,
      invocation,
      executing: false,
      ...(request.callId === undefined ? {} : { callId: request.callId }),
    });
    return {
      params: invocation.params as Record<string, unknown>,
      description: invocation.getDescription(),
      locations: invocation.toolLocations(),
    };
  }

  // 【補足】ツール自身が判断する既定の権限（許可・確認要・拒否など）を返す。
  async permission(
    id: string,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    signal.throwIfAborted();
    return this.pending(id).invocation.getDefaultPermission(signal);
  }

  async confirmation(
    id: string,
    signal: AbortSignal,
  ): Promise<ExecutionConfirmation> {
    signal.throwIfAborted();
    const pending = this.pending(id);
    const details = await pending.invocation.getConfirmationDetails(signal);
    pending.confirmation = details;
    // 【補足】確認情報から関数（onConfirm コールバック）を分割代入で取り除き、残り（...rest 構文）だけを返す。
    // 関数はプロセス間でシリアライズできないため。コールバック自体は保留表に保持し confirm() で使う。
    const { onConfirm: _onConfirm, ...serializable } = details;
    return serializable;
  }

  async confirm(
    id: string,
    outcome: ToolConfirmationOutcome,
    payload: ToolConfirmationPayload | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const pending = this.pending(id);
    await pending.confirmation?.onConfirm(outcome, payload);
    if (outcome === ToolConfirmationOutcome.Cancel) this.invocations.delete(id);
  }

  // 【補足】準備済みの呼び出しを実行する。呼び出し元の signal を内部の AbortController に中継し、
  // dispose() からも中断できるようにしている。run が指定されていれば外部ランナーへ委譲、
  // なければ invocation.execute() でこのプロセス内で実行する。
  // 成功・失敗にかかわらず finally で保留表から削除するので、1 つの id は 1 回しか実行できない。
  async execute(
    id: string,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    signal.throwIfAborted();
    const pending = this.pending(id);
    pending.executing = true;
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    this.controllers.add(controller);
    try {
      if (this.run) {
        const params = structuredClone(
          pending.invocation.params as Record<string, unknown>,
        );
        // Elsewhere the call is built again from these parameters. Building
        // must leave them as they are, or it would run what the host did not
        // approve, such as a path unescaped a second time.
        // 別の場所では、これらのパラメータから呼び出しが再構築される。再構築でパラメータが
        // 変わってはならない。変わると、ホストが承認していないもの（たとえば 2 回目のアンエスケープを
        // 受けたパス）を実行してしまう。
        // 【補足】stableJson（キー順を固定した JSON 文字列化）で比較し、build が冪等でなければ実行を拒否する。
        const rebuilt = this.tool(pending.toolName).build(
          structuredClone(params),
        ).params;
        if (stableJson(rebuilt) !== stableJson(params)) {
          throw new Error(
            'The approved parameters change when the tool builds them again; the call did not run.',
          );
        }
        return await this.run(
          {
            id,
            toolName: pending.toolName,
            params,
            ...(pending.callId === undefined ? {} : { callId: pending.callId }),
          },
          controller.signal,
          updateOutput,
        );
      }
      return await pending.invocation.execute(controller.signal, updateOutput, {
        ...this.config.getShellExecutionConfig(),
        streamBufferedOutput: true,
      });
    } finally {
      signal.removeEventListener('abort', abort);
      this.controllers.delete(controller);
      this.invocations.delete(id);
    }
  }

  // 【補足】編集可能ツール（Edit/Write など）について、ファイルの現在内容と適用後の内容を返す。
  // ユーザーが確認画面で差分を見て手直しする（modify with editor）機能のために使う。
  async modificationContent(
    toolName: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ current: string; proposed: string }> {
    signal.throwIfAborted();
    const tool = this.tool(toolName);
    if (!isModifiableDeclarativeTool(tool))
      throw new Error('Tool does not support modification.');
    const context = tool.getModifyContext(signal);
    const current = await context.getCurrentContent(params);
    const proposed = await context.getProposedContent(params);
    return { current, proposed };
  }

  // 【補足】実行しなかった準備済み呼び出しを破棄する。実行中のものは execute() の finally に任せる。
  async release(id: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.invocations.get(id)?.executing) this.invocations.delete(id);
  }

  // 【補足】ファイル読み取りキャッシュを無効化する。paths 省略時は全消去。
  // 指定時は各ファイルを stat し、「履歴から追い出された読み取り」として印を付けられればそれで済ませ、
  // できなければ（ファイルが無い等）パス単位でキャッシュを無効化する。Promise.all で並列に処理する。
  async invalidateReadCache(paths?: readonly string[]): Promise<void> {
    const cache = this.config.getFileReadCache();
    if (!paths) {
      cache.clear();
      return;
    }
    await Promise.all(
      paths.map(async (filePath) => {
        const stats = await stat(filePath).catch(() => undefined);
        if (!stats || !cache.markReadEvictedFromHistory(stats))
          cache.invalidateByPath(filePath);
      }),
    );
  }

  // 【補足】環境を破棄する。実行中の呼び出しとバックグラウンドシェルをすべて中断し、状態を空にする。
  // ExecutionEnvironment の契約上、ワークスペースを解放する前に所有者が必ず呼ぶ必要がある。
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const controller of this.controllers) controller.abort();
    this.config.getBackgroundShellRegistry().abortAll();
    this.invocations.clear();
    this.tools.clear();
  }
}
