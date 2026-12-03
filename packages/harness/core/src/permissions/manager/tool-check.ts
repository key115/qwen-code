/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回のツール呼び出しに対する権限判定の実行単位 ToolCheck。
// SessionPermissionManager.runCheck（session-permission-manager.ts）が毎回 new ToolCheck(...) して run() する。
// 判定の流れ（run）:
// 1. 最初のチェック（runFirstCheck）: チェッカーを解決し、ルール・モード層を適用して allow/deny/ask を得る
// 2. allow/deny ならそのまま判定結果に。ask で確認ハンドラーがなければ deny（fail-closed）
// 3. ask なら確認ハンドラー（UI）を呼ぶ。待っている間に設定が変われば onConfigChange で再チェックし、
//    結果を listeners 経由でハンドラーに届ける（ask-handler.ts の onToolCheckResult）
// 4. 承認されたら、承認後の入力で再チェックし、それでも deny なら deny にする（承認時の引数改変によるすり抜け防止）
import {
  configDiffers,
  mergeSnapshot,
  type ConfigSnapshot,
} from './decision/config-snapshot.js';
import type {
  AskHandler,
  CheckPermissionOptions,
  PermissionDecision,
  PermissionRequest,
  PermissionRules,
  RulesForTool,
  ToolCheckContext,
  ToolCheckResult,
} from './decision/index.js';
import { PermissionModes } from './decision/index.js';
import { suggestionForLiteralCommand } from '../../tools/shell-permissions/shellRuleMatching.js';
import {
  isAutoReviewShell,
  autoReviewMetadata,
} from '../permission-modes/auto/auto-review-policy.js';
import type { PermissionContext } from './types.js';
import { checkManagedToolRules } from '../../tools/tool-checkers/rule-precedence.js';
import type { ToolPermissionChecker } from './decision/types/tool-check.js';
import type { SkillCheckerDeps } from '../../tools/tool-checkers/content-checkers.js';
import type { ToolPermissionReason, ToolPermissionExtra } from '../../tools/tool-checkers/checker-reasons.js';

// 【補足】権限チェッカーが登録されていないツールを判定しようとしたときの例外。
// check() 経由（fallbackUnregistered=true）では捕捉されて allow 扱いになる。
export class UnregisteredToolError extends Error {
  constructor(readonly toolName: string) {
    super(`No permission checker is registered for tool: ${toolName}`);
    this.name = 'UnregisteredToolError';
  }
}

export type CheckerResolution = {
  checker: ToolPermissionChecker<ToolPermissionReason>;
  /** 工具审批由会话落定模式；内部读探针不进入模式层。 （ツールの承認はセッションがモードで確定させる。内部読み取りのプローブはモード層に入らない） */
  applyModeLayer: boolean;
};

/**
 * 会话向单次判定暴露的能力：配置快照、checker 解析、规则投影与模式落定。
 * 判定过程本身归 ToolCheck，会话只负责管理在途集合。
 *
 * 日本語
 * セッションが 1 回の判定に公開する機能: 設定のスナップショット、チェッカーの解決、ルールの投影、モードによる確定。
 * 判定の過程そのものは ToolCheck が担い、セッションは実行中の集合を管理するだけ。
 * 【補足】ToolCheck が SessionPermissionManager 全体に依存せず、必要な操作だけを受け取るための窓口
 * （Java でいうコールバック用インターフェース）。実装は SessionPermissionManager の toolCheckHost フィールド。
 */
export interface ToolCheckHost {
  getSkill(): SkillCheckerDeps | undefined;
  getSnapshot(): ConfigSnapshot;
  getInternalPaths?(cwd: string): ToolCheckContext['internalPaths'];
  getAskHandler(
    override: CheckPermissionOptions<ToolPermissionReason> | undefined,
  ): AskHandler<ToolPermissionReason> | undefined;
  resolveChecker(
    request: PermissionRequest,
    context: PermissionContext | undefined,
  ): CheckerResolution | undefined;
  getManagedRules():
    | import('./policy.js').PermissionPolicySnapshot['rules']
    | undefined;
  effectiveRules(rules: PermissionRules): PermissionRules;
  rulesForTool(rules: PermissionRules, toolName: string): RulesForTool;
  isMcpToolKnown(qualifiedName: string): boolean;
  getMcpServerPermissionAliases(serverName: string): readonly string[];
  getAutoClassifier(
    agentId: string,
  ): import('./decision/index.js').AutoClassifierView<ToolPermissionReason> | undefined;
  hasManagedRules(): boolean;
  resolveModeAsk(
    ask: Extract<ToolCheckResult<ToolPermissionReason>, { kind: 'ask' }>,
    ctx: ToolCheckContext<ToolPermissionReason>,
    toolName: string,
    input: Record<string, unknown>,
    context: PermissionContext | undefined,
  ):
    | ToolCheckResult<ToolPermissionReason>
    | Promise<ToolCheckResult<ToolPermissionReason>>;
}

