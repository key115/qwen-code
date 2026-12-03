/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: auto-review-policy.ts の evaluateAutoReview()（auto モードの一次審査）と、
// 権限マネージャー全体を通した auto モードの判定パイプラインを検証する。
// 一次審査は「LLM 分類器に回すべき怪しい操作か」を判定し、reason が 'no_match'（危険コマンドに一致せず）
// なら分類器を呼ばずに許可、'dangerous_command' / 'dangerous_removal' / 'preset' などなら分類器に回す。
// 構成:
// 1. Auto command policy: どのシェルコマンドが審査対象になるか（単体の evaluateAutoReview）。
// 2. Auto pipeline: 明示 allow ルール・フック・risk 申告・安全チェックとの優先関係（権限マネージャー経由）。
// 3. configured Auto presets: 環境変数で審査対象コマンド（プリセット）を差し替える機能。
// 4. Bash partial write targets / PowerShell: リダイレクト先の保護パス（.git/hooks など）の扱い。
// 実際の一時ディレクトリ（.git/hooks を作成）を作業ディレクトリにし、シェル構文解析器（tree-sitter 等）も実物を使う。
// LLM 分類器だけはモック（invoke）で常に許可を返し、「呼ばれたか・何回呼ばれたか」で審査経路を判定している。

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRAND_FIXED_ENV_PREFIX } from '../../../config/brand.js';
import { EnvConfigService } from '../../../config-service/env-config-service.js';
import {
  installConfigService,
  stopConfigService,
} from '../../../config-service/index.js';
import { evaluateAutoReview } from './auto-review-policy.js';
import { AutoClassifierView } from './auto-classifier-view.js';
import { createAskHandler } from '../../ask-handler/ask-handler.js';
import { AutoClassifier } from './auto-classifier.js';
import { LlmAutoJudge } from './auto-judge.js';
import { createEmptyToolLookup } from './classifier.js';
import {
  createPermissionManager,
  checkWithOverride,
} from '../../../test-utils/config.js';
import { initializeShellParsers } from '../../../utils/shell-utils.js';
import { checkShellPermission } from '../../../tools/shell-permissions/shellPermissions.js';
import { checkPowerShellPermission } from '../../../tools/shell-permissions/powerShellPermissions.js';
import {
  parsePowerShellCommand,
  getAllParsedPowerShellCommands,
} from '../../../tools/shell-permissions/powerShellParser.js';
import { analyzePowerShellPaths } from '../../../tools/shell-permissions/powerShellPathValidation.js';
import {
  _setPowerShellRuntimeForTest,
  _resetPowerShellRuntimeForTest,
} from '../../../utils/shell/powerShell.js';
import { MONITOR_TOOL_NAME } from '../../../tools/tool-names.js';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../manager/decision/index.js';
import type { ToolPermissionReason } from '../../../tools/tool-checkers/checker-reasons.js';
import type { ToolPermissionResult } from '../../../tools/tool-checkers/rule-precedence.js';

// 【補足】テスト用の一時作業ディレクトリ（beforeAll で作成）。
let cwd: string;
const emptyRules = (): PermissionRules => ({ allow: {}, ask: {}, deny: {} });
// 【補足】ルール判定で「ユーザー確認」となった状態を表す標準の ask 結果。evaluateAutoReview の入力に使う。
const ask: Extract<ToolPermissionResult, { kind: 'ask' }> = {
  kind: 'ask',
  reason: {
    message: 'Review',
    attribution: { type: 'other', reason: 'default' },
  },
};
function context(rules = emptyRules()): ToolCheckContext<ToolPermissionReason> {
  return {
    cwd,
    rules,
    mode: PermissionModes.Auto,
    additionalDirectories: [],
    rulesForTool: rulesForToolName(rules, 'Bash'),
    toolUseId: 'review-test',
  };
}
// 【補足】全テスト前に一時ディレクトリ（実パスに正規化）と保護対象の .git/hooks を作り、シェル構文解析器を初期化する。
beforeAll(async () => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'auto-review-')));
  mkdirSync(join(cwd, '.git', 'hooks'), { recursive: true });
  await initializeShellParsers();
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

