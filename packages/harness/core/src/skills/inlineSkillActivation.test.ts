/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { SkillDefinition } from '@qwen-code/resource';
import type { Message } from '../protocol/transcript/message.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { createSkillAttachmentIfNeeded } from '../attachments/generators/compact-generators.js';
import {
  buildSkillPromptContent,
  activateInlineSkill,
  type InlineSkillActivationOptions,
} from './inlineSkillActivation.js';

// 【補足】このファイルの役割: inlineSkillActivation.ts の単体テスト。
// activateInlineSkill() は、スキル（skill）を「インライン」で起動する共通処理で、次の 3 経路から呼ばれる:
//   - ユーザーのスラッシュコマンド（packages/harness/cli/src/services/SkillCommandLoader.ts）
//   - モデルの Skill ツール呼び出し（tools/activate-skill.ts）
//   - 構造化されたユーザー選択（selectedSkillActivation.ts）
// 起動時には SKILL.md 本文の展開（引数 $ARGUMENTS の置換、埋め込みシェルコマンドの実行）、
// 利用回数の記録、frontmatter で宣言されたフックの登録、本文キャッシュの更新を行い、
// モデルに渡すプロンプト内容を返す。
// 本テストの中心は「本文の重複排除（dedup）」: 同じ本文が会話履歴にまだ残っていれば
// 全文を再送せず「instructions unchanged（前と同じ）」という短い案内に置き換え、トークンを節約する。
// Config / SkillManager は必要なメソッドだけを持つ偽オブジェクトを `as unknown as Config` で渡している。

// 【補足】テスト用の SkillDefinition を作るヘルパー。Partial<T> は「T の全プロパティを省略可能にした型」で、
// 上書きしたい項目だけ渡せる（Java のビルダーで一部だけ設定するのに近い）。
function makeSkill(overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    name: 'debug',
    description: 'd',
    location: '/home/someone/.qwen/skills/debug/SKILL.md',
    skillRoot: '/home/someone/.qwen/skills/debug',
    body: 'body',
    ...overrides,
  } as SkillDefinition;
}

// 【補足】buildSkillPromptContent(): モデルに見せるスキル本文の先頭に「スキルの基準ディレクトリ」を付けるか。
describe('buildSkillPromptContent', () => {
  // 【補足】ファイルから読んだスキルは "Base directory for this skill: <skillRoot>" を先頭に付ける。
  // モデルがスキル内の相対パス（補助スクリプトなど）を解決できるようにするため。
  it('prefixes filesystem-backed instructions with their resource root', () => {
    const skill = makeSkill();

    expect(buildSkillPromptContent(skill, 'body')).toBe(
      'Base directory for this skill: /home/someone/.qwen/skills/debug\n\nbody',
    );
  });

  // 【補足】組み込み（built-in）スキルはプログラムで生成され実ディレクトリが無いので、本文だけを返す。
  it('does not expose a synthetic resource root for built-in skills', () => {
    const skill = makeSkill({ isBuiltin: true });

    expect(buildSkillPromptContent(skill, 'generated body')).toBe(
      'generated body',
    );
  });
});