/** 一次在途判定：首检、追问、配置变化重跑与最终决策都在这里闭环。 （実行中の 1 回の判定: 最初のチェック、確認、設定変化時の再実行、最終判定までをここで完結させる） */
// 【補足】主なフィールド:
// - snapshot: この判定が現在基づいている設定のスナップショット
// - listeners: 再チェック結果を受け取る確認ハンドラー側のリスナー
// - pending: 再チェックを直列に実行するための Promise チェーン（前の再チェックが終わってから次を処理）
// - armed: 確認ハンドラーを呼ぶ直前に true になる。それまでは設定変更通知を無視する
// - history: 再チェック結果の履歴
export class ToolCheck {
  readonly request: PermissionRequest;
  readonly context: PermissionContext | undefined;
  readonly override: CheckPermissionOptions<ToolPermissionReason> | undefined;
  readonly askHandler: AskHandler<ToolPermissionReason> | undefined;
  snapshot: ConfigSnapshot;
  readonly listeners = new Set<
    (result: ToolCheckResult<ToolPermissionReason>) => void
  >();
  pending: Promise<void> = Promise.resolve();
  armed = false;
  readonly history: Array<ToolCheckResult<ToolPermissionReason>> = [];
  private readonly host: ToolCheckHost;
  private readonly checkerResolver:
    | (() => CheckerResolution | undefined)
    | undefined;

  constructor(
    host: ToolCheckHost,
    request: PermissionRequest,
    context: PermissionContext | undefined,
    override: CheckPermissionOptions<ToolPermissionReason> | undefined,
    checkerResolver: (() => CheckerResolution | undefined) | undefined,
  ) {
    this.host = host;
    this.request = {
      ...request,
      agentId: context?.agentId ?? request.agentId,
    };
    this.context = context;
    this.override = override;
    this.askHandler = host.getAskHandler(override);
    this.snapshot = mergeSnapshot(host.getSnapshot(), override);
    this.checkerResolver = checkerResolver;
  }

  /** 配置变化时重跑；结果经 listeners 送达，不影响正在等待的追问。 （設定が変わったら再実行する。結果は listeners に届けられ、待機中の確認には影響しない） */
  // 【補足】スナップショットを作り直して前回と比べ（configDiffers）、変化があったときだけ再チェックを
  // pending のチェーンに繋ぐ。`.catch(() => {})` で再チェックの失敗がチェーン全体を壊さないようにしている。
  onConfigChange(host: ToolCheckHost): void {
    if (!this.armed) return;
    const next = mergeSnapshot(host.getSnapshot(), this.override);
    if (!configDiffers(this.snapshot, next)) return;
    this.snapshot = next;
    const rerun = this.executeRerun();
    this.pending = this.pending.then(() => rerun).catch(() => {});
  }