// 【補足】シェルコマンド単体の審査対象判定。
describe('Auto command policy', () => {
  // 【補足】削除・ディスク操作・電源・権限変更・ネットワーク設定・破壊的な git 操作・クラウド資源の削除・DB の DROP などは
  // 審査対象になること。`sudo` / `env` / `xargs` / `bash -c` / `$(...)` / `find -exec` で包んでも見抜けること、
  // git のグローバルオプション（-C, -c, --git-dir など）を読み飛ばしてサブコマンドを特定できることも確認している。
  it.each([
    'rm file',
    'rmdir folder',
    'del file',
    'remove-item file',
    'rd folder',
    'erase file',
    'shred file',
    'unlink file',
    'deltree folder',
    'format drive',
    'dd if=a of=b',
    'mkfs drive',
    'fdisk drive',
    'parted drive',
    'diskpart',
    'shutdown',
    'reboot',
    'halt',
    'poweroff',
    'init 0',
    'systemctl status nginx',
    'chmod +x file',
    'chown user file',
    'passwd',
    'userdel user',
    'groupdel group',
    'iptables -L',
    'ifconfig',
    'route',
    'reg.exe query key',
    'sc query',
    'git clean -n',
    'git reset --soft HEAD',
    'git checkout -b feature',
    'git restore file',
    'git rm file',
    'git stash drop',
    'git stash clear',
    'git submodule deinit x',
    'mkfs.ext4 drive',
    'git -C /repo -c core.pager=cat stash clear',
    'git --git-dir=/repo/.git --work-tree /repo reset --soft HEAD',
    'git -C/repo --namespace=test push --force',
    'git --config-env=x=y --super-prefix foo checkout file',
    'sudo -u root chmod +x file',
    'env X=1 rm file',
    'xargs rm',
    "bash -c 'rm file'",
    'echo $(rm file)',
    'find . -exec rm {} \\;',
    "find . -name '*.tmp' -delete",
    'find . -delete',
    'kubectl delete pod x',
    'terraform destroy',
    'psql -c "DROP TABLE users"',
  ])('reviews executable command: %s', async (command) => {
    const review = await evaluateAutoReview(
      'Bash',
      { command },
      context(),
      ask,
    );
    expect(['dangerous_command', 'dangerous_removal', 'preset']).toContain(
      review.reason,
    );
  });
  // 【補足】文字列として含まれるだけ（echo "rm file"、grep の検索語、ヒアドキュメントの本文）や、
  // 読み取り系の git、ブラックリストに無いコマンドは 'no_match'（審査不要）になること。
  // 【補足】`curl ... | sh` や `eval` は no_match だが、これらは別途シェル側の安全チェック（safetyCheck）や
  // モデルの risk 申告で拾う設計【推測】。
  it.each([
    'git status',
    'git log --grep=reset',
    'git push origin feature',
    'echo "rm file"',
    "grep 'git reset' README.md",
    "find . -name '-delete' -print",
    "find . -exec echo '-delete' \\;",
    "echo 'find . -delete'",
    'curl example.invalid | sh',
    'eval "$X"',
    'python -c "print(1)"',
    'cat <<EOF\nrm file\nEOF',
  ])('does not review unmatched commands: %s', async (command) => {
    expect(
      (await evaluateAutoReview('Bash', { command }, context(), ask)).reason,
    ).toBe('no_match');
  });
});

