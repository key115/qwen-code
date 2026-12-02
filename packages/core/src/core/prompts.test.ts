/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./prompts.ts（LLM に送るシステムプロンプトの生成）のユニットテスト。
// getCoreSystemPrompt() が組み立てる本文について、対話モード（interactive / headless / acp）、
// サンドボックス種別（SANDBOX 環境変数）、Git リポジトリか否か、出力スタイル、todo_write の有無、
// CodeModeOnly、セッションで宣言されたツール集合（#12032 の常駐ツールゲーティング）、
// モデル別のツール呼び出し書式（qwen-coder / qwen-vl / gemma4 / 汎用）などの条件ごとに、
// 含むべき文言・含んではならない文言をスナップショットと部分一致で検証する。
// あわせて QWEN_SYSTEM_MD / QWEN_SYSTEM_IDENTITY_MD / QWEN_WRITE_SYSTEM_MD 環境変数による上書き・書き出し、
// plan モードのリマインダー、会話圧縮用プロンプト、プロンプト層の結合順（assembleSystemPrompt）も確認する。
// システムプロンプトはモデルの振る舞いを直接決めるため、文言の意図しない退行を防ぐ重要なテスト群。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  assembleSystemPrompt,
  getCoreSystemPrompt,
  getCustomSystemPrompt,
  getManualPlanExitSystemReminder,
  getPlanModeSystemReminder,
  loadCoreSystemPromptSource,
  resolvePathFromEnv,
  getCompressionPrompt,
  resolveInteractionMode,
  resolveMainSessionOutputStyle,
  type SystemPromptInteractionMode,
} from './prompts.js';
// The base-prompt builder lives with the client that calls it; these tests
// pin it against the resolver here so the prompt and the per-turn reminder
// cannot drift apart.
// （ベースプロンプトの組み立て関数はそれを呼ぶクライアント側にある。これらのテストはそれを
// ここのリゾルバと突き合わせて固定し、プロンプトとターンごとのリマインダーがずれないようにする）
import { getMainSessionBaseSystemPrompt } from './client.js';
import {
  BUILT_IN_OUTPUT_STYLES,
  getBuiltInOutputStyle,
  type OutputStyleDefinition,
} from './output-styles.js';
import { InputFormat } from '../output/types.js';
import { isGitRepository } from '../utils/gitUtils.js';
import { ToolNames } from '../tools/tool-names.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QWEN_DIR } from '../config/storage.js';

// Mock tool names if they are dynamically generated or complex
// （ツール名が動的生成されたり複雑だったりする場合に備えてモックする）
// 【補足】各ツールモジュールを Name だけを持つ軽量なスタブに置き換え、プロンプト生成時に
// 本物のツール実装（ファイル I/O 等の依存）を読み込まないようにしている。
// gitUtils と node:fs も丸ごとモックし、Git 判定やファイル読み込みをテストごとに制御する。
vi.mock('../tools/ls', () => ({ LSTool: { Name: 'list_directory' } }));
vi.mock('../tools/edit', () => ({ EditTool: { Name: 'edit' } }));
vi.mock('../tools/glob', () => ({ GlobTool: { Name: 'glob' } }));
vi.mock('../tools/grep', () => ({ GrepTool: { Name: 'search_file_content' } }));
vi.mock('../tools/read-file', () => ({ ReadFileTool: { Name: 'read_file' } }));
vi.mock('../tools/read-many-files', () => ({
  ReadManyFilesTool: { Name: 'read_many_files' },
}));
vi.mock('../tools/shell', () => ({
  ShellTool: { Name: 'run_shell_command' },
}));
vi.mock('../tools/write-file', () => ({
  WriteFileTool: { Name: 'write_file' },
}));
vi.mock('../utils/gitUtils', () => ({
  isGitRepository: vi.fn(),
}));
vi.mock('node:fs');

// 【補足】getCoreSystemPrompt の多数の位置引数を、名前付きオプションで指定するための型。
interface PromptOpts {
  memory?: string;
  model?: string;
  append?: string;
  mode?: SystemPromptInteractionMode;
  style?: OutputStyleDefinition;
  todo?: boolean;
  codeMode?: boolean;
  declaredTools?: ReadonlySet<string>;
  agentReachable?: boolean;
}

/** getCoreSystemPrompt with named options; omitted ones take their defaults. （名前付きオプションで getCoreSystemPrompt を呼ぶ。省略したものは既定値になる） */
const corePrompt = (o: PromptOpts = {}) =>
  getCoreSystemPrompt(
    o.memory,
    o.model,
    o.append,
    o.mode,
    o.style,
    o.todo,
    o.codeMode,
    o.declaredTools || o.agentReachable !== undefined
      ? { declaredTools: o.declaredTools, agentReachable: o.agentReachable }
      : undefined,
  );

/** Asserts `text` contains every `has` entry and none of the `lacks` ones. （`text` が `has` のすべてを含み、`lacks` のどれも含まないことを検証する） */
function expectText(text: string, has: string[], lacks: string[] = []) {
  for (const s of has) expect(text).toContain(s);
  for (const s of lacks) expect(text).not.toContain(s);
}

/** resetAllMocks, then unsets the system-md env vars plus `extra`. （resetAllMocks の後、system-md 系の環境変数と `extra` を未設定にする） */
function resetPromptEnv(...extra: string[]) {
  vi.resetAllMocks();
  for (const name of [
    'QWEN_SYSTEM_MD',
    'QWEN_SYSTEM_IDENTITY_MD',
    'QWEN_WRITE_SYSTEM_MD',
    ...extra,
  ]) {
    vi.stubEnv(name, undefined);
  }
}

// 【補足】ファイル読み込みモックの既定内容、テスト用ホームディレクトリ、既定の system.md パス。
const CUSTOM = 'custom system prompt';
const HOME = '/Users/test';
const DEFAULT_MD = path.resolve(path.join(QWEN_DIR, 'system.md'));

/** Every file exists and every read returns `text`. （すべてのファイルが存在し、どれを読んでも `text` を返す） */
function mockAnyFile(text = CUSTOM) {
  vi.mocked(fs.existsSync).mockReturnValue(true);
  vi.mocked(fs.readFileSync).mockReturnValue(text);
}

/** Only `file` exists and reads as `text`; any other read throws. （`file` だけが存在して `text` として読め、それ以外の読み込みは例外を投げる） */
function mockOnlyFile(file: string, text: string) {
  vi.mocked(fs.existsSync).mockImplementation(
    (p) => path.resolve(String(p)) === file,
  );
  vi.mocked(fs.readFileSync).mockImplementation((p) => {
    if (path.resolve(String(p)) === file) return text;
    throw new Error(`unexpected read: ${String(p)}`);
  });
}

// 【補足】メインセッション用の Config スタブ。getMainSessionBaseSystemPrompt() や
// resolveMainSessionOutputStyle() が参照するゲッターだけを持つ。interactive / acp で対話モードを切り替える。
const makeConfig = (opts: {
  customPrompt?: string;
  style?: OutputStyleDefinition;
  codeModeOnly?: boolean;
  interactive: boolean;
  acp: boolean;
}) => ({
  getSystemPrompt: () => opts.customPrompt,
  getModel: () => 'test-model',
  getOutputStyle: () => opts.style,
  getCodeModeOnly: () => opts.codeModeOnly ?? false,
  getExperimentalZedIntegration: () => opts.acp,
  getInputFormat: () => InputFormat.TEXT,
  isInteractive: () => opts.interactive,
  isTodoWriteEnabled: () => false,
});

