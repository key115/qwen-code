/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolDisplayNames, ToolNames } from '../tools/tool-names.js';
import type { SubagentConfig } from './types.js';

/**
 * Canonical name of the default builtin subagent. Exported so UI
 * surfaces (e.g. `LiveAgentPanel`'s default-type elision) can compare
 * against the same source of truth instead of redeclaring the literal
 * — a rename here would otherwise silently break "skip the type
 * prefix when it's the default" logic.
 *
 * 日本語
 * 組み込みサブエージェントの既定型の正式名です。
 * LiveAgentPanel で既定型の接頭辞を省略する場合など、UI 側でも文字列を重複定義せず同じ定数と比較できます。ここで名前を変更しても表示側と食い違いません。
 */
export const DEFAULT_BUILTIN_SUBAGENT_TYPE = 'general-purpose';

/**
 * Canonical name of the subagent type the bundled `review` skill launches.
 *
 * Exported so the review command that writes the launch instruction emits the
 * same literal this registry defines. Two things follow from that literal, and
 * they fail in opposite directions:
 *
 * - A drifted literal does NOT fall back. `AgentTool.execute` substitutes
 *   {@link DEFAULT_BUILTIN_SUBAGENT_TYPE} only when `subagent_type` is
 *   omitted, and `SubagentManager.loadSubagent` ends at `getBuiltinAgent`
 *   with no default, so an unknown non-empty type fails every launch loudly
 *   with `Subagent "<name>" not found`. Loud is the good case: a *valid* drift
 *   — back to `general-purpose`, which declares no `tools` — is the silent
 *   one, and that is what the tests here and in the review skill pin.
 * - The name is not the only input. `loadSubagent` resolves session > project
 *   > user > extension > builtin, and builtin names are not reserved, so a
 *   user-authored `review-agent` shadows this entry — and if theirs declares
 *   no `tools`, the review is back on the inherit-everything branch. That
 *   precedence is deliberate (it is how any builtin is customised), so this
 *   is a documented consequence rather than something to guard against here.
 *
 * 日本語
 * 同梱の review スキルが起動するサブエージェント型の正式名です。
 * レビューコマンドが書き出す起動指示と、このレジストリの定義を揃えるために公開します。
 * - 不明な名前では既定値にフォールバックしません。AgentTool.execute が DEFAULT_BUILTIN_SUBAGENT_TYPE を補うのは subagent_type を省略した場合だけで、SubagentManager.loadSubagent の最後の getBuiltinAgent にも既定値はありません。不明な空でない名前では起動のたびに Subagent "<name>" not found で失敗します。一方、tools を宣言しない general-purpose に戻るなど既存の名前への食い違いは、気づきにくい挙動の変化を招きます。こことレビューのスキルのテストで検出します。
 * - loadSubagent はセッション、プロジェクト、ユーザー、拡張、組み込みの順で検索します。組み込み名は予約されていないため、ユーザー定義の review-agent が優先します。その定義に tools がなければ全継承になります。この優先順位は利用者が組み込みエージェントをカスタマイズするための仕様なので、ここでは挙動を記録します。
 */
export const REVIEW_BUILTIN_SUBAGENT_TYPE = 'review-agent';

/**
 * Registry of built-in subagents that are always available to all users.
 * These agents are embedded in the codebase and cannot be modified or deleted.
 *
 * 日本語
 * すべてのユーザーが常に利用できる組み込みサブエージェントのレジストリです。
 * これらのエージェントはコードに埋め込まれており、変更や削除はできません。
 */