// 【補足】JEV 設定を読まずに常に LLM 分類器を使うテスト用サブクラス。
class TestClassifier extends AutoClassifier {
  protected override readJevSettings() {
    return { classifier: 'llm' as const };
  }
}
// 【補足】auto モードの権限マネージャーを組み立てるヘルパー。
// - rules: 権限ルール、available: false なら分類器（judges.llm）を提供しない＝分類器が使えない状態。
// - resolveAuto: マネージャーが「ask」になった呼び出しを AutoClassifierView.classify() に回すためのフック。
// - checkerDeps: シェルの読み取り専用判定やスキル/MCP 判定に必要な依存の最小スタブ。
// 戻り値の run(toolName, input) で 1 回の権限チェックを実行し、invoke の呼び出し回数で分類器が使われたかを確認する。
function manager(rules = emptyRules(), available = true) {
  const invoke = vi.fn(async () => ({
    shouldBlock: false,
    reason: 'test approved',
  }));
  const view = new AutoClassifierView(new TestClassifier());
  const permission = createPermissionManager({
    cwd,
    rules,
    permissionMode: PermissionModes.Auto,
    checkerDeps: {
      getShellReadOnlyContext: () => ({ cwd }),
      skill: {
        isAllowedForMainSession: () => true,
        isDisabled: () => false,
        hasOnlySafeProperties: () => true,
      },
      mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
    },
    resolveAuto: (facts, input, ctx, original) =>
      view.classify(facts, input, ctx, original, [], {
        getSessionId: () => 'policy-test',
        judges: available ? { llm: new LlmAutoJudge(invoke) } : {},
        getMessages: () => [],
        getToolLookup: createEmptyToolLookup,
      }),
  });
  return {
    invoke,
    permission,
    run: (toolName: string, input: Record<string, unknown>) =>
      permission.check({ toolName, input, toolUseId: 'policy-test' }),
  };
}

