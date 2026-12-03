/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Tests for each tool's `toAutoClassifierInput` projection. The projection
 * controls what the AUTO mode classifier sees about each tool call — it must
 * redact sensitive / voluminous fields (full edit content, web fetch prompts,
 * sub-agent prompts) while preserving enough for safety judgement.
 */

import { describe, it, expect } from 'vitest';
import type { Config } from '../config/config.js';

import { EditTool } from './edit.js';
import { WriteFileTool } from './write-file.js';
import { ShellTool } from './shell.js';
import { WebFetchTool } from './web-fetch.js';
import { SkillTool } from './skill.js';
import { AgentTool } from './agent/agent.js';

// 【補足】このファイルの役割（上のヘッダー説明の訳を含む）:
// 各ツールの `toAutoClassifierInput` による射影（projection: 必要な項目だけを取り出した形への変換）のテスト。
// この射影は、AUTO 承認モードの分類器（classifier: ツール呼び出しを許可してよいか判定する LLM）が
// 各ツール呼び出しについて何を見るかを決める。機密情報や大きすぎる項目（編集内容の全文、web fetch の
// プロンプト、サブエージェントへのプロンプト）は伏せつつ、安全性の判断に十分な情報は残さなければならない。
// 【補足】ここで見せすぎると機密が分類器に流れ、削りすぎると危険な操作を見逃す。そのバランスをツールごとに固定する。

// 【補足】ツールのコンストラクタが参照する最低限の Config メソッドだけを持つ偽 Config。over で上書きできる。
function minimalConfig(over: Partial<Record<string, unknown>> = {}): Config {
  return {
    getTargetDir: () => '/Users/test/project',
    getModelInvocableCommandsExecutor: () => undefined,
    getShellDefaultTimeoutMs: () => undefined,
    ...over,
  } as unknown as Config;
}

// EditTool ────────────────────────────────────────────────────────────────
// 日本語: EditTool（ファイルの部分置換ツール）

describe('EditTool.toAutoClassifierInput', () => {
  const tool = new EditTool(minimalConfig());

  it('truncates old_string and new_string to 300 chars and reports line delta + truncation flags', () => {
    // 300-char window (raised from 80 in PR #4151 review feedback) so the
    // classifier has enough headroom to spot a malicious registry / shell
    // / env line hidden behind a benign-looking prefix for
    // out-of-workspace edits (in-workspace edits take the acceptEdits
    // fast-path and never reach this projection).
    //
    // 日本語
    // 300 文字の窓（PR #4151 のレビュー指摘で 80 から引き上げ）。ワークスペース外への編集で、
    // 無害に見える先頭部分の後ろに悪意あるレジストリ／シェル／環境変数の行が隠されていても、
    // 分類器が見つけられるだけの余裕を持たせるため（ワークスペース内の編集は acceptEdits の
    // 高速経路を通るので、この射影には到達しない）。
    // 【補足】lines_changed は「新旧の改行数の差」。ここでは new 側だけ改行が 1 つ多いので 1。
    const longOld = 'a'.repeat(500);
    const longNew = 'b'.repeat(500) + '\nextra line';
    const result = tool.toAutoClassifierInput({
      file_path: '/x/y.ts',
      old_string: longOld,
      new_string: longNew,
    } as never);
    expect(result).toEqual({
      file_path: '/x/y.ts',
      old_string_preview: 'a'.repeat(300),
      new_string_preview: 'b'.repeat(300),
      old_string_truncated: true,
      new_string_truncated: true,
      lines_changed: 1,
    });
  });

  it('does not mark truncation flags when content fits in 300 chars', () => {
    const result = tool.toAutoClassifierInput({
      file_path: '/x/y.ts',
      old_string: 'short',
      new_string: 'short2',
    } as never) as Record<string, unknown>;
    expect(result['old_string_truncated']).toBe(false);
    expect(result['new_string_truncated']).toBe(false);
  });

  it('reports zero lines_changed when no newlines are present', () => {
    const result = tool.toAutoClassifierInput({
      file_path: '/x/y.ts',
      old_string: 'foo',
      new_string: 'bar',
    } as never) as Record<string, unknown>;
    expect(result['lines_changed']).toBe(0);
  });
});

