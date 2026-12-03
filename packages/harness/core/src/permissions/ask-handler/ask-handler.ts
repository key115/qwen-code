/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Turns a channel's prompt into an ask handler.
 *
 * Five channels share four requirements: settle exactly once across user,
 * recheck and cancellation; consume rechecks without re-prompting; render the
 * projected input rather than the raw input; and always clean up the listener,
 * abort hook and dialog. Channels only supply prompt presentation.
 *
 * 日本語
 * チャネル（UI の種類）の確認プロンプトを ask ハンドラーに変換する。
 *
 * 5 つのチャネルは 4 つの要件を共有する: ユーザー回答・再チェック（recheck）・キャンセルのどれが
 * 来ても決着はちょうど 1 回だけ。再チェック結果は再プロンプトせずに消費する。生の入力ではなく
 * 投影（projection）した入力を表示する。リスナー・中断フック・ダイアログを必ず後片付けする。
 * チャネルが提供するのはプロンプトの見せ方だけである。
 *
 * 【補足】このファイルの役割: ツール実行の権限判定が「ask（ユーザーに確認）」になったとき、
 * 実際にユーザーへ尋ねて結果を返す処理の共通部分。
 * - createAskHandler: presenter（TUI・ACP・headless・remote worker 等の表示担当）を
 *   HostAskHandler 関数に包む。cli の ui/permissions/permissionQueueStore.ts などから使われる。
 * - rememberApproval: 「常に許可」等の回答を設定ファイルとメモリ上のルールの両方に反映する。
 *   cli/src/acp/acpSessionHost.ts などから使われる。
 * - withPermissionRequestHook / withPermissionRequestHookHandler: PermissionRequest フック
 *   （ユーザー定義スクリプト）とユーザー確認を「競争」させ、先に答えた方を採用する。
 * 「チャネル」= 確認 UI の実装先（ターミナル UI、IDE 連携の ACP、非対話 headless など）。
 */

import type { AskHandleResult } from '../manager/decision/index.js';
import { PermissionModes, type PermissionMode } from '../manager/decision/index.js';
import { runLogger } from '../../utils/runLogger.js';
import type { SessionPermissionManager } from '../manager/session-permission-manager.js';
import {
  applyUpdatesToRules,
  persistPermissionUpdates,
  updatesForApprovalScope,
} from '../settings/persist-permission-update.js';
import type { SettingsWriter } from '../settings/permissionsLoader.js';
import type {
  HostAskHandler,
  PermissionUpdate,
  ToolPermissionExtra,
  ToolPermissionReason,
} from '../../tools/tool-checkers/checker-reasons.js';
import { isUnskippable } from '../../tools/tool-checkers/mode-layer.js';
import {
  isBypassImmune,
  isManagedAsk,
} from '../../tools/tool-checkers/rule-precedence.js';
import type { ToolCheckResult } from '../manager/decision/index.js';
import type { AskFactsStore } from './ask-facts.js';

// 【補足】ホスト（この CLI）用に理由・追加情報・更新提案の型を埋めたツール判定結果の型エイリアス。
// ジェネリクスに具体型を渡して短い名前を付けている（Java の型パラメータ付き型に別名を付けるイメージ）。
type HostCheckResult = ToolCheckResult<
  ToolPermissionReason,
  ToolPermissionExtra,
  PermissionUpdate
>;

/** How the user answered. `aborted` is not a refusal — nobody answered. （ユーザーがどう答えたか。`aborted` は拒否ではなく「誰も答えなかった」を意味する） */
// 【補足】値は 'approved'（承認、修正後の input を伴うことあり）/ 'rejected'（拒否、理由付きのことあり）/
// 'aborted'（中断）のいずれか。
export type AskSettlement = AskHandleResult;