  // 【補足】判定のメイン処理（このファイル冒頭の「判定の流れ」を参照）。
  async run(
    fallbackUnregistered: boolean,
  ): Promise<PermissionDecision<ToolPermissionReason>> {
    try {
      const first = await this.runFirstCheck();
      if (first.kind !== 'ask') {
        return this.buildDecision(
          this.request,
          first,
          first.kind,
          'toolCheck',
          [],
        );
      }
      if (this.askHandler === undefined) {
        return this.buildDecision(this.request, first, 'deny', 'ask', []);
      }

      // 【補足】確認を出す時点のルールを覚えておく（承認後の再チェックで使う）。
      // ctx は AskHandler に渡す文脈。onToolCheckResult でリスナーを登録すると、再チェック結果が届く。
      const approvedRules = this.snapshot.rules;
      const ctx = {
        toolUseId: this.request.toolUseId,
        agentId: this.request.agentId,
        toolName: this.request.toolName,
        input: this.request.input,
        signal: this.request.signal,
        toolCheckResult: first,
        onToolCheckResult: (
          listener: (result: ToolCheckResult<ToolPermissionReason>) => void,
        ) => {
          this.listeners.add(listener);
          return () => {
            this.listeners.delete(listener);
          };
        },
      };

      // 【補足】ここから設定変更を受け付ける。直後に onConfigChange を 1 回呼び、最初のチェックから
      // ここまでの間に設定が変わっていれば即座に再チェックする（取りこぼし防止）。
      this.armed = true;
      this.onConfigChange(this.host);

      let handleResult;
      try {
        handleResult = await this.askHandler(ctx);
      } catch {
        handleResult = { kind: 'aborted' as const };
      }

      // 【補足】進行中の再チェックがすべて終わるのを待ってから最終判定を作る（history を確定させるため）。
      await this.pending;

      if (handleResult.kind !== 'approved') {
        const decision = this.buildDecision(
          this.request,
          first,
          'deny',
          'ask',
          this.history,
          handleResult.kind,
        );
        if (handleResult.kind === 'rejected' && handleResult.reason) {
          decision.denialMessage = handleResult.reason;
        }
        return decision;
      }

      const approvedRequest: PermissionRequest =
        handleResult.input !== undefined
          ? { ...this.request, input: handleResult.input }
          : this.request;
      const snapshot = mergeSnapshot(this.host.getSnapshot(), this.override);
      // Local edits do not revoke an unchanged manual approval. Managed rules
      // are read live by runChecker; amended inputs still use the latest rules.
      // ローカルのルール編集は、内容の変わっていない手動承認を取り消さない。管理ルールは runChecker が
      // その都度読む。入力が修正された場合は、引き続き最新のルールを使う。
      if (handleResult.input === undefined) snapshot.rules = approvedRules;
      // Approval settles the ask. Recheck rules without invoking Auto judges again.
      // 承認によって ask は決着する。Auto の判定器（分類器）を再度呼ばずにルールだけを再チェックする。
      // 【補足】第 3 引数 applyModeLayer: Auto モードのときは false にしてモード層（分類器）を通さない。
      const recheck = await this.runCheckFor(
        approvedRequest,
        snapshot,
        snapshot.permissionMode !== PermissionModes.Auto,
      );
      this.history.push(recheck);
      const decision = this.buildDecision(
        approvedRequest,
        first,
        recheck.kind === 'deny' ? 'deny' : 'allow',
        'ask',
        this.history,
        'approved',
      );
      if (recheck.kind === 'deny') {
        const extra = recheck.extra as ToolPermissionExtra | undefined;
        const message = extra?.denialReason?.message;
        if (message !== undefined) decision.denialMessage = message;
      }
      return decision;
    } catch (error) {
      // 【補足】未登録ツールの例外だけを、fallbackUnregistered=true のときに allow へ変換する。それ以外は再送出。
      if (
        !fallbackUnregistered ||
        (error as Error | undefined)?.name !== 'UnregisteredToolError'
      ) {
        throw error;
      }
      return unregisteredToolDecision(this.request);
    }
  }

  // 【補足】最初のチェック。チェッカーがなければ、管理ルールがある場合は管理ルールだけで判定し、
  // なければ UnregisteredToolError を投げる。
  private async runFirstCheck(): Promise<
    ToolCheckResult<ToolPermissionReason>
  > {
    const resolved = this.resolveChecker();
    const checker = resolved?.checker;
    if (!checker) {
      if (this.host.hasManagedRules()) {
        return this.managedOnlyCheck(this.request, this.snapshot);
      }
      throw new UnregisteredToolError(this.request.toolName);
    }
    return this.runChecker(
      this.request,
      this.snapshot,
      checker,
      resolved?.applyModeLayer ?? false,
    );
  }

