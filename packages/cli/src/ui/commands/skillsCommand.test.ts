/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect } from 'vitest';
import { skillsCommand } from './skillsCommand.js';
import type { SlashCommandActionReturn, CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: `/skills` スラッシュコマンド（skillsCommand.ts）の単体テスト。
// スキル（skill: SKILL.md などで定義された、エージェントが使える手順書・機能のまとまり）の
// 一覧・管理を行うコマンドで、実行モードによって動作が変わる:
//   - interactive（通常の TUI）: 引数に関係なく管理ダイアログ（skills_manage）を開く
//   - non_interactive / acp（ダイアログを描画できないモード）: テキストで一覧を返す
// 一覧では、優先度（priority）順の並び、レベル表示（Project/User/Bundled/拡張名）、
// 無効化されたスキルやユーザーが直接呼べないスキル（userInvocable: false）の除外を検証する。

// 【補足】テスト用の簡易スキル定義。本物の SkillConfig 型の必要なフィールドだけを持つ。
// `?` 付きのプロパティは省略可能（Java の null 許容フィールドに近いが、キー自体が無くてもよい）。
interface FakeSkill {
  name: string;
  description?: string;
  priority?: number;
  userInvocable?: boolean;
  level?: string;
  extensionName?: string;
  extensionDisplayName?: string;
}

// 【補足】テスト用の CommandContext を組み立てるヘルパー。引数はすべて省略可能で、
// 分割代入の既定値（`skills = []` など）で埋める。mergedDisabled を省略すると
// workspaceDisabled と同じ値になる。
// config は SkillManager（listSkills でスキル一覧を返す）と無効スキル判定だけを持つ部分モック。
// settings は「ワークスペース設定」と「全スコープをマージした設定」の両方を偽装している。
function makeContext(opts: {
  skills?: FakeSkill[];
  workspaceDisabled?: string[];
  mergedDisabled?: string[];
  isTrusted?: boolean;
  executionMode?: 'interactive' | 'non_interactive' | 'acp';
}): CommandContext {
  const {
    skills = [],
    workspaceDisabled = [],
    mergedDisabled = workspaceDisabled,
    isTrusted = true,
    executionMode = 'interactive',
  } = opts;

  const skillManager = {
    listSkills: vi.fn().mockResolvedValue(skills),
  };

  // Mirror the normalization that buildDisabledSkillNamesProvider applies
  // (trim + lowercase + filter non-strings) so this fake matches the real
  // Config.getDisabledSkillNames() contract — skillsCommand calls into it
  // directly now instead of doing its own string munging.
  //
  // 日本語
  // buildDisabledSkillNamesProvider が行う正規化（前後空白の除去 + 小文字化 + 文字列以外の除外）を
  // ここでも再現し、この偽物が本物の Config.getDisabledSkillNames() の仕様と一致するようにする。
  // skillsCommand は現在、自前で文字列加工をせず、このメソッドを直接呼んでいるため。
  // 【補足】`(n): n is string => ...` は型ガード（type guard）。filter 後の配列の型を
  // string[] に絞り込める。`.filter(Boolean)` は空文字列を取り除く定番の書き方。
  const disabledSet = new Set(
    mergedDisabled
      .filter((n): n is string => typeof n === 'string')
      .map((n) => n.trim().toLowerCase())
      .filter(Boolean),
  );

  return createMockCommandContext({
    executionMode,
    services: {
      config: {
        getSkillManager: () => skillManager,
        getDisabledSkillNames: () => disabledSet,
        isSkillEnabled: (skill: { name: string }) =>
          !disabledSet.has(skill.name.toLowerCase()),
      } as never,
      settings: {
        isTrusted,
        merged: { skills: { disabled: mergedDisabled } },
        forScope: vi.fn().mockReturnValue({
          settings: { skills: { disabled: workspaceDisabled } },
        }),
        setValue: vi.fn(),
      } as never,
    },
    ui: {
      addItem: vi.fn(),
    } as never,
  });
}

describe('skillsCommand bare entry', () => {
  it('opens the manage dialog directly in interactive mode', async () => {
    if (!skillsCommand.action) {
      throw new Error('skillsCommand must have an action.');
    }
    const context = makeContext({
      skills: [{ name: 'alpha' }, { name: 'beta' }],
      executionMode: 'interactive',
    });

    const result = await skillsCommand.action(context, '');

    // Single-entry UX: bare `/skills` (no args) goes straight to the
    // dialog. No SKILLS_LIST emitted in interactive mode.
    // 入口を 1 つにする UX: 引数なしの `/skills` はそのままダイアログへ進む。
    // interactive モードでは SKILLS_LIST（一覧の履歴アイテム）を出力しない。
    expect(result).toEqual({ type: 'dialog', dialog: 'skills_manage' });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  it('opens the dialog even when args are passed in interactive mode', async () => {
    // `/skills` is dialog-only — any trailing args are ignored. The legacy
    // `/skills <name>` invocation path was removed; users invoke skills
    // via `/<skill-name>` directly (loaded by SkillCommandLoader) or by
    // picking inside the dialog.
    // `/skills` はダイアログ専用で、後ろに付いた引数は無視される。旧来の `/skills <name>` で
    // 呼び出す経路は削除された。スキルは `/<スキル名>` で直接呼ぶ（SkillCommandLoader が登録）か、
    // ダイアログ内で選んで使う。
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [{ name: 'beta' }],
      executionMode: 'interactive',
    });

    const result = await skillsCommand.action(context, 'beta');

    expect(result).toEqual({ type: 'dialog', dialog: 'skills_manage' });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】ACP モードではダイアログを描画できないので、テキスト一覧を返す。
  // priority が大きい順（high=100 → mid=10 → low=-5）に並び、各行にレベル表示
  // （Project / User / Bundled）が付くことを、文字列中の出現位置（indexOf）の大小で確認している。
  // `Extract<Union, { type: 'message' }>` はユニオン型から type が 'message' のものだけを取り出す型操作。
  it('falls back to listing in non-interactive mode (no dialog UI to render)', async () => {
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [
        {
          name: 'high',
          priority: 100,
          description: 'High priority',
          level: 'project',
        },
        {
          name: 'low',
          priority: -5,
          description: 'Low priority',
          level: 'bundled',
        },
        {
          name: 'mid',
          priority: 10,
          description: 'Mid priority',
          level: 'user',
        },
      ],
      executionMode: 'acp',
    });

    const result = await skillsCommand.action(context, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('high'),
    });
    const content = (
      result as Extract<SlashCommandActionReturn, { type: 'message' }>
    ).content;
    expect(content).toContain('High priority');
    expect(content).toContain('(Project)');
    expect(content).toContain('Mid priority');
    expect(content).toContain('(User)');
    expect(content).toContain('Low priority');
    expect(content).toContain('(Bundled)');
    const highIdx = content.indexOf('high');
    const midIdx = content.indexOf('mid');
    const lowIdx = content.indexOf('low');
    expect(highIdx).toBeLessThan(midIdx);
    expect(midIdx).toBeLessThan(lowIdx);
  });

  it('names the owning extension on each extension row of the listing', async () => {
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [
        {
          name: 'rust:functions',
          description: 'Rust review',
          level: 'extension',
          extensionName: 'rust',
          extensionDisplayName: 'Rust',
        },
        {
          // No display name: the id is the only owner the reader can act on.
          // 表示名なし: 読み手が手がかりにできる所有者情報は拡張機能の ID だけ。
          name: 'ponytail:ponytail',
          description: 'Lazy mode',
          level: 'extension',
          extensionName: 'ponytail',
        },
      ],
      executionMode: 'acp',
    });

    const result = await skillsCommand.action(context, '');
    const content = (
      result as Extract<SlashCommandActionReturn, { type: 'message' }>
    ).content;

    expect(content).toContain('(Extension: Rust)');
    expect(content).toContain('(Extension: ponytail)');
    // The bare level tag is gone for these rows — `(Extension)` alone would
    // leave two rows indistinguishable on a screen listing both extensions.
    // これらの行には素のレベル表示（`(Extension)` だけ）は出ない。それだと 2 つの拡張機能の
    // スキルが並んだとき、どちらの拡張のものか区別できなくなるため。
    expect(content).not.toContain('(Extension)');
  });

  // 【補足】説明もレベルも無いスキルでも、空の括弧 `( )` や行末の余分な空白（4 個以上）が
  // 出力されないことを正規表現で確認する（表示崩れの防止）。
  it('handles skills without description or level gracefully', async () => {
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [{ name: 'bare' }],
      executionMode: 'acp',
    });

    const result = await skillsCommand.action(context, '');

    const content = (
      result as Extract<SlashCommandActionReturn, { type: 'message' }>
    ).content;
    expect(content).toContain('bare');
    expect(content).not.toMatch(/\(\s*\)/);
    expect(content).not.toMatch(/\s{4,}$/m);
  });

  // 【補足】userInvocable: false のスキルはモデル（LLM）だけが使うもので、ユーザーが
  // 呼び出す対象ではないため一覧から除外される。
  it('omits non-user-invocable skills from the non-interactive listing', async () => {
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [
        { name: 'alpha', description: 'Alpha skill', level: 'bundled' },
        {
          name: 'model-only',
          userInvocable: false,
          description: 'Model only',
          level: 'bundled',
        },
        { name: 'gamma', description: 'Gamma skill', level: 'bundled' },
      ],
      executionMode: 'non_interactive',
    });

    const result = await skillsCommand.action(context, '');

    const content = (
      result as Extract<SlashCommandActionReturn, { type: 'message' }>
    ).content;
    expect(content).toContain('alpha');
    expect(content).toContain('gamma');
    expect(content).not.toContain('model-only');
  });

  // 【補足】settings.json の skills.disabled に入っているスキルは一覧に出さない。
  it('omits disabled skills from the non-interactive listing', async () => {
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [
        { name: 'alpha', description: 'Alpha', level: 'bundled' },
        { name: 'beta', description: 'Beta', level: 'bundled' },
        { name: 'gamma', description: 'Gamma', level: 'bundled' },
      ],
      workspaceDisabled: ['beta'],
      mergedDisabled: ['beta'],
      executionMode: 'non_interactive',
    });

    const result = await skillsCommand.action(context, '');

    const content = (
      result as Extract<SlashCommandActionReturn, { type: 'message' }>
    ).content;
    expect(content).toContain('alpha');
    expect(content).toContain('gamma');
    expect(content).not.toContain('beta');
  });

  // 【補足】以下 2 つは「一覧が空になる理由」をユーザーに説明するメッセージの検証。
  // 単に「スキルなし」と出すと、読み込み失敗なのか設定で無効化したのか区別できないため、
  // 全部が非ユーザー呼び出し／全部が無効化、それぞれ専用の文言を返す。
  it('shows no available skills when all loaded skills are not user invocable', async () => {
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [{ name: 'model-only', userInvocable: false }],
      executionMode: 'acp',
    });

    const result = await skillsCommand.action(context, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'All skills are marked as non-user-invocable.',
    });
  });

  it('shows a clarifying message when all skills are disabled in non-interactive mode', async () => {
    if (!skillsCommand.action) throw new Error('action missing');
    const context = makeContext({
      skills: [
        { name: 'a', description: 'Skill A', level: 'bundled' },
        { name: 'b', description: 'Skill B', level: 'bundled' },
      ],
      workspaceDisabled: ['a', 'b'],
      mergedDisabled: ['a', 'b'],
      executionMode: 'acp',
    });

    const result = await skillsCommand.action(context, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringMatching(
        /disabled.*settings\.json|skills\.disabled/i,
      ),
    });
  });
});

// 【補足】コマンドの「外から見える形」（サブコマンド・補完・候補確定時の挙動）を検証する。
describe('skillsCommand surface', () => {
  it('exposes no subCommands and no completion (single-entry, no args)', () => {
    expect(skillsCommand.subCommands ?? []).toEqual([]);
    expect(skillsCommand.completion).toBeUndefined();
  });

  it('opts into submit-on-accept so /skil<Enter> opens the dialog in one keystroke', () => {
    // Without this flag, accepting the `skills` suggestion from the
    // auto-completion popup would only fill the buffer with `/skills `
    // and force a second Enter to submit. See `Suggestion.submitOnAccept`
    // and the InputPrompt accept-suggestion branch.
    // このフラグが無いと、補完ポップアップで `skills` の候補を確定しても入力欄に `/skills ` が
    // 入るだけで、送信のためにもう一度 Enter が必要になる。`Suggestion.submitOnAccept` と、
    // InputPrompt の候補確定処理の分岐を参照。
    expect(skillsCommand.submitOnAccept).toBe(true);
  });
});
