/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subagents/builtin-agents.ts の BuiltinAgentRegistry（Qwen Code に最初から組み込まれている
// サブエージェント定義の一覧）の単体テスト。general-purpose / Explore / statusline-setup / review-agent /
// claude-code / codex などの定義が、期待するツール一覧・システムプロンプトの要点・実行方法を持つことを固定する。
// レジストリは subagents/subagent-manager.ts から参照され、Agent ツールでサブエージェントを起動するときの定義になる。
// システムプロンプトは文字列そのものではなく「契約となる重要な一文」を toContain で検証している
// （文言の細かな調整では壊れず、重要な指示が消えたときだけ失敗させるため）。
import { describe, it, expect } from 'vitest';
import { ToolNames } from '../tools/tool-names.js';
import {
  BuiltinAgentRegistry,
  DEFAULT_BUILTIN_SUBAGENT_TYPE,
  REVIEW_BUILTIN_SUBAGENT_TYPE,
} from './builtin-agents.js';

describe('BuiltinAgentRegistry', () => {
  describe('getBuiltinAgents', () => {
    it('should return array of builtin agents with correct properties', () => {
      // 【補足】すべての組み込みエージェントが level='builtin'、filePath='<builtin:名前>'（実ファイルを持たない印）を持つことを確認する。
      // toMatchObject は指定したプロパティだけを部分一致で比べる（他のプロパティがあっても失敗しない）。
      const agents = BuiltinAgentRegistry.getBuiltinAgents();

      expect(agents).toBeInstanceOf(Array);
      expect(agents.length).toBeGreaterThan(0);

      agents.forEach((agent) => {
        expect(agent).toMatchObject({
          name: expect.any(String),
          description: expect.any(String),
          systemPrompt: expect.any(String),
          level: 'builtin',
          filePath: `<builtin:${agent.name}>`,
          isBuiltin: true,
        });
      });
    });

    it('should include general-purpose agent', () => {
      // 【補足】汎用サブエージェントのプロンプトに「親エージェントのために働く」「無関係な変更を保持する」
      // 「報告前に事実確認する」などの行動規範が含まれていることを確認する。
      const agents = BuiltinAgentRegistry.getBuiltinAgents();
      const generalAgent = agents.find(
        (agent) => agent.name === 'general-purpose',
      );

      expect(generalAgent).toBeDefined();
      expect(generalAgent?.description).toContain('General-purpose agent');
      expect(generalAgent?.systemPrompt).toContain(
        'general-purpose subagent working for a parent agent',
      );
      expect(generalAgent?.systemPrompt).toContain(
        'Preserve unrelated user changes',
      );
      expect(generalAgent?.systemPrompt).toContain(
        'Verify factual claims before reporting',
      );
      expect(generalAgent?.systemPrompt).toContain(
        'run the smallest relevant checks',
      );
      expect(generalAgent?.systemPrompt).toContain(
        'Report uncertainty or blockers',
      );
    });

    it('should let the Explore agent inherit the main model', () => {
      // 【補足】model が undefined なら、親（メインセッション）のモデルをそのまま使う。
      const exploreAgent = BuiltinAgentRegistry.getBuiltinAgent('Explore');

      expect(exploreAgent).toBeDefined();
      expect(exploreAgent?.model).toBeUndefined();
    });

    it('keeps the Explore agent read-only without banning shell pipelines', () => {
      // 【補足】Explore（コード探索用）は状態を変えるツール（TODO 書き込み・メモリ保存・ユーザーへの質問）を持たない。
      // 一方、読み取り専用コマンド同士のパイプ（`|`）は許可する文言になっていること、
      // 旧来の「(>, >>, |) を禁止」という過剰な制限が戻っていないことを確認する。
      const exploreAgent = BuiltinAgentRegistry.getBuiltinAgent('Explore');

      expect(exploreAgent?.tools).not.toContain(ToolNames.TODO_WRITE);
      expect(exploreAgent?.tools).not.toContain(ToolNames.MEMORY);
      expect(exploreAgent?.tools).not.toContain(ToolNames.ASK_USER_QUESTION);
      expect(exploreAgent?.systemPrompt).toContain(
        'pipelines are allowed when every command is read-only',
      );
      expect(exploreAgent?.systemPrompt).not.toContain('(>, >>, |)');
    });

    // Regression for #7126: Explore is a read-only search worker that
    // typically runs as a subagent with no human in the loop. An
    // interactive question tool would block the pipeline forever.
    //
    // 日本語
    // #7126 の回帰テストです。Explore は読み取り専用の検索担当です。
    // 通常、人が介在しないサブエージェントとして実行されます。
    // 対話で質問するツールがあると、処理が返答を待ち続けます。
    it('should not give the Explore agent the interactive question tool', () => {
      const exploreAgent = BuiltinAgentRegistry.getBuiltinAgent('Explore');

      expect(exploreAgent?.tools).toBeDefined();
      expect(exploreAgent?.tools).not.toContain('ask_user_question');
    });

    it('reports a missing status-line input to the parent without asking the user', () => {
      // 【補足】statusline-setup も人に質問せず、足りない情報は親エージェントへ報告して設定を変更せずに止まること。
      const statuslineAgent =
        BuiltinAgentRegistry.getBuiltinAgent('statusline-setup');

      expect(statuslineAgent?.tools).not.toContain(ToolNames.ASK_USER_QUESTION);
      expect(statuslineAgent?.systemPrompt).toContain(
        'report that blocker to the parent agent',
      );
      expect(statuslineAgent?.systemPrompt).toContain(
        'stop without modifying settings',
      );
    });
  });

  describe('getBuiltinAgent', () => {
    // 【補足】claude-code / codex は内蔵エンジンではなく外部のネイティブエージェント（executor）として起動され、
    // 既定ではバックグラウンドではなくフォアグラウンドで実行される。it.each は表形式のパラメータ化テスト。
    it.each([
      ['claude-code', 'acp', 'claude-agent-acp'],
      ['codex', 'codex', 'codex'],
    ])(
      'runs %s through its native executor in the foreground by default',
      (name, kind, command) => {
        expect(BuiltinAgentRegistry.getBuiltinAgent(name)).toMatchObject({
          executor: { kind, command },
          background: false,
        });
      },
    );

    it('should return correct agent for valid name', () => {
      const agent = BuiltinAgentRegistry.getBuiltinAgent('general-purpose');

      expect(agent).toMatchObject({
        name: 'general-purpose',
        level: 'builtin',
        filePath: '<builtin:general-purpose>',
        isBuiltin: true,
      });
    });

    it('should return null for invalid name', () => {
      // 【補足】見つからない場合は undefined ではなく null を返す契約。
      expect(BuiltinAgentRegistry.getBuiltinAgent('invalid')).toBeNull();
      expect(BuiltinAgentRegistry.getBuiltinAgent('')).toBeNull();
    });
  });

  describe('isBuiltinAgent', () => {
    it('should return true for valid builtin agent names', () => {
      expect(BuiltinAgentRegistry.isBuiltinAgent('general-purpose')).toBe(true);
    });

    it('should return false for invalid names', () => {
      expect(BuiltinAgentRegistry.isBuiltinAgent('invalid')).toBe(false);
      expect(BuiltinAgentRegistry.isBuiltinAgent('')).toBe(false);
    });
  });

  describe('getBuiltinAgentNames', () => {
    it('should return array of agent names', () => {
      const names = BuiltinAgentRegistry.getBuiltinAgentNames();

      expect(names).toBeInstanceOf(Array);
      expect(names).toContain('general-purpose');
      expect(names.every((name) => typeof name === 'string')).toBe(true);
    });
  });

  describe('consistency', () => {
    // 【補足】一覧取得・名前取得・個別取得・存在判定の 4 つのメソッドが同じデータを返すこと（食い違いの防止）。
    it('should maintain consistency across all methods', () => {
      const agents = BuiltinAgentRegistry.getBuiltinAgents();
      const names = BuiltinAgentRegistry.getBuiltinAgentNames();

      // Names should match agents
      //
      // 日本語
      // 名前がエージェントと一致するはずです。
      expect(names).toEqual(agents.map((agent) => agent.name));

      // Each name should be valid
      //
      // 日本語
      // それぞれの名前が有効なはずです。
      names.forEach((name) => {
        expect(BuiltinAgentRegistry.isBuiltinAgent(name)).toBe(true);
        expect(BuiltinAgentRegistry.getBuiltinAgent(name)).toBeDefined();
      });
    });
  });

  describe('review-agent', () => {
    // 【補足】review-agent は /review スキルが観点ごとに並列起動するレビュー担当のサブエージェント。
    // 以下のテストは、ツール一覧を絞ることでプロンプトのトークン量を抑えていること、
    // システムプロンプトの重要な契約文が消えていないことを守る。
    // The whole point of this agent type is the `tools` field. A type that
    // declares none takes AgentCore.prepareTools' inherit-everything branch
    // and is handed every deferred schema on every turn — measured at 21,178
    // prompt tokens per turn against this list's 3,447 (DESIGN.md — The
    // inherited tool surface). So these assertions are about the token bill,
    // not about tidiness.
    //
    // 日本語
    // このエージェント型で重要なのは tools フィールドです。
    // 指定がないエージェント型は AgentCore.prepareTools の全継承経路を通り、
    // ターンごとに遅延ツールすべてのスキーマを受け取ります。
    // 測定時は1ターンあたり21,178プロンプトトークンで、この一覧は3,447でした。
    // 継承されるツールの範囲については DESIGN.md を参照してください。
    // これらのアサーションで守るのは、トークンの消費量です。
    it('declares an explicit tool list', () => {
      const agent = BuiltinAgentRegistry.getBuiltinAgent(
        REVIEW_BUILTIN_SUBAGENT_TYPE,
      );

      // `getBuiltinAgent` returns `null` on a miss, and vitest's
      // `toBeDefined()` accepts `null` — so this must be `not.toBeNull()` or a
      // renamed/removed entry sails through.
      //
      // 日本語
      // getBuiltinAgent は見つからなければ null を返し、Vitest の
      // toBeDefined() は null でも通ります。そのため not.toBeNull() を使います。
      // 項目を改名または削除した場合に失敗するようにするためです。
      expect(agent).not.toBeNull();
      // A SET plus a length, not an ordered array: declaration order carries
      // no semantics — `getFunctionDeclarationsFiltered` maps names to schemas
      // in whatever order it is handed — so alphabetising the list, or
      // grouping reads before writes, would turn the suite red while changing
      // nothing. Every tooth survives: adding `tool_search`, dropping `edit`,
      // or declaring `['*']` still fails.
      //
      // 日本語
      // 宣言順に意味がないため、順序付き配列ではなく集合と件数を検証します。
      // getFunctionDeclarationsFiltered は名前をスキーマに対応づけますが、
      // 名前を受け取る順序は問いません。アルファベット順に並べ替えたり、
      // 読み取りを先に、書き込みを後にまとめたりしても、挙動は同じです。
      // こうした順序の変更でテストを失敗させず、tool_search の追加や edit の削除、
      // ['*'] の宣言は引き続き検出します。
      expect(new Set(agent!.tools)).toEqual(
        new Set([
          ToolNames.READ_FILE,
          ToolNames.GREP,
          ToolNames.GLOB,
          ToolNames.SHELL,
          ToolNames.WRITE_FILE,
          ToolNames.EDIT,
        ]),
      );
      expect(agent!.tools).toHaveLength(6);
    });

    it('pins the contract lines of its system prompt', () => {
      // Without these the prompt is unpinned: a probe blanking it to '' left
      // every other test in this change green, while every dimension agent
      // would have launched with no instructions at all — the same silent
      // failure the `tools` assertions above exist to prevent.
      //
      // 日本語
      // これらの検証がなければ、プロンプトを誤って消しても検出できません。
      // 試しに空文字列にしても、ほかのテストはすべて通りました。
      // その状態では各観点のエージェントが指示なしに起動します。
      // 上の tools アサーションが防ぐのと同じ、気づきにくい失敗です。
      const agent = BuiltinAgentRegistry.getBuiltinAgent(
        REVIEW_BUILTIN_SUBAGENT_TYPE,
      );
      expect(agent).not.toBeNull();
      const prompt = agent!.systemPrompt;

      expect(prompt).toContain('one part of a code review');
      // The assignment outranks everything else, including this prompt.
      //
      // 日本語
      // 作業の割り当て内容は、このプロンプトを含むほかの指示より優先されます。
      expect(prompt).toContain('read that file first');
      expect(prompt).toContain('the entirety of your instructions');
      // …and the assignment is not always a FILE. Agent 8 is built with no
      // brief on disk — SKILL.md appends its domain brief inline — so a
      // prompt asserting "your assignment is a file" would send that
      // specialist after one that does not exist, from `systemInstruction`,
      // which outranks the launch prompt carrying the real assignment.
      //
      // 日本語
      // 割り当て内容がファイルとは限りません。Agent 8 にはディスク上の指示書がなく、
      // SKILL.md が担当領域の指示を本文に直接追加します。
      // 「作業の割り当てはファイルです」と書くと、
      // 実際の割り当てを伝える起動プロンプトより優先度の高い systemInstruction が、
      // 存在しないファイルを専門エージェントに探させることになります。
      expect(prompt).toContain('When the launch prompt names no brief');
      // The shared-tree restraint `general-purpose` used to carry.
      //
      // 日本語
      // general-purpose が以前持っていた、共有作業ツリーに関する制約です。
      expect(prompt).toContain('Preserve unrelated changes in the tree');
      // The output contract the orchestrator's aggregation depends on.
      //
      // 日本語
      // オーケストレーターが結果を集約するために期待する出力形式です。
      expect(prompt).toContain(
        'Report in the format your assignment specifies',
      );
      // A question would block forever — these run with no human in the loop.
      //
      // 日本語
      // 人が介在しないため、質問すると返答を待ち続けます。
      expect(prompt).toContain('never ask a question');

      // The cwd rule is SCOPED. A blanket "never `cd`" closes the Step 4
      // verifier's only route to its scratch tree: that tree is a SIBLING of
      // the review worktree (`<worktree>-scratch-<label>`), so
      // `run_shell_command(directory:)` fails the workspace check and `cd` is
      // the remaining way in. SKILL.md forbids only `cd` INTO the pinned
      // working directory, and this must not be broader than that.
      //
      // 日本語
      // cwd（作業ディレクトリ）に関するルールは範囲を限定している。一律に「`cd` 禁止」とすると、Step 4 の検証役が
      // スクラッチ用ツリーへ入る唯一の手段が塞がれる: そのツリーはレビュー用 worktree の「兄弟」
      // （`<worktree>-scratch-<label>`）なので、`run_shell_command(directory:)` はワークスペース外として拒否され、
      // 残る手段が `cd` になる。SKILL.md が禁じているのは固定された作業ディレクトリ「の中へ」`cd` することだけで、
      // このプロンプトもそれより広く禁止してはならない。
      expect(prompt).not.toContain('Never `cd`');
      expect(prompt).toContain('that is where `cd` belongs');

      // Role-NEUTRAL: this prompt is `systemInstruction` for every role the
      // review launches, including one that reads no diff (Agent 7) and two
      // that rule on a findings file. A frame bounding scope to "your diff
      // ranges", or a blanket confidence bar, would override their briefs
      // from above — see the comment on the entry itself.
      //
      // 日本語
      // プロンプトは特定の役割に限定しません。レビューが起動するすべての役割に共通の systemInstruction です。
      // 差分を一切読まない Agent 7 や、
      // 所見ファイルを判定する2つの役割も使います。
      // 「担当差分の範囲」や一律の確度の基準を課すと、これらの役割に渡した個別の指示を上書きします。
      // 詳しくは該当エントリーのコメントを参照してください。
      expect(prompt).not.toContain('diff ranges');
      expect(prompt).not.toContain('Silence is better than noise');
    });

    it('omits the tools that would re-open the inherited surface', () => {
      const agent = BuiltinAgentRegistry.getBuiltinAgent(
        REVIEW_BUILTIN_SUBAGENT_TYPE,
      );
      // Without this a missing entry collapses to `[]`, which satisfies every
      // `not.toContain` below trivially.
      //
      // 日本語
      // この確認がなければ、項目が欠けたときに [] となり、
      // 下の not.toContain が常に通ります。
      expect(agent).not.toBeNull();
      const tools = agent!.tools ?? [];

      // Both halves of the deferred-tool bridge would defeat a closed list.
      //
      // 日本語
      // 遅延ツールの橋渡しに使う2つのツールは、いずれも限定された一覧を超えて利用可能なツールを広げます。
      expect(tools).not.toContain(ToolNames.TOOL_SEARCH);
      expect(tools).not.toContain(ToolNames.TOOL_CALL);
      // SKILL is not merely unused: its presence injects the startup skills
      // catalogue into the agent's first user turn, which measured 3,623
      // tokens against 504 without it.
      //
      // 日本語
      // SKILL があると、起動時のスキル一覧がエージェントの最初のユーザーターンに挿入されます。
      // 測定時は3,623トークンでした。
      // SKILL がない場合は504トークンでした。
      expect(tools).not.toContain(ToolNames.SKILL);
      // AGENT would otherwise be granted — `prepareTools` special-cases it and
      // nesting is allowed by default — so this is a deliberate capability
      // removal: review parts are leaf workers whose findings must return
      // inline for the orchestrator to aggregate.
      //
      // 日本語
      // prepareTools が特別扱いし、既定で入れ子を許可しているため、そのままなら AGENT も利用できます。
      // レビューの各担当エージェントでは、この機能を意図的に外します。
      // 各エージェントは末端の担当として所見を直接返し、
      // オーケストレーターが集約できるようにします。
      expect(tools).not.toContain(ToolNames.AGENT);
    });

    it('leaves general-purpose as the only builtin that inherits every tool', () => {
      // general-purpose inherits everything by design; every other builtin
      // must declare a real list. `prepareTools` takes the inherit branch on
      // `hasWildcard || (no strings && no inline decls)`, so a declared
      // `['*']` is the same surface as declaring nothing — both are caught.
      //
      // 日本語
      // general-purpose は仕様としてすべてを継承します。ほかの組み込みエージェントには、
      // 実際に使用するツールの一覧を記載する必要があります。
      // prepareTools は hasWildcard || (no strings && no inline decls) の条件で全継承の経路を通ります。
      // ['*'] は無指定と同じ範囲のツールを与えるため、どちらもテストで検出します。
      const inheriting = BuiltinAgentRegistry.getBuiltinAgents()
        .filter((agent) => agent.executor === undefined)
        .filter(
          (agent) =>
            !agent.tools ||
            agent.tools.length === 0 ||
            agent.tools.includes('*'),
        )
        .map((agent) => agent.name);

      expect(inheriting).toEqual([DEFAULT_BUILTIN_SUBAGENT_TYPE]);
    });
  });
});