  // 【補足】再チェック用。runFirstCheck と似ているが、チェッカーがなく管理ルールもなければ例外ではなく deny を返す。
  private async runCheckFor(
    request: PermissionRequest,
    snapshot: ConfigSnapshot,
    applyModeLayer = true,
  ): Promise<ToolCheckResult<ToolPermissionReason>> {
    const resolved = this.resolveChecker();
    const checker = resolved?.checker;
    if (!checker) {
      return this.host.hasManagedRules()
        ? this.managedOnlyCheck(request, snapshot, applyModeLayer)
        : { kind: 'deny' };
    }
    return this.runChecker(
      request,
      snapshot,
      checker,
      applyModeLayer && (resolved?.applyModeLayer ?? false),
    );
  }

  // 【補足】チェッカーがないツールを、管理ポリシーのルールだけで判定する（一致しなければ allow）。
  private managedOnlyCheck(
    request: PermissionRequest,
    snapshot: ConfigSnapshot,
    applyModeLayer = true,
  ): Promise<ToolCheckResult<ToolPermissionReason>> {
    const managed = this.host.getManagedRules();
    return this.runChecker(
      request,
      snapshot,
      {
        check: () =>
          (managed
            ? checkManagedToolRules(request.toolName, managed)
            : undefined) ?? { kind: 'allow' },
      },
      applyModeLayer,
    );
  }

  private resolveChecker(): CheckerResolution | undefined {
    return (
      this.checkerResolver?.() ??
      this.host.resolveChecker(this.request, this.context)
    );
  }

  // 【補足】チェッカーを実際に呼ぶ中核処理:
  // 1. スナップショットから ToolCheckContext（ctx）を作る（internalPaths は初回参照時に遅延計算）
  // 2. ルールを「管理ポリシー + セッション」の実効ルールに差し替え、管理ルールがあれば globalRules として追加
  // 3. モード層を適用する場合は resolveAsk を ctx に追加
  // 4. checker.check() を実行。Auto モードのシェルコマンドで allow になった場合は特別扱い（下記）
  // 5. 結果が ask でモード層があれば resolveAsk でモードに応じて確定させる
  // チェッカーが例外を投げたら deny（fail-closed）。
  private async runChecker(
    request: PermissionRequest,
    snapshot: ConfigSnapshot,
    checker: ToolPermissionChecker<ToolPermissionReason>,
    applyModeLayer: boolean,
  ): Promise<ToolCheckResult<ToolPermissionReason>> {
    const { context, host } = this;
    let internalPaths: ToolCheckContext['internalPaths'];
    const ctx: ToolCheckContext<ToolPermissionReason> = {
      get internalPaths() {
        return (internalPaths ??= host.getInternalPaths?.(snapshot.cwd));
      },
      mode: snapshot.permissionMode,
      rules: snapshot.rules,
      cwd: snapshot.cwd,
      additionalDirectories: snapshot.additionalDirectories,
      preToolUseHookVerdict: snapshot.preToolUseHookVerdict,
      rulesForTool: this.host.rulesForTool(snapshot.rules, request.toolName),
      toolName: request.toolName,
      toolUseId: request.toolUseId,
      agentId: request.agentId,
      signal: request.signal,
      skill: this.host.getSkill(),
      skillRules: context?.skillRules,
      isMcpToolKnown: (name) => this.host.isMcpToolKnown(name),
      getMcpServerPermissionAliases: (name) =>
        this.host.getMcpServerPermissionAliases(name),
      autoClassifier: this.host.getAutoClassifier(request.agentId ?? ''),
    };
    const rules = this.host.effectiveRules(snapshot.rules);
    Object.assign(ctx, {
      rules,
      rulesForTool: this.host.rulesForTool(rules, request.toolName),
    });
    const managedRules = this.host.getManagedRules();
    if (managedRules !== undefined) {
      Object.assign(ctx, { globalRules: managedRules });
    }
    if (applyModeLayer) {
      Object.assign(ctx, {
        resolveAsk: (
          ask: Extract<ToolCheckResult<ToolPermissionReason>, { kind: 'ask' }>,
        ) =>
          this.host.resolveModeAsk(
            ask,
            ctx,
            request.toolName,
            request.input,
            context,
          ),
      });
    }
    try {
      let result = await checker.check(request.input, ctx);
      // 【補足】Auto モードで、レビュー対象のシェルツールが allow になった場合:
      // - 明示的な allow ルールに一致した allow なら、autoReview のメタ情報を付けてそのまま許可
      // - それ以外（読み取り専用判定などによる暗黙の allow）なら、あえて ask に変えて分類器（resolveAsk）の審査に回す
      //   正確なルールを作れないコマンドは「常に許可」を出さない（persistable: false）
      if (
        ctx.resolveAsk &&
        ctx.mode === PermissionModes.Auto &&
        isAutoReviewShell(request.toolName) &&
        result.kind === 'allow'
      ) {
        const extra = result.extra as ToolPermissionExtra | undefined;
        if (extra?.explicitAllow) {
          result = {
            ...result,
            extra: {
              ...extra,
              autoReview: autoReviewMetadata(
                request.toolName,
                request.input,
                'explicit_allow',
              ),
            },
          };
        } else {
          const command = request.input['command'] as string;
          const suggestions = suggestionForLiteralCommand(
            request.toolName,
            command,
          );
          result = {
            kind: 'ask',
            reason: {
              message: `Allow ${request.toolName} to run: ${command}?`,
              attribution: { type: 'other', reason: 'Auto Shell review' },
            },
            extra: {
              ...extra,
              ...(suggestions.length === 0 ? { persistable: false } : {}),
            },
            suggestions,
          };
        }
      }
      if (result.kind === 'ask' && ctx.resolveAsk) {
        result = await ctx.resolveAsk(result);
      }
      return result;
    } catch {
      return { kind: 'deny' };
    }
  }