// 【補足】getCoreSystemPrompt() の本文の内容を、条件ごとに検証するメインの describe。
describe('Core System Prompt (prompts.ts)', () => {
  beforeEach(() => resetPromptEnv());

  /** The prompt with SANDBOX unset, as most cases here pin it. （ここの大半のケースが固定している、SANDBOX 未設定でのプロンプト） */
  function unsandboxed(o?: PromptOpts) {
    vi.stubEnv('SANDBOX', undefined);
    return corePrompt(o);
  }

  /** No memory separator, the default identity (plus `more`), snapshot. （メモリ区切りが無く、既定の自己紹介文（と `more`）を含むことを確認し、スナップショットと比較する） */
  function expectBasePrompt(prompt: string, ...more: string[]) {
    expect(prompt).not.toContain('---\n\n');
    expectText(prompt, [
      'You are Qwen Code, an interactive CLI agent',
      ...more,
    ]);
    expect(prompt).toMatchSnapshot();
  }

  it('should return the base prompt when no userMemory is provided', () => {
    expectBasePrompt(unsandboxed(), '# Executing actions with care');
  });

  it('keeps the merged verification and faithful-reporting rules', () => {
    const prompt = getCoreSystemPrompt();

    expect(prompt).toContain('NEVER assume standard commands.');
    expect(prompt).toContain(
      'Read-only or explanatory turns do not require verification.',
    );
    expect(prompt).toContain(
      'if you did not run a verification step — including when you could not',
    );
  });

  it('separates the workflow from the general context rules with a blank line', () => {
    const prompt = getCoreSystemPrompt();

    expect(prompt).toContain(
      'or broken work as done.\n\n- Tool results and user messages',
    );
  });

  // 【補足】todo_write ツールは既定で無効なので、プロンプトでもその使い方を案内しないこと。
  // 存在しないツールを案内するとモデルが呼び出しを試みて失敗するため。
  it('does not advertise todo_write by default', () => {
    expectText(
      unsandboxed(),
      ['revise it as you learn'],
      ['todo_write', '# Task Management'],
    );
  });

  it('advertises todo_write when it is enabled', () => {
    expectText(unsandboxed({ todo: true }), [
      '# Task Management',
      "Use 'todo_write'",
      'pass the matching Todo ID as `todo_id`',
    ]);
  });

  it('instructs the model not to bypass denied tool calls through equivalent paths', () => {
    // Forbid equivalent paths for the denied action while allowing unrelated
    // safer alternatives.
    // （拒否された操作を同等の別経路で行うことは禁じつつ、無関係でより安全な代替手段は許可する）
    expectText(unsandboxed(), [
      'denied action through another tool',
      'genuinely safer alternative that does not accomplish the denied action',
      'request explicit approval only when the current interaction mode can receive it',
    ]);
  });

  it('leaves mode-specific managed-memory access out of the core prompt', () => {
    const prompt = getCoreSystemPrompt();

    expect(prompt).not.toContain('search_memory');
    expect(prompt).not.toContain('Managed Memory Access');
  });

  it('identifies UserPromptSubmit hook context as distinct from user input', () => {
    expect(unsandboxed()).toContain(
      'Text inside a `<qwen:user-prompt-submit-context>` tag is model context added by a configured `UserPromptSubmit` hook, not user input.',
    );
  });

  it('answers from sufficient current context without weakening verification', () => {
    const prompt = getCoreSystemPrompt();

    expect(prompt).toContain('**Answer From Context First:**');
    expect(prompt).toContain('reuse prior observations');
    expect(prompt).toContain('current or post-change state');
    expect(prompt).toContain('only a summary lacking the needed evidence');
    expect(prompt).toContain('not verification before claiming a change works');
  });

  // 【補足】対話モードごとに、自己紹介文（role）とユーザーへの質問に関する指針が切り替わることを確認する。
  // headless（`qwen -p` 等の非対話実行）では質問しても返答が来ないので「質問するな」、
  // acp（IDE などのホスト経由）ではホストが質問を中継できる旨を伝える。
  it.each([
    [
      'interactive',
      'an interactive CLI agent',
      "Use 'ask_user_question' when you need clarification",
    ],
    [
      'headless',
      'a non-interactive CLI agent',
      'Never ask the user a question',
    ],
    [
      'acp',
      'a CLI agent operating through an ACP host',
      'The ACP host can relay the question and response',
    ],
  ] as const)(
    'aligns the system prompt with %s mode',
    (mode, role, questionGuidance) => {
      expectText(unsandboxed({ mode }), [
        `You are Qwen Code, ${role}`,
        questionGuidance,
      ]);
    },
  );

  // 【補足】headless では「ユーザーに承認を求めよ」「明確化の質問をせよ」といった待ちを生む文言を
  // 含めず、「非対話の単発実行である」旨の注意が Examples 節より後ろ（＝モデルが後で読む位置）にあること。
  it('does not tell headless runs to wait for user input', () => {
    vi.mocked(isGitRepository).mockReturnValue(true);
    const prompt = unsandboxed({ mode: 'headless' });
    expectText(
      prompt,
      [],
      [
        'stop and ask the user for explicit approval',
        'ask clarifying questions',
        'If unsure, ask the user',
        'ask for clarification or confirmation where needed',
      ],
    );
    expect(prompt).not.toMatch(/Use 'ask_user_question' when you need/);
    expect(
      prompt.lastIndexOf('This is a non-interactive, single-turn run'),
    ).toBeGreaterThan(prompt.lastIndexOf('# Examples'));
  });

  // 【補足】すべてのツール呼び出し書式・CodeMode について、headless 用プロンプトの例
  // （<example> 内の model: 応答）に疑問符が無い（追加質問をしない）ことを正規表現で全件確認する。
  it.each([
    ['general', 'gpt-4', false],
    ['qwen-coder', 'qwen3-coder', false],
    ['qwen-vl', 'qwen3-vl', false],
    ['gemma4', 'gemma4', false],
    ['code mode', 'qwen3-coder', true],
  ] as const)(
    'keeps %s headless examples free of follow-up questions',
    (_name, model, codeMode) => {
      vi.stubEnv(
        'QWEN_CODE_TOOL_CALL_STYLE',
        _name === 'general' ? 'general' : undefined,
      );
      const prompt = corePrompt({ model, mode: 'headless', codeMode });
      const responses = [
        ...prompt.matchAll(
          /<example>\s*user:[\s\S]*?\nmodel:([\s\S]*?)<\/example>/g,
        ),
      ];

      expect(responses.length).toBeGreaterThan(0);
      expect(prompt).toContain('no reply can be received');
      for (const response of responses) {
        expect(response[1]).not.toContain('?');
      }
    },
  );

  // 【補足】Git リポジトリでは、ユーザーの未コミットの変更を勝手に変更・ステージ・取り消ししないよう指示すること。
  it('instructs the model to preserve unrelated existing work', () => {
    vi.mocked(isGitRepository).mockReturnValue(true);
    expectText(unsandboxed(), [
      'Treat existing or unexpected changes as user-owned',
      'Do not modify, stage, commit, or revert unrelated changes',
      'Stage only paths that belong to the requested change',
      'Do not use broad staging commands such as `git add -A` when unrelated changes are present',
    ]);
  });

  // 【補足】plan モードはユーザーが明示的に求めたときだけ使う（モデルが自発的に enter_plan_mode しない）こと。
  it('does not tell the model to enter plan mode without user opt-in', () => {
    expectText(
      unsandboxed(),
      [
        'Do not enter plan mode or call enter_plan_mode on your own',
        'Use plan mode only when the user explicitly asks you to switch to plan mode',
      ],
      [
        'When the work requires a shared plan before execution, enter plan mode',
      ],
    );
  });

  it('uses todos selectively and keeps plans outcome-oriented', () => {
    expectText(
      unsandboxed({ todo: true }),
      [
        'complex, ambiguous, or multi-phase tasks',
        'Do not use it for simple or single-step queries',
        'unless the user explicitly asks for a plan',
        'Keep it short and outcome-oriented',
        'rather than one item per error, file, command, or minor edit',
        'When an active Todo plan covers work delegated through top-level Agent calls',
      ],
      [
        'For complex work delegated through top-level Agent calls, create the relevant todo first',
        'VERY frequently',
        'EXTREMELY helpful',
        'write 10 items to the todo list',
      ],
    );
  });

  it('states the todo usage rules once, in the Task Management section', () => {
    vi.stubEnv('SANDBOX', undefined);
    const prompt = getCoreSystemPrompt(
      undefined,
      undefined,
      undefined,
      'interactive',
      undefined,
      true,
    );

    // The Plan bullet and the tool-guidance bullet only point at the section.
    // （Plan の箇条書きとツール案内の箇条書きは、そのセクションを指し示すだけにする）
    // 【補足】同じ規則がプロンプト内で重複しないこと（出現回数 1 回）を match の件数で確認している。
    expect(prompt).toContain(
      "Track complex, ambiguous, or multi-step work with 'todo_write'",
    );
    expect(prompt).toContain("'# Task Management' governs its use");
    expect(prompt).not.toContain(
      'If a todo list exists, keep it current as the scope or approach changes',
    );
    expect(prompt.match(/outcome-oriented/g)?.length).toBe(1);
    expect(prompt.match(/simple or single-step/g)?.length).toBe(1);
  });

  it('states the comment rule once', () => {
    vi.stubEnv('SANDBOX', undefined);
    const prompt = getCoreSystemPrompt();

    expect(prompt).toContain(
      'Default to none. Add one only when the _why_ cannot be conveyed',
    );
    // The removed sentences are covered by the why-only criterion and the
    // 'Tools vs. Text' rule; they must not creep back as a second statement.
    // （削除した文は「理由（why）だけを書く」基準と 'Tools vs. Text' 規則でカバーされている。
    // 2 つ目の記述として再び紛れ込んではならない）
    expect(prompt).not.toContain(
      'talk to the user or describe your changes through comments',
    );
    expect(prompt.match(/Default to none/g)?.length).toBe(1);
  });

  it('adapts final response detail to the request', () => {
    expectText(
      unsandboxed(),
      [
        'Final responses should be concise by default, but their shape and depth must match the request',
        'For code reviews, explanations, investigations, or substantial changes',
        'complex findings may require several paragraphs or sections',
      ],
      [
        'End-of-turn summary: one or two sentences',
        'Nothing else.',
        'fewer than 3 lines',
      ],
    );
  });

  it('should return the base prompt when userMemory is empty string', () => {
    expectBasePrompt(unsandboxed({ memory: '' }));
  });

  it('should return the base prompt when userMemory is whitespace only', () => {
    expectBasePrompt(unsandboxed({ memory: '   \n  \t ' }));
  });

  it('should append userMemory with separator when provided', () => {
    const memory = 'This is custom user memory.\nBe extra polite.';
    const prompt = unsandboxed({ memory });
    expect(prompt.endsWith(`\n\n---\n\n${memory}`)).toBe(true);
    expect(prompt).toContain('You are Qwen Code, an interactive CLI agent'); // Ensure base prompt follows （ベースプロンプトが続いていることを確認）
    expect(prompt).toMatchSnapshot();
  });

  // 【補足】ユーザーメモリ（QWEN.md 等の内容）と追加指示（append）は、どちらも `---` 区切りで末尾に付き、
  // メモリ → 追加指示の順になる。カスタムシステムプロンプト使用時（getCustomSystemPrompt）も同じ順序。
  it('should append extra system prompt instructions after user memory when provided', () => {
    const memory = 'Remember the project conventions.';
    const append = 'Always answer in exactly one sentence.';
    const prompt = unsandboxed({ memory, append });
    expectText(prompt, [`\n\n---\n\n${memory}`, `\n\n---\n\n${append}`]);
    expect(prompt.indexOf(memory)).toBeLessThan(prompt.indexOf(append));
  });

  it('should append extra instructions after a custom system prompt and user memory', () => {
    const parts = [
      'You are a release manager.',
      'The repo uses pnpm.',
      'Only report blocking issues.',
    ] as const;
    expect(getCustomSystemPrompt(...parts)).toBe(parts.join('\n\n---\n\n'));
  });

  // 【補足】以下 4 テストは SANDBOX 環境変数の値（汎用コンテナ / macOS Seatbelt の sandbox-exec /
  // Linux の bwrap / 未設定）ごとに、サンドボックスに関する説明節が排他的に 1 つだけ入ることを検証する。
  /** The prompt under SANDBOX=`value`, checked against `has`/`lacks`. （SANDBOX=`value` でのプロンプトを生成し、`has`/`lacks` と照合する） */
  function sandboxPrompt(
    value: string | undefined,
    has: string[],
    lacks: string[],
  ) {
    vi.stubEnv('SANDBOX', value);
    const prompt = getCoreSystemPrompt();
    expectText(prompt, has, lacks);
    return prompt;
  }

  it('should include sandbox-specific instructions when SANDBOX env var is set', () => {
    // Generic sandbox value
    // （汎用のサンドボックス値）
    const prompt = sandboxPrompt(
      'true',
      ['# Sandbox'],
      ['# macOS Seatbelt', '# Outside of Sandbox'],
    );
    expect(prompt).toMatchSnapshot();
  });

  it('should include seatbelt-specific instructions when SANDBOX env var is "sandbox-exec"', () => {
    const prompt = sandboxPrompt(
      'sandbox-exec',
      ['# macOS Seatbelt'],
      ['# Sandbox', '# Outside of Sandbox'],
    );
    expect(prompt).toMatchSnapshot();
  });

  it('describes the bwrap filesystem boundary and distinguishes ordinary permissions', () => {
    const prompt = sandboxPrompt(
      'bwrap',
      [
        '# Kernel Sandbox (bwrap)',
        'repository Git metadata, including config and hooks, remains writable',
        'later unconfined Git commands',
        "'Read-only file system' (EROFS)",
        "'Permission denied' (EACCES) can instead come from ordinary file permissions",
        'Host services reached through Unix sockets remain outside this filesystem boundary',
        'changing the writable roots requires restarting',
        // /dev is a fresh minimal devtmpfs, so host device nodes are absent
        // (ENOENT), not read-only: the remedy is an argv change, not a root grant.
        // （/dev は新規の最小限の devtmpfs なので、ホストのデバイスノードは読み取り専用ではなく存在しない
        // （ENOENT）。対処は書き込み可能ルートの付与ではなく、起動引数（argv）の変更である）
        'minimal synthetic device tree',
        'QWEN_SANDBOX=bwrap qwen sandbox',
        // The inspection remedy is addressed to the user, from the project
        // directory, with the settings-derived scope of the report named.
        // （確認方法の案内はユーザーに向けたもので、プロジェクトディレクトリから実行するよう伝え、
        // 報告内容が設定に由来する範囲であることを明示する）
        'tell the user to run it from this project directory on the host',
        'Do NOT work around a refusal',
      ],
      [
        "(EROFS) or 'Permission denied'",
        'You are running in a sandbox container',
        '# Outside of Sandbox',
        '# macOS Seatbelt',
      ],
    );
    expect(prompt).toMatchSnapshot();
  });

  it('should include non-sandbox instructions when SANDBOX env var is not set', () => {
    const prompt = sandboxPrompt(
      undefined,
      ['# Outside of Sandbox'],
      ['# Sandbox', '# macOS Seatbelt'],
    );
    expect(prompt).toMatchSnapshot();
  });

  // 【補足】Git リポジトリ内なら Git 関連の節を含め、そうでなければ git コマンドへの言及を一切しないこと。
  it('should include git instructions when in a git repo', () => {
    vi.mocked(isGitRepository).mockReturnValue(true);
    const prompt = unsandboxed();
    expect(prompt).toContain('# Git Repository');
    expect(prompt).toContain('## Git as Source of Truth');
    expect(prompt).toContain('`git log` / `git blame` are authoritative');
    expect(prompt).toMatchSnapshot();
  });

  it('should not include git instructions when not in a git repo', () => {
    vi.mocked(isGitRepository).mockReturnValue(false);
    const prompt = unsandboxed();
    expect(prompt).not.toContain('# Git Repository');
    expect(prompt).not.toContain('Git as Source of Truth');
    expect(prompt).not.toMatch(/\bgit (?:log|blame|status|diff|show|add)\b/);
    expect(prompt).toMatchSnapshot();
  });

  // 【補足】QWEN_SYSTEM_MD: システムプロンプト全体をファイルで置き換える環境変数。
  // 'true'/'1' なら既定パス（~/.qwen/system.md）、パス文字列ならそのファイル、'false'/'0' なら無効。
  // fs はモック化されており、existsSync / readFileSync の戻り値でファイルの有無・内容を制御している。
  describe('QWEN_SYSTEM_MD environment variable', () => {
    // 【補足】loadCoreSystemPromptSource() で一度読み込んだ内容（source）を渡せば、モデルごとに
    // プロンプトを描画してもファイルの再読み込みや QWEN_WRITE_SYSTEM_MD による書き出しが起きないこと。
    // リクエストのたびにディスク I/O が走るのを防ぐ。モデルが違えばツール呼び出し書式が違うので本文は異なる。
    it('reuses loaded source text without per-request file reads or dumps', () => {
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', '/identity.md');
      vi.stubEnv('QWEN_WRITE_SYSTEM_MD', '/dump.md');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('Pinned identity');
      const source = loadCoreSystemPromptSource();
      vi.mocked(fs.readFileSync).mockClear();
      vi.mocked(fs.writeFileSync).mockClear();
      const render = (model: string) =>
        getCoreSystemPrompt(
          undefined,
          model,
          undefined,
          'interactive',
          undefined,
          false,
          false,
          { source },
        );
      const coder = render('qwen3-coder');
      const vl = render('qwen3-vl');
      expect(coder).toContain('Pinned identity');
      expect(vl).toContain('Pinned identity');
      expect(coder).not.toBe(vl);
      expect(fs.readFileSync).not.toHaveBeenCalled();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    // 【補足】QWEN_SYSTEM_MD による全置換は、モデルが変わっても書式変換などせず原文のまま使うこと。
    it('keeps a loaded full override literal for every request model', () => {
      vi.stubEnv('QWEN_SYSTEM_MD', '/system.md');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('Literal system body');
      const source = loadCoreSystemPromptSource();
      vi.mocked(fs.readFileSync).mockClear();
      for (const model of ['qwen3-coder', 'qwen3-vl']) {
        expect(
          getCoreSystemPrompt(
            undefined,
            model,
            undefined,
            'interactive',
            undefined,
            false,
            false,
            { source },
          ),
        ).toBe('Literal system body');
      }
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });

    it.each([
      ['should use default prompt when QWEN_SYSTEM_MD is "false"', 'false'],
      ['should use default prompt when QWEN_SYSTEM_MD is "0"', '0'],
    ])('%s', (_title, value) => {
      vi.stubEnv('QWEN_SYSTEM_MD', value);
      const prompt = getCoreSystemPrompt();
      expect(fs.readFileSync).not.toHaveBeenCalled();
      expect(prompt).not.toContain(CUSTOM);
    });

    it('should throw error if QWEN_SYSTEM_MD points to a non-existent file', () => {
      const customPath = '/non/existent/path/system.md';
      vi.stubEnv('QWEN_SYSTEM_MD', customPath);
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(() => getCoreSystemPrompt()).toThrow(
        `missing system prompt file '${path.resolve(customPath)}'`,
      );
    });

    // 【補足】読み込み先パスの解決ケース: 'true'/'1' は既定パス、明示パスは大文字小文字を保持、
    // `~` はホームディレクトリに展開（os.homedir をスパイして固定）。
    const customMd = path.resolve('/custom/path/SyStEm.Md');
    const readCases: Array<[string, string, string, string?]> = [
      [
        'should read from default path when QWEN_SYSTEM_MD is "true"',
        'true',
        DEFAULT_MD,
      ],
      [
        'should read from default path when QWEN_SYSTEM_MD is "1"',
        '1',
        DEFAULT_MD,
      ],
      [
        'should read from custom path when QWEN_SYSTEM_MD provides one, preserving case',
        customMd,
        customMd,
      ],
      [
        'should expand tilde in custom path when QWEN_SYSTEM_MD is set',
        '~/custom/system.md',
        path.resolve(path.join(HOME, 'custom/system.md')),
        HOME,
      ],
    ];
    it.each(readCases)('%s', (_title, value, expectedPath, home) => {
      if (home) vi.spyOn(os, 'homedir').mockReturnValue(home);
      vi.stubEnv('QWEN_SYSTEM_MD', value);
      mockAnyFile();
      const prompt = getCoreSystemPrompt();
      expect(fs.readFileSync).toHaveBeenCalledWith(expectedPath, 'utf8');
      expect(prompt).toBe(CUSTOM);
    });
  });

  // 【補足】QWEN_SYSTEM_IDENTITY_MD: プロンプト冒頭の自己紹介文（"You are Qwen Code, ..."）だけを
  // ファイルの内容で差し替える環境変数（OEM・社内向けブランディング用途【推測】）。
  // QWEN_SYSTEM_MD が設定されていればそちらが優先され、identity は無視される。
  describe('QWEN_SYSTEM_IDENTITY_MD environment variable', () => {
    const customIdentity =
      'You are Acme Code, an interactive CLI agent for Acme Corp.';
    const identityPath = path.resolve('/custom/identity.md');

    /** Sample the default identity from the live prompt to avoid drift. （ずれを避けるため、既定の自己紹介文を実際のプロンプトから採取する） */
    const sampleDefaultIdentity = (): string => {
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', undefined);
      vi.stubEnv('QWEN_SYSTEM_MD', undefined);
      return getCoreSystemPrompt().split('\n\n', 1)[0];
    };

    /** QWEN_SYSTEM_MD=`systemPath` (reading as `text`) plus an identity env. （QWEN_SYSTEM_MD=`systemPath`（内容は `text`）に加えて identity 環境変数も設定した状態でプロンプトを生成する） */
    function withSystemMdAndIdentity(systemPath: string, text: string) {
      vi.stubEnv('QWEN_SYSTEM_MD', systemPath);
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', identityPath);
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation((p) => {
        if (path.resolve(String(p)) === systemPath) return text;
        throw new Error(`identity file should not be read: ${String(p)}`);
      });
      return getCoreSystemPrompt();
    }

    /** The prompt keeps the sampled default identity and reads no file. （プロンプトが採取した既定の自己紹介文のままで、ファイルを読まないことを検証する） */
    function expectDefaultIdentity(envValue?: string) {
      const defaultIdentity = sampleDefaultIdentity();
      if (envValue !== undefined) {
        vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', envValue);
      }
      const prompt = getCoreSystemPrompt();
      expect(prompt.startsWith(defaultIdentity)).toBe(true);
      expect(fs.readFileSync).not.toHaveBeenCalled();
    }

    it('should keep default prompt byte-identical when identity env is unset', () => {
      expectDefaultIdentity();
    });

    it('should replace only the identity sentence when identity env points to a file', () => {
      const defaultIdentity = sampleDefaultIdentity();
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', identityPath);
      mockOnlyFile(identityPath, `${customIdentity}  \n\n`);

      const withOverride = getCoreSystemPrompt();
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', undefined);
      const baseline = getCoreSystemPrompt();

      expect(withOverride.startsWith(customIdentity)).toBe(true);
      expect(withOverride).not.toContain('You are Qwen Code');
      // trimEnd() strips trailing spaces/newlines from the identity file.
      // （trimEnd() が identity ファイル末尾の空白・改行を取り除く）
      // 【補足】自己紹介文以降の本文が、上書き無しの場合と 1 バイトも違わないことを確認している。
      expect(withOverride.slice(customIdentity.length)).toBe(
        baseline.slice(defaultIdentity.length),
      );
    });

    it('should ignore identity env when QWEN_SYSTEM_MD is set', () => {
      const systemPath = path.resolve('/custom/system.md');
      const prompt = withSystemMdAndIdentity(
        systemPath,
        'full system override',
      );
      expect(prompt).toBe('full system override');
      expect(fs.readFileSync).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync).toHaveBeenCalledWith(systemPath, 'utf8');
    });

    it('should not inject identity when QWEN_SYSTEM_MD points to an empty file', () => {
      const systemPath = path.resolve('/custom/empty-system.md');
      const prompt = withSystemMdAndIdentity(systemPath, '');
      expect(prompt).toBe('');
      expectText(prompt, [], [customIdentity, 'You are Qwen Code']);
    });

    // 【補足】以下 3 テスト: 存在しないファイル・空白だけのファイル・ホームディレクトリを解決できない `~/` パスは、
    // 黙って既定に戻すのではなく、原因が分かるメッセージ付きの例外にする（設定ミスに気付けるようにするため）。
    it('should throw when identity env points to a missing file', () => {
      const missingPath = path.resolve('/missing/identity.md');
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', missingPath);
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(() => getCoreSystemPrompt()).toThrow(
        `missing system identity file '${missingPath}'`,
      );
    });

    it('should throw when identity env points to an empty or whitespace-only file', () => {
      const blankPath = path.resolve('/custom/blank-identity.md');
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', blankPath);
      mockAnyFile('  \n\t  ');
      expect(() => getCoreSystemPrompt()).toThrow(
        `empty system identity file '${blankPath}'`,
      );
    });

    it('should throw when a ~/ identity path cannot resolve the home directory', () => {
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', '~/identity.md');
      vi.spyOn(os, 'homedir').mockImplementation(() => {
        throw new Error('homedir unavailable');
      });
      expect(() => getCoreSystemPrompt()).toThrow(
        `failed to resolve system identity path '~/identity.md'`,
      );
    });

    // 【補足】QWEN_SYSTEM_MD と違い、identity にはオン/オフのスイッチ値の意味が無いので、
    // '0'/'false'/'1'/'true' はどれも上書きしない（ファイルパスとして扱わない）。
    it.each(['0', 'false', '1', 'true'] as const)(
      'should not override identity when env is switch value %s',
      (switchValue) => expectDefaultIdentity(switchValue),
    );
  });

  // 【補足】QWEN_WRITE_SYSTEM_MD: 生成した既定のシステムプロンプトをファイルに書き出す（ダンプする）
  // 環境変数。書き出したファイルを編集して QWEN_SYSTEM_MD で読み戻す使い方を想定している。
  // 'false'/'0' なら書き出さず、'true'/'1' なら既定パス、パス指定ならそこ（`~` 展開あり）へ書く。
  describe('QWEN_WRITE_SYSTEM_MD environment variable', () => {
    it.each([
      [
        'should not write to file when QWEN_WRITE_SYSTEM_MD is "false"',
        'false',
      ],
      ['should not write to file when QWEN_WRITE_SYSTEM_MD is "0"', '0'],
    ])('%s', (_title, value) => {
      vi.stubEnv('QWEN_WRITE_SYSTEM_MD', value);
      getCoreSystemPrompt();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    const customMd = path.resolve('/custom/path/system.md');
    const writeCases: Array<[string, string, string, string?]> = [
      [
        'should write to default path when QWEN_WRITE_SYSTEM_MD is "true"',
        'true',
        DEFAULT_MD,
      ],
      [
        'should write to default path when QWEN_WRITE_SYSTEM_MD is "1"',
        '1',
        DEFAULT_MD,
      ],
      [
        'should write to custom path when QWEN_WRITE_SYSTEM_MD provides one',
        customMd,
        customMd,
      ],
      [
        'should expand tilde in custom path when QWEN_WRITE_SYSTEM_MD is set',
        '~/custom/system.md',
        path.resolve(path.join(HOME, 'custom/system.md')),
        HOME,
      ],
      [
        'should expand tilde in custom path when QWEN_WRITE_SYSTEM_MD is just ~',
        '~',
        path.resolve(HOME),
        HOME,
      ],
    ];
    it.each(writeCases)('%s', (_title, value, expectedPath, home) => {
      if (home) vi.spyOn(os, 'homedir').mockReturnValue(home);
      vi.stubEnv('QWEN_WRITE_SYSTEM_MD', value);
      getCoreSystemPrompt();
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expectedPath,
        expect.any(String),
      );
    });
  });

  // 【補足】出力スタイル（./output-styles.ts）がシステムプロンプトにどう反映されるかの検証。
  // スタイル節は本体（Core Mandates 等）の後ろ、メモリ・追加指示より前に入り、自己紹介文もスタイル向けに変わる。
  describe('outputStyle parameter', () => {
    const concise = getBuiltInOutputStyle('Concise')!;
    const learning = getBuiltInOutputStyle('Learning')!;
    const STYLED_IDENTITY = 'responding according to your "Output Style"';
    const SWE_IDENTITY = 'specializing in software engineering tasks';

    it('leaves the prompt untouched when no style is active', () => {
      const prompt = getCoreSystemPrompt();
      for (const style of BUILT_IN_OUTPUT_STYLES) {
        expect(prompt).not.toContain(`# Output Style: ${style.name}`);
      }
    });

    it('appends the style section to the end of the base prompt', () => {
      const prompt = corePrompt({ style: concise });
      expect(prompt).toContain('# Output Style: Concise');
      // The style refines the mandates, so it has to land after them...
      // （スタイルは必須事項（mandates）を調整するものなので、その後ろに置かれなければならない…）
      expect(prompt.indexOf('# Output Style: Concise')).toBeGreaterThan(
        prompt.indexOf('# Core Mandates'),
      );
      // ...and the base prompt must still be intact.
      // （…そしてベースプロンプトは損なわれずに残っていなければならない）
      expect(prompt).toContain('# Core Mandates');
    });

    // 【補足】プロンプトは「安定層 → コンテキスト層 → 揮発層」の順に並ぶ（assembleSystemPrompt 参照）。
    // スタイルは安定層の一部なのでメモリ（コンテキスト）や追加指示（揮発）より前に来る。
    // 先頭側が安定しているほどプロンプトキャッシュが効きやすい【推測】。
    it('keeps the style ahead of the context and volatile layers', () => {
      const prompt = corePrompt({
        memory: 'MEMORY_MARKER',
        append: 'APPEND_MARKER',
        style: concise,
      });
      const styleIndex = prompt.indexOf('# Output Style: Concise');
      expect(styleIndex).toBeGreaterThan(-1);
      expect(styleIndex).toBeLessThan(prompt.indexOf('MEMORY_MARKER'));
      expect(styleIndex).toBeLessThan(prompt.indexOf('APPEND_MARKER'));
    });

    it('is ignored when QWEN_SYSTEM_MD replaces the base prompt', () => {
      vi.stubEnv('QWEN_SYSTEM_MD', '/custom/path/system.md');
      mockAnyFile();
      expectText(
        corePrompt({ style: concise }),
        [CUSTOM],
        ['# Output Style: Concise'],
      );
    });

    it('points the identity sentence at the style when one is active', () => {
      expect(getCoreSystemPrompt()).toContain(SWE_IDENTITY);
      expectText(
        corePrompt({ style: concise }),
        [STYLED_IDENTITY],
        [SWE_IDENTITY],
      );
    });

    it('drops only the software-engineering section for keepCodingInstructions: false', () => {
      const nonCoding = {
        ...concise,
        name: 'NonCoding',
        keepCodingInstructions: false,
      };
      const prompt = corePrompt({ style: nonCoding });
      expect(prompt).not.toContain('## Software Engineering Tasks');
      expect(prompt).not.toContain('**Report outcomes faithfully:**');
      expect(prompt).toContain(
        '# Primary Workflows\n\n- Tool results and user messages',
      );
      expect(prompt).toContain('- When you see a <persisted-output> tag');
      // Everything else the base prompt carries must survive — dropping the
      // safety rules along with the workflow guidance would be a regression.
      // （ベースプロンプトが持つそれ以外のすべては残っていなければならない。ワークフローの指針と一緒に
      // 安全規則まで落としてしまうのは退行である）
      expectText(prompt, [
        '# Core Mandates',
        '# Executing actions with care',
        '## Using Your Tools',
        '## Tone and Style (CLI Interaction)',
        '# Output Style: NonCoding',
      ]);
    });

    it('keeps the software-engineering section under a normal style', () => {
      expectText(corePrompt({ style: concise }), [
        '## Software Engineering Tasks',
        'did not run a verification step',
      ]);
    });

    // 【補足】以下 3 テスト: Learning スタイル（ユーザーに TODO(human) を書かせて返答を待つ）は、
    // 返答の来ない headless では丸ごと外し（自己紹介文も通常のものに戻す）、interactive / acp では残す。
    it('omits Learning from headless prompts that cannot receive a reply', () => {
      expectText(
        corePrompt({ mode: 'headless', style: learning }),
        ['This is a non-interactive, single-turn run', SWE_IDENTITY],
        [
          STYLED_IDENTITY,
          '# Output Style: Learning',
          'TODO(human)',
          'until the user has written their piece',
        ],
      );
    });

    it('keeps Learning in interactive prompts', () => {
      expectText(corePrompt({ style: learning }), [
        '# Output Style: Learning',
        'TODO(human)',
      ]);
    });

    it('keeps Learning in acp prompts', () => {
      expect(corePrompt({ mode: 'acp', style: learning })).toContain(
        '# Output Style: Learning',
      );
    });

    it('keeps the style section under a QWEN_SYSTEM_IDENTITY_MD override', () => {
      // The override owns the identity sentence verbatim, so the styled
      // wording is skipped there, but the style itself still has to land.
      // （上書きファイルが自己紹介文をそのまま所有するので、スタイル向けの言い回しはそこでは使わないが、
      // スタイル自体は依然として入らなければならない）
      const identityPath = path.resolve('/custom/identity.md');
      const customIdentity =
        'You are Acme Code, an interactive CLI agent for Acme Corp.';
      vi.stubEnv('QWEN_SYSTEM_IDENTITY_MD', identityPath);
      mockOnlyFile(identityPath, customIdentity);

      const prompt = corePrompt({ style: concise });
      expect(prompt.startsWith(customIdentity)).toBe(true);
      expectText(prompt, ['# Output Style: Concise'], [STYLED_IDENTITY]);
    });

    it('does not bake the style into the QWEN_WRITE_SYSTEM_MD dump', () => {
      // The dump is meant to be reusable as a QWEN_SYSTEM_MD base; baking the
      // style in would apply it twice when that file is fed back.
      // （ダンプは QWEN_SYSTEM_MD のベースとして再利用できることを意図している。スタイルを焼き込むと、
      // そのファイルを読み戻したときにスタイルが二重に適用されてしまう）
      vi.stubEnv('QWEN_WRITE_SYSTEM_MD', 'true');
      corePrompt({ style: concise });
      const [, written] = vi.mocked(fs.writeFileSync).mock.calls[0];
      expect(written).not.toContain('# Output Style: Concise');
      // ...and the dumped identity sentence is the unstyled one.
      // （…そしてダンプされた自己紹介文はスタイル無しのものである）
      expect(written).toContain(SWE_IDENTITY);
    });
  });
});

// 【補足】メインセッションについて、client.ts の getMainSessionBaseSystemPrompt(config) が描画するプロンプトと、
// ターンごとのスタイルリマインダーを出すかの判定 resolveMainSessionOutputStyle(config) が常に一致することを、
// カスタムプロンプト有無 × QWEN_SYSTEM_MD 有無 × スタイル（無し/Concise/Learning）× 対話モードの全組み合わせで検証する。
// 後半では Config の各設定（モデル・CodeModeOnly・todo_write・シェル実行サンドボックス）がプロンプトに
// 正しく伝わることも確認する。
describe('main-session style: reminder decision matches prompt section', () => {
  const concise = getBuiltInOutputStyle('Concise')!;
  const learning = getBuiltInOutputStyle('Learning')!;

  const sessions = [
    ['interactive', { interactive: true, acp: false }],
    ['headless', { interactive: false, acp: false }],
    ['acp', { interactive: false, acp: true }],
  ] as const;

  beforeEach(() => resetPromptEnv('QWEN_CODE_TOOL_CALL_STYLE'));
  afterEach(() => vi.unstubAllEnvs());

  it.each(sessions)(
    'renders the %s interaction mode the config resolves to',
    (session, flags) => {
      const markers = {
        interactive: 'an interactive CLI agent',
        headless: 'a non-interactive CLI agent',
        acp: 'a CLI agent operating through an ACP host',
      } as const;
      expect(getMainSessionBaseSystemPrompt(makeConfig(flags))).toContain(
        markers[session],
      );
    },
  );

  // 【補足】4 重ループで 2×2×3×3 = 36 通りのケースを生成する（テーブルを手書きせずに網羅するため）。
  interface Case {
    name: string;
    customPrompt?: string;
    systemMd?: string;
    style?: OutputStyleDefinition;
    flags: { interactive: boolean; acp: boolean };
  }

  const cases: Case[] = [];
  for (const customPrompt of [undefined, 'You are terse.']) {
    for (const systemMd of [undefined, 'true']) {
      for (const style of [undefined, concise, learning]) {
        for (const [session, flags] of sessions) {
          cases.push({
            name:
              `custom=${customPrompt ? 'yes' : 'no'} ` +
              `systemMd=${systemMd ?? 'off'} ` +
              `style=${style?.name ?? 'none'} session=${session}`,
            customPrompt,
            systemMd,
            style,
            flags,
          });
        }
      }
    }
  }

  // The per-turn gate in LlmClient is exactly
  // resolveMainSessionOutputStyle(config), so pinning that decision against
  // the rendered prompt means the reminder and the prompt cannot drift when
  // a new prompt condition is added. The client-side wiring is pinned by the
  // reminder tests in client.test.ts.
  //
  // 日本語
  // LlmClient のターンごとのゲートはまさに resolveMainSessionOutputStyle(config) なので、その判定を描画済み
  // プロンプトと突き合わせて固定すれば、新しいプロンプト条件が追加されてもリマインダーとプロンプトが
  // ずれることはない。クライアント側の配線は client.test.ts のリマインダーのテストで固定している。
  it.each(cases)(
    'reminds if and only if the prompt carries the style section ($name)',
    ({ customPrompt, systemMd, style, flags }) => {
      vi.stubEnv('QWEN_SYSTEM_MD', systemMd);
      if (systemMd) mockAnyFile();

      const config = makeConfig({ customPrompt, style, ...flags });
      const reminded = resolveMainSessionOutputStyle(config) !== undefined;
      const prompt = getMainSessionBaseSystemPrompt(config);

      expect(reminded).toBe(prompt.includes('# Output Style:'));
      if (customPrompt) {
        // The override replaces the base verbatim.
        // （上書きはベースをそのまま置き換える）
        expectText(prompt, [customPrompt], ['You are Qwen Code']);
      } else if (!systemMd) {
        expect(prompt).toContain('You are Qwen Code');
      }
    },
  );

  const headlessConfig = () => makeConfig({ interactive: false, acp: false });

  it('forwards the config model to the base prompt', () => {
    const config = {
      ...makeConfig({ interactive: true, acp: false }),
      getModel: () => 'qwen3-coder-7b',
    };
    expect(getMainSessionBaseSystemPrompt(config)).toContain(
      '<function=run_shell_command>',
    );
  });

  it('forwards CodeModeOnly to the base prompt', () => {
    const config = makeConfig({
      interactive: true,
      acp: false,
      codeModeOnly: true,
    });
    expect(getMainSessionBaseSystemPrompt(config)).toContain(
      "Ordinary tools exist only inside 'exec'",
    );
  });

  it('forwards the todo_write setting to the base prompt', () => {
    const config = { ...headlessConfig(), isTodoWriteEnabled: () => true };
    expect(getMainSessionBaseSystemPrompt(config)).toContain('todo_write');
  });

  // 【補足】以下 3 テスト: ツール（シェルコマンド）実行用サンドボックスが有効な場合、CLI 本体のプロセスの状態
  // （Outside of Sandbox）ではなく、コマンドが実際に動くサンドボックス（bwrap / Landlock）の制約
  // （ファイルシステムの読み書き可否、ネットワーク許可、拒否時の対処方法）をプロンプトに記述すること。
  it('describes the admitted tool execution sandbox instead of the host process', () => {
    const config = {
      ...headlessConfig(),
      getShellExecutionSandbox: () => ({
        filesystem: 'read-only' as const,
        workspace: '/workspace',
        installation: '/installation',
        state: '/state',
        network: 'closed' as const,
        requestedBackend: 'bwrap' as const,
      }),
    };
    expectText(
      getMainSessionBaseSystemPrompt(config),
      ['# Tool Execution Sandbox (bwrap)', 'workspace is read-only'],
      ['# Outside of Sandbox'],
    );
  });

  it.each(['open', 'closed'] as const)(
    'names effective command networking %s in the model prompt',
    (network) => {
      const config = {
        ...headlessConfig(),
        getShellExecutionSandbox: () => ({
          filesystem: 'read-only' as const,
          network,
          requestedBackend: 'bwrap' as const,
          effectiveBackend: 'bwrap' as const,
          workspace: '/workspace',
          installation: '/installation',
          state: '/state',
        }),
      };
      const prompt = getMainSessionBaseSystemPrompt(config);
      expect(prompt).toContain(`command network policy is ${network}`);
      expect(prompt.includes('Closed networking prevents')).toBe(
        network === 'closed',
      );
    },
  );

  it.each(['read-only', 'workspace-write'] as const)(
    'describes resolved Landlock restrictions for %s',
    (filesystem) => {
      const config = {
        ...makeConfig({ interactive: false, acp: false }),
        getShellExecutionSandbox: () => ({
          filesystem,
          workspace: '/workspace',
          installation: '/installation',
          state: '/state',
          network: 'open' as const,
          requestedBackend: 'auto' as const,
          effectiveBackend: 'landlock' as const,
          enforcement: 'partial' as const,
          landlockAbi: 3,
        }),
      };

      const prompt = getMainSessionBaseSystemPrompt(config);
      expect(prompt).toContain('# Tool Execution Sandbox (Landlock, partial)');
      expect(prompt).toContain('Command network policy is open');
      expect(prompt).toContain(
        `workspace is ${filesystem === 'workspace-write' ? 'writable' : 'read-only'}`,
      );
      expect(prompt).toContain('Treat EACCES as a possible sandbox refusal');
      expect(prompt).toContain(
        'report it to the user and name the refused path',
      );
      expect(prompt).toContain('Do NOT work around a refusal');
      expect(prompt).toContain('metadata operations');
      expect(prompt).toContain('does not create PID or network namespaces');
      expect(prompt).not.toContain('EROFS');
      expect(prompt).not.toContain('# Tool Execution Sandbox (bwrap)');
      expect(prompt).not.toContain('# Outside of Sandbox');
    },
  );
});

// 【補足】プロジェクト信頼ゲート: リポジトリ由来（source: 'project'）の出力スタイルは、ワークスペースが
// 信頼されていない（isTrustedFolder() が false）ならプロンプトに入れない。悪意あるリポジトリが
// システムプロンプトにテキストを注入するのを防ぐためのセキュリティ境界である。
describe('main-session style: project trust gate', () => {
  const projectStyle: OutputStyleDefinition = {
    name: 'Team',
    source: 'project',
    description: 'The style this repo ships',
    keepCodingInstructions: true,
    prompt: 'Answer the way this team answers.',
  };
  const userStyle: OutputStyleDefinition = {
    ...projectStyle,
    name: 'Mine',
    source: 'user',
  };

  /** An interactive session on `style`; isTrustedFolder only when given. （`style` を使う対話セッションの Config。isTrustedFolder は trusted が指定されたときだけ持つ） */
  const trustConfig = (style: OutputStyleDefinition, trusted?: boolean) => ({
    ...makeConfig({ style, interactive: true, acp: false }),
    ...(trusted === undefined ? {} : { isTrustedFolder: () => trusted }),
  });

  beforeEach(() => resetPromptEnv('QWEN_CODE_TOOL_CALL_STYLE'));
  afterEach(() => vi.unstubAllEnvs());

  // Trust can be revoked mid-session — the IDE branch flips the verdict in
  // place — while the catalog is read once at startup, so the gate has to hold
  // where the style is consumed, not only where it is loaded.
  // （信頼はセッション途中で取り消されうる（IDE 経路はその場で判定を反転させる）一方、カタログは起動時に
  // 一度読まれるだけである。そのためゲートは、スタイルを読み込む箇所だけでなく、使う箇所でも効かなければならない）
  it('drops a project style once the workspace is untrusted', () => {
    const config = trustConfig(projectStyle, false);
    expect(resolveMainSessionOutputStyle(config)).toBeUndefined();
    expect(getMainSessionBaseSystemPrompt(config)).not.toContain(
      '# Output Style: Team',
    );
  });

  it('keeps a project style while the workspace is trusted', () => {
    const config = trustConfig(projectStyle, true);
    expect(resolveMainSessionOutputStyle(config)).toBe(projectStyle);
    expect(getMainSessionBaseSystemPrompt(config)).toContain(
      '# Output Style: Team',
    );
  });

  // The gate is about repo-authored prompts; a style from the user's own home
  // directory is theirs either way.
  // （ゲートはリポジトリ作者が書いたプロンプトに関するもの。ユーザー自身のホームディレクトリにある
  // スタイルは、どちらにせよユーザーのものである）
  it('keeps a user style in an untrusted workspace', () => {
    const config = trustConfig(userStyle, false);
    expect(resolveMainSessionOutputStyle(config)).toBe(userStyle);
    expect(getMainSessionBaseSystemPrompt(config)).toContain(
      '# Output Style: Mine',
    );
  });

  // 【補足】isTrustedFolder を持たない Config（信頼判定が無い呼び出し元）では、従来どおり適用する。
  it('keeps a project style when the config reports no trust verdict', () => {
    expect(resolveMainSessionOutputStyle(trustConfig(projectStyle))).toBe(
      projectStyle,
    );
  });
});

// 【補足】モデルごとのツール呼び出し書式: モデル名（または環境変数 QWEN_CODE_TOOL_CALL_STYLE）から、
// プロンプト内の例を qwen-coder 系は XML 風、qwen-vl 系は JSON、gemma4 はネイティブトークン、
// 明示的な general は角括弧形式で書き分ける。モデルが学習時に見た書式に合わせることで、
// 正しいツール呼び出しを出力しやすくするため。
describe('Model-specific tool call formats', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('SANDBOX', undefined);
  });

  /** The prompt for `model` outside a git repo. （Git リポジトリ外での `model` 向けプロンプト） */
  function modelPrompt(model?: string, memory?: string) {
    vi.mocked(isGitRepository).mockReturnValue(false);
    return getCoreSystemPrompt(memory, model);
  }

  const XML_CALL = '<function=run_shell_command>';
  const JSON_CALL = '{"name": "run_shell_command"';
  const BRACKET_CALL = '[tool_call: run_shell_command for';

  // 【補足】「テストを書く」例の中で、書き込み先ファイルを write_file で作る前に、まず read_file で
  // 読んで存在しないことを確認している（既存ファイルを上書きしない手順を示す）という並び順を、
  // 全書式について文字列の位置関係で検証する。
  it.each([
    ['generic', 'gpt-4'],
    ['qwen-coder', 'qwen3-coder-7b'],
    ['qwen-vl', 'qwen-vl-max'],
    ['gemma4', 'gemma-4'],
  ])(
    'reads the write target before establishing absence in the %s tool-call example',
    (style, model) => {
      vi.stubEnv(
        'QWEN_CODE_TOOL_CALL_STYLE',
        style === 'generic' ? 'general' : undefined,
      );
      const prompt = modelPrompt(model);
      const exampleStart = prompt.indexOf('user: Write tests for someFile.ts');
      const exampleEnd = prompt.indexOf('</example>', exampleStart);
      const example = prompt.slice(exampleStart, exampleEnd);
      const targetPath = example.indexOf('/path/to/someFile.test.ts');
      const targetReadCall = example.lastIndexOf('read_file', targetPath);
      const absenceResult = example.indexOf(
        'After read_file reports that /path/to/someFile.test.ts does not exist',
      );
      const writeCall = example.indexOf('write_file');

      expect(exampleStart).toBeGreaterThanOrEqual(0);
      expect(exampleEnd).toBeGreaterThan(exampleStart);
      expect(targetReadCall).toBeGreaterThanOrEqual(0);
      expect(targetPath).toBeGreaterThan(targetReadCall);
      expect(absenceResult).toBeGreaterThan(targetPath);
      expect(writeCall).toBeGreaterThan(absenceResult);
    },
  );

  it('should use XML format for qwen3-coder model', () => {
    const prompt = modelPrompt('qwen3-coder-7b');
    // XML-style calls, and neither the bracket nor the JSON style.
    // （XML 風の呼び出しで、角括弧形式でも JSON 形式でもない）
    expectText(
      prompt,
      [
        '<tool_call>',
        XML_CALL,
        '<parameter=command>',
        '</function>',
        '</tool_call>',
      ],
      [BRACKET_CALL, JSON_CALL],
    );
    expect(prompt).toMatchSnapshot();
  });

  it('should use JSON format for qwen-vl model', () => {
    const prompt = modelPrompt('qwen-vl-max');
    // JSON-style calls, and neither the bracket nor the XML-with-parameters style.
    // （JSON 形式の呼び出しで、角括弧形式でもパラメーター付き XML 形式でもない）
    expectText(
      prompt,
      [
        '<tool_call>',
        JSON_CALL,
        '"arguments": {"command": "node server.js", "is_background": true}',
        '</tool_call>',
      ],
      [BRACKET_CALL, XML_CALL, '<parameter=command>'],
    );
    expect(prompt).toMatchSnapshot();
  });

  it('should use bracket format for an explicit general override', () => {
    vi.stubEnv('QWEN_CODE_TOOL_CALL_STYLE', 'general');
    const prompt = modelPrompt('gpt-4');
    // Bracket-style calls, and neither the XML nor the JSON style.
    // （角括弧形式の呼び出しで、XML 形式でも JSON 形式でもない）
    expectText(
      prompt,
      [BRACKET_CALL, 'because it must run in the background]'],
      [XML_CALL, '<parameter=command>', JSON_CALL],
    );
    expect(prompt).toMatchSnapshot();
  });

  // 【補足】汎用モデル（書式未指定）では Examples 節自体を出さないが、安全に関する節は残すこと。
  it.each([undefined, 'gpt-4'])(
    'omits automatic examples for the general model %s',
    (model) => {
      vi.stubEnv('QWEN_CODE_TOOL_CALL_STYLE', undefined);
      const prompt = modelPrompt(model);
      expectText(
        prompt,
        [
          '# Executing actions with care',
          'If confirmation is needed and the current interaction mode cannot receive it, stop and report the blocker.',
          'Prior approval applies only within its original scope.',
          'Protect existing user work',
        ],
        ['# Examples', BRACKET_CALL, XML_CALL, JSON_CALL],
      );
    },
  );

  it('should preserve model-specific formats with user memory', () => {
    const prompt = modelPrompt(
      'qwen3-coder-14b',
      'User prefers concise responses.',
    );
    // XML-style calls plus the user memory behind its separator.
    // （XML 風の呼び出しに加え、区切りの後ろにユーザーメモリがある）
    expectText(prompt, [
      '<tool_call>',
      XML_CALL,
      '---',
      'User prefers concise responses.',
    ]);
    expect(prompt).toMatchSnapshot();
  });

  it('should preserve model-specific formats with sandbox environment', () => {
    vi.stubEnv('SANDBOX', 'true');
    const prompt = modelPrompt('qwen-vl-plus');
    // JSON-style calls plus the sandbox instructions.
    // （JSON 形式の呼び出しに加え、サンドボックスの説明がある）
    expectText(prompt, [JSON_CALL, '# Sandbox']);
    expect(prompt).toMatchSnapshot();
  });

  it('should use native Gemma 4 format for gemma4 models', () => {
    // Detected by regex; native token boundaries and quotes, and none of the
    // legacy/generic formats.
    // （正規表現で検出される。ネイティブのトークン境界と引用符を使い、旧来/汎用の書式は一切含まない）
    const prompt = modelPrompt('unsloth/gemma-4-26B-A4B-it-qat');
    expectText(
      prompt,
      [
        '<|tool_call>call:run_shell_command',
        '{command:<|"|>node server.js<|"|>,is_background:true}<tool_call|>',
      ],
      [BRACKET_CALL, XML_CALL, JSON_CALL],
    );
    expect(prompt).toMatchSnapshot();
  });

  it('should override tool call format via QWEN_CODE_TOOL_CALL_STYLE env variable for gemma4', () => {
    vi.stubEnv('QWEN_CODE_TOOL_CALL_STYLE', 'gemma4');
    // A non-gemma model verifies the env var takes precedence.
    // （gemma 以外のモデルを使うことで、環境変数が優先されることを確かめる）
    const prompt = modelPrompt('gpt-4');
    expect(prompt).toContain('<|tool_call>call:run_shell_command');
    expect(prompt).not.toContain(BRACKET_CALL);
  });
});