/** What a channel needs in order to draw a prompt. （チャネルがプロンプトを描画するのに必要な情報） */
export interface AskPrompt {
  /** Identifies the call, and therefore the prompt, across recheck refreshes. （再チェックで描き直しても、呼び出し＝プロンプトを同一と識別するための ID） */
  readonly toolUseId: string;
  readonly agentId?: string;
  readonly toolName: string;
  /**
   * What the prompt may display. Already projected — see `promptForCheck`.
   *
   * 日本語
   * プロンプトに表示してよい内容。投影済み — `promptForCheck` を参照。
   */
  readonly input: Record<string, unknown>;
  /** Prompt copy and attribution. （プロンプトの文言と、なぜ ask になったかの帰属情報） */
  readonly reason: ToolPermissionReason;
  /** "Always allow" candidates the prompt can offer, if the check had any. （チェックが提示した「常に許可」の候補。あれば選択肢として出せる） */
  readonly suggestions?: PermissionUpdate[];
  /**
   * Whether a mode change may settle this prompt on the user's behalf.
   *
   * False for the asks whose whole purpose is the prompt: what the dialog
   * collects has no other source, so approving it automatically would invent an
   * answer the user never gave.
   *
   * 日本語
   * モード変更（例: yolo に切り替え）がユーザーに代わってこのプロンプトを決着させてよいか。
   *
   * プロンプトそのものが目的の ask では false。ダイアログが集める情報は他に入手先がないので、
   * 自動で承認するとユーザーが一度も出していない回答をでっち上げることになる。
   * 【補足】例: AskUser ツール（モデルからユーザーへの質問）や plan の承認ダイアログ。
   */
  readonly skippable: boolean;
  /**
   * Whether an "always allow" option makes sense for this prompt.
   *
   * False when approval must cover only this call, including catastrophic
   * findings and commands that cannot form an exact allow rule. Channels hide
   * the persist option and remember nothing if one is chosen anyway.
   * Absent means yes.
   *
   * 日本語
   * このプロンプトに「常に許可」を出す意味があるか。
   *
   * 承認をこの 1 回の呼び出しに限るべき場合は false。致命的な検出（catastrophic findings、例: rm -rf /）や、
   * 正確な allow ルールにできないコマンドが該当する。チャネルは永続化の選択肢を隠し、
   * それでも選ばれた場合は何も記憶しない。
   * 未指定は「意味がある（true）」とみなす。
   */
  readonly persistable?: boolean;
}

/** A channel's way of showing a prompt and hearing back. （チャネルがプロンプトを表示し、回答を受け取るための方法） */
export interface AskPresenter {
  /**
   * Show the prompt. Call `settle` when the user answers.
   *
   * Returns a teardown function, called exactly once however the judgement ends —
   * including when something other than the user settled it, which is the case
   * that has to remove a prompt the user never answered.
   *
   * 日本語
   * プロンプトを表示する。ユーザーが答えたら `settle` を呼ぶ。
   *
   * 後片付け（teardown）関数を返す。判定がどう終わっても、ちょうど 1 回呼ばれる —
   * ユーザー以外（再チェック・フック・中断）が決着させた場合も含む。その場合こそ、
   * ユーザーが答えていないプロンプトを画面から消す必要がある。
   */
  present(
    prompt: AskPrompt,
    settle: (result: AskSettlement) => void,
  ): () => void;

  /**
   * A fresh check result arrived and it still says ask. The options may have
   * changed, so the prompt should be redrawn. Optional: a channel with no
   * options to redraw can ignore it.
   *
   * 日本語
   * 新しいチェック結果が届き、まだ ask のままである。選択肢が変わっている可能性があるので
   * プロンプトを描き直すべき。任意: 描き直す選択肢がないチャネルは無視してよい。
   */
  refresh?(prompt: AskPrompt): void;
}

/**
 * Channel-level side wiring for the ask handler.
 *
 * `onPromptShown` runs at the moment the prompt is actually shown — the place
 * the old pipeline fired `Notification/permission_prompt` from. A hook that
 * settles the ask first means no prompt is shown, so this does not fire then.
 *
 * 日本語
 * ask ハンドラー用のチャネル単位の付随設定。
 *
 * `onPromptShown` はプロンプトが実際に表示された瞬間に実行される — 旧パイプラインが
 * `Notification/permission_prompt`（通知フック）を発火していた場所。フックが先に ask を決着させた
 * 場合はプロンプトが表示されないので、そのときは発火しない。
 */
export interface AskHandlerOptions {
  onPromptShown?: (prompt: AskPrompt) => void;
  /**
   * The mode right now, live. A recheck's deny settles the prompt only in
   * modes that never prompt (auto, dontAsk); anywhere else the prompt stands,
   * so a rule written while the user is deciding cannot dismiss the dialog.
   *
   * 日本語
   * 現在のモードをリアルタイムに返す。再チェックの deny がプロンプトを決着させるのは、
   * 決してプロンプトを出さないモード（auto, dontAsk）のときだけ。それ以外ではプロンプトを残す。
   * ユーザーが考えている最中に（別の場所で）書かれたルールでダイアログが消されないようにするため。
   */
  getCurrentMode?: () => PermissionMode | undefined;
  /**
   * The session's ask-facts store, live. A getter rather than the store itself
   * because one install site builds its handler in a class field initializer,
   * before the config it would read the store from exists.
   *
   * 日本語
   * セッションの ask-facts ストアをリアルタイムに返す。ストア自体ではなく getter にしているのは、
   * ある設置箇所がクラスのフィールド初期化子でハンドラーを作っており、その時点では
   * ストアを読む元の config がまだ存在しないため。
   */
  getAskFacts?: () => AskFactsStore | undefined;
}

