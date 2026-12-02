/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/commands/batch-docs.ts（Batch ワークフローの
// 「文書変換」部分）の単体テスト。batch-workflow.ts が submit 時に使う
// freezeRequest / assembleRequests と、collect 時に使う parseOutputJsonl / classifyResult /
// deliverResult、およびトークン概算 estimateTokens を検証する。
// 重点は 3 つ: (1) リアルタイム（通常チャット）と同じ生成パラメーターを Batch でも再現すること、
// (2) プロジェクトルート外（../・絶対パス・シンボリックリンク）を読まない／書かないこと、
// (3) 結果は検証してから既存ファイルを上書きせずに配信すること。
// 実ファイルシステム上の一時ディレクトリ（root）を使って動作させる。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assembleRequests,
  AssemblyError,
  classifyResult,
  deliverResult,
  describeThinking,
  estimateTokens,
  freezeRequest,
  parseOutputJsonl,
  sha256,
} from './batch-docs.js';
import { validatePlan, type TaskItem } from './batch-task.js';

// 【補足】テスト共通の計画（plan）。validatePlan()（batch-task.ts、zod スキーマで検証）を通した
// 正規の BatchPlan で、中国語の docs/zh/intro.md を英訳して docs/en/intro.md に出す 1 項目を持つ。
const plan = validatePlan(
  {
    version: 1,
    name: 'translate',
    kind: 'document-transform',
    shared: {
      system: 'You translate documents.',
      instructions: 'Translate to English. Return only the document.',
    },
    items: [
      { id: 'intro', source: 'docs/zh/intro.md', target: 'docs/en/intro.md' },
    ],
  },
  'plan.json',
);

// 【補足】TaskItem（タスク台帳の 1 項目）を作るヘルパー。Partial<TaskItem> は全プロパティを
// 省略可能にした型で、必要なフィールドだけをスプレッド構文で上書きできる。
const item = (overrides: Partial<TaskItem> = {}): TaskItem => ({
  id: 'intro',
  source: 'docs/zh/intro.md',
  target: 'docs/en/intro.md',
  state: 'submitted',
  ...overrides,
});

let root: string;