describe('activateInlineSkill', () => {
  // 【補足】設定で無効化された（disabled）スキルは、モデル経由（options なし）でも
  // スラッシュコマンド経由（isSlashCommand: true）でも起動を拒否し、
  // エラー文は "not found" ではなく "is unavailable" になることを検証する。
  // 存在しないのか、存在するが使えないのかをユーザー/モデルが区別できるようにするため。
  it('rejects a skill turned off in settings on both caller paths', async () => {
    const activateSkill = vi.fn();
    const disabledSkill = makeSkill({ name: 'simplify', disabled: true });
    const config = {
      getSkillManager: () => ({
        getSkill: () => disabledSkill,
        getDisplayableSkills: () => [],
        getModelVisibleSkills: () => [],
        activateSkill,
      }),
    } as unknown as Config;

    for (const options of [undefined, { isSlashCommand: true }]) {
      const outcome = await activateInlineSkill(
        config,
        'simplify',
        undefined,
        options,
      );

      expect(outcome.ok).toBe(false);
      const message = outcome.ok === false ? outcome.error.errorMessage : '';
      expect(message).toContain('Skill "simplify" is unavailable.');
      expect(message).not.toContain('not found');
    }
    expect(activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】本文の展開（getBody）が例外を投げた場合、利用回数の記録・フックの解除/登録・
  // 起動済み状態の更新のいずれも行われないことを検証する。
  // 実装は「本文展開が成功してから状態を変える」順序になっており、失敗時に中途半端な状態が残らない。
  it('does not mutate activation state when Skill body expansion fails', async () => {
    const recordUsage = vi.fn(async () => {});
    const activateSkill = vi.fn();
    const clearSessionHooks = vi.fn();
    const registerSessionHook = vi.fn();
    const failingSkill = makeSkill({
      getBody: vi.fn(async () => {
        throw new Error('body expansion failed');
      }),
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'check' }],
          },
        ],
      },
    });
    const config = {
      getSkillManager: () => ({
        getSkill: () => failingSkill,
        getDisplayableSkills: () => [failingSkill],
        getModelVisibleSkills: () => [failingSkill],
        activateSkill,
        recordUsage,
      }),
      getToolRegistry: () => ({ getFunctionDeclarations: () => [] }),
      getModel: () => 'test-model',
      isWorkflowsEnabled: () => true,
      getHookSystem: () => ({ clearSessionHooks, registerSessionHook }),
    } as unknown as Config;

    await expect(
      activateInlineSkill(config, 'debug'),
    ).rejects.toThrow('body expansion failed');

    expect(recordUsage).not.toHaveBeenCalled();
    expect(clearSessionHooks).not.toHaveBeenCalled();
    expect(registerSessionHook).not.toHaveBeenCalled();
    expect(activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】frontmatter に PreToolUse フック（ツール実行前に走るコマンド）を持つスキルを 2 回起動しても、
  // 登録済みフックが 2 重にならず 1 件のままであることを検証する。
  // 起動ごとに 'skill:<名前>' 単位で clearSessionHooks してから登録し直すため、呼び出しは 2 回、登録は 1 件になる。
  // 2 回目は 1 回目の本文が履歴（messages）にあるので 'instructions unchanged' になることも併せて確認している。
  it('replaces frontmatter hooks when the same Skill is activated again', async () => {
    const messages: Message[] = [];
    let renderedBody: string | undefined;
    const registered = new Map<string, unknown[]>();
    const hookSystem = {
      clearSessionHooks: vi.fn((agentId: string) => {
        registered.delete(agentId);
      }),
      registerSessionHook: vi.fn(
        (agentId: string, hook: unknown) => {
          const hooks = registered.get(agentId) ?? [];
          hooks.push(hook);
          registered.set(agentId, hooks);
        },
      ),
    };
    const hookedSkill = makeSkill({
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'check' }],
          },
        ],
      },
    });
    const config = {
      getSkillManager: () => ({
        getSkill: () => hookedSkill,
        getDisplayableSkills: () => [hookedSkill],
        getModelVisibleSkills: () => [hookedSkill],
        getRenderedBody: () => renderedBody,
        activateSkill: (_name: string, body: string) => {
          renderedBody = body;
        },
        recordUsage: vi.fn(async () => {}),
      }),
      getConversationMessages: () => messages,
      isWorkflowsEnabled: () => false,
      isSkillShellExecutionDisabled: () => false,
      getSessionId: () => 'session-1',
      getHookSystem: () => hookSystem,
    } as unknown as Config;

    const first = await activateInlineSkill(config, 'debug');
    if (!first.ok) throw new Error(first.error.errorMessage);
    messages.push(createUserMessage(first.result.skillBodyContent, { isMeta: true }));
    const repeated = await activateInlineSkill(config, 'debug');
    expect(repeated.ok && repeated.result.skillBodyContent).toContain('instructions unchanged');

    expect(hookSystem.clearSessionHooks).toHaveBeenCalledTimes(2);
    expect(registered.get('skill:debug')).toHaveLength(1);
  });
});

