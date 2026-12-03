/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The TUI's permission channel.
 *
 * Two jobs meet here. `askHandler` is what the permission module calls, and it
 * blocks until the prompt is settled; the store is what React reads, and it has
 * to hand out a fresh array reference on every change for `useSyncExternalStore`
 * to notice.
 *
 * Racing, rechecks and teardown all live in `createAskHandler`. What is left here
 * is the queue itself and the three things a user can do to a prompt.
 */
// TUI における権限確認の窓口には2つの役割がある。
// 権限モジュールが呼ぶ askHandler は確認結果が確定するまで待つ。
// React が参照するストアは、useSyncExternalStore が変更を検出できるよう、変更のたびに新しい配列参照を返す。
// 結果の競合、再チェック、後片付けは createAskHandler に任せ、ここではキューとユーザーが要求に対して取れる3通りの対応を扱う。

import type { PermissionMode } from '@qwen-code/core';
import {
  createAskHandler,
  withPermissionRequestHook,
  REPEATED_TOOL_CALL_PERMISSION_KIND,
  type AskFactsStore,
  type AskPresenter,
  type AskPrompt,
  type AskSettlement,
  type ConfirmContinuation,
  type ContinuationDecision,
  type ContinuationRequest,
  type HostAskHandler,
  type PermissionRequestHookBridge,
  type PermissionUpdate,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割と全体の流れ:
// 1. interactiveCli.tsx が createPermissionQueueStore() でストアを作り、askHandler を
//    config.setPermissionAskHandler() で core の権限モジュールに登録する。
// 2. core のツール実行で「ユーザー確認が必要（ask）」になると askHandler が呼ばれ、
//    core の createAskHandler 経由で presenter.present() → enqueue() でキューに 1 件積まれる。
//    askHandler が返す Promise はユーザーが回答するまで解決しないため、ツール実行はその間待機する。
// 3. React 側（usePermissionQueue.ts）がキューの変化を検知して確認ダイアログを描画する。
// 4. ユーザーの操作は settleFromOutcome.ts を経由して項目の approve/reject/abort を呼び、
//    settle() で Promise が解決し、ツール実行が再開（または拒否）される。
// 5. 結果がどう決まっても present() が返した後片付け関数で項目がキューから消える。
// ほかに、リモートワーカーの確認要求を表示する presentProxied() と、
// 同じツール呼び出しの繰り返し（doom loop）時に「続けますか？」を聞く createContinuationPresenter() もここにある。

/** Listener callback for queue changes. */
// キューの変更通知を受けるコールバック。
export type QueueChangeListener = () => void;

/**
 * MCP prompts carry a tool rule and a server wildcard. The TUI's "always
 * allow" option is labelled for the tool, so remembering it must not silently
 * grant the whole server.
 */
// MCP の確認要求にはツール単位のルールとサーバー全体のワイルドカードが含まれる。
// TUI の常時許可の選択肢はツールを対象に表記しているので、記憶する際にサーバー全体を暗黙に許可してはいけない。
// 【補足】処理の手順:
// 1. 対象の MCP ツール名を決める。ツール名自体が 'mcp__' で始まればそれ、そうでなければ入力の toolName が
//    'mcp__' で始まればそれ（MCP ツールを間接的に呼ぶツールの場合【推測】）。どちらでもなければ MCP ではない。
// 2. MCP でなければ、提案（suggestions）をそのまま使う。提案がなければ「このツールをセッション中許可」を作る。
// 3. MCP なら、提案のうち「その 1 ツールだけを許可するルール」に絞る（サーバー全体のワイルドカードを除外）。
// 4. 該当する提案がなければ、保存先だけ既存の提案から借りて（なければ localSettings）1 ツール分のルールを作る。
function suggestionsToRemember(prompt: AskPrompt): PermissionUpdate[] {
  const inputToolName = prompt.input['toolName'];
  const target = prompt.toolName.startsWith('mcp__')
    ? prompt.toolName
    : typeof inputToolName === 'string' && inputToolName.startsWith('mcp__')
      ? inputToolName
      : undefined;
  const suggestions = prompt.suggestions ?? [];
  if (!target) {
    return suggestions.length > 0
      ? suggestions
      : [
          {
            type: 'addRules',
            destination: 'session',
            rules: [{ toolName: prompt.toolName }],
            behavior: 'allow',
          },
        ];
  }

  const exact = suggestions.filter(
    (suggestion) =>
      suggestion.type === 'addRules' &&
      suggestion.rules.length === 1 &&
      suggestion.rules[0]?.toolName === target,
  );
  if (exact.length > 0) return exact;

  const destination =
    suggestions.find((suggestion) => suggestion.type === 'addRules')
      ?.destination ?? 'localSettings';
  return [
    {
      type: 'addRules',
      destination,
      rules: [{ toolName: target }],
      behavior: 'allow',
    },
  ];
}

/**
 * A prompt on screen, and the three ways it can end.
 *
 * `input` is the projection the check supplied when it supplied one, so it is the
 * only thing the UI may render. Rendering the raw tool input would show a
 * model-authored answer as though it were the user's own.
 */
// 画面に出す確認要求と3通りの終わり方。
// input はチェック側が用意した表示用の入力で、用意されている場合は UI が描いてよいのはその値だけ。
// 生のツール入力を描くと、モデルが書いた回答がユーザー自身のもののように見えてしまう。
// 【補足】`extends AskPrompt` なので、toolUseId・toolName・input・reason・suggestions などの元の確認要求の
// 項目に、UI から呼ぶための 3 つの操作（approve/reject/abort）を足した形になっている。
export interface QueuedPermissionPrompt extends AskPrompt {
  /**
   * A render payload built elsewhere, when the queue cannot build one itself.
   *
   * Proxied prompts — the remote controller asking on the worker's behalf —
   * carry it from the wire. The worker's tools need not exist in the local
   * registry (an MCP server only the worker talks to, a host-only tool), so
   * rebuilding the details locally would mis-render or fail outright; the
   * details the other side supplied are the ones to show. Absent for prompts
   * the local module raised — the renderer builds those from its own registry.
   */
  // キュー側で作れない場合に、別の場所で構築した表示用データ。
  // リモートコントローラーがワーカーに代わって出す要求では通信経由で受け取る。
  // ワーカー専用の MCP サーバーやホスト固有のツールはローカルのレジストリーにない場合があるため、手元で詳細を組み立て直すと表示が誤るか失敗する。
  // 相手側が渡した詳細を表示する。
  // ローカルのモジュールが出した要求にはこのデータがなく、レンダラーが自分のレジストリーから作る。
  readonly confirmationDetails?: SerializableConfirmationDetails;

  /**
   * The user allowed it. `scope` says how long they mean it for when they picked
   * an "always allow" option — the store reports it together with the prompt's
   * full suggestion list, and the host maps the scope onto every suggestion (the
   * mode change appended at the end included); both halves of that write — the
   * settings file and the module's rules — are the host's business, which is why
   * the store only reports it.
   *
   * `input` is the call as the approver wants it to run. AskUserQuestion needs it:
   * the answer the dialog collected *is* the amendment. The module re-runs the tool
   * check against it before the approval stands, so amending on approval is not a
   * way around the rules that produced the prompt.
   */
  // ユーザーが許可した場合、scope は常時許可を選んだ際の有効範囲を示す。
  // ストアは scope と要求の提案一覧を渡し、ホストが末尾に追加されたモード変更も含めて全提案に範囲を適用する。
  // 設定ファイルとモジュール内のルールの両方に書く責任はホストにあるため、ストアは選択を報告するだけ。
  // input は承認者が実行を希望する最終的な入力。
  // AskUserQuestion ではダイアログで得た回答がこの変更に当たる。
  // 承認確定前にモジュールがこの入力でツールのチェックをやり直し、承認時の編集にも元のルールを適用する。
  approve(options?: {
    scope?: 'session' | 'persist';
    input?: Record<string, unknown>;
  }): void;

  /**
   * The user refused. `reason` is what they typed when they refused with a
   * message, and it reaches the model as the denial message; absent, the
   * refusal is bare.
   */
  // ユーザーが拒否した場合、reason は拒否時に入力した理由で、拒否メッセージとしてモデルに届く。
  // 指定がなければ理由を付けずに拒否する。
  reject(reason?: string): void;

  /** Nobody answered — escape, or the turn was interrupted. Not a refusal. */
  // Esc やターンの中断で誰も回答しなかった状態。
  // 拒否とは区別する。
  abort(): void;
}

// 【補足】ストアの公開インターフェース。React 側は getSnapshot/subscribe（usePermissionQueue.ts）を、
// core 側は askHandler を使う。同じオブジェクトが 2 つの世界の橋渡しをしている。
export interface PermissionQueueStore {
  /** The handler to install on the permission module. */
  // 権限モジュールに設定するハンドラー。
  readonly askHandler: HostAskHandler;

  /**
   * Show a prompt whose judgement happened elsewhere (remote worker), returning
   * a disposer that removes it. A proxied prompt carries a correlation id and
   * cannot be re-judged locally; everything raised locally goes through
   * `askHandler`.
   */
  // リモートワーカーなど別の場所で判定した確認要求を表示し、それを取り除くための関数を返す。
  // 中継した要求には対応付け用の ID があり、ローカルで再判定はできない。
  // ローカル由来の要求はすべて askHandler を通る。
  presentProxied(
    prompt: AskPrompt,
    settlements: {
      approve(input?: Record<string, unknown>, scope?: 'session' | 'persist'): void;
      reject(): void;
      abort(): void;
    },
    confirmationDetails?: SerializableConfirmationDetails,
  ): () => void;

  /** Current queue. Stable reference until something changes. */
  // 現在のキュー。
  // 内容が変わるまでは同じ参照を保つ。
  getSnapshot(): readonly QueuedPermissionPrompt[];

  /** One prompt, by tool-use id. */
  // ツール使用 ID に対応する1件の確認要求。
  getById(toolUseId: string): QueuedPermissionPrompt | undefined;

  /** Subscribe to queue changes. Returns an unsubscribe function. */
  // キューの変更通知を購読し、購読解除用の関数を返す。
  subscribe(listener: QueueChangeListener): () => void;

  readonly size: number;
}

export interface PermissionQueueStoreOptions {
  /**
   * Called when the user asks to remember a choice, just before the prompt
   * settles. Receives the approval scope and the prompt's full suggestion list:
   * every suggestion the scope implies has to be remembered — the path rule is
   * not the whole of it (a write-tool prompt appends its mode change at the end,
   * an MCP prompt carries the server wildcard second).
   *
   * The store does not write settings itself: persisting has to happen in the
   * same place that updates the module's rules, or the two drift. Left out,
   * "always allow" behaves as a one-off approval.
   */
  // ユーザーが選択の記憶を求めたとき、確認結果が確定する直前に呼ぶ。
  // 許可の範囲と提案一覧を受け取り、その範囲に該当するすべての提案を記憶する。
  // パスのルールだけではなく、書き込みツールでは末尾のモード変更、MCP では2番目のサーバーワイルドカードも含まれる。
  // 設定とモジュールのルールがずれないよう、永続化は両方を更新する側に任せ、ストア自身は書かない。
  // 省略した場合は、常時許可の選択も1回限りの承認になる。
  onRemember?: (
    scope: 'session' | 'persist',
    suggestions: PermissionUpdate[] | undefined,
  ) => void;

  /**
   * Lets a PermissionRequest hook answer a prompt before the dialog is shown.
   * Absent (the default) the dialog is always presented. The TUI installs this
   * from the live Config so automation can allow or deny — and write rule changes
   * — without a human ever seeing the prompt.
   */
  // ダイアログを表示する前に PermissionRequest フックが回答できるようにする。
  // 既定ではこのフックはなく、常にダイアログを表示する。
  // TUI は実行中の Config からこれを設定し、画面に要求を出さずに自動処理が許可、拒否、ルール変更の保存を行えるようにする。
  hookBridge?: PermissionRequestHookBridge;

  /**
   * Runs when a prompt is actually shown; notifies the
   * `Notification/permission_prompt` event.
   */
  // 確認要求を実際に表示したときに呼び、Notification/permission_prompt イベントを通知する。
  onPromptShown?: (prompt: AskPrompt) => void;

  /**
   * The permission mode right now, live. A recheck's deny settles a dialog
   * only in modes that never prompt; anywhere else the dialog stands.
   */
  // 現時点の権限モード。
  // 再チェックで拒否されたとき、確認を一切出さないモードでのみダイアログを確定し、それ以外では表示を保つ。
  getCurrentMode?: () => PermissionMode | undefined;

  /**
   * The session's ask-facts store, where a settlement's winner is recorded for
   * the execution gate to read. Absent (tests, hosts with no config) nothing is
   * recorded and the prompt still works.
   */
  // 確認結果をどの判定が決めたかを記録し、実行ゲートに渡すためのセッションのストア。
  // テストや設定のないホストなど、ストアがない場合には記録せず、確認自体は機能する。
  askFacts?: AskFactsStore;
}

// 【補足】クラスではなく「関数 + クロージャー」でオブジェクトを作るファクトリー。items・snapshot・listeners は
// この関数のローカル変数で、外からは直接触れない（Java の private フィールドに相当）。
// - items: 現在のキューの実体（変更可能な配列）
// - snapshot: React に見せる読み取り専用のコピー。変更のたびに新しい配列に差し替える
// - listeners: 変更通知を受けるコールバックの集合
export function createPermissionQueueStore(
  options: PermissionQueueStoreOptions = {},
): PermissionQueueStore {
  const items: QueuedPermissionPrompt[] = [];
  let snapshot: readonly QueuedPermissionPrompt[] = [];
  const listeners = new Set<QueueChangeListener>();

  /**
   * Fold the settlement into the ask side channel side channel, keyed by tool-use id,
   * the instant the human answers — before `settle` resolves the check, so the
   * value is present when the gate reads it. Recheck-won prompts never reach
   * here (their teardown runs instead), which is correct: that decision is
   * `toolCheck`, not `ask`, and consumes nothing.
   */
  // ユーザーが回答した時点で、ツール使用 ID ごとの確認結果を ask の副経路に記録する。
  // settle がチェックを解決する前に書き、ゲートが読めるようにする。
  // 再チェックで先に決まった場合はこの処理に入らず後片付けを行う。
  // この場合は ask ではなく toolCheck による判定なので、消費する値はない。
  function recordSettlement(toolUseId: string): void {
    options.askFacts?.record(toolUseId, { winnerParty: 'prompt' });
  }

  function notify(): void {
    // New array reference, or React sees nothing.
    // React に変更を検出させるため、新しい配列参照を使う。
    snapshot = [...items];
    for (const listener of listeners) {
      listener();
    }
  }

  function removeById(toolUseId: string): void {
    const index = items.findIndex((item) => item.toolUseId === toolUseId);
    if (index !== -1) {
      items.splice(index, 1);
      notify();
    }
  }

  // 【補足】確認要求を 1 件キューに積む。各操作（approve/reject/abort）は settle を閉じ込めたクロージャーで、
  // UI から呼ばれると core 側で待っている Promise を解決する。
  // settle に渡す AskSettlement は kind が 'approved' | 'rejected' | 'aborted' のいずれかの判別共用体（discriminated union）。
  // キューからの削除はここではなく、present() が返す後片付け関数（removeById）が core 側から呼ばれて行う。
  function enqueue(
    prompt: AskPrompt,
    settle: (result: AskSettlement) => void,
  ): void {
    items.push({
      ...prompt,
      approve(options_) {
        // A prompt that must not be remembered (a catastrophic-removal finding)
        // is approved once whatever scope the dialog reported.
        // 重大な削除が検出された場合など、記憶してはならない要求は、ダイアログで選ばれた範囲にかかわらず1回限りで承認する。
        if (options_?.scope && prompt.persistable !== false) {
          options.onRemember?.(
            options_.scope,
            suggestionsToRemember(prompt),
          );
        }
        recordSettlement(prompt.toolUseId);
        settle({
          kind: 'approved',
          ...(options_?.input ? { input: options_.input } : {}),
        });
      },
      reject(reason_) {
        recordSettlement(prompt.toolUseId);
        settle({ kind: 'rejected', ...(reason_ ? { reason: reason_ } : {}) });
      },
      abort() {
        recordSettlement(prompt.toolUseId);
        settle({ kind: 'aborted' });
      },
    });
    notify();
  }

  // 【補足】core の createAskHandler に渡す「表示担当」。present は表示開始、refresh は再チェックで
  // 理由や提案が変わったときの表示更新を担う。
  const presenter: AskPresenter = {
    present(prompt, settle) {
      enqueue(prompt, settle);
      // Teardown runs however the judgement ended, including when a recheck
      // settled it — which is the case that has to take a prompt off screen that
      // the user never answered.
      // 結果の決まり方にかかわらず後片付けを実行する。
      // 再チェックが先に結果を決めた場合には、ユーザーが回答しなかった要求を画面から取り除く。
      return () => removeById(prompt.toolUseId);
    },

    refresh(prompt) {
      const index = items.findIndex(
        (item) => item.toolUseId === prompt.toolUseId,
      );
      if (index === -1) {
        return;
      }
      // Replaced in place, keeping the callbacks: they close over this
      // judgement's one settle function, and the queue position must not jump
      // while the user is looking at it. Suggestions follow the fresh check
      // wholesale: one that no longer offers them must not leave stale
      // "always allow" options the new check no longer stands behind.
      // キュー内の位置がユーザーの目の前で動かないよう、その場で差し替える。
      // コールバックはこの判定を確定する関数を参照しているため、そのまま保つ。
      // 提案は新しいチェックの結果で丸ごと更新し、すでに提示しなくなった常時許可の選択肢を残さない。
      items[index] = {
        ...items[index],
        reason: prompt.reason,
        input: prompt.input,
        skippable: prompt.skippable,
        persistable: prompt.persistable,
        suggestions: prompt.suggestions,
      };
      notify();
    },
  };

  // A PermissionRequest hook, when wired, races the dialog: the prompt shows
  // immediately and whichever settles first wins. With no bridge the presenter
  // is used as-is.
  // PermissionRequest フックを設定している場合は、ダイアログをすぐに出し、フックとダイアログのうち先に確定した方を採用する。
  // 橋渡しがなければ、そのまま表示側を使う。
  const askHandler = createAskHandler(
    options.hookBridge
      ? withPermissionRequestHook(presenter, options.hookBridge)
      : presenter,
    {
      onPromptShown: options.onPromptShown,
      getCurrentMode: options.getCurrentMode,
      getAskFacts: () => options.askFacts,
    },
  );

  return {
    askHandler,

    // 【補足】ローカルの権限判定（createAskHandler）を通さず、渡された settlements をそのまま approve/reject/abort にする。
    // 後片付けは呼び出し側が戻り値の関数を呼んで行う（下の createContinuationPresenter がその例）。
    presentProxied(prompt, settlements, confirmationDetails) {
      items.push({
        ...prompt,
        ...(confirmationDetails ? { confirmationDetails } : {}),
        approve(options_) {
          // A remembered choice travels to the worker inside the outcome, so
          // there is nothing to write locally — the rules live over there.
          // 記憶する選択は結果に含めてワーカーへ返す。
          // ルールを持つのはワーカー側なので、ローカルに書き込むものはない。
          settlements.approve(options_?.input, options_?.scope);
        },
        reject: settlements.reject,
        abort: settlements.abort,
      });
      notify();
      return () => removeById(prompt.toolUseId);
    },

    getSnapshot(): readonly QueuedPermissionPrompt[] {
      return snapshot;
    },

    getById(toolUseId: string): QueuedPermissionPrompt | undefined {
      return items.find((item) => item.toolUseId === toolUseId);
    },

    subscribe(listener: QueueChangeListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    // 【補足】`get size()` はゲッター。呼び出し側は store.size とプロパティのように読める（Java の getSize() に相当）。
    get size(): number {
      return items.length;
    },
  };
}

/**
 * The TUI's half of the continuation-confirmation seam.
 *
 * The doom-loop guard calls this instead of raising a permission check: the
 * question it asks ("keep going?") is not a rule's finding, so no checker owns
 * it. The prompt rides the same queue and dialog as an ordinary permission
 * prompt — the body, options and focus handling all key off the
 * `repeated_tool_call` details — and the answer maps back onto the guard's
 * three outcomes.
 */
// 実行継続を確認する仕組みの TUI 側。
// 繰り返しを防ぐガードが尋ねる「続けるか」はルールの判定ではなく、担当するチェッカーがないため、権限チェックを起こさずここを呼ぶ。
// 通常の権限要求と同じキューとダイアログを使い、repeated_tool_call の詳細で本文、選択肢、フォーカス処理を決める。
// 回答をガードの3つの結果に対応させる。
export function createContinuationPresenter(
  store: PermissionQueueStore,
): ConfirmContinuation {
  // 【補足】処理の流れ:
  // 1. ランダムな toolUseId を作り、presentProxied() で repeated_tool_call 用の詳細付きの確認をキューに積む。
  // 2. ユーザーの回答を ContinuationDecision に変換して Promise を解決する:
  //    承認（セッション範囲）→ 'session'、承認（それ以外）→ 'once'、拒否 → 'deny'、中止 → 'deny'（reason: 'aborted'）。
  // 3. request.signal（AbortSignal）が中断されたら、未回答でも確認を取り下げて 'deny' で解決する。
  // settled フラグは、回答と中断がほぼ同時に起きても Promise の解決・後片付けを 1 回だけにするためのもの。
  // 呼び出し元: interactiveCli.tsx で config.confirmContinuation に設定され、core の繰り返し検知ガードから呼ばれる。
  return (request: ContinuationRequest): Promise<ContinuationDecision> => {
    const toolUseId = randomUUID();
    return new Promise<ContinuationDecision>((resolve) => {
      let settled = false;

      const teardown = store.presentProxied(
        {
          toolUseId,
          toolName: request.toolName,
          input: {},
          reason: {
            message: request.title,
            attribution: { type: 'mode', mode: 'default' },
          },
          skippable: true,
        },
        {
          approve(_input, scope) {
            if (settled) {
              return;
            }
            settled = true;
            teardown();
            resolve(
              scope === 'session'
                ? { outcome: 'session' }
                : { outcome: 'once' },
            );
          },
          reject() {
            if (settled) {
              return;
            }
            settled = true;
            teardown();
            resolve({ outcome: 'deny' });
          },
          abort() {
            if (settled) {
              return;
            }
            settled = true;
            teardown();
            resolve({ outcome: 'deny', reason: 'aborted' });
          },
        },
        {
          type: REPEATED_TOOL_CALL_PERMISSION_KIND,
          title: request.title,
          toolName: request.toolName,
          repeatCount: request.repeatCount,
          threshold: request.threshold,
          inputPreview: request.inputPreview ?? '',
        },
      );

      // The turn going away must take the prompt with it.
      // ターンが終わったら、その確認要求も取り除く。
      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        teardown();
        resolve({ outcome: 'deny', reason: 'aborted' });
      };
      if (request.signal) {
        if (request.signal.aborted) {
          onAbort();
          return;
        }
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  };
}
