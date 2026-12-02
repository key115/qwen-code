/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 通常のツール（read_file, write_file, edit, shell 等）をラップし、実際の処理を
// ExecutionEnvironment（packages/core/src/services/execution-environment.ts。コンテナ・SSH 先など別の実行環境）へ
// 委譲する「実行環境ツール」を作る。wrapExecutionTool() が公開関数で、
// packages/core/src/config/config.ts が実行環境を使うセッションで各ツールをラップする際に呼ぶ。
// ツール呼び出しのライフサイクル（環境側の状態）:
//   prepare（引数の準備・正規化）→ permission（既定権限）→ confirmation/confirm（確認ダイアログ）→
//   execute（実行）→ release（環境側リソースの解放）
// 各呼び出しは randomUUID() の id で環境側と対応付けられる。引数が後から変わった場合（権限フックや
// 計画モード等）は id を振り直して再 prepare する。IDE の「内容を修正して承認」（ModifyContext）にも対応する。

import { randomUUID } from 'node:crypto';
import { ApprovalMode, type Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  stableJson,
  type ExecutionEnvironment,
  type ExecutionModification,
  type PreparedExecution,
} from '../services/execution-environment.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import { ToolNames } from './tool-names.js';
import { WRITE_FILE_ARTIFACT_DESCRIPTION } from './write-file.js';
import {
  isModifiableDeclarativeTool,
  type ModifyContext,
} from './modifiable-tool.js';
import {
  BaseToolInvocation,
  DeclarativeTool,
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
  type ToolCallConfirmationDetails,
  type ToolInvocation,
  type ToolLocation,
  type ToolResult,
  type ToolResultDisplay,
} from './tools.js';

// 【補足】実行環境ごとの「ファイル読み取りキャッシュの世代番号」と、直列化用の Promise チェーン。
// WeakMap はキー（ExecutionEnvironment）が他から参照されなくなると自動で GC されるマップ（Java の WeakHashMap 相当）。
const cacheGenerations = new WeakMap<
  ExecutionEnvironment,
  { generation: number; pending: Promise<void> }
>();

// 【補足】ユーザーが確認ダイアログで内容を修正したときの情報（修正前後の内容 + 修正前の元の引数）。
interface PendingModification extends ExecutionModification {
  originalParams: Record<string, unknown>;
}

// 【補足】ホスト側の FileReadCache がクリアされた（世代番号が進んだ）ら、実行環境側の読み取りキャッシュも
// 無効化する。複数の呼び出しが同時に来ても pending の Promise チェーンで直列に処理する
// （前の処理の失敗は catch で握りつぶし、チェーンが途切れないようにしている）。
async function synchronizeReadCache(
  environment: ExecutionEnvironment,
  config: Config,
): Promise<void> {
  let state = cacheGenerations.get(environment);
  if (!state) {
    state = {
      generation: config.getFileReadCache().getClearGeneration(),
      pending: Promise.resolve(),
    };
    cacheGenerations.set(environment, state);
  }
  const generation = config.getFileReadCache().getClearGeneration();
  const current = state;
  current.pending = current.pending
    .catch(() => undefined)
    .then(async () => {
      if (current.generation !== generation) {
        await environment.invalidateReadCache();
        current.generation = generation;
      }
    });
  await current.pending;
}

// 【補足】1 回分のツール呼び出し。呼び出しごとの状態:
//  - id: 実行環境側で準備状態を識別する ID / prepared: prepare() の Promise / details: 準備結果（説明・位置など）
//  - callId: スケジューラが割り当てたツール呼び出し ID / released: release() を 1 回だけ実行するための Promise
//  - preparationAbort: 解放時に準備中の処理を中断する AbortController
//  - abortListeners: 外部の AbortSignal が中断されたら release するためのリスナー
class ExecutionToolInvocation extends BaseToolInvocation<object, ToolResult> {
  private id = randomUUID();
  private prepared?: Promise<PreparedExecution>;
  private details?: PreparedExecution;
  /** The parameters as last prepared, to notice a later change. （最後に準備した時点の引数。後からの変更を検知するために保持する） */
  private preparedParams?: string;
  private callId?: string;
  private released?: Promise<void>;
  private readonly preparationAbort = new AbortController();
  private modification?: PendingModification;
  private readonly abortListeners = new Map<AbortSignal, () => void>();