/**
 * Build the prompt a check result deserves.
 *
 * `extra.promptInput` wins over the real input when it is present, and that is a
 * safety rule rather than a preference. A tool whose input the model can
 * pre-fill — the question tool, which carries the answers themselves — must not
 * have that input displayed as though the user had chosen it. The check supplies
 * the projection precisely because the handler cannot tell the difference by
 * looking.
 *
 * 日本語
 * チェック結果にふさわしいプロンプトを組み立てる。
 *
 * `extra.promptInput` があれば実際の入力より優先する。これは好みではなく安全上のルール。
 * モデルが入力を事前に埋められるツール — 回答そのものを入力に持つ質問ツール — の入力を、
 * あたかもユーザーが選んだかのように表示してはならない。ハンドラーは見た目では区別できないので、
 * チェック側が投影（表示用の入力）を提供している。
 *
 * 【補足】skippable/persistable の算出:
 * - skippable: 「スキップ不可（isUnskippable）」でも「bypass 免疫（isBypassImmune、致命的操作等）」でもないとき true
 * - persistable: ツール側が false 指定しておらず、bypass 免疫でも管理者 ask ルール（isManagedAsk）でもないとき true
 *   （管理者が ask を強制しているのに「常に許可」で上書きされないようにする）
 */
export function promptForCheck(
  result: Extract<HostCheckResult, { kind: 'ask' }>,
  call: {
    toolUseId: string;
    agentId?: string;
    toolName: string;
    input: Record<string, unknown>;
  },
): AskPrompt {
  const prompt: AskPrompt = {
    toolUseId: call.toolUseId,
    agentId: call.agentId,
    toolName: call.toolName,
    input: result.extra?.promptInput ?? call.input,
    reason: result.reason,
    ...(result.suggestions ? { suggestions: result.suggestions } : {}),
    skippable: !isUnskippable(result) && !isBypassImmune(result),
    persistable:
      result.extra?.persistable !== false &&
      !isBypassImmune(result) &&
      !isManagedAsk(result),
  };
  runLogger.log(
    `[permission-ask] prompt tool=${prompt.toolName} id=${prompt.toolUseId} ` +
      `message="${prompt.reason.message}" attribution=${prompt.reason.attribution.type} ` +
      `skippable=${prompt.skippable} persistable=${prompt.persistable} inputKeys=[${Object.keys(prompt.input).join(',')}] ` +
      `options=[${(prompt.suggestions ?? [])
        .map((s) => `${s.type}:${s.destination ?? ''}`)
        .join(',')}]`,
  );
  return prompt;
}

/**
 * An ask handler for one channel.
 *
 * The returned handler resolves when the judgement is settled and never throws:
 * a presenter that throws is treated as "nobody answered", because a channel
 * failing is not the user refusing.
 *
 * 日本語
 * 1 つのチャネル用の ask ハンドラー。
 *
 * 返されるハンドラーは判定が決着したときに resolve し、決して throw しない。
 * presenter が例外を投げた場合は「誰も答えなかった（aborted）」として扱う。
 * チャネルの故障はユーザーの拒否ではないため。
 *
 * 【補足】処理の流れ:
 * 1. 最初のチェック結果が ask でなければ（想定外なので）rejected を返す
 * 2. Promise を作り、settle（1 回だけ resolve する関数）を用意する
 * 3. 既に中断済みなら aborted。そうでなければ AbortSignal の abort イベントを購読
 * 4. 再チェック結果（onToolCheckResult）を購読: allow なら承認、deny なら（auto/dontAsk のときだけ）拒否、
 *    まだ ask ならプロンプトを描き直す
 * 5. onPromptShown 通知を出してから presenter.present() でプロンプトを表示
 * いずれかが settle を呼んだ時点で、購読解除・後片付けをしてから resolve する。
 */
