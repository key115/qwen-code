/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skills/workflow-authoring-skill.ts（と、その判断ロジック本体である
// skills/bundled-reference.ts）の単体テスト。Workflow ツールの説明文で、スクリプト作成用リファレンス
// （同梱スキル workflow-authoring）をモデルにどう届けるか（ルート）を決める処理を検証する。ルートは 4 種類:
// - 'skill': Skill ツールでスキルを読むよう案内する（通常）
// - 'skill-via-tool-search': Skill ツールが遅延（deferred）ツールなので、tool_search → tool_call 経由で読むよう案内する
// - 'inline': スキルに到達する手段が無いので、リファレンス本文をツール説明文に直接埋め込む
// - 'withheld': ユーザーがスキルを無効化しているので何も載せない
// 結果は tools/workflow/workflow.ts（ツール構築時）と core/workflow-intent.ts（毎ターンのリマインダー）で使われる。
// 判断を誤ると、到達できない案内を出す・毎リクエストに大きな本文を載せてトークンを浪費する、といった問題になる。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ToolMode } from '../tools/code-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import { parseSkillContent } from './skill-load.js';
import {
  isToolHiddenBehindToolSearch,
  readWorkflowAuthoringReference,
  resolveWorkflowAuthoringRoute,
  resolveWorkflowAuthoringSurface,
  WORKFLOW_AUTHORING_SKILL_NAME,
} from './workflow-authoring-skill.js';

// 【補足】テストファイルと同じディレクトリの bundled/workflow-authoring/SKILL.md への絶対パス。
// ESM には CommonJS の __dirname が無いため、import.meta.url（このファイルの URL）から組み立てる。
const SKILL_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'bundled',
  WORKFLOW_AUTHORING_SKILL_NAME,
  'SKILL.md',
);

// 【補足】stubConfig() に渡す、テストごとの環境条件。省略したものは「通常のセッション」の既定値になる。
interface StubOptions {
  skillManager?: boolean;
  /** `null` models a registry that cannot answer. （`null` は、問い合わせに答えられないツールレジストリを表す。） */
  toolNames?: string[] | null;
  deferred?: string[];
  /** `settings.tools.visible`: deferred, but declared from session start. （`settings.tools.visible`: 遅延ツールだが、セッション開始時からスキーマが宣言されている。） */
  visibleTools?: string[];
  /** Deferred tools already revealed through ToolSearch. （ToolSearch で既に公開（reveal）された遅延ツール。） */
  revealed?: string[];
  disabledNames?: string[];
  disabledLevels?: string[];
  /** `Config.getToolMode()` — defaults to direct mode. （`Config.getToolMode()` の値。既定は direct モード。） */
  toolMode?: ToolMode;
}

/**
 * A config that answers exactly the questions the route asks. `isSkillEnabled`
 * decides on the name it is handed, as the real one does, so a drift in the
 * name the production code probes turns the disabled-by-name case red.
 *
 * 日本語
 * ルート判定が問い合わせる内容にちょうど答える Config。`isSkillEnabled` は本物と同様に渡された名前で
 * 判断するので、本番コードが問い合わせる名前がずれると「名前で無効化」のケースが失敗する。
 * 【補足】`as unknown as Config` で、必要なメソッドだけを持つ偽オブジェクトを Config 型として扱っている。
 */
function stubConfig(options: StubOptions = {}) {
  const {
    skillManager = true,
    toolNames = [
      ToolNames.SKILL,
      ToolNames.WORKFLOW,
      ToolNames.TOOL_SEARCH,
      ToolNames.TOOL_CALL,
    ],
    deferred = [],
    visibleTools = [],
    revealed = [],
    disabledNames = [],
    disabledLevels = [],
    toolMode = ToolMode.Direct,
  } = options;
  // Like the real one, a level other than `bundled` finds no owner and answers
  // false, so a drift in the level the production code passes fails every row.
  //
  // 日本語
  // 本物と同様に、`bundled` 以外のレベルでは所有者が見つからず false を返す。そのため本番コードが渡すレベルが
  // ずれると、すべての行が失敗する。
  const isSkillEnabled = vi.fn(
    (skill: { name: string; level?: string }) =>
      skill.level === 'bundled' && !disabledNames.includes(skill.name),
  );
  const config = {
    getSkillManager: () => (skillManager ? {} : null),
    getToolRegistry: () => ({
      getAllToolNames: () => toolNames ?? undefined,
      isPermissionDeferred: (name: string) => deferred.includes(name),
      isDeferredToolRevealed: (name: string) => revealed.includes(name),
    }),
    getVisibleTools: () => new Set(visibleTools),
    getToolMode: () => toolMode,
    getCodeModeOnly: () => toolMode === ToolMode.CodeModeOnly,
    isSkillEnabled,
    getDisabledSkillLevels: () => new Set(disabledLevels),
  } as unknown as Config;
  return { config, isSkillEnabled };
}

