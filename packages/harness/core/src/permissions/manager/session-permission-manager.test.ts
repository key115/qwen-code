/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateFileAttachment, getChangedFiles, processAtMentionedFiles } from '../../attachments/generators/file-generators.js';
import { getRelevantMemoriesAttachments } from '../../attachments/generators/memory-generators.js';
import { pathPermissionContextOf } from '../../attachments/path-permission.js';
import type { AttachmentToolUseContext } from '../../attachments/types.js';
import type { ConfigService, ConfigValueListener } from '../../config-service/config-service.js';
import type { Config } from '../../config/config.js';
import { parseMcpToolName } from '../../mcp/tools/mcp-names.js';
import { TEST_POLICY_KEY, createPermissionManager } from '../../test-utils/config.js';
import { canReadFileWithoutPrompt } from '../../tools/file-read-permission.js';
import { createReadDenyResultFilter, isFileReadDenied } from '../../tools/filesystem-permissions/filesystem.js';
import { qwenInternalPathDeps } from '../../tools/filesystem-permissions/internal-path-deps.js';
import { checkEditableInternalPath } from '../../tools/filesystem-permissions/internalPaths.js';
import { confirmManagedSearchRead } from '../../tools/filesystem-permissions/search-permissions.js';
import { GlobTool } from '../../tools/glob.js';
import { RipGrepTool } from '../../tools/ripGrep.js';
import { _setPowerShellParserRunnerForTest } from '../../tools/shell-permissions/powerShellParser.js';
import type { ToolPermissionReason } from '../../tools/tool-checkers/checker-reasons.js';
import { createToolCheckerMap } from '../../tools/tool-checkers/checker-registry.js';
import { createMcpToolChecker } from '../../tools/tool-checkers/checkers/mcp-checker.js';
import type { SkillCheckerDeps } from '../../tools/tool-checkers/content-checkers.js';
import { withHookAsk, withToolLevelRules } from '../../tools/tool-checkers/rule-precedence.js';
import type { HostToolCheckContext, HostToolChecker } from '../../tools/tool-checkers/rule-precedence.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import { createFileStateCacheWithSizeLimit, createToolFileStateCache } from '../../utils/fileStateCache.js';
import { ripGrep } from '../../utils/ripgrep.js';
import { initializeShellParsers } from '../../utils/shell-utils.js';
import { _resetPowerShellRuntimeForTest, _setPowerShellRuntimeForTest } from '../../utils/shell/powerShell.js';
import { constrainAgentPermissions } from '../agent-tool-constraints.js';
import { createAskHandler, withPermissionRequestHook, withPermissionRequestHookHandler } from '../ask-handler/ask-handler.js';
import type { PermissionRequestHookBridge } from '../ask-handler/ask-handler.js';
import { createAskFactsStore } from '../ask-handler/ask-facts.js';
import { checkInternalRead } from '../file-read.js';
import type { HostAskHandler } from '../../tools/tool-checkers/checker-reasons.js';
import type { AskHandler, PermissionMode, PermissionRules } from './decision/index.js';
import type { PermissionPolicySnapshot } from './policy.js';
// 【補足】このファイルの役割: SessionPermissionManager（セッション単位の権限判定の入口、session-permission-manager.ts）を
// 本物のチェッカー・本物のモード定義と組み合わせて動かす大規模な結合テスト。主なテーマは「管理ルール（managed rules）」。
// 管理ルール = 組織の管理者が配布するポリシー（policySettings）のルールで、ユーザーのローカル設定より優先される。
// テスト内では ConfigService の偽物（source）の getValue() が { disabledModes, rules: { deny, ask } } を返し、
// test-utils/config.ts の createPermissionManager() がそれを ManagedPolicy に変換して PermissionManager に組み込む。
// rules を書き換える update() を呼ぶと、次の判定から新しい管理ルールが読まれる（＝ポリシーが途中で届いた状況を再現できる）。
// 大まかな describe の構成:
//   - rule execution / rule recheck: 承認待ちの間や承認後にルールが変わったときの再チェック
//   - rule overrides: 呼び出しごとのチェッカー差し替え（override）があっても管理ルールが効くこと
//   - command / shell / powershell rules: シェルコマンドに対する管理ルールのマッチング
//   - file / content / mcp / tool rules: ファイルパス・スキル等の内容・MCP・ツール単位の管理ルール
//   - read channels: Glob/Grep の検索結果、添付ファイル、メモリ注入など「読み取り経路」での管理ルール適用
// 共通の前提: 管理ルールの deny はどのモード（yolo 含む）でも覆らず、管理ルールの ask は必ず人間の手動承認を要する。
import { checkWithOverride, recheckWithApproval } from '../../test-utils/config.js';

// 【補足】テスト用チェッカーを 'main' シーンに登録するヘルパー。
// withToolLevelRules でツール単位のルール（例: deny: ['Injected']）を、withHookAsk でフックの ask を適用するラッパーを被せ、
// 本番で組み込みチェッカーが受ける処理と同じ経路を通るようにする。
// `ReturnType<typeof createPermissionManager>` は「その関数の戻り値の型」を取り出す TypeScript の型演算。
function registerTestChecker(
  permission: ReturnType<typeof createPermissionManager>,
  name: string,
  checker: HostToolChecker,
): void {
  permission.permissionManager!.registerSceneCheckers('main', new Map([
    [name, withHookAsk(withToolLevelRules(name, checker))],
  ]));
}

// 【補足】判定が一度 allow/ask で決着した後、実行直前の「最終レビュー」で再判定したときに、
// その間に届いた管理ルールやシンボリックリンクの付け替えが正しく反映されるかを検証する。
// 実ファイルを使うため、一時ディレクトリに public/ と private/ を作り、link → public のシンボリックリンクを張る。
describe('rule execution', () => {
  type Rules = PermissionPolicySnapshot['rules'];
  type Handler = AskHandler<ToolPermissionReason>;
  let root: string;
  beforeEach(() => {
    // 【補足】macOS では /tmp が /private/tmp へのリンクなので、realpathSync で実パスに正規化しておく
    // （そうしないとパスのルール照合がずれる）。
    root = realpathSync(mkdtempSync(join(tmpdir(), 'managed-exec-')));
    for (const name of ['public', 'private']) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'file.txt'), name);
    }
    symlinkSync(join(root, 'public'), join(root, 'link'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  // 【補足】初期の管理ルール initial・確認ハンドラー handler・モード mode でセッションを作るヘルパー。
  // 既定モードは yolo（ローカルでは全部許可）なので、deny/ask が出ればそれは管理ルール由来だと分かる。
  // 戻り値の update() で管理ルールを差し替え、retarget() で link の向き先を public → private に付け替える。
  function setup(
    initial: Rules,
    handler?: Handler,
    mode: PermissionMode = 'yolo',
  ) {
    let rules = initial;
    // 【補足】ConfigService の偽物。getValue() は呼ばれるたびに最新の rules を返す（クロージャで変数 rules を参照）。
    // `<T>() => ... as T` は総称型（ジェネリクス）メソッドを満たすための型キャスト。
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const permission = createPermissionManager({
      cwd: root,
      permissionMode: mode,
      organizationPolicy: source,
      askHandler: handler,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    const request = {
      toolName: 'Read',
      input: { file_path: join(root, 'link', 'file.txt') },
      toolUseId: 'final-read',
    };
    return {
      permission,
      request,
      update(next: Rules) {
        rules = next;
      },
      retarget() {
        unlinkSync(join(root, 'link'));
        symlinkSync(join(root, 'private'), join(root, 'link'));
      },
    };
  }
  const denyPrivate = { deny: ['Read(/private/**)'], ask: [] };
  // 【補足】最終レビュー（recheckWithApproval = 同じリクエストでもう一度 check する）での挙動。
  // 1 回目の判定後に状況が変わっても、2 回目の判定は「その時点の」ルールとファイル実体で行われることを確かめる。
  describe('final managed permission review', () => {
    // 【補足】1 回目は allow でも、その後に届いた deny: Read の管理ルールで 2 回目は deny になる。
    it('denies a policy arriving after permission resolution', async () => {
      const s = setup(undefined);
      const first = await s.permission.check(s.request);
      expect(first.kind).toBe('allow');
      s.update({ deny: ['Read'], ask: [] });
      expect((await recheckWithApproval(s.permission, s.request, first)).kind).toBe(
        'deny',
      );
    });
    // 【補足】後から管理 ask が届いた場合、2 回目の判定で改めて手動承認を求める（handler が 1 回呼ばれる）。
    it('requests a new managed approval after permission resolution', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup(undefined, handler);
      const first = await s.permission.check(s.request);
      s.update({ deny: [], ask: ['Read(/public/**)'] });
      expect((await recheckWithApproval(s.permission, s.request, first)).kind).toBe(
        'allow',
      );
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】管理 ask の承認は使い回さない。check を 2 回すれば承認も 2 回求められる
    // （「前に承認したから」で管理ルールの確認をスキップさせないため）。
    it('treats a second check as a new managed approval', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: [], ask: ['Read(/public/**)'] }, handler);
      const first = await s.permission.check(s.request);
      expect(
        (await recheckWithApproval(s.permission, s.request, first)).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledTimes(2);
    });
    // 【補足】TOCTOU（チェック時と使用時のずれ）対策の検証。判定後に link が private を指すように変えられたら、
    // 再判定ではリンク先の実パスで private の deny ルールに当たり deny になる。
    it('denies a symlink retargeted after permission resolution', async () => {
      const s = setup(denyPrivate);
      const first = await s.permission.check(s.request);
      s.retarget();
      expect((await recheckWithApproval(s.permission, s.request, first)).kind).toBe(
        'deny',
      );
    });
    // 【補足】ユーザー確認（ask ルールによる普通の承認）の待ち中にリンクが付け替えられた場合も、
    // 承認後の再チェックでリンク先の変化を検出して deny にする。
    it('denies a symlink retargeted while an ordinary approval is pending', async () => {
      const s = setup(
        denyPrivate,
        async () => {
          s.retarget();
          return { kind: 'approved' };
        },
        'default',
      );
      s.permission.setRules({
        allow: {},
        deny: {},
        ask: { userSettings: ['Read'] },
      });
      expect((await s.permission.check(s.request)).kind).toBe('deny');
    });
    // 【補足】同じ管理 ask パターン（Read(/**)）に当たっていても、実ファイルが変わったら再承認を求める
    // （承認は「どの実ファイルか」に結び付いている）。
    it('asks again for a different actual file under the same managed pattern', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: [], ask: ['Read(/**)'] }, handler);
      const first = await s.permission.check(s.request);
      s.retarget();
      expect((await recheckWithApproval(s.permission, s.request, first)).kind).toBe(
        'allow',
      );
      expect(handler).toHaveBeenCalledTimes(2);
    });
    // 【補足】再判定は過去に承認された入力ではなく、作り直された最新の入力（private のパス）で行われる。
    it('checks the rebuilt invocation input instead of the old approved input', async () => {
      const s = setup(denyPrivate);
      const first = await s.permission.check(s.request);
      expect(
        (
          await recheckWithApproval(
            s.permission,
            {
              ...s.request,
              input: { file_path: join(root, 'private', 'file.txt') },
            },
            first,
          )
        ).kind,
      ).toBe('deny');
    });
    // 【補足】constrainAgentPermissions で子エージェント用に制約（許可ツールは Read のみ等）を掛けた権限では、
    // 管理 ask を承認できる手段がないので deny になる。最終レビューでも子の制約が保持されることを確認する。
    it('retains child agent constraints during final review', async () => {
      const s = setup({ deny: [], ask: ['Read(/private/**)'] });
      const child = constrainAgentPermissions(s.permission, ['Read']);
      const first = await s.permission.check(s.request);
      expect((await recheckWithApproval(child, s.request, first)).kind).toBe(
        'deny',
      );
    });
    // 【補足】管理ルールが撤回されたら、次の判定は通常どおり allow に戻る。
    it('allows a later call after managed constraints are cleared', async () => {
      const s = setup(denyPrivate);
      const first = await s.permission.check(s.request);
      s.update({ deny: [], ask: [] });
      expect((await recheckWithApproval(s.permission, s.request, first)).kind).toBe(
        'allow',
      );
    });
  });
});

// 【補足】checkWithOverride（test-utils/config.ts）で呼び出しごとの上書き（確認ハンドラー差し替え等）や
// チェッカーの差し替えをしても、管理ルールの deny/ask が迂回されないことを検証する。
// cases には Bash・Read・Edit・Agent・Skill・Workflow・WebFetch・mcp_call の代表的な管理ルールと、それに当たる入力を並べている。
// `as const` は配列やオブジェクトを読み取り専用のリテラル型として固定する指定（$tool などテスト名の埋め込みにも使われる）。
describe('rule overrides', () => {
  type Rules = PermissionPolicySnapshot['rules'];
  type Handler = AskHandler<ToolPermissionReason>;
  const cases = [
    {
      tool: 'Bash',
      rule: 'Bash(git push:*)',
      input: { command: 'git push origin main' },
    },
    {
      tool: 'Read',
      rule: 'Read(/private/**)',
      input: { file_path: '/repo/private/secret.txt' },
    },
    {
      tool: 'Edit',
      rule: 'Edit(/private/**)',
      input: { file_path: '/repo/private/secret.txt' },
    },
    {
      tool: 'Agent',
      rule: 'Agent(Explore)',
      input: { subagent_type: 'explore' },
    },
    { tool: 'Skill', rule: 'Skill(review:*)', input: { skill: '/review-pr' } },
    { tool: 'Workflow', rule: 'Workflow(build)', input: { name: 'build' } },
    {
      tool: 'WebFetch',
      rule: 'WebFetch(nodejs.org)',
      input: { url: 'https://nodejs.org/api/fs.html' },
    },
    {
      tool: 'mcp_call',
      rule: 'mcp__files__read',
      input: { toolName: 'mcp__files__read', arguments: {} },
    },
  ] as const;
  function setup(
    initial: Rules,
    mode: PermissionMode = 'yolo',
    // 【補足】withSource=false なら管理ポリシーの取得元（organizationPolicy）を渡さない＝管理ルールなしの構成。
    withSource = true,
  ) {
    let rules = initial;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    // 【補足】auto モードの分類器の代わり。常に allow を返し、呼ばれたかどうかで「分類器に回ったか」を確認する。
    const resolveAuto = vi.fn(async () => ({ kind: 'allow' as const }));
    const checkerDeps = {
      skill: {
        isAllowedForMainSession: () => true,
        isDisabled: () => false,
        hasOnlySafeProperties: () => true,
      },
      mcpCall: {
        isKnownTool: (name: string) => name === 'mcp__files__read',
        parseQualifiedName: parseMcpToolName,
      },
    };
    const permission = createPermissionManager({
      organizationPolicy: withSource ? source : undefined,
      resolveAuto,
      cwd: '/repo',
      permissionMode: mode,
      checkerDeps,
    });
    return {
      permission,
      resolveAuto,
      checkers: createToolCheckerMap(checkerDeps),
      update(next: Rules) {
        rules = next;
      },
    };
  }
  const allow = () => ({ kind: 'allow' as const });
  // 【補足】Bash コマンド解析用のパーサー（tree-sitter 等）を全テストの前に 1 回だけ初期化する。
  beforeAll(() => initializeShellParsers());

  // 【補足】差し替えチェッカーがあっても管理ルールの判定が先に効くことを検証するグループ。
  describe('managed rules with replacement checkers', () => {
    // 【補足】上書き指定にチェッカーが含まれなくても、各ツールの管理 deny が効くこと。
    it.each(cases)(
      'keeps $tool deny when an override omits its checker',
      async ({ tool, rule, input }) => {
        const { permission } = setup({ deny: [rule], ask: [] });
        const decision = await checkWithOverride(permission, { toolName: tool, input, toolUseId: 'missing-checker' }, {}, );
        expect(decision.kind).toBe('deny');
      },
    );

    // 【補足】呼び出し側がチェッカーを差し替えても管理 deny が効き、拒否理由の attribution が managedRule になること。
    // 差し替えチェッカー（check）は呼ばれない＝管理 deny はチェッカー実行より前に判定される。
    it.each(cases)(
      'keeps $tool deny when the call replaces its checker',
      async ({ tool, rule, input }) => {
        const { permission } = setup({ deny: [rule], ask: [] });
        const check = vi.fn(allow);
        const decision = await checkWithOverride(permission, { toolName: tool, input, toolUseId: 'override-deny' }, {
          }, );
        expect(decision.kind).toBe('deny');
        expect(decision.toolCheck).toMatchObject({
          extra: { denialReason: { attribution: { type: 'managedRule' } } },
        });
        expect(check).not.toHaveBeenCalled();
      },
    );
    // 【補足】default/auto/yolo/acceptEdits のどのモードでも、管理 ask は毎回手動承認を求める。
    // 2 回呼んで handler が 2 回呼ばれ、auto 分類器（resolveAuto）は一度も呼ばれないこと（分類器で管理 ask を自動承認させない）。
    it.each(['default', 'auto', 'yolo', 'acceptEdits'] as const)(
      'requires manual approval on every overridden call in %s',
      async (mode) => {
        const { permission, resolveAuto } = setup(
          { deny: [], ask: ['Bash(git push:*)'] },
          mode,
        );
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          return { kind: 'approved' };
        });
        const override = {
          askHandler: handler,
        };
        for (let i = 0; i < 2; i++)
          expect(
            (
              await checkWithOverride(
                permission,
                {
                  toolName: 'Bash',
                  input: { command: 'git push origin main' },
                  toolUseId: `override-ask-${i}`,
                },
                override,
              )
            ).kind,
          ).toBe('allow');
        expect(handler).toHaveBeenCalledTimes(2);
        expect(resolveAuto).not.toHaveBeenCalled();
      },
    );
    // 【補足】dontAsk モードでは管理 ask を確認せずに deny にする（handler は呼ばれない）。
    it('denies an overridden managed ask in DontAsk', async () => {
      const { permission } = setup(
        { deny: [], ask: ['Bash(git push:*)'] },
        'dontAsk',
      );
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      expect(
        (
          await checkWithOverride(permission, {
              toolName: 'Bash',
              input: { command: 'git push origin main' },
              toolUseId: 'dont-ask',
            }, {
              askHandler: handler,
            }, )
        ).kind,
      ).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】チェッカー自身が deny を返す場合は、管理 ask より先にその deny が採用される。
    it('preserves replacement checker denials ahead of managed asks', async () => {
      const { permission } = setup({ deny: [], ask: ['Injected'] });
      const check = vi.fn(() => ({ kind: 'deny' as const }));
      registerTestChecker(permission, 'Injected', { check });
      expect(
        (
          await checkWithOverride(permission, {
              toolName: 'Injected',
              input: { command: 'git push origin main' },
              toolUseId: 'override-denies',
            }, {}, )
        ).kind,
      ).toBe('deny');
      expect(check).toHaveBeenCalledOnce();
    });
    // 【補足】管理ルールの追加 → 撤回の前後で、同じ登録チェッカーの結果が allow → deny → allow と追従すること。
    // deny のときはチェッカーを呼ばないので、チェッカーの呼び出しは allow の 2 回だけ。
    it('keeps replacement checkers constrained after updates and clears', async () => {
      const s = setup(undefined);
      const check = vi.fn(allow);
      registerTestChecker(s.permission, 'Injected', { check });
      const run = () =>
        checkWithOverride(
          s.permission,
          {
            toolName: 'Injected',
            input: { command: 'git push origin main' },
            toolUseId: 'set-checker',
          },
          {},
        );
      expect((await run()).kind).toBe('allow');
      s.update({ deny: ['Injected'], ask: [] });
      expect((await run()).kind).toBe('deny');
      s.update({ deny: [], ask: [] });
      expect((await run()).kind).toBe('allow');
      expect(check).toHaveBeenCalledTimes(2);
    });
    // 【補足】該当する管理ルールがなければ（取得元の有無にかかわらず）差し替えチェッカーの判断がそのまま使われる。
    it.each([false, true])(
      'preserves replacement behavior without matching rules (source=%s)',
      async (withSource) => {
        const { permission } = setup(
          { deny: ['Read(/private/**)'], ask: [] },
          'yolo',
          withSource,
        );
        const check = vi.fn(allow);
        registerTestChecker(permission, 'Injected', { check });
        expect(
          (
            await checkWithOverride(permission, {
                toolName: 'Injected',
                input: { command: 'git push origin main' },
                toolUseId: 'unmatched',
              }, {}, )
          ).kind,
        ).toBe('allow');
        expect(check).toHaveBeenCalledOnce();
      },
    );
    // 【補足】checkInternalRead（内部の事前読み取り判定 = probe）でも管理ルールの Read deny/ask が効く。
    // probe は確認ダイアログを出さないので、ask の場合も autoAllowed: false（自動許可しない）として返る。
    it.each(['deny', 'ask'] as const)(
      'keeps Read %s in an internal probe with a replacement pure checker',
      async (behavior) => {
        const { permission } = setup({
          deny: [],
          ask: [],
          [behavior]: ['Read(/private/**)'],
        });
        const main = vi.fn(allow);
        const result = await checkInternalRead(
          permission,
          {
            toolName: 'Read',
            input: { file_path: '/repo/private/secret.txt' },
            toolUseId: 'probe',
          },
          {
          },
        );
        expect(result).toEqual({
          denied: behavior === 'deny',
          autoAllowed: false,
        });
        expect(main).not.toHaveBeenCalled();
      },
    );
  });
});