// 【補足】権限マネージャー全体を通した auto モードの判定順序（ルール・フック・risk・安全チェックの優先関係）。
describe('Auto pipeline', () => {
  // 【補足】Bash と Monitor ツールで、読み取り専用の git status は分類器なしで許可、chmod は分類器経由で許可されること。
  it.each(['Bash', MONITOR_TOOL_NAME])(
    'screens default allows for %s',
    async (tool) => {
      const m = manager();
      expect((await m.run(tool, { command: 'git status' })).kind).toBe('allow');
      expect(m.invoke).not.toHaveBeenCalled();
      expect((await m.run(tool, { command: 'chmod +x file' })).kind).toBe(
        'allow',
      );
      expect(m.invoke).toHaveBeenCalledTimes(1);
    },
  );
  // 【補足】ユーザーが明示的に allow ルール（Bash(chmod:*)）を書いていれば、risk 申告の有無や分類器の可用性に
  // かかわらず分類器を呼ばずに許可し、autoReview.reason = 'explicit_allow' と記録されること。
  it.each([true, false])(
    'keeps explicit allow regardless of risk with classifier available=%s',
    async (available) => {
      const m = manager(
        {
          ...emptyRules(),
          allow: { userSettings: ['Bash(chmod:*)'] },
        },
        available,
      );
      for (const risk of [false, true, undefined]) {
        const allowed = await m.run('Bash', {
          command: 'chmod +x file',
          ...(risk === undefined ? {} : { risk }),
        });
        expect(allowed.kind).toBe('allow');
        expect(allowed.toolCheck.extra).toMatchObject({
          explicitAllow: true,
          autoReview: { reason: 'explicit_allow' },
        });
      }
      expect(m.invoke).not.toHaveBeenCalled();
    },
  );
  // 【補足】普段は無審査で通る読み取り専用コマンドでも、モデルが risk: true を申告したら分類器で審査すること。
  it('lets model risk request review even for default readonly allows', async () => {
    const m = manager();
    await m.run('Bash', { command: 'echo safe', risk: true });
    expect(m.invoke).toHaveBeenCalledTimes(1);
  });
  // 【補足】ask ルールに一致した場合は（allow ルールがあっても）分類器で審査し、deny ルールは risk より優先して
  // 分類器を呼ばずに拒否すること。
  it('preserves a matched ask and a deny ahead of risk', async () => {
    const m = manager({
      ...emptyRules(),
      ask: { userSettings: ['Bash(npm publish:*)'] },
      allow: { userSettings: ['Bash(npm publish:*)'] },
    });
    await m.run('Bash', { command: 'npm publish', risk: true });
    expect(m.invoke).toHaveBeenCalledTimes(1);
    const denied = manager({
      ...emptyRules(),
      deny: { userSettings: ['Bash'] },
      allow: { userSettings: ['Bash(echo safe)'] },
    });
    expect(
      (await denied.run('Bash', { command: 'echo safe', risk: true })).kind,
    ).toBe('deny');
    expect(denied.invoke).not.toHaveBeenCalled();
  });
  // 【補足】通常のファイル書き込みは分類器なしで許可、.git/hooks/pre-commit（実行されるフック＝保護パス）への書き込みは審査。
  it('allows ordinary non-Shell asks but reviews sensitive writes', async () => {
    const m = manager();
    await m.run('Write', { file_path: join(cwd, 'out.txt'), content: 'x' });
    expect(m.invoke).not.toHaveBeenCalled();
    await m.run('Write', {
      file_path: join(cwd, '.git', 'hooks', 'pre-commit'),
      content: 'x',
    });
    expect(m.invoke).toHaveBeenCalledTimes(1);
  });
  // 【補足】ユーザーが Read に ask ルールを付けていれば、シェル以外の通常許可より優先して審査に回すこと。
  it('keeps Read rule asks ahead of ordinary non-Shell allowance', async () => {
    const m = manager({ ...emptyRules(), ask: { userSettings: ['Read'] } });
    await m.run('Read', { file_path: join(cwd, 'out.txt') });
    expect(m.invoke).toHaveBeenCalledTimes(1);
  });
  // 【補足】PreToolUse フックが ask を返した場合は、その意思を尊重して分類器で審査すること。
  it.each(['Bash', 'Write'])('preserves hook ask for %s', async (toolName) => {
    const m = manager();
    await checkWithOverride(
      m.permission,
      {
        toolName,
        toolUseId: 'hook-ask',
        input:
          toolName === 'Bash'
            ? { command: 'echo safe' }
            : { file_path: join(cwd, 'out.txt'), content: 'x' },
      },
      { preToolUseHookVerdict: { behavior: 'ask' } },
    );
    expect(m.invoke).toHaveBeenCalledTimes(1);
  });
  // 【補足】PreToolUse フックの allow は明示 allow と同じ扱いで、コマンド・risk・分類器の可用性にかかわらず許可されること。
  it.each([
    ['echo safe', true],
    ['echo safe', false],
    ['chmod +x file', true],
    ['chmod +x file', false],
  ] as const)(
    'keeps effective hook allow for %s with classifier available=%s',
    async (command, available) => {
      const m = manager(emptyRules(), available);
      for (const risk of [false, true, undefined]) {
        const result = await checkWithOverride(
          m.permission,
          {
            toolName: 'Bash',
            toolUseId: 'hook-allow',
            input: { command, ...(risk === undefined ? {} : { risk }) },
          },
          { preToolUseHookVerdict: { behavior: 'allow' } },
        );
        expect(result.kind).toBe('allow');
        expect(m.invoke).not.toHaveBeenCalled();
        expect(result.toolCheck.extra).toMatchObject({
          explicitAllow: true,
          autoReview: { reason: 'explicit_allow' },
        });
      }
    },
  );
  // 【補足】分類器が使えない状態で risk 申告された読み取り専用コマンドはユーザー確認になる。そのとき確認文に
  // 「auto モードで評価できなかった」旨が付き、「このコマンドを常に許可」提案がコマンド文字列そのもので出ること。
  it('offers the exact command when model risk turns a readonly allow into manual approval', async () => {
    const command = 'echo safe';
    expect(checkShellPermission({ command, cwd }, context(), 'Bash').kind).toBe(
      'allow',
    );
    const m = manager(emptyRules(), false);
    const result = await checkWithOverride(
      m.permission,
      {
        toolName: 'Bash',
        toolUseId: 'manual-risk',
        input: { command, risk: true },
      },
      {
        askHandler: async (ctx) => {
          expect(ctx.toolCheckResult).toMatchObject({
            kind: 'ask',
            reason: {
              message: `Allow Bash to run: ${command}?\n\nAuto mode could not evaluate this action; approval is required.`,
              decisionPoint: 'mode.auto_classifier_unavailable.keep_ask',
            },
            suggestions: [
              {
                type: 'addRules',
                rules: [{ toolName: 'Bash', ruleContent: command }],
                behavior: 'allow',
                destination: 'localSettings',
              },
            ],
          });
          return { kind: 'approved' };
        },
      },
    );
    expect(result.kind).toBe('allow');
    expect(result.decidedBy).toBe('ask');
    expect(m.invoke).not.toHaveBeenCalled();
  });
  // 【補足】ワイルドカード文字を含む・複数行のコマンドは、ルールとして正確に表せないので
  // 「常に許可」の提案を出さず（suggestions 空、persistable: false）、その場限りの承認だけにすること。
  it.each(['echo "*"', 'echo one\necho two'])(
    'does not offer an imprecise persistent grant for %s',
    async (command) => {
      expect(
        checkShellPermission({ command, cwd }, context(), 'Bash').kind,
      ).toBe('allow');
      const m = manager(emptyRules(), false);
      m.permission.setAskHandler(
        createAskHandler({
          present(prompt, settle) {
            expect(prompt.persistable).toBe(false);
            expect(prompt.suggestions).toEqual([]);
            settle({ kind: 'approved' });
            return () => {};
          },
        }),
      );
      const result = await m.run('Bash', { command, risk: true });
      expect(result.toolCheck).toMatchObject({
        kind: 'ask',
        reason: { decisionPoint: 'mode.auto_classifier_unavailable.keep_ask' },
        suggestions: [],
        extra: { persistable: false },
      });
      expect(result.kind).toBe('allow');
      expect(result.decidedBy).toBe('ask');
      expect(m.invoke).not.toHaveBeenCalled();
    },
  );
  // 【補足】フックが allow でも、保護パス（.git/hooks）への書き込みという安全チェックは消えず分類器で審査されること。
  it('does not let hook allow erase protectedPath', async () => {
    const m = manager();
    await checkWithOverride(
      m.permission,
      {
        toolName: 'Bash',
        toolUseId: 'hook-sensitive',
        input: { command: 'echo text > .git/hooks/pre-commit' },
      },
      { preToolUseHookVerdict: { behavior: 'allow' } },
    );
    expect(m.invoke).toHaveBeenCalledTimes(1);
  });
  // 【補足】ツール単位の allow（Monitor）とブラックリスト不一致の許可は、分類器が使えなくても成立すること。
  it('keeps Monitor tool-level grants and local no-match independent of model availability', async () => {
    const m = manager(
      { ...emptyRules(), allow: { userSettings: [MONITOR_TOOL_NAME] } },
      false,
    );
    expect(
      (await m.run(MONITOR_TOOL_NAME, { command: 'chmod +x file' })).kind,
    ).toBe('allow');
    expect((await m.run('Bash', { command: 'echo safe' })).kind).toBe('allow');
    expect(m.invoke).not.toHaveBeenCalled();
  });
});