// 【補足】同じスキルを繰り返し起動したときの重複排除（dedup）の条件を細かく検証するグループ。
// 省略（elide）されるのは「前回この agent に描画した本文と今回の本文が完全一致」かつ
// 「その本文が会話履歴に完全な形で残っている」場合だけ。どちらかが崩れたら全文を再注入する。
describe('inline Skill re-invocation', () => {
  // 【補足】共通のテスト環境を組み立てるヘルパー。
  //   - messages: 会話履歴（テスト側で createUserMessage を push して「本文がモデルに届いた」状態を作る）
  //   - renderedBodies: agentId ごとの「前回描画した本文」キャッシュ（SkillManager.getRenderedBody の代わり）
  //   - invoke(): activateInlineSkill を呼び、失敗なら例外にして成功結果だけ返す
  function setup(skill = makeSkill()) {
    const messages: Message[] = [];
    const renderedBodies = new Map<string, string>();
    const activateSkill = vi.fn(
      (_name: string, body: string, agentId: string) => {
        renderedBodies.set(agentId, body);
      },
    );
    const recordUsage = vi.fn(async () => {});
    const config = {
      getSkillManager: () => ({
        getSkill: () => skill,
        getRenderedBody: (_name: string, agentId: string) =>
          renderedBodies.get(agentId),
        activateSkill,
        recordUsage,
      }),
      getConversationMessages: () => messages,
      isWorkflowsEnabled: () => false,
      isSkillShellExecutionDisabled: () => false,
      getSessionId: () => 'session-1',
      getToolRegistry: () => ({ getFunctionDeclarations: () => [] }),
      getModel: () => 'test-model',
    } as unknown as Config;
    const invoke = async (
      args?: string,
      options?: InlineSkillActivationOptions,
    ) => {
      const outcome = await activateInlineSkill(config, skill.name, args, options);
      if (!outcome.ok) throw new Error(outcome.error.errorMessage);
      return outcome.result;
    };
    return { skill, messages, activateSkill, recordUsage, invoke };
  }

  // 【補足】テレメトリ（dedupTelemetry）の節約文字数が「全文の長さ − 置換後の案内文の長さ」と一致することを検証する。
  // 長さは Array.from() で数える（絵文字などのサロゲートペアを 1 文字と数えるため。String.length は UTF-16 単位）。
  // 案内文には引数（Arguments: ...）も含まれ、その分も差し引いて計算されていることを確認する。
  it('reports the actual net saving including reminder arguments and Unicode', async () => {
    const { messages, invoke } = setup(
      makeSkill({ body: 'Instructions 🚀 '.repeat(40) }),
    );
    const first = await invoke('new invocation arguments');
    expect(first.dedupTelemetry).toEqual({
      skill_body_dedup_hit: false,
      skill_body_dedup_saved_chars: 0,
    });
    messages.push(createUserMessage(first.skillBodyContent, { isMeta: true }));
    const repeated = await invoke('new invocation arguments');
    expect(repeated.skillBodyContent).toContain('Arguments: new invocation arguments');
    expect(repeated.dedupTelemetry).toEqual({
      skill_body_dedup_hit: true,
      skill_body_dedup_saved_chars:
        Array.from(first.skillBodyContent).length -
        Array.from(repeated.skillBodyContent).length,
    });
  });

  // 【補足】スラッシュコマンド経由/モデル経由の両方で、本文が変わっていなければ案内文に置き換えつつ、
  // 起動処理そのもの（recordUsage、activateSkill へのキャッシュ更新）は毎回行うことを検証する。
  // activateSkill には案内文ではなく全文を渡す（圧縮後の復元で全文が必要になるため）。
  it.each([false, true])(
    'elides an unchanged body while preserving activation and full recovery content (slash=%s)',
    async (isSlashCommand) => {
      const { messages, activateSkill, recordUsage, invoke } = setup();
      const options = { isSlashCommand };
      const first = await invoke(undefined, options);
      messages.push(createUserMessage(first.skillBodyContent, { isMeta: true }));

      const repeated = await invoke(undefined, options);
      expect(repeated.skillBodyContent).toContain('instructions unchanged');
      expect(repeated.skillBodyContent).not.toContain(first.skillBodyContent);
      expect(repeated.userMessageContent).toBe(
        `${repeated.metadataContent}\n\n${repeated.skillBodyContent}`,
      );
      expect(repeated.isMeta).toBe(true);
      expect(repeated.returnDisplay).toBe(first.returnDisplay);
      expect(repeated.llmContent).toBe(first.llmContent);
      expect(recordUsage).toHaveBeenCalledTimes(2);
      expect(activateSkill).toHaveBeenNthCalledWith(2, 'debug', first.skillBodyContent, 'main');
    },
  );

  // 【補足】履歴上の本文が文字列ではなくテキストブロック配列（[{ type: 'text', text }]）で保存されていても、
  // 同じ本文として認識されることを検証する（skillBodyInHistory.ts の findSkillBodyInHistory）。
  it('recognizes instructions stored as text blocks', async () => {
    const { messages, invoke } = setup();
    const first = await invoke();
    messages.push(createUserMessage(
      [{ type: 'text', text: first.skillBodyContent }],
      { isMeta: true },
    ));

    expect((await invoke()).skillBodyContent).toContain('instructions unchanged');
  });

  // 【補足】手順:
  //   1. 1 回目の結果を履歴に入れずに再起動 → 履歴に全文が無いので全文を再送する。
  //   2. 全文を履歴に入れて再起動 → 案内文（repeated）になる。案内文も履歴に入れて再起動 → 同じ案内文。
  //   3. 全文のメッセージだけを削除（圧縮や巻き戻しを模擬）→ 案内文だけ残っていても全文を再送する。
  // 「起動済みであること」や「案内文が残っていること」は省略の根拠にならず、全文の存在が必須であることを担保する。
  it('requires the complete body even if the Skill was activated or a reminder remains', async () => {
    const { messages, invoke } = setup();
    const first = await invoke();
    expect((await invoke()).skillBodyContent).toBe(first.skillBodyContent);
    messages.push(createUserMessage(first.skillBodyContent, { isMeta: true }));
    const repeated = await invoke();
    messages.push(createUserMessage(repeated.skillBodyContent, { isMeta: true }));
    expect((await invoke()).skillBodyContent).toBe(repeated.skillBodyContent);

    // Simulate compaction or rewind discarding the full copy but retaining a reminder.
    // 圧縮（compaction）や巻き戻し（rewind）で全文が消え、案内文だけが残った状況を模擬する。
    messages.shift();
    expect((await invoke()).skillBodyContent).toBe(first.skillBodyContent);
  });

  // 【補足】本文・基準ディレクトリ・引数のいずれかが変われば、描画結果が変わるため全文を注入し直すことを検証する。
  // `as const` は配列要素をリテラル型（'body' | 'skillRoot' | 'arguments'）として扱わせる指定。
  it.each(['body', 'skillRoot', 'arguments'] as const)(
    'injects full instructions after %s changes',
    async (changed) => {
      const { skill, messages, invoke } = setup(makeSkill({ body: 'Review $ARGUMENTS' }));
      const first = await invoke('before');
      messages.push(createUserMessage(first.skillBodyContent, { isMeta: true }));
      if (changed === 'body') skill.body += '\n';
      if (changed === 'skillRoot') skill.skillRoot = '/different/resource/root';

      const next = await invoke(changed === 'arguments' ? 'after' : 'before');
      expect(next.skillBodyContent).not.toBe(first.skillBodyContent);
      expect(next.skillBodyContent).toContain('Base directory for this skill:');
      expect(next.skillBodyContent).not.toContain('instructions unchanged');
    },
  );

  // 【補足】getBody（動的に本文を生成するスキル）は毎回実行し直し、生成結果が同じなら案内文にして
  // 新しい引数（Arguments: after）だけを伝えることを検証する。生成結果が変われば全文を注入し、キャッシュも更新する。
  it('reruns dynamic expansion and carries new arguments when its output stays identical', async () => {
    const getBody = vi.fn(async () => 'generated instructions');
    const { messages, invoke, activateSkill } = setup(makeSkill({ getBody }));
    const first = await invoke('before');
    messages.push(createUserMessage(first.skillBodyContent, { isMeta: true }));

    const repeated = await invoke('after');
    expect(repeated.skillBodyContent).toContain('instructions unchanged');
    expect(repeated.skillBodyContent).toContain('Arguments: after');
    expect(getBody).toHaveBeenNthCalledWith(2, 'after', expect.any(Object));

    getBody.mockResolvedValue('updated instructions');
    const changed = await invoke('after');
    expect(changed.skillBodyContent).toContain('updated instructions');
    expect(changed.skillBodyContent).not.toContain('instructions unchanged');
    expect(activateSkill).toHaveBeenLastCalledWith('debug', changed.skillBodyContent, 'main');
  });

  // 【補足】本文 A → B に変えて注入した後、A に戻した場合、履歴には古い A の全文が残っているが、
  // 前回描画した本文（B）と一致しないので全文 A を再注入することを検証する。
  // モデルが最後に見た指示は B なので、A が古い履歴にあるだけでは「最新の指示」として扱えないため。
  it('injects a changed version even when an older identical copy remains', async () => {
    const { skill, messages, invoke } = setup();
    const first = await invoke();
    messages.push(createUserMessage(first.skillBodyContent, { isMeta: true }));
    skill.body = 'updated instructions';
    const changed = await invoke();
    messages.push(createUserMessage(changed.skillBodyContent, { isMeta: true }));
    skill.body = 'body';

    expect((await invoke()).skillBodyContent).toBe(first.skillBodyContent);
  });

  // 【補足】会話圧縮（compaction）後は、起動済みスキル本文が invoked_skills 添付（attachment）として履歴に残る。
  //   - truncated=false: 添付に全文が入っている → 「以前読み込まれたスキルの新しい起動」として案内文を返す
  //     （添付は過去の起動の記録なので、セットアップ手順も改めて実行するよう明示する）。
  //     さらに履歴に元の全文メッセージがあれば、そちらが優先され通常の 'instructions unchanged' になる。
  //   - truncated=true: 本文が長すぎて圧縮時に切り詰められた → 不完全なので全文を再注入する。
  it.each([false, true])(
    'reuses only complete compact recovery content (truncated=%s)',
    async (truncated) => {
      const { skill, messages, invoke } = setup(makeSkill({
        body: truncated ? 'instructions\n'.repeat(2500) : 'instructions',
      }));
      const first = await invoke();
      const attachment = createSkillAttachmentIfNeeded([{
        name: skill.name,
        path: skill.location,
        content: first.skillBodyContent,
        invokedAt: 1,
      }])!;
      messages.push(createAttachmentMessage(attachment));

      const repeated = await invoke();
      if (truncated) {
        expect(attachment.skills[0].content).toContain('truncated during compaction');
        expect(repeated.skillBodyContent).toBe(first.skillBodyContent);
      } else {
        expect(repeated.skillBodyContent).toContain('invoked-skills reminder');
        expect(repeated.skillBodyContent).toContain('this is a new invocation');
        expect(repeated.skillBodyContent).toContain('including any setup steps');
        expect(repeated.skillBodyContent).not.toContain(first.skillBodyContent);
        messages.unshift(
          createUserMessage(first.skillBodyContent, { isMeta: true }),
        );
        expect((await invoke()).skillBodyContent).toContain(
          'instructions unchanged',
        );
      }
    },
  );

  // 【補足】本文と同じ文字列でも、次のメッセージは「スキル本文が読み込まれた証拠」とみなさないことを検証する:
  //   - 通常のユーザー入力（isMeta=false）、ツール結果（tool_result）の中身、
  //   - 仮想メッセージ（isVirtual）、圧縮サマリー（isCompactSummary）
  // 誤認すると、モデルに実際には届いていない指示を「届いている」と判断して省略してしまうため。
  it.each(['ordinary input', 'tool result', 'virtual', 'summary'])(
    'does not mistake %s for loaded instructions',
    async (kind) => {
      const { messages, invoke } = setup();
      const first = await invoke();
      messages.push(createUserMessage(
        kind === 'tool result'
          ? [{ type: 'tool_result', tool_use_id: 'read', content: first.skillBodyContent }]
          : first.skillBodyContent,
        {
          isMeta: kind !== 'ordinary input',
          isVirtual: kind === 'virtual',
          isCompactSummary: kind === 'summary',
        },
      ));

      expect((await invoke()).skillBodyContent).toBe(first.skillBodyContent);
    },
  );

  // 【補足】サブエージェント（agentId='child'）で起動した場合、メインセッションの履歴ではなく
  // 実行中のエージェント自身の履歴（context.getConversationMessages）を見て省略可否を判断することを検証する。
  // 子エージェントはメインの会話を見ていないので、メイン側に本文があっても子には全文を送る必要がある。
  it('uses the executing agent history instead of the shared main-session history', async () => {
    const { messages, invoke } = setup();
    const first = await invoke();
    const loaded = createUserMessage(first.skillBodyContent, { isMeta: true });
    messages.push(loaded);
    const childMessages: Message[] = [];
    const context = {
      agentId: 'child',
      getConversationMessages: () => childMessages,
    };

    expect((await invoke(undefined, { context })).skillBodyContent).toBe(first.skillBodyContent);

    messages.length = 0;
    childMessages.push(loaded);
    expect((await invoke(undefined, { context })).skillBodyContent).toContain('instructions unchanged');
  });

  // 【補足】「前回描画した本文」のキャッシュが agentId ごとに分離されていることを検証する。
  //   1. main で起動（引数 'main'）し、その本文を子エージェントも履歴として引き継ぐ。
  //   2. 子で同じ引数で起動 → 子にとっては初回描画なので全文（継承した履歴があっても省略しない）。
  //   3. 子で引数 'child' に変えて起動 → 子のキャッシュが 'child' 版に更新される。
  //   4. main と child それぞれの再起動は、自分の前回描画と一致するので 'instructions unchanged' になる。
  it('keeps each agent’s last rendering isolated from inherited history', async () => {
    const { messages, invoke } = setup();
    const main = await invoke('main');
    const loaded = createUserMessage(main.skillBodyContent, { isMeta: true });
    messages.push(loaded);
    const childMessages = [loaded];
    const context = {
      agentId: 'child',
      getConversationMessages: () => childMessages,
    };

    const inherited = await invoke('main', { context });
    expect(inherited.skillBodyContent).toBe(main.skillBodyContent);

    const child = await invoke('child', { context });
    expect(child.skillBodyContent).toContain('ARGUMENTS: child');
    childMessages.push(createUserMessage(child.skillBodyContent, { isMeta: true }));

    expect((await invoke('main')).skillBodyContent).toContain('instructions unchanged');
    expect((await invoke('child', { context })).skillBodyContent).toContain('instructions unchanged');
  });
});

