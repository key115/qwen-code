/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ACP prompt 内容翻译：把 `session/prompt` 的 content blocks 翻成模型输入。
 *
 * 这是协议翻译，不是会话能力：@path 展开、绝对路径读取授权、embedded resource
 * 降级都要走 ACP 自己的 `session/request_permission`，ThreadManager 不感知 ACP
 * 的 content block 形状。
 *
 * 日本語
 * ACP プロンプト内容の変換: `session/prompt` の content block 群をモデル入力に変換する。
 *
 * これはプロトコルの変換であり、セッションの機能ではない: @path の展開、絶対パス読み取りの許可、
 * 埋め込みリソース（embedded resource）の格下げ（テキスト化）は、いずれも ACP 独自の
 * `session/request_permission` を通す必要がある。ThreadManager は ACP の content block の形を知らない。
 * 【補足】このファイルの役割: acpServer.ts の prompt()（session/prompt の処理）から resolveAcpPromptContent() が
 * 呼ばれ、戻り値の ModelInputContentBlock[] がユーザーメッセージ本文としてスレッドに投入される。
 * IDE でファイルを添付したり @ でファイルを参照したりすると、その内容を読み込んでプロンプトに埋め込む。
 * TUI の @ コマンド処理（atCommandProcessor）に相当するものを ACP 向けに実装したもの【推測】。
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Part } from '@google/genai';
import * as acp from '@agentclientprotocol/sdk';
import {
  BRAND_NAME,
  GLOB_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  REFERENCE_CONTENT_START,
  ToolConfirmationOutcome,
  getErrorMessage,
  isNodeError,
  isWithinRoot,
  processSingleFileContent,
  runLogger,
  type Config,
  type ModelInputContentBlock,
  type FilterFilesOptions,
} from '@qwen-code/core';
import { partsToContentBlocks } from './promptContent.js';
import { RequestPermissionResponseSchema } from './acpSupport.js';
import { z } from 'zod';

// 【補足】resolveAcpPromptContent の引数。
//   message: クライアントから届いた content block 配列（text / image / audio / resource_link / resource）
//   signal: キャンセル用の中断シグナル（AbortSignal）。glob 検索やファイル読み取りに渡す
//   config: セッション設定（作業ディレクトリ、権限モード、ツールレジストリ等）
//   sendUpdate: 警告などを agent_thought_chunk としてクライアントに見せるための送信関数
//   requestPermission: ワークスペース外ファイルの読み取り許可をユーザーに求める ACP 逆方向リクエスト
export interface AcpPromptContentParams {
  readonly message: acp.ContentBlock[];
  readonly signal: AbortSignal;
  readonly config: Config;
  readonly sendUpdate: (update: acp.SessionUpdate) => Promise<void>;
  readonly requestPermission: (
    request: acp.RequestPermissionRequest,
  ) => Promise<unknown>;
}

