/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review load-rules`: read project-specific code-review rules from
// the **base branch** of a PR and emit a combined Markdown file.
//
// Rules are loaded from the base branch (not the PR branch) so a malicious
// PR cannot inject `.qwen/review-rules.md` content that bypasses scrutiny.
// Sources, in order:
//
//   1. `.qwen/review-rules.md`
//   2. `.github/copilot-instructions.md` (preferred)
//      OR `copilot-instructions.md` (fallback — only one is loaded)
//   3. `AGENTS.md` — only the `## Code Review` section
//   4. `QWEN.md`   — only the `## Code Review` section
//
// Missing files are skipped silently. If no rules are found, the script
// writes an empty file (or omits the file when `--out` is not given) and
// reports "no rules found" so the caller can skip the rule-injection step.
// qwen review load-rules は PR のベースブランチからプロジェクト固有のコードレビュールールを読み、1 つの Markdown ファイルにまとめる。
// 悪意ある PR が審査を回避する .qwen/review-rules.md の内容を注入できないよう、PR ブランチではなくベースから取得する。
// 読み取り順は .qwen/review-rules.md、.github/copilot-instructions.md（なければルートの copilot-instructions.md のみ）、AGENTS.md の「Code Review」節、QWEN.md の同名の節。
// 存在しないファイルは読み飛ばす。
// ルールが見つからなければ空ファイルを作成し、--out が指定されなければファイルは作成しない。
// 「no rules found」と報告し、呼び出し側がルール追加の処理を省けるようにする。
//
// 【補足】このファイルの役割: /review スキル（packages/core/src/skills/bundled/review/SKILL.md の Step 2）が
// 実行する `qwen review load-rules <base_ref> --out <path>` サブコマンドの実装。
// packages/cli/src/commands/review.ts で yargs のサブコマンドとして登録される。
// 出力ファイルは後続の agent-prompt --roster / emit-workflow が読み、各レビューエージェントへの指示（brief）に埋め込む。
// ファイル読み取りは作業ツリーではなく `git show <ref>:<path>` で行うため、チェックアウト状態に依存しない。
// 【注意: 実装との差異】上の英語コメントは「--out が無ければファイルを省略」とあるが、
// 下の yargs 定義では --out は demandOption: true（必須）であり、常にファイルが書き出される。

import type { CommandModule } from 'yargs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { gitProbe } from './lib/git.js';

// 【補足】yargs が解析したコマンドライン引数の型。base_ref は位置引数（snake_case のまま yargs から渡る）。
interface LoadRulesArgs {
  base_ref: string;
  out: string;
}

// 【補足】Markdown 本文から「## Code Review」節（見出し行を含む）を切り出す。見つからなければ null。
// 見出しの一致は大文字小文字を区別しない（/i）。「### 」などの下位見出しは節の一部として残る。
// 戻り値型 `string | null` はユニオン型で、Java の「null を返しうる String」を型で明示したもの。
export function extractCodeReviewSection(content: string): string | null {
  // Find `## Code Review` heading and return everything up to the next
  // top-level `## ` heading, or end of file. Done with line-based scanning
  // rather than a regex with `\Z` (which JS doesn't support).
  // 「## Code Review」見出しを探し、次の同階層の「## 」見出しまたはファイル末尾までを返す。
  // JavaScript の正規表現は \Z をサポートしないため、行単位で走査する。
  const lines = content.split('\n');
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (start < 0) {
      if (/^## Code Review\s*$/i.test(line)) start = i;
    } else if (/^## /.test(line)) {
      end = i;
      break;
    }
  }
  if (start < 0) return null;
  return lines.slice(start, end).join('\n').trim();
}