// 【補足】スキル本文に埋め込まれたシェルコマンド（!`...` 形式）を実行する際、
// 権限確認（permission）に渡すシェル種別と、実際に実行するシェル種別が一致することを検証する。
// 承認時は bash のつもりで許可したのに PowerShell で実行される、といった食い違いを防ぐため。
describe('skill shell consistency during approval', () => {
  it.each([undefined, 'powershell'] as const)(
    'keeps the declared skill shell through approval: %s',
    async (shell) => {
      const { prepareSkillBody } = await import('./inlineSkillActivation.js');
      const { ShellExecutionService } = await import(
        '../services/shellExecutionService.js'
      );
      // 【補足】実際にはシェルを起動せず、'checked' を出力して正常終了したことにするスパイ（spy）。
      // finally の mockRestore() で元の実装に戻し、他テストへ影響させない。
      const execute = vi
        .spyOn(ShellExecutionService, 'execute')
        .mockResolvedValue({
          pid: 1,
          result: Promise.resolve({
            output: 'checked',
            exitCode: 0,
            signal: null,
            error: null,
            aborted: false,
            pid: 1,
            executionMethod: 'child_process',
          }),
        });
      try {
        const expectedShell = shell ?? 'bash';
        const permission = vi.fn(async (_command, shell) => {
          expect(shell).toBe(expectedShell);
          return true;
        });
        const config = {
          getSessionId: () => 'test',
          isSkillShellExecutionDisabled: () => false,
          getShellExecutionConfig: () => ({}),
        } as unknown as Config;
        const body = await prepareSkillBody(
          config,
          makeSkill({ body: '!`Get-Location`', shell }),
          'debug',
          '/skills/debug',
          '',
          permission,
        );
        expect(body).toContain('checked');
        expect(permission).toHaveBeenCalledWith('Get-Location', expectedShell);
        // 【補足】execute の第 5 引数（実行オプション）に宣言どおりの shellType と、
        // cd による作業ディレクトリ変更を防ぐ preventCwdChanges が渡っていることを確認する。
        expect(execute.mock.calls[0][4]).toMatchObject({
          shellType: expectedShell,
          preventCwdChanges: true,
        });
      } finally {
        execute.mockRestore();
      }
    },
  );
});