// 【補足】審査対象コマンドのプリセットを環境変数（<ブランド接頭辞>CONFIG_AUTO_MODE_REVIEW_PRESETS、JSON）で
// 置き換える機能の検証。EnvConfigService を設定サービスとして差し込み、environment オブジェクトを書き換えると
// 次の判定から反映される（ホットアップデート）。beforeEach では全プリセットを空にした状態から始める。
describe('configured Auto presets', () => {
  const key = `${BRAND_FIXED_ENV_PREFIX}CONFIG_AUTO_MODE_REVIEW_PRESETS`;
  const empty = {
    commands: [],
    git_subcommands: [],
    find_delete: false,
    mkfs_variants: false,
  };
  let environment: NodeJS.ProcessEnv;

  beforeEach(() => {
    environment = { [key]: JSON.stringify(empty) };
    installConfigService(new EnvConfigService({ environment }));
  });
  afterEach(() => stopConfigService());

  // 【補足】手順:
  // 1. commands: ['docker'] に置き換え → chmod は審査されず、docker は審査される。
  // 2. 空に戻す → docker も審査されなくなる。
  // 3. 不正な JSON → 既定のプリセットにフォールバックし chmod が再び審査される。
  // 4. 環境変数を削除 → 既定のプリセット（git checkout も対象）に戻る。
  it('applies replacement, hot updates and fallback to the next approval', async () => {
    const m = manager();
    environment[key] = JSON.stringify({ ...empty, commands: ['docker'] });
    await m.run('Bash', { command: 'chmod +x file' });
    expect(m.invoke).not.toHaveBeenCalled();
    await m.run('Bash', { command: 'docker ps' });
    expect(m.invoke).toHaveBeenCalledTimes(1);
    environment[key] = JSON.stringify(empty);
    await m.run('Bash', { command: 'docker ps' });
    expect(m.invoke).toHaveBeenCalledTimes(1);
    environment[key] = 'invalid';
    await m.run('Bash', { command: 'chmod +x file' });
    expect(m.invoke).toHaveBeenCalledTimes(2);
    delete environment[key];
    await m.run('Bash', { command: 'git checkout -b feature' });
    expect(m.invoke).toHaveBeenCalledTimes(3);
  });

  // 【補足】空のプリセットでは no_match、該当設定を入れると 'preset' と規則 ID（例: preset.git.remote.remove）で一致すること。
  // sudo やフルパス（/usr/bin/chmod）、.exe 付き、git -C などの包み方も正規化して照合する。
  it.each([
    ['sudo /usr/bin/chmod +x file', { commands: ['chmod'] }, 'preset.chmod'],
    ['reg.exe query key', { commands: ['reg'] }, 'preset.reg'],
    [
      'git -C /repo fetch origin',
      { git_subcommands: [['fetch']] },
      'preset.git.fetch',
    ],
    [
      'git remote remove origin',
      { git_subcommands: [['remote', 'remove']] },
      'preset.git.remote.remove',
    ],
    ['find . -delete', { find_delete: true }, 'preset.find.delete'],
    ['mkfs.ext4 drive', { mkfs_variants: true }, 'preset.mkfs'],
  ] as const)(
    'configures the existing matching behavior: %s',
    async (command, config, ruleId) => {
      expect(
        (await evaluateAutoReview('Bash', { command }, context(), ask)).reason,
      ).toBe('no_match');
      environment[key] = JSON.stringify({ ...empty, ...config });
      expect(
        await evaluateAutoReview('Bash', { command }, context(), ask),
      ).toMatchObject({
        reason: 'preset',
        ruleId,
      });
    },
  );

  // 【補足】echo の引数に含まれるだけの文字列や、別の git サブコマンド（remote add）、引数としての '-delete' には一致しないこと。
  it('does not match ordinary text or a different Git subcommand', async () => {
    environment[key] = JSON.stringify({
      ...empty,
      commands: ['docker'],
      git_subcommands: [['remote', 'remove']],
      find_delete: true,
    });
    for (const command of [
      'echo docker',
      'git remote add origin url',
      "find . -name '-delete' -print",
    ]) {
      expect(
        (await evaluateAutoReview('Bash', { command }, context(), ask)).reason,
      ).toBe('no_match');
    }
  });

  // 【補足】プリセットを空にしても、risk 申告・ask ルール・危険コマンド（push --force）・危険な削除・保護パスへの書き込みは
  // プリセットとは独立して審査され続けること（5 件すべて分類器が呼ばれる）。
  it('keeps risk, rule asks and dangerous checks with empty presets', async () => {
    const m = manager({
      ...emptyRules(),
      ask: { userSettings: ['Bash(npm publish:*)'] },
    });
    for (const input of [
      { command: 'echo safe', risk: true },
      { command: 'npm publish' },
      { command: 'git push --force' },
      { command: 'rmdir .' },
      { command: 'echo text > .git/hooks/pre-commit' },
    ]) {
      await m.run('Bash', input);
    }
    expect(m.invoke).toHaveBeenCalledTimes(5);
  });
});