// 【補足】各テストごとに一時ディレクトリをプロジェクトルートとして作り、元文書
// docs/zh/intro.md を置く。afterEach で丸ごと削除する。
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-docs-'));
  fs.mkdirSync(path.join(root, 'docs', 'zh'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'docs', 'zh', 'intro.md'),
    '# 介绍\n\n你好，世界。\n',
  );
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('assembleRequests', () => {
  // 【補足】1 項目から 1 つの Chat Completions リクエスト行が作られること。custom_id は
  // 「項目 ID#試行回数」、messages は system と「指示＋<document> で囲んだ元文書」の user、
  // 送信時の元文書ハッシュ（sourceSha256）と入力トークン概算が記録されることを確認する。
  it('builds a self-contained request per item with the source embedded', () => {
    const [request] = assembleRequests(plan, [item()], 1, root, 'qwen-plus');
    expect(request.customId).toBe('intro#1');
    const body = request.line['body'] as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('qwen-plus');
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: 'You translate documents.',
    });
    expect(body.messages[1].content).toContain('Translate to English.');
    expect(body.messages[1].content).toContain('# 介绍\n\n你好，世界。');
    expect(body.messages[1].content).toContain(
      '<document path="docs/zh/intro.md">',
    );
    expect(request.sourceSha256).toBe(sha256('# 介绍\n\n你好，世界。\n'));
    expect(request.inputTokens).toBeGreaterThan(0);
  });

  // 【補足】`../` でプロジェクト外を指す元文書パスは、読み込む前に AssemblyError で拒否すること。
  it('refuses a source path that escapes the project root', () => {
    expect(() =>
      assembleRequests(
        plan,
        [item({ source: '../../etc/passwd' })],
        1,
        root,
        'qwen-plus',
      ),
    ).toThrow(AssemblyError);
  });

  // 【補足】絶対パスの元文書も同様に拒否すること。
  it('refuses an absolute source path', () => {
    expect(() =>
      assembleRequests(
        plan,
        [item({ source: '/etc/passwd' })],
        1,
        root,
        'qwen-plus',
      ),
    ).toThrow(AssemblyError);
  });

  // 【補足】元文書が読めないときのエラーにパスが含まれること（正規表現の `.` は OS ごとの
  // パス区切り文字 / と \ のどちらにも一致させるため）。
  it('names the missing source when it cannot be read', () => {
    expect(() =>
      assembleRequests(
        plan,
        [item({ source: 'docs/zh/gone.md' })],
        1,
        root,
        'qwen-plus',
      ),
    ).toThrow(/docs.zh.gone\.md/);
  });

  // 【補足】プロジェクト内にあるがプロジェクト外を指すシンボリックリンクは、実パスで確認して
  // 拒否すること（秘密ファイルをアップロードしてしまうのを防ぐセキュリティ検証）。
  it('refuses a source that symlinks out of the project', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'do not upload');
      fs.symlinkSync(
        path.join(outside, 'secret.txt'),
        path.join(root, 'docs', 'zh', 'secret.md'),
      );
      expect(() =>
        assembleRequests(
          plan,
          [item({ source: 'docs/zh/secret.md' })],
          1,
          root,
          'qwen-plus',
        ),
      ).toThrow(/resolves outside the project root/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // 【補足】freezeRequest で固定したパラメーター（temperature・max_tokens・enable_thinking）が
  // 本文に入り、計画（plan）が明示した maxOutputTokens / enableThinking だけが上書きされること。
  // bodyOf は計画と固定済みリクエストから本文を取り出すローカルヘルパー。
  it('sends the frozen realtime parameters and lets the plan override only what it sets', () => {
    const request = freezeRequest({
      samplingParams: { temperature: 0.3, max_tokens: 2048 },
      extra_body: { enable_thinking: true },
    });
    const bodyOf = (p: typeof plan, r = request) =>
      assembleRequests(p, [item()], 1, root, 'qwen-plus', r)[0].line[
        'body'
      ] as Record<string, unknown>;
    expect(bodyOf(plan)).toMatchObject({
      model: 'qwen-plus',
      temperature: 0.3,
      max_tokens: 2048,
      enable_thinking: true,
    });
    expect(
      bodyOf({ ...plan, maxOutputTokens: 8192, enableThinking: false }),
    ).toMatchObject({ max_tokens: 8192, enable_thinking: false });
    // Nothing configured: nothing injected, the provider default applies.
    // 設定がなければ何も追加せず、プロバイダーの既定値を使う。
    expect(bodyOf(plan, freezeRequest(undefined))).not.toHaveProperty(
      'enable_thinking',
    );
  });
  // 【補足】段階指定（tiered）系モデルで、固定時は思考無効（reasoning_effort: 'none'）でも、
  // 計画が enableThinking: true なら本文から無効化指定が外れること。
  // また、本文の組み立てで固定済み request.params 自体は書き換わらない（コピーして使う）ことも確認する。
  it('enables tiered thinking when the frozen model settings disabled it', () => {
    const request = freezeRequest({ reasoning: false }, 'qwen3.8-max');
    const body = assembleRequests(
      { ...plan, enableThinking: true },
      [item()],
      1,
      root,
      'qwen3.8-max',
      request,
    )[0].line['body'];
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('enable_thinking');
    expect(request.params).toEqual({ reasoning_effort: 'none' });
  });
});