  constructor(
    private readonly owner: ExecutionTool,
    params: object,
  ) {
    super(params);
  }

  // 【補足】packages/core/src/core/coreToolScheduler.ts がツール呼び出し ID を通知する。同じ callId の
  // 旧 Invocation を置き換え、その callId に保留中の修正（ModifyContext 経由）があれば引き継ぐ。
  setCallId(callId: string): void {
    this.callId = callId;
    this.modification = this.owner.replaceInvocation(callId, this);
  }

  // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。これにより releaseOnce() は 1 回しか実行されない。
  release(): Promise<void> {
    return (this.released ??= this.releaseOnce());
  }

  private async releaseOnce(): Promise<void> {
    for (const [signal, listener] of this.abortListeners)
      signal.removeEventListener('abort', listener);
    this.abortListeners.clear();
    // 【補足】準備中の処理を中断し、準備が終わっていれば環境側のリソースを解放（30 秒でタイムアウト）。
    // 最後に必ずオーナー（ExecutionTool）の管理表から自分を外す。
    this.preparationAbort.abort();
    try {
      if (this.prepared) {
        await this.prepared.catch(() => undefined);
        await this.owner.environment.release(
          this.id,
          AbortSignal.timeout(30_000),
        );
      }
    } finally {
      this.owner.finishInvocation(this.callId, this);
    }
  }

  getDescription(): string {
    return this.details?.description ?? this.owner.displayName;
  }

  override toolLocations(): ToolLocation[] {
    return this.details?.locations ?? [];
  }

  // 【補足】実行環境に呼び出しの準備を依頼する。権限判定・確認・実行のどの段階からも呼ばれ、
  // 準備済みなら prepared の Promise を再利用する（`??=`）。初回の準備結果では環境側で正規化された引数を
  // this.params に反映し、その時点の引数を stableJson（キー順を安定させた JSON）で記録する。
  private async prepare(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.preparationAbort.signal.throwIfAborted();
    await synchronizeReadCache(this.owner.environment, this.owner.config);
    signal.throwIfAborted();
    this.preparationAbort.signal.throwIfAborted();
    if (!this.abortListeners.has(signal)) {
      const listener = () => {
        void this.release().catch(() => undefined);
      };
      this.abortListeners.set(signal, listener);
      signal.addEventListener('abort', listener, { once: true });
    }
    // Parameters changed after they were prepared, as a permission hook's
    // updated input or a plan-mode directory changes them, are prepared
    // again, so what the environment confirms and runs is what the host
    // approved.
    //
    // 日本語
    // 準備後に引数が変わった場合（権限フックが入力を更新した、計画モードのディレクトリが変えた等）は
    // 準備をやり直す。これにより、実行環境が確認・実行する内容がホストの承認した内容と一致する。
    // 【補足】古い id の準備状態は解放し、新しい id で準備し直す。
    if (
      this.preparedParams !== undefined &&
      stableJson(this.params) !== this.preparedParams
    ) {
      const previous = this.id;
      this.id = randomUUID();
      this.prepared = undefined;
      this.preparedParams = undefined;
      this.modification = undefined;
      await this.owner.environment
        .release(previous, AbortSignal.timeout(30_000))
        .catch(() => undefined);
    }
    const fresh = this.prepared === undefined;
    this.prepared ??= this.owner.environment.prepare(
      {
        id: this.id,
        toolName: this.owner.name,
        params:
          this.modification?.originalParams ??
          (this.params as Record<string, unknown>),
        ...(this.modification
          ? {
              modification: {
                oldContent: this.modification.oldContent,
                newContent: this.modification.newContent,
              },
            }
          : {}),
        ...(this.callId === undefined ? {} : { callId: this.callId }),
      },
      AbortSignal.any([signal, this.preparationAbort.signal]),
    );
    const details = await this.prepared;
    if (fresh) {
      this.details = details;
      Object.assign(this.params, details.params);
      this.preparedParams = stableJson(this.params);
    }
  }

  // 【補足】既定の権限判定を実行環境に委ねる。'deny' なら即座に解放する。例外時も解放してから投げ直す。
  override async getDefaultPermission(
    signal = this.preparationAbort.signal,
  ): Promise<PermissionDecision> {
    try {
      await this.prepare(signal);
      const permission = await this.owner.environment.permission(
        this.id,
        AbortSignal.any([signal, this.preparationAbort.signal]),
      );
      if (permission === 'deny') await this.release();
      return permission;
    } catch (error) {
      await this.release().catch(() => undefined);
      throw error;
    }
  }

