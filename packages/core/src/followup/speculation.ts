/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Speculation Engine
 *
 * Speculatively executes the accepted suggestion before the user confirms,
 * using a forked LlmChat with copy-on-write file isolation.
 *
 * Flow:
 * 1. Suggestion shown → startSpeculation() fires
 * 2. Speculative loop runs in background (read-only tools + overlay writes)
 * 3. User presses Tab/Enter → acceptSpeculation() copies overlay to real FS
 * 4. User types → abortSpeculation() cleans up
 */

import { shellResultText } from '../utils/shell-result.js';
import type { Content, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { logAgentLoopEntry } from '../config/agent-loop-rollout.js';
import { SendMessageType, type LlmClient } from '../core/client.js';
import type { ToolArtifact } from '../tools/tools.js';
import { StreamEventType, type LlmChat } from '../core/llm-chat.js';
import { runModelRound, turnModelRound } from '../core/agent-loop.js';
import { LlmEventType } from '../core/turn.js';
import {
  convertToFunctionErrorResponse,
  convertToFunctionResponse,
} from '../core/coreToolScheduler.js';
import { canonicalToolName } from '../tools/tool-names.js';
import { evaluateToolInvocationGuard } from '../core/tool-invocation-guard.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import { stripToolResultImages } from '../services/visionBridge/tool-result-vision-bridge.js';
import { OverlayFs } from './overlayFs.js';
import { evaluateToolCall, rewritePathArgs } from './speculationToolGate.js';
import {
  getCacheSafeParams,
  createForkedChat,
  runForkedAgent,
  runWithForkedChatModel,
} from '../agents/forkedAgent.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getFilterReason, SUGGESTION_PROMPT } from './suggestionGenerator.js';
import {
  finalizeToolResponses,
  type ToolResponseBudgetEntry,
} from '../tools/tool-response-finalizer.js';
import {
  observeToolResultBoundary,
  toolResultBoundaryArtifact,
  toolResultPartDiagnosticValues,
} from '../tools/tool-result-boundary-diagnostics.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
//
// 日本語
// 定数です。

const debugLogger = createDebugLogger('SPECULATION');

const MAX_SPECULATION_TURNS = 20;
const MAX_SPECULATION_MESSAGES = 100;

function observeSpeculationProducer(params: {
  config: Config;
  callId: string;
  toolName: string;
  persistedOutputFiles?: string[];
  artifacts?: ReadonlyArray<{ kind?: unknown }>;
  knownNone?: boolean;
  values: () => ReturnType<typeof toolResultPartDiagnosticValues>;
}): void {
  try {
    observeToolResultBoundary({
      stage: 'producer',
      sessionId: params.config.getSessionId?.(),
      toolCallId: params.callId,
      toolName: params.toolName,
      artifacts: [
        toolResultBoundaryArtifact(
          params.knownNone ? [] : params.persistedOutputFiles,
          params.artifacts,
        ),
      ],
      values: params.values,
    });
  } catch {
    // Diagnostics must not affect speculative execution.
    //
    // 日本語
    // 診断処理は先行実行の挙動に影響してはいけません。
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
//
// 日本語
// 型の定義です。

export interface BoundaryInfo {
  type: string;
  detail: string;
  completedAt: number;
}

export interface SpeculationState {
  id: string;
  status: 'idle' | 'running' | 'completed' | 'boundary' | 'aborted';
  suggestion: string;
  overlayFs: OverlayFs | null;
  abortController: AbortController | null;
  messages: Content[];
  boundary?: BoundaryInfo;
  startTime: number;
  toolUseCount: number;
  pipelinedSuggestion?: string;
}

export interface SpeculationResult {
  filesApplied: string[];
  messages: Content[];
  boundary?: BoundaryInfo;
  timeSavedMs: number;
  nextSuggestion?: string;
}

export const IDLE_SPECULATION: Readonly<SpeculationState> = Object.freeze({
  id: '',
  status: 'idle' as const,
  suggestion: '',
  overlayFs: null,
  abortController: null,
  messages: [],
  startTime: 0,
  toolUseCount: 0,
});

// ---------------------------------------------------------------------------
// Start speculation
// ---------------------------------------------------------------------------
//
// 日本語
// 先行実行を開始します。

/**
 * Start speculative execution of a suggestion.
 * Called when the suggestion is first shown to the user (before acceptance).
 *
 * 日本語
 * 候補の先行実行を開始します。
 * 候補をユーザーに初めて表示した時点で、採用に先立って呼び出されます。
 */
export async function startSpeculation(
  config: Config,
  suggestion: string,
  parentSignal?: AbortSignal,
  options?: { model?: string },
): Promise<SpeculationState> {
  if (config.getShellExecutionSandbox?.()) {
    throw new Error(
      'Speculative execution is unavailable with tools.executionSandbox.',
    );
  }
  const cacheSafe = getCacheSafeParams(config.getSessionId());
  if (!cacheSafe) {
    throw new Error('CacheSafeParams not available for speculation');
  }

  const abortController = new AbortController();

  // If parent was already aborted, return aborted state without starting loop
  //
  // 日本語
  // 親がすでに中断されていれば、ループを始めずに中断状態を返します。
  if (parentSignal?.aborted) {
    return {
      id: Math.random().toString(36).slice(2, 10),
      status: 'aborted' as const,
      suggestion,
      overlayFs: null,
      abortController,
      messages: [],
      startTime: Date.now(),
      toolUseCount: 0,
    };
  }

  // Link to parent signal with cleanup to prevent memory leak (#20)
  //
  // 日本語
  // メモリーリークを防ぐ後片付け処理付きで、親のシグナルに連動させます（#20）。
  let parentAbortHandler: (() => void) | undefined;
  if (parentSignal) {
    parentAbortHandler = () => abortController.abort();
    parentSignal.addEventListener('abort', parentAbortHandler, { once: true });
  }

  const overlayFs = new OverlayFs(config.getCwd());
  const startTime = Date.now();

  const state: SpeculationState = {
    id: Math.random().toString(36).slice(2, 10),
    status: 'running',
    suggestion,
    overlayFs,
    abortController,
    messages: [],
    startTime,
    toolUseCount: 0,
  };

  // Run the speculative loop in the background
  //
  // 日本語
  // 先行実行のループをバックグラウンドで走らせます。
  logAgentLoopEntry(config, 'speculation');
  runSpeculativeLoop(config, state, cacheSafe, options?.model)
    .then(async (result) => {
      if (abortController.signal.aborted) {
        state.status = 'aborted';
        await overlayFs.cleanup();
        return;
      }
      if (state.status === 'running') {
        state.messages = result.messages;
        if (result.boundary) {
          state.boundary = result.boundary;
          state.status = 'boundary';
        } else {
          state.status = 'completed';
          // Generate pipelined suggestion for the next step
          //
          // 日本語
          // 次のステップの候補を先回りして生成します。
          if (!abortController.signal.aborted) {
            try {
              const next = await generatePipelinedSuggestion(
                config,
                suggestion,
                result.messages,
                abortController.signal,
                options?.model,
              );
              if (next && state.status === 'completed') {
                state.pipelinedSuggestion = next;
              }
            } catch {
              // Non-blocking — pipelined suggestion is optional
              //
              // 日本語
              // 次の候補は任意なので、完了を待ちません。
            }
          }
        }
      }
    })
    .catch(async () => {
      // Cleanup overlay on error (#16)
      //
      // 日本語
      // エラー時はオーバーレイを後片付けします（#16）。
      if (state.status === 'running') {
        state.status = 'aborted';
      }
      await overlayFs.cleanup();
    })
    .finally(() => {
      // Clean up parent signal listener (#20)
      //
      // 日本語
      // 親シグナルのリスナーを解除します（#20）。
      if (parentSignal && parentAbortHandler) {
        parentSignal.removeEventListener('abort', parentAbortHandler);
      }
    });

  return state;
}

// ---------------------------------------------------------------------------
// Speculative execution loop
// ---------------------------------------------------------------------------
//
// 日本語
// 先行実行のループです。

interface LoopResult {
  messages: Content[];
  boundary?: BoundaryInfo;
}

/**
 * One model round of the speculative loop, as the visible-text and
 * function-call parts the tool step consumes. With `unifiedAgentLoop` on, the
 * round runs on the shared loop's `Turn`-backed model round (chunks parsed in
 * `turn.ts`); off, it keeps the original raw-chunk parsing. Thought parts are
 * dropped either way. The tool step itself is unchanged.
 *
 * 日本語
 * 先行実行ループでモデルのラウンドを1回実行し、次のツール処理用に表示テキストと関数呼び出しの parts を返します。
 * unifiedAgentLoop が有効なら共有ループの Turn を使うモデルラウンドを実行し、turn.ts でチャンクを解析します。無効なら従来どおり生のチャンクを解析します。
 * どちらでも思考の parts は除外します。ツール処理には変更がありません。
 */
async function runSpeculationModelRound(
  config: Config,
  chat: LlmChat,
  model: string,
  parts: Part[],
  signal: AbortSignal | undefined,
): Promise<Part[]> {
  const modelParts: Part[] = [];
  if (config.isUnifiedAgentLoopEnabled?.('speculation') !== true) {
    const stream = await chat.sendMessageStream(
      model,
      { message: parts },
      'speculation',
    );
    for await (const event of stream) {
      if (signal?.aborted) break;
      if (event.type !== StreamEventType.CHUNK) continue;
      const response = event.value;
      const chunkParts = response.candidates?.[0]?.content?.parts ?? [];
      for (const part of chunkParts) {
        // Skip thought/reasoning parts — only capture visible text + function calls
        //
        // 日本語
        // 思考や推論の parts は飛ばし、表示するテキストと関数呼び出しだけを取り出します。
        if (part.text && !(part as Record<string, unknown>)['thought']) {
          modelParts.push({ text: part.text });
        }
        if (part.functionCall && part.functionCall.name) {
          modelParts.push({
            functionCall: {
              ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
              name: part.functionCall.name,
              args: part.functionCall.args,
            },
          });
        }
      }
    }
    return modelParts;
  }

  await runModelRound(
    // A failed request must reject so startSpeculation's catch sets `aborted`
    // and cleans the overlay, as the raw-chunk path does; without this the
    // Turn would surface the failure as an Error event and the round would
    // resolve empty, reporting `completed` (agent-core.ts uses the same option).
    //
    // 日本語
    // リクエストが失敗したときは Promise を拒否する必要があります。
    // 生のチャンクを扱う経路と同じように、startSpeculation の catch が aborted を設定してオーバーレイを後片付けします。
    // 拒否しないと Turn は Error イベントで失敗を伝えるため、
    // ラウンドは空で解決し completed を報告します。agent-core.ts も同じオプションを使います。
    turnModelRound(chat, model, { throwErrors: true }),
    {
      parts,
      promptId: 'speculation',
      options: { type: SendMessageType.UserQuery },
    },
    signal ?? new AbortController().signal,
    {
      onModelEvent: (event) => {
        if (
          event.type === LlmEventType.ModelFallback ||
          (event.type === LlmEventType.Retry && event.isContinuation !== true)
        ) {
          // A fresh restart (or a model switch) drops the abandoned attempt's
          // output. A continuation retry appends to what was already delivered,
          // so its text is kept; the parts are rebuilt from events here, so the
          // round's own call bookkeeping does not enter the tool step.
          //
          // 日本語
          // 最初からやり直す場合やモデルを切り替える場合は、打ち切った試行の出力を破棄します。
          // 続きから再試行する場合は配信済みの内容に追記するので、そのテキストを保持します。
          // ここでイベントから parts を組み直すため、
          // モデルラウンド自身が記録した呼び出し一覧はツール処理に渡しません。
          modelParts.length = 0;
          return;
        }
        if (event.type === LlmEventType.Content) {
          if (event.value) modelParts.push({ text: event.value });
        } else if (event.type === LlmEventType.ToolCallRequest) {
          const fc = event.functionCall;
          // Guard the raw name: the Turn fills a missing one with
          // 'undefined_tool_name', which the raw-chunk path would have dropped.
          //
          // 日本語
          // 生の名前を確認します。名前がなければ Turn は
          // 'undefined_tool_name' を補いますが、生のチャンクを扱う経路では除外される名前です。
          if (!fc?.name) return;
          const id = fc.id ?? event.value.callId;
          modelParts.push({
            functionCall: {
              ...(id ? { id } : {}),
              name: fc.name,
              args: fc.args ?? event.value.args,
            },
          });
        }
      },
    },
  );
  return modelParts;
}

async function runSpeculativeLoop(
  config: Config,
  state: SpeculationState,
  cacheSafe: import('../agents/forkedAgent.js').CacheSafeParams,
  modelOverride?: string,
): Promise<LoopResult> {
  const modelSelector =
    modelOverride ?? config.getFastModel() ?? cacheSafe.model;
  return runWithForkedChatModel(config, modelSelector, async (model) => {
    const chat = createForkedChat(config, cacheSafe);
    const approvalMode = config.getApprovalMode();
    const messages: Content[] = [];

    // Add the suggestion as the initial user message
    //
    // 日本語
    // 候補を最初のユーザーメッセージとして追加します。
    const userMsg: Content = {
      role: 'user',
      parts: [{ text: state.suggestion }],
    };
    messages.push(userMsg);

    for (let turn = 0; turn < MAX_SPECULATION_TURNS; turn++) {
      if (state.abortController?.signal.aborted) break;
      if (messages.length >= MAX_SPECULATION_MESSAGES) break;

      // Send user message for this turn
      //
      // 日本語
      // このターンのユーザーメッセージを送ります。
      const lastUserMsg = messages[messages.length - 1];
      const modelParts = await runSpeculationModelRound(
        config,
        chat,
        model,
        lastUserMsg.parts ?? [],
        state.abortController?.signal,
      );

      if (state.abortController?.signal.aborted) break;
      if (modelParts.length === 0) break;

      const modelMsg: Content = { role: 'model', parts: modelParts };
      messages.push(modelMsg);

      // Extract function calls from model response
      //
      // 日本語
      // モデルの応答から関数呼び出しを取り出します。
      const functionCalls = modelParts.filter(
        (p): p is Part & { functionCall: NonNullable<Part['functionCall']> } =>
          p.functionCall !== undefined,
      );

      if (functionCalls.length === 0) {
        // No tool calls — speculation complete (text-only response)
        //
        // 日本語
        // ツール呼び出しがなければ先行実行を完了します。応答はテキストだけです。
        break;
      }

      // Process each function call through the tool gate
      //
      // 日本語
      // 関数呼び出しごとに、ツール実行可否の判定を通します。
      let functionResponses: Part[] = [];
      const responseEntries: ToolResponseBudgetEntry[] = [];
      let hitBoundary = false;

      for (const part of functionCalls) {
        const fc = part.functionCall;
        const name = fc.name ?? '';
        const id = fc.id;
        const args = (fc.args ?? {}) as Record<string, unknown>;
        const toolRegistry = config.getToolRegistry();
        // Permission-deferred calls must use the normal scheduler approval
        // path; speculation deliberately bypasses that path.
        //
        // 日本語
        // 承認を保留した呼び出しには、通常のスケジューラーで承認を受ける必要があります。
        // 先行実行ではその承認処理を行いません。
        if (toolRegistry.isPermissionDeferred?.(name)) {
          hitBoundary = true;
          break;
        }
        const persistenceCallId =
          id ?? `${name}-${state.id}-${turn}-${responseEntries.length}`;
        let producerObserved = false;
        const observeProducer = (
          params: Omit<
            Parameters<typeof observeSpeculationProducer>[0],
            'config' | 'callId' | 'toolName'
          >,
        ) => {
          if (producerObserved) return;
          producerObserved = true;
          observeSpeculationProducer({
            ...params,
            config,
            callId: persistenceCallId,
            toolName: name,
          });
        };
        const gate = await evaluateToolCall(
          name,
          args,
          state.overlayFs!,
          approvalMode,
          config.getTargetDir?.(),
        );

        if (gate.action === 'boundary') {
          hitBoundary = true;
          break;
        }

        if (gate.action === 'redirect') {
          try {
            await rewritePathArgs(args, state.overlayFs!);
          } catch {
            // Path rewrite failed (e.g., absolute path outside cwd) — treat as boundary
            //
            // 日本語
            // cwd 外の絶対パスなどでパスを書き換えられなければ、そこで先行実行を打ち切ります。
            hitBoundary = true;
            break;
          }
        }

        // Execute the tool directly (bypassing CoreToolScheduler)
        // SECURITY: Only reaches here for read-only tools or writes gated by approvalMode
        //
        // 日本語
        // CoreToolScheduler を経由せず、ツールを直接実行します。
        // SECURITY として、この経路に到達するのは読み取り専用ツールと、approvalMode が許可する書き込みだけです。
        try {
          const tool = await toolRegistry.ensureTool(name);
          if (!tool) {
            const responsePart: Part = {
              functionResponse: {
                ...(id ? { id } : {}),
                name,
                response: { error: `Tool '${name}' not found` },
              },
            };
            observeProducer({
              knownNone: true,
              values: () => toolResultPartDiagnosticValues(responsePart),
            });
            functionResponses.push(responsePart);
            responseEntries.push({
              callId: persistenceCallId,
              toolName: name,
              responseParts: [responsePart],
            });
            continue;
          }

          const invocation = tool.build(args);
          const toolInvocationGuard = config.getToolInvocationGuard?.();
          if (toolInvocationGuard) {
            const invocationContext = getInvocationContext();
            const guardDecision = await evaluateToolInvocationGuard(
              toolInvocationGuard,
              {
                callId: persistenceCallId,
                toolName: canonicalToolName(name),
                args: invocation.params as Record<string, unknown>,
                signal: state.abortController!.signal,
                sessionId: config.getSessionId(),
                cwd: config.getTargetDir(),
                ...(invocationContext ? { invocationContext } : {}),
              },
            );
            if (state.abortController!.signal.aborted) {
              hitBoundary = true;
              break;
            }
            if (!guardDecision.allowed) {
              debugLogger.debug(
                `Speculative guard denial: ${guardDecision.reason}`,
              );
              hitBoundary = true;
              break;
            }
          }
          const result = await invocation.execute(
            state.abortController!.signal,
          );
          state.toolUseCount++;
          let resultArtifacts: ToolArtifact[] | undefined;
          let resultPersistedOutputFiles: string[] | undefined;
          try {
            resultArtifacts = result.artifacts;
          } catch {
            // Optional result metadata must not affect execution.
            //
            // 日本語
            // 任意の結果メタデータは実行に影響しないことを確認します。
          }
          try {
            resultPersistedOutputFiles = result.persistedOutputFiles;
          } catch {
            // Optional result metadata must not affect execution.
            //
            // 日本語
            // 任意の結果メタデータは実行に影響しないことを確認します。
          }

          observeProducer({
            persistedOutputFiles: resultPersistedOutputFiles,
            artifacts: resultArtifacts,
            values: () => [
              ...toolResultPartDiagnosticValues(result.llmContent),
              ...(shellResultText(result.returnDisplay) !== undefined
                ? [
                    {
                      representation: 'display' as const,
                      value: shellResultText(result.returnDisplay)!,
                    },
                  ]
                : []),
            ],
          });

          const convertedResponseParts = result.error
            ? convertToFunctionErrorResponse(
                name,
                id ?? '',
                result.llmContent,
                result.error.message,
                config,
              )
            : convertToFunctionResponse(
                name,
                id ?? '',
                result.llmContent,
                result,
                config,
              );
          const bridgedResponseParts = stripToolResultImages(
            convertedResponseParts,
          );
          const responseParts = id
            ? bridgedResponseParts
            : bridgedResponseParts.map((responsePart) => {
                if (!responsePart.functionResponse) {
                  return responsePart;
                }
                const { id: _id, ...functionResponse } =
                  responsePart.functionResponse;
                return { ...responsePart, functionResponse };
              });
          functionResponses.push(...responseParts);
          responseEntries.push({
            callId: persistenceCallId,
            toolName: name,
            responseParts,
            persistedOutputFiles: resultPersistedOutputFiles,
            artifacts: resultArtifacts,
          });
        } catch (error: unknown) {
          const responsePart: Part = {
            functionResponse: {
              ...(id ? { id } : {}),
              name,
              response: {
                error:
                  error instanceof Error
                    ? error.message
                    : 'Tool execution failed',
              },
            },
          };
          observeProducer({
            knownNone: true,
            values: () => toolResultPartDiagnosticValues(responsePart),
          });
          functionResponses.push(responsePart);
          responseEntries.push({
            callId: persistenceCallId,
            toolName: name,
            responseParts: [responsePart],
          });
        }
      }

      if (responseEntries.length > 0) {
        const finalized = await finalizeToolResponses(config, responseEntries);
        functionResponses = finalized.flatMap((entry) => entry.responseParts);
      }

      if (hitBoundary) {
        // Keep already-executed tool responses, strip unexecuted function calls
        // from model message, and add the partial responses we do have (#18)
        //
        // 日本語
        // 実行済みのツールの応答を残し、未実行の関数呼び出しをモデルメッセージから除きます。
        // 取得できた部分的な応答を追加します（#18）。
        if (functionResponses.length > 0) {
          // Some tools were executed before boundary — keep only the first N
          // functionCall parts (matching functionResponses.length) by order,
          // not by name, to handle duplicate tool names correctly.
          //
          // 日本語
          // 打ち切り前に一部のツールを実行していた場合、先頭から N 件の functionCall を残します。
          // N は functionResponses.length です。ツール名が重複していても正しく対応するよう、
          // 名前で照合せず順序に従って残します。
          let keptFunctionCalls = 0;
          const keptModelParts = modelParts.filter((p) => {
            if (!p.functionCall) return true;
            if (keptFunctionCalls < functionResponses.length) {
              keptFunctionCalls++;
              return true;
            }
            return false;
          });
          if (keptModelParts.length > 0) {
            messages[messages.length - 1] = {
              role: 'model',
              parts: keptModelParts,
            };
            // Add the tool results we have
            //
            // 日本語
            // 取得できたツール結果を追加します。
            messages.push({ role: 'user', parts: functionResponses });
          } else {
            messages.pop();
          }
        } else {
          // No tools were executed — remove the model message entirely
          //
          // 日本語
          // 実行したツールがなければ、モデルメッセージ自体を削除します。
          const textOnlyParts = modelParts.filter(
            (p) => p.functionCall === undefined,
          );
          if (textOnlyParts.length > 0) {
            messages[messages.length - 1] = {
              role: 'model',
              parts: textOnlyParts,
            };
          } else {
            messages.pop();
          }
        }

        return {
          messages,
          boundary: {
            type: 'boundary',
            detail: 'speculation_boundary',
            completedAt: Date.now(),
          },
        };
      }

      // Add tool results to history for next turn
      //
      // 日本語
      // 次のターンに備えて、ツール結果を履歴に追加します。
      if (functionResponses.length > 0) {
        const resultMsg: Content = { role: 'user', parts: functionResponses };
        messages.push(resultMsg);
      }
    }

    return { messages };
  });
}

// ---------------------------------------------------------------------------
// Accept speculation
// ---------------------------------------------------------------------------
//
// 日本語
// 先行実行の結果を採用します。

/**
 * Accept speculation results: copy overlay files to real filesystem and
 * return messages to inject into the main conversation.
 *
 * 日本語
 * オーバーレイのファイルを実ファイルシステムにコピーして先行実行の結果を採用します。
 * メインの会話に挿入するメッセージを返します。
 */
export async function acceptSpeculation(
  state: SpeculationState,
  llmClient: LlmClient,
): Promise<SpeculationResult> {
  const timeSavedMs = state.boundary
    ? Math.max(0, state.boundary.completedAt - state.startTime)
    : Math.max(0, Date.now() - state.startTime);

  try {
    // Copy overlay files to real filesystem
    //
    // 日本語
    // オーバーレイのファイルを実ファイルシステムへコピーします。
    const filesApplied = state.overlayFs
      ? await state.overlayFs.applyToReal()
      : [];

    // Ensure tool result pairing is complete before injection
    //
    // 日本語
    // 挿入前に、すべてのツール呼び出しに結果が対応していることを確認します。
    const cleanMessages = ensureToolResultPairing(state.messages);

    // Inject into main conversation
    //
    // 日本語
    // メインの会話に挿入します。
    for (const msg of cleanMessages) {
      await llmClient.addHistory(msg);
    }
    // The fork chat already reported these results; mark the replay so this
    // chat does not re-emit their injection events.
    //
    // 日本語
    // 分岐したチャットで結果は通知済みなので、履歴の再生としてマークします。
    // こうすると、このチャットでは挿入イベントを重ねて送信しません。
    llmClient.markToolResultsInjected(cleanMessages);

    state.status = 'completed';

    return {
      filesApplied,
      messages: cleanMessages,
      boundary: state.boundary,
      timeSavedMs,
      nextSuggestion: state.pipelinedSuggestion,
    };
  } finally {
    // Always cleanup overlay, even if applyToReal or addHistory throws
    //
    // 日本語
    // applyToReal や addHistory が例外を投げても、オーバーレイを必ず後片付けします。
    if (state.overlayFs) {
      await state.overlayFs.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Abort speculation
// ---------------------------------------------------------------------------
//
// 日本語
// 先行実行を中断します。

/**
 * Abort a running or completed speculation and clean up resources.
 *
 * 日本語
 * 実行中または完了済みの先行実行を中断し、リソースを後片付けします。
 */
export async function abortSpeculation(state: SpeculationState): Promise<void> {
  state.abortController?.abort();
  state.status = 'aborted';
  if (state.overlayFs) {
    await state.overlayFs.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Utility: ensure tool result pairing
// ---------------------------------------------------------------------------
//
// 日本語
// ツール呼び出しと結果の対応を確認する補助処理です。

/**
 * Ensure all functionCall parts have matching functionResponse parts.
 * If the last model message has unpaired function calls (boundary truncation),
 * remove those function call parts to keep the history API-legal.
 *
 * 日本語
 * すべての functionCall に対応する functionResponse があることを確認します。
 * 実行の打ち切りなどで最後のモデルメッセージに応答のない呼び出しが残っている場合は、
 * 履歴が API の要件を満たすよう、その functionCall を取り除きます。
 */
export function ensureToolResultPairing(messages: Content[]): Content[] {
  if (messages.length === 0) return messages;

  const result = [...messages];
  const lastMsg = result[result.length - 1];

  // If last message is model with function calls but no following user response
  //
  // 日本語
  // 最後が関数呼び出しを含むモデルメッセージで、その後にユーザー応答がない場合です。
  if (lastMsg.role === 'model' && lastMsg.parts) {
    const hasFunctionCalls = lastMsg.parts.some(
      (p) => p.functionCall !== undefined,
    );
    if (hasFunctionCalls) {
      const textParts = lastMsg.parts.filter(
        (p) => p.functionCall === undefined,
      );
      if (textParts.length > 0) {
        result[result.length - 1] = { role: 'model', parts: textParts };
      } else {
        result.pop();
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Pipelined suggestion generation
// ---------------------------------------------------------------------------
//
// 日本語
// 次の候補を先回りして生成します。

// Reuses SUGGESTION_PROMPT from suggestionGenerator.ts (imported above)
// to ensure pipelined suggestions have the same quality as initial suggestions.
//
// 日本語
// 上でインポートした suggestionGenerator.ts の SUGGESTION_PROMPT を再利用します。
// 先回りする候補も、最初の候補と同じ品質で生成できるようにします。

const PIPELINED_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    suggestion: {
      type: 'string',
      description:
        'The predicted next user input (2-12 words), or empty string.',
    },
  },
  required: ['suggestion'],
};

/**
 * Generate the next suggestion using the augmented context
 * (original conversation + user's suggestion + speculated messages).
 *
 * 日本語
 * 元の会話、ユーザーが採用する候補、先行実行のメッセージを合わせたコンテキストから次の候補を作ります。
 */
async function generatePipelinedSuggestion(
  config: Config,
  suggestionText: string,
  speculatedMessages: Content[],
  abortSignal: AbortSignal,
  modelOverride?: string,
): Promise<string | null> {
  try {
    // Build augmented prompt that includes the speculated context inline
    //
    // 日本語
    // 先行実行のコンテキストを埋め込んだ拡張プロンプトを組み立てます。
    const speculatedSummary = speculatedMessages
      .filter((m) => m.role === 'model')
      .flatMap((m) => m.parts ?? [])
      .map((p) => p.text ?? '')
      .filter(Boolean)
      .join('\n')
      .slice(0, 500);

    const augmentedPrompt = `The user just said: "${suggestionText}"
The assistant responded: ${speculatedSummary || '(tool calls executed)'}

${SUGGESTION_PROMPT}`;

    const cacheSafeParams = getCacheSafeParams(config.getSessionId());
    if (!cacheSafeParams) return null;
    const model = modelOverride ?? config.getFastModel();
    const resolvedModel = model ?? cacheSafeParams.model;
    const result = await runForkedAgent({
      config,
      userMessage: augmentedPrompt,
      cacheSafeParams,
      jsonSchema: PIPELINED_SCHEMA,
      ...(model !== undefined ? { model } : {}),
      abortSignal,
      preserveTools: resolvedModel === cacheSafeParams.model,
    });

    if (abortSignal.aborted) return null;

    let raw: string | null = null;
    if (result.jsonResult) {
      const val = result.jsonResult['suggestion'];
      raw = typeof val === 'string' ? val.trim() : null;
    } else if (result.text) {
      raw = result.text;
    }

    if (!raw) return null;
    if (getFilterReason(raw)) return null;

    return raw;
  } catch {
    return null;
  }
}