export function createAskHandler(
  presenter: AskPresenter,
  options?: AskHandlerOptions,
): HostAskHandler {
  return async (ctx) => {
    const first = ctx.toolCheckResult;
    if (first.kind !== 'ask') {
      // The module only calls a handler for an ask; anything else is a bug
      // upstream, and approving on a result we did not read would be worse.
      // 権限モジュールは ask のときしかハンドラーを呼ばない。それ以外は上流のバグであり、
      // 中身を読んでいない結果で承認する方がもっと悪いので拒否する。
      return { kind: 'rejected' };
    }

    const call = {
      toolUseId: ctx.toolUseId,
      agentId: ctx.agentId,
      toolName: ctx.toolName,
      input: ctx.input,
    };

    // 【補足】settled: 既に決着したかのフラグ（二重 resolve 防止）。他の 3 つは後片付け用の関数を保持する変数。
    let settled = false;
    let teardown: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    let onAbort: (() => void) | undefined;

    return await new Promise<AskSettlement>((resolve) => {
      const settle = (result: AskSettlement): void => {
        if (settled) {
          return;
        }
        settled = true;

        runLogger.log(
          `[permission-ask] settle tool=${call.toolName} id=${call.toolUseId} ` +
            `result=${result.kind}` +
            (result.kind === 'approved' && result.input
              ? ` amendedInputKeys=[${Object.keys(result.input).join(',')}]`
              : '') +
            (result.kind === 'rejected' && result.reason
              ? ` reason="${result.reason}"`
              : ''),
        );

        // Unhook before resolving: a listener that fires during teardown must
        // not reach a settled promise.
        // resolve の前に購読を外す: 後片付け中に発火したリスナーが、決着済みの Promise に届いてはならない。
        unsubscribe?.();
        if (onAbort) {
          ctx.signal?.removeEventListener('abort', onAbort);
        }
        try {
          teardown?.();
        } catch {
          // A channel failing to take its prompt down cannot change the answer.
          // チャネルがプロンプトを消すのに失敗しても、回答は変わらない。
        }

        resolve(result);
      };

      if (ctx.signal?.aborted) {
        settle({ kind: 'aborted' });
        return;
      }

      if (ctx.signal) {
        onAbort = () => settle({ kind: 'aborted' });
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }

      // 【補足】プロンプト表示中にルールやモードが変わると権限が再チェックされ、その結果がここに届く。
      // 例: ユーザーが別画面で「常に許可」ルールを追加した → allow が届き、プロンプトは自動で閉じる。
      unsubscribe = ctx.onToolCheckResult((result) => {
        const fresh = result as HostCheckResult;
        if (fresh.kind === 'allow') {
          // A recheck settling the prompt is its own winner party: without
          // this the execution gate cannot tell a recheck's allow from an
          // ask nobody answered.
          // 再チェックによる決着は、それ自体を勝者（winnerParty='recheck'）として記録する。これがないと
          // 実行ゲートは「再チェックによる allow」と「誰も答えなかった ask」を区別できない。
          options?.getAskFacts?.()?.record(call.toolUseId, {
            winnerParty: 'recheck',
          });
          settle({ kind: 'approved' });
          return;
        }
        if (fresh.kind === 'deny') {
          // A recheck's deny settles the prompt only in non-prompting modes
          // (auto, dontAsk); elsewhere the prompt stands so a rule written
          // mid-decision cannot dismiss the dialog.
          // 再チェックの deny でプロンプトを決着させるのは、プロンプトを出さないモード（auto, dontAsk）のときだけ。
          // それ以外ではプロンプトを残し、判断中に書かれたルールでダイアログが消されないようにする。
          const mode = options?.getCurrentMode?.();
          if (
            mode !== undefined &&
            mode !== PermissionModes.Auto &&
            mode !== PermissionModes.DontAsk
          ) {
            return;
          }
          // The recheck's own denial wording (a mode switch refusing a pending
          // prompt, a rule written elsewhere) is the true account of why the
          // call did not run — carry it so it lands as the denialMessage
          // instead of being lost to the original ask wording downstream.
          // 再チェック自身の拒否文言（保留中のプロンプトをモード切替が拒否した、別の場所でルールが書かれた等）が、
          // 呼び出しが実行されなかった本当の理由である。後段で元の ask の文言に埋もれないよう、
          // denialMessage として届くように引き継ぐ。
          const recheckReason = fresh.extra?.denialReason?.message;
          options?.getAskFacts?.()?.record(call.toolUseId, {
            winnerParty: 'recheck',
          });
          settle({
            kind: 'rejected',
            ...(recheckReason ? { reason: recheckReason } : {}),
          });
          return;
        }
        presenter.refresh?.(promptForCheck(fresh, call));
      });

      const prompt = promptForCheck(first, call);
      try {
        options?.onPromptShown?.(prompt);
      } catch {
        // A notification failing cannot change the answer the user gives.
        // 通知が失敗しても、ユーザーの回答は変わらない。
      }
      try {
        teardown = presenter.present(prompt, settle);
      } catch {
        settle({ kind: 'aborted' });
      }
    });
  };
}

/**
 * Remember an approval, in both the places it has to be remembered.
 *
 * "Always allow" means two writes that must not drift: the settings file, so it
 * survives a restart, and the module's live rules, so the very next call in this
 * turn already sees it. The module deliberately does not write settings and the
 * settings layer deliberately does not judge, so something has to do both — and
 * it should be one function rather than five channels each doing it slightly
 * differently.
 *
 * Mode and directory changes ride along because a prompt option can carry them
 * ("accept edits from now on", "trust this folder").
 *
 * 日本語
 * 承認を、記憶すべき 2 か所の両方に記憶する。
 *
 * 「常に許可」は食い違ってはならない 2 つの書き込みを意味する: 再起動後も残るように設定ファイルへ、
 * そして同じターン内の次の呼び出しから即座に効くように権限モジュールのメモリ上のルールへ。
 * 権限モジュールはあえて設定を書かず、設定層はあえて判定しないので、両方を行う誰かが必要になる —
 * それは 5 つのチャネルがそれぞれ少しずつ違うやり方で行うより、1 つの関数であるべきだ。
 *
 * モード変更とディレクトリ変更も一緒に扱う。プロンプトの選択肢がそれらを伴うことがあるため
 * （「今後は編集を受け入れる」「このフォルダを信頼する」）。
 *
 * 【補足】scope の意味: 'once'=今回だけ（何も記憶しない）、'session'=このセッション中だけ、
 * 'persist'=設定ファイルに永続化、'cancel'=拒否。updatesForApprovalScope がスコープに応じて
 * suggestions を実際の更新リストに変換する。
 */
