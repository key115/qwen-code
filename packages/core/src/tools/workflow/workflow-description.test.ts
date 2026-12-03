/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Which shape the Workflow tool's model-visible surface takes,
 * and that every part of it agrees with that shape: the description, the
 * `script` parameter, the recorded `authoringSurface`, and the failure hint.
 *
 * 日本語
 * Workflow ツールのうちモデルに見える部分（説明文など）がどの形をとるか、そしてその各部分
 * （説明文・`script` パラメータ・記録される `authoringSurface`・失敗時ヒント）がすべてその形と一致しているかを検証する。
 *
 * 【補足】「形（shape）」は WorkflowAuthoringSurface の 4 種類:
 * - 'pointer': 説明文は短く、「workflow-authoring スキルを読み込め」と案内する（通常）
 * - 'pointer-via-tool-search': Skill ツール自体が遅延ツールなので、tool_search → tool_call の回り道も案内する
 * - 'inline': Skill ツールが使えないので、オーサリングリファレンス（SKILL.md）全文を説明文に埋め込む
 * - 'withheld': 利用者がスキルを無効化したので、リファレンスについて何も言わない
 * 形の判定は packages/core/src/tools/workflow/workflow.ts の resolveWorkflowAuthoringSurface() が行う。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import type { Config } from '../../config/config.js';
import { ToolNames } from '../tool-names.js';
import {
  readWorkflowAuthoringReference,
  WORKFLOW_AUTHORING_SKILL_NAME,
} from '../../skills/workflow-authoring-skill.js';
import { buildWorkflowToolDescription, WorkflowTool } from './workflow.js';

// 【補足】テスト用 Config の状況を指定するオプション。
// - toolNames: 登録済みツール名 / deferred: 遅延（権限上隠されている）ツール / revealed: 公開済みの遅延ツール
// - disabledNames: 名前で無効化したスキル / disabledLevels: レベル単位で無効化したスキル（例: 'bundled' 同梱スキル）
interface RouteOptions {
  toolNames?: string[];
  deferred?: string[];
  revealed?: string[];
  disabledNames?: string[];
  disabledLevels?: string[];
}

// 【補足】WorkflowTool のコンストラクタが参照するメソッドだけを持つ偽の Config を作る。
// 本物の Config は重いので、`as unknown as Config` で型を合わせている（TypeScript では互換しない型への
// キャストに一度 unknown を経由する必要がある。Java のダウンキャストと違い実行時チェックは無い）。
function configFor(options: RouteOptions = {}): Config {
  const {
    toolNames = [
      ToolNames.SKILL,
      ToolNames.WORKFLOW,
      ToolNames.TOOL_SEARCH,
      ToolNames.TOOL_CALL,
    ],
    deferred = [],
    revealed = [],
    disabledNames = [],
    disabledLevels = [],
  } = options;
  return {
    getSkillManager: () => ({}),
    getToolRegistry: () => ({
      getAllToolNames: () => toolNames,
      isPermissionDeferred: (name: string) => deferred.includes(name),
      isDeferredToolRevealed: (name: string) => revealed.includes(name),
      getTool: () => undefined,
    }),
    isSkillEnabled: (skill: { name: string }) =>
      !disabledNames.includes(skill.name),
    getDisabledSkillLevels: () => new Set(disabledLevels),
  } as unknown as Config;
}

// 【補足】ツールの JSON スキーマから `script` パラメータの説明文を取り出すヘルパー。
function scriptDescription(tool: WorkflowTool): string {
  return (
    tool.schema.parametersJsonSchema as {
      properties: { script: { description: string } };
    }
  ).properties.script.description;
}

// 【補足】各形を見分けるための目印となる文字列。
// - POINTER_SENTENCE: スキルを読み込むよう案内する文（pointer 系に含まれる）
// - REFERENCE_H1: リファレンス本体の見出し（inline のときだけ含まれる）
// - OPT_IN: 「明示的に頼まれたときだけ使う」という利用条件（どの形でも含まれる）
const POINTER_SENTENCE = `load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`;
const REFERENCE_H1 = '# Workflow authoring reference';
const OPT_IN = '**Only on an explicit request**';