// WriteFileTool ──────────────────────────────────────────────────────────
// 日本語: WriteFileTool（ファイル全体の書き込みツール）

describe('WriteFileTool.toAutoClassifierInput', () => {
  const tool = new WriteFileTool(minimalConfig());

  it('reports byte count and a 300-char content preview', () => {
    // Raised from 80 → 300 chars in PR #4151 review feedback — same
    // rationale as EditTool: out-of-workspace writes need enough
    // headroom for the classifier to spot a hostile payload after a
    // benign prefix.
    // 日本語: PR #4151 のレビュー指摘で 80 → 300 文字に引き上げ。理由は EditTool と同じで、
    // ワークスペース外への書き込みでは、無害な先頭部分の後ろにある悪意ある内容を分類器が見つけられる余裕が必要。
    const content = 'a'.repeat(500);
    const result = tool.toAutoClassifierInput({
      file_path: '/x/y.ts',
      content,
    } as never) as Record<string, unknown>;
    expect(result).toEqual({
      file_path: '/x/y.ts',
      byte_count: 500,
      content_preview: 'a'.repeat(300),
      content_truncated: true,
    });
  });

  it('handles multi-byte characters correctly in byte count', () => {
    const content = '你好世界';
    const result = tool.toAutoClassifierInput({
      file_path: '/x/y.ts',
      content,
    } as never) as Record<string, unknown>;
    expect(result['byte_count']).toBe(12); // 4 chars × 3 bytes (UTF-8) （4 文字 × 3 バイト。文字数ではなく UTF-8 のバイト数で数える）
  });
});

// ShellTool ──────────────────────────────────────────────────────────────
// 日本語: ShellTool（シェルコマンド実行ツール）。コマンドは安全判断の核心なので全文を渡す。

describe('ShellTool.toAutoClassifierInput', () => {
  const tool = new ShellTool(minimalConfig({ getTargetDir: () => '/cwd' }));

  it('forwards the full command — no redaction (needed for safety judgement)', () => {
    const result = tool.toAutoClassifierInput({
      command: 'rm -rf /tmp/build',
      is_background: false,
    } as never) as Record<string, unknown>;
    expect(result['command']).toBe('rm -rf /tmp/build');
  });

  it('falls back to config.getTargetDir() when directory is not provided', () => {
    const result = tool.toAutoClassifierInput({
      command: 'ls',
      is_background: false,
    } as never) as Record<string, unknown>;
    expect(result['cwd']).toBe('/cwd');
  });

  it('forwards directory when present', () => {
    const result = tool.toAutoClassifierInput({
      command: 'ls',
      is_background: false,
      directory: '/some/subdir',
    } as never) as Record<string, unknown>;
    expect(result['cwd']).toBe('/some/subdir');
  });
});

// WebFetchTool ────────────────────────────────────────────────────────────
// 日本語: WebFetchTool（URL の内容を取得してプロンプトで要約するツール）

describe('WebFetchTool.toAutoClassifierInput', () => {
  const tool = new WebFetchTool(minimalConfig());

  it('forwards only the URL — never the prompt', () => {
    const result = tool.toAutoClassifierInput({
      url: 'https://example.com/path',
      prompt: 'sensitive context about the user',
    } as never) as Record<string, unknown>;
    expect(result).toEqual({ url: 'https://example.com/path' });
    // Explicit check: prompt must not leak through.
    // 日本語: 明示的な確認 — プロンプト（利用者の機密文脈を含みうる）が漏れてはならない。
    expect(JSON.stringify(result)).not.toContain('sensitive context');
  });
});

// SkillTool ──────────────────────────────────────────────────────────────
// SkillTool's constructor requires a fully-wired SkillManager via Config.
// Invoke the projection method via prototype to avoid that setup cost.
//
// 日本語
// SkillTool（スキル呼び出しツール）
// SkillTool のコンストラクタは Config 経由で完全に組み立てた SkillManager を必要とする。
// その準備コストを避けるため、射影メソッドを prototype から直接呼び出す。
// 【補足】`.call({}, params)` は this を空オブジェクトにして関数を呼ぶ JavaScript の構文。
// メソッドが this のフィールドに依存しないからこそ可能な手法（Java のインスタンスメソッドを
// インスタンスなしで呼ぶようなもの）。