// 【補足】ユーザーの承認待ちの間（handler 実行中）に管理ルールやモードなどが変わった場合の「承認後の再チェック」を検証する。
// 目的: 承認ダイアログが出ている間に新しい deny が届いたら、承認されても実行させない。一方で無関係な変更では
// 同じ承認を二度求めない（ユーザーを煩わせない）。
describe('rule recheck', () => {
  type Handler = AskHandler<ToolPermissionReason>;
  type Rules = PermissionPolicySnapshot['rules'];
  beforeAll(() => initializeShellParsers());
  function setup(
    initial: Rules,
    local: PermissionRules = {
      allow: {},
      deny: {},
      ask: { userSettings: ['Bash'] },
    },
    // 【補足】setup の引数: initial = 初期の管理ルール、local = ローカルルール（既定は「Bash は毎回確認」）、
    // getWorkingDir = 作業ディレクトリの取得関数（途中で変わるケースのテスト用）。
    // 戻り値の run() は checkWithOverride で 1 回判定する。askHandler を渡すとその呼び出しだけ確認ハンドラーを差し替える。
    getWorkingDir?: () => string,
  ) {
    let rules = initial;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const checkerDeps = {
      skill: {
        isAllowedForMainSession: () => true,
        isDisabled: () => false,
        hasOnlySafeProperties: () => true,
      },
      mcpCall: {
        isKnownTool: (name: string) => name === 'mcp__files__read',
        parseQualifiedName: parseMcpToolName,
      },
    };
    const permission = createPermissionManager({
      organizationPolicy: source,
      cwd: '/repo',
      getWorkingDir,
      permissionMode: 'default',
      rules: local,
      checkerDeps,
    });
    return {
      permission,
      update(next: Rules) {
        rules = next;
      },
      run(
        input: Record<string, unknown>,
        askHandler?: Handler,
        toolName = 'Bash',
        id = 'rule-recheck',
      ) {
        return checkWithOverride(
          permission,
          { toolName, input, toolUseId: id },
          { askHandler},
        );
      },
    };
  }
  const denyPush = { deny: ['Bash(git push:*)'], ask: [] };
  const askPush = { deny: [], ask: ['Bash(git push:*)'] };

  // 【補足】承認後の再チェックの各パターン。handler の中で s.update() を呼ぶことで「承認待ち中にルールが届いた」状況を作る。
  describe('managed rules after approval', () => {
    // 【補足】承認待ち中に管理 deny（git push 禁止）が届けば、承認されても deny。
    it('denies new command constraints applied while ordinary approval is pending', async () => {
      const s = setup(undefined);
      const handler = vi.fn<Handler>(async () => {
        s.update(denyPush);
        return { kind: 'approved' };
      });
      expect(
        (await s.run({ command: 'git push origin main' }, handler)).kind,
      ).toBe('deny');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】承認待ち中に管理 ask が新たに現れた場合でも、既に人間が手動承認しているので、
    // 追加の確認は出さずに allow（handler は 1 回だけ）。
    it('keeps one manual approval when a managed ask appears', async () => {
      const s = setup(undefined);
      const handler = vi.fn<Handler>(async () => {
        if (handler.mock.calls.length === 1) s.update(askPush);
        return { kind: 'approved' };
      });
      expect(
        (await s.run({ command: 'git push origin main' }, handler)).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】上と同じだが、上書きでなく setAskHandler で設定済みのハンドラーを使うケース。
    it('uses the installed handler once when a managed ask appears', async () => {
      const s = setup(undefined);
      const handler = vi.fn<Handler>(async () => {
        s.update(askPush);
        return { kind: 'approved' };
      });
      s.permission.setAskHandler(handler);
      expect((await s.run({ command: 'git push origin main' })).kind).toBe(
        'allow',
      );
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】既存の管理 ask を承認しても、待ち中に同じ内容の deny が届けば deny が勝つ。
    it('denies a new content rule after approving an existing managed ask', async () => {
      const s = setup(askPush);
      const handler = vi.fn<Handler>(async () => {
        s.update(denyPush);
        return { kind: 'approved' };
      });
      expect(
        (await s.run({ command: 'git push origin main' }, handler)).kind,
      ).toBe('deny');
    });
    // 【補足】承認時にユーザー（またはハンドラー）が入力を差し替えた場合（git status → git push）、
    // 差し替え後の入力で管理ルールを再チェックし deny にする。承認で禁止コマンドに書き換える抜け道を塞ぐ。
    it('checks approved replacement input against unchanged managed rules', async () => {
      const s = setup(denyPush);
      const handler = vi.fn<Handler>(async () => ({
        kind: 'approved',
        input: { command: 'git push origin main' },
      }));
      expect((await s.run({ command: 'git status' }, handler)).kind).toBe('deny');
    });
    // 【補足】入力オブジェクトを直接書き換えられた（新しいオブジェクトを返さない）場合も変更を検出する。
    it('detects in-place changes to the approved input', async () => {
      const s = setup(denyPush);
      const handler = vi.fn<Handler>(async (ctx) => {
        ctx.input['command'] = 'git push origin main';
        return { kind: 'approved' };
      });
      expect((await s.run({ command: 'git status' }, handler)).kind).toBe('deny');
    });
    // 【補足】差し替え後の入力も同じ管理 ask の範囲内なら、再確認せず差し替え後の入力で allow。
    it('accepts approved replacement input under the same managed ask', async () => {
      const s = setup({ deny: [], ask: ['Bash(echo:*)'] });
      const handler = vi.fn<Handler>(async (ctx) => {
        expect(ctx.input).toEqual({ command: 'echo first' });
        return { kind: 'approved', input: { command: 'echo second' } };
      });
      const result = await s.run({ command: 'echo first' }, handler);
      expect(result.kind).toBe('allow');
      expect(result.input).toEqual({ command: 'echo second' });
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】待ち中に無関係な管理ルール（*.secret の Read 禁止）が届いても、再確認しない。
    it('does not repeat an ordinary approval for an unrelated policy update', async () => {
      const s = setup(undefined);
      const handler = vi.fn<Handler>(async () => {
        s.update({ deny: ['Read(*.secret)'], ask: [] });
        return { kind: 'approved' };
      });
      expect((await s.run({ command: 'echo hello' }, handler)).kind).toBe(
        'allow',
      );
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】既存の管理 ask を承認済みで入力も変わっていなければ、無関係なルール追加で承認をやり直さない。
    it('retains an existing managed approval for unchanged input', async () => {
      const s = setup(askPush);
      const handler = vi.fn<Handler>(async () => {
        s.update({ deny: ['Read(*.secret)'], ask: askPush.ask });
        return { kind: 'approved' };
      });
      expect(
        (await s.run({ command: 'git push origin main' }, handler)).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】対話型ツール（質問ツール）では、承認結果の input（ユーザーの回答 { answer: 'yes' }）を保持し、
    // 再確認しないことを検証する。回答を捨てたり二度聞いたりしないため。
    it('preserves answer input without re-prompting an interaction tool', async () => {
      const s = setup(denyPush);
      registerTestChecker(s.permission, 'Question', {
        check: () => ({
          kind: 'ask',
          reason: {
            message: 'Answer',
            attribution: { type: 'interaction', reason: 'Collect an answer' },
          },
        }),
      });
      const handler = vi.fn<Handler>(async () => ({
        kind: 'approved',
        input: { answer: 'yes' },
      }));
      const result = await s.run({}, handler, 'Question');
      expect(result.kind).toBe('allow');
      expect(result.input).toEqual({ answer: 'yes' });
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】ファイルパスのルールでも、承認待ち中の ask → deny への変更が反映される。
    it('rechecks file path rules after approval', async () => {
      const s = setup({ deny: [], ask: ['Read(/private/**)'] });
      const handler = vi.fn<Handler>(async () => {
        s.update({ deny: ['Read(/private/**)'], ask: [] });
        return { kind: 'approved' };
      });
      expect(
        (await s.run({ file_path: '/repo/private/secret.txt' }, handler, 'Read'))
          .kind,
      ).toBe('deny');
    });
    // 【補足】mcp_call 経由の MCP ツール呼び出しでも、呼び出し先ツール（mcp__files__read）への新しい deny が反映される。
    it('rechecks the MCP target after approval', async () => {
      const s = setup(undefined, {
        allow: {},
        deny: {},
        ask: { userSettings: ['mcp__files__read'] },
      });
      const handler = vi.fn<Handler>(async () => {
        s.update({ deny: ['mcp__files__read'], ask: [] });
        return { kind: 'approved' };
      });
      expect(
        (await s.run({ toolName: 'mcp__files__read' }, handler, 'mcp_call')).kind,
      ).toBe('deny');
    });
    // 【補足】2 つの判定が同時に承認待ちになっている状況で、各判定が自分の入力に対して再チェックすることを検証する。
    // 手順: 1) first と second を同時に開始し、handler が 2 回呼ばれるまで待つ（vi.waitFor）
    //       2) 'echo first' だけを deny する管理ルールを追加して承認を解放
    //       3) first は deny、second は allow になる（判定間で状態が混ざらない）
    it('does not mix snapshots between two pending checks', async () => {
      const s = setup(undefined);
      let approve!: () => void;
      const pending = new Promise<void>((resolve) => {
        approve = resolve;
      });
      const handler = vi.fn<Handler>(async () => {
        await pending;
        return { kind: 'approved' };
      });
      const first = s.run({ command: 'echo first' }, handler, 'Bash', 'first');
      const second = s.run({ command: 'echo second' }, handler, 'Bash', 'second');
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
      s.update({ deny: ['Bash(echo first)'], ask: [] });
      approve();
      expect((await first).kind).toBe('deny');
      expect((await second).kind).toBe('allow');
      expect(handler).toHaveBeenCalledTimes(2);
    });
    // 【補足】チェッカーが同じ結果オブジェクト（sharedAsk）を使い回しても、並行する 2 つの承認が
    // お互いに干渉しないこと（オブジェクトの同一性で承認を管理していないこと）を検証する。
    it('keeps concurrent approvals separate when a checker reuses its result object', async () => {
      const s = setup({ deny: ['OtherTool'], ask: [] });
      const sharedAsk = {
        kind: 'ask',
        reason: {
          message: 'Approve',
          attribution: { type: 'other', reason: 'ordinary approval' },
        },
      } as const;
      registerTestChecker(s.permission, 'Shared', { check: () => sharedAsk });
      let approve!: () => void;
      const pending = new Promise<void>((resolve) => {
        approve = resolve;
      });
      const handler = vi.fn<Handler>(async () => {
        await pending;
        return { kind: 'approved' };
      });
      const first = s.run({ value: 'first' }, handler, 'Shared', 'shared-first');
      const second = s.run(
        { value: 'second' },
        handler,
        'Shared',
        'shared-second',
      );
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
      approve();
      expect((await first).kind).toBe('allow');
      expect((await second).kind).toBe('allow');
      expect(handler).toHaveBeenCalledTimes(2);
    });
    // 【補足】ルールのスナップショットが新しいオブジェクトに置き換わっても内容が同じなら、チェッカーを再実行しない
    // （参照ではなく内容で変化を判定している）。
    it('does not rerun for a replacement snapshot with identical rule content', async () => {
      const s = setup({ deny: ['OtherTool'], ask: [] });
      const check = vi.fn(() => {
        s.update({ deny: ['OtherTool'], ask: [] });
        return { kind: 'allow' as const };
      });
      registerTestChecker(s.permission, 'Stable', { check });
      expect((await s.run({}, undefined, 'Stable')).kind).toBe('allow');
      expect(check).toHaveBeenCalledOnce();
    });
    // 【補足】承認待ち中にモード・ローカルルール・追加ディレクトリが変わっても、新しい deny が生じなければ
    // 承認は 1 回で済むこと。2 回目の handler 呼び出しは rejected を返すので、再確認が起きればテストが失敗する。
    it.each(['mode', 'rules', 'directories'] as const)(
      'keeps one approval when %s changes without a new denial',
      async (field) => {
        const s = setup({ deny: ['OtherTool'], ask: [] });
        const ask = {
          kind: 'ask',
          reason: {
            message: 'Approve',
            attribution: { type: 'other', reason: 'ordinary approval' },
          },
        } as const;
        registerTestChecker(s.permission, 'Probe', { check: () => ask });
        const handler = vi.fn<Handler>(async () => {
          if (handler.mock.calls.length > 1) return { kind: 'rejected' };
          if (field === 'mode') s.permission.setPermissionMode('acceptEdits');
          if (field === 'rules')
            s.permission.setRules({
              allow: { session: ['Unrelated'] },
              deny: {},
              ask: {},
            });
          if (field === 'directories')
            s.permission.setAdditionalDirectories(['/changed']);
          s.update({ deny: ['AnotherTool'], ask: [] });
          return { kind: 'approved' };
        });
        expect((await s.run({ value: 'same' }, handler, 'Probe')).kind).toBe(
          'allow',
        );
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】承認待ち中にチェッカーが再登録されても、要求（ask の内容）が同じなら再確認しない。
    it('keeps one approval when the replacement checker has the same requirement', async () => {
      const s = setup({ deny: ['OtherTool'], ask: [] });
      const ask = {
        kind: 'ask',
        reason: {
          message: 'Approve',
          attribution: { type: 'other', reason: 'ordinary approval' },
        },
      } as const;
      registerTestChecker(s.permission, 'Probe', { check: () => ask });
      const handler = vi.fn<Handler>(async () => {
        if (handler.mock.calls.length > 1) return { kind: 'rejected' };
        registerTestChecker(s.permission, 'Probe', { check: () => ask });
        s.update({ deny: ['AnotherTool'], ask: [] });
        return { kind: 'approved' };
      });
      expect((await s.run({}, handler, 'Probe')).kind).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】承認待ち中に作業ディレクトリ（cwd）が変わっても、その呼び出しの再チェックは開始時の cwd（/repo）で行う。
    // チェッカーに渡った cwd を directories に記録し、2 回とも /repo であることを確認する。
    it('keeps the invocation working directory pinned during approval', async () => {
      let cwd = '/repo';
      const s = setup({ deny: ['OtherTool'], ask: [] }, undefined, () => cwd);
      const directories: string[] = [];
      registerTestChecker(s.permission, 'Probe', {
        check: (_input, ctx) => {
          directories.push(ctx.cwd);
          return {
            kind: 'ask',
            reason: {
              message: 'Approve',
              attribution: { type: 'other', reason: 'ordinary approval' },
            },
          };
        },
      });
      const handler = vi.fn<Handler>(async () => {
        if (handler.mock.calls.length > 1) return { kind: 'rejected' };
        cwd = '/different';
        s.update({ deny: ['AnotherTool'], ask: [] });
        return { kind: 'approved' };
      });
      expect((await s.run({ command: 'same' }, handler, 'Probe')).kind).toBe(
        'allow',
      );
      expect(handler).toHaveBeenCalledOnce();
      expect(directories).toEqual(['/repo', '/repo']);
    });
    // 【補足】安全性チェック/対話型ツールの確認文が承認待ち中に変わった場合、新しい ask を ctx.onToolCheckResult で
    // 表示中のハンドラーへ通知する（ダイアログの内容を最新化する）ことを検証する。新しい確認ダイアログは開かない。
    it.each(['safetyCheck', 'interaction'] as const)(
      'delivers a changed %s prompt to the current handler',
      async (type) => {
        const s = setup(undefined);
        let message = 'Original prompt';
        registerTestChecker(s.permission, 'Question', {
          check: () => ({
            kind: 'ask',
            reason: { message, attribution: { type, reason: message } },
          }),
        });
        const handler = vi.fn<Handler>(async (ctx) => {
          const updated = new Promise<void>((resolve) => {
            const unsubscribe = ctx.onToolCheckResult((result) => {
              expect(result).toMatchObject({
                kind: 'ask',
                reason: { message: 'Updated prompt' },
              });
              unsubscribe();
              resolve();
            });
          });
          message = 'Updated prompt';
          s.permission.setRules({
            allow: { session: ['OtherTool'] },
            deny: {},
            ask: {},
          });
          await updated;
          return { kind: 'approved', input: { answer: 'yes' } };
        });
        const result = await s.run({}, handler, 'Question');
        expect(result.kind).toBe('allow');
        expect(result.input).toEqual({ answer: 'yes' });
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】呼び出し時にモード・ルール・ディレクトリを上書きで固定していた場合、セッション側の設定が変わっても
    // その固定値で再チェックし、承認を再利用できることを検証する。
    it.each(['mode', 'rules', 'directories'] as const)(
      'respects a pinned %s override when reusing an approval',
      async (field) => {
        const s = setup({ deny: ['OtherTool'], ask: [] });
        registerTestChecker(s.permission, 'Probe', {
          check: () => ({
            kind: 'ask',
            reason: {
              message: 'Approve',
              attribution: { type: 'other', reason: 'ordinary approval' },
            },
          }),
        });
        const handler = vi.fn<Handler>(async () => {
          if (field === 'mode') s.permission.setPermissionMode('acceptEdits');
          if (field === 'rules')
            s.permission.setRules({
              allow: { session: ['Unrelated'] },
              deny: {},
              ask: {},
            });
          if (field === 'directories')
            s.permission.setAdditionalDirectories(['/changed']);
          s.update({ deny: ['AnotherTool'], ask: [] });
          return { kind: 'approved' };
        });
        const override =
          field === 'mode'
            ? { permissionMode: 'default' as const }
            : field === 'rules'
              ? { rules: { allow: {}, deny: {}, ask: {} } }
              : { additionalDirectories: ['/pinned'] };
        const result = await checkWithOverride(s.permission, { toolName: 'Probe', input: {}, toolUseId: 'pinned' }, { ...override, askHandler: handler}, );
        expect(result.kind).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】createAskHandler（実際の確認ハンドラー）の表示中にローカルの deny ルールだけが変わった場合の既存挙動を固定する。
    // ここでは allow になる（ローカルの deny 追加は承認済みの呼び出しを取り消さない、という従来の仕様）。
    // setTimeout(…, 0) で非同期に承認し、戻り値の関数はダイアログを閉じる際のキャンセル処理。
    it('preserves the existing local-only deny-update confirmation behavior', async () => {
      const s = setup({ deny: ['OtherTool'], ask: [] });
      const handler = createAskHandler(
        {
          present(_prompt, settle) {
            s.permission.setRules({
              allow: {},
              deny: { session: ['Bash'] },
              ask: {},
            });
            const timer = setTimeout(() => settle({ kind: 'approved' }), 0);
            return () => clearTimeout(timer);
          },
        },
        { getCurrentMode: () => s.permission.getPermissionMode() },
      );
      s.permission.setAskHandler(handler);
      expect((await s.run({ command: 'echo same' })).kind).toBe('allow');
    });
    // 【補足】入力に関数（callback）のような比較・複製できない値が含まれ、承認記録を取れない場合でも、
    // 普通の承認はそのまま通す（エラーにしない）。
    it('preserves ordinary host inputs when no comparable approval record can be captured', async () => {
      const s = setup(undefined);
      registerTestChecker(s.permission, 'Metadata', {
        check: () => ({
          kind: 'ask',
          reason: {
            message: 'Approve',
            attribution: { type: 'other', reason: 'ordinary approval' },
          },
        }),
      });
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      expect(
        (await s.run({ callback: () => undefined }, handler, 'Metadata')).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】チェッカー未登録のツール（Unknown）で無関係な管理ルールしかなければ、従来どおり allow にフォールバックする。
    it('keeps unrelated unregistered-tool fallback behavior', async () => {
      expect((await setup(denyPush).run({}, undefined, 'Unknown')).kind).toBe(
        'allow',
      );
    });
  });
});

// 【補足】チェッカーに渡される ToolCheckContext の globalRules（管理ルールのスナップショット）の受け渡しを検証する。
// 管理ルールはローカルルール（ctx.rules）とは別のフィールドで届き、ローカル状態へのコピーやモード変更をしないこと、
// ポリシー更新が既存・新規・子セッションのすべてに即座に反映されることが要点。
describe('command rules', () => {
  // 【補足】複数セッションで共有する管理ポリシーの取得元（ConfigService の偽物）。
  // update() でポリシーを差し替え、登録済みリスナーにも通知する。start/stop/onValueChange は vi.fn にして
  // 「権限マネージャーがこれらを呼ばない（購読せず判定時に毎回 getValue で読む）」ことを後で確認できるようにしている。
  function sharedSource(initial: PermissionPolicySnapshot | undefined) {
    let policy = initial;
    const listeners = new Set<ConfigValueListener>();
    const service: ConfigService = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      getValue: <T>(key: string) =>
        key === TEST_POLICY_KEY ? (policy as T) : undefined,
      onValueChange: vi.fn((_key, listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }),
      onError: () => () => {},
    };
    return {
      service,
      update(next: PermissionPolicySnapshot | undefined) {
        policy = next;
        for (const listener of listeners) listener(policy);
      },
    };
  }

  // 【補足】ローカルルール（ユーザー設定とセッションのルール）。管理ルールと混ざらないことの確認に使う。
  const localRules = {
    allow: { userSettings: ['Bash'] },
    deny: { session: ['OtherTool'] },
    ask: {},
  };
  const request = { toolName: 'Probe', input: {}, toolUseId: 'probe' };
  const policy: PermissionPolicySnapshot = {
    disabledModes: [],
    rules: { deny: ['Bash(rm:*)'], ask: ['Bash(git push:*)'] },
  };

  // 【補足】常に allow を返し、受け取った引数（特に第 2 引数の ctx）を記録するだけの観測用チェッカー。
  function observer() {
    return vi.fn(
      (_input: Record<string, unknown>, _ctx: HostToolCheckContext) => ({
        kind: 'allow' as const,
      }),
    );
  }

  // 【補足】'Probe' という組み込みツールに観測用チェッカーを割り当てたセッション権限マネージャーを作る。
  function manager(source: ConfigService | undefined, checker: HostToolChecker) {
    return createPermissionManager({
      organizationPolicy: source,
      cwd: '/repo',
      rules: localRules,
      builtinToolCheckers: new Map([['Probe', checker]]),
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
  }

  describe('global command rule context', () => {
    // 【補足】ctx.globalRules に管理ルールがそのまま届き、ctx.rules・getRules() はローカルルールのまま、
    // モードも default のまま変わらないことを検証する。
    it('delivers shared rules without copying them into local state or changing the mode', async () => {
      const check = observer();
      const permission = manager(sharedSource(policy).service, { check });
      await permission.check(request);
      const ctx = check.mock.lastCall![1];
      expect(ctx.globalRules).toEqual(policy.rules);
      expect(ctx.rules).toMatchObject(localRules);
      expect(permission.getRules()).toMatchObject(localRules);
      expect(permission.getPermissionMode()).toBe('default');
    });

    // 【補足】ポリシーの追加 → 空ルールへの置換 → rules なし → ポリシー自体なし（undefined）の各変化が、
    // 既存セッション（first, second）・子セッション（child）・後から作ったセッション（added）のすべてで次の判定に反映される。
    // また取得元の start/stop/onValueChange は呼ばれない（ライフサイクル管理は呼び出し側の責任）。
    it('reads replacements and removals in existing, new and child sessions', async () => {
      const source = sharedSource({ disabledModes: [] });
      const check = observer();
      const first = manager(source.service, { check });
      const second = manager(source.service, { check });
      const child = constrainAgentPermissions(first, ['Write']);
      await first.check(request);
      expect(check.mock.lastCall?.[1].globalRules).toBeUndefined();

      source.update(policy);
      const added = manager(source.service, { check });
      for (const permission of [first, second, child, added]) {
        await permission.check(request);
        expect(check.mock.lastCall?.[1].globalRules).toEqual(policy.rules);
      }

      const empty = { disabledModes: [], rules: { deny: [], ask: [] } };
      source.update(empty);
      for (const permission of [first, second, child, added]) {
        await permission.check(request);
        expect(check.mock.lastCall?.[1].globalRules).toEqual(empty.rules);
      }
      source.update({ disabledModes: [] });
      await first.check(request);
      expect(check.mock.lastCall?.[1].globalRules).toBeUndefined();
      source.update(undefined);
      await first.check(request);
      expect(check.mock.lastCall?.[1].globalRules).toBeUndefined();
      expect(source.service.start).not.toHaveBeenCalled();
      expect(source.service.stop).not.toHaveBeenCalled();
      expect(source.service.onValueChange).not.toHaveBeenCalled();
    });

    // 【補足】判定時にローカルルールを置換（rules）・追加（additionalRules）しても globalRules は変わらず届き、
    // 渡した置換用オブジェクトやセッションのルールが書き換えられない（破壊的変更がない）ことを検証する。
    it('keeps global rules available under local rule overrides and does not mutate them', async () => {
      const check = observer();
      const permission = manager(sharedSource(policy).service, { check });
      const replacement = { allow: { session: ['Read'] }, deny: {}, ask: {} };
      const additional = { allow: { session: ['Read'] }, deny: {}, ask: {} };
      await permission.check(request, { rules: replacement });
      expect(check.mock.lastCall?.[1].rules).toMatchObject(replacement);
      expect(check.mock.lastCall?.[1].globalRules).toEqual(policy.rules);
      await permission.check(request, { additionalRules: additional });
      expect(check.mock.lastCall?.[1].globalRules).toEqual(policy.rules);
      expect(check.mock.lastCall?.[1].rules.allow).toEqual({
        userSettings: ['Bash'],
        session: ['Read'],
      });
      expect(replacement).toEqual({
        allow: { session: ['Read'] },
        deny: {},
        ask: {},
      });
      expect(additional).toEqual(replacement);
      expect(permission.getRules()).toMatchObject(localRules);
    });

    // 【補足】registerSceneCheckers で登録したチェッカーにも globalRules が届き、
    // 登録に渡した Map の中身（チェッカーオブジェクト）がラップ等で置き換えられないことを検証する。
    it('delivers current rules to registered checkers without changing their map', async () => {
      const source = sharedSource(policy);
      const original = observer();
      const replacement = observer();
      const checker = { check: replacement };
      const map = new Map([['Probe', checker]]);
      const permission = manager(source.service, { check: original });
      permission.permissionManager!.registerSceneCheckers('main', map);
      await permission.check(request);
      expect(replacement.mock.lastCall?.[1].globalRules).toEqual(policy.rules);
      expect(map.get('Probe')).toBe(checker);
      expect(original).not.toHaveBeenCalled();
      registerTestChecker(permission, 'Probe', { check: original });
      await permission.check(request);
      expect(original.mock.lastCall?.[1].globalRules).toEqual(policy.rules);
    });

    // 【補足】後から登録したツール（LateTool）のチェッカーにもポリシー更新が反映され、
    // Map から削除して再登録するとそのチェッカーは呼ばれなくなる。
    it('delivers updates to registered checkers', async () => {
      const source = sharedSource(policy);
      const check = observer();
      const permission = manager(source.service, { check: observer() });
      const late = new Map([['LateTool', { check }]]);
      permission.permissionManager!.registerSceneCheckers('main', late);
      await checkWithOverride(permission, { ...request, toolName: 'LateTool' }, {});
      expect(check.mock.lastCall?.[1].globalRules).toEqual(policy.rules);
      source.update({ disabledModes: [] });
      await checkWithOverride(permission, { ...request, toolName: 'LateTool' }, {});
      expect(check.mock.lastCall?.[1].globalRules).toBeUndefined();
      late.delete('LateTool');
      permission.permissionManager!.registerSceneCheckers('main', late);
      check.mockClear();
      await permission.check({ ...request, toolName: 'LateTool' });
      expect(check).not.toHaveBeenCalled();
    });

    // 【補足】承認待ちの呼び出しが再チェックされるとき（ここではローカルルール変更がきっかけ）、
    // 最新の管理ルールのスナップショットを読むことを検証する。
    // 手順: 1) askHandler の中で entered() を呼び、承認待ちに入ったことを通知
    //       2) 管理ルールを更新し、setRules で再チェックを起こす
    //       3) 再チェック結果が通知されたら（onToolCheckResult）rejected で終了
    //       4) チェッカーが見た globalRules の最初は旧ルール、最後は新ルールであること
    // AbortController は、テスト失敗時にも待ち状態の判定を確実に中断して後始末するため。
    it('reads the latest global snapshot when the component rechecks a pending call', async () => {
      const source = sharedSource(policy);
      const seen: Array<PermissionPolicySnapshot['rules']> = [];
      const permission = manager(source.service, {
        check: (_input, ctx) => {
          seen.push(ctx.globalRules);
          return {
            kind: 'ask',
            reason: {
              message: 'Pending',
              attribution: { type: 'other', reason: 'pending' },
            },
          };
        },
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const abort = new AbortController();
      const pending = checkWithOverride(permission, { ...request, signal: abort.signal }, {
          askHandler: (ctx: {
            onToolCheckResult: (listener: () => void) => () => void;
          }) =>
            new Promise((resolve) => {
              ctx.onToolCheckResult(() => resolve({ kind: 'rejected' }));
              entered();
            }),
        }, );
      try {
        await started;
        const updated: PermissionPolicySnapshot = {
          disabledModes: [],
          rules: { deny: ['Bash'], ask: [] },
        };
        source.update(updated);
        permission.setRules({ allow: {}, deny: {}, ask: {} });
        await pending;
        expect(seen[0]).toEqual(policy.rules);
        expect(seen.at(-1)).toEqual(updated.rules);

      } finally {
        abort.abort();
      }
    }, 5000);

    // 【補足】管理ポリシーの取得元がない構成では、ctx に globalRules プロパティ自体が付かない（従来どおりの文脈）。
    it('preserves the original checker context when no global source is configured', async () => {
      const check = observer();
      const permission = manager(undefined, { check });
      await permission.check(request);
      expect(check.mock.lastCall?.[1]).not.toHaveProperty('globalRules');
      expect(check.mock.lastCall?.[1].rules).toMatchObject(localRules);
    });
  });
});

// 【補足】Bash コマンドに対する管理ルール（例: 'Bash(git push:*)'）のマッチングを検証する。
// シェル構文を解析し、実際に実行されるコマンド部分（環境変数代入・&&・$(...) の中など）に当たれば適用し、
// クォートされた単なる文字列データには当てないことが要点。ローカルルールとの優先順位（deny > ask）も確認する。
describe('shell rules', () => {
  type Handler = AskHandler<ToolPermissionReason>;
  beforeAll(async () => {
    await initializeShellParsers();
  });
  // 【補足】rules = 管理ルール、mode = 権限モード、local = ローカルルール（既定は Bash 全許可）。
  // `NonNullable<T>` は T から null/undefined を除いた型。run() は Bash コマンド 1 つを判定する。
  function setup(
    rules: NonNullable<PermissionPolicySnapshot['rules']>,
    mode: PermissionMode = 'yolo',
    local: PermissionRules = {
      allow: { userSettings: ['Bash'] },
      deny: {},
      ask: {},
    },
  ) {
    let current = rules;
    const organizationPolicy: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules: current }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const permission = createPermissionManager({
      organizationPolicy,
      cwd: '/repo',
      permissionMode: mode,
      rules: local,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    return {
      permission,
      update(r: typeof rules) {
        current = r;
      },
      run(command: string, askHandler?: Handler) {
        return checkWithOverride(
          permission,
          { toolName: 'Bash', toolUseId: 'shell-rule', input: { command } },
          { askHandler },
        );
      },
    };
  }
  const denyPush = { deny: ['Bash(git push:*)'], ask: [] };
  const askPush = { deny: [], ask: ['Bash(git push:*)'] };
  // 【補足】Bash の管理ルールの各パターン。
  describe('managed Bash content rules', () => {
    // 【補足】実行されるコマンドとして git push を含むものは、書き方（環境変数前置・&& 連結・コマンド置換）に
    // かかわらず管理 deny で拒否され、attribution が managedRule になる。
    it.each([
      'git push origin main',
      'FOO=bar git push origin main',
      'echo ok && git push origin main',
      'echo "$(git push origin main)"',
    ])('denies executable command: %s', async (command) => {
      const result = await setup(denyPush).run(command);
      expect(result.kind).toBe('deny');
      expect(result.toolCheck).toMatchObject({
        extra: { denialReason: { attribution: { type: 'managedRule' } } },
      });
    });
    // 【補足】該当しないコマンドや、シングルクォート内の文字列（実行されないデータ）は拒否しない。
    it.each(['git status', "echo 'git push origin main'"])(
      'does not deny nonmatching or quoted data: %s',
      async (command) => {
        expect((await setup(denyPush).run(command)).kind).toBe('allow');
      },
    );
    // 【補足】管理 ask はどのモードでも手動承認になる。確認ダイアログには「今後は許可」等の提案（suggestions）を付けない
    // （管理ルールはユーザーが恒久的に許可へ変えられないため）。
    it.each(['default', 'auto', 'yolo', 'acceptEdits'] as const)(
      'keeps content ask manual under %s',
      async (mode) => {
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          if (ctx.toolCheckResult.kind === 'ask')
            expect(ctx.toolCheckResult.suggestions).toBeUndefined();
          return { kind: 'approved' };
        });
        const s = setup(askPush, mode);
        expect((await s.run('git push origin main', handler)).kind).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】bash -lc '…' のようなインタープリター経由の呼び出しについて、管理ルールとローカルルールで
    // マッチングの境界が同じ（結果が一致する）ことを確認する。
    it('uses the same interpreter-wrapper matching boundary as local rules', async () => {
      const command = "bash -lc 'git push origin main'";
      const local = setup({ deny: [], ask: [] }, 'yolo', {
        allow: { userSettings: ['Bash'] },
        deny: { userSettings: ['Bash(git push:*)'] },
        ask: {},
      });
      const managed = await setup(denyPush).run(command);
      const original = await local.run(command);
      // This is parity coverage, not proof that interpreter payloads are denied.
      // これは管理ルールとローカルルールの挙動が揃っていること（パリティ）の確認であり、
      // インタープリターに渡された中身（payload）が拒否されることの証明ではない。
      expect(managed.kind).toBe(original.kind);
    });
    // 【補足】Monitor ツール（コマンドを監視実行するツール）には 'Monitor(...)' のルールが当たり、
    // 同じコマンドでも Bash ツールには当たらない（ルールのツール名は実際のツール名で照合される）。
    it('uses the actual shell tool name for Monitor rules', async () => {
      const s = setup({ deny: ['Monitor(git push:*)'], ask: [] });
      expect(
        (
          await s.permission.check({
            toolName: 'Monitor',
            toolUseId: 'monitor-rule',
            input: { command: 'git push origin main' },
          })
        ).kind,
      ).toBe('deny');
      expect((await s.run('git push origin main')).kind).toBe('allow');
    });
    // 【補足】dontAsk では管理 ask を確認せず deny。
    it('refuses content ask in DontAsk', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      expect(
        (await setup(askPush, 'dontAsk').run('git push origin main', handler))
          .kind,
      ).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】内容付きの deny（Bash(git push:*)）は、内容なしの ask（Bash 全体の確認）より優先される。
    it('lets content deny outrank managed and local bare asks', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: ['Bash(git push:*)'], ask: ['Bash'] }, 'yolo', {
        allow: {},
        deny: {},
        ask: { userSettings: ['Bash'] },
      });
      expect((await s.run('git push origin main', handler)).kind).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】ローカルの内容付き deny も、管理側の内容なし ask より優先される（deny が常に勝つ）。
    it('lets local content deny outrank a managed bare ask', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: [], ask: ['Bash'] }, 'yolo', {
        allow: {},
        deny: { userSettings: ['Bash(git push:*)'] },
        ask: {},
      });
      expect((await s.run('git push origin main', handler)).kind).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】管理側の前方一致 deny は、ローカルの完全一致 ask より優先される。
    it('lets managed prefix deny outrank a local exact ask', async () => {
      const s = setup(denyPush, 'yolo', {
        allow: {},
        deny: {},
        ask: { userSettings: ['Bash(git push origin main)'] },
      });
      expect((await s.run('git push origin main')).kind).toBe('deny');
    });
    // 【補足】ローカルの前方一致 deny は、管理・ローカルの完全一致 ask より優先される。
    it('lets local prefix deny outrank exact asks', async () => {
      const s = setup({ deny: [], ask: ['Bash(git push origin main)'] }, 'yolo', {
        allow: {},
        deny: { userSettings: ['Bash(git push:*)'] },
        ask: { userSettings: ['Bash(git push origin main)'] },
      });
      expect((await s.run('git push origin main')).kind).toBe('deny');
    });
    // 【補足】&& で連結した複数のセグメントのうち、1 つでも deny に当たれば、他のセグメントが ask でも全体は deny。
    // deny を先にすべて集めてから ask を判定する順序であることを確認する。
    it('collects a managed deny from another segment before matching an ask', async () => {
      const s = setup({ deny: ['Bash(git push:*)'], ask: ['Bash(echo:*)'] });
      expect((await s.run('echo ok && git push origin main')).kind).toBe('deny');
    });
    // 【補足】完全一致（'echo hello' は当たるが 'echo hello extra' は当たらない）と
    // ワイルドカード（'git * --force'）の構文が、既存のローカルルールのマッチングと同じであること。
    it('shares exact and wildcard syntax with existing matching', async () => {
      const exact = setup({ deny: ['Bash(echo hello)'], ask: [] });
      expect((await exact.run('echo hello')).kind).toBe('deny');
      expect((await exact.run('echo hello extra')).kind).toBe('allow');
      expect(
        (
          await setup({ deny: ['Bash(git * --force)'], ask: [] }).run(
            'git push origin --force',
          )
        ).kind,
      ).toBe('deny');
    });
    // 【補足】既存のセッションに対して管理ルールの置換・クリアが即座に反映される。
    it('replaces and clears rules for an existing permission object', async () => {
      const s = setup(denyPush);
      expect((await s.run('git push origin main')).kind).toBe('deny');
      s.update({ deny: ['Bash(git status)'], ask: [] });
      expect((await s.run('git push origin main')).kind).toBe('allow');
      expect((await s.run('git status')).kind).toBe('deny');
      s.update({ deny: [], ask: [] });
      expect((await s.run('git status')).kind).toBe('allow');
    });
  });
});

// 【補足】PowerShell コマンドに対する管理ルール（例: 'PowerShell(git push:*)'）のマッチングを検証する。
// 本物の PowerShell（pwsh）は起動せず、構文解析結果だけを parsedCommands() で差し替える。
// 大文字小文字・.exe 付き・エイリアス（gci → Get-ChildItem）の正規化や、ネストしたコマンド（$(...) の中）の検査が要点。
describe('powershell rules', () => {
  type Handler = AskHandler<ToolPermissionReason>;
  type Rules = NonNullable<PermissionPolicySnapshot['rules']>;

  // Supply parser output only. Rule matching, mode handling and approval use the real code.
  // パーサーの出力だけを差し替える。ルール照合・モード処理・承認は本物のコードを使う。
  // 【補足】PowerShell パーサー（本来は pwsh で AST を JSON 出力する外部プロセス）の結果を偽装する。
  // commands = トップレベルで実行される各コマンド文字列、nested = $(...) 等の中で実行されるコマンド。
  // 各文字列は空白で「コマンド名 + 引数」に分解され、名前に '-' があれば Cmdlet、なければ外部アプリ（Application）扱いになる。
  function parsedCommands(
    commands: readonly string[],
    nested: readonly string[] = [],
  ) {
    const entry = (text: string) => {
      const [name, ...args] = text.split(' ');
      return {
        name,
        nameType: name.includes('-') ? 'Cmdlet' : 'Application',
        elementType: 'StringConstant',
        text,
        args,
        elements: [name, ...args].map((text) => ({
          text,
          elementType: 'StringConstant',
          staticValue: text,
          children: [],
        })),
        redirections: [],
      };
    };
    _setPowerShellParserRunnerForTest(async () => ({
      stdout: JSON.stringify({
        valid: true,
        errors: [],
        statements: [
          {
            statementType: 'PipelineAst',
            text: commands.join('; '),
            commands: commands.map(entry),
            nestedCommands: nested.map(entry),
            redirections: [],
          },
        ],
        variables: [],
        typeLiterals: [],
        hasStopParsing: false,
        hasUsingStatements: false,
        hasScriptRequirements: false,
        hasBackgroundJob: false,
      }),
      stderr: '',
      exitCode: 0,
      timedOut: false,
    }));
  }

  // 【補足】管理ルール rules・モード mode・ローカルルール local（既定は PowerShell 全許可）でセッションを作り、run() で PowerShell コマンドを判定する。
  function setup(
    rules: Rules,
    mode: PermissionMode = 'yolo',
    local: PermissionRules = {
      allow: { userSettings: ['PowerShell'] },
      deny: {},
      ask: {},
    },
  ) {
    let current = rules;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules: current }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const permission = createPermissionManager({
      organizationPolicy: source,
      cwd: '/repo',
      permissionMode: mode,
      rules: local,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    return {
      update(value: Rules) {
        current = value;
      },
      run(command: string, askHandler?: Handler) {
        return checkWithOverride(
          permission,
          {
            toolName: 'PowerShell',
            toolUseId: 'managed-powershell',
            input: { command },
          },
          { askHandler },
        );
      },
    };
  }
  const denyPush: Rules = { deny: ['PowerShell(git push:*)'], ask: [] };
  const askPush: Rules = { deny: [], ask: ['PowerShell(git push:*)'] };

  // 【補足】PowerShell 実行環境を「pwsh（PowerShell Core）がある」ことにする。テスト後は偽パーサーと実行環境の設定を元に戻し、
  // 他のテストに影響が漏れないようにする。
  beforeEach(() => {
    _setPowerShellRuntimeForTest({ executable: 'pwsh', edition: 'core' });
  });
  afterEach(() => {
    _setPowerShellParserRunnerForTest();
    _resetPowerShellRuntimeForTest();
  });

  // 【補足】PowerShell の管理ルールの各パターン。
  describe('managed PowerShell content rules', () => {
    // 【補足】大文字（GIT PUSH）や拡張子付き（git.exe）でも、既存の正規化処理で git push と同一視されて deny になる
    // （表記揺れによるルール回避を防ぐ）。
    it.each([
      'git push origin main',
      'GIT PUSH origin main',
      'git.exe push origin main',
    ])(
      'denies native command with existing normalization: %s',
      async (command) => {
        parsedCommands([command]);
        const result = await setup(denyPush).run(command);
        expect(result.kind).toBe('deny');
        expect(result.toolCheck).toMatchObject({
          extra: { denialReason: { attribution: { type: 'managedRule' } } },
        });
      },
    );
    // 【補足】; で区切った複数コマンドの一部が deny に当たれば、他が ask でも全体は deny。
    it('checks each executable segment before an ask', async () => {
      parsedCommands(['Get-Date', 'git push origin main']);
      const result = await setup({
        ...denyPush,
        ask: ['PowerShell(Get-Date:*)'],
      }).run('Get-Date; git push origin main');
      expect(result.kind).toBe('deny');
    });
    // 【補足】Write-Output $(git push …) のように内側で実行されるコマンドもパーサーの報告に基づいて検査し deny する。
    it('checks nested executable commands reported by the parser', async () => {
      parsedCommands(
        ['Write-Output $(git push origin main)'],
        ['git push origin main'],
      );
      expect(
        (await setup(denyPush).run('Write-Output $(git push origin main)')).kind,
      ).toBe('deny');
    });
    // 【補足】組み込みエイリアス gci は Get-ChildItem として照合される。
    it('uses the existing built-in alias normalization', async () => {
      parsedCommands(['gci .']);
      expect(
        (
          await setup({ deny: ['PowerShell(Get-ChildItem:*)'], ask: [] }).run(
            'gci .',
          )
        ).kind,
      ).toBe('deny');
    });
    // 【補足】無関係なコマンドや、引用符内の文字列（データ）は拒否しない。
    it.each(['git status', "Write-Output 'git push origin main'"])(
      'does not deny unrelated commands or quoted data: %s',
      async (command) => {
        parsedCommands([command]);
        expect((await setup(denyPush).run(command)).kind).toBe('allow');
      },
    );
    // 【補足】どのモードでも管理 ask は手動承認になり、恒久許可の提案（suggestions）は付かない。
    it.each(['default', 'auto', 'yolo', 'acceptEdits'] as const)(
      'keeps managed ask manual in %s',
      async (mode) => {
        parsedCommands(['git push origin main']);
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          if (ctx.toolCheckResult.kind === 'ask')
            expect(ctx.toolCheckResult.suggestions).toBeUndefined();
          return { kind: 'approved' };
        });
        expect(
          (await setup(askPush, mode).run('git push origin main', handler)).kind,
        ).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】dontAsk では管理 ask を確認せず deny。
    it('refuses managed ask in DontAsk', async () => {
      parsedCommands(['git push origin main']);
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      expect(
        (await setup(askPush, 'dontAsk').run('git push origin main', handler))
          .kind,
      ).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】ローカルの前方一致 deny は管理 ask より優先される。
    it('preserves a local prefix deny before managed ask', async () => {
      parsedCommands(['git push origin main']);
      const s = setup(askPush, 'yolo', {
        allow: {},
        deny: { userSettings: ['PowerShell(git push:*)'] },
        ask: {},
      });
      expect((await s.run('git push origin main')).kind).toBe('deny');
    });
    // 【補足】Get-Content（読み取り）/ Set-Content（書き込み）はファイル操作として Read/Edit のルールにも照合される。
    // ローカルのファイル deny があれば、管理 ask（PowerShell(*)）で確認を出す前に deny になる。
    it.each([
      ['Get-Content secret.txt', 'Read(secret.txt)'],
      ['Set-Content secret.txt changed', 'Edit(secret.txt)'],
    ])('preserves file deny before managed ask: %s', async (command, rule) => {
      parsedCommands([command]);
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: [], ask: ['PowerShell(*)'] }, 'yolo', {
        allow: { userSettings: ['PowerShell'] },
        deny: { userSettings: [rule] },
        ask: {},
      });
      expect((await s.run(command, handler)).kind).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】ユーザーが確認ダイアログで拒否すれば deny。
    it('refuses managed ask when the person rejects', async () => {
      parsedCommands(['git push origin main']);
      const handler = vi.fn<Handler>(async () => ({ kind: 'rejected' }));
      expect(
        (await setup(askPush).run('git push origin main', handler)).kind,
      ).toBe('deny');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】確認ハンドラーが無い（UI がない等）場合、管理 ask は承認できないので deny。
    it('refuses managed ask when no approval handler is available', async () => {
      parsedCommands(['git push origin main']);
      expect((await setup(askPush).run('git push origin main')).kind).toBe(
        'deny',
      );
    });
    // 【補足】管理側の内容付き deny は、内容なし ask・完全一致 ask より優先され、確認も出ない。
    it('lets managed content deny outrank bare and exact asks', async () => {
      parsedCommands(['git push origin main']);
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ ...denyPush, ask: ['PowerShell'] }, 'yolo', {
        allow: {},
        deny: {},
        ask: { userSettings: ['PowerShell(git push origin main)'] },
      });
      expect((await s.run('git push origin main', handler)).kind).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】完全一致ルールは引数が追加されたコマンドには当たらない（ローカルルールと同じ仕様）。
    it('shares exact matching with local rules', async () => {
      const s = setup({ deny: ['PowerShell(Write-Output hello)'], ask: [] });
      parsedCommands(['Write-Output hello']);
      expect((await s.run('Write-Output hello')).kind).toBe('deny');
      parsedCommands(['Write-Output hello extra']);
      expect((await s.run('Write-Output hello extra')).kind).toBe('allow');
    });
    // 【補足】ワイルドカード（git * --force）もローカルルールと同じ構文で照合される。
    it('shares wildcard matching with local rules', async () => {
      parsedCommands(['git push origin --force']);
      expect(
        (
          await setup({ deny: ['PowerShell(git * --force)'], ask: [] }).run(
            'git push origin --force',
          )
        ).kind,
      ).toBe('deny');
    });
    // 【補足】同じコマンドの解析結果がキャッシュされていても、ルール自体は判定ごとに読み直すので、
    // ルールの解除・再設定が即座に反映される。
    it('reads replacement and clearing rules even when syntax is cached', async () => {
      parsedCommands(['git push origin main']);
      const s = setup(denyPush);
      expect((await s.run('git push origin main')).kind).toBe('deny');
      s.update({ deny: [], ask: [] });
      expect((await s.run('git push origin main')).kind).toBe('allow');
      s.update(denyPush);
      expect((await s.run('git push origin main')).kind).toBe('deny');
    });
    // 【補足】Bash(...) のルールは PowerShell ツールには適用されない（ツール名ごとに独立）。
    it('does not apply Bash content rules to PowerShell', async () => {
      parsedCommands(['git push origin main']);
      expect(
        (
          await setup({ deny: ['Bash(git push:*)'], ask: [] }).run(
            'git push origin main',
          )
        ).kind,
      ).toBe('allow');
    });
    // 【補足】パーサーが失敗（exitCode 1）しても、元のコマンド文字列そのものでルール照合を行い deny する
    // （解析失敗でルールをすり抜けさせない、フェイルクローズドの設計）。
    it('still matches the original command when the parser fails', async () => {
      _setPowerShellParserRunnerForTest(async () => ({
        stdout: '',
        stderr: 'parser failed',
        exitCode: 1,
        timedOut: false,
      }));
      expect((await setup(denyPush).run('git push origin main')).kind).toBe(
        'deny',
      );
    });
  });
});

// 【補足】ファイルパスに対する管理ルール（Read(...) / Edit(...)）を検証する。実際に一時ディレクトリへファイルを作る。
// パスパターンの書き方（ルート相対 /private/**、ルートなし *.txt や **/dir/**、絶対パス、~ 相対）と、
// シンボリックリンクの実体・見かけのパス両方での照合が要点。
describe('file rules', () => {
  type Rules = NonNullable<PermissionPolicySnapshot['rules']>;
  type Handler = AskHandler<ToolPermissionReason>;
  let root: string;
  let cwd: string;
  const noRules: Rules = { deny: [], ask: [] };
  // 【補足】[ツール名, パスを受け取る入力フィールド名, 適用されるルール種別] の組。
  // 読み取り系（Read/Glob/Grep）は Read ルール、書き込み系（Write/Edit/NotebookEdit）は Edit ルールで判定される。
  const calls = [
    ['Read', 'file_path', 'Read'],
    ['Glob', 'path', 'Read'],
    ['Grep', 'path', 'Read'],
    ['Write', 'file_path', 'Edit'],
    ['Edit', 'file_path', 'Edit'],
    ['NotebookEdit', 'notebook_path', 'Edit'],
  ] as const;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'test-managed-files-')));
    cwd = join(root, 'project');
    mkdirSync(join(cwd, 'private'), { recursive: true });
    writeFileSync(join(cwd, 'private', 'secret.txt'), 'test');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】管理ルール rules・モード mode・ローカルルール local（既定は calls の全ツールを許可）でセッションを作る。
  // run(toolName, input, askHandler) で 1 回判定する。cwd は一時ディレクトリ内の project/。
  function setup(
    rules: Rules,
    mode: PermissionMode = 'yolo',
    local: PermissionRules = {
      allow: { userSettings: calls.map(([tool]) => tool) },
      deny: {},
      ask: {},
    },
  ) {
    let current = rules;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules: current }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const permission = createPermissionManager({
      organizationPolicy: source,
      cwd,
      permissionMode: mode,
      rules: local,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    return {
      update(value: Rules) {
        current = value;
      },
      run(
        toolName: string,
        input: Record<string, unknown>,
        askHandler?: Handler,
      ) {
        return checkWithOverride(
          permission,
          { toolName, toolUseId: 'managed-file', input },
          { askHandler },
        );
      },
    };
  }

  // 【補足】ファイルの管理ルールの各パターン。
  describe('managed file content rules', () => {
    // 【補足】各ツールがそれぞれの入力フィールド（file_path / path / notebook_path）で指定したパスに対して、
    // 対応する種別の管理 deny が効くこと。pattern は Glob/Grep 用のダミー値。
    it.each(calls)(
      'denies %s using the existing %s path input',
      async (tool, field, scope) => {
        const s = setup({ deny: [`${scope}(/private/**)`], ask: [] });
        const result = await s.run(tool, {
          [field]: join(cwd, 'private', 'secret.txt'),
          pattern: 'test',
        });
        expect(result.kind).toBe('deny');
        expect(result.toolCheck).toMatchObject({
          extra: { denialReason: { attribution: { type: 'managedRule' } } },
        });
      },
    );
    // 【補足】読み取りの管理 ask はどのモードでも手動承認（提案なし）になる。
    it.each(['default', 'auto', 'yolo', 'acceptEdits'] as const)(
      'keeps read ask manual under %s',
      async (mode) => {
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          if (ctx.toolCheckResult.kind === 'ask')
            expect(ctx.toolCheckResult.suggestions).toBeUndefined();
          return { kind: 'approved' };
        });
        expect(
          (
            await setup({ deny: [], ask: ['Read(/private/**)'] }, mode).run(
              'Read',
              { file_path: join(cwd, 'private', 'secret.txt') },
              handler,
            )
          ).kind,
        ).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】書き込みの管理 ask も、acceptEdits を含むどのモードでも手動承認になる（acceptEdits で自動許可させない）。
    it.each(['default', 'auto', 'yolo', 'acceptEdits'] as const)(
      'keeps write ask manual under %s',
      async (mode) => {
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          return { kind: 'approved' };
        });
        expect(
          (
            await setup({ deny: [], ask: ['Edit(/private/**)'] }, mode).run(
              'Write',
              { file_path: join(cwd, 'private', 'secret.txt') },
              handler,
            )
          ).kind,
        ).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】dontAsk では読み取り・書き込みどちらの管理 ask も確認せずに deny。
    it.each([
      ['Read', 'Read'],
      ['Write', 'Edit'],
    ])('refuses %s managed ask in DontAsk', async (tool, scope) => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      expect(
        (
          await setup(
            { deny: [], ask: [`${scope}(/private/**)`] },
            'dontAsk',
          ).run(tool, { file_path: join(cwd, 'private', 'secret.txt') }, handler)
        ).kind,
      ).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】ローカル（projectSettings）の Read deny は管理 ask より優先される。
    it('lets local read deny outrank managed read ask', async () => {
      const s = setup({ deny: [], ask: ['Read(/private/**)'] }, 'yolo', {
        allow: { userSettings: ['Read'] },
        deny: { projectSettings: ['Read(/private/**)'] },
        ask: {},
      });
      expect(
        (await s.run('Read', { file_path: join(cwd, 'private', 'secret.txt') }))
          .kind,
      ).toBe('deny');
    });
    // 【補足】ローカルの Edit deny も管理 ask より優先される。
    it('lets local write deny outrank managed write ask', async () => {
      const s = setup({ deny: [], ask: ['Edit(/private/**)'] }, 'yolo', {
        allow: { userSettings: ['Write'] },
        deny: { projectSettings: ['Edit(/private/**)'] },
        ask: {},
      });
      expect(
        (await s.run('Write', { file_path: join(cwd, 'private', 'secret.txt') }))
          .kind,
      ).toBe('deny');
    });
    // 【補足】/private/** は private-other/ のような名前が前方一致するだけの兄弟ディレクトリには当たらない。
    it('does not deny a sibling path outside the matching directory', async () => {
      expect(
        (
          await setup({ deny: ['Read(/private/**)'], ask: [] }).run('Read', {
            file_path: join(cwd, 'private-other', 'visible.txt'),
          })
        ).kind,
      ).toBe('allow');
    });
    // 【補足】/ で始まらないパターン（*.txt）はファイル名（basename）でマッチする従来仕様を維持する。
    it('retains basename matching for a rootless glob', async () => {
      expect(
        (
          await setup({ deny: ['Read(*.txt)'], ask: [] }).run('Read', {
            file_path: join(cwd, 'private', 'secret.txt'),
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】ルートなしのディレクトリパターン **/policy-private/** が全ツールで効くこと。
    it.each(calls)(
      'matches managed rootless directory rules for %s',
      async (tool, field, scope) => {
        mkdirSync(join(cwd, 'policy-private'));
        writeFileSync(join(cwd, 'policy-private', 'secret.txt'), 'test');
        const s = setup({ deny: [`${scope}(**/policy-private/**)`], ask: [] });
        expect(
          (
            await s.run(tool, {
              [field]: join(cwd, 'policy-private', 'secret.txt'),
              pattern: 'test',
            })
          ).kind,
        ).toBe('deny');
      },
    );
    // 【補足】ルートなしパターンはプロジェクト外（root/outside/policy-private/…）にも当たる一方、
    // policy-private-other/ のような別名ディレクトリには当たらない（ディレクトリ名の境界を守る）。
    it.each(['policy-private/**', '**/policy-private/**'])(
      'keeps managed rootless directory boundaries for %s',
      async (pattern) => {
        const s = setup({ deny: [`Read(${pattern})`], ask: [] });
        expect(
          (
            await s.run('Read', {
              file_path: join(root, 'outside', 'policy-private', 'secret.txt'),
            })
          ).kind,
        ).toBe('deny');
        expect(
          (
            await s.run('Read', {
              file_path: join(cwd, 'policy-private-other', 'visible.txt'),
            })
          ).kind,
        ).toBe('allow');
      },
    );
    // 【補足】ルートなしディレクトリの管理 ask も手動承認で 1 回だけ確認する。
    it('keeps managed rootless directory asks manual', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: [], ask: ['Read(**/policy-private/**)'] });
      expect(
        (
          await s.run(
            'Read',
            {
              file_path: join(cwd, 'policy-private', 'secret.txt'),
            },
            handler,
          )
        ).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】'Read(//絶対パス)' 形式（先頭 / を 2 つ重ねると絶対パス）のパターンが効く。
    it('supports an absolute path pattern', async () => {
      const file = join(cwd, 'private', 'secret.txt');
      expect(
        (
          await setup({ deny: [`Read(/${file})`], ask: [] }).run('Read', {
            file_path: file,
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】'~/…' 形式のホームディレクトリ相対パターンが効く。
    it('supports a home-relative path pattern', async () => {
      expect(
        (
          await setup({ deny: ['Read(~/.managed-policy-test)'], ask: [] }).run(
            'Read',
            { file_path: join(homedir(), '.managed-policy-test') },
          )
        ).kind,
      ).toBe('deny');
    });
    // 【補足】シンボリックリンク経由のパスでも、リンク先の実体（outside/）に対するルールで deny される。
    it('checks the real symlink target', async () => {
      const outside = join(root, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'secret.txt'), 'test');
      symlinkSync(outside, join(cwd, 'linked'), 'dir');
      expect(
        (
          await setup({ deny: [`Read(/${outside}/**)`], ask: [] }).run('Read', {
            file_path: join(cwd, 'linked', 'secret.txt'),
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】逆に、呼び出し側が指定した見かけのパス（linked/）に対するルールでも deny される（両方を検査する）。
    it('also checks the caller-visible symlink path', async () => {
      symlinkSync(join(cwd, 'private'), join(cwd, 'linked'), 'dir');
      expect(
        (
          await setup({ deny: ['Read(/linked/**)'], ask: [] }).run('Read', {
            file_path: join(cwd, 'linked', 'secret.txt'),
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】既存セッションに対して管理ルールの解除・再設定が即座に反映される。
    it('replaces and clears rules for an existing session', async () => {
      const s = setup({ deny: ['Read(/private/**)'], ask: [] });
      const input = { file_path: join(cwd, 'private', 'secret.txt') };
      expect((await s.run('Read', input)).kind).toBe('deny');
      s.update(noRules);
      expect((await s.run('Read', input)).kind).toBe('allow');
      s.update({ deny: ['Read(/private/**)'], ask: [] });
      expect((await s.run('Read', input)).kind).toBe('deny');
    });
    // 【補足】Read ルールは書き込みに、Edit ルールは読み取りに適用されない（種別ごとに独立）。
    it('does not apply read rules to writes or edit rules to reads', async () => {
      const input = { file_path: join(cwd, 'private', 'secret.txt') };
      expect(
        (
          await setup({ deny: ['Read(/private/**)'], ask: [] }).run(
            'Write',
            input,
          )
        ).kind,
      ).toBe('allow');
      expect(
        (await setup({ deny: ['Edit(/private/**)'], ask: [] }).run('Read', input))
          .kind,
      ).toBe('allow');
    });
    // 【補足】Glob/Grep で path を省略した場合（cwd 全体が対象）でも、全体に掛かる管理 ask（Read(/**)）は確認を求める。
    it.each(['Glob', 'Grep'])(
      'keeps root-wide managed ask when %s has no explicit path',
      async (tool) => {
        const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
        expect(
          (
            await setup({ deny: [], ask: ['Read(/**)'] }).run(
              tool,
              { pattern: 'test' },
              handler,
            )
          ).kind,
        ).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
      },
    );
    // 【補足】プロジェクトの設定ディレクトリ内の todo.md のような「内部の編集可能パス」は通常なら確認なしで書けるが、
    // 管理 ask に当たる場合はその特例で確認を飛ばさないことを検証する。
    it('does not let internal editable paths bypass a managed ask', async () => {
      const internalPaths = qwenInternalPathDeps.resolve({ cwd });
      const file = join(internalPaths.projectConfigDir!, 'todo.md');
      expect(checkEditableInternalPath(file, cwd, internalPaths)).toBe(true);
      const handler = vi.fn<Handler>(async (ctx) => {
        expect(ctx.toolCheckResult).toMatchObject({
          kind: 'ask',
          reason: { attribution: { type: 'managedRule' } },
        });
        return { kind: 'approved' };
      });
      expect(
        (
          await setup({ deny: [], ask: ['Edit(**/todo.md)'] }).run(
            'Write',
            { file_path: file },
            handler,
          )
        ).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
  });
});

// 【補足】ファイル・コマンド以外の「内容付きルール」（Agent(サブエージェント種別)、Skill(スキル名)、Workflow(名前)、
// WebFetch(ドメイン/URL)）に対する管理ルールを検証する。tools は [ツール, ルールの内容, それに当たる入力] の組。
describe('content rules', () => {
  type Rules = NonNullable<PermissionPolicySnapshot['rules']>;
  type Handler = AskHandler<ToolPermissionReason>;
  const tools = [
    { tool: 'Agent', content: 'Explore', input: { subagent_type: 'explore' } },
    { tool: 'Skill', content: 'review:*', input: { skill: '/review-pr' } },
    { tool: 'Workflow', content: 'build', input: { name: 'build' } },
    {
      tool: 'WebFetch',
      content: 'nodejs.org',
      input: { url: 'https://nodejs.org/api/fs.html' },
    },
  ] as const;
  // 【補足】管理ルール rules・モード mode・ローカルルール local（既定は tools の全ツールを許可）に加え、
  // skill でスキル判定の依存（無効化・メインセッション許可など）を部分的に差し替えられる。
  // `Partial<T>` は T の全プロパティを省略可能にした型。
  function setup(
    rules: Rules,
    mode: PermissionMode = 'yolo',
    local: PermissionRules = {
      allow: { userSettings: tools.map((t) => t.tool) },
      deny: {},
      ask: {},
    },
    skill: Partial<SkillCheckerDeps> = {},
  ) {
    let current = rules;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules: current }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const resolveAuto = vi.fn(async () => ({ kind: 'allow' as const }));
    const permission = createPermissionManager({
      organizationPolicy: source,
      cwd: '/repo',
      permissionMode: mode,
      rules: local,
      resolveAuto,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
          ...skill,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    return {
      resolveAuto,
      update(value: Rules) {
        current = value;
      },
      run(
        toolName: string,
        input: Record<string, unknown>,
        askHandler?: Handler,
      ) {
        return checkWithOverride(
          permission,
          { toolName, input, toolUseId: 'managed-content' },
          { askHandler },
        );
      },
    };
  }

  // 【補足】内容付き管理ルールの各パターン。
  describe('managed shared content rules', () => {
    // 【補足】ローカルの allow や組み込みの既定許可があっても、管理 deny が勝つ。
    it.each(tools)(
      'denies $tool despite a local allow and builtin defaults',
      async ({ tool, content, input }) => {
        const result = await setup({
          deny: [`${tool}(${content})`],
          ask: [],
        }).run(tool, input);
        expect(result.kind).toBe('deny');
        expect(result.toolCheck).toMatchObject({
          extra: { denialReason: { attribution: { type: 'managedRule' } } },
        });
      },
    );
    // 【補足】管理 ask は呼び出しのたびに手動承認（2 回呼べば 2 回確認）、恒久許可の提案は付かない。
    it.each(tools)(
      'keeps $tool ask manual on every invocation',
      async ({ tool, content, input }) => {
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          if (ctx.toolCheckResult.kind === 'ask')
            expect(ctx.toolCheckResult.suggestions).toBeUndefined();
          return { kind: 'approved' };
        });
        const s = setup({ deny: [], ask: [`${tool}(${content})`] });
        expect((await s.run(tool, input, handler)).kind).toBe('allow');
        expect((await s.run(tool, input, handler)).kind).toBe('allow');
        expect(handler).toHaveBeenCalledTimes(2);
      },
    );
    // 【補足】ローカルの内容付き deny は管理 ask より優先される。
    it.each(tools)(
      'preserves local content deny for $tool',
      async ({ tool, content, input }) => {
        const s = setup({ deny: [], ask: [`${tool}(${content})`] }, 'yolo', {
          allow: {},
          deny: { userSettings: [`${tool}(${content})`] },
          ask: {},
        });
        expect((await s.run(tool, input)).kind).toBe('deny');
      },
    );
    // 【補足】dontAsk では管理 ask を確認せず deny。
    it.each(tools)(
      'refuses $tool managed ask in DontAsk',
      async ({ tool, content, input }) => {
        const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
        expect(
          (
            await setup(
              { deny: [], ask: [`${tool}(${content})`] },
              'dontAsk',
            ).run(tool, input, handler)
          ).kind,
        ).toBe('deny');
        expect(handler).not.toHaveBeenCalled();
      },
    );
    // 【補足】内容が一致しない管理ルール（unrelated）は無視され、従来どおり allow。
    it.each(tools)(
      'preserves $tool behavior for a nonmatching managed rule',
      async ({ tool, input }) => {
        expect(
          (
            await setup({ deny: [`${tool}(unrelated)`], ask: [] }).run(
              tool,
              input,
            )
          ).kind,
        ).toBe('allow');
      },
    );
    // 【補足】同じセッションで管理ルールの置換・解除が即座に反映される。
    it.each(tools)(
      'replaces and clears $tool content rules for the same session',
      async ({ tool, content, input }) => {
        const s = setup({ deny: [`${tool}(${content})`], ask: [] });
        expect((await s.run(tool, input)).kind).toBe('deny');
        s.update({ deny: [`${tool}(unrelated)`], ask: [] });
        expect((await s.run(tool, input)).kind).toBe('allow');
        s.update({ deny: [], ask: [] });
        expect((await s.run(tool, input)).kind).toBe('allow');
      },
    );
    // 【補足】default/auto/acceptEdits でも Skill の管理 ask は手動承認で、auto 分類器（resolveAuto）には回らない。
    it.each(['default', 'auto', 'acceptEdits'] as const)(
      'keeps shared content ask manual in %s',
      async (mode) => {
        const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
        const s = setup({ deny: [], ask: ['Skill(review:*)'] }, mode);
        expect((await s.run('Skill', { skill: 'review-pr' }, handler)).kind).toBe(
          'allow',
        );
        expect(handler).toHaveBeenCalledOnce();
        expect(s.resolveAuto).not.toHaveBeenCalled();
      },
    );
    // 【補足】無効化されたスキルは、管理 ask の確認を出す前に deny される（既存の拒否が先）。
    it('preserves disabled-skill refusal before managed ask', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: [], ask: ['Skill(review:*)'] }, 'yolo', undefined, {
        isDisabled: () => true,
      });
      expect((await s.run('Skill', { skill: 'review-pr' }, handler)).kind).toBe(
        'deny',
      );
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】メインセッションで許可されていないスキルも、管理 ask の確認より前に deny される。
    it('preserves the main-session skill allowlist before managed ask', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup({ deny: [], ask: ['Skill(review:*)'] }, 'yolo', undefined, {
        isAllowedForMainSession: () => false,
      });
      expect((await s.run('Skill', { skill: 'review-pr' }, handler)).kind).toBe(
        'deny',
      );
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】ローカルの ask と管理 ask の両方に当たる場合、確認は管理 ask として 1 回だけ出す
    // （attribution は managedRule、恒久許可の提案は付けない）。
    it('keeps the managed ask when a local content rule also asks', async () => {
      const handler = vi.fn<Handler>(async (ctx) => {
        expect(ctx.toolCheckResult).toMatchObject({
          kind: 'ask',
          reason: { attribution: { type: 'managedRule' } },
        });
        if (ctx.toolCheckResult.kind === 'ask')
          expect(ctx.toolCheckResult.suggestions).toBeUndefined();
        return { kind: 'approved' };
      });
      const s = setup({ deny: [], ask: ['Agent(Explore)'] }, 'yolo', {
        allow: {},
        deny: {},
        ask: { userSettings: ['Agent(Explore)'] },
      });
      expect(
        (await s.run('Agent', { subagent_type: 'explore' }, handler)).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】管理ルールが関わらない普通のローカル ask では、従来どおり「ルールを追加して今後は許可」の提案（addRules）が付く。
    it('keeps reusable suggestions for ordinary local Agent asks', async () => {
      const handler = vi.fn<Handler>(async (ctx) => {
        expect(ctx.toolCheckResult).toMatchObject({
          kind: 'ask',
          reason: { attribution: { type: 'rule' } },
          suggestions: [{ type: 'addRules' }],
        });
        return { kind: 'approved' };
      });
      const s = setup({ deny: [], ask: [] }, 'default', {
        allow: {},
        deny: {},
        ask: { userSettings: ['Agent(Explore)'] },
      });
      expect(
        (await s.run('Agent', { subagent_type: 'explore' }, handler)).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】入力の skill が無いときは name をスキル名として使う既存のフォールバックと、'/review:*' のスラッシュ付き構文が管理ルールでも効く。
    it('uses the existing skill name fallback and slash-prefix syntax', async () => {
      expect(
        (
          await setup({ deny: ['Skill(/review:*)'], ask: [] }).run('Skill', {
            name: 'review-pr',
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】Workflow は name の代わりに scriptPath でも照合される（既存のフォールバック）。
    it('uses the existing workflow script-path fallback', async () => {
      expect(
        (
          await setup({ deny: ['Workflow(scripts/build.ts)'], ask: [] }).run(
            'Workflow',
            { scriptPath: 'scripts/build.ts' },
          )
        ).kind,
      ).toBe('deny');
    });
    // 【補足】WebFetch のルールに URL パスまで書いた場合、同じドメインの別パスは拒否しない。
    it('matches a URL path without also denying a sibling URL', async () => {
      const s = setup({ deny: ['WebFetch(nodejs.org/api/fs.html)'], ask: [] });
      expect(
        (await s.run('WebFetch', { url: 'https://nodejs.org/api/fs.html' })).kind,
      ).toBe('deny');
      expect(
        (await s.run('WebFetch', { url: 'https://nodejs.org/api/path.html' }))
          .kind,
      ).toBe('allow');
    });
  });
});

// 【補足】MCP ツールに対する管理ルールを検証する。MCP ツールの完全修飾名は 'mcp__<サーバー名>__<ツール名>'。
// 呼び出し経路（entries）は 3 種類:
//   - mcp_call:   汎用ディスパッチャー経由（入力の toolName で呼び先を指定）
//   - FilesAlias: 別名で登録されたチェッカー（中身は files/read 固定）
//   - target:     完全修飾名で直接登録されたチェッカー
// どの経路でも「実際の呼び出し先」に対して管理ルールが効くことが要点。
describe('mcp rules', () => {
  type Rules = NonNullable<PermissionPolicySnapshot['rules']>;
  type Handler = AskHandler<ToolPermissionReason>;
  const target = 'mcp__files__read';
  const other = 'mcp__other__read';
  const entries = [
    { name: 'mcp_call', input: { toolName: target } },
    // Input cannot replace the identity held by a directly registered checker.
    // 直接登録されたチェッカーが持つ識別情報（サーバー名/ツール名）は、入力で置き換えられない。
    // 【補足】FilesAlias に toolName: other を渡しても、判定対象は files/read のまま（入力による偽装を防ぐ）。
    { name: 'FilesAlias', input: { toolName: other } },
    { name: target, input: {} },
  ] as const;

  function setup(
    rules: Rules,
    mode: PermissionMode = 'yolo',
    local: PermissionRules = {
      allow: { userSettings: ['mcp_call', 'FilesAlias', 'mcp__*'] },
      deny: {},
      ask: {},
    },
  ) {
    let current = rules;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules: current }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const resolveAuto = vi.fn(async () => ({ kind: 'allow' as const }));
    const checker = createMcpToolChecker({
      serverName: 'files',
      toolName: 'read',
    });
    const permission = createPermissionManager({
      organizationPolicy: source,
      cwd: '/repo',
      permissionMode: mode,
      rules: local,
      resolveAuto,
      builtinToolCheckers: new Map([
        ['FilesAlias', checker],
        [target, checker],
      ]),
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        // 【補足】既知の MCP ツールとして扱う名前の一覧（'malformed' は名前の形式が不正なケースのテスト用）。
        mcpCall: {
          isKnownTool: (name) =>
            [target, other, 'mcp__files__write', 'malformed'].includes(name),
          parseQualifiedName: parseMcpToolName,
        },
      },
    });
    return {
      permission,
      resolveAuto,
      update(value: Rules) {
        current = value;
      },
      run(name: string, input: Record<string, unknown>, askHandler?: Handler) {
        return checkWithOverride(
          permission,
          { toolName: name, input, toolUseId: 'managed-mcp' },
          { askHandler },
        );
      },
    };
  }

  // 【補足】MCP の管理ルールの各パターン。
  describe('managed MCP target rules', () => {
    // 【補足】3 つの経路それぞれで同じ検証を繰り返す。
    describe.each(entries)('$name entry', ({ name, input }) => {
      // 【補足】完全一致・サーバー単位ワイルドカード（mcp__files__*）・全 MCP（mcp__*）のどの管理 deny でも実際の呼び出し先が拒否される。
      it.each([target, 'mcp__files__*', 'mcp__*'])(
        'denies the actual target by %s',
        async (rule) => {
          const result = await setup({ deny: [rule], ask: [] }).run(name, input);
          expect(result.kind).toBe('deny');
          expect(result.toolCheck).toMatchObject({
            extra: { denialReason: { attribution: { type: 'managedRule' } } },
          });
        },
      );
      // 【補足】ローカルで許可されていても、管理 ask は呼び出しのたびに手動承認（提案なし）。
      it('requires manual approval for every call despite local allow', async () => {
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          if (ctx.toolCheckResult.kind === 'ask')
            expect(ctx.toolCheckResult.suggestions).toBeUndefined();
          return { kind: 'approved' };
        });
        const s = setup({ deny: [], ask: ['mcp__files__*'] });
        expect((await s.run(name, input, handler)).kind).toBe('allow');
        expect((await s.run(name, input, handler)).kind).toBe('allow');
        expect(handler).toHaveBeenCalledTimes(2);
      });
      // 【補足】dontAsk では管理 ask を確認せず deny。
      it('refuses managed target ask in DontAsk', async () => {
        const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
        expect(
          (
            await setup({ deny: [], ask: [target] }, 'dontAsk').run(
              name,
              input,
              handler,
            )
          ).kind,
        ).toBe('deny');
        expect(handler).not.toHaveBeenCalled();
      });
      // 【補足】ローカルのサーバー単位 deny は管理 ask より優先される。
      it('keeps a local target deny above managed ask', async () => {
        const s = setup({ deny: [], ask: [target] }, 'yolo', {
          allow: {},
          deny: { userSettings: ['mcp__files__*'] },
          ask: {},
        });
        expect((await s.run(name, input)).kind).toBe('deny');
      });
      // 【補足】同じセッションで管理ルールの置換・解除が即座に反映される。
      it('reads replaced and cleared policies in the same session', async () => {
        const s = setup({ deny: [target], ask: [] });
        expect((await s.run(name, input)).kind).toBe('deny');
        s.update({ deny: ['mcp__other__*'], ask: [] });
        expect((await s.run(name, input)).kind).toBe('allow');
        s.update({ deny: [], ask: [] });
        expect((await s.run(name, input)).kind).toBe('allow');
      });
    });
    // 【補足】mcp_call 経由の管理 ask は、どのモードでも手動承認で auto 分類器に回らない。
    it.each(['default', 'auto', 'acceptEdits'] as const)(
      'keeps dispatcher target ask manual under %s',
      async (mode) => {
        const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
        const s = setup({ deny: [], ask: [target] }, mode);
        expect(
          (await s.run('mcp_call', { toolName: target }, handler)).kind,
        ).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
        expect(s.resolveAuto).not.toHaveBeenCalled();
      },
    );
    // 【補足】別サーバー・別ツールの呼び出しは、特定ツールへの管理 deny の影響を受けない。
    it.each([other, 'mcp__files__write'])(
      'does not deny a different target: %s',
      async (toolName) => {
        expect(
          (await setup({ deny: [target], ask: [] }).run('mcp_call', { toolName }))
            .kind,
        ).toBe('allow');
      },
    );
    // 【補足】呼び出し先の検証（toolName なし / 未知のツール / 形式不正）は管理ルールより前に従来どおり行われ、
    // それぞれ固有の decisionPoint で deny になる。%j は値を JSON 形式でテスト名に埋め込む指定。
    it.each([
      [{}, 'mcp.no_identity.deny'],
      [{ toolName: 'mcp__missing__tool' }, 'mcp.unknown_tool.deny'],
      [{ toolName: 'malformed' }, 'mcp.malformed_identity.deny'],
    ] as const)('keeps existing target validation: %j', async (input, point) => {
      const result = await setup({ deny: [], ask: ['mcp__*'] }).run(
        'mcp_call',
        input,
      );
      expect(result.kind).toBe('deny');
      expect(result.toolCheck.extra).toMatchObject({ decisionPoint: point });
    });
    // 【補足】呼び出し先への管理 deny は、mcp_call 自体への管理 ask より優先される（確認は出ない）。
    it('keeps target deny above a managed ask on the dispatcher itself', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      expect(
        (
          await setup({ deny: [target], ask: ['mcp_call'] }).run(
            'mcp_call',
            { toolName: target },
            handler,
          )
        ).kind,
      ).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】逆に mcp_call 自体への管理 deny も、呼び出し先への管理 ask より優先される。
    it('keeps a dispatcher deny above managed target ask', async () => {
      expect(
        (
          await setup({ deny: ['mcp_call'], ask: [target] }).run('mcp_call', {
            toolName: target,
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】確認ハンドラーがなければ管理 ask は承認できないので deny。
    it('refuses managed target ask when no approval channel is available', async () => {
      expect(
        (
          await setup({ deny: [], ask: [target] }).run('mcp_call', {
            toolName: target,
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】管理ルールが関わらない普通の MCP の ask では、「このツールを許可」「このサーバー全体を許可」の 2 つの提案が付く。
    it('keeps per-tool and per-server suggestions for ordinary MCP asks', async () => {
      const handler = vi.fn<Handler>(async (ctx) => {
        expect(ctx.toolCheckResult).toMatchObject({
          kind: 'ask',
          suggestions: [
            { rules: [{ toolName: target }] },
            { rules: [{ toolName: 'mcp__files__*' }] },
          ],
        });
        return { kind: 'approved' };
      });
      const s = setup({ deny: [], ask: [] }, 'default', {
        allow: {},
        deny: {},
        ask: {},
      });
      expect((await s.run('mcp_call', { toolName: target }, handler)).kind).toBe(
        'allow',
      );
      expect(handler).toHaveBeenCalledOnce();
    });
  });
});

// 【補足】ツール名単位の管理ルール（'Bash' のような内容なしのルール）を検証する。
// ツール全体への deny/ask は、ローカルの allow・呼び出しごとの allow・PreToolUse フック・差し替えチェッカー・
// チェッカー未登録のツールなど、あらゆる経路より優先されることが要点。後半では確認 UI の経路（フックとの関係）も扱う。
describe('tool rules', () => {
  type CheckHandler = AskHandler<ToolPermissionReason>;




  // 【補足】管理ルールの取得元（ConfigService の偽物）と、ルールを差し替える update() を返す。複数のセッションで共有できる。
  function source(initial: PermissionPolicySnapshot['rules']) {
    let rules = initial;
    const service: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    return {
      service,
      update(next: PermissionPolicySnapshot['rules']) {
        rules = next;
      },
    };
  }
  // 【補足】共有の取得元 shared・モード mode・確認ハンドラー askHandler でセッションを作る。
  // ローカルルールは「Bash を許可」なので、deny/ask が出れば管理ルール由来と分かる。
  function manager(
    shared: ReturnType<typeof source>,
    mode: 'default' | 'auto' | 'yolo' | 'acceptEdits' | 'dontAsk' = 'default',
    askHandler?: HostAskHandler,
  ) {
    return createPermissionManager({
      organizationPolicy: shared.service,
      cwd: '/repo',
      permissionMode: mode,
      askHandler,
      rules: { allow: { userSettings: ['Bash'] }, deny: {}, ask: {} },
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
  }
  const request = {
    toolName: 'Bash',
    input: { command: 'echo rule-test' },
    toolUseId: 'managed-tool',
  };
  const deny = { deny: ['Bash'], ask: [] };
  const ask = { deny: [], ask: ['Bash'] };

  // 【補足】ツール単位の管理ルールの各パターン。
  describe('managed tool-level rules', () => {
    // 【補足】ローカル allow と判定時に渡す allow（rules の上書き）があっても管理 deny が勝ち、
    // セッションのローカルルールは書き換えられない。
    it('denies despite a local tool allow and a per-call allow', async () => {
      const p = manager(source(deny), 'yolo');
      const result = await p.check(request, {
        rules: { allow: { session: ['Bash'] }, deny: {}, ask: {} },
      });
      expect(result.kind).toBe('deny');
      expect(result.toolCheck).toMatchObject({
        extra: { denialReason: { attribution: { type: 'managedRule' } } },
      });
      expect(p.getRules().allow).toEqual({ userSettings: ['Bash'] });
    });
    // 【補足】どのモードでも管理 ask は毎回手動承認（提案なし）で、承認してもローカルの allow ルールに追記されない。
    it.each(['default', 'auto', 'yolo', 'acceptEdits'] as const)(
      'keeps managed ask under %s and asks on every call',
      async (mode) => {
        const p = manager(source(ask), mode);
        const handler = vi.fn<CheckHandler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          if (ctx.toolCheckResult.kind === 'ask')
            expect(ctx.toolCheckResult.suggestions).toBeUndefined();
          return { kind: 'approved' };
        });
        for (let i = 0; i < 2; i++)
          expect(
            (
              await checkWithOverride(p, { ...request, toolUseId: 'ask-' + i }, { askHandler: handler }, )
            ).kind,
          ).toBe('allow');
        expect(handler).toHaveBeenCalledTimes(2);
        expect(p.getRules().allow).toEqual({ userSettings: ['Bash'] });
      },
    );
    // 【補足】dontAsk では管理 ask を確認せず deny。
    it('refuses managed ask in DontAsk without a prompt', async () => {
      const handler = vi.fn<CheckHandler>(async () => ({ kind: 'approved' }));
      const result = await checkWithOverride(manager(source(ask), 'dontAsk'), request, {
        askHandler: handler,
      });
      expect(result.kind).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】ローカルの内容付き deny（Bash(echo:*)）は、ツール全体への管理 ask より優先される。
    it('lets a local content deny outrank managed ask', async () => {
      const p = manager(source(ask), 'yolo');
      p.setRules({
        allow: {},
        deny: { userSettings: ['Bash(echo:*)'] },
        ask: {},
      });
      const handler = vi.fn<CheckHandler>(async () => ({ kind: 'approved' }));
      expect(
        (await checkWithOverride(p, request, { askHandler: handler })).kind,
      ).toBe('deny');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】PreToolUse フック（ツール実行前のユーザー定義フック）が allow や ask を返しても、
    // 確認ダイアログに出る理由は管理 ask（managedRule）のまま。フックで管理 ask を自動承認させないため。
    it.each(['allow', 'ask'] as const)(
      'retains managed ask over a PreToolUse hook %s',
      async (behavior) => {
        const handler = vi.fn<CheckHandler>(async () => ({ kind: 'rejected' }));
        await checkWithOverride(manager(source(ask), 'yolo'), request, {
          askHandler: handler,
          preToolUseHookVerdict: { behavior, message: 'hook verdict' },
        });
        expect(handler.mock.calls[0][0].toolCheckResult).toMatchObject({
          reason: { attribution: { type: 'managedRule' } },
        });
      },
    );
    // 【補足】呼び出しごとの差し替えがあっても、管理 deny が勝つ。
    it('keeps managed deny over a per-call replacement checker', async () => {
      const p = manager(source({ deny: ['Injected'], ask: [] }));
      const result = await checkWithOverride(
        p,
        { ...request, toolName: 'Injected' },
        {},
      );
      expect(result.kind).toBe('deny');
      expect(result.toolCheck).toMatchObject({
        extra: { denialReason: { attribution: { type: 'managedRule' } } },
      });
    });
    // 【補足】チェッカー未登録のツール（Unknown）にも管理ルールが効く: deny → ask（手動承認）→ ポリシー撤回で allow。
    it('applies managed rules to unregistered tools', async () => {
      const s = source({ deny: ['Unknown'], ask: [] });
      const p = manager(s);
      const req = { ...request, toolName: 'Unknown' };
      expect((await p.check(req)).kind).toBe('deny');
      s.update({ deny: [], ask: ['Unknown'] });
      const handler = vi.fn<CheckHandler>(async () => ({ kind: 'approved' }));
      expect((await checkWithOverride(p, req, { askHandler: handler })).kind).toBe(
        'allow',
      );
      expect(handler).toHaveBeenCalledOnce();
      s.update(undefined);
      expect((await p.check(req)).kind).toBe('allow');
    });
    // 【補足】未登録ツールへの管理 ask は、dontAsk なら確認せず deny、それ以外のモードでは 1 回確認して allow。
    it.each(['default', 'auto', 'yolo', 'acceptEdits', 'dontAsk'] as const)(
      'applies %s to a managed ask for an unregistered tool', async (mode) => {
        const handler = vi.fn<CheckHandler>(async () => ({ kind: 'approved' }));
        const permission = manager(source({ deny: [], ask: ['Unknown'] }), mode, handler);
        const decision = await permission.check({ ...request, toolName: 'Unknown' });
        expect(decision.kind).toBe(mode === 'dontAsk' ? 'deny' : 'allow');
        expect(handler).toHaveBeenCalledTimes(mode === 'dontAsk' ? 0 : 1);
      },
    );
    // 【補足】yolo でも、内部の読み取り事前判定（probe）は管理 ask を自動許可扱い（autoAllowed）にしない。
    it('keeps internal read probes from bypassing managed asks under Yolo', async () => {
      const p = manager(source({ deny: [], ask: ['Read'] }), 'yolo');
      const probe = await checkInternalRead(
        p,
        { ...request, toolName: 'Read', input: { file_path: '/repo/file.txt' } },
        {
        },
      );
      expect(probe.autoAllowed).toBe(false);
    });
    // 【補足】手動承認中に管理 deny が届いたら、承認後の再チェックで deny になる。
    it('rechecks a new managed deny after manual approval', async () => {
      const s = source(ask);
      const p = manager(s);
      const handler: CheckHandler = async () => {
        s.update(deny);
        return { kind: 'approved' };
      };
      expect(
        (await checkWithOverride(p, request, { askHandler: handler })).kind,
      ).toBe('deny');
    });
    // 【補足】承認時に同じ内容の入力（新しいオブジェクト）が返されても、最新の deny で拒否し、
    // 判定結果には「承認された（settlement: approved）が最新ルールで拒否」という情報と、最初の ask の情報の両方が残ることを検証する。
    it.each(['Bash', 'mcp__test__write'])(
      'reports the latest deny when approval returns unchanged input for %s',
      async (toolName) => {
        const s = source({ deny: [], ask: [toolName] });
        const p = manager(s, 'yolo');
        const decision = await checkWithOverride(
          p,
          { ...request, toolName },
          {
            askHandler: async (ctx) => {
              s.update({ deny: [toolName], ask: [] });
              return { kind: 'approved', input: { ...ctx.input } };
            },
          },
        );
        expect(decision.kind).toBe('deny');
        expect(decision.settlement).toBe('approved');
        expect(decision.denialMessage).toBe(
          `Rule ${toolName} denies ${toolName}.`,
        );
        // Keep the initial ask in the decision's history contract.
        // 判定結果の履歴の契約として、最初の ask を保持しておく。
        expect(decision.toolCheck.kind).toBe('ask');
        expect(decision.reason?.message).toBe(
          `Rule ${toolName} requires your approval for this use of ${toolName}.`,
        );
      },
    );
    // 【補足】内容付きルール（Bash(git push:*)）はツール全体の制限ではないので、該当しないコマンドは allow。
    it('does not treat a content rule as a tool-wide restriction', async () => {
      const p = manager(source({ deny: ['Bash(git push:*)'], ask: [] }), 'yolo');
      expect((await p.check(request)).kind).toBe('allow');
    });
    // 【補足】未登録ツールでも、承認中に届いた管理 deny が承認後の再チェックで反映される。
    it('rechecks a new managed deny after approving an unregistered tool', async () => {
      const s = source({ deny: [], ask: ['Unknown'] });
      const handler: CheckHandler = async () => {
        s.update({ deny: ['Unknown'], ask: [] });
        return { kind: 'approved' };
      };
      expect(
        (
          await checkWithOverride(manager(s), { ...request, toolName: 'Unknown' }, {
            askHandler: handler,
          })
        ).kind,
      ).toBe('deny');
    });
    // 【補足】rm -rf / のような危険コマンドで管理 ask になった場合でも、確認文に Bash チェッカーの安全性警告（rm に関する説明）が
    // 残ることを検証する。管理ルールの文言で危険性の警告が上書きされて見えなくならないようにするため。
    it('keeps the tool safety warning with a managed ask', async () => {
      const handler = vi.fn<CheckHandler>(async () => ({ kind: 'rejected' }));
      await checkWithOverride(manager(source(ask), 'yolo'), {
        ...request,
        input: { command: 'rm -rf /' },
      }, { askHandler: handler });
      const check = handler.mock.calls[0][0].toolCheckResult;
      expect(check).toMatchObject({
        kind: 'ask',
        reason: { attribution: { type: 'managedRule' } },
      });
      if (check.kind === 'ask') {
        expect(check.reason.message).toContain('rm');
        expect(check.reason.message).toContain('approval');
      }
    });
    // 【補足】登録チェッカーが返した extra.promptInput（確認ダイアログに表示してよい入力の投影）が、
    // 管理 ask の確認でもそのままハンドラーに渡ることを検証する。
    it('preserves a safe prompt projection from an injected checker', async () => {
      const s = source({ deny: [], ask: ['Injected'] });
      const handler = vi.fn<CheckHandler>(async () => ({ kind: 'rejected' }));
      const permission = manager(s);
      registerTestChecker(permission, 'Injected', {
        check: () => ({
          kind: 'ask',
          reason: { message: 'question', attribution: { type: 'interaction', reason: 'question' } },
          extra: { promptInput: { safe: true } },
        }),
      });
      await checkWithOverride(permission, { ...request, toolName: 'Injected' }, {
          askHandler: handler,
        },
      );
      expect(handler.mock.calls[0][0].toolCheckResult).toMatchObject({
        extra: { promptInput: { safe: true } },
      });
    });
    // 【補足】ツール単位の管理ルールの追加・撤回が、既存・新規・子のすべてのセッションに反映される。
    it('applies new tool restrictions to existing, new and child permissions', async () => {
      const s = source(undefined);
      const first = manager(s, 'yolo');
      const second = manager(s, 'yolo');
      const child = constrainAgentPermissions(first, ['Write']);
      expect((await first.check(request)).kind).toBe('allow');
      s.update(deny);
      const added = manager(s, 'yolo');
      for (const p of [first, second, child, added])
        expect((await p.check(request)).kind).toBe('deny');
      s.update({ deny: [], ask: [] });
      for (const p of [first, second, child, added])
        expect((await p.check(request)).kind).toBe('allow');
    });
    // 【補足】ローカル ask の承認中に管理 ask が新たに現れても、人間が既に手動承認しているので確認は 1 回で済む。
    it('keeps one manual approval when a managed tool requirement appears', async () => {
      const s = source(undefined);
      const p = manager(s);
      p.setRules({ allow: {}, deny: {}, ask: { session: ['Bash'] } });
      const handler = vi.fn<CheckHandler>(async () => {
        s.update(ask);
        return { kind: 'approved' };
      });
      expect(
        (await checkWithOverride(p, request, { askHandler: handler })).kind,
      ).toBe('allow');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】ハンドラーが呼ばれるたびに管理 ask の内容を Bash ↔ Bash(*) と変えても、再確認の無限ループにならないことを検証する。
    // 結果は allow、判定者は ask（手動承認）、履歴は 1 件。
    it('does not start an approval loop when the handler updates managed asks', async () => {
      const shared = source(ask);
      const handler = vi.fn<CheckHandler>(async () => {
        shared.update({
          deny: [],
          ask: handler.mock.calls.length % 2 ? ['Bash(*)'] : ['Bash'],
        });
        return { kind: 'approved' };
      });
      const result = await manager(shared, 'yolo', handler).check(request);
      expect(handler).toHaveBeenCalledOnce();
      expect(result.kind).toBe('allow');
      expect(result.decidedBy).toBe('ask');
      expect(result.history).toHaveLength(1);
    });
    // 【補足】mcp__github__* のような MCP ワイルドカードの管理 deny も、ツール単位ルールと同じ経路で効く。
    it('keeps MCP wildcard tool rules in the shared tool-level path', async () => {
      const p = manager(source({ deny: ['mcp__github__*'], ask: [] }), 'yolo');
      expect(
        (
          await p.check({
            ...request,
            toolName: 'mcp__github__create_issue',
          })
        ).kind,
      ).toBe('deny');
    });
  });

  // 【補足】管理 ask の確認が既存の確認チャネル（createAskHandler の present = UI 表示）を使い、
  // PermissionRequest フック（外部スクリプトに承認可否を問い合わせる仕組み）には判断させないことを検証する。
  describe('managed confirmation uses the existing channel', () => {
    // 【補足】PermissionRequest フックとの橋渡しオブジェクトを作る。getVerdict は常に allow を返すので、呼ばれたら「フックが承認した」ことになる。
    function bridge(
      permission: ReturnType<typeof manager>,
    ): PermissionRequestHookBridge {
      return {
        permission,
        askFacts: createAskFactsStore(),
        getVerdict: vi.fn(async () => ({ behavior: 'allow' as const })),
      };
    }
    // 【補足】管理 ask の確認ダイアログはスキップ不可（skippable: false）・恒久化不可（persistable: false）・提案なしで、
    // 1 回だけ表示され、フックの getVerdict は呼ばれない。
    it('offers only a single, manual approval and does not consult the handler hook', async () => {
      const p = manager(source(ask), 'yolo');
      const hook = bridge(p);
      const present = vi.fn((prompt, settle) => {
        expect(prompt).toMatchObject({ skippable: false, persistable: false });
        expect(prompt.suggestions).toBeUndefined();
        settle({ kind: 'approved' });
        return () => {};
      });
      const channel = createAskHandler({ present });
      const handler = withPermissionRequestHookHandler(channel, hook);
      const configured = manager(source(ask), 'yolo', handler);
      expect((await configured.check(request)).kind).toBe('allow');
      expect(present).toHaveBeenCalledOnce();
      expect(hook.getVerdict).not.toHaveBeenCalled();
    });
    // 【補足】手動の確認チャネルが無ければ、フックが allow を返せる状況でも管理 ask は deny（フックに承認させない）。
    it('does not let a hook approve when no manual channel is attached', async () => {
      const p = manager(source(ask), 'yolo');
      const hook = bridge(p);
      const configured = manager(
        source(ask),
        'yolo',
        withPermissionRequestHookHandler(undefined, hook),
      );
      expect((await configured.check(request)).kind).toBe('deny');
      expect(hook.getVerdict).not.toHaveBeenCalled();
    });
    // 【補足】present をフックでラップした構成（UI 表示とフック判定を競争させる仕組み）でも、管理 ask ではフックとの競争を始めず、
    // UI での判断（ここでは rejected）だけで決まる。
    it('does not start a presenter hook race for managed confirmation', async () => {
      const p = manager(source(ask), 'yolo');
      const hook = bridge(p);
      const present = vi.fn((_prompt, settle) => {
        settle({ kind: 'rejected' });
        return () => {};
      });
      const configured = manager(
        source(ask),
        'yolo',
        createAskHandler(withPermissionRequestHook({ present }, hook)),
      );
      expect((await configured.check(request)).kind).toBe('deny');
      expect(present).toHaveBeenCalledOnce();
      expect(hook.getVerdict).not.toHaveBeenCalled();
    });
  });
});

// 【補足】ツール呼び出しの判定以外の「読み取り経路」でも管理ルールが効くことを検証する。対象は:
//   - 検索結果のフィルタ（createReadDenyResultFilter / isFileReadDenied）
//   - @メンションのファイル添付・変更ファイルの再読込・JIT メモリ注入（attachments/generators）
//   - 検索結果の事前確認（confirmManagedSearchRead）と、本物の GlobTool / RipGrepTool（Grep）
//   - 確認なしで読めるかの判定（canReadFileWithoutPrompt）
// これらの経路は確認ダイアログを経ずにファイル内容をモデルへ渡しうるので、管理ルールの抜け道にならないようにする必要がある。
describe('read channels', () => {
  // 【補足】ripgrep（外部コマンド rg）の実行だけをモックし、他のエクスポートは本物を使う（importOriginal で元のモジュールを展開）。
  // vi.mock はファイル先頭へ巻き上げ（hoist）られるので、この describe の中に書いてもファイル全体に効く点に注意。
  vi.mock('../../utils/ripgrep.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../utils/ripgrep.js')>()),
    ripGrep: vi.fn(),
  }));

  type Rules = PermissionPolicySnapshot['rules'];
  type Handler = AskHandler<ToolPermissionReason>;
  let cwd: string;
  // 【補足】一時ディレクトリに private/secret.txt・private/other.txt・public.txt を作り、
  // rg の既定の結果を「3 ファイルすべてが見つかった」（NUL 区切りのファイル一覧）に設定する。
  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'managed-read-')));
    mkdirSync(join(cwd, 'private'));
    writeFileSync(join(cwd, 'private', 'secret.txt'), 'SECRET');
    writeFileSync(join(cwd, 'private', 'other.txt'), 'OTHER_SECRET');
    writeFileSync(join(cwd, 'public.txt'), 'PUBLIC');
    vi.mocked(ripGrep).mockReset();
    vi.mocked(ripGrep).mockResolvedValue([
      'private/secret.txt\0private/other.txt\0public.txt\0',
    ]);
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));
  function setup(
    initial: Rules,
    handler?: Handler,
    mode: PermissionMode = 'yolo',
  ) {
    let rules = initial;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const permission = createPermissionManager({
      cwd,
      organizationPolicy: source,
      permissionMode: mode,
      askHandler: handler,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    // 【補足】Glob/Grep ツールが必要とする Config の最小限の偽物。
    const config = {
      permission,
      getTargetDir: () => cwd,
      getDebugMode: () => false,
    } as unknown as Config;
    // 【補足】添付ファイル生成器（attachments/generators）に渡す文脈。読み取り済み状態のキャッシュや通知済み集合を空で初期化する。
    const context: AttachmentToolUseContext = {
      cwd,
      permission,
      fileReadState: createToolFileStateCache(),
      readFileState: createFileStateCacheWithSizeLimit(10),
      loadedNestedMemoryPaths: new Set(),
      sentSkillNames: new Map(),
      pendingHookOutputs: [],
      pendingHookAttachments: [],
      postCompactCandidates: null,
      announcedMcpInstructionServers: new Set(),
      announcedLazyMcpTools: new Set(),
      announcedAgentTypes: new Set(),
      seenSessionStartHookOutputs: new Set(),
    };
    return {
      permission,
      config,
      context,
      update(next: Rules) {
        rules = next;
      },
      paths() {
        // 【補足】paths(): 添付文脈から、パス権限判定用の文脈（ルールと追加ディレクトリ）を取り出す。`!` は null でないと断言する非 null アサーション。
        return pathPermissionContextOf(context)!;
      },
    };
  }
  const denyPrivate = { deny: ['Read(/private/**)'], ask: [] };
  const askPrivate = { deny: [], ask: ['Read(/private/**)'] };
  const signal = () => new AbortController().signal;
  // 【補足】rg --json の 1 件のマッチ行（type: 'match'）を模した JSON 文字列を作る。Grep の content 出力モードのテストに使う。
  const rgMatch = (file: string, text: string) =>
    JSON.stringify({
      type: 'match',
      data: {
        path: { text: file },
        lines: { text: text + '\n' },
        line_number: 1,
      },
    });

  // 【補足】読み取り経路ごとの管理ルール適用の各パターン。
  describe('managed read channels', () => {
    // 【補足】ルートなしの管理 deny（**/policy-private/**）で、検索結果のフィルタが該当ファイルを除外し、他は残す。
    it('filters managed rootless directory rules from search results', () => {
      mkdirSync(join(cwd, 'policy-private'));
      writeFileSync(join(cwd, 'policy-private', 'secret.txt'), 'test');
      const s = setup({ deny: ['Read(**/policy-private/**)'], ask: [] });
      const isDenied = createReadDenyResultFilter(s.paths(), cwd)!;
      expect(isDenied(join(cwd, 'policy-private', 'secret.txt'))).toBe(true);
      expect(isDenied(join(cwd, 'public.txt'))).toBe(false);
    });
    // 【補足】添付文脈に固定（pin）されたローカルルールはそのまま使いつつ、管理ルールは判定のたびに最新を読むことを検証する。
    // 管理 deny の追加・撤回は即座に反映され、ローカルの public.txt の deny は残り続ける。
    it('keeps pinned local attachment rules but reads current managed rules', () => {
      const s = setup(undefined);
      const local = {
        allow: {},
        deny: { userSettings: [`Read(/${join(cwd, 'public.txt')})`] },
        ask: {},
      };
      s.context.permissionPaths = { rules: local, additionalDirectories: [] };
      s.update(denyPrivate);
      expect(s.paths().rules).toBe(local);
      expect(
        isFileReadDenied(join(cwd, 'private', 'secret.txt'), s.paths(), cwd),
      ).toBe(true);
      s.update({ deny: [], ask: [] });
      expect(
        isFileReadDenied(join(cwd, 'private', 'secret.txt'), s.paths(), cwd),
      ).toBe(false);
      expect(isFileReadDenied(join(cwd, 'public.txt'), s.paths(), cwd)).toBe(
        true,
      );
    });
    // 【補足】@メンションによるファイル添付では、管理 deny/ask に当たるファイルを確認なしで黙ってスキップする
    // （添付は確認ダイアログを出す場面ではないため）。保護されていない public.txt は添付される。
    it.each([denyPrivate, askPrivate])(
      'skips protected file attachments without asking (%j)',
      async (rules) => {
        const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
        const s = setup(rules, handler);
        expect(
          await generateFileAttachment(
            join(cwd, 'private', 'secret.txt'),
            'at-mention',
            s.context,
          ),
        ).toBeNull();
        expect(
          await processAtMentionedFiles('@private/secret.txt', s.context),
        ).toEqual([]);
        expect(
          await generateFileAttachment(
            join(cwd, 'public.txt'),
            'at-mention',
            s.context,
          ),
        ).not.toBeNull();
        expect(handler).not.toHaveBeenCalled();
      },
    );
    // 【補足】一度添付したファイルが変更されても、その後に管理 deny が届いていれば、変更検知（getChangedFiles）で
    // 再読込して内容をモデルへ送らない。utimesSync で更新時刻を未来にして「変更あり」を確実に作る。
    it('does not reread a changed file after a managed constraint arrives', async () => {
      const s = setup(undefined);
      const file = join(cwd, 'private', 'secret.txt');
      expect(
        await generateFileAttachment(file, 'at-mention', s.context),
      ).not.toBeNull();
      s.update(denyPrivate);
      writeFileSync(file, 'CHANGED_SECRET');
      const changedAt = new Date(Date.now() + 2000);
      utimesSync(file, changedAt, changedAt);
      expect(await getChangedFiles(s.context)).toEqual([]);
    });
    // 【補足】JIT（必要時に読み込む）メモリファイルが管理 ask の対象なら、確認なしにメモリとして注入しない。
    it('does not inject protected JIT memory', async () => {
      const s = setup(askPrivate);
      const ext = {
        memoryContextManager: {
          getLoadedPaths: () => [join(cwd, 'private', 'secret.txt')],
        },
      } as unknown as Parameters<typeof getRelevantMemoriesAttachments>[1];
      expect(await getRelevantMemoriesAttachments(s.context, ext)).toEqual([]);
    });
    // 【補足】検索結果フィルタはシンボリックリンク（alias.txt）のリンク先が deny 対象なら除外する。
    // 一方、ask ルールだけのときはフィルタ自体を作らない（undefined）。ask は除外ではなく確認で扱うため。
    it('filters real symlink targets and keeps ask rules out of deny filtering', () => {
      const s = setup(denyPrivate);
      symlinkSync(join(cwd, 'private', 'secret.txt'), join(cwd, 'alias.txt'));
      const filter = createReadDenyResultFilter(s.paths(), cwd)!;
      expect(filter(join(cwd, 'alias.txt'))).toBe(true);
      expect(filter(join(cwd, 'public.txt'))).toBe(false);
      s.update(askPrivate);
      expect(createReadDenyResultFilter(s.paths(), cwd)).toBeUndefined();
    });
    // 【補足】Read 全体（'Read' または 'Read(/**)'）の管理 deny では、どのファイルも除外対象になる。
    it.each(['Read', 'Read(/**)'])('honors a whole-read deny (%s)', (rule) => {
      const s = setup({ deny: [rule], ask: [] });
      expect(
        createReadDenyResultFilter(s.paths(), cwd)!(join(cwd, 'public.txt')),
      ).toBe(true);
    });
    // 【補足】管理ルールが無く、ローカルの ask だけの場合は、従来どおり添付は行われる（挙動を変えない）。
    it('does not change ordinary local ask attachment behavior', async () => {
      const s = setup(undefined);
      s.permission.setRules({
        allow: {},
        deny: {},
        ask: { userSettings: ['Read(/public.txt)'] },
      });
      expect(
        await generateFileAttachment(
          join(cwd, 'public.txt'),
          'at-mention',
          s.context,
        ),
      ).not.toBeNull();
    });
    // 【補足】検索結果に管理 ask 対象のパスが複数含まれていても、確認は 1 回の呼び出しにつき 1 回にまとめる。
    // 承認されれば undefined（エラーなし）を返す。2 回呼べば 2 回確認する（承認を使い回さない）。
    it.each(['default', 'auto', 'yolo', 'acceptEdits'] as const)(
      'confirms all protected search paths once per call under %s',
      async (mode) => {
        const handler = vi.fn<Handler>(async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: { attribution: { type: 'managedRule' } },
          });
          return { kind: 'approved' };
        });
        const s = setup(askPrivate, handler, mode);
        const paths = ['secret.txt', 'other.txt'].map((name) =>
          join(cwd, 'private', name),
        );
        for (let i = 0; i < 2; i++)
          expect(
            await confirmManagedSearchRead(
              paths,
              'Grep',
              { path: cwd, pattern: '.' },
              { signal: signal(), callId: `search-${i}` },
              s.config,
            ),
          ).toBeUndefined();
        expect(handler).toHaveBeenCalledTimes(2);
      },
    );
    // 【補足】dontAsk では検索結果の確認を出さず permission_denied エラーを返す。
    it('does not ask under DontAsk', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup(askPrivate, handler, 'dontAsk');
      expect(
        (
          await confirmManagedSearchRead(
            [join(cwd, 'private', 'secret.txt')],
            'Grep',
            { path: cwd, pattern: '.' },
            { signal: signal() },
            s.config,
          )
        )?.error?.type,
      ).toBe('permission_denied');
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】子エージェントの文脈が確認を出せない（canPrompt: false）場合、yolo でも確認を出さずに permission_denied にする。
    it('does not prompt for search results when the child context cannot prompt', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup(askPrivate, handler, 'yolo');
      const result = await confirmManagedSearchRead(
        [join(cwd, 'private', 'secret.txt')],
        'Grep',
        { path: cwd, pattern: '.' },
        { signal: signal(), agentLoopContext: { permission: s.permission, permissionContext: () => ({ canPrompt: false }) } as NonNullable<ToolUseContext['agentLoopContext']> },
        s.config,
      );
      expect(result?.error?.type).toBe('permission_denied');
      expect(handler).not.toHaveBeenCalled();
    });

    // 【補足】子エージェント文脈でルールを置換（rules）していても、追加の deny（additionalRules）は効き続ける。
    // private への追加 deny があるので、確認を出す前に permission_denied になる。
    it('keeps additional local denies when search has replacement rules', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup(askPrivate, handler, 'yolo');
      const result = await confirmManagedSearchRead(
        [join(cwd, 'private', 'secret.txt')], 'Grep', { path: cwd, pattern: '.' },
        { signal: signal(), agentLoopContext: {
          permission: s.permission,
          permissionContext: () => ({
            rules: { allow: { command: ['Grep', 'Read'] }, deny: {}, ask: {} },
            additionalRules: { allow: {}, deny: { command: ['Read(/private/**)'] }, ask: {} },
          }),
        } as NonNullable<ToolUseContext['agentLoopContext']> }, s.config,
      );
      expect(result?.error?.type).toBe('permission_denied');
      expect(handler).not.toHaveBeenCalled();
    });

    // 【補足】検索結果の確認待ち中に管理 deny が届いたら、承認されてもエラー（結果を出さない）。
    it('refuses search results if a deny arrives during approval', async () => {
      const s = setup(askPrivate, async () => {
        s.update(denyPrivate);
        return { kind: 'approved' };
      });
      expect(
        (
          await confirmManagedSearchRead(
            [join(cwd, 'private', 'secret.txt')],
            'Grep',
            { path: cwd, pattern: '.' },
            { signal: signal() },
            s.config,
          )
        )?.error,
      ).toBeDefined();
    });
    // 【補足】管理ルールが撤回されれば、確認なしに検索結果を返す。
    it('releases search results after constraints are cleared', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup(askPrivate, handler);
      s.update({ deny: [], ask: [] });
      expect(
        await confirmManagedSearchRead(
          [join(cwd, 'private', 'secret.txt')],
          'Glob',
          { path: cwd, pattern: '**/*' },
          { signal: signal() },
          s.config,
        ),
      ).toBeUndefined();
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】本物の GlobTool を実行し、管理 deny のファイルが結果（llmContent = モデルへ渡す内容）から除外されることを確認する。
    it('filters protected files in the actual Glob collector', async () => {
      const s = setup(denyPrivate);
      const result = await new GlobTool(s.config)
        .build({ path: cwd, pattern: '**/*.txt' })
        .execute(signal());
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('public.txt');
      expect(result.llmContent).not.toContain('secret.txt');
    });
    // 【補足】管理 ask の場合、GlobTool は保護パスを結果に出す前に確認し、拒否されればエラーで内容を出さない。
    it('asks before the actual Glob result exposes protected paths', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'rejected' }));
      const s = setup(askPrivate, handler);
      const result = await new GlobTool(s.config)
        .build({ path: cwd, pattern: '**/*.txt' })
        .execute(signal());
      expect(result.error).toBeDefined();
      expect(handler).toHaveBeenCalledOnce();
      expect(result.llmContent).not.toContain('OTHER_SECRET');
    });
    // 【補足】本物の RipGrepTool（Grep）の 3 つの出力モード（ファイル名のみ / 内容 / 件数）すべてで、
    // 管理 deny のファイルの名前・内容が結果から除外される。rg の出力形式はモードごとにモックで用意する。
    it.each(['files_with_matches', 'content', 'count'] as const)(
      'filters real Grep %s output before exposing content',
      async (output_mode) => {
        const s = setup(denyPrivate);
        const privatePath = join(cwd, 'private', 'secret.txt');
        const publicPath = join(cwd, 'public.txt');
        vi.mocked(ripGrep).mockResolvedValue(
          output_mode === 'content'
            ? [rgMatch(privatePath, 'SECRET'), rgMatch(publicPath, 'PUBLIC')]
            : output_mode === 'count'
              ? [`${privatePath}${'\0'}1`, `${publicPath}${'\0'}1`]
              : [`${privatePath}\0${publicPath}\0`],
        );
        const result = await new RipGrepTool(s.config)
          .build({ path: cwd, pattern: '.', output_mode })
          .execute(signal());
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain(
          output_mode === 'content' ? 'PUBLIC' : 'public.txt',
        );
        expect(result.llmContent).not.toContain('SECRET');
        expect(result.llmContent).not.toContain('secret.txt');
      },
    );
    // 【補足】管理 ask のファイルがある場合、Grep はまず '--files' でファイル一覧だけを取得（事前確認 = preflight）し、
    // 確認で拒否されたら本検索を実行しない（rg の呼び出しは 1 回だけ）。
    it.each(['files_with_matches', 'content', 'count'] as const)(
      'requires approval for real Grep %s output',
      async (output_mode) => {
        const handler = vi.fn<Handler>(async () => ({ kind: 'rejected' }));
        const s = setup(askPrivate, handler);
        const file = join(cwd, 'private', 'secret.txt');
        vi.mocked(ripGrep).mockResolvedValue([file + '\0']);
        const result = await new RipGrepTool(s.config)
          .build({ path: cwd, pattern: '.', output_mode })
          .execute(signal());
        expect(result.error).toBeDefined();
        expect(result.llmContent).not.toContain('SECRET');
        expect(handler).toHaveBeenCalledOnce();
        expect(vi.mocked(ripGrep)).toHaveBeenCalledOnce();
        expect(vi.mocked(ripGrep).mock.calls[0][0]).toContain('--files');
      },
    );
    // 【補足】Grep の実行順序を検証する: 1) --files で一覧取得（この時点では未承認）→ 2) 確認・承認 → 3) 内容検索（承認後）。
    // 内容（SECRET）を読む前に必ず承認を得ること。
    it('waits for approval before executing a Grep content query', async () => {
      let approved = false;
      const handler = vi.fn<Handler>(async () => {
        approved = true;
        return { kind: 'approved' };
      });
      const s = setup(askPrivate, handler);
      const file = join(cwd, 'private', 'secret.txt');
      vi.mocked(ripGrep).mockImplementation(async (args) => {
        if (args.includes('--files')) {
          expect(approved).toBe(false);
          return [file + '\0'];
        }
        expect(approved).toBe(true);
        return [rgMatch(file, 'SECRET')];
      });
      const result = await new RipGrepTool(s.config)
        .build({ path: cwd, pattern: '.', output_mode: 'content' })
        .execute(signal());
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('SECRET');
      expect(handler).toHaveBeenCalledOnce();
      expect(vi.mocked(ripGrep)).toHaveBeenCalledTimes(2);
    });
    // 【補足】事前のファイル一覧取得が途中で打ち切られた（onPartialResults = 部分結果）場合、一覧が不完全で
    // 保護ファイルを見落とす恐れがあるので、確認も内容検索もせずに permission_denied にする（フェイルクローズド）。
    it('does not read content when preflight file listing is incomplete', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup(askPrivate, handler);
      vi.mocked(ripGrep).mockImplementation(
        async (_args, _target, _signal, options) => {
          options?.onPartialResults?.();
          return [join(cwd, 'public.txt') + '\0'];
        },
      );
      const result = await new RipGrepTool(s.config)
        .build({ path: cwd, pattern: '.' })
        .execute(signal());
      expect(result.error?.type).toBe('permission_denied');
      expect(vi.mocked(ripGrep)).toHaveBeenCalledOnce();
      expect(handler).not.toHaveBeenCalled();
    });
    // 【補足】読み取りに関係ない管理 ask（Agent(Explore)）しかなければ、事前のファイル一覧取得（--files）をせず通常の検索を 1 回だけ行う。
    it('does not enumerate files for unrelated managed asks', async () => {
      const s = setup({ deny: [], ask: ['Agent(Explore)'] });
      vi.mocked(ripGrep).mockResolvedValue([join(cwd, 'public.txt') + '\0']);
      const result = await new RipGrepTool(s.config)
        .build({ path: cwd, pattern: '.' })
        .execute(signal());
      expect(result.error).toBeUndefined();
      expect(vi.mocked(ripGrep)).toHaveBeenCalledOnce();
      expect(vi.mocked(ripGrep).mock.calls[0][0]).not.toContain('--files');
    });
    // 【補足】deny と ask が混在する場合、deny のファイルは除外し、残りの ask 対象（public.txt）だけを確認して結果に含める。
    it('keeps denied files filtered while confirming the remaining search paths', async () => {
      const handler = vi.fn<Handler>(async () => ({ kind: 'approved' }));
      const s = setup(
        { deny: ['Read(/private/**)'], ask: ['Read(/public.txt)'] },
        handler,
      );
      const visible = join(cwd, 'public.txt');
      const hidden = join(cwd, 'private', 'secret.txt');
      vi.mocked(ripGrep).mockImplementation(async (args) =>
        args.includes('--files')
          ? [hidden + '\0' + visible + '\0']
          : [rgMatch(hidden, 'SECRET'), rgMatch(visible, 'PUBLIC')],
      );
      const result = await new RipGrepTool(s.config)
        .build({ path: cwd, pattern: '.', output_mode: 'content' })
        .execute(signal());
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('PUBLIC');
      expect(result.llmContent).not.toContain('SECRET');
      expect(handler).toHaveBeenCalledOnce();
    });
    // 【補足】事前の一覧取得と本検索で、同じ type/glob/除外（!.git）フィルタを使うことを検証する。
    // 条件がずれると、確認したファイル一覧と実際に検索されるファイルが食い違ってしまうため。
    it('uses the same type, glob and exclusion filters in Grep preflight', async () => {
      const s = setup(askPrivate, async () => ({ kind: 'approved' }));
      vi.mocked(ripGrep).mockResolvedValue([]);
      await new RipGrepTool(s.config)
        .build({ path: cwd, pattern: '.', type: 'ts', glob: '**/*.ts' })
        .execute(signal());
      const [preflight, query] = vi
        .mocked(ripGrep)
        .mock.calls.map((call) => call[0]);
      for (const args of [preflight, query]) {
        expect(args).toEqual(
          expect.arrayContaining(['--type', 'ts', '--glob', '**/*.ts', '!.git']),
        );
      }
    });
    // 【補足】確認中に入力（検索パターン）を直接書き換えられた場合、承認した内容と違うので本検索を実行せず permission_denied にする。
    it('does not execute a Grep query if approval mutates the input in place', async () => {
      const s = setup(askPrivate, async (ctx) => {
        ctx.input['pattern'] = 'changed';
        return { kind: 'approved' };
      });
      vi.mocked(ripGrep).mockResolvedValue([
        join(cwd, 'private', 'secret.txt') + '\0',
      ]);
      const result = await new RipGrepTool(s.config)
        .build({ path: cwd, pattern: 'original' })
        .execute(signal());
      expect(result.error?.type).toBe('permission_denied');
      expect(vi.mocked(ripGrep)).toHaveBeenCalledOnce();
      expect(vi.mocked(ripGrep).mock.calls[0][0]).toContain('--files');
    });
    // 【補足】管理ルールが無ければ、JIT メモリは従来どおり注入される（内容 SECRET が含まれる）。
    it('keeps unrestricted JIT memory injection working', async () => {
      const s = setup(undefined);
      const ext = {
        memoryContextManager: {
          getLoadedPaths: () => [join(cwd, 'private', 'secret.txt')],
        },
      } as unknown as Parameters<typeof getRelevantMemoriesAttachments>[1];
      const result = await getRelevantMemoriesAttachments(s.context, ext);
      expect(result).toHaveLength(1);
      expect(JSON.stringify(result)).toContain('SECRET');
    });
    // 【補足】「確認なしで読めるか」の判定（canReadFileWithoutPrompt）は、管理 deny/ask の対象ファイルで false を返し、確認も出さない。
    it.each([denyPrivate, askPrivate])('blocks the existing no-prompt Read route (%j)', async rules => {
      const handler = vi.fn<Handler>(async () => ({kind: 'approved'}));
      const s = setup(rules, handler);
      expect(await canReadFileWithoutPrompt(s.config, join(cwd, 'private', 'secret.txt'))).toBe(false);
      expect(await canReadFileWithoutPrompt(s.config, join(cwd, 'public.txt'))).toBe(true);
      expect(handler).not.toHaveBeenCalled();
    });

  });
});