  // 【補足】確認ダイアログの内容を実行環境から取得し、onConfirm（ユーザーの選択時の処理）をホスト側で包む:
  //  - 同じ callId の呼び出しが新しい Invocation に置き換わっていたら、そちらの確認処理に転送する
  //  - Cancel なら解放して終わり
  //  - それ以外は環境に選択結果を伝え、編集系で「常に許可」なら承認モードを AUTO_EDIT にする
  override async getConfirmationDetails(
    signal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    let details;
    try {
      await this.prepare(signal);
      details = await this.owner.environment.confirmation(this.id, signal);
    } catch (error) {
      await this.release().catch(() => undefined);
      throw error;
    }
    return {
      ...details,
      onConfirm: async (outcome, payload) => {
        const current = this.owner.currentInvocation(this.callId);
        if (current && current !== this) {
          const confirmation = await current.getConfirmationDetails(signal);
          await confirmation.onConfirm(outcome, payload);
          return;
        }
        if (outcome === ToolConfirmationOutcome.Cancel) {
          await this.release().catch(() => undefined);
          return;
        }
        await this.owner.environment.confirm(this.id, outcome, payload, signal);
        if (
          outcome === ToolConfirmationOutcome.ProceedAlways &&
          details.type === 'edit'
        ) {
          this.owner.config.setApprovalMode(ApprovalMode.AUTO_EDIT);
        }
      },
    };
  }

  // 【補足】実行環境でツールを実行し、結果をホスト側の ToolResult に詰め替える。成否に関わらず finally で解放する。
  // updateOutput はストリーミング出力（実行中の途中経過）をUIに送るコールバック。
  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    try {
      await this.prepare(signal);
      const result = await this.owner.environment.execute(
        this.id,
        signal,
        updateOutput,
      );
      // Worker paths belong to its filesystem, never to host artifact storage. （ワーカーのパスはワーカー側のファイルシステムのものであり、ホストの成果物ストレージのものではない）
      return {
        llmContent: result.llmContent,
        returnDisplay: result.returnDisplay,
        ...(result.outputBudgetApplied === true
          ? { outputBudgetApplied: true }
          : {}),
        ...(result.error ? { error: result.error } : {}),
        // The environment hands back what the producer declared, including an
        // explicit `null` for "unknown"; dropping it makes the scheduler infer
        // a raw size from the already-bounded body (#13652 R4-4).
        // 実行環境は生成側が宣言した値をそのまま返す（「不明」を表す明示的な `null` を含む）。
        // これを落とすと、スケジューラが既に切り詰め済みの本文から生のサイズを推定してしまう（#13652 R4-4）。
        ...(result.rawOutputSize === undefined
          ? {}
          : { rawOutputSize: result.rawOutputSize }),
        ...(result.truncatedByProducer === true
          ? { truncatedByProducer: true }
          : {}),
        persistedOutputFiles: [],
        resultFilePaths: [],
      };
    } finally {
      await this.release().catch(() => undefined);
    }
  }
}

// 【補足】元のツール（original）の宣言（名前・説明・スキーマ等）をそのまま引き継ぎ、build() で
// ExecutionToolInvocation を返すラッパー。callId ごとの Invocation と保留中の修正（modifications）を管理する。
class ExecutionTool extends DeclarativeTool<object, ToolResult> {
  private readonly modifications = new Map<string, PendingModification>();
  private readonly invocations = new Map<string, ExecutionToolInvocation>();