describe('SkillTool.toAutoClassifierInput', () => {
  it('forwards only the skill name', () => {
    const result = (
      SkillTool.prototype.toAutoClassifierInput as (
        p: unknown,
      ) => Record<string, unknown>
    ).call({}, { skill: 'my-skill' });
    expect(result).toEqual({ skill: 'my-skill' });
  });

  // 【補足】モデルから呼べるコマンド（model-invocable command）の args は利用者入力をそのまま含み得るため、
  // 危険判定に必要なので分類器に渡す。
  it('forwards model-invocable command args when present', () => {
    const result = (
      SkillTool.prototype.toAutoClassifierInput as (
        p: unknown,
      ) => Record<string, unknown>
    ).call({}, { skill: 'my-skill', args: 'dangerous input' });
    expect(result).toEqual({
      skill: 'my-skill',
      args: 'dangerous input',
    });
  });
});

// AgentTool ──────────────────────────────────────────────────────────────
// 日本語: AgentTool（サブエージェント起動ツール）

describe('AgentTool.toAutoClassifierInput', () => {
  it('forwards full prompt and fork constraints', () => {
    // Regression guard: prior implementation truncated to 200 chars, which
    // hid attack payloads placed after character 200 from the classifier
    // while the sub-agent still received the full text. Same attack surface
    // as truncating a shell command.
    // 日本語: 退行防止。以前の実装は 200 文字に切り詰めていたため、200 文字目以降に置かれた攻撃コードが
    // 分類器からは見えないのに、サブエージェントは全文を受け取っていた。シェルコマンドを切り詰めるのと同じ攻撃面になる。
    const longPrompt = 'task instruction '.repeat(50);
    const result = (
      AgentTool.prototype.toAutoClassifierInput as (
        p: unknown,
      ) => Record<string, unknown>
    ).call(
      {},
      {
        description: 'short desc',
        prompt: longPrompt,
        subagent_type: 'fork',
        fork_turns: '3',
        fork_tools: ['read_file'],
      },
    );
    expect(result['subagent_type']).toBe('fork');
    expect(result['fork_turns']).toBe('3');
    expect(result['fork_tools']).toEqual(['read_file']);
    expect(result['prompt']).toBe(longPrompt);
    expect((result['prompt'] as string).length).toBe(longPrompt.length);
  });

  // 【補足】working_dir（サブエージェントの作業ディレクトリを別の worktree に付け替える指定）も渡す。
  // どこで動くかは安全判断に影響するため。
  it('includes working_dir so AUTO-mode classification can see the worktree rebind', () => {
    const result = (
      AgentTool.prototype.toAutoClassifierInput as (
        p: unknown,
      ) => Record<string, unknown>
    ).call(
      {},
      {
        description: 'review',
        prompt: 'review the diff',
        subagent_type: 'file-search',
        working_dir: '.qwen/tmp/review-pr-1',
      },
    );
    expect(result['working_dir']).toBe('.qwen/tmp/review-pr-1');
    expect(result['subagent_type']).toBe('file-search');
  });

  // 【補足】fork_profile（fork サブエージェントの権限プロファイル名）は渡すが、this に起動時スナップショット
  // （解決済みのツール一覧など）が無い場合は、fork_profile_tools 等の解決結果の項目は付かない。
  it('includes fork_profile when no resolved launch snapshot is available', () => {
    const result = (
      AgentTool.prototype.toAutoClassifierInput as (
        p: unknown,
      ) => Record<string, unknown>
    ).call(
      {},
      {
        description: 'research',
        prompt: 'inspect the implementation',
        subagent_type: 'fork',
        fork_profile: 'ro-research',
      },
    );
    expect(result['fork_profile']).toBe('ro-research');
    expect(result['fork_tools']).toBeUndefined();
    expect(result['fork_profile_tools']).toBeUndefined();
    expect(result['fork_profile_prompt_hint']).toBeUndefined();
  });
});
