/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 模型能力组：`setModel` / `setContextWindow` / `setMaxThinkingTokens`。
 *
 * 入参是宿主解析好的产品语义值，返回产品语义结果，失败抛 `ThreadCapabilityError`，均不带 code。
 * context window 的两种 wire 拼写归一由宿主完成，本组只做值级校验。
 *
 * 日本語
 * モデルの機能グループ: `setModel` / `setContextWindow` / `setMaxThinkingTokens`。
 *
 * 引数はホストが解析済みのプロダクト上の値で、戻り値もプロダクト上の結果。失敗時は
 * `ThreadCapabilityError` を投げ、いずれも code は付けない。context window の 2 通りの wire 上の
 * 綴りの正規化はホストが行い、本グループは値レベルの検証だけを行う。
 *
 * 【補足】このファイルの役割: ThreadSession（threadSession.ts）から委譲され、セッションの Config に
 * 対してモデル・コンテキストウィンドウ（モデルが一度に扱えるトークン数の上限）・thinking 予算
 * （推論用トークン数）を設定する。永続化を伴う設定は utils/modelPreference.ts の setModelPreference() が担う。
 */

import {
  parseReasoningEffortLevel,
  type ModelConfig,
} from '@qwen-code/core';
import { setModelPreference } from '../../../utils/modelPreference.js';
import { parseContextWindow } from '../../../session/contextWindow.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

/**
 * 切换模型，可同时携带 reasoning effort 与 context window；成功无回包 payload。
 *
 * `set_model` 在 turn 进行中必须立刻生效：切换会使在途请求的模型快照失效，排队会让 SDK
 * 在长 turn 期间拿不到回执；空闲时则排队等 initialize 落地——时序由宿主派发层保证。
 * context_window 在同一次调用内先校验，无效则模型不变更；
 * `reasoning_effort: null` 表示清空。
 *
 * 日本語
 * モデルを切り替える。reasoning effort と context window も同時に指定できる。成功時の応答ペイロードは無い。
 *
 * `set_model` はターン実行中なら即座に効かせる必要がある: 切り替えると実行中リクエストのモデル
 * スナップショットは無効になり、キューに入れると長いターンの間 SDK が応答を受け取れない。アイドル時は
 * initialize の反映を待つためキューに入れる — このタイミングはホストのディスパッチ層が保証する。
 * context_window は同じ呼び出し内で先に検証し、無効ならモデルは変更しない。
 * `reasoning_effort: null` はクリアを意味する。
 *
 * 【補足】処理手順:
 * 1. context_window を検証（undefined=指定なし、null=クリア、それ以外は値を解析）。
 * 2. ホストの changeModel があればそれで、無ければ config.setModel() でモデルを切り替える（await 中に状態が変わり得る）。
 * 3. stillCurrent() で「await の間にセッション終了・中断・Config 差し替え・別のモデル変更が起きていないか」を確認。
 * 4. runner の実行時コンテキストを更新し、reasoning / context の差分パッチを setModelPreference で保存。
 * 5. 最後にもう一度 stillCurrent() を確認する。
 * Node.js はシングルスレッドだが、await の前後で他の処理が割り込むため、こうした再確認が必要になる。
 */