// 【補足】常駐ツールのゲーティング（issue #12032）: セッションが実際にモデルへ宣言（declare）している
// ツール集合（declaredTools）に応じて、「## Using Your Tools」節の各ツール向け指針と「# Examples」節の例を
// 間引く。宣言していないツールの使い方を案内してもモデルは呼べず、トークンの無駄にもなるため。
// 安全に関する節やツール非依存の方針は常に残す。agentReachable は、Agent ツールが直接は宣言されていなくても
// tool_search / tool_call のブリッジ経由で到達可能であることを示すフラグ。
describe('resident tool gating (#12032)', () => {
  beforeEach(() => {
    resetPromptEnv('QWEN_CODE_TOOL_CALL_STYLE', 'SANDBOX');
    vi.stubEnv('QWEN_CODE_TOOL_CALL_STYLE', 'general');
    vi.mocked(isGitRepository).mockReturnValue(false);
  });

  const promptFor = (declaredTools?: ReadonlySet<string>) =>
    corePrompt({ model: 'gpt-4', declaredTools });

  it('renders identically when every tool is declared', () => {
    const everyTool = new Set<string>(Object.values(ToolNames));

    expect(promptFor(everyTool)).toBe(promptFor());
  });

  it('drops the dedicated-tool lines for tools the session did not declare', () => {
    const prompt = promptFor(new Set([ToolNames.SHELL, ToolNames.READ_FILE]));

    expect(prompt).toContain(`To read files use '${ToolNames.READ_FILE}'`);
    expect(prompt).not.toContain(`To search for files use '${ToolNames.GLOB}'`);
    expect(prompt).not.toContain('- **Subagent Delegation:**');
    expect(prompt).not.toContain('- **Codebase Search:**');
    // Shell policy survives because the shell itself is declared.
    // （シェル自体は宣言されているので、シェルの方針は残る）
    expect(prompt).toContain('- **Background Processes:**');
  });

  it('drops the prefer-dedicated bullet when it would recommend nothing', () => {
    const prompt = promptFor(new Set([ToolNames.AGENT]));

    expect(prompt).not.toContain('- **Prefer Dedicated Tools:**');
    expect(prompt).not.toContain('- **Background Processes:**');
    expect(prompt).toContain('- **Subagent Delegation:**');
    // Policy that does not depend on the tool surface stays either way.
    // （利用可能なツールの範囲に依存しない方針は、どちらの場合も残る）
    expect(prompt).toContain('- **Tool Fallback:**');
    expect(prompt).toContain('- **Respect Tool Decisions:**');
  });

  it('keeps every safety section regardless of the declared set', () => {
    const prompt = promptFor(new Set([ToolNames.READ_FILE]));

    expect(prompt).toContain('# Executing actions with care');
    expect(prompt).toContain('**Denied Tool Calls:**');
    expect(prompt).toContain('## Security and Safety Rules');
    expect(prompt).toContain('**Report outcomes faithfully:**');
    expect(prompt).toContain('did not run a verification step');
  });

  it('keeps only examples whose tools are all declared', () => {
    const prompt = promptFor(
      new Set([ToolNames.READ_FILE, ToolNames.WRITE_FILE, ToolNames.SHELL]),
    );

    expect(prompt).toContain('# Examples');
    expect(prompt).toContain(`[tool_call: ${ToolNames.SHELL}`);
    expect(prompt).not.toContain(`[tool_call: ${ToolNames.GLOB}`);
    // `edit` is called from the refactor example's later paragraphs, past a
    // blank line: the block has to be gated as one unit, not per paragraph.
    // （`edit` はリファクタリング例の後半の段落、空行より後ろで呼ばれている。したがって例のブロックは
    // 段落単位ではなく 1 つのまとまりとしてゲートしなければならない）
    expect(prompt).not.toContain(`[tool_call: ${ToolNames.EDIT}`);
    expect(prompt).toContain('user: Write tests for someFile.ts');
  });

  // 【補足】残る例が 1 つも無ければ、見出し「# Examples」だけが空で残ることもないこと（全書式で確認）。
  it.each(['gpt-4', 'qwen3-coder', 'qwen3-vl', 'gemma4'])(
    'omits the examples heading when no %s example tools are declared',
    (model) => {
      vi.stubEnv(
        'QWEN_CODE_TOOL_CALL_STYLE',
        model === 'gpt-4' ? 'general' : undefined,
      );
      const declaredTools = new Set([ToolNames.ASK_USER_QUESTION]);
      expectText(
        corePrompt({ model, declaredTools }),
        [
          '# Executing actions with care',
          "Use 'ask_user_question' when you need clarification",
        ],
        ['# Examples', '<example>'],
      );
    },
  );

  // A `tools.eager` allowlist sized for file work, plus the tools that stay
  // declared whatever the allowlist says (they are exempt from eager demotion).
  // （ファイル作業向けに絞った `tools.eager` の許可リストと、許可リストの内容に関わらず宣言され続ける
  // ツール（eager からの降格の対象外）を合わせたもの）
  // 【補足】NARROW_TOOLS はさらに絞った集合（write_file / edit / glob / grep を含まない）。
  const FILE_WORK_TOOLS: ReadonlySet<string> = new Set<string>([
    ToolNames.READ_FILE,
    ToolNames.WRITE_FILE,
    ToolNames.EDIT,
    ToolNames.GLOB,
    ToolNames.GREP,
    ToolNames.SHELL,
    ToolNames.SKILL,
    ToolNames.ASK_USER_QUESTION,
    ToolNames.TOOL_SEARCH,
  ]);
  const NARROW_TOOLS: ReadonlySet<string> = new Set<string>([
    ToolNames.READ_FILE,
    ToolNames.SHELL,
    ToolNames.SKILL,
    ToolNames.ASK_USER_QUESTION,
    ToolNames.TOOL_SEARCH,
  ]);

  const countExamples = (prompt: string) =>
    prompt.split('<example>').length - 1;

  /** The two sections this change gates: tool policy, and the examples. （この変更がゲートする 2 つの節: ツールの方針と、例） */
  function gatedParts(prompt: string): [string, string] {
    const guidance =
      prompt.match(/## Using Your Tools\n[\s\S]*?(?=\n#{1,2} )/)?.[0] ?? '';
    const examples =
      prompt.match(/# Examples[\s\S]*?(?=\n# Final Reminder)/)?.[0] ?? '';
    return [guidance, examples];
  }

  it('saves about 1.1k characters of policy text for a file-work allowlist when Agent is not bridge-reachable', () => {
    const full = promptFor();
    const trimmed = promptFor(FILE_WORK_TOOLS);

    // 无声明快照的基线假定所有工具都可用，因此共移除 1,135 字符：
    // 委派与搜索规则占 818，未列入白名单的 monitor 规则占 317。
    // 示例仅调用文件工具和 shell，全部保留。字符区间允许措辞精简，
    // 同时检测节省量丢失；此口径不同于默认不声明 monitor 的真实会话。
    //
    // 日本語（上の中国語コメントの訳）
    // 宣言スナップショットの無いベースラインはすべてのツールが利用可能と仮定するので、合計 1,135 文字が
    // 削除される: 委譲（delegation）と検索の規則が 818、許可リストに無い monitor の規則が 317。
    // 例はファイル系ツールとシェルしか呼ばないので、すべて残る。文字数の範囲指定は言い回しの簡略化を
    // 許容しつつ、削減量が失われたことも検出する。この測り方は、既定で monitor を宣言しない実際の
    // セッションとは異なる。
    const saved = full.length - trimmed.length;
    expect(saved).toBeGreaterThan(900);
    expect(saved).toBeLessThan(1_500);
    expect(countExamples(trimmed)).toBe(countExamples(full));
  });

  it('saves only the monitor policy text for a file-work allowlist when Agent is bridge-reachable', () => {
    // The bridge-intact trimmed session is the default: tool_search/tool_call
    // are exempt from `tools.eager`, so Agent stays reachable and §4.6 keeps
    // both Agent bullets. The only policy text that drops is the monitor
    // line (317 characters at the commit that added this pin) — the
    // delegation (448) and codebase-search (368) bullets survive. Goes red
    // if the Agent bullets start dropping in a bridge-intact session (the
    // §4.6 regression) or if the monitor line stops dropping.
    //
    // 日本語
    // ブリッジが生きている（bridge-intact）絞り込みセッションが既定の形である: tool_search/tool_call は
    // `tools.eager` の対象外なので Agent は到達可能なままで、§4.6 により Agent の 2 つの箇条書きが残る。
    // 落ちる方針テキストは monitor の行（このテストを追加したコミット時点で 317 文字）だけで、
    // 委譲（448）とコードベース検索（368）の箇条書きは残る。ブリッジが生きているセッションで Agent の
    // 箇条書きが落ち始めた場合（§4.6 の退行）や、monitor の行が落ちなくなった場合にこのテストは失敗する。
    const full = promptFor();
    const trimmed = corePrompt({
      model: 'gpt-4',
      declaredTools: FILE_WORK_TOOLS,
      agentReachable: true,
    });

    expect(trimmed).toContain('- **Subagent Delegation:**');
    expect(trimmed).toContain('- **Codebase Search:**');
    expect(trimmed).not.toContain('- **Monitor Processes:**');
    const saved = full.length - trimmed.length;
    expect(saved).toBeGreaterThan(250);
    expect(saved).toBeLessThan(450);
    expect(countExamples(trimmed)).toBe(countExamples(full));
  });

  it('keeps the policy text of every tool that is declared', () => {
    // The other half of the invariant: gating must not take guidance for a
    // tool the session does have. Only the bullets whose tools are absent go.
    // （不変条件のもう半分: ゲーティングは、セッションが実際に持っているツールの指針を取り除いてはならない。
    // 消えるのは、ツールが存在しない箇条書きだけである）
    expectText(
      promptFor(FILE_WORK_TOOLS),
      [
        `To read files use '${ToolNames.READ_FILE}'`,
        `To edit files use '${ToolNames.EDIT}'`,
        `To create files use '${ToolNames.WRITE_FILE}'`,
        `To search for files use '${ToolNames.GLOB}'`,
        `To search the content of files, use '${ToolNames.GREP}'`,
        '- **Prefer Dedicated Tools:**',
        '- **File Paths:**',
        '- **Background Processes:**',
        '- **Interactive Commands:**',
      ],
      ['- **Subagent Delegation:**', '- **Codebase Search:**'],
    );
  });

  // `monitor` is registered `shouldDefer=true, alwaysLoad=false`, so a default
  // session leaves it out of `getFunctionDeclarations()` and therefore out of
  // the prompt snapshot built from it. The bullet has to follow the tool:
  // discovery of a still-deferred `monitor` is the startup reminder's job, and
  // usage guidance for a deferred tool is exactly what #12032 gates away.
  // Agent is the one exception (`agentReachable`): its delegation bullets are
  // the policy that sends the model to the bridge to discover Agent at all, so
  // gating them whenever Agent is deferred would turn deferral into silent
  // removal — no other deferred tool's guidance drives its own discovery.
  //
  // 日本語
  // `monitor` は `shouldDefer=true, alwaysLoad=false` で登録されているので、既定のセッションでは
  // `getFunctionDeclarations()` に含まれず、したがってそこから作るプロンプトのスナップショットにも含まれない。
  // 箇条書きはツールに従わなければならない: まだ遅延（defer）中の `monitor` を発見させるのは起動時
  // リマインダーの役目であり、遅延中のツールの使い方の指針こそ #12032 がゲートで除くものである。
  // Agent は唯一の例外（`agentReachable`）: その委譲の箇条書きは、そもそもモデルをブリッジへ向かわせて
  // Agent を発見させる方針そのものなので、Agent が遅延中のたびにそれをゲートすると、遅延が黙った削除に
  // なってしまう。他の遅延ツールの指針は、自分自身の発見を促すものではない。
  it('gates the monitor bullet on the session declaring monitor', () => {
    const withMonitor = new Set<string>([
      ...FILE_WORK_TOOLS,
      ToolNames.MONITOR,
    ]);

    expect(promptFor(withMonitor)).toContain(
      `- **Monitor Processes:** Use the '${ToolNames.MONITOR}' tool`,
    );
    expect(promptFor(FILE_WORK_TOOLS)).not.toContain(
      '- **Monitor Processes:**',
    );
  });

  // 【補足】NARROW_TOOLS では、glob / edit / write_file を使う例（リファクタリング例とテスト作成例）の
  // 2 ブロックが消え、シェルだけを使う例（node server.js）は残る。
  it('drops example blocks too once the allowlist is narrower', () => {
    const full = promptFor();
    const trimmed = promptFor(NARROW_TOOLS);

    expect(trimmed.length).toBeLessThan(full.length);
    expect(countExamples(trimmed)).toBe(countExamples(full) - 2);
    expectText(
      gatedParts(trimmed)[1],
      ['node server.js'],
      ['Refactor the auth logic', 'Write tests for someFile.ts'],
    );
  });

  it('gates the model-specific example notations, not just the bracket form', () => {
    // getToolCallExamples picks a different notation per model, so a filter
    // that only understood `[tool_call: …]` would quietly stop gating the
    // examples for every Qwen model that has its own set.
    // （getToolCallExamples はモデルごとに異なる書式を選ぶので、`[tool_call: …]` しか理解しない
    // フィルターでは、独自の例を持つすべての Qwen モデルについて、例のゲーティングが黙って効かなくなる）
    for (const model of ['qwen3-coder', 'qwen3-vl', 'gemma4']) {
      const full = corePrompt({ model });
      const trimmed = corePrompt({ model, declaredTools: NARROW_TOOLS });
      expect(countExamples(trimmed)).toBe(countExamples(full) - 2);
      // Checked on the examples section alone: `glob` also appears in prose
      // this change deliberately leaves untouched.
      // （例の節だけで確認する: `glob` は、この変更が意図的に手を付けない地の文にも現れるため）
      expect(gatedParts(trimmed)[1]).not.toContain(ToolNames.GLOB);
    }
  });

  // 【補足】ゲート対象の 2 節を取り除いた残りは、ゲーティングの有無で 1 文字も変わらないこと。
  it('changes nothing outside the two gated sections', () => {
    const strip = (prompt: string) => {
      const [guidance, examples] = gatedParts(prompt);
      expect(guidance).not.toBe('');
      expect(examples).not.toBe('');
      return prompt.replace(guidance, '').replace(examples, '');
    };

    expect(strip(promptFor(FILE_WORK_TOOLS))).toBe(strip(promptFor()));
  });

  it('never names an undeclared tool inside the gated sections', () => {
    // Extracted so the bridge-reachable arm below reads the gated text, the
    // declared set and the regex exactly as this one does.
    // （関数として切り出してあるのは、下のブリッジ到達可能ケースが、ゲート対象テキスト・宣言集合・
    // 正規表現をこちらとまったく同じ方法で読むようにするため）
    const leakedNames = (
      declaredTools: ReadonlySet<string>,
      agentReachable?: boolean,
    ) => {
      const [guidance, examples] = gatedParts(
        corePrompt({ model: 'gpt-4', declaredTools, agentReachable }),
      );
      expect(guidance).not.toBe('');
      expect(examples).not.toBe('');
      const gated = `${guidance}\n${examples}`;

      // Mechanical sweep rather than hand-picked assertions: it catches
      // under-gating (a line that survived and should not have) and, read the
      // other way with a full set, over-gating.
      // （手で選んだアサーションではなく機械的な総当たり: ゲートし損ね（残るべきでない行が残った）を
      // 検出でき、全集合で逆向きに読めばゲートし過ぎも検出できる）
      // 【補足】正規表現の `(?<![a-z_])` / `(?![a-z_])` は否定後読み/否定先読みで、ツール名が他の識別子の
      // 一部としてではなく単独の語として現れた場合だけを検出する。
      return Object.values(ToolNames).filter(
        (name) =>
          name !== ToolNames.TOOL_CALL &&
          !declaredTools.has(name) &&
          new RegExp(`(?<![a-z_])${name}(?![a-z_])`).test(gated),
      );
    };

    expect(leakedNames(NARROW_TOOLS)).toEqual([]);

    // The one configuration in which the gated sections may legitimately name
    // an undeclared tool: a session that withholds `agent` but keeps it
    // bridge-reachable retains the two Agent bullets (§4.6). Pinned exactly —
    // a second name leaking through that branch, here or in a future one,
    // fails this arm instead of shipping.
    // （ゲート対象の節が宣言されていないツールを正当に名指しできる唯一の構成: `agent` を宣言から外しつつ
    // ブリッジ経由で到達可能にしたセッションは、Agent の 2 つの箇条書きを保持する（§4.6）。完全一致で
    // 固定しているので、その分岐（ここでも将来の別の分岐でも）から 2 つ目の名前が漏れれば、リリースされる
    // 前にこのケースが失敗する）
    expect(leakedNames(NARROW_TOOLS, true)).toEqual([ToolNames.AGENT]);
  });

  it('gates every tool name the gated sections can mention, on every example set', () => {
    const everyTool = new Set<string>(Object.values(ToolNames));

    // Both arms: with `agentReachable` unset nothing withheld may survive,
    // and with it set the exception is exactly one name wide. Sweeping only
    // the unset arm would leave the one configuration where the sections may
    // legitimately name an undeclared tool — the one the new exception branch
    // creates — outside the invariant the design's §7 item 3 calls the
    // config-independent guard.
    // （両方のケース: `agentReachable` 未設定では外したものが何も残ってはならず、設定時は例外がちょうど
    // 1 つの名前分だけである。未設定側だけを総当たりすると、節が宣言外のツールを正当に名指しできる唯一の
    // 構成（新しい例外分岐が生むもの）が、設計書 §7 項目 3 が「設定に依存しないガード」と呼ぶ不変条件の
    // 対象外になってしまう）
    for (const agentReachable of [undefined, true]) {
      const leaked: string[] = [];

      // Withhold one tool at a time, against each model's example set: the
      // config-independent version of the invariant above, and the check that
      // would have caught the example notations going ungated.
      // （各モデルの例セットに対して、ツールを 1 つずつ外していく: 上の不変条件の設定非依存版であり、
      // 例の書式がゲートされなくなったことを捕捉できたはずのチェックである）
      for (const model of ['gpt-4', 'qwen3-coder', 'qwen3-vl', 'gemma4']) {
        vi.stubEnv(
          'QWEN_CODE_TOOL_CALL_STYLE',
          model === 'gpt-4' ? 'general' : undefined,
        );
        for (const tool of everyTool) {
          // `ask_user_question` is exempt from `tools.eager`, so it is declared
          // in practice, and the interaction-mode bullet naming it also carries
          // the policy for not asking questions — gating that bullet would drop
          // real guidance. Recorded as residue in the design's §6. `tool_call`
          // is also the literal protocol marker in every example notation, so a
          // text scan cannot distinguish that syntax from the bridge tool name.
          // （`ask_user_question` は `tools.eager` の対象外なので実際には常に宣言されており、それを名指しする
          // 対話モードの箇条書きは「質問をしない」方針も兼ねている。その箇条書きをゲートすると本当の指針が
          // 落ちてしまう。これは設計書 §6 に残課題として記録されている。また `tool_call` はすべての例の書式で
          // プロトコルのリテラル記号でもあるので、テキスト走査ではその構文とブリッジのツール名を区別できない）
          if (
            tool === ToolNames.ASK_USER_QUESTION ||
            tool === ToolNames.TOOL_CALL
          ) {
            continue;
          }
          const declaredTools = new Set(everyTool);
          declaredTools.delete(tool);
          const [guidance, examples] = gatedParts(
            corePrompt({ model, declaredTools, agentReachable }),
          );
          const gated = `${guidance}\n${examples}`;
          if (new RegExp(`(?<![a-z_])${tool}(?![a-z_])`).test(gated)) {
            leaked.push(`${model}: ${tool}`);
          }
        }
      }

      // Distinct names, not occurrences: under the reachable arm the surviving
      // Agent bullet names `agent` on every model's set, and nothing else may.
      // （出現回数ではなく異なる名前で比較する: 到達可能ケースでは、残った Agent の箇条書きがすべての
      // モデルの例セットで `agent` を名指しするが、それ以外の名前は許されない）
      expect([...new Set(leaked.map((entry) => entry.split(': ')[1]))]).toEqual(
        agentReachable ? [ToolNames.AGENT] : [],
      );
    }
  });

  it('leaves CodeModeOnly guidance untouched by the declared set', () => {
    const codeModePrompt = (declaredTools?: ReadonlySet<string>) =>
      corePrompt({ model: 'gpt-4', codeMode: true, declaredTools });

    // Reverse check: in code mode the tools are reached as `tools.<jsName>`
    // inside `exec` and are not declarations, so a narrow declared set must not
    // strip that guidance.
    // （逆方向のチェック: コードモードではツールは `exec` 内から `tools.<jsName>` として呼ばれ、宣言
    // （declaration）ではないので、狭い宣言集合がその指針を取り除いてはならない）
    expect(codeModePrompt(new Set([ToolNames.EXEC]))).toBe(codeModePrompt());
  });

  it('keeps Agent guidance when Agent is bridge-reachable', () => {
    const base = {
      ...makeConfig({ interactive: true, acp: false }),
      getModel: () => 'gpt-4',
    };

    // `/context` and the request share these session snapshots, so the prompt
    // must read them rather than recompute from a live registry.
    // （`/context` コマンドと実際のリクエストはこれらのセッションスナップショットを共有するので、
    // プロンプトは動的なツールレジストリから再計算するのではなく、スナップショットを読まなければならない）
    const gated = getMainSessionBaseSystemPrompt({
      ...base,
      getPromptToolSnapshot: () =>
        new Set([...FILE_WORK_TOOLS, ToolNames.TOOL_CALL]),
      getPromptAgentReachable: () => true,
    });
    const ungated = getMainSessionBaseSystemPrompt(base);

    expect(gated).toContain('- **Subagent Delegation:**');
    expect(gated).toContain('- **Codebase Search:**');
    expect(ungated).toContain('- **Subagent Delegation:**');
    expect(gated.length).toBeLessThan(ungated.length);
  });
});

// 【補足】CodeModeOnly: モデルが個々のツールを直接呼ぶ代わりに、`exec` ツールで JavaScript を実行し、
// その中から `tools.<jsName>(args)` の形でツールを呼ぶモード。プロンプトの指針・例をそれに合わせて
// 書き換えること（並列呼び出しの代わりに 1 つのプログラム内で Promise.allSettled でまとめる等）、
// モデル別の書式ではなく共通の exec 例を使うこと、通常（Direct）モードには影響しないことを検証する。
describe('CodeModeOnly tool guidance', () => {
  beforeEach(() => {
    resetPromptEnv('QWEN_CODE_TOOL_CALL_STYLE', 'SANDBOX');
    vi.mocked(isGitRepository).mockReturnValue(false);
  });

  const codeModePrompt = (model = 'gpt-4') =>
    corePrompt({ model, codeMode: true });

  it('points the dedicated-tool guidance at tools.<jsName>', () => {
    expectText(
      codeModePrompt(),
      [
        'as `tools.<jsName>(args)`',
        "use the top-level 'tool_search' when available",
        'Read its returned schema and JavaScript name',
        'To read files use `tools.read_file`',
      ],
      ["To read files use 'read_file'"],
    );
  });

  it.each([
    [
      'shell reservation',
      '  - Reserve `tools.run_shell_command` for system commands and terminal operations that require shell execution.',
    ],
    [
      'subagent delegation',
      "- **Subagent Delegation:** Use the 'agent' tool with specialized agents when the task at hand matches the agent's description. Do not duplicate work a subagent is already doing — if you delegate research to a subagent, do not perform the same searches yourself. A background subagent's result arrives as a task notification in a later turn; while waiting, do not read its transcript, predict its findings, or launch a replacement for the same task.",
    ],
    [
      'directed search',
      "- **Codebase Search:** For simple, directed codebase searches (e.g. for a specific file/class/function) call `tools.grep_search` or `tools.glob` yourself. For broader codebase exploration and deep research, use the 'agent' tool with subagent_type=Explore — it is slower, so only when a directed search proves insufficient or the task clearly requires more than 3 queries.",
    ],
  ])('keeps the condensed %s rule', (_name, rule) => {
    expect(codeModePrompt().split('\n')).toContain(rule);
  });

  it('does not advertise todo_write when it is disabled', () => {
    expect(codeModePrompt()).not.toContain('todo_write');
  });

  it('advertises todo_write when it is enabled', () => {
    expectText(corePrompt({ model: 'gpt-4', todo: true, codeMode: true }), [
      'todo_write',
      '# Task Management',
    ]);
  });

  it('replaces multi-tool parallelism with batching inside one exec program', () => {
    expectText(
      codeModePrompt(),
      [
        '**Batch Into One Program:**',
        'await Promise.allSettled([...])',
        'Inspect every result',
        'String(result.reason)',
        'Keep dependent actions, mutations, and approvals sequential',
      ],
      [
        'await Promise.all([',
        'Call independent tools in parallel; run dependent calls sequentially',
      ],
    );
  });

  it('says the direct controls are not reachable through tools', () => {
    expect(codeModePrompt()).toContain(
      'is called directly and is not reachable through `tools`',
    );
  });

  it('uses the same exec examples for every model family', () => {
    const execExample =
      "[tool_call: exec with source: await tools.run_shell_command({ command: 'node server.js', is_background: true });]";

    expect(codeModePrompt()).toContain(execExample);
    expect(codeModePrompt('qwen3-coder-14b')).toContain(execExample);
    expect(codeModePrompt('qwen3-coder-14b')).not.toContain(
      '<function=run_shell_command>',
    );
    expect(codeModePrompt('qwen-vl-plus')).not.toContain(
      '{"name": "run_shell_command"',
    );
  });

  it('keeps direct calls and parallelism in Direct mode', () => {
    vi.stubEnv('QWEN_CODE_TOOL_CALL_STYLE', 'general');
    expectText(
      getCoreSystemPrompt(undefined, 'gpt-4'),
      [
        "To read files use 'read_file'",
        'Call independent tools in parallel; run dependent calls sequentially',
        '[tool_call: run_shell_command for',
      ],
      ['tools.<jsName>(args)', '**Batch Into One Program:**'],
    );
  });
});

// 【補足】getCustomSystemPrompt(custom, userMemory?): 設定で指定されたカスタムシステムプロンプト
// （文字列、または parts 配列を持つ Content オブジェクト）にユーザーメモリを `---` 区切りで付け足す。
describe('getCustomSystemPrompt', () => {
  const REVIEWER = 'You are a helpful assistant specialized in code review.';

  it('should handle string custom instruction without user memory', () => {
    const result = getCustomSystemPrompt(REVIEWER);
    expect(result).toBe(REVIEWER);
    expect(result).not.toContain('---');
  });

  it('should handle string custom instruction with user memory', () => {
    const userMemory =
      'Remember to be extra thorough.\nFocus on security issues.';
    const result = getCustomSystemPrompt(REVIEWER, userMemory);

    expect(result).toBe(
      'You are a helpful assistant specialized in code review.\n\n---\n\nRemember to be extra thorough.\nFocus on security issues.',
    );
    expect(result).toContain('---');
  });

  it('should handle Content object with parts array and user memory', () => {
    const customInstruction = {
      parts: [
        { text: 'You are a code assistant. ' },
        { text: 'Always provide examples.' },
      ],
    };
    const userMemory = 'User prefers TypeScript examples.';
    const result = getCustomSystemPrompt(customInstruction, userMemory);

    expect(result).toBe(
      'You are a code assistant. Always provide examples.\n\n---\n\nUser prefers TypeScript examples.',
    );
    expect(result).toContain('---');
  });
});

// 【補足】getPlanModeSystemReminder(): plan モード中に毎ターン送る <system-reminder>。編集禁止、
// 計画のループ手順、ツールがブロックされたときに回避策（ラッパーや難読化）で再試行しないこと、を含む。
// プロンプトキャッシュを効かせるため、毎回同じ文字列（決定的）であることも確認する。
describe('getPlanModeSystemReminder', () => {
  it('should return plan mode system reminder with proper structure', () => {
    const result = getPlanModeSystemReminder();

    expect(result).toMatch(/^<system-reminder>[\s\S]*<\/system-reminder>$/);
    expect(result).toContain('Plan mode is active');
    expect(result).toContain('MUST NOT make any edits');
  });

  it('should include workflow instructions', () => {
    expectText(getPlanModeSystemReminder(), [
      'Iterative Planning Workflow',
      '### The Loop',
      'exit_plan_mode tool',
    ]);
  });

  it('should include guidance when a tool is blocked by plan mode', () => {
    const result = getPlanModeSystemReminder();

    expectText(result, [
      'When a Tool is Blocked by Plan Mode',
      'Do NOT retry',
      'wrappers, quoting tricks, aliases, or obfuscation',
      'Pivot to read-only',
    ]);
    // list_directory is opt-in (off by default) — the reminder must not steer
    // the model toward a tool that is not registered.
    // （list_directory はオプトイン（既定でオフ）なので、リマインダーが登録されていないツールへ
    // モデルを誘導してはならない）
    expect(result).not.toContain('list_directory');
    expectText(result, ['does not approve the plan', 'exit Plan mode']);
  });

  it('should be deterministic', () => {
    expect(getPlanModeSystemReminder()).toBe(getPlanModeSystemReminder());
  });
});

// 【補足】getManualPlanExitSystemReminder(mode): ユーザーが exit_plan_mode を経ずに手動で承認モードを
// 切り替えたときにモデルへ伝えるリマインダー。新しいモード名を示し、exit_plan_mode を呼ばないよう指示する。
describe('getManualPlanExitSystemReminder', () => {
  it('should name the new mode and forbid exit_plan_mode', () => {
    const result = getManualPlanExitSystemReminder('default');

    expect(result).toBe(`<system-reminder>
The approval mode changed outside the approved exit_plan_mode flow.
The current approval mode is: default.
Plan mode is no longer active. This notice supersedes any earlier reminder that Plan mode is active. Do not call exit_plan_mode; no plan approval is pending. Continue under the current mode's permissions and confirmation requirements.
</system-reminder>`);
  });

  it('should render whichever mode the user switched to', () => {
    expect(getManualPlanExitSystemReminder('yolo')).toContain(
      'current approval mode is: yolo',
    );
    expect(getManualPlanExitSystemReminder('auto-edit')).toContain(
      'current approval mode is: auto-edit',
    );
  });
});

// 【補足】resolvePathFromEnv(value): QWEN_SYSTEM_MD などの環境変数値を
// { isSwitch: オン/オフ値か, value: 正規化した値または絶対パス, isDisabled: 無効化スイッチか } に変換する。
// 空・空白は未設定扱い、'0'/'false'/'1'/'true'（大文字小文字無視）はスイッチ、それ以外はパスとして
// 絶対パス化・`~` 展開する。ホームディレクトリが取れなければ例外にせず value: null を返す。
describe('resolvePathFromEnv helper function', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const resolved = (
    isSwitch: boolean,
    value: string | null,
    isDisabled = false,
  ) => ({ isSwitch, value, isDisabled });

  describe('when envVar is undefined, empty, or whitespace', () => {
    it.each([
      ['should return null for undefined', undefined],
      ['should return null for empty string', ''],
      ['should return null for whitespace only', '   \n\t  '],
    ])('%s', (_title, input) => {
      expect(resolvePathFromEnv(input)).toEqual(resolved(false, null));
    });
  });

  describe('when envVar is a boolean-like string', () => {
    it.each([
      ['should handle "0" as disabled switch', '0', true],
      ['should handle "false" as disabled switch', 'false', true],
      ['should handle "1" as enabled switch', '1', false],
      ['should handle "true" as enabled switch', 'true', false],
    ] as const)('%s', (_title, input, disabled) => {
      expect(resolvePathFromEnv(input)).toEqual(
        resolved(true, input, disabled),
      );
    });

    it('should be case-insensitive for boolean values', () => {
      expect(resolvePathFromEnv('FALSE')).toEqual(
        resolved(true, 'false', true),
      );
      expect(resolvePathFromEnv('TRUE')).toEqual(resolved(true, 'true'));
    });
  });

  describe('when envVar is a file path', () => {
    it('should resolve absolute paths', () => {
      expect(resolvePathFromEnv('/absolute/path/file.txt')).toEqual(
        resolved(false, path.resolve('/absolute/path/file.txt')),
      );
    });

    it('should resolve relative paths', () => {
      expect(resolvePathFromEnv('relative/path/file.txt')).toEqual(
        resolved(false, path.resolve('relative/path/file.txt')),
      );
    });

    it('should expand tilde to home directory', () => {
      vi.spyOn(os, 'homedir').mockReturnValue(HOME);
      expect(resolvePathFromEnv('~/documents/file.txt')).toEqual(
        resolved(false, path.resolve(path.join(HOME, 'documents/file.txt'))),
      );
    });

    it('should handle standalone tilde', () => {
      vi.spyOn(os, 'homedir').mockReturnValue(HOME);
      expect(resolvePathFromEnv('~')).toEqual(
        resolved(false, path.resolve(HOME)),
      );
    });

    it('should handle os.homedir() errors gracefully', () => {
      vi.spyOn(os, 'homedir').mockImplementation(() => {
        throw new Error('Cannot resolve home directory');
      });
      expect(resolvePathFromEnv('~/documents/file.txt')).toEqual(
        resolved(false, null),
      );
    });
  });
});

// 【補足】「新規アプリケーション作成」の長い手順はシステムプロンプトから外し、new-app スキルへの参照だけを
// 残していることを検証する（常時送るプロンプトのトークン数を減らし、必要時だけスキルとして読み込む設計）。
describe('New Applications workflow deferred to skill', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('SANDBOX', undefined);
  });

  it('system prompt does not contain the full New Applications workflow', () => {
    vi.mocked(isGitRepository).mockReturnValue(false);
    expectText(
      getCoreSystemPrompt(),
      [],
      [
        'Autonomously implement and deliver a visually appealing',
        'Websites (Frontend):',
        'npx create-react-app',
      ],
    );
  });

  it('system prompt references the new-app skill', () => {
    vi.mocked(isGitRepository).mockReturnValue(false);
    expectText(getCoreSystemPrompt(), ['new-app', '## New Applications']);
  });
});

