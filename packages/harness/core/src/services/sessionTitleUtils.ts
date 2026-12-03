/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BusinessInfo } from '../qoder/business-info.js';
import { createQueryBusinessInfo } from '../core/agent-lifecycle-state.js';

import type { Config } from '../config/config.js';
import type { TranscriptWriterHandle } from './transcript/writer-handle.js';
import { runLogger } from '../utils/runLogger.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import type { Message } from '../protocol/transcript/message.js';
import { getAssistantTextBlocks } from '../protocol/transcript/message-utils.js';
import {
  extractSessionTitleText,
  getSessionTitleUserText,
} from './sessionTitleText.js';
import { beginResumeRead } from './transcript/resume-read-budget.js';
import { SessionTitleService } from './sessionTitleService.js';

// 【補足】このファイルの役割: セッション（会話）のタイトルを LLM に自動生成させ、トランスクリプト
// （会話ログファイル）に「AI タイトル」として保存するための高水準ユーティリティ。
// - generateSessionTitleForCurrentSession(): ローカル TUI の現在セッション用。
//   packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts から呼ばれる。
// - generateRemoteSessionTitleForMessages(): リモート操作（Remote Control）用。保存はせず文字列を返す。
//   packages/harness/cli/src/ui/session/localTuiSessionAdapter.ts から呼ばれる。
// - resolveTitleBusiness(): タイトル生成 LLM 呼び出しの「業務情報（BusinessInfo: 課金・計測用の
//   リクエスト ID やモデル種別）」を、どのユーザーメッセージに紐づけるか決める。
//   packages/harness/cli/src/thread-manager/thread-session/handlers/metaHandlers.ts からも呼ばれる。
// 実際の LLM 呼び出しとタイトル検証は sessionTitleService.ts / sessionTitleValidation.ts が担当する。

// 【補足】リモート用タイトルの最大単語数。
const REMOTE_AI_TITLE_MAX_WORDS = 8;
// 【補足】Remote Control 接続時にシステムが自動挿入する assistant メッセージの本文。
// 本物のモデル応答ではないので、タイトル生成の判定材料から除外するために使う。
const REMOTE_CONTROL_CONNECTED_ASSISTANT_TEXT = 'Remote Control Connected';

// 【補足】onTitleWritten コールバックに渡す「タイトルの出どころ」。
// TypeScript の文字列リテラル型のユニオン（Java の enum に近いが、実体はただの文字列）。
// - 'fresh-ai': 今回 LLM が新しく生成して保存したタイトル
// - 'existing-ai': 以前に AI が付けたタイトルが既にあり、それを再通知しただけ
// - 'existing-custom': ユーザーが手動で付けたタイトル（最優先。AI は上書きしない）
export type AiTitleOrigin = 'fresh-ai' | 'existing-ai' | 'existing-custom';

// 【補足】「Remote Control Connected」だけを含むシステム由来の assistant メッセージかを判定する。
// `Extract<Message, { type: 'assistant' }>` は、ユニオン型 Message のうち type が 'assistant' の
// 型だけを取り出すユーティリティ型（Java でいうサブクラスへのダウンキャスト済みの型に相当）。
function isKnownSyntheticAssistantMessage(
  message: Extract<Message, { type: 'assistant' }>,
): boolean {
  const textBlocks = getAssistantTextBlocks(message);
  return (
    message.message.content.length === 1 &&
    textBlocks.length === 1 &&
    textBlocks[0] === REMOTE_CONTROL_CONNECTED_ASSISTANT_TEXT
  );
}

// 【補足】タイトル生成の材料として使ってよい「本物のモデル応答」かを判定する型ガード（type guard）。
// 戻り値型 `message is ...` により、true のとき呼び出し側で message が assistant 型に絞り込まれる
// （Java の instanceof + キャストを 1 回で行うイメージ）。
// メタ情報（isMeta）、仮想メッセージ（isVirtual）、トランスクリプト表示専用、合成メッセージは除外する。
export function isTitleEligibleAssistantMessage(
  message: Message,
): message is Extract<Message, { type: 'assistant' }> {
  return (
    message.type === 'assistant' &&
    message.isMeta !== true &&
    message.isVirtual !== true &&
    message.isVisibleInTranscriptOnly !== true &&
    !isKnownSyntheticAssistantMessage(message)
  );
}

export function hasTitleEligibleAssistantMessage(
  messages: readonly Message[],
): boolean {
  return messages.some(isTitleEligibleAssistantMessage);
}