describe('Workflow tool description shape', () => {
  // 【補足】Skill ツールが普通に使える場合は 'pointer' になり、説明文・script パラメータともにスキルを案内すること。
  it('points at the skill when the model can load it', () => {
    const tool = new WorkflowTool(configFor());

    expect(tool.authoringSurface).toBe('pointer');
    expect(tool.description).toContain(POINTER_SENTENCE);
    // Pointing means NOT carrying: the reference's own headings must not
    // appear, or the description would be paying for both.
    // 案内する（pointer）とは本体を持たないということ: リファレンス自体の見出しが現れてはならない。
    // 現れれば、説明文が案内と本体の両方のトークンを払うことになる。
    expect(tool.description).not.toContain(REFERENCE_H1);
    expect(tool.description).not.toContain('## agent() options');
    expect(scriptDescription(tool)).toContain(
      `\`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`,
    );
  });

  // The pointer is only honest if the model can follow it. Under a
  // `tools.eager` allowlist the Skill tool is one ToolSearch away, and the
  // pointer has to say so.
  //
  // 日本語
  // 案内は、モデルが実際にたどれる場合にのみ誠実と言える。`tools.eager` の許可リストを使う構成では
  // Skill ツールは ToolSearch を 1 回経由しないと届かないので、案内にもそう書く必要がある。
  it('names the ToolSearch detour when the Skill tool is deferred', () => {
    const tool = new WorkflowTool(configFor({ deferred: [ToolNames.SKILL] }));

    expect(tool.authoringSurface).toBe('pointer-via-tool-search');
    expect(tool.description).toContain(POINTER_SENTENCE);
    // The detour sentence must name the invocation half: tool_search only
    // reviews the schema (R27-1).
    // 回り道の文には「呼び出し」の手順まで書く必要がある: tool_search はスキーマをレビューするだけだから（R27-1）。
    expect(tool.description).toContain(
      'If the Skill tool is not in your tool list, review its schema with `tool_search` and then invoke it with `tool_call`.',
    );
  });

  // Built while the Skill tool happens to be revealed, the description is
  // still the one held after `/clear` drops that reveal, so it keeps the
  // (conditional) detour.
  //
  // 日本語
  // Skill ツールがたまたま公開済みの時点で組み立てた説明文でも、`/clear` でその公開が消えた後まで
  // 同じ説明文が使われ続ける。だから（条件付きの）回り道の案内を残しておく。
  it('keeps the ToolSearch detour when the Skill tool is revealed at build time', () => {
    const tool = new WorkflowTool(
      configFor({ deferred: [ToolNames.SKILL], revealed: [ToolNames.SKILL] }),
    );

    expect(tool.authoringSurface).toBe('pointer-via-tool-search');
    expect(tool.description).toContain(
      'If the Skill tool is not in your tool list, review its schema with `tool_search` and then invoke it with `tool_call`.',
    );
  });

  // 【補足】Skill ツールが登録されていない（toolNames が Workflow だけ）構成 → 'inline' 形のテスト群。
  describe('inline', () => {
    const tool = () =>
      new WorkflowTool(configFor({ toolNames: [ToolNames.WORKFLOW] }));

    // A build that denies the Skill tool would otherwise leave the model with
    // a description telling it to load something it cannot reach, and no
    // authoring contract anywhere.
    //
    // 日本語
    // Skill ツールを使えない構成でこうしないと、モデルには「届かないものを読み込め」という説明文だけが残り、
    // スクリプトの書き方の取り決め（オーサリング契約）がどこにも無くなってしまう。
    it('carries the reference in full, after the opt-in rule', () => {
      const { description, authoringSurface } = tool();

      expect(authoringSurface).toBe('inline');
      expect(description).toContain(OPT_IN);
      expect(description).toContain(REFERENCE_H1);
      expect(description).toContain('## agent() options');
      expect(description).not.toContain(POINTER_SENTENCE);
      // The opt-in rule gates a run of up to a thousand agents; it must be
      // read before 15 KB of reference, not after. Paired with the
      // `toContain`s above so a missing needle cannot pass as -1 < n.
      //
      // 日本語
      // 利用条件（opt-in ルール）は最大 1000 個のエージェントを動かす実行の可否を決めるので、15 KB の
      // リファレンスより前に読まれなければならない。上の `toContain` と組み合わせているのは、文字列が無くて
      // indexOf が -1 を返し「-1 < n」で誤って合格するのを防ぐため。
      expect(description.indexOf(OPT_IN)).toBeLessThan(
        description.indexOf(REFERENCE_H1),
      );
    });

    // The reference states every runtime fact in full; a second copy from the
    // runtime paragraph is how the two would come to disagree in one string.
    //
    // 日本語
    // リファレンスは実行時の事実をすべて記載している。Runtime 段落から 2 つ目の写しを足すと、
    // 同じ文字列の中で 2 つの記述が食い違う原因になる。
    it('does not repeat the runtime paragraph the reference already states', () => {
      // Whitespace collapsed: the reference is hard-wrapped markdown, so a
      // sentence can straddle a line break in the raw text.
      // 空白をまとめてから比較する: リファレンスは固定幅で改行された Markdown なので、1 文が改行をまたぐことがある。
      const description = tool().description.replace(/\s+/g, ' ');

      expect(
        description.match(/fan-out near the agent cap/g) ?? [],
      ).toHaveLength(1);
      expect(description).not.toContain('**Runtime**');
      expect(description).not.toContain('journal holds one line per agent');
      // Not repeating the runtime paragraph only works if the reference really
      // states it: the inline shape reads these from SKILL.md alone.
      // Runtime 段落を省けるのはリファレンスが本当にその内容を書いている場合だけ: inline 形では SKILL.md だけからこれらを読む。
      expect(description).toContain('Every run hands back its runId');
      expect(description).toContain('run_in_background');
    });

    // The parameter the model is about to fill sits beside the description,
    // so it must name the same place — and the inlined body's pointers at
    // other skills must be qualified, since none are loadable here.
    //
    // 日本語
    // モデルがこれから埋めるパラメータは説明文と並んで見えるので、同じ参照先（説明文内のリファレンス）を
    // 指していなければならない。また埋め込んだ本文に含まれる他スキルへの案内には、ここではどれも読み込めない
    // という但し書きが必要。
    it('keeps the script parameter and the other-skill pointers consistent', () => {
      const instance = tool();

      expect(scriptDescription(instance)).not.toContain(
        `\`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`,
      );
      expect(scriptDescription(instance)).toContain(
        "authoring reference in this tool's description",
      );
      expect(instance.description).toContain(
        'that skill is not available here either',
      );
    });

    // 【補足】inline 形は pointer 形の 3 倍より大きく、リファレンス本文を丸ごと含むこと。
    // pointer 形を既定にしている理由（トークン節約）を数値で裏付けるテスト。
    it('is much larger than the pointer, which is why the pointer exists', () => {
      const pointer = new WorkflowTool(configFor()).description;
      const inline = tool().description;
      const reference = readWorkflowAuthoringReference();

      expect(reference).not.toBeNull();
      expect(inline.length).toBeGreaterThan(pointer.length * 3);
      expect(inline).toContain(reference!.body.trim());
    });
  });

  // A user who turned the reference off gets neither shape: inlining would put
  // the text they removed back into every request at a higher cost.
  //
  // 日本語
  // リファレンス（スキル）を無効にした利用者には pointer も inline も出さない（'withheld'）。inline にすると、
  // 利用者が外したテキストを、より高いコストで毎リクエストに戻してしまうことになる。
  it.each([
    ['disabled by name', { disabledNames: [WORKFLOW_AUTHORING_SKILL_NAME] }],
    ['hidden with the bundled level', { disabledLevels: ['bundled'] }],
  ])('carries nothing about the reference when it is %s', (_case, options) => {
    const tool = new WorkflowTool(configFor(options));

    expect(tool.authoringSurface).toBe('withheld');
    expect(tool.description).toContain(OPT_IN);
    expect(tool.description).toContain('**Runtime**');
    expect(tool.description).not.toContain(REFERENCE_H1);
    expect(tool.description).not.toContain(WORKFLOW_AUTHORING_SKILL_NAME);
    expect(scriptDescription(tool)).not.toContain(
      WORKFLOW_AUTHORING_SKILL_NAME,
    );
  });

  // The hint is delivered at the moment the model is about to retry, so it has
  // to match each shape — including the two no other test executes.
  //
  // 日本語
  // 失敗時ヒントはモデルが再試行しようとする瞬間に届けられるので、各形に合っていなければならない。
  // 他のテストが実行していない 2 つの形（withheld と pointer-via-tool-search）もここで確かめる。
  describe('failure hint', () => {
    // 【補足】必ず例外を投げるスクリプトを実行し、モデルへ返るテキスト（llmContent）を 1 つの文字列にまとめる。
    async function failingRunText(tool: WorkflowTool): Promise<string> {
      const result = await tool
        .build({ script: 'throw new Error("boom");' })
        .execute(new AbortController().signal);
      return (result.llmContent as Array<{ text: string }>)
        .map((part) => part.text)
        .join('\n');
    }

    // 【補足】第 2 引数 { dispatch } はサブエージェント起動処理の差し替え。このスクリプトは agent() を呼ばないので
    // 'unused' を返すだけのダミーで足りる。
    it('says nothing about the reference when it is withheld', async () => {
      const tool = new WorkflowTool(
        configFor({ disabledNames: [WORKFLOW_AUTHORING_SKILL_NAME] }),
        { dispatch: async () => 'unused' },
      );
      const text = await failingRunText(tool);

      expect(tool.authoringSurface).toBe('withheld');
      expect(text).toContain('Workflow failed: boom');
      expect(text).not.toContain('hint:');
      expect(text).not.toContain(WORKFLOW_AUTHORING_SKILL_NAME);
    });

    it('repeats the ToolSearch detour when the Skill tool is deferred', async () => {
      const tool = new WorkflowTool(
        configFor({ deferred: [ToolNames.SKILL] }),
        {
          dispatch: async () => 'unused',
        },
      );
      const text = await failingRunText(tool);

      expect(tool.authoringSurface).toBe('pointer-via-tool-search');
      expect(text).toContain(
        `hint: Load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`,
      );
      expect(text).toContain(
        'If the Skill tool is not in your tool list, review its schema with `tool_search` and then invoke it with `tool_call`.',
      );
    });
  });

  // 【補足】inline を指示されてもリファレンスを読めなかった（null）場合は、空の説明にせず pointer 形に戻ること。
  it('falls back to the pointer when asked to inline an unreadable reference', () => {
    const description = buildWorkflowToolDescription('inline', null);

    expect(description).toContain(POINTER_SENTENCE);
    expect(description).toContain(OPT_IN);
    expect(description).not.toContain(REFERENCE_H1);
  });
});