// 【補足】freezeRequest(): リアルタイムの生成設定から Batch 用パラメーターを固定する処理の検証。
// リアルタイム経路と同じ優先順位・同じ通信形式（wire shape）を再現できるかが焦点。
describe('freezeRequest', () => {
  // 【補足】思考無効の表現がモデル系列ごとに異なること（qwen3.8-max は reasoning_effort: 'none'、
  // qwen-plus は enable_thinking: false、gpt 系は何も送らず notes に「再現しない」と残す）。
  it('disables thinking in the wire shape realtime uses for the model', () => {
    // Tiered Qwen reads reasoning_effort; other Qwen models the switch.
    // 段階的な設定を持つ Qwen モデルは reasoning_effort を、他の Qwen モデルは有効・無効の切り替えを参照する。
    expect(freezeRequest({ reasoning: false }, 'qwen3.8-max').params).toEqual({
      reasoning_effort: 'none',
    });
    expect(freezeRequest({ reasoning: false }, 'qwen-plus').params).toEqual({
      enable_thinking: false,
    });
    // Other families have their own knobs: send nothing and say so.
    // 他のモデル系列には固有の設定があるため何も送らず、そのことを伝える。
    const gpt = freezeRequest({ reasoning: false }, 'gpt-5.4');
    expect(gpt.params).toEqual({});
    expect(gpt.notes.join()).toMatch(/not reproduced for gpt-5.4/);
  });

  // 【補足】固定パラメーターが max_completion_tokens を使っていれば、計画の出力上限もそのキーに
  // 書き、max_tokens は併記しないこと（両方あると拒否するエンドポイントがあるため）。
  it('writes the output limit under the budget key the frozen params use', () => {
    const [request] = assembleRequests(
      { ...plan, maxOutputTokens: 4096 },
      [item()],
      1,
      root,
      'gpt-5.4',
      freezeRequest({ samplingParams: { max_completion_tokens: 1024 } }),
    );
    const body = request.line['body'] as Record<string, unknown>;
    expect(body['max_completion_tokens']).toBe(4096);
    expect(body).not.toHaveProperty('max_tokens');
  });

  // 【補足】samplingParams と extra_body をそのまま統合し（extra_body が後勝ち）、
  // null の値（top_k: null）は送らないこと。
  it('sends samplingParams and extra_body verbatim, as realtime does', () => {
    const { params } = freezeRequest({
      samplingParams: {
        temperature: 0.2,
        max_tokens: 1000,
        thinking_budget: 512,
        top_k: null,
      },
      extra_body: { temperature: 0.7, reasoning_effort: 'low' },
    });
    expect(params).toEqual({
      temperature: 0.7,
      max_tokens: 1000,
      thinking_budget: 512,
      reasoning_effort: 'low',
    });
  });

  // 【補足】思考必須モデル（thinkingMandatory）では、extra_body に思考無効の指定があっても
  // 取り除き、notes に「無効にできない」と記録すること。
  it('removes a disabling effort from thinking-mandatory models', () => {
    const request = freezeRequest(
      {
        thinkingMandatory: true,
        extra_body: { reasoning_effort: 'none' },
      },
      'qwen3.8-max',
    );
    expect(request.params).not.toHaveProperty('reasoning_effort');
    expect(request.notes.join()).toMatch(/cannot be disabled/);
  });

  // 【補足】enable_thinking の決まり方がリアルタイムと同じ優先順位になること。
  it('resolves the thinking switch with the realtime precedence', () => {
    // extra_body is merged last on the realtime wire, so it wins.
    // リアルタイム経路では extra_body を最後に統合するので、その値が優先される。
    expect(
      freezeRequest({
        samplingParams: { enable_thinking: false },
        extra_body: { enable_thinking: true },
      }).params['enable_thinking'],
    ).toBe(true);
    expect(
      freezeRequest({ extra_body: { enable_thinking: true } }).params[
        'enable_thinking'
      ],
    ).toBe(true);
    expect(
      freezeRequest({ reasoning: false }, 'qwen-plus').params[
        'enable_thinking'
      ],
    ).toBe(false);
  });

  // 【補足】reasoning: false は extra_body.enable_thinking: true より優先されること
  // （qwen-plus は enable_thinking: false、tiered 系は reasoning_effort: 'none' になる）。
  it('lets a disabled reasoning beat a preset that enables thinking', () => {
    // The ModelStudio presets carry `extra_body.enable_thinking: true`, and
    // realtime applies `reasoning: false` only after merging extra_body — so
    // there the switch ends up off. Freezing the preset verbatim instead
    // bills thinking tokens the user turned off.
    // ModelStudio のプリセットには extra_body.enable_thinking: true があるが、リアルタイム経路では extra_body の統合後に reasoning: false を適用するので思考は無効になる。
    // プリセットをそのまま固定すると利用者が無効にした思考トークンが課金されてしまう。
    const preset = {
      extra_body: { enable_thinking: true },
      reasoning: false as const,
    };
    expect(freezeRequest(preset, 'qwen-plus').params['enable_thinking']).toBe(
      false,
    );
    const tiered = freezeRequest(preset, 'qwen3.8-max').params;
    expect(tiered['reasoning_effort']).toBe('none');
    expect(tiered).not.toHaveProperty('enable_thinking');
  });

  // 【補足】思考必須モデルでは reasoning: false でも無効化パラメーターを送らず、
  // thinkingMandatory フラグを結果に引き継ぎ、notes に理由を残すこと。
  it('never disables thinking on a thinking-mandatory model', () => {
    const frozen = freezeRequest({
      reasoning: false,
      thinkingMandatory: true,
    });
    expect(frozen.params).not.toHaveProperty('enable_thinking');
    expect(frozen.thinkingMandatory).toBe(true);
    expect(frozen.notes.join()).toMatch(/cannot be disabled/);
  });

  // 【補足】reasoning.effort（思考の強度）を Batch で再現できないときは、推測で値を入れず notes に残し、
  // 表示（describeThinking）は「provider default」になること。
  it('reports a reasoning effort it cannot reproduce instead of guessing', () => {
    const frozen = freezeRequest({ reasoning: { effort: 'high' } });
    expect(frozen.params).not.toHaveProperty('enable_thinking');
    expect(frozen.notes.join()).toMatch(/not reproduced/);
    expect(describeThinking(frozen)).toBe('thinking: provider default');
  });
});