// 【補足】条件を渡してルート判定結果だけを得る短縮ヘルパー。
const route = (options?: StubOptions) =>
  resolveWorkflowAuthoringRoute(stubConfig(options).config);

describe('readWorkflowAuthoringReference', () => {
  it('reads the bundled SKILL.md the Skill tool would load', () => {
    // 【補足】インライン埋め込み用に読むリファレンスが、Skill ツールで読む SKILL.md と同じ本文・ベースディレクトリであること。
    const parsed = parseSkillContent(
      fs.readFileSync(SKILL_PATH, 'utf8'),
      SKILL_PATH,
    );

    const reference = readWorkflowAuthoringReference();

    expect(reference?.body).toBe(parsed.body);
    expect(reference?.baseDir).toBe(path.dirname(SKILL_PATH));
  });
});

describe('resolveWorkflowAuthoringRoute', () => {
  it('points at the skill in an ordinary session', () => {
    const { config, isSkillEnabled } = stubConfig();

    expect(resolveWorkflowAuthoringRoute(config)).toBe('skill');
    // The name is the load-bearing field: for the bundled level the decision
    // rests entirely on whether that exact name is disabled.
    //
    // 日本語
    // 名前が判定を左右する重要なフィールド: bundled レベルでは、判断はその名前が無効化されているかだけで決まる。
    expect(isSkillEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        name: WORKFLOW_AUTHORING_SKILL_NAME,
        level: 'bundled',
      }),
    );
  });

  it('is not affected by a different skill being disabled', () => {
    expect(route({ disabledNames: ['some-other-skill'] })).toBe('skill');
  });

  // A user who turned the reference off asked for the text to go away.
  // Inlining it would put it back into every request at a higher price.
  //
  // 日本語
  // リファレンスを無効化したユーザーは、その文章を消してほしいと求めている。
  // インラインにすると、より高いコスト（毎リクエストのトークン）でそれを復活させてしまう。
  it.each([
    [
      'the skill is disabled by name',
      { disabledNames: [WORKFLOW_AUTHORING_SKILL_NAME] },
    ],
    ['the bundled level is disabled', { disabledLevels: ['bundled'] }],
    // An opt-out must win over "no SkillManager" too: config paths that skip
    // the manager still build tools, and the user still asked for no text.
    //
    // 日本語
    // 無効化（opt-out）は「SkillManager が無い」場合にも優先されなければならない: マネージャーを作らない設定経路でも
    // ツールは構築されるし、ユーザーが文章不要と求めたことに変わりはない。
    [
      'the skill is disabled and skills are off entirely',
      { skillManager: false, disabledNames: [WORKFLOW_AUTHORING_SKILL_NAME] },
    ],
    [
      'the bundled level is disabled and skills are off entirely',
      { skillManager: false, disabledLevels: ['bundled'] },
    ],
    [
      'the skill is disabled and there is no Skill tool either',
      {
        disabledNames: [WORKFLOW_AUTHORING_SKILL_NAME],
        toolNames: [ToolNames.WORKFLOW],
      },
    ],
  ])('withholds the reference when %s', (_case, options: StubOptions) => {
    expect(route(options)).toBe('withheld');
  });

  // No route to any skill: the reference has to travel in the description.
  // 日本語: スキルへ到達する手段が無いので、リファレンスは説明文に載せて運ぶしかない。
  it.each([
    ['skills are off entirely', { skillManager: false }],
    ['the Skill tool is not registered', { toolNames: [ToolNames.WORKFLOW] }],
    [
      'the Skill tool is deferred and no bridge tool is registered',
      {
        toolNames: [ToolNames.SKILL, ToolNames.WORKFLOW],
        deferred: [ToolNames.SKILL],
      },
    ],
    // R27-2: tool_search alone is half a bridge (schema reviewable, never
    // invocable), so inline rather than point at a route the session cannot
    // serve. Mutation check: dropping the TOOL_CALL half of the gate fails it.
    //
    // 日本語
    // R27-2: tool_search だけではブリッジの半分でしかない（スキーマは確認できるが、呼び出しはできない）。
    // そのため、このセッションでは使えないルートを案内せずインラインにする。
    // ミューテーション確認: 判定条件から TOOL_CALL の側を外すとこのケースが失敗する。
    [
      'the Skill tool is deferred and tool_call is missing',
      {
        toolNames: [ToolNames.SKILL, ToolNames.WORKFLOW, ToolNames.TOOL_SEARCH],
        deferred: [ToolNames.SKILL],
      },
    ],
  ])('inlines when %s', (_case, options: StubOptions) => {
    expect(route(options)).toBe('inline');
  });

  // A `tools.eager` allowlist that omits the Skill tool keeps its schema out
  // of the request while leaving it registered. The pointer still works, one
  // bridge hop (tool_search review, then tool_call) away, and has to say so.
  //
  // 日本語
  // Skill ツールを含まない `tools.eager` 許可リストでは、Skill ツールは登録されたままスキーマだけがリクエストから外れる。
  // 案内はブリッジ 1 段（tool_search で確認 → tool_call で呼ぶ）先で引き続き有効で、そのことを明記する必要がある。
  it('routes through ToolSearch when the Skill tool is deferred', () => {
    expect(route({ deferred: [ToolNames.SKILL] })).toBe(
      'skill-via-tool-search',
    );
  });

  // R1-21: CodeModeOnly hides `tool_call` (`code-mode.ts` HIDDEN_TOOLS), so
  // a deferred Skill tool there is reached through the `exec` binding, not
  // the bridge — the route must stay `skill`, because a bridge pointer would
  // send the model to `tool_call`, which it cannot call, and a tool that
  // freezes its surface at construction (AgentTool) would carry the dead
  // instruction for the whole session. Mutation check: dropping the
  // CodeModeOnly guard in bundled-reference.ts turns this red.
  //
  // 日本語
  // R1-21: CodeModeOnly では `tool_call` が隠される（`code-mode.ts` の HIDDEN_TOOLS）。そのため遅延された Skill ツールには
  // ブリッジではなく `exec` バインディング経由で到達する。ルートは `skill` のままでなければならない。ブリッジを案内すると
  // モデルを呼べない `tool_call` へ向かわせ、構築時に説明文を固定するツール（AgentTool）はその無効な指示をセッション中
  // ずっと抱えることになるからである。ミューテーション確認: bundled-reference.ts の CodeModeOnly ガードを外すと失敗する。
  it('points straight at the skill when CodeModeOnly hides the bridge', () => {
    expect(
      route({ toolMode: ToolMode.CodeModeOnly, deferred: [ToolNames.SKILL] }),
    ).toBe('skill');
  });

  // Deferred is not the same as hidden: `tools.visible` declares the schema
  // from session start, so the Skill tool is in every request and a detour
  // note would be false.
  //
  // 日本語
  // 遅延（deferred）は非表示と同じではない: `tools.visible` はセッション開始時からスキーマを宣言するので、
  // Skill ツールは毎リクエストに含まれ、遠回りの注記は誤りになる。
  it('points straight at the skill when a deferred Skill tool is listed in tools.visible', () => {
    expect(
      route({ deferred: [ToolNames.SKILL], visibleTools: [ToolNames.SKILL] }),
    ).toBe('skill');
  });

  // A ToolSearch reveal, unlike `tools.visible`, is dropped by `/clear`, while
  // the route is recorded once per session: pointing straight at a skill that
  // happened to be revealed at build time goes wrong after the next `/clear`;
  // the conditional detour stays true either way.
  //
  // 日本語
  // ToolSearch による公開は `tools.visible` と違い `/clear` で取り消されるが、ルートはセッションで 1 回しか記録されない:
  // 構築時にたまたま公開されていたスキルを直接案内すると、次の `/clear` 後に誤りになる。
  // 条件付きの遠回り案内なら、どちらの場合も正しい。
  it.each([
    ['revealed when the route is decided', [ToolNames.SKILL]],
    ['un-revealed again, as after /clear', []],
  ])(
    'keeps the ToolSearch detour for a deferred Skill tool %s',
    (_case, revealed: string[]) => {
      expect(route({ deferred: [ToolNames.SKILL], revealed })).toBe(
        'skill-via-tool-search',
      );
    },
  );

  // A config that cannot answer is not evidence of absence. Guessing "inline"
  // would put the whole reference into every request of the session; guessing
  // "skill" costs at most one failed Skill call.
  //
  // 日本語
  // 答えられない Config は「存在しない」ことの証拠ではない。"inline" と推測するとリファレンス全体を
  // セッションの全リクエストに載せることになるが、"skill" と推測しても失うのは最大で Skill 呼び出し 1 回の失敗だけ。
  it('assumes the skill is reachable when the registry has no tool list', () => {
    expect(route({ toolNames: null })).toBe('skill');
  });

  it('assumes the skill is reachable when the config throws', () => {
    // 【補足】ツールレジストリ未構築などで例外が出ても、例外を伝播させず 'skill' にフォールバックすること。
    const config = {
      getSkillManager: () => ({}),
      getToolRegistry: () => {
        throw new Error('registry not built yet');
      },
    } as unknown as Config;

    expect(resolveWorkflowAuthoringRoute(config)).toBe('skill');
  });
});