export function rememberApproval(params: {
  permission: SessionPermissionManager;
  scope: 'once' | 'session' | 'persist' | 'cancel';
  suggestions: PermissionUpdate[] | undefined;
  /** Absent in tests and in hosts with nowhere to write. （テストや書き込み先がないホストでは未指定） */
  settingsWriter?: SettingsWriter;
  /** Mode changes go through the host, which owns their side effects. （モード変更はホスト経由で行う。副作用を持つのはホストのため） */
  onModeChange?: (mode: PermissionMode) => void;
}): void {
  const updates = updatesForApprovalScope(params.scope, params.suggestions);
  if (!updates || updates.length === 0) {
    runLogger.log(
      `[permission-ask] remember scope=${params.scope} → no updates to apply`,
    );
    return;
  }

  runLogger.log(
    `[permission-ask] remember scope=${params.scope} updates=[${updates
      .map((u) => {
        if (u.type === 'addRules') {
          return `addRules(${u.behavior}:${u.rules
            .map((r) => r.toolName)
            .join('|')}→${u.destination})`;
        }
        if (u.type === 'setMode') {
          return `setMode(${u.mode}→${u.destination})`;
        }
        return `${u.type}(→${u.destination})`;
      })
      .join(', ')}] persist=${params.settingsWriter ? 'yes' : 'no'}`,
  );

  // 【補足】(1) 設定ファイルへの永続化 → (2) メモリ上のルールへの反映 → (3) モード変更 → (4) 追加ディレクトリ更新 の順。
  if (params.settingsWriter) {
    persistPermissionUpdates(updates, params.settingsWriter);
  }

  const applied = applyUpdatesToRules(params.permission.getRules(), updates);
  params.permission.setRules(applied.rules);

  if (applied.mode) {
    // Through the host: a mode switch rebuilds the tool set, and
    // the module knows nothing about either.
    // ホスト経由で行う: モード切替はツールセットを作り直すが、権限モジュールはどちらも知らない。
    runLogger.log(`[permission-ask] remember → mode change to ${applied.mode}`);
    params.onModeChange?.(applied.mode);
  }

  if (
    applied.addedDirectories.length > 0 ||
    applied.removedDirectories.length > 0
  ) {
    runLogger.log(
      `[permission-ask] remember → dirs +[${applied.addedDirectories.join(',')}] ` +
        `-[${applied.removedDirectories.join(',')}]`,
    );
    const removed = new Set(applied.removedDirectories);
    params.permission.setAdditionalDirectories([
      ...params.permission
        .getAdditionalDirectories()
        .filter((dir) => !removed.has(dir)),
      ...applied.addedDirectories,
    ]);
  }
}

// ---------------------------------------------------------------------------
// PermissionRequest hook integration
// PermissionRequest フックとの連携
// ---------------------------------------------------------------------------

/**
 * A PermissionRequest hook's verdict. Structurally identical to the host hook
 * system's `HookPermissionDecision`, but kept as a local shape so this file does
 * not depend on the hooks module (which would invert the layering).
 *
 * 日本語
 * PermissionRequest フックの判定結果。ホストのフックシステムの `HookPermissionDecision` と構造的に同一だが、
 * このファイルが hooks モジュールに依存しないようローカルな型として持つ（依存すると層構造が逆転する）。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、名前が違っても形が同じなら代入できる。
 * Java の名前的型付けとの違いで、こうした「同じ形の別定義」で依存を切ることができる。
 */
export interface PermissionRequestHookVerdict {
  behavior: 'allow' | 'deny';
  /** The call as the hook wants it to run, when it amended the arguments. （フックが引数を修正した場合の、実行してほしい形の入力） */
  updatedInput?: Record<string, unknown>;
  /** Rule changes the hook wants applied and remembered. （フックが適用・記憶してほしいルール変更） */
  updatedPermissions?: PermissionUpdate[];
  message?: string;
  /** On a deny, stop the current turn. （deny の場合、現在のターンを停止する） */
  interrupt?: boolean;
}

/**
 * What a host supplies so a PermissionRequest hook can answer a prompt before any
 * human or channel is asked.
 *
 * Automation uses this to allow or deny programmatically and, on allow, to write
 * rule changes at the same time — the `updatedPermissions` half that this task
 * restores. A verdict of `undefined` means "no opinion": no hook system, the hook
 * produced nothing, or it declined to decide, and the prompt is shown as usual.
 *
 * 日本語
 * 人間やチャネルに尋ねる前に、PermissionRequest フックがプロンプトに答えられるよう、ホストが提供するもの。
 *
 * 自動化はこれを使ってプログラム的に許可/拒否し、許可の際にはルール変更も同時に書き込める —
 * この作業で復元した `updatedPermissions` の部分。判定が `undefined` なら「意見なし」:
 * フックシステムがない、フックが何も出力しなかった、または判断を辞退した場合で、プロンプトは通常どおり表示される。
 * 【補足】実装は同じディレクトリの hook-bridge.ts（createPermissionRequestHookBridge）。
 */