// 【補足】generateSessionTitleForCurrentSession() の引数オブジェクト。
// `?` 付きのプロパティは省略可能（undefined になりうる）。
export interface GenerateSessionTitleArgs {
  // 【補足】課金・計測用の業務情報。省略時は resolveTitleBusiness() で会話から推定する。
  businessInfo?: Readonly<BusinessInfo>;
  config: Config;
  // 【補足】タイトルを書き込む先のトランスクリプト（会話ログ）ライター。
  writer: TranscriptWriterHandle;
  /**
   * Generate from the submitted prompt immediately, before the first model
   * response is available. When omitted, the persisted conversation is used.
   *
   * 日本語
   * 最初のモデル応答を待たず、送信されたプロンプトから即座にタイトルを生成する。
   * 省略した場合は、保存済みの会話履歴を材料にする。
   */
  description?: string;
  /** Required when generating from the persisted conversation. （保存済み会話から生成する場合は必須） */
  // 【補足】送信時点での会話ツリーの末端（leaf）メッセージ UUID。読み直したときに末端が
  // 進んでいれば「すでに次のやりとりが始まっている」とみなし、古い状態での生成をやめる。
  leafUuidAtSubmit?: string;
  // 【補足】中断シグナル（AbortSignal）。ユーザーがキャンセルしたら LLM 呼び出しも止まる。
  signal: AbortSignal;
  // 【補足】true なら既存の AI タイトルを上書きして再生成する（既定は false）。
  allowOverwriteAiTitle?: boolean;
  // 【補足】タイトルが確定したときに UI へ通知するコールバック。
  onTitleWritten?: (title: string, origin: AiTitleOrigin) => void;
}