describe('resolveWorkflowAuthoringSurface', () => {
  // 【補足】ルート（route）から、説明文に載せる表現（surface: pointer / pointer-via-tool-search / inline / withheld）への
  // 対応表を確認する。`%o` は引数オブジェクトをテスト名に埋め込む書式。
  it.each([
    [{}, 'pointer'],
    [{ deferred: [ToolNames.SKILL] }, 'pointer-via-tool-search'],
    [
      {
        toolMode: ToolMode.CodeModeOnly,
        deferred: [ToolNames.SKILL],
      },
      'pointer',
    ],
    [
      {
        deferred: [ToolNames.SKILL],
        toolNames: [ToolNames.SKILL, ToolNames.WORKFLOW, ToolNames.TOOL_SEARCH],
      },
      'inline',
    ],
    [{ toolNames: [ToolNames.WORKFLOW] }, 'inline'],
    [{ disabledNames: [WORKFLOW_AUTHORING_SKILL_NAME] }, 'withheld'],
  ])('maps %o to %s', (options: StubOptions, surface) => {
    const { config } = stubConfig(options);
    expect(resolveWorkflowAuthoringSurface(config)).toBe(surface);
  });
});

// Asked again on every turn (the keyword reminder asks it of the Workflow tool),
// so a reveal counts here — unlike the route, which is recorded once.
//
// 日本語
// こちらは毎ターン問い合わせ直される（キーワードリマインダーが Workflow ツールについて尋ねる）ので、
// 一度記録されるルートと違い、ToolSearch による公開（reveal）がここでは考慮される。
describe('isToolHiddenBehindToolSearch', () => {
  it.each([
    ['deferred', { deferred: [ToolNames.WORKFLOW] }, true],
    [
      'deferred and revealed',
      { deferred: [ToolNames.WORKFLOW], revealed: [ToolNames.WORKFLOW] },
      false,
    ],
    [
      'deferred and listed in tools.visible',
      { deferred: [ToolNames.WORKFLOW], visibleTools: [ToolNames.WORKFLOW] },
      false,
    ],
    ['not deferred', {}, false],
    [
      'deferred but CodeModeOnly hides the bridge',
      {
        deferred: [ToolNames.WORKFLOW],
        toolMode: ToolMode.CodeModeOnly,
      },
      false,
    ],
  ])('answers for a tool that is %s', (_case, options: StubOptions, hidden) => {
    const { config } = stubConfig(options);
    expect(isToolHiddenBehindToolSearch(config, ToolNames.WORKFLOW)).toBe(
      hidden,
    );
  });
});