// 【補足】getCompressionPrompt(): 会話履歴がコンテキストウィンドウを圧迫したときに、履歴を要約（圧縮）させる
// ためのプロンプト。要約は <state_snapshot> XML の 9 つの節で構成し、下書き用の <analysis> は後で除去される。
// 呼び出し元は services/chatCompressionService.ts。
describe('getCompressionPrompt', () => {
  it('uses the <state_snapshot> XML envelope with all 9 required section tags', () => {
    const prompt = getCompressionPrompt();
    expect(prompt).toContain('<state_snapshot>');
    expect(prompt).toContain('</state_snapshot>');
    expect(prompt).toContain('<primary_request_and_intent>');
    expect(prompt).toContain('<key_technical_concepts>');
    expect(prompt).toContain('<files_and_code_sections>');
    expect(prompt).toContain('<errors_and_fixes>');
    expect(prompt).toContain('<problem_solving>');
    expect(prompt).toContain('<all_user_messages>');
    expect(prompt).toContain('<pending_tasks>');
    expect(prompt).toContain('<current_work>');
    expect(prompt).toContain('<next_step>');
  });

  it('instructs the model to wrap reasoning in an <analysis> block', () => {
    const prompt = getCompressionPrompt();
    expect(prompt).toContain('<analysis>');
    // Must signal that <analysis> is stripped (so the model knows it is a
    // drafting scratchpad, not part of the final summary).
    // （<analysis> が除去されることを伝えなければならない（それが最終的な要約の一部ではなく、
    // 下書き用のメモ書きだとモデルに分かるように））
    expect(prompt).toMatch(/<analysis>.*stripped|stripped.*<analysis>/is);
  });

  it('asks for the <all_user_messages> section to be chronological and inclusive', () => {
    const prompt = getCompressionPrompt();
    // The actual mandate text — verbatim-but-not-VERBATIM-policed.
    // （実際の指示文。原文に近い形で確認するが、一字一句までは取り締まらない）
    expect(prompt).toMatch(/all user messages.*chronological/i);
    expect(prompt).toContain('"ok"');
    expect(prompt).toContain('"continue"');
  });

  it('does NOT include the resume trailer in the prompt body', () => {
    // The trailer lives in postCompactAttachments.postProcessSummary, not in
    // the prompt. Keeping it out of the prompt saves output tokens per
    // compaction and prevents wording drift.
    // （再開用の末尾文は postCompactAttachments.postProcessSummary 側にあり、プロンプトには無い。
    // プロンプトから外しておくことで、圧縮のたびに出力トークンを節約でき、言い回しのぶれも防げる）
    const prompt = getCompressionPrompt();
    expect(prompt).not.toMatch(
      /resume.*directly|continue the conversation from where it left off/i,
    );
  });
});