export interface PermissionRequestHookBridge {
  getVerdict(params: {
    toolName: string;
    input: Record<string, unknown>;
    suggestions: PermissionUpdate[] | undefined;
    /** Aborted once the hook's answer is no longer wanted; stops a running hook. （フックの回答が不要になったら中断され、実行中のフックを止める） */
    signal?: AbortSignal;
  }): Promise<PermissionRequestHookVerdict | undefined>;

  /** The module an allow's rule updates land on. （allow に伴うルール更新を反映する先の権限モジュール） */
  permission: SessionPermissionManager;
  /**
   * The session's ask-facts store, where a hook win is recorded. Required, like
   * `permission`: every bridge is built from a config that has one.
   *
   * 日本語
   * フックが勝ったことを記録する、セッションの ask-facts ストア。`permission` と同様に必須:
   * どのブリッジもストアを持つ config から作られるため。
   */
  askFacts: AskFactsStore;
  /** Where persistent rule writes go. Absent in tests and hosts with no disk. （永続ルールの書き込み先。テストやディスクのないホストでは未指定） */
  settingsWriter?: SettingsWriter;
  /** Mode changes go through the host, which owns their side effects. （モード変更はホスト経由。副作用を持つのはホストのため） */
  onModeChange?: (mode: PermissionMode) => void;
  /**
   * Called when a deny verdict asks to stop the turn.
   *
   * `createPermissionRequestHookBridge` defaults this to the session's Config
   * slot; a channel that already holds the turn's AbortController overrides it.
   *
   * 日本語
   * deny の判定がターンの停止を求めたときに呼ばれる。
   *
   * `createPermissionRequestHookBridge` はこれをセッションの Config のスロットを既定値にする。
   * ターンの AbortController を既に持っているチャネルは上書きする。
   */
  onInterrupt?: () => void;
}

/**
 * Apply a hook's rule updates the same way a remembered approval is applied: to the
 * live module and to disk. Hook updates already carry their destination, so they go
 * straight through `applyUpdatesToRules` rather than the approval-scope mapping.
 *
 * 日本語
 * フックのルール更新を、記憶された承認と同じやり方で適用する: メモリ上の権限モジュールとディスクの両方へ。
 * フックの更新は既に書き込み先（destination）を持っているので、承認スコープの変換を通さず
 * 直接 `applyUpdatesToRules` に渡す。
 * 【補足】rememberApproval とほぼ同じ処理だが、updatesForApprovalScope を通さない点が異なる。
 */
function applyHookPermissionUpdates(
  bridge: PermissionRequestHookBridge,
  updates: PermissionUpdate[],
): void {
  if (bridge.settingsWriter) {
    persistPermissionUpdates(updates, bridge.settingsWriter);
  }

  const applied = applyUpdatesToRules(bridge.permission.getRules(), updates);
  bridge.permission.setRules(applied.rules);

  if (applied.mode) {
    bridge.onModeChange?.(applied.mode);
  }

  if (
    applied.addedDirectories.length > 0 ||
    applied.removedDirectories.length > 0
  ) {
    const removed = new Set(applied.removedDirectories);
    bridge.permission.setAdditionalDirectories([
      ...bridge.permission
        .getAdditionalDirectories()
        .filter((dir) => !removed.has(dir)),
      ...applied.addedDirectories,
    ]);
  }
}

/**
 * Consult a PermissionRequest hook and, when it decides, produce the settlement.
 *
 * Returns an approval (carrying any amended input, and applying the hook's rule
 * updates) or a refusal (honouring an interrupt) when the hook takes a position,
 * and `undefined` when it has none — the caller then shows the prompt as usual.
 * A hook that throws counts as no opinion.
 *
 * Extracted so channels whose presenter cannot simply be gated ahead of the hook
 * — the remote worker registers and "shows" synchronously and races rechecks —
 * can consult the hook the same way the presenter/handler decorators do, without
 * duplicating the verdict mapping.
 *
 * 日本語
 * PermissionRequest フックに問い合わせ、フックが判断した場合はその決着を作る。
 *
 * フックが立場を示した場合は承認（修正後の入力を伴い、フックのルール更新を適用）または
 * 拒否（interrupt 指定を尊重）を返し、示さなかった場合は `undefined` を返す — 呼び出し側は通常どおり
 * プロンプトを表示する。例外を投げたフックは「意見なし」とみなす。
 *
 * 独立した関数として切り出したのは、フックより前に presenter を単純にゲートできないチャネル —
 * remote worker は同期的に登録して「表示」し、再チェックと競争する — でも、presenter/handler の
 * デコレーターと同じやり方でフックに問い合わせられるようにし、判定の変換を重複させないため。
 */