// 【補足】現在のローカルセッションに AI タイトルを付けるメイン処理。
// 処理の流れ:
//  1. writer と config のセッション ID が一致するか確認（別セッションに切り替わっていたら中止）
//  2. トランスクリプトを読み、手動タイトル（custom）があればそれを通知して終了
//  3. 既存 AI タイトルがあり上書き不可ならそれを通知して終了
//  4. description が無ければ会話履歴を材料にする。会話が進んでいる／モデル応答が無いなら中止
//  5. 業務情報を解決し、SessionTitleService で LLM にタイトルを生成させる
//  6. 生成中に別経路でタイトルが付いていないか再読込して確認（競合回避）
//  7. 中断・セッション変更が無ければトランスクリプトに書き込み、onTitleWritten で通知
// 例外は握りつぶして warn ログに出すだけ（タイトル生成失敗で本来の会話を壊さないため）。
export async function generateSessionTitleForCurrentSession(
  args: GenerateSessionTitleArgs,
): Promise<void> {
  const {
    config,
    writer,
    description,
    leafUuidAtSubmit,
    signal,
    allowOverwriteAiTitle = false,
    onTitleWritten,
  } = args;
  const sessionId = writer.getSessionId();
  const sessionPath = writer.getSessionFilePath();
  const promptDescription = description?.trim();

  try {
    if (sessionId !== config.getSessionId()) {
      runLogger.debug(
        `[SessionTitle] Writer/config sessionId mismatch (writer=${sessionId}, config=${config.getSessionId()}); skipping`,
      );
      return;
    }

    const repository = config.getTranscriptStore().repository();
    // Each read owns a short lease; never hold process admission over an LLM call.
    // 各読み込みは短いリース（借用期間）だけを持つ。LLM 呼び出しの間ずっとプロセスの
    // 入場許可（admission）を握り続けてはならない。
    // 【補足】beginResumeRead() はトランスクリプト読み込みの同時実行数を制限する仕組み。
    // 読み込みごとに取得→finally で必ず finish() して解放するので、時間のかかる LLM 呼び出し中に
    // 他の読み込みをブロックしない。'flush-pending' は書き込み待ちのデータを反映してから読む指定。
    const readTitleState = async () => {
      const attempt = await beginResumeRead({ signal });
      try {
        return await repository.readForResume(sessionPath, {
          sessionId,
          attempt,
          consistency: 'flush-pending',
        });
      } finally {
        attempt.finish();
      }
    };
    const initialLoad = await readTitleState();
    // 【補足】トランスクリプトもプロンプトも無ければ材料が無いので何もしない。
    if (!initialLoad && !promptDescription) {
      return;
    }

    const existingCustomTitle =
      initialLoad?.metadata.customTitles.get(sessionId);
    if (existingCustomTitle) {
      runLogger.debug(
        `[SessionTitle] Session ${sessionId} has custom title: "${existingCustomTitle}"; publishing without regenerating`,
      );
      onTitleWritten?.(existingCustomTitle, 'existing-custom');
      return;
    }

    const existingAiTitle = initialLoad?.metadata.aiTitles.get(sessionId);
    if (existingAiTitle && !allowOverwriteAiTitle) {
      runLogger.debug(
        `[SessionTitle] Session ${sessionId} already ai-titled: "${existingAiTitle}"; publishing without regenerating`,
      );
      onTitleWritten?.(existingAiTitle, 'existing-ai');
      return;
    }

    // 【補足】プロンプト（description）が無い場合のみ、保存済み会話を材料にする。
    // 送信時の leaf と現在の leaf が違えば、会話がすでに先へ進んでいるので古い材料で生成しない。
    let messages: readonly Message[] | undefined;
    if (!promptDescription) {
      const currentLeafUuid = initialLoad?.writerState.mainParentUuid;
      if (
        !leafUuidAtSubmit ||
        !currentLeafUuid ||
        currentLeafUuid !== leafUuidAtSubmit
      ) {
        runLogger.debug(
          `[SessionTitle] Leaf advanced for ${sessionId} (saw=${currentLeafUuid}, expected=${leafUuidAtSubmit}); skipping`,
        );
        return;
      }

      messages = initialLoad.messages;
      if (messages.length === 0) {
        runLogger.debug(
          `[SessionTitle] No messages available for ${sessionId}; skipping`,
        );
        return;
      }
      if (!hasTitleEligibleAssistantMessage(messages)) {
        runLogger.debug(
          `[SessionTitle] No model assistant response for ${sessionId}; skipping`,
        );
        return;
      }
    }

    const businessInfo =
      args.businessInfo ??
      (await resolveTitleBusiness(
        sessionId,
        messages ?? initialLoad?.messages ?? [],
      ));
    if (!businessInfo) return;

    // 【補足】sessionIdContext.run() は AsyncLocalStorage 的な仕組みで、コールバック内の非同期処理
    // 全体に「現在のセッション ID」を暗黙に引き継ぐ（Java の ThreadLocal に近いが async 境界を越える）。
    // `...(cond ? {a} : {b})` はスプレッド構文で、description と messages のどちらか一方だけを渡す。
    // `messages!` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
    const titleService = new SessionTitleService(config);
    const title = await sessionIdContext.run(sessionId, () =>
      titleService.generateTitle({
        sessionId,
        businessInfo,
        ...(promptDescription
          ? { description: promptDescription }
          : { messages: messages! }),
        signal,
        currentModel: config.getModel(),
        getModelPolicy: config.getModelPolicy,
      }),
    );
    if (!title) {
      runLogger.debug(
        `[SessionTitle] Title service returned empty for ${sessionId}`,
      );
      return;
    }

    // 【補足】LLM 呼び出しは時間がかかるため、その間にユーザーが手動タイトルを付けたり、
    // 別の生成処理が AI タイトルを書いたりしている可能性がある。書き込み直前に読み直して確認する。
    const freshLoad = await readTitleState();
    if (
      freshLoad?.metadata.customTitles.has(sessionId) ||
      (!allowOverwriteAiTitle && freshLoad?.metadata.aiTitles.has(sessionId))
    ) {
      runLogger.debug(
        `[SessionTitle] Concurrent title landed for ${sessionId}; skipping`,
      );
      return;
    }

    if (signal.aborted || sessionId !== config.getSessionId()) {
      runLogger.debug(
        `[SessionTitle] Aborted or session changed before write for ${sessionId}; skipping`,
      );
      return;
    }

    await writer.recordAiTitle(title);
    runLogger.debug(
      `[SessionTitle] Saved ai-title for ${sessionId}: "${title}"`,
    );
    onTitleWritten?.(title, 'fresh-ai');
  } catch (error) {
    runLogger.warn(
      `[SessionTitle] Error generating title: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// 【補足】generateRemoteSessionTitleForMessages() の引数。
export interface GenerateRemoteSessionTitleArgs {
  businessInfo?: Readonly<BusinessInfo>;
  config: Config;
  messages: readonly Message[];
}

// 【補足】Remote Control（外部クライアントからの遠隔操作）向けにタイトルを生成して返す。
// ローカル版と違いトランスクリプトへは書き込まず、生成結果の文字列（失敗時は null）を返すだけ。
// user メッセージと本物の assistant 応答だけに絞って LLM に渡し、単語数を 8 以下・試行 1 回に
// 制限している（リモート側の応答を待たせないため【推測】）。
export async function generateRemoteSessionTitleForMessages({
  config,
  messages,
  businessInfo,
}: GenerateRemoteSessionTitleArgs): Promise<string | null> {
  try {
    const sessionId = config.getSessionId();
    if (!hasTitleEligibleAssistantMessage(messages)) {
      runLogger.debug(
        '[RemoteSessionTitle] skipped: no model assistant response',
      );
      return null;
    }

    const titleMessages = messages.filter(
      (message) =>
        message.type === 'user' || isTitleEligibleAssistantMessage(message),
    );
    if (titleMessages.length === 0) {
      runLogger.debug(
        '[RemoteSessionTitle] skipped: no user/assistant messages',
      );
      return null;
    }

    const parentBusinessInfo =
      businessInfo ?? (await resolveTitleBusiness(sessionId, titleMessages));
    if (!parentBusinessInfo) return null;

    const titleService = new SessionTitleService(config);
    const title = await sessionIdContext.run(sessionId, () =>
      titleService.generateTitle({
        sessionId,
        messages: titleMessages,
        businessInfo: parentBusinessInfo,
        promptId: 'remote-title-generation',
        maxWords: REMOTE_AI_TITLE_MAX_WORDS,
        maxAttempts: 1,
        currentModel: config.getModel(),
        getModelPolicy: config.getModelPolicy,
      }),
    );

    if (!title) {
      runLogger.debug(
        `[RemoteSessionTitle] rejected session=${sessionId} reason=empty-title`,
      );
      return null;
    }

    runLogger.debug(
      `[RemoteSessionTitle] accepted session=${sessionId} title=${JSON.stringify(title)}`,
    );
    return title;
  } catch (error) {
    runLogger.warn(
      `[RemoteSessionTitle] Error generating title: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/** Transcript task IDs are the main business IDs allocated by the CLI hosts. （トランスクリプトのタスク ID は、CLI ホストが割り当てる主要な業務 ID である） */
// 【補足】タイトル生成 LLM 呼び出しを、どのユーザーメッセージ（＝どのリクエスト）に帰属させるか
// を決め、その BusinessInfo（業務情報）を作って返す。見つからなければ undefined。
// 選び方:
//  - sourceUserMessageId 指定あり: その ID のメッセージを使う。ユーザーメッセージでない、
//    requestSetId や businessIdentity が無い場合は undefined。
//  - 指定なし: requestSetId を持つ実ユーザーメッセージを候補にし、
//    description が無ければ最後の候補、description が本文と 1 件だけ一致すればそれ、
//    それ以外は最初の候補を選ぶ。
// 下の中国語コメントの訳:
//  - 「添付やコンテキストが実行本文を書き換えるため、一致しない場合は最初に実行された
//     実ユーザーメッセージに帰属させる取り決めとする。」
//  - 「旧来の呼び出しでもメッセージのスナップショットを優先して引き継ぐ。旧記録に欠落がある場合は
//     従来の帰属ルールを維持し、現在のモデルを借用しない。」
// 最後の `{ ...business, ...owner.businessIdentity }` は、後ろのオブジェクトのプロパティで上書き
// マージする（businessIdentity があればそちらの値が優先される）。
export async function resolveTitleBusiness(
  sessionId: string,
  messages: readonly Message[],
  description?: string,
  sourceUserMessageId?: string,
): Promise<Readonly<BusinessInfo> | undefined> {
  let owner: Message | undefined;
  let ownerText: string | null = null;
  if (sourceUserMessageId !== undefined) {
    owner = messages.find((message) => message.uuid === sourceUserMessageId);
    if (
      owner?.type !== 'user' ||
      owner.isMeta ||
      !owner.requestSetId ||
      !owner.businessIdentity
    ) {
      return undefined;
    }
  } else {
    const candidates = messages.flatMap((message) => {
      if (message.type !== 'user' || message.isMeta || !message.requestSetId) {
        return [];
      }
      const text = getSessionTitleUserText(message);
      return text ? [{ message, text }] : [];
    });
    const titleText = description === undefined
      ? undefined
      : extractSessionTitleText(description);
    const matches = titleText === undefined
      ? []
      : candidates.filter(({ text }) => text === titleText);
    // 附件和上下文会改写执行正文；匹配失败时约定归属首条已执行的真实用户消息。
    const selected = description === undefined
      ? candidates.at(-1)
      : matches.length === 1
        ? matches[0]
        : candidates[0];
    owner = selected?.message;
    ownerText = selected?.text ?? null;
  }
  if (!owner || owner.type !== 'user' || !owner.requestSetId) return undefined;
  // 旧调用也优先继承消息快照；旧记录缺失时保留原有归属规则，不借用当前模型。
  const business = await createQueryBusinessInfo(
    sessionId,
    description ?? ownerText ?? getSessionTitleUserText(owner) ?? '',
    owner.requestSetId,
    undefined,
    owner.businessIdentity ? owner.businessIdentity.model_key : owner.businessModelKey,
    owner.businessIdentity?.type,
  );
  return { ...business, ...owner.businessIdentity };
}