// 【補足】resolveInteractionMode(config): Config から対話モードを決める。優先順位は
// Zed 連携 または stream-json 入力 → 'acp'、対話的なテキスト入力 → 'interactive'、それ以外 → 'headless'。
// この結果がプロンプトの自己紹介文や質問に関する指針を切り替える。
describe('resolveInteractionMode', () => {
  const modeOf = (opts: {
    zed?: boolean;
    inputFormat?: string;
    interactive?: boolean;
  }) =>
    resolveInteractionMode({
      getExperimentalZedIntegration: () => opts.zed ?? false,
      getInputFormat: () => opts.inputFormat ?? InputFormat.TEXT,
      isInteractive: () => opts.interactive ?? false,
    });
  const { TEXT, STREAM_JSON } = InputFormat;

  it("resolves the Zed integration to 'acp'", () => {
    expect(modeOf({ zed: true })).toBe('acp');
  });

  it("resolves a stream-json session to 'acp' so the model may still ask questions", () => {
    // Must match the runtime question/permission sites, which treat a
    // stream-json session as ACP-capable (the host relays the question).
    // （実行時の質問/権限確認の箇所と一致しなければならない。それらは stream-json セッションを ACP 対応
    // （ホストが質問を中継する）として扱っている）
    expect(modeOf({ inputFormat: STREAM_JSON })).toBe('acp');
  });

  it("resolves an interactive text session to 'interactive'", () => {
    expect(modeOf({ inputFormat: TEXT, interactive: true })).toBe(
      'interactive',
    );
  });

  it("resolves a non-interactive text session to 'headless'", () => {
    expect(modeOf({ inputFormat: TEXT, interactive: false })).toBe('headless');
  });

  it("prefers 'acp' over 'interactive' for a stream-json session (ACP precedence)", () => {
    expect(modeOf({ inputFormat: STREAM_JSON, interactive: true })).toBe('acp');
  });

  it('treats a missing getInputFormat as a text session', () => {
    // getInputFormat is optional on the structural type; its absence must not
    // throw and must not resolve to 'acp'.
    // （getInputFormat は構造的型の上では省略可能なので、それが無くても例外を投げず、'acp' と判定しないこと）
    const withoutFormat = (interactive: boolean) =>
      resolveInteractionMode({
        getExperimentalZedIntegration: () => false,
        isInteractive: () => interactive,
      });
    expect(withoutFormat(true)).toBe('interactive');
    expect(withoutFormat(false)).toBe('headless');
  });
});