export async function consultPermissionRequestHook(
  bridge: PermissionRequestHookBridge,
  params: {
    toolName: string;
    input: Record<string, unknown>;
    suggestions: PermissionUpdate[] | undefined;
    signal?: AbortSignal;
  },
): Promise<AskSettlement | undefined> {
  let verdict: PermissionRequestHookVerdict | undefined;
  try {
    verdict = await bridge.getVerdict(params);
  } catch {
    verdict = undefined;
  }

  if (verdict?.behavior === 'allow') {
    if (verdict.updatedPermissions?.length) {
      applyHookPermissionUpdates(bridge, verdict.updatedPermissions);
    }
    return verdict.updatedInput
      ? { kind: 'approved', input: verdict.updatedInput }
      : { kind: 'approved' };
  }

  if (verdict?.behavior === 'deny') {
    if (verdict.interrupt) {
      bridge.onInterrupt?.();
    }
    // The hook's message is the denial reason: without it the model only sees
    // a generic refusal and cannot tell what the hook objected to.
    // フックのメッセージを拒否理由にする: これがないとモデルには一般的な拒否しか見えず、
    // フックが何に異議を唱えたのか分からない。
    return {
      kind: 'rejected',
      reason: verdict.message ?? 'Permission denied by hook.',
    };
  }

  return undefined;
}

/**
 * Race a channel's presenter against a PermissionRequest hook.
 *
 * The prompt is shown immediately and the hook runs in parallel; whichever
 * settles first wins (`settle` is the settle-once guard). A hook with no
 * opinion, or one that throws, concedes to the channel; a late verdict after
 * settlement is dropped.
 *
 * 日本語
 * チャネルの presenter と PermissionRequest フックを競争させる。
 *
 * プロンプトは即座に表示され、フックは並行して実行される。先に決着した方が勝つ
 * （`settle` は 1 回だけ決着させるガード）。意見のないフックや例外を投げたフックはチャネルに譲る。
 * 決着後に届いた遅い判定は捨てる。
 *
 * 【補足】presenter を包む「デコレーター」パターン。管理者ルール（managedRule）由来の ask は
 * フックで上書きさせないため、フックを走らせずに元の presenter にそのまま委ねる。
 */
export function withPermissionRequestHook(
  presenter: AskPresenter,
  bridge: PermissionRequestHookBridge,
): AskPresenter {
  return {
    ...presenter,
    present(prompt, settle) {
      let disposed = false;
      let innerTeardown: (() => void) | undefined;
      // Stops the hook once the race is decided. A hook still waiting when
      // the channel wins (a terminal answer or cancel) gets SIGTERM, so it
      // can tell whoever it is waiting on that the prompt is gone.
      // 競争の勝敗が決まったらフックを止める。チャネルが勝った時点（最終回答またはキャンセル）で
      // まだ待っているフックには SIGTERM が送られ、フックは自分が待っている相手に
      // プロンプトが消えたことを伝えられる。
      const hookAbort = new AbortController();

      if (prompt.reason.attribution.type === 'managedRule') {
        return presenter.present(prompt, settle);
      }
      try {
        innerTeardown = presenter.present(prompt, settle);
      } catch {
        settle({ kind: 'aborted' });
        return () => {};
      }

      // 【補足】`void (async () => {...})()` は「非同期処理を起動して待たない」書き方。
      // void を付けて「Promise を意図的に放置している」ことを lint に示している。
      void (async () => {
        let settlement: AskSettlement | undefined;
        try {
          settlement = await consultPermissionRequestHook(bridge, {
            toolName: prompt.toolName,
            input: prompt.input,
            suggestions: prompt.suggestions,
            signal: hookAbort.signal,
          });
        } catch {
          // Hook errors concede the race — the user keeps the prompt.
          // フックのエラーは競争の放棄とみなす — ユーザーのプロンプトはそのまま残る。
          settlement = undefined;
        }
        if (disposed || !settlement) {
          return;
        }
        // The hook beat the channel: record the win before settling so the
        // gate sees it, then settle (no-op if the channel won first) and
        // take the prompt down.
        // フックがチャネルに勝った: ゲートが見られるよう決着前に勝利を記録し、それから決着させ
        // （チャネルが先に勝っていれば何もしない）、プロンプトを画面から消す。
        bridge.askFacts.record(prompt.toolUseId, { winnerParty: 'hook' });
        settle(settlement);
        innerTeardown?.();
      })();

      return () => {
        disposed = true;
        hookAbort.abort();
        innerTeardown?.();
      };
    },
  };
}