export async function setModel(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  request: {
    model?: string;
    reasoningEffort?: string | null;
    contextWindow?: unknown;
    persisted?: boolean;
  },
): Promise<void> {
  const config = session.requireConfig();
  if (typeof request.model !== 'string') {
    throw new ThreadCapabilityError('missing model');
  }
  try {
    // 先校验 context window：无效则模型不变更。
    // undefined＝缺省，null＝显式清空，其余走值级校验。
    //
    // 日本語
    // 先に context window を検証する: 無効ならモデルは変更しない。
    // undefined = 指定なし、null = 明示的なクリア、それ以外は値レベルで検証する。
    let contextWindowToSet: number | undefined;
    let clearContextWindow = false;
    if (request.contextWindow !== undefined) {
      if (request.contextWindow === null) {
        clearContextWindow = true;
      } else {
        const parsed = parseContextWindow(request.contextWindow);
        if (parsed === undefined) {
          throw new ThreadCapabilityError('invalid context_window');
        }
        contextWindowToSet = parsed;
      }
    }

    // 【補足】切り替え前の「モデルリクエストの識別情報」を控えておき、stillCurrent() で比較する。
    // ここで投げる中国語メッセージ「会话目标已变化，模型更新已取消。」は
    // 「セッションの対象が変わったため、モデル更新は取り消された」の意味。
    const identity = config.getModelRequestIdentity();
    const stillCurrent = () =>
      !session.isTerminated() &&
      !session.signal.aborted &&
      session.requireConfig() === config &&
      config.getModel() === request.model &&
      identity === config.getModelRequestIdentity();
    if (session.host.requests.changeModel) {
      await session.host.requests.changeModel({
        config,
        model: request.model,
        isTemporary: true,
        persisted: request.persisted,
      });
    } else {
      await config.setModel(request.model, true);
    }
    if (!stillCurrent())
      throw new ThreadCapabilityError('会话目标已变化，模型更新已取消。');
    session
      .peekQueryRunner()
      ?.refreshRuntimeContext({ resetModelRouting: true });
    const reasoningEffort = parseReasoningEffortLevel(request.reasoningEffort);
    // wire 上的 `reasoning_effort: null`＝清空（宿主归一成 null 传入）。
    // wire 上の `reasoning_effort: null` = クリア（ホストが null に正規化して渡す）。
    // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを含めるスプレッド構文の定石。
    const patch: ModelConfig = {
      ...(reasoningEffort !== undefined || request.reasoningEffort === null
        ? { reasoning: { effort: reasoningEffort } }
        : {}),
      ...(contextWindowToSet !== undefined || clearContextWindow
        ? { context: { contextWindow: contextWindowToSet } }
        : {}),
    };
    if (patch.reasoning || patch.context) {
      await setModelPreference(config, patch);
    }
    if (request.contextWindow !== undefined) {
      config.noteExplicitContextWindowChange();
    }
    if (!stillCurrent())
      throw new ThreadCapabilityError('会话目标已变化，模型更新已取消。');
    // 成功无回包 payload，宿主装空 success。
    // 成功時は応答ペイロード無し。ホストは空の success を組み立てる。
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_model failed',
    );
  }
}

/**
 * 单独设置或清空 context window，并重置模型路由。
 *
 * `undefined` 表示缺省（抛 `missing context_window`），`null` 表示清空，其余交给
 * `parseContextWindow` 判定（非法抛 `invalid context_window`）。写入只落在本会话 Config 与 runner。
 *
 * 日本語
 * context window だけを設定またはクリアし、モデルのルーティングをリセットする。
 *
 * `undefined` は指定なし（`missing context_window` を投げる）、`null` はクリアを表し、それ以外は
 * `parseContextWindow` が判定する（不正なら `invalid context_window` を投げる）。書き込みはこの
 * セッションの Config と runner にだけ反映する。
 */
export async function setContextWindow(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  value: unknown,
): Promise<void> {
  const config = session.requireConfig();
  if (value === undefined) {
    throw new ThreadCapabilityError('missing context_window');
  }
  let contextWindow: number | undefined;
  if (value !== null) {
    contextWindow = parseContextWindow(value);
    if (contextWindow === undefined) {
      throw new ThreadCapabilityError('invalid context_window');
    }
  }
  try {
    await setModelPreference(config, { context: { contextWindow } });
    config.noteExplicitContextWindowChange();
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_context_window failed',
    );
  }
  session.peekQueryRunner()?.refreshRuntimeContext({ resetModelRouting: true });
}

/**
 * 设置当前模型的 thinking budget；`0` 表示关闭 thinking。
 *
 * 覆写写入当前模型的会话级 generation config（不落盘）。非数字抛
 * `invalid max_thinking_tokens`，不带 code。
 *
 * 日本語
 * 現在のモデルの thinking 予算（budget）を設定する。`0` は thinking を無効にすることを表す。
 *
 * 上書きは現在のモデルのセッション単位の generation config に書き込む（ディスクには保存しない）。
 * 数値でなければ `invalid max_thinking_tokens` を投げ、code は付けない。
 */
export async function setMaxThinkingTokens(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  maxThinkingTokens: number,
): Promise<void> {
  const config = session.requireConfig();
  if (typeof maxThinkingTokens !== 'number') {
    throw new ThreadCapabilityError('invalid max_thinking_tokens');
  }
  try {
    await setModelPreference(config, {
      reasoning: {
        thinking:
          maxThinkingTokens > 0
            ? { type: 'enabled', budgetTokens: maxThinkingTokens }
            : { type: 'disabled' },
      },
    });
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_max_thinking_tokens failed',
    );
  }
}