export async function resolveAcpPromptContent(
  params: AcpPromptContentParams,
): Promise<ModelInputContentBlock[]> {
  // 【補足】全体の処理の流れ:
  //   1. ACP の content block を Gemini 形式の Part に変換（file:// リンクは fileData、それ以外は @uri テキスト）
  //   2. ファイル参照も埋め込みリソースも無ければ、そのまま変換して返す（早期リターン）
  //   3. ファイル参照ごとに: 無視設定（.gitignore 等）の確認 → アクセス検証（ワークスペース外なら許可要求）→
  //      ワークスペース外は直接読み取り / ワークスペース内はディレクトリなら glob 化 → 見つからなければ glob で曖昧検索
  //   4. 参照を `@解決後パス` に置き換えたクエリ文字列を組み立てる
  //   5. read_file ツールで内容を読み、REFERENCE_CONTENT_START 区切りの後ろに「Content from @path:」として連結
  //   6. 直接読み取った内容・埋め込みリソースも同様に連結し、ModelInputContentBlock[] に変換して返す
  // `signal: abortSignal` は分割代入時の改名（params.signal をローカル変数 abortSignal として受け取る）。
  const { message, signal: abortSignal, config, sendUpdate } = params;
  const FILE_URI_SCHEME = 'file://';

  const embeddedContext: acp.EmbeddedResourceResource[] = [];

  // 【補足】part.type で分岐する判別可能なユニオン型（discriminated union）の switch。
  // case ごとに TS が part の型を自動で絞り込むため、part.text や part.mimeType に安全にアクセスできる。
  // 音声（audio）は未対応なので JSON-RPC の invalidParams エラーとしてクライアントに返す。
  // 埋め込みリソース（resource）は内容を embeddedContext に退避し、本文中には @uri だけを残す。
  const parts = message.map((part) => {
    switch (part.type) {
      case 'text':
        return { text: part.text };
      case 'image':
        return {
          inlineData: {
            mimeType: part.mimeType,
            data: part.data,
          },
        };
      case 'audio':
        throw acp.RequestError.invalidParams(
          { mimeType: part.mimeType },
          `Audio prompts are not supported by the selected ${BRAND_NAME} runtime.`,
        );
      case 'resource_link': {
        if (part.uri.startsWith(FILE_URI_SCHEME)) {
          return {
            fileData: {
              mimeType: part.mimeType ?? undefined,
              name: part.name,
              fileUri: part.uri.slice(FILE_URI_SCHEME.length),
            },
          };
        }
        return { text: `@${part.uri}` };
      }
      case 'resource': {
        embeddedContext.push(part.resource);
        return { text: `@${part.resource.uri}` };
      }
      // 【補足】網羅性チェック（exhaustiveness check）: 全 case を処理済みなら part は never 型になる。
      // ACP SDK に新しいブロック種別が追加されると、ここでコンパイルエラーになり対応漏れに気付ける。
      default: {
        const unreachable: never = part;
        throw new Error(`Unexpected chunk type: '${unreachable}'`);
      }
    }
  });

  const atPathCommandParts = parts.filter((part) => 'fileData' in part);

  if (atPathCommandParts.length === 0 && embeddedContext.length === 0) {
    return partsToContentBlocks(parts);
  }

  // 【補足】作業用の状態:
  //   atPathToResolvedSpecMap: 元の参照パス → 解決後のパス指定（ディレクトリなら `dir/**`、glob で見つけた相対パス等）
  //   pathSpecsToRead: read_file ツールで後から読むパス指定
  //   ignoredPaths: 無視設定により読み飛ばしたパス（デバッグログ用）
  //   directContents: ワークスペース外などで、この関数内で直接読んだ内容（文字列またはバイナリ Part）や警告文
  const atPathToResolvedSpecMap = new Map<string, string>();

  const fileDiscovery = config.getFileService();
  const fileFilteringOptions: FilterFilesOptions =
    config.getFileFilteringOptions();

  const pathSpecsToRead: string[] = [];
  const ignoredPaths: string[] = [];
  const directContents: Array<{
    spec: string;
    content?: string;
    part?: Part;
  }> = [];

  const toolRegistry = config.getToolRegistry();
  const globTool = toolRegistry.getTool(GLOB_TOOL_NAME);

  for (const atPathPart of atPathCommandParts) {
    const pathName = atPathPart.fileData!.fileUri;
    if (fileDiscovery.shouldIgnoreFile(pathName, fileFilteringOptions)) {
      ignoredPaths.push(pathName);
      runLogger.warn(`Path ${pathName} is ignored and will be skipped.`);
      continue;
    }
    // 【補足】currentPathSpec: 最終的に使うパス指定 / resolvedSuccessfully: 解決できたか /
    // readDirectly: この関数内で直接読み取り済み（read_file ツールでの再読み込みは不要）か
    let currentPathSpec = pathName;
    let resolvedSuccessfully = false;
    let readDirectly = false;
    try {
      const absolutePath = path.resolve(config.getTargetDir(), pathName);

      let validationError = config.validatePathAccess(absolutePath, 'read');

      // 【補足】アクセス検証に失敗し、かつワークスペース外のパスの場合だけ救済措置を取る:
      //   - 自動承認系の権限モード（auto / acceptEdits / yolo）なら、読み取り専用パスとして黙って追加し許可する
      //   - それ以外は、ファイルであれば ACP の request_permission でユーザーに「1 回だけ許可 / 拒否」を尋ねる
      //     （ツール呼び出しではないので、合成した toolCallId でダイアログを出す）
      // 拒否された場合は警告文を directContents に入れ、モデルにも「ユーザーが拒否した」と伝える。
      if (
        validationError &&
        !isWithinRoot(absolutePath, config.getTargetDir())
      ) {
        const currentMode = config.getPermissionMode();
        const isEffectiveAutoMode =
          currentMode === 'auto' ||
          currentMode === 'acceptEdits' ||
          currentMode === 'yolo';
        if (isEffectiveAutoMode) {
          config.getWorkspaceContext().addReadOnlyPath(absolutePath);
          validationError = null;
        } else {
          try {
            const stats = await fs.stat(absolutePath);
            if (stats.isFile()) {
              const syntheticCallId = `resolve-prompt-${pathName}-${randomUUID()}`;
              const request: acp.RequestPermissionRequest = {
                sessionId: config.getSessionId(),
                options: [
                  {
                    optionId: ToolConfirmationOutcome.ProceedOnce,
                    name: 'Allow once',
                    kind: 'allow_once',
                  },
                  {
                    optionId: ToolConfirmationOutcome.Cancel,
                    name: 'Deny',
                    kind: 'reject_once',
                  },
                ] as acp.PermissionOption[],
                toolCall: {
                  toolCallId: syntheticCallId,
                  status: 'pending',
                  title: `Allow access to absolute path: ${pathName}`,
                  content: [
                    {
                      type: 'content',
                      content: {
                        type: 'text',
                        text: `The Agent needs access to read an attached file outside your workspace: ${pathName}`,
                      },
                    },
                  ],
                  locations: [],
                  kind: 'read',
                },
              };

              // 【補足】クライアントの応答は外部入力なので zod スキーマで実行時検証する。
              // outcome が 'cancelled'（ダイアログが閉じられた等）なら拒否扱い。
              // それ以外は optionId が ToolConfirmationOutcome の値であることを検証してから比較する。
              const output = RequestPermissionResponseSchema.parse(
                await params.requestPermission(request),
              );

              const outcome =
                output.outcome.outcome === 'cancelled'
                  ? ToolConfirmationOutcome.Cancel
                  : z
                      .nativeEnum(ToolConfirmationOutcome)
                      .parse(output.outcome.optionId);

              if (outcome === ToolConfirmationOutcome.ProceedOnce) {
                config.getWorkspaceContext().addReadOnlyPath(absolutePath);
                validationError = null;
              } else {
                debug(config, `Direct read authorization denied for ${pathName}`);
                directContents.push({
                  spec: pathName,
                  content: `[Warning: Access to absolute path \`${pathName}\` denied by user.]`,
                });
                continue;
              }
            }
          } catch (error) {
            debug(
              config,
              `Failed to request permission for absolute attachment ${pathName}: ${getErrorMessage(error)}`,
            );
            await sendUpdate({
              sessionUpdate: 'agent_thought_chunk',
              content: {
                type: 'text',
                text: `Warning: Failed to display permission dialog for \`${absolutePath}\`. Error: ${getErrorMessage(error)}`,
              },
            });
          }
        }
      }

      // 【補足】アクセス可能になった場合の読み取り経路:
      //   - 絶対パス指定またはワークスペース外: read_file ツールは使わず processSingleFileContent で直接読む
      //     （read_file ツール側の検証で再び弾かれないようにするため【推測】）。画像等は inlineData の Part として保持、
      //     テキストが長すぎて切り詰められた場合は警告を先頭に付ける。
      //   - ワークスペース内の相対パス: ディレクトリなら `dir/**` の glob 指定に変換して、後段で read_file に渡す。
      if (!validationError) {
        if (
          (path.isAbsolute(pathName) ||
            !isWithinRoot(absolutePath, config.getTargetDir())) &&
          !readDirectly
        ) {
          try {
            const stats = await fs.stat(absolutePath);
            if (stats.isFile()) {
              const fileReadResult = await processSingleFileContent(
                absolutePath,
                config.getTargetDir(),
                config.getFileSystemService(),
              );

              if (!fileReadResult.error) {
                if (
                  typeof fileReadResult.llmContent === 'object' &&
                  'inlineData' in fileReadResult.llmContent
                ) {
                  directContents.push({
                    spec: pathName,
                    part: fileReadResult.llmContent,
                  });
                } else if (typeof fileReadResult.llmContent === 'string') {
                  let contentToPush = fileReadResult.llmContent;
                  if (fileReadResult.isTruncated) {
                    contentToPush = `[WARNING: This file was truncated]\n\n${contentToPush}`;
                  }
                  directContents.push({
                    spec: pathName,
                    content: contentToPush,
                  });
                }
                readDirectly = true;
                resolvedSuccessfully = true;
              } else {
                debug(
                  config,
                  `Direct read failed for absolute path ${pathName}: ${fileReadResult.error}`,
                );
                await sendUpdate({
                  sessionUpdate: 'agent_thought_chunk',
                  content: {
                    type: 'text',
                    text: `Warning: file read failed for \`${pathName}\`. Reason: ${fileReadResult.error}`,
                  },
                });
                continue;
              }
            }
          } catch (error) {
            debug(
              config,
              `File stat/access error for absolute path ${pathName}: ${getErrorMessage(error)}`,
            );
            await sendUpdate({
              sessionUpdate: 'agent_thought_chunk',
              content: {
                type: 'text',
                text: `Warning: file access failed for \`${pathName}\`. Reason: ${getErrorMessage(error)}`,
              },
            });
            continue;
          }
        }

        if (!readDirectly) {
          const stats = await fs.stat(absolutePath);
          if (stats.isDirectory()) {
            currentPathSpec = pathName.endsWith('/')
              ? `${pathName}**`
              : `${pathName}/**`;
            debug(
              config,
              `Path ${pathName} resolved to directory, using glob: ${currentPathSpec}`,
            );
          } else {
            debug(config, `Path ${pathName} resolved to file: ${currentPathSpec}`);
          }
          resolvedSuccessfully = true;
        }
      } else {
        debug(config, `Path ${pathName} access disallowed: ${validationError}.`);
        await sendUpdate({
          sessionUpdate: 'agent_thought_chunk',
          content: {
            type: 'text',
            text: `Warning: skipping access to \`${pathName}\`. Reason: ${validationError}`,
          },
        });
      }
    } catch (error) {
      // 【補足】fs.stat がファイル無し（ENOENT）で失敗した場合、再帰的ファイル検索が有効なら
      // glob ツールで `**/*<名前>*` を検索し、最初にヒットしたファイルを相対パスで採用する
      // （例: `@client.ts` → `packages/core/src/core/client.ts`）。
      // glob ツールの出力は 1 行目が見出し、2 行目以降がヒットした絶対パスという前提で lines[1] を使っている。
      if (isNodeError(error) && error.code === 'ENOENT') {
        if (config.getEnableRecursiveFileSearch() && globTool) {
          debug(
            config,
            `Path ${pathName} not found directly, attempting glob search.`,
          );
          try {
            const globResult = await globTool.buildAndExecute(
              {
                pattern: `**/*${pathName}*`,
                path: config.getTargetDir(),
              },
              abortSignal,
            );
            if (
              globResult.llmContent &&
              typeof globResult.llmContent === 'string' &&
              !globResult.llmContent.startsWith('No files found') &&
              !globResult.llmContent.startsWith('Error:')
            ) {
              const lines = globResult.llmContent.split('\n');
              if (lines.length > 1 && lines[1]) {
                const firstMatchAbsolute = lines[1].trim();
                currentPathSpec = path.relative(
                  config.getTargetDir(),
                  firstMatchAbsolute,
                );
                debug(
                  config,
                  `Glob search for ${pathName} found ${firstMatchAbsolute}, using relative path: ${currentPathSpec}`,
                );
                resolvedSuccessfully = true;
              } else {
                debug(
                  config,
                  `Glob search for '**/*${pathName}*' did not return a usable path.`,
                );
              }
            } else {
              debug(
                config,
                `Glob search for '**/*${pathName}*' found no files or an error.`,
              );
            }
          } catch (globError) {
            runLogger.error(
              `Error during glob search for ${pathName}: ${getErrorMessage(globError)}`,
            );
          }
        }
      } else {
        runLogger.error(
          `Error stating path ${pathName}. Path ${pathName} will be skipped.`,
        );
      }
    }
    if (resolvedSuccessfully) {
      if (!readDirectly) {
        pathSpecsToRead.push(currentPathSpec);
      }
      atPathToResolvedSpecMap.set(pathName, currentPathSpec);
    }
  }

  // 【補足】ユーザーの元のプロンプト文を再構成する。テキストはそのまま連結し、ファイル参照は `@解決後パス` に置き換える。
  // 直前がテキストや解決済み参照で、末尾が空白でなければ区切りの空白を補う（`see@foo.ts` のように連結されないように）。
  let initialQueryText = '';
  for (let i = 0; i < parts.length; i++) {
    const chunk = parts[i];
    if ('text' in chunk) {
      initialQueryText += chunk.text;
    } else {
      const resolvedSpec =
        chunk.fileData && atPathToResolvedSpecMap.get(chunk.fileData.fileUri);
      if (
        i > 0 &&
        initialQueryText.length > 0 &&
        !initialQueryText.endsWith(' ') &&
        resolvedSpec
      ) {
        const prevPart = parts[i - 1];
        if (
          'text' in prevPart ||
          ('fileData' in prevPart &&
            atPathToResolvedSpecMap.has(prevPart.fileData!.fileUri))
        ) {
          initialQueryText += ' ';
        }
      }
      if (resolvedSpec) {
        initialQueryText += `@${resolvedSpec}`;
      } else {
        if (
          i > 0 &&
          initialQueryText.length > 0 &&
          !initialQueryText.endsWith(' ') &&
          !chunk.fileData?.fileUri.startsWith(' ')
        ) {
          initialQueryText += ' ';
        }
        if (chunk.fileData?.fileUri) {
          initialQueryText += `@${chunk.fileData.fileUri}`;
        }
      }
    }
  }
  initialQueryText = initialQueryText.trim();
  if (ignoredPaths.length > 0) {
    debug(
      config,
      `Ignored ${ignoredPaths.length} files: ${ignoredPaths.join(', ')}`,
    );
  }

  // 【補足】モデルに送る Part の組み立て。先頭が再構成したクエリ文、続いて添付画像（inlineData）。
  const processedQueryParts: Part[] = [{ text: initialQueryText }];
  for (const part of parts) {
    if ('inlineData' in part) {
      processedQueryParts.push(part);
    }
  }

  if (
    pathSpecsToRead.length === 0 &&
    embeddedContext.length === 0 &&
    directContents.length === 0
  ) {
    runLogger.warn('No valid file paths found in @ commands to read.');
    return partsToContentBlocks([{ text: initialQueryText }]);
  }

  // 【補足】参照ファイルの内容を read_file ツールで読み込んで連結する。REFERENCE_CONTENT_START は
  // 「ここから下は参照ファイルの内容」という区切りのマーカー文字列（Core で定義。履歴表示などで本文と区別するのに使う）。
  // executeWithContext があればそれを優先し、無ければ従来の execute(signal) を使う（`?.()` は存在する場合だけ呼ぶ）。
  // 読み取り失敗は警告ログだけ出して、そのファイルを飛ばす（プロンプト全体は失敗させない）。
  if (pathSpecsToRead.length > 0) {
    processedQueryParts.push({ text: `\n${REFERENCE_CONTENT_START}` });

    for (const pathSpec of pathSpecsToRead) {
      const absolutePath = path.resolve(config.getTargetDir(), pathSpec);
      try {
        const readFileTool = toolRegistry.getTool(READ_FILE_TOOL_NAME);
        if (!readFileTool) {
          runLogger.warn(`Skipping @${pathSpec}: Read tool is unavailable`);
          continue;
        }
        const readContext = { signal: abortSignal, config };
        const invocation = readFileTool.build(
          { file_path: absolutePath },
          readContext,
        );
        const result = await (invocation.executeWithContext?.(readContext) ??
          invocation.execute(abortSignal));

        if (result.error) {
          runLogger.warn(
            `Error reading file ${pathSpec}: ${result.error.message}`,
          );
          continue;
        }

        processedQueryParts.push({
          text: `\nContent from @${pathSpec}:\n`,
        });

        if (typeof result.llmContent === 'string') {
          processedQueryParts.push({ text: result.llmContent });
        } else if (Array.isArray(result.llmContent)) {
          for (const part of result.llmContent) {
            if (typeof part === 'string') {
              processedQueryParts.push({ text: part });
            } else {
              processedQueryParts.push(part);
            }
          }
        }
      } catch (error: unknown) {
        runLogger.warn(
          `Error reading file ${pathSpec}: ${getErrorMessage(error)}`,
        );
      }
    }
  }

  // 【補足】直接読み取った内容（ワークスペース外ファイルや拒否時の警告文）を連結する。区切りマーカーが未出力なら先に出す。
  if (directContents.length > 0) {
    const hasReferenceStart = processedQueryParts.some(
      (p) =>
        'text' in p &&
        typeof p.text === 'string' &&
        p.text.includes(REFERENCE_CONTENT_START),
    );
    if (!hasReferenceStart) {
      processedQueryParts.push({ text: `\n${REFERENCE_CONTENT_START}` });
    }
    for (const item of directContents) {
      processedQueryParts.push({
        text: `\nContent from @${item.spec}:\n`,
      });
      if (item.content) {
        processedQueryParts.push({ text: item.content });
      } else if (item.part) {
        processedQueryParts.push(item.part);
      }
    }
  }

  // 【補足】クライアントが本文ごと埋め込んできたリソース（エディタの選択範囲や未保存バッファ等）を連結する。
  // テキストならそのまま、バイナリ（blob）はモデルに見せられないため警告文に置き換える。
  if (embeddedContext.length > 0) {
    processedQueryParts.push({
      text: '\n--- Content from referenced context ---',
    });

    for (const contextPart of embeddedContext) {
      processedQueryParts.push({
        text: `\nContent from @${contextPart.uri}:\n`,
      });
      if ('text' in contextPart) {
        processedQueryParts.push({ text: contextPart.text });
      } else {
        processedQueryParts.push({
          text: `[Warning: embedded binary resource \`${contextPart.uri}\` could not be represented as model-visible text.]`,
        });
      }
    }
  }

  return partsToContentBlocks(processedQueryParts);
}

// 【補足】デバッグモード（--debug）のときだけ警告レベルでログを出す小さなヘルパー。
function debug(config: Config, msg: string): void {
  if (config.getDebugMode()) {
    runLogger.warn(msg);
  }
}