// 【補足】baseRef 上の各ルールファイルを順に読み、見出し付きのセクションを「---」区切りで連結する。
// 戻り値: combined = 連結済み Markdown、loaded = 実際に取り込めたファイル、
// unread = Git 自体を実行できず読めなかったファイル（「存在しない」とは区別される）。
// 戻り値の型をインライン（オブジェクト型リテラル）で書いており、Java のように専用クラスを定義していない。
export function loadCombined(baseRef: string): {
  combined: string;
  loaded: string[];
  unread: string[];
} {
  const sections: string[] = [];
  const loaded: string[] = [];
  // A source git could not be ASKED about is not an absent source. `status ===
  // null` is `gitProbe`'s "the command could not be run at all" — a launch
  // directory this process must not resolve through, a spawn failure, a timeout
  // — while git answers a path absent at the ref with 128. Collapsing the two
  // wrote an empty rules file and printed "No review rules found", which
  // `agent-prompt --roster` stapled into every agent brief: the whole fan-out
  // ran with none of the project's `## Code Review` rules and nothing in the
  // run said why. `comment-status` gives its own untrusted-worktree degradation
  // a distinct warning for exactly this reason.
  // Git に問い合わせられない状態と、指定した ref にファイルが存在しない状態は区別する。
  // 前者では gitProbe の status が null になる（このプロセスが経由してはいけない起動ディレクトリ、プロセス起動失敗、タイムアウトなど）。
  // 後者の Git 終了値は 128。
  // 両者をまとめると空のルールファイルが生成され、「No review rules found」が agent-prompt --roster を介して全担当者への指示に入り、プロジェクトの「Code Review」ルールが適用されない理由も伝わらない。
  // comment-status が信頼できないワークツリーでの機能制限を個別の警告にしているのも同じ理由である。
  const unread: string[] = [];
  // 【補足】`git show <ref>:<path>` でファイル内容を取得するヘルパー（アロー関数のクロージャで unread を更新する）。
  // gitProbe は例外を投げず、失敗時は out=null を返す。status===null（起動不能）のときだけ unread に記録する。
  const showFile = (path: string): string | null => {
    const { out, status } = gitProbe('show', `${baseRef}:${path}`);
    if (status === null) unread.push(path);
    return out;
  };

  // 1. Qwen-native rules.
  // 1. Qwen 固有のルール。
  const qwenRules = showFile('.qwen/review-rules.md');
  if (qwenRules) {
    sections.push(`### From .qwen/review-rules.md\n\n${qwenRules.trim()}`);
    loaded.push('.qwen/review-rules.md');
  }

  // 2. Copilot-compatible rules: prefer .github/copilot-instructions.md;
  //    only fall back to root-level copilot-instructions.md if the
  //    preferred one doesn't exist on the base branch.
  // 2. Copilot 互換ルール。
  // .github/copilot-instructions.md を優先し、ベースブランチに存在しない場合だけルートの copilot-instructions.md を使う。
  const copilotPreferred = showFile('.github/copilot-instructions.md');
  if (copilotPreferred) {
    sections.push(
      `### From .github/copilot-instructions.md\n\n${copilotPreferred.trim()}`,
    );
    loaded.push('.github/copilot-instructions.md');
  } else {
    const copilotFallback = showFile('copilot-instructions.md');
    if (copilotFallback) {
      sections.push(
        `### From copilot-instructions.md\n\n${copilotFallback.trim()}`,
      );
      loaded.push('copilot-instructions.md');
    }
  }

  // 3. AGENTS.md — extract Code Review section only.
  // 3. AGENTS.md からは「Code Review」節だけを抽出する。
  const agentsMd = showFile('AGENTS.md');
  if (agentsMd) {
    const section = extractCodeReviewSection(agentsMd);
    if (section) {
      sections.push(`### From AGENTS.md\n\n${section}`);
      loaded.push('AGENTS.md');
    }
  }

  // 4. QWEN.md — extract Code Review section only.
  // 4. QWEN.md からは「Code Review」節だけを抽出する。
  const qwenMd = showFile('QWEN.md');
  if (qwenMd) {
    const section = extractCodeReviewSection(qwenMd);
    if (section) {
      sections.push(`### From QWEN.md\n\n${section}`);
      loaded.push('QWEN.md');
    }
  }

  return {
    combined: sections.join('\n\n---\n\n'),
    loaded,
    unread,
  };
}

// 【補足】コマンド本体。ルールを集めて --out に書き出し（出力先ディレクトリは recursive で作成）、
// 結果を標準出力の 1 行で報告する。報告は 3 種類:
//   1. 読めないソースがあれば warning（ファイルは「空」ではなく「不完全」と明示）
//   2. 何も取り込めなければ「No review rules found / could be read」
//   3. 取り込めたら「Loaded N rule source(s) ...」
// オーケストレーター（LLM）はこの文言を読んで後続処理を判断する。
async function runLoadRules(args: LoadRulesArgs): Promise<void> {
  const { base_ref: baseRef, out } = args;
  const { combined, loaded, unread } = loadCombined(baseRef);

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, combined, 'utf8');

  if (unread.length > 0) {
    writeStdoutLine(
      `warning: could not read ${unread.length} rule source(s) from ${baseRef} — ` +
        `${unread.join(', ')}. ${out} is INCOMPLETE rather than empty by ` +
        `choice, so every agent brief built from it is missing them. Run the ` +
        `review from a checkout outside the review temp dir.`,
    );
  }
  if (loaded.length === 0) {
    writeStdoutLine(
      unread.length === 0
        ? `No review rules found on ${baseRef}; wrote empty file to ${out}`
        : `No review rules could be read on ${baseRef}; wrote an incomplete file to ${out}`,
    );
  } else {
    writeStdoutLine(
      `Loaded ${loaded.length} rule source(s) from ${baseRef} → ${out}: ${loaded.join(', ')}`,
    );
  }
}

// 【補足】yargs の CommandModule 定義（command/describe/builder/handler）。
// packages/cli/src/commands/review.ts で `.command(loadRulesCommand)` として登録される。
// handler の `argv as unknown as LoadRulesArgs` は yargs の汎用型から自前の型への強制キャスト（実行時チェックは無い）。
export const loadRulesCommand: CommandModule = {
  command: 'load-rules <base_ref>',
  describe:
    'Read project review rules from the base branch (.qwen/review-rules.md, .github/copilot-instructions.md, AGENTS.md, QWEN.md) and write a combined Markdown file',
  builder: (yargs) =>
    yargs
      .positional('base_ref', {
        type: 'string',
        demandOption: true,
        describe:
          'Base ref to read rules from — typically the PR base branch (e.g. "origin/main"). Loading from the base branch (not the PR branch) prevents a malicious PR from injecting bypass rules.',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe:
          'Output Markdown path (will be overwritten — empty if no rules found)',
      }),
  handler: async (argv) => {
    await runLoadRules(argv as unknown as LoadRulesArgs);
  },
};