/**
 * Wrap a finished ask handler so a PermissionRequest hook gets first say.
 *
 * Channel-agnostic twin of `withPermissionRequestHook`: use this where the
 * presenter is built inside a channel factory (headless, ACP, remote worker).
 * Without a handler the hook runs serially and fails closed; with a handler it
 * races the channel and the first settlement wins.
 *
 * 日本語
 * 完成済みの ask ハンドラーを包み、PermissionRequest フックが最初に発言できるようにする。
 *
 * `withPermissionRequestHook` のチャネル非依存版: presenter がチャネルのファクトリ内部で作られる場合
 * （headless, ACP, remote worker）に使う。ハンドラーがなければフックを直列に実行し、
 * 意見がなければ拒否する（fail closed）。ハンドラーがあればチャネルと競争させ、最初の決着が勝つ。
 *
 * 【補足】分岐のまとめ:
 * 1. ask 以外、または管理者 ask → フックを使わずハンドラーへ（なければ拒否）
 * 2. ユーザー入力収集が目的のプロンプト or 致命的操作 → ハンドラー（チャネル）だけが決着できる
 * 3. ハンドラーなし（素の headless）→ フックだけで判定、意見なしなら拒否
 * 4. それ以外 → フックとハンドラーを競争させ、先に決着した方を採用
 */
export function withPermissionRequestHookHandler(
  handler: HostAskHandler | undefined,
  bridge: PermissionRequestHookBridge,
): HostAskHandler {
  return async (ctx) => {
    const first = ctx.toolCheckResult;
    if (first.kind !== 'ask') {
      return handler ? handler(ctx) : { kind: 'rejected' };
    }

    if (isManagedAsk(first)) {
      return handler ? handler(ctx) : { kind: 'rejected' };
    }

    // A prompt whose whole purpose is collecting user input (AskUser's
    // answers, the plan dialogs) is not an authorization prompt: a hook
    // allow/deny winning a race would close the dialog before that input
    // exists and run the tool on an incomplete input object. With a channel
    // attached, only the channel may settle it. Bare headless below keeps the
    // serial hook — there the hook is the only voice, so there is no race to
    // lose and nothing for a dialog to collect.
    // ユーザー入力を集めることが目的のプロンプト（AskUser の回答、plan のダイアログ）は認可のプロンプトではない:
    // フックの allow/deny が競争に勝つと、その入力が存在する前にダイアログが閉じ、不完全な入力で
    // ツールが実行されてしまう。チャネルが接続されている場合は、チャネルだけが決着させてよい。
    // 下の素の headless では直列のフックを維持する — そこではフックが唯一の声なので、
    // 負ける競争もダイアログが集めるものもない。
    if (handler && (isUnskippable(first) || isBypassImmune(first))) {
      // A catastrophic finding is the person's call too: a hook allow racing
      // the dialog would run the removal before anyone looked at it.
      // 致命的な検出も人間が判断すべきもの: フックの allow がダイアログと競争すると、
      // 誰も見ないうちに削除が実行されてしまう。
      return handler(ctx);
    }

    // Bare headless: no channel to race — the hook is the only voice.
    // 素の headless: 競争するチャネルがない — フックが唯一の声。
    if (!handler) {
      const settlement = await consultPermissionRequestHook(bridge, {
        toolName: ctx.toolName,
        input: ctx.input,
        suggestions: first.suggestions,
        signal: ctx.signal,
      });
      if (settlement) {
        bridge.askFacts.record(ctx.toolUseId, { winnerParty: 'hook' });
        return settlement;
      }
      return { kind: 'rejected' };
    }

    // Race the hook against the channel prompt; first settlement wins. The
    // hook is stopped once either side settles, or when the turn is aborted.
    // フックとチャネルのプロンプトを競争させ、最初の決着が勝つ。どちらかが決着するか、
    // ターンが中断されたらフックを止める。
    // 【補足】AbortSignal.any([...]) は「いずれかが中断されたら中断される」合成シグナルを作る（Node.js 20+）。
    const hookAbort = new AbortController();
    const hookSignal = ctx.signal
      ? AbortSignal.any([ctx.signal, hookAbort.signal])
      : hookAbort.signal;
    const hookSettlement = (async () => {
      try {
        return await consultPermissionRequestHook(bridge, {
          toolName: ctx.toolName,
          input: ctx.input,
          suggestions: first.suggestions,
          signal: hookSignal,
        });
      } catch {
        // Hook errors concede the race — the channel keeps the ask.
        // フックのエラーは競争の放棄 — ask はチャネルが持ち続ける。
        return undefined;
      }
    })();
    const channelSettlement = Promise.resolve(handler(ctx));

    return new Promise<AskSettlement>((resolve) => {
      let done = false;
      const finish = (settlement: AskSettlement): void => {
        if (!done) {
          done = true;
          hookAbort.abort();
          resolve(settlement);
        }
      };
      void hookSettlement.then((settlement) => {
        if (!settlement) {
          return;
        }
        // The hook beat the channel: record the win so the gate can
        // attribute the settlement, then settle (ignored if the channel won
        // first).
        // フックがチャネルに勝った: ゲートが決着の帰属を判別できるよう勝利を記録し、
        // それから決着させる（チャネルが先に勝っていれば無視される）。
        bridge.askFacts.record(ctx.toolUseId, { winnerParty: 'hook' });
        finish(settlement);
      });
      void channelSettlement.then(finish);
    });
  };
}