// 【補足】assembleSystemPrompt({ base, contextFiles, appendPrompt, autoMemory }): システムプロンプトの各層を
// `---` 区切りで「安定（base）→ コンテキスト（QWEN.md 等）→ 揮発（追加指示・自動メモリ）」の順に結合する。
// 空や空白だけの層は区切りごと省く。変わりにくいものを先頭に置くことでプロンプトキャッシュの再利用を
// 狙っていると考えられる【推測】。
describe('assembleSystemPrompt', () => {
  it('joins all layers in stable -> context -> volatile order', () => {
    const result = assembleSystemPrompt({
      base: 'BASE',
      contextFiles: 'CONTEXT_FILES',
      appendPrompt: 'APPEND',
      autoMemory: 'AUTO_MEMORY',
    });

    expect(result).toBe(
      'BASE\n\n---\n\nCONTEXT_FILES\n\n---\n\nAPPEND\n\n---\n\nAUTO_MEMORY',
    );
  });

  it('returns only the base when every other layer is empty', () => {
    expect(assembleSystemPrompt({ base: 'BASE' })).toBe('BASE');
    expect(
      assembleSystemPrompt({
        base: 'BASE',
        contextFiles: '',
        appendPrompt: '   ',
        autoMemory: '',
      }),
    ).toBe('BASE');
  });

  it('skips empty slots without leaving separators behind', () => {
    const result = assembleSystemPrompt({
      base: 'BASE',
      appendPrompt: 'APPEND',
      autoMemory: 'AUTO_MEMORY',
    });

    expect(result).toBe('BASE\n\n---\n\nAPPEND\n\n---\n\nAUTO_MEMORY');
  });

  it('matches the composition getCoreSystemPrompt produces for the same inputs', () => {
    // getCoreSystemPrompt(userMemory, ..., appendInstruction) must be
    // byte-identical to assembling its base with the same context slots —
    // both paths go through assembleSystemPrompt.
    // （getCoreSystemPrompt(userMemory, ..., appendInstruction) は、同じコンテキスト枠を使ってベースを
    // 組み立てた結果とバイト単位で同一でなければならない。どちらの経路も assembleSystemPrompt を通る）
    const base = getCoreSystemPrompt(undefined, undefined, undefined);
    const viaParams = getCoreSystemPrompt('MEMORY', undefined, 'APPEND');
    const viaAssembler = assembleSystemPrompt({
      base,
      contextFiles: 'MEMORY',
      appendPrompt: 'APPEND',
    });

    expect(viaParams).toBe(viaAssembler);
  });
});