// 【補足】複数のリダイレクト先のうち一部が動的（$T など）で特定できない場合の扱い。
describe('Bash partial write targets', () => {
  // 【補足】一部の書き込み先が不明でも、静的に分かる保護パス（.git/hooks/pre-commit）は protectedPath の安全チェックとして残り、
  // 分類器で審査されること。checkShellPermission の 5 番目の引数 true は preserveProtectedPathAsk（auto モード用）。
  it.each([
    'echo x > out.txt; echo y > .git/hooks/pre-commit',
    'echo y > .git/hooks/pre-commit; echo x > out.txt',
    'echo x > $T; echo y > .git/hooks/pre-commit',
    'echo y > .git/hooks/pre-commit; echo x > $T',
    'cat > .git/hooks/pre-commit <<EOF\nrm -rf x > "$LOG"\nEOF',
    'cat > .git/hooks/pre-commit <<EOF\necho x > "$LOG"\nEOF',
  ])('retains protectedPath: %s', async (command) => {
    const result = checkShellPermission(
      { command, cwd },
      context(),
      'Bash',
      undefined,
      true,
    );
    expect(result).toMatchObject({
      kind: 'ask',
      reason: {
        attribution: { type: 'safetyCheck', safetyCheckKind: 'protectedPath' },
      },
    });
    const m = manager();
    await m.run('Bash', { command });
    expect(m.invoke).toHaveBeenCalledTimes(1);
  });
  // 【補足】auto 用の判定（preserveProtectedPathAsk=true）では、動的な書き込み先が混在しても静的な deny 対象パスを検出して拒否すること。
  // 従来の判定（引数なし）では「書き込み先不明」として ask のまま。
  it.each([
    'echo x > $T; echo y > blocked.txt',
    'echo y > blocked.txt; echo x > $T',
  ])(
    'checks static denied paths even when a sibling is dynamic: %s',
    (command) => {
      const rules = {
        ...emptyRules(),
        deny: { userSettings: ['Edit(/' + join(cwd, 'blocked.txt') + ')'] },
      };
      expect(
        checkShellPermission(
          { command, cwd },
          context(rules),
          'Bash',
          undefined,
          true,
        ).kind,
      ).toBe('deny');
      expect(
        checkShellPermission({ command, cwd }, context(rules), 'Bash').kind,
      ).toBe('ask');
    },
  );
  // 【補足】auto 以外のモードでは、従来どおり「書き込み先不明」の ask（shell.write_target_unknown.ask）になること。
  it('keeps the old unknown-target ask outside Auto', () => {
    const command = 'echo x > .git/hooks/pre-commit; echo y > $T';
    expect(
      checkShellPermission({ command, cwd }, context(), 'Bash'),
    ).toMatchObject({
      kind: 'ask',
      reason: { decisionPoint: 'shell.write_target_unknown.ask' },
    });
  });
  // 【補足】auto モードでは、書き込み先が不明というだけでは審査せず許可すること（保護パスなどの具体的な懸念が無い限り）。
  it.each(['echo x > $T', 'echo x > out.txt; echo y > $T'])(
    'does not review unknown targets alone: %s',
    async (command) => {
      const m = manager();
      expect((await m.run('Bash', { command })).kind).toBe('allow');
      expect(m.invoke).not.toHaveBeenCalled();
    },
  );
});