  // 【補足】最新の設定で再チェックし、履歴に追加して、登録されたリスナー（確認ハンドラー）全員に結果を届ける。
  private async executeRerun(): Promise<void> {
    const snapshot = mergeSnapshot(this.host.getSnapshot(), this.override);
    const result = await this.runCheckFor(this.request, snapshot);
    this.history.push(result);
    for (const listener of this.listeners) listener(result);
  }

  // 【補足】最終的な PermissionDecision を組み立てる。stages には toolCheck → recheck（履歴の数だけ）→ ask の順に記録し、
  // ask が実行された場合は確認時の文言（reason）と提案（suggestions）も載せる。
  private buildDecision(
    request: PermissionRequest,
    first: ToolCheckResult<ToolPermissionReason>,
    kind: PermissionDecision['kind'],
    decidedBy: 'toolCheck' | 'ask',
    history: Array<ToolCheckResult<ToolPermissionReason>>,
    settlement?: PermissionDecision['settlement'],
  ): PermissionDecision<ToolPermissionReason> {
    const askRan = decidedBy === 'ask';
    const askResult = first.kind === 'ask' ? first : undefined;
    const stages: PermissionDecision<ToolPermissionReason>['stages'] = [
      { stage: 'toolCheck', verdict: first.kind },
    ];
    for (const recheck of history) {
      stages.push({ stage: 'recheck', verdict: recheck.kind });
    }
    if (askRan) stages.push({ stage: 'ask', verdict: kind });

    const decision: PermissionDecision<ToolPermissionReason> = {
      kind,
      decidedBy,
      toolName: request.toolName,
      input: request.input,
      toolCheck: first,
      history,
      stages,
      toolUseId: request.toolUseId,
    };
    if (askRan && askResult !== undefined) {
      decision.reason = askResult.reason;
      if (askResult.suggestions !== undefined) {
        decision.suggestions = askResult.suggestions;
      }
    }
    if (settlement !== undefined) decision.settlement = settlement;
    return decision;
  }
}

// 【補足】チェッカー未登録ツールに対するフォールバックの判定（allow）。decisionPoint でフォールバックだったことを記録する。
function unregisteredToolDecision(
  request: PermissionRequest,
): PermissionDecision<ToolPermissionReason> {
  return {
    kind: 'allow',
    decidedBy: 'toolCheck',
    toolName: request.toolName,
    input: request.input,
    toolUseId: request.toolUseId,
    toolCheck: {
      kind: 'allow',
      extra: { decisionPoint: 'unregistered_tool_fallback.allow' },
    },
    history: [],
    stages: [{ stage: 'toolCheck', verdict: 'allow' }],
  };
}