// 【補足】parseOutputJsonl(): プロバイダーが返す結果ファイル（JSONL: 1 行 1 JSON）の解析。
// 空行は無視し、壊れた行はハンドラーがなければ行番号付きで例外、あれば報告してスキップする。
describe('parseOutputJsonl', () => {
  it('parses lines and skips blanks', () => {
    const lines = parseOutputJsonl(
      '{"custom_id":"a#1"}\n\n{"custom_id":"b#1"}\n',
    );
    expect(lines).toHaveLength(2);
  });

  it('names the offending line on bad JSON', () => {
    expect(() => parseOutputJsonl('{"ok":1}\nnot json')).toThrow(/line 2/);
  });

  it('reports and skips a bad line when given a handler', () => {
    const bad: string[] = [];
    const lines = parseOutputJsonl('{"ok":1}\nnot json\n{"ok":2}', (m) =>
      bad.push(m),
    );
    expect(lines).toHaveLength(2);
    expect(bad).toEqual([expect.stringMatching(/line 2/)]);
  });
});

// 【補足】classifyResult(): 結果 1 行を「配信してよい（ok）」か「失敗（failed）」かに分類する。
// HTTP 200 でも、出力切れ・ツール呼び出し・空の本文は成果物として使えないので failed にする。
// okBody は正常な Chat Completions 応答本文を作るヘルパー。
describe('classifyResult', () => {
  const okBody = (content: string, finish = 'stop') => ({
    choices: [
      { finish_reason: finish, message: { role: 'assistant', content } },
    ],
  });

  // 【補足】finish_reason: 'stop' で本文がある正常応答は ok。
  it('accepts a complete completion', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: { status_code: 200, body: okBody('# Intro\n') },
    });
    expect(verdict).toEqual({ kind: 'ok', content: '# Intro\n' });
  });

  it('delivers the completion verbatim, including meaningful whitespace', () => {
    // An indented Markdown code block loses its indent under trim(), and the
    // trailing newline is part of the generated file.
    // trim() を適用するとインデント付き Markdown コードブロックの字下げが消える。
    // 末尾の改行も生成するファイルの一部。
    const doc = '# Intro\n\n    indented code line\n';
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: { status_code: 200, body: okBody(doc) },
    });
    expect(verdict).toEqual({ kind: 'ok', content: doc });
  });

  // 【補足】リクエスト単位のステータスが 200 以外（429 など）なら failed。
  it('rejects a non-200 request status', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: { status_code: 429, body: { error: 'slow down' } },
    });
    expect(verdict.kind).toBe('failed');
  });

  // 【補足】行に error フィールドがある（プロバイダー側エラー）なら failed。
  it('rejects provider-level errors', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      error: { message: 'boom' },
    });
    expect(verdict.kind).toBe('failed');
  });

  // 【補足】出力上限で途中切れ（finish_reason=length）なら failed で truncated: true。
  // if で verdict.kind を絞り込むのは、ユニオン型の型ガード（failed のときだけ reason を参照できる）。
  it('rejects truncated output (finish_reason=length)', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: { status_code: 200, body: okBody('# Intro', 'length') },
    });
    expect(verdict.kind).toBe('failed');
    if (verdict.kind === 'failed') {
      expect(verdict.reason).toMatch(/truncated/);
      expect(verdict.truncated).toBe(true);
    }
  });

  // 【補足】モデルがツール呼び出しを返したら failed（このワークフローはツールを実行しない）。
  it('rejects tool calls — this workflow executes none of them', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: {
        status_code: 200,
        body: {
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '# Intro', tool_calls: [{ id: 'x' }] },
            },
          ],
        },
      },
    });
    expect(verdict.kind).toBe('failed');
    if (verdict.kind === 'failed') expect(verdict.reason).toMatch(/tool calls/);
  });

  // 【補足】tool_calls が空配列なら呼び出しなしとみなして ok。
  it('accepts an empty tool_calls array', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: {
        status_code: 200,
        body: {
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '# Intro', tool_calls: [] },
            },
          ],
        },
      },
    });
    expect(verdict).toEqual({ kind: 'ok', content: '# Intro' });
  });

  // 【補足】本文が空白だけなら failed。
  it('rejects empty content', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: { status_code: 200, body: okBody('   ') },
    });
    expect(verdict.kind).toBe('failed');
  });

  // 【補足】コードフェンス ``` の数が奇数でも ok。途中切れの判定は finish_reason だけで行い、
  // 本文の形から推測しないことを確認する。
  it('accepts content with an odd number of ``` (truncation is finish_reason)', () => {
    const verdict = classifyResult({
      custom_id: 'a#1',
      response: {
        status_code: 200,
        body: okBody('Type ``` on its own line to open a fence.\n'),
      },
    });
    expect(verdict.kind).toBe('ok');
  });
});