  constructor(
    private readonly original: AnyDeclarativeTool,
    readonly environment: ExecutionEnvironment,
    readonly config: Config,
  ) {
    super(
      original.name,
      original.displayName,
      // 【補足】write_file の場合、実行環境では成果物（artifact）の自動登録ができないので、説明文の該当部分を差し替える。
      original.name === ToolNames.WRITE_FILE
        ? original.description.replace(
            WRITE_FILE_ARTIFACT_DESCRIPTION,
            'Automatic session artifact registration is unavailable in this session, including when record_as_artifact is true. Written files remain in the workspace.',
          )
        : original.description,
      original.kind,
      original.parameterSchema,
      original.isOutputMarkdown,
      original.canUpdateOutput,
      original.shouldDefer,
      original.alwaysLoad,
      original.searchHint,
    );
    // 【補足】元のツールが「修正可能」（IDE/エディタで内容を修正して承認できる）なら、getModifyContext を
    // インスタンスに動的に定義する。現在の内容・提案内容は実行環境から取得し（同じ引数ではキャッシュ）、
    // createUpdatedParams で修正内容を callId ごとに記録する（次の Invocation が setCallId で引き継ぐ）。
    // Object.defineProperty を使うのは、修正不可能なツールではこのメソッド自体を存在させないため【推測】。
    if (isModifiableDeclarativeTool(original)) {
      Object.defineProperty(this, 'getModifyContext', {
        value: (
          signal: AbortSignal,
          callId?: string,
        ): ModifyContext<object> => {
          if (!callId || !this.invocations.has(callId))
            throw new Error('Container edits require an active tool call.');
          const originalContext = original.getModifyContext(signal);
          const snapshots = new Map<
            string,
            Promise<{ current: string; proposed: string }>
          >();
          const content = (params: object) => {
            const key = JSON.stringify(params);
            let snapshot = snapshots.get(key);
            if (!snapshot) {
              snapshot = environment.modificationContent(
                original.name,
                params as Record<string, unknown>,
                signal,
              );
              snapshots.set(key, snapshot);
            }
            return snapshot;
          };
          return {
            getFilePath: originalContext.getFilePath,
            getCurrentContent: async (params) =>
              (await content(params)).current,
            getProposedContent: async (params) =>
              (await content(params)).proposed,
            createUpdatedParams: (oldContent, newContent, params) => {
              signal.throwIfAborted();
              if (!this.invocations.has(callId))
                throw new Error('The tool call is no longer active.');
              const updated =
                original.name === ToolNames.NOTEBOOK_EDIT
                  ? { ...params }
                  : originalContext.createUpdatedParams(
                      oldContent,
                      newContent,
                      params,
                    );
              this.modifications.set(callId, {
                oldContent,
                newContent,
                originalParams: structuredClone(params) as Record<
                  string,
                  unknown
                >,
              });
              return updated;
            },
          };
        },
      });
    }
  }

  // 【補足】スキーマ・出力上限・自動分類器（auto mode）への入力などは元のツールに委譲する。
  override get schema() {
    return this.name === ToolNames.WRITE_FILE
      ? { ...this.original.schema, description: this.description }
      : this.original.schema;
  }
  override get maxOutputChars() {
    return this.original.maxOutputChars;
  }
  override get truncateKeep() {
    return this.original.truncateKeep;
  }
  override toAutoClassifierInput(params: object) {
    return this.original.toAutoClassifierInput(params);
  }

  // 【補足】callId の Invocation を新しいものに差し替え、古いものは解放する。保留中の修正を取り出して返す。
  replaceInvocation(
    callId: string,
    invocation: ExecutionToolInvocation,
  ): PendingModification | undefined {
    const modification = this.modifications.get(callId);
    this.modifications.delete(callId);
    const previous = this.invocations.get(callId);
    this.invocations.set(callId, invocation);
    if (previous && previous !== invocation)
      void previous.release().catch(() => undefined);
    return modification;
  }

  currentInvocation(callId?: string): ExecutionToolInvocation | undefined {
    return callId ? this.invocations.get(callId) : undefined;
  }

  finishInvocation(
    callId: string | undefined,
    invocation: ExecutionToolInvocation,
  ): void {
    if (callId && this.invocations.get(callId) === invocation) {
      this.invocations.delete(callId);
      this.modifications.delete(callId);
    }
  }

  // 【補足】引数を JSON Schema で検証する。build() で不正な引数なら例外を投げる。
  override validateToolParams(params: object): string | null {
    return SchemaValidator.validate(this.schema.parametersJsonSchema, params);
  }

  build(params: object): ToolInvocation<object, ToolResult> {
    const error = this.validateToolParams(params);
    if (error) throw new Error(error);
    return new ExecutionToolInvocation(this, params);
  }
}

// 【補足】公開エントリポイント。元のツールを実行環境に委譲するラッパーツールを返す。
// 呼び出し元: packages/core/src/config/config.ts（実行環境付きセッションのツール登録時）。
export function wrapExecutionTool(
  original: AnyDeclarativeTool,
  environment: ExecutionEnvironment,
  config: Config,
): AnyDeclarativeTool {
  return new ExecutionTool(original, environment, config);
}