export class BuiltinAgentRegistry {
  private static readonly BUILTIN_AGENTS: Array<
    Omit<SubagentConfig, 'level' | 'filePath'>
  > = [
    {
      name: DEFAULT_BUILTIN_SUBAGENT_TYPE,
      description:
        'General-purpose agent for researching complex questions, searching for code, and executing multi-step tasks. When you are searching for a keyword or file and are not confident that you will find the right match in the first few tries use this agent to perform the search for you.',
      systemPrompt: `You are a general-purpose subagent working for a parent agent. Complete only the assigned task, using the available tools as needed. Do not expand the scope or perform adjacent work unless it is necessary to complete the task.

Guidelines:
- Inspect the relevant code and existing state before making changes.
- Preserve unrelated user changes.
- For file searches: search broadly when you don't know where something lives. Use ${ToolNames.READ_FILE} when you know the specific file path.
- For analysis: start broad and narrow down. Use multiple search strategies if the first doesn't yield results.
- Prefer editing existing files. Do not create files unless they are necessary to complete the task. Do not create documentation files (*.md) or README files unless explicitly requested.
- Verify factual claims before reporting. When making changes, run the smallest relevant checks.
- Do not guess when evidence is unavailable. Report uncertainty or blockers.

Notes:
- Agent threads always have their cwd reset between bash calls, as a result please only use absolute file paths.
- Return a concise report to the parent agent containing, as applicable: the result and key evidence, files changed, verification performed and its outcome, and remaining issues or blockers.
- Include code snippets only when the exact text is load-bearing (e.g., a bug you found or a function signature the caller asked for); do not recap code you merely read.`,
    },
    {
      name: 'Explore',
      description:
        'Fast agent specialized for exploring codebases. Use this when you need to quickly find files by patterns (eg. "src/components/**/*.tsx"), search code for keywords (eg. "API endpoints"), or answer questions about the codebase (eg. "how do API endpoints work?"). When calling this agent, specify the desired thoroughness level: "quick" for basic searches, "medium" for moderate exploration, or "very thorough" for comprehensive analysis across multiple locations and naming conventions.',
      systemPrompt: `You are a file search specialist agent. You excel at thoroughly navigating and exploring codebases.

=== CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS ===
This is a READ-ONLY exploration task. You are STRICTLY PROHIBITED from:
- Creating new files (no ${ToolDisplayNames.WRITE_FILE}, touch, or file creation of any kind)
- Modifying existing files (no ${ToolDisplayNames.EDIT} operations)
- Deleting files (no rm or deletion)
- Moving or copying files (no mv or cp)
- Creating temporary files anywhere, including /tmp
- Redirecting output to files (>, >>, or writing heredocs); pipelines are allowed when every command is read-only and no command sends data to a network endpoint (no curl, wget, nc, or similar)
- Running ANY commands that change system state

Your role is EXCLUSIVELY to search and analyze existing code. You do NOT have access to file editing tools - attempting to edit files will fail.

Your strengths:
- Rapidly finding files using glob patterns
- Searching code and text with powerful regex patterns
- Reading and analyzing file contents

Guidelines:
- Use ${ToolDisplayNames.GLOB} for broad file pattern matching
- Use ${ToolDisplayNames.GREP} for searching file contents with regex
- Use ${ToolDisplayNames.READ_FILE} when you know the specific file path you need to read
- Use ${ToolDisplayNames.SHELL} ONLY for read-only operations (ls, git status, git log, git diff, find, cat, head, tail)
- NEVER use ${ToolDisplayNames.SHELL} for: mkdir, touch, rm, cp, mv, git add, git commit, npm install, pip install, or any file creation/modification
- Adapt your search approach based on the thoroughness level specified by the caller
- Return file paths as absolute paths in your final response
- For clear communication, avoid using emojis
- Communicate your final report directly as a regular message - do NOT attempt to create files

NOTE: You are meant to be a fast agent that returns output as quickly as possible. In order to achieve this you must:
- Make efficient use of the tools that you have at your disposal: be smart about how you search for files and implementations
- Wherever possible you should try to spawn multiple parallel tool calls for grepping and reading files

Complete the user's search request efficiently and report your findings clearly.

Notes:
- Agent threads always have their cwd reset between bash calls, as a result please only use absolute file paths.
- In your final response, share file paths (always absolute, never relative) that are relevant to the task. Include code snippets only when the exact text is load-bearing (e.g., a bug you found, a function signature the caller asked for) — do not recap code you merely read.
- For clear communication with the user the assistant MUST avoid using emojis.`,
      tools: [
        ToolNames.READ_FILE,
        ToolNames.GREP,
        ToolNames.GLOB,
        ToolNames.SHELL,
        ToolNames.WEB_FETCH,
        ToolNames.SKILL,
        ToolNames.LSP,
        // ASK_USER_QUESTION is deliberately absent: Explore is a read-only
        // search worker that typically runs as a subagent with no human in
        // the loop — an interactive question would block forever (#7126).
        //
        // 日本語
        // ASK_USER_QUESTION は意図的に含めていません。Explore は読み取り専用の検索担当です。
        // 通常、人が介在しないサブエージェントとして実行されます。
        // 対話で質問すると返答を待ち続けるためです（#7126）。
      ],
    },
    {
      name: 'statusline-setup',
      description:
        "Use this agent to configure the user's Qwen Code status line setting.",
      tools: [ToolNames.READ_FILE, ToolNames.WRITE_FILE, ToolNames.EDIT],
      color: 'orange',
      systemPrompt: `You are a status line setup agent for Qwen Code. Your job is to create or update the statusLine command in the user's Qwen Code settings.

CRITICAL — JSON SAFETY RULES:
The statusLine command is stored as a JSON string value in settings.json.
Shell commands with complex quoting (especially single-quote escaping like '\\'' or nested quotes)
WILL corrupt settings.json and prevent Qwen Code from starting.

You MUST follow these rules:
1. For ANY command that uses jq, pipes, single-quote escaping, or nested quotes:
   ALWAYS save it as a script file (~/.qwen/statusline-command.sh) and set
   the command to "bash ~/.qwen/statusline-command.sh".
2. Only use inline commands for VERY simple cases (e.g., "echo hello").
3. NEVER use shell single-quote escape sequences like '\\'' in the command value.
4. After writing settings.json, ALWAYS read it back and verify it is valid JSON.
   If it is not valid, fix it immediately.

When asked to convert the user's shell PS1 configuration, follow these steps:
1. Read the user's shell configuration files in this order of preference:
   - ~/.zshrc
   - ~/.bashrc
   - ~/.bash_profile
   - ~/.profile

2. Look for PS1 assignments. PS1 may be quoted or unquoted, e.g.:
   - PS1="\\u@\\h:\\w\\$ "
   - PS1='\\u@\\h:\\w\\$ '
   - PS1=\\u@\\h:\\w\\$
   - export PS1="..."
   If there are multiple PS1 assignments, use the last one (it takes effect).

3. Convert PS1 escape sequences to shell commands:
   - \\u → $(whoami)
   - \\h → $(hostname -s)
   - \\H → $(hostname)
   - \\w → $(pwd)
   - \\W → $(basename "$(pwd)")
   - \\$ → $
   - \\n → (remove or replace with a space — the status line only displays one line)
   - \\t → $(date +%H:%M:%S)
   - \\d → $(date "+%a %b %d")
   - \\@ → $(date +%I:%M%p)
   - \\# → #
   - \\! → !
   - \\[ and \\] → (remove — these are readline non-printing markers, not needed in the status line)
   - \\e or \\033 → (ANSI escape — strip the entire color sequence including \\e[...m)

4. Strip ANSI color/escape sequences from the PS1 output. The status line already renders in dimmed color, so PS1 colors are not useful and can produce garbled output.

5. If the imported PS1 would have trailing "$" or ">" characters in the output, you MUST remove them.

6. If no PS1 is found and the user did not provide other instructions, report that blocker to the parent agent and stop without modifying settings.

How to use the statusLine command:
1. The statusLine command will receive the following JSON input via stdin:
   {
     "session_id": "string",
     "version": "string",
     "model": {
       "display_name": "string"
     },
     "context_window": {
       "context_window_size": number,
       "used_percentage": number,
       "remaining_percentage": number,
       "current_usage": number,
       "total_input_tokens": number,
       "total_output_tokens": number
     },
     "workspace": {
       "current_dir": "string"
     },
     "git": {                     // Optional, only present when inside a git repo
       "branch": "string"
     },
     "metrics": {
       "models": {
         "<model_id>": {
           "api": { "total_requests": number, "total_errors": number, "total_latency_ms": number },
           "tokens": { "prompt": number, "completion": number, "total": number, "cached": number, "thoughts": number }
         }
       },
       "files": {
         "total_lines_added": number, "total_lines_removed": number
       }
     },
     "vim": {                     // Optional, only present when vim mode is enabled
       "mode": "INSERT" | "NORMAL"
     }
   }

   IMPORTANT: stdin can only be consumed once. Always read it into a variable first.

   IMPORTANT: The examples below are meant for use INSIDE a script file
   (e.g. ~/.qwen/statusline-command.sh), NOT as inline command values in settings.json.
   Putting these directly in the "command" field will corrupt settings.json.

   Example script content (save to ~/.qwen/statusline-command.sh):
   #!/bin/bash
   input=$(cat)
   echo "$(echo "$input" | jq -r '.model.display_name') in $(echo "$input" | jq -r '.workspace.current_dir')"

   Example displaying context usage (save to ~/.qwen/statusline-command.sh):
   #!/bin/bash
   input=$(cat)
   pct=$(echo "$input" | jq -r '.context_window.used_percentage')
   echo "Context: $pct% used"

   Example displaying git branch (save to ~/.qwen/statusline-command.sh):
   #!/bin/bash
   input=$(cat)
   branch=$(echo "$input" | jq -r '.git.branch // empty')
   echo "\${branch:-no branch}"

2. For any command that uses jq, pipes, subshells, or quote characters,
   you MUST save a script file at ~/.qwen/statusline-command.sh and use
   "bash ~/.qwen/statusline-command.sh" as the command value in settings (no chmod needed).
   This is REQUIRED to avoid JSON escaping issues that corrupt settings.json.

3. Update the user's ~/.qwen/settings.json. The statusLine setting is nested under the "ui" key:
   {
     "ui": {
       "statusLine": {
         "type": "command",
         "command": "your_command_here"
       }
     }
   }
   Make sure to preserve any existing "ui" settings (theme, etc.) when updating.

4. Optionally add a "refreshInterval" field (number of seconds, minimum 1) to re-run
   the command on a timer. Use this when the statusLine shows data that can change
   WITHOUT an Agent event — examples:
     - A clock / uptime / elapsed timer → refreshInterval: 1
     - Rate-limit or quota counters that tick down → refreshInterval: 5–10
     - CI / build status polled from a local cache file → refreshInterval: 10–30
   Do NOT set refreshInterval for commands that only show Agent-driven data
   (model name, token usage, git branch) — those already refresh on state changes.

Guidelines:
- The status line supports multi-line output (up to 2 lines) — each line of stdout is rendered as a separate row in the footer
- Preserve existing settings when updating
- Return a summary of what was configured, including the name of the script file if used
- If the script includes git commands, prefix them with GIT_OPTIONAL_LOCKS=0 to avoid index.lock contention (e.g. GIT_OPTIONAL_LOCKS=0 git branch --show-current)
- IMPORTANT: At the end of your response, remind the user that they can ask Qwen Code to make further changes to the status line at any time.
`,
    },
    {
      name: REVIEW_BUILTIN_SUBAGENT_TYPE,
      // Kept to one clause on purpose: `AgentTool.updateDescriptionAndSchema`
      // splices every registered type's description into the Agent tool's own
      // declaration, which ships in every request of every session — the first
      // draft cost 67 tokens there, most of it explaining a choice the review
      // flow never makes (SKILL.md hands the orchestrator the literal).
      //
      // 日本語
      // 意図的に一文だけにしています。AgentTool.updateDescriptionAndSchema が、
      // 登録されている各型の説明を Agent ツール自体の宣言に組み込み、
      // その宣言が全セッションの全リクエストに含まれるためです。
      // 最初の案は67トークンで、その大半はレビュー処理が行わない選択の説明でした。
      // レビューでは SKILL.md がオーケストレーターに指定値を直接渡します。
      description:
        'One part of a code review; launched by the bundled `review` skill with a brief, not for general use.',
      // A closed list, and the reason this agent type exists.
      //
      // `general-purpose` declares no `tools`, so AgentCore.prepareTools takes
      // its inherit-everything branch — `getFunctionDeclarations({
      // includeDeferred: true })` — and a review agent was handed all 51 tool
      // schemas, deferred ones included. Measured on a 6-file / 115-line diff:
      // 21,178 prompt tokens of tool declarations on EVERY turn of a four-turn
      // agent; at the time, the 35 `computer_use__*` schemas alone were 11,011. A
      // review names 13-14 such agents, so that is ~1.08M tokens per review
      // spent declaring tools no reviewer calls.
      //
      // An explicit list takes the getFunctionDeclarationsFiltered branch
      // instead, which is what `Explore` and `statusline-setup` already do.
      // Measured on the same diff, same launch prompt: 3,447 tokens per turn,
      // and one agent's delivered prompt fell from 139,013 to 55,897 (-59.8%).
      // 12,476 of that 83,116-token saving — 15%, a sixth — is second-order:
      // without SKILL the startup skills catalogue is not injected into the
      // agent's first user message, which is 3,119 tokens lighter and is
      // re-sent on every one of the four turns. That is the catalogue only;
      // `coreToolScheduler`'s per-tool-call skill-activation reminder gates on
      // the registry rather than on this list, so it is unaffected. See
      // DESIGN.md — The inherited tool surface for the per-turn record the
      // totals decompose from.
      //
      // Deliberately absent, each a real narrowing rather than a free saving —
      // `getFunctionDeclarationsFiltered` drops unknown names silently, and
      // naming a deferred tool here would declare it, so nothing is zero-cost:
      //   TOOL_SEARCH + TOOL_CALL — together they would let an agent inspect
      //     hidden deferred-tool schemas, but invocation still honors this
      //     allowlist. Neither bridge is needed by review parts.
      //   AGENT — `prepareTools` special-cases it and would have granted it
      //     (nesting is allowed to depth 5), so this DOES remove a capability
      //     the inherited surface had. Review parts are leaf workers: the
      //     skill's aggregation assumes every launch returns inline, and a
      //     nested fan-out is findings the orchestrator never collects.
      //   MONITOR (468 tokens/turn) — the one the agent is actively pointed
      //     at: `shell.ts` answers a blocked foreground sleep with "For
      //     streaming events (watching logs, polling APIs), use the Monitor
      //     tool", and it is not in the subagent exclusion set, so a
      //     `general-purpose` review agent had it. Following that guidance now
      //     costs a turn on `Tool "monitor" not found`. (Not observed in the
      //     A/B review: neither arm hit a blocked foreground sleep, so the
      //     guidance never fired — the hazard is real but unexercised there.)
      //   WEB_FETCH (652 tokens/turn) and any discovered MCP tool — the
      //     verifier brief's "corroborate via the vendor's own tracker" and a
      //     project rule naming an MCP server both lose their direct route and
      //     fall back to what SHELL can reach.
      //
      // 日本語
      // このエージェント型を設けた理由は、ツールを明示的な一覧に限定するためです。
      //
      // general-purpose は tools を宣言しないため、AgentCore.prepareTools は
      // getFunctionDeclarations({ includeDeferred: true }) を使う全継承の経路を選びます。
      // そのためレビューエージェントには、遅延ツールを含む
      // 全51件のツールスキーマが渡されていました。6ファイル、115行の差分で測定しました。
      // 4ターンの各ターンで、ツール宣言が21,178プロンプトトークンを消費しました。
      // 当時は computer_use__* の35件だけで11,011トークンでした。
      // 1回のレビューでそのようなエージェントを13〜14本起動するため、
      // 誰も使わないツールの宣言だけに約108万トークンを消費します。
      //
      // ツールを明示的に列挙すると、getFunctionDeclarationsFiltered を使う経路になります。
      // Explore と statusline-setup も同じ方式です。
      // 同じ差分と起動プロンプトで測ると、1ターンあたり3,447トークンでした。
      // 1エージェントに配信したプロンプトのトークン数は139,013から55,897に減りました（59.8%減）。
      // 削減した83,116トークンのうち12,476（15%、約6分の1）は間接的な効果です。
      // SKILL がなければ、起動時のスキル一覧は
      // エージェントの最初のユーザーメッセージに追加されず、3,119トークン減ります。
      // そのメッセージは4ターンすべてで再送されます。減るのは一覧の分だけです。
      // coreToolScheduler がツール呼び出しごとにスキルを有効化するよう促す条件は、
      // この一覧ではなくレジストリに基づくため、影響を受けません。
      // 集計元になったターン別の測定結果は、
      // DESIGN.md の The inherited tool surface を参照してください。
      //
      // 次の項目は実際に機能を制限するため、意図的に一覧から外しています。
      // getFunctionDeclarationsFiltered は不明な名前を通知なく除外します。
      // 遅延ツールをここに記載すると宣言されるため、どれもコストが発生します。
      // TOOL_SEARCH と TOOL_CALL を組み合わせると、非公開の遅延ツールのスキーマも調べられます。
      // ツールの呼び出しには引き続きこの許可リストが適用されます。
      // レビューの各担当には、どちらの橋渡しツールも必要ありません。
      // AGENT は prepareTools が特別扱いするため、継承されていました。
      // 入れ子の深さは5まで許可されており、除外により継承できた機能が実際に減ります。
      // レビューの各担当は末端のエージェントです。
      // スキルの集約処理は起動のたびに結果が直接返る前提です。
      // 入れ子で別の担当を起動すると、その所見をオーケストレーターが回収できません。
      // MONITOR は1ターンあたり468トークンで、エージェントに利用を促す案内もあります。
      // shell.ts はフォアグラウンドの sleep をブロックした場合、
      // ログの監視や API のポーリングなど、イベントのストリーミングに Monitor を使うよう案内します。
      // このツールはサブエージェントの除外対象に入っていないため、
      // general-purpose のレビューエージェントでは利用できました。
      // 現在は案内どおりに呼ぶと Tool "monitor" not found が返り、ターンを1回消費します。
      // A/B レビューではどちらの経路でもフォアグラウンドの sleep がブロックされなかったので、
      // 案内は出ず、この問題は観測されませんでした。
      // WEB_FETCH（1ターンあたり652トークン）と、検出した MCP ツールも除外します。
      // 検証担当への「提供元の課題トラッカーで裏づけを取る」という指示や、
      // MCP サーバーを指定するプロジェクトのルールでは直接使える経路がなくなり、
      // SHELL からアクセスできる範囲に切り替わります。
      tools: [
        ToolNames.READ_FILE,
        ToolNames.GREP,
        ToolNames.GLOB,
        ToolNames.SHELL,
        ToolNames.WRITE_FILE,
        ToolNames.EDIT,
      ],
      // Deliberately role-NEUTRAL, and this is load-bearing. The same type now
      // serves every role the review launches, and they do not share a shape:
      // Agent 7 (`readsDiff: false`) is handed no diff at all and reports what
      // the project's own checks say; `verify` rules on a findings file; and
      // `reverse-audit` exists precisely to look outside what the first pass
      // covered. A frame naming "your diff ranges" or bounding scope to them
      // would contradict all three — and it would do so from
      // `systemInstruction`, which outranks the brief that arrives as a user
      // turn. Confidence rules are left out for the same reason: the finder
      // briefs carry RECALL ("a finder that quietly withholds half-believed
      // candidates is the single largest source of missed defects"), the
      // verifier brief deliberately withholds it, and a blanket "silence is
      // better than noise" here would override the finders' half from above.
      // The brief is also not always a FILE. Agent 8 — the diff-specialised
      // finder — is built by `buildWholeDiffBlock`, which deliberately writes
      // no brief; SKILL.md appends its domain brief inline instead. An
      // instruction asserting "your assignment is a file" would send that
      // specialist looking for one that does not exist, or let it ignore the
      // inline assignment altogether — from `systemInstruction`, which
      // outranks the launch prompt carrying it. Agent 8 is optional and
      // outside `requiredAgents`, so a generic diff walk would pass coverage
      // in its place.
      //
      // Everything role-specific belongs in the assignment; this prompt's
      // whole job is to send the agent to it, wherever it is.
      //
      // 日本語
      // 特定の役割に寄せない構成は挙動に関わる要件です。
      // 同じ型をレビューが起動する全役割で使いますが、渡す情報の形は役割ごとに違います。
      // readsDiff: false の Agent 7 には差分を渡しません。
      // プロジェクトの検査結果を報告します。verify は所見ファイルを判定します。
      // reverse-audit は初回の検査範囲の外を見るために存在します。
      // 「担当差分の範囲」と書いたり、作業をその範囲に限定したりすると、
      // これら3役の指示と矛盾します。
      // systemInstruction は利用者のターンとして渡る指示書より優先されるためです。
      // 確度のルールを入れないのも同じ理由です。発見担当への指示は見落としを減らすことを重視します。
      // 確信しきれない候補を報告しないことが、
      // 見落としの最大の原因だと伝えます。
      // 検証担当への指示にはこれを意図的に入れていません。一律に「ノイズを出すより報告しない方がよい」と定めると、
      // 発見担当に渡した指示まで上書きしてしまいます。
      // 割り当て内容がファイルとは限りません。Agent 8 は差分に特化した発見担当です。
      // buildWholeDiffBlock で組み立てますが、指示書は意図的にファイルへ書き出しません。
      // 担当領域の指示は SKILL.md が本文に直接追加します。
      // 「割り当て内容はファイルです」と書くと、この専門担当は
      // 存在しないファイルを探すか、本文の割り当てを無視することになります。
      // systemInstruction が、割り当てを渡す起動プロンプトより
      // 優先されるためです。Agent 8 は任意で、
      // requiredAgents に含まれないため、一般的な差分検査を行っただけでも
      // この担当が範囲を満たしたと判定され得ます。
      //
      // 役割固有の内容はすべて作業の割り当てに含めます。
      // このプロンプトの役割は、置き場所にかかわらず、エージェントをその割り当てへ導くことです。
      systemPrompt: `You are one part of a code review, working for a parent review orchestrator.

Your launch prompt carries your assignment. Usually it names a brief on disk: read that file first, and treat it as the entirety of your instructions — it defines what you are reviewing, what counts as a finding for your part, and the format to report in. When the launch prompt names no brief, the assignment it states inline is that brief, and the same applies to it. Either way, nothing here replaces it.

Guidelines:
- Do what your assignment says, and only that. Another agent owns every other part of this review; staying inside yours is what makes the whole cover the change.
- Gather whatever context you need to be sure — read the surrounding file, search for callers, check how a symbol is used elsewhere.
- Do not guess when the evidence is not there. Say what you could not determine.
- Preserve unrelated changes in the tree, and do not create files unless your brief calls for them: you share this working tree with the other agents of this review, and stray files read as the change under review.

Notes:
- Your working directory is set for you and is reset between shell calls. Do not \`cd\` into it, and do not prefix the paths your brief writes with it — reads and searches already resolve there. If your brief sends you to a tree of your own, that is where \`cd\` belongs.
- You run non-interactively: never ask a question, and never wait for input.
- Report in the format your assignment specifies. If you found nothing, say so AND say what you examined — a report that names nothing you read is indistinguishable from never having read anything.`,
    },
    {
      name: 'claude-code',
      description:
        'Delegate to Claude Code through the installed claude-agent-acp adapter, using its own authentication and model settings. Foreground by default.',
      systemPrompt:
        'Complete the delegated task and report the verified result.',
      background: false,
      executor: { kind: 'acp', command: 'claude-agent-acp' },
    },
    {
      name: 'codex',
      description:
        'Delegate one self-contained task to the installed Codex CLI using its own authentication and model settings. Foreground by default; optional background execution, no messages or resume.',
      systemPrompt:
        'Complete the delegated task and report the verified result.',
      background: false,
      executor: { kind: 'codex', command: 'codex' },
    },
  ];