// The real read failing, not a substituted function: a module mock of this
// file would never run its own try/catch. `node:fs` is replaced only for this
// file's path, and the module registry is reset because the reference is
// cached process-wide once read.
//
// 日本語
// 置き換えた関数ではなく、実際の読み込みを失敗させる: このファイルをモジュールごとモックすると、
// 自身の try/catch が実行されない。`node:fs` はこのファイルのパスに対してだけ置き換え、リファレンスは一度読むと
// プロセス全体でキャッシュされるため、モジュールレジストリをリセットする。
// 【補足】vi.doMock は（vi.mock と違い）巻き上げ（hoisting）されないため、この後の動的 import() にだけ効く。
// afterEach で doUnmock + resetModules し、他のテストへ影響が残らないようにしている。
describe('when the bundled reference cannot be read', () => {
  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.resetModules();
  });

  it('degrades to no reference and a pointer, without throwing', async () => {
    vi.resetModules();
    const unreadable = path.join(WORKFLOW_AUTHORING_SKILL_NAME, 'SKILL.md');
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      return {
        ...actual,
        readFileSync: ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
          if (String(file).endsWith(unreadable)) {
            throw new Error('EACCES: permission denied');
          }
          return (actual.readFileSync as (...args: unknown[]) => unknown)(
            file,
            ...rest,
          );
        }) as typeof actual.readFileSync,
      };
    });
    const fresh = await import('./workflow-authoring-skill.js');
    const { config } = stubConfig({ toolNames: [ToolNames.WORKFLOW] });

    expect(() => fresh.readWorkflowAuthoringReference()).not.toThrow();
    expect(fresh.readWorkflowAuthoringReference()).toBeNull();
    // No route to the skill and nothing to inline: the pointer is the only
    // text left that names the reference.
    //
    // 日本語
    // スキルへのルートも埋め込む本文も無い: リファレンスの名前を示せる文章は案内（pointer）だけが残る。
    expect(fresh.resolveWorkflowAuthoringRoute(config)).toBe('inline');
    expect(fresh.resolveWorkflowAuthoringSurface(config)).toBe('pointer');
  });
});