// 【補足】deliverResult(): 検証済みの結果を出力先ファイルに書き込む処理。
// 「上書きしない」が契約で、問題があれば held（保留）として理由を返す。
// 元文書が送信時から変わっていないか（sha256 比較）、出力先がプロジェクト内かも確認する。
describe('deliverResult', () => {
  const content = '# Intro\n\nHello, world.\n';
  const sourceHash = sha256('# 介绍\n\n你好，世界。\n');

  // 【補足】出力先が無ければ作成して delivered。一時ファイル等のゴミが残らないことも確認する。
  it('writes a new target and reports delivery', () => {
    const outcome = deliverResult(item(), content, root, sourceHash);
    expect(outcome.kind).toBe('delivered');
    expect(
      fs.readFileSync(path.join(root, 'docs', 'en', 'intro.md'), 'utf8'),
    ).toBe(content);
    expect(fs.readdirSync(path.join(root, 'docs', 'en'))).toEqual(['intro.md']);
  });

  // 【補足】存在確認の後、書き込みまでの間に出力先が作られた競合（TOCTOU）でも上書きしないこと。
  // existsSync をスパイで「存在しない」と嘘をつかせ、排他的書き込み（'wx' フラグ）で弾かれることを確認する。
  it('holds instead of overwriting a target that appears while delivering', () => {
    const target = path.join(root, 'docs', 'en', 'intro.md');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'written meanwhile');
    const realExists = fs.existsSync;
    // The target shows up between the existence check and the write.
    // 存在確認から書き込みまでの間に保存先のファイルが作られる。
    const exists = vi
      .spyOn(fs, 'existsSync')
      .mockImplementation((p) => p !== target && realExists(p));
    try {
      const outcome = deliverResult(item(), content, root, sourceHash);
      expect(outcome.kind).toBe('held');
      expect(fs.readFileSync(target, 'utf8')).toBe('written meanwhile');
    } finally {
      exists.mockRestore();
    }
  });

  // 【補足】同じ内容が既にあれば delivered（collect を再実行しても同じ結果＝冪等）。
  it('is idempotent: an identical existing target still counts as delivered', () => {
    deliverResult(item(), content, root, sourceHash);
    const outcome = deliverResult(item(), content, root, sourceHash);
    expect(outcome.kind).toBe('delivered');
  });

  // 【補足】書き込みの途中で失敗（ENOSPC）した場合、自分が作った不完全なファイルを削除してから
  // 例外を投げること。writeFileSync をスパイして、出力先にだけ途中まで書いて失敗させる。
  it('removes its own partial write when the write fails after creating the file', () => {
    const target = path.join(root, 'docs', 'en', 'intro.md');
    const writeFileSync = fs.writeFileSync.bind(fs);
    // A write that fails after O_CREAT (disk full mid-write) leaves a
    // truncated file; delivered as-is it would wedge the target as a
    // phantom "different content" conflict on every later collect.
    // O_CREAT で作成した後にディスクが満杯になるなどして書き込みが失敗すると、ファイルが不完全なまま残る。
    // これを配信済みとみなすと、以降の回収で毎回「内容が異なる」という見かけ上の競合が起き、先へ進めなくなる。
    const write = vi
      .spyOn(fs, 'writeFileSync')
      .mockImplementation((file, data, options) => {
        if (file === target) {
          writeFileSync(file, '# truncated');
          const error = new Error('ENOSPC: no space left on device, write');
          (error as NodeJS.ErrnoException).code = 'ENOSPC';
          throw error;
        }
        return writeFileSync(file, data, options);
      });
    try {
      expect(() => deliverResult(item(), content, root, sourceHash)).toThrow(
        /ENOSPC/,
      );
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      write.mockRestore();
    }
  });

  // 【補足】出力先に別内容（利用者の編集など）があれば held とし、既存ファイルを変えないこと。
  it('holds when the target exists with different content', () => {
    fs.mkdirSync(path.join(root, 'docs', 'en'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'en', 'intro.md'), 'user edits');
    const outcome = deliverResult(item(), content, root, sourceHash);
    expect(outcome.kind).toBe('held');
    if (outcome.kind === 'held')
      expect(outcome.reason).toMatch(/already exists/);
    expect(
      fs.readFileSync(path.join(root, 'docs', 'en', 'intro.md'), 'utf8'),
    ).toBe('user edits');
  });

  // 【補足】送信後に元文書が変わっていれば（ハッシュ不一致）held。古い入力の変換結果を書かない。
  it('holds when the source changed after submission', () => {
    const outcome = deliverResult(item(), content, root, sha256('different'));
    expect(outcome.kind).toBe('held');
    if (outcome.kind === 'held') expect(outcome.reason).toMatch(/changed/);
  });

  // 【補足】元文書が削除されていれば held。
  it('holds when the source vanished', () => {
    fs.rmSync(path.join(root, 'docs', 'zh', 'intro.md'));
    const outcome = deliverResult(item(), content, root, sourceHash);
    expect(outcome.kind).toBe('held');
    if (outcome.kind === 'held')
      expect(outcome.reason).toMatch(/no longer readable/);
  });

  // 【補足】出力先が `../` でプロジェクト外を指す場合は held。
  it('refuses a target that escapes the project root', () => {
    const outcome = deliverResult(
      item({ target: '../outside.md' }),
      content,
      root,
      sourceHash,
    );
    expect(outcome.kind).toBe('held');
  });

  // 【補足】出力先ディレクトリがプロジェクト外へのシンボリックリンクなら held とし、外部に書かないこと。
  it('refuses a target whose directory symlinks out of the project', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-outside-'));
    try {
      fs.symlinkSync(outside, path.join(root, 'linked'));
      const outcome = deliverResult(
        item({ target: 'linked/out.md' }),
        content,
        root,
        sourceHash,
      );
      expect(outcome.kind).toBe('held');
      if (outcome.kind === 'held') expect(outcome.reason).toMatch(/outside/);
      expect(fs.existsSync(path.join(outside, 'out.md'))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // 【補足】output → .qwen のように、通常のパスに見えて実体が隠しディレクトリ（設定置き場）を
  // 指すリンク経由の出力は、子ディレクトリを作る前に held にすること
  // （batch-task.ts の targetProblem() が隠しパスへの書き込みを禁止している）。
  // 'junction' は Windows 用のリンク種別指定で、他 OS では無視される。
  it('holds a visible symlink into a hidden directory before creating children', () => {
    fs.mkdirSync(path.join(root, '.qwen'));
    fs.symlinkSync(
      path.join(root, '.qwen'),
      path.join(root, 'output'),
      'junction',
    );
    const outcome = deliverResult(
      item({ target: 'output/new/settings.json' }),
      content,
      root,
      sourceHash,
    );
    expect(outcome).toMatchObject({
      kind: 'held',
      reason: expect.stringContaining('hidden path'),
    });
    expect(fs.existsSync(path.join(root, '.qwen', 'new'))).toBe(false);
  });

  it('holds without creating directories outside a symlinked parent', () => {
    // `linked/new/` does not exist yet: containment must be proven at the
    // nearest existing ancestor before mkdir creates anything outside.
    // linked/new/ はまだ存在しないので、mkdir の前に一番近い既存の祖先ディレクトリがプロジェクト内にあることを確認する。
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-outside-'));
    try {
      fs.symlinkSync(outside, path.join(root, 'linked'));
      const outcome = deliverResult(
        item({ target: 'linked/new/out.md' }),
        content,
        root,
        sourceHash,
      );
      expect(outcome.kind).toBe('held');
      if (outcome.kind === 'held') expect(outcome.reason).toMatch(/outside/);
      expect(fs.existsSync(path.join(outside, 'new'))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

// 【補足】estimateTokens(): 予算見積もり用の概算トークン数。最低 1 を返し、入力が増えれば増える。
// ラテン文字は約 4 文字/トークン、CJK（中日韓）文字はより密な約 1.5 文字/トークンで数える。
describe('estimateTokens', () => {
  it('grows with input and never returns zero', () => {
    expect(estimateTokens('')).toBe(1);
    expect(estimateTokens('abcd')).toBeGreaterThanOrEqual(1);
    expect(estimateTokens('a'.repeat(300))).toBeGreaterThan(
      estimateTokens('a'.repeat(3)),
    );
  });

  it('counts CJK text at its own, denser rate', () => {
    expect(estimateTokens('a'.repeat(300))).toBe(75);
    expect(estimateTokens('中'.repeat(300))).toBe(200);
  });
});