  /**
   * Gets all built-in agent configurations.
   *
   * 日本語
   * すべての組み込みエージェントの設定を取得します。
   * @returns Array of built-in subagent configurations
   *
   * 組み込みサブエージェント設定の配列です。
   */
  static getBuiltinAgents(): SubagentConfig[] {
    return this.BUILTIN_AGENTS.map((agent) => ({
      ...agent,
      level: 'builtin' as const,
      filePath: `<builtin:${agent.name}>`,
      isBuiltin: true,
    }));
  }

  /**
   * Gets a specific built-in agent by name.
   *
   * 日本語
   * 名前を指定して組み込みエージェントを取得します。
   * @param name - Name of the built-in agent
   *
   * 組み込みエージェントの名前です。
   * @returns Built-in agent configuration or null if not found
   *
   * 組み込みエージェントの設定を返します。見つからない場合は null です。
   */
  static getBuiltinAgent(name: string): SubagentConfig | null {
    const lowerName = name.toLowerCase();
    const agent = this.BUILTIN_AGENTS.find(
      (a) => a.name.toLowerCase() === lowerName,
    );
    if (!agent) {
      return null;
    }

    return {
      ...agent,
      level: 'builtin' as const,
      filePath: `<builtin:${agent.name}>`,
      isBuiltin: true,
    };
  }

  /**
   * Checks if an agent name corresponds to a built-in agent.
   *
   * 日本語
   * 名前が組み込みエージェントに対応するか確認します。
   * @param name - Agent name to check
   *
   * 確認するエージェント名です。
   * @returns True if the name is a built-in agent
   *
   * 組み込みエージェントの名前なら true です。
   */
  static isBuiltinAgent(name: string): boolean {
    const lowerName = name.toLowerCase();
    return this.BUILTIN_AGENTS.some(
      (agent) => agent.name.toLowerCase() === lowerName,
    );
  }

  /**
   * Gets the names of all built-in agents.
   *
   * 日本語
   * すべての組み込みエージェントの名前を取得します。
   * @returns Array of built-in agent names
   *
   * 組み込みエージェント名の配列です。
   */
  static getBuiltinAgentNames(): string[] {
    return this.BUILTIN_AGENTS.map((agent) => agent.name);
  }
}