// Both halves failing at once: no route to the skill AND no file to inline.
// The description falls back to the pointer, and the failure hint has to say
// the same thing — not send the model to a description that holds no
// reference. Real read failure, isolated in its own module graph because the
// reference is cached process-wide once read.
//
// 日本語
// 両方が同時に失敗するケース: スキルへの経路が無く、かつ埋め込むファイルも無い。説明文は pointer に戻り、
// 失敗時ヒントも同じことを言わなければならない（リファレンスを含まない説明文をモデルに見に行かせてはいけない）。
// リファレンスは一度読むとプロセス全体でキャッシュされるため、実際の読み込み失敗を独立したモジュールグラフで再現する。
//
// 【補足】手順: vi.resetModules() でモジュールキャッシュを捨て、vi.doMock('node:fs') で SKILL.md の
// readFileSync だけを失敗させ、動的 import で workflow.js を新しく読み込み直す。vi.mock と違い vi.doMock は
// 巻き上げ（hoist）されないので、このテストの中だけで有効になる。afterEach で元に戻す。
describe('when the reference is unreachable and unreadable', () => {
  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.resetModules();
  });

  it('keeps the description, the recorded shape and the hint in agreement', async () => {
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      return {
        ...actual,
        readFileSync: ((file: unknown, ...rest: unknown[]) => {
          if (
            String(file).endsWith(
              path.join(WORKFLOW_AUTHORING_SKILL_NAME, 'SKILL.md'),
            )
          ) {
            throw new Error('ENOENT: no such file');
          }
          return (actual.readFileSync as (...args: unknown[]) => unknown)(
            file,
            ...rest,
          );
        }) as typeof actual.readFileSync,
      };
    });
    const { WorkflowTool: FreshWorkflowTool } = await import('./workflow.js');
    const tool = new FreshWorkflowTool(
      configFor({ toolNames: [ToolNames.WORKFLOW] }),
      {
        dispatch: async () => 'unused',
      },
    );

    expect(tool.authoringSurface).toBe('pointer');
    expect(tool.description).toContain(POINTER_SENTENCE);
    expect(tool.description).not.toContain(REFERENCE_H1);

    const result = await tool
      .build({ script: 'throw new Error("boom");' })
      .execute(new AbortController().signal);
    const text = (result.llmContent as Array<{ text: string }>)
      .map((part) => part.text)
      .join('\n');
    expect(text).toContain(
      `hint: Load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`,
    );
    expect(text).not.toContain("this tool's description");
  });
});