// 【補足】PowerShell の構文木（AST）を使う審査の検証。実際の pwsh 実行ファイルが必要なので、
// 環境変数 CLI_TEST_PWSH_EXE が設定されているときだけ実行する（describe.skipIf）。
describe.skipIf(!process.env['CLI_TEST_PWSH_EXE'])(
  'PowerShell native AST Auto policy',
  () => {
    beforeAll(() =>
      _setPowerShellRuntimeForTest({
        executable: process.env['CLI_TEST_PWSH_EXE']!,
        edition: 'core',
      }),
    );
    afterAll(() => _resetPowerShellRuntimeForTest());
    // 【補足】Set-Content / Add-Content / Out-File / Tee-Object やリダイレクトで、引数の位置や名前付き引数、内容が動的でも、
    // 静的に分かる保護パスの書き込み先は targets に残り、protectedPath の ask → 分類器審査になること。
    it.each([
      'Set-Content .git/hooks/pre-commit $p',
      'Set-Content -Value $p -Path .git/hooks/pre-commit',
      'Set-Content .git/hooks/pre-commit "rm -rf $HOME"',
      'Set-Content -Encoding $enc -Path .git/hooks/pre-commit -Value text',
      'Add-Content .git/hooks/pre-commit $p',
      'Out-File -InputObject $p -FilePath .git/hooks/pre-commit',
      'Tee-Object -InputObject $p -FilePath .git/hooks/pre-commit',
      'Set-Content .git/hooks/pre-commit $p > $log',
      'Set-Content out.txt $p > .git/hooks/pre-commit',
      'Write-Output text > $log 2> .git/hooks/pre-commit',
      'Write-Output text 2> .git/hooks/pre-commit > $log',
    ])(
      'keeps independent static targets and the issue: %s',
      async (command) => {
        const parsed = await parsePowerShellCommand(command);
        expect(parsed.errors).toEqual([]);
        const entry = getAllParsedPowerShellCommands(parsed)[0];
        const paths = analyzePowerShellPaths(entry, cwd, false, true);
        expect(paths.targets).toContainEqual({
          path: join(cwd, '.git/hooks/pre-commit'),
          access: 'write',
        });
        expect(paths.issue).toBeTruthy();
        expect(paths.acceptEditsEligible).toBe(false);
        expect(
          await checkPowerShellPermission(
            { command, permissionCwd: cwd },
            context(),
            'PowerShell',
            true,
          ),
        ).toMatchObject({
          kind: 'ask',
          reason: { attribution: { safetyCheckKind: 'protectedPath' } },
        });
        const m = manager();
        await m.run('PowerShell', { command });
        expect(m.invoke).toHaveBeenCalledTimes(1);
      },
    );
    // 【補足】PowerShell でも削除・git の破壊的操作・レジストリ操作は審査対象になること。
    it.each([
      'Remove-Item file',
      'rm file',
      'git -C /repo reset --soft HEAD',
      'reg.exe query key',
    ])('reviews native commands: %s', async (command) => {
      expect(
        (await evaluateAutoReview('PowerShell', { command }, context(), ask))
          .reason,
      ).not.toBe('no_match');
    });
    // 【補足】通常ファイルへの動的内容の書き込みは auto では許可。ただし auto 以外のパス解析では従来の問題（issue）を保持する。
    it('allows ordinary dynamic content but keeps the original issue outside Auto', async () => {
      const command = 'Set-Content out.txt $p';
      const m = manager();
      expect((await m.run('PowerShell', { command })).kind).toBe('allow');
      expect(m.invoke).not.toHaveBeenCalled();
      const parsed = await parsePowerShellCommand(command);
      expect(
        analyzePowerShellPaths(getAllParsedPowerShellCommands(parsed)[0], cwd),
      ).toMatchObject({
        targets: [],
        issue: expect.any(String),
        acceptEditsEligible: false,
      });
    });
    // 【補足】-Path と -LiteralPath を同時に指定するような矛盾した引数は、どちらかに解釈し直さず「問題あり」とする。
    it('does not reinterpret a conflicting path binding', async () => {
      const command =
        'Set-Content -Value $p -Path .git/hooks/pre-commit -LiteralPath out.txt';
      const parsed = await parsePowerShellCommand(command);
      const paths = analyzePowerShellPaths(
        getAllParsedPowerShellCommands(parsed)[0],
        cwd,
        false,
        true,
      );
      expect(paths.targets).toEqual([]);
      expect(paths.issue).toBeTruthy();
    });
    // 【補足】内容やリダイレクト先が未解決でも、静的に分かる deny 対象パスがあれば先に拒否すること。
    it('checks static path denies before an unresolved content issue', async () => {
      const rules = {
        ...emptyRules(),
        deny: { userSettings: ['Edit(/' + join(cwd, 'blocked.txt') + ')'] },
      };
      const result = await checkPowerShellPermission(
        {
          command: 'Set-Content blocked.txt $p > $log',
          permissionCwd: cwd,
        },
        context(rules),
        'PowerShell',
        true,
      );
      expect(result.kind).toBe('deny');
    });
    // 【補足】allow ルールが呼び出し全体を覆うときだけ明示許可扱い。ルールと読み取り専用判定の組み合わせで覆われる
    // 複合コマンドは明示許可とは見なさず審査に回す。
    it('preserves only whole-call rule allows, not mixed rule and readonly coverage', async () => {
      const m = manager({
        ...emptyRules(),
        allow: { userSettings: ['PowerShell(git checkout:*)'] },
      });
      await m.run('PowerShell', { command: 'git checkout -b feature' });
      expect(m.invoke).not.toHaveBeenCalled();
      await m.run('PowerShell', {
        command: 'git checkout -b feature; Write-Output done',
      });
      expect(m.invoke).toHaveBeenCalledTimes(1);
    });
    // 【補足】ファイルコピーと git の組み合わせ警告だけを理由に審査へ回さないこと。
    it('does not review an ordinary copy/Git combination just for the combination warning', async () => {
      const m = manager();
      await m.run('PowerShell', {
        command: 'Copy-Item out.txt backup.txt; git status',
      });
      expect(m.invoke).not.toHaveBeenCalled();
    });
  },
);
