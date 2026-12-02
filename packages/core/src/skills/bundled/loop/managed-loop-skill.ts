/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AUTONOMOUS_SENTINEL_DYNAMIC } from './autonomous-loop.js';
import { LOOP_SENTINEL_DYNAMIC } from './loop-tick-resolver.js';

/**
 * Derives the Managed `/loop` skill (description + body) from the bundled local
 * SKILL.md. The Managed variant differs from the local skill in three ways:
 *  - wording: a Managed schedule is always durable, runs until cancelled (no
 *    7-day expiry), defaults to UTC, and reads only the global
 *    `$QWEN_HOME/loop.md` the wakeup fire resolves (the workspace project copy
 *    is never read);
 *  - surface: it describes only the creators the Session's tool profile
 *    declares, so it never steers the model toward a refused tool;
 *  - fire mechanics: a Managed cron fire does NOT expand loop sentinels and the
 *    model cannot open the Harness-host home file, so the cron path teaches
 *    natural-language prompts and carries no loop.md task-file mode; only the
 *    self-paced wakeup path uses the sentinels the wakeup fire expands (and the
 *    loop.md file mode, which that fire resolves).
 *
 * Shared prose is derived from the bundled source through substitutions that
 * throw when the source sentence is missing, and every top-level section must be
 * classified, so a drift in SKILL.md reddens the parity test rather than silently
 * stale-ing the managed bodies. Java reads the committed JSON sidecar
 * (description + body) for the Session's profile and does no string composition.
 *
 * See docs/design/2026-11-14-managed-loop-skill-asset.md.
 *
 * 日本語
 * 同梱のローカル SKILL.md から、Managed（マネージド実行環境）向けの `/loop` スキル
 * （description + 本文）を導出する。Managed 版はローカルスキルと次の 3 点で異なる:
 *  - 文言: Managed のスケジュールは常に永続（durable）で、キャンセルされるまで動き続け（7 日の
 *    期限なし）、既定のタイムゾーンは UTC、読むのは wakeup 発火が解決するグローバルの
 *    `$QWEN_HOME/loop.md` だけ（ワークスペースのプロジェクト側は決して読まない）。
 *  - 提示範囲: Session のツールプロファイルが宣言する作成ツール（creator）だけを説明し、
 *    拒否されるツールへモデルを誘導しない。
 *  - 発火の仕組み: Managed の cron 発火はループのセンチネルを展開せず、モデルは Harness ホストの
 *    ホームファイルを開けない。そのため cron 経路は自然言語プロンプトを教え、loop.md タスクファイル
 *    モードを持たない。センチネル（とその発火が解決する loop.md ファイルモード）を使うのは、
 *    wakeup 発火が展開する自己ペース経路だけである。
 *
 * 共通の文章は同梱ソースから置換で導出し、置換元の文が見つからなければ例外を投げる。また最上位の
 * 節はすべて分類済みでなければならない。そのため SKILL.md がずれるとパリティテストが赤になり、
 * Managed 版の本文が黙って古くなることはない。Java 側はコミット済みの JSON サイドカー
 * （description + 本文）を Session のプロファイルに応じて読むだけで、文字列の組み立ては行わない。
 *
 * docs/design/2026-11-14-managed-loop-skill-asset.md を参照。
 */

// 【補足】このファイルの役割: ビルド時（開発者が手動実行）に使う生成ロジック。実行時には呼ばれない。
// - 呼び出し元: regenerate-managed-loop-assets.ts（JSON サイドカーを
//   packages/core/src/managed-runtime/contracts/managed-loop-skill-<profile>.json に書き出す）と、
//   managed-loop-skill.test.ts（コミット済み JSON と生成結果がバイト単位で一致するかのパリティテスト）。
// - 生成された JSON は Java 側 packages/managed-agent-server/persistence/.../ManagedLoopSkill.java が読む。
// - 方針: SKILL.md の文章を「置換・切り出し」で再利用し、元の文が見つからなければ throw する。
//   SKILL.md を編集したのに再生成し忘れると、テストやジェネレーターが失敗して気付ける仕組み。

/** The creator surfaces a Managed profile declares — the single source the
 * parity tests iterate, so an added or removed profile cannot drift across
 * hand-kept lists.
 * （Managed のプロファイルが宣言する作成ツールの範囲 — パリティテストが反復する唯一の情報源。
 * プロファイルの追加・削除が、手で管理する複数のリストの間でずれることはない。）
 * 【補足】'union' は CronCreate と LoopWakeup の両方、'cron' は CronCreate のみ、'wakeup' は LoopWakeup のみを持つ。
 * `as const` で配列を readonly のリテラル型タプルにしている。 */
export const MANAGED_LOOP_PROFILES = ['union', 'cron', 'wakeup'] as const;

// 【補足】`(typeof X)[number]` は配列要素の型を取り出す書き方で、結果は 'union' | 'cron' | 'wakeup'。
// 値（配列）から型を導出するので、配列を更新すれば型も自動で追従する。
/** The creator surface a Managed profile declares. （Managed のプロファイルが宣言する作成ツールの範囲） */
export type ManagedLoopProfile = (typeof MANAGED_LOOP_PROFILES)[number];

// 【補足】生成結果。JSON サイドカーにそのまま書き出される形。
export interface ManagedLoopSkill {
  description: string;
  body: string;
}

// 【補足】split(from).join(to) は「すべての出現を置換」する定番の書き方（replaceAll と同等）。
/** A source→managed substitution; throws if the source sentence is absent. （ソース→Managed の置換。置換元の文が無ければ例外を投げる） */
function sub(text: string, from: string, to: string): string {
  if (!text.includes(from)) {
    throw new Error(
      `Managed loop substitution source not found in bundled SKILL.md: ${from.slice(0, 70)}…`,
    );
  }
  return text.split(from).join(to);
}

// 【補足】SKILL.md の「## 見出し」名。節を名前で取り出すためのキー。
const SELF_PACED = 'Prompt-only self-paced path';
const FIXED_INTERVAL = 'Fixed-interval recurring path';
const LOOP_MD = 'loop.md task-file mode';
const AUTONOMOUS = 'Autonomous mode';

// Every top-level section of the bundled SKILL.md must be classified here: a
// new or renamed section fails the generator until it is deliberately consumed
// or ignored, so shared guidance cannot silently drop out of the managed bodies.
// 日本語
// 同梱 SKILL.md の最上位の節はすべてここで分類されていなければならない: 新しい節や名前の変わった節は、
// 意図的に取り込むか無視するまでジェネレーターを失敗させる。共通のガイダンスが Managed 版の本文から
// 黙って抜け落ちることを防ぐ。
const KNOWN_SECTIONS: ReadonlySet<string> = new Set([
  'Subcommands',
  'Parsing',
  SELF_PACED,
  FIXED_INTERVAL,
  LOOP_MD,
  AUTONOMOUS,
  'Input',
]);

// 【補足】戻り値: preamble = 最初の `## ` より前の行、sections = 見出し名 → 見出し行を含む節本文。
// flush はクロージャ（外側の current/buffer を参照する内部関数）で、次の見出しに来たときと最後に呼ぶ。
/** Split a markdown body into its top-level (## ) sections, keeping the preamble. （Markdown 本文を最上位（## ）の節に分割する。最初の見出しより前の前置き部分も保持する） */
function splitSections(body: string): {
  preamble: string;
  sections: Map<string, string>;
} {
  const lines = body.split('\n');
  const preamble: string[] = [];
  const sections = new Map<string, string>();
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (current !== null) sections.set(current, buffer.join('\n'));
  };
  for (const line of lines) {
    const header = /^## (.+)$/.exec(line);
    if (header) {
      flush();
      current = header[1];
      buffer = [line];
    } else if (current === null) {
      preamble.push(line);
    } else {
      buffer.push(line);
    }
  }
  flush();
  return { preamble: preamble.join('\n'), sections };
}

// 【補足】置換は 3 つ: durable を常に true に、7 日の自動失効の説明を「キャンセルまで動く」に、
// 「ローカル時刻の深夜 0 時」を「UTC の深夜 0 時」に。
/** Managed wording applied to the fixed-interval Action section (from source). （ソースの固定間隔の節に Managed 用の文言を当てはめる） */
function managedFixedInterval(section: string): string {
  let out = sub(
    section,
    '`durable`: `true` if the user\'s language implies persistence ("keep doing this", "set this up permanently", "every day even after restart"). Otherwise omit (defaults to session-only).',
    '`durable`: `true` (a Managed schedule is always durable; `durable: false` is refused).',
  );
  out = sub(
    out,
    'the auto-expiry (7 days after creation by default — the CronCreate tool description states the configured limit, which may differ or be disabled), and that they can cancel sooner with CronDelete (include the job ID).',
    'that it runs until cancelled (a Managed schedule does not expire), and that they can cancel with CronDelete (include the job ID).',
  );
  // Managed cron_create defaults the timezone to UTC; "midnight local" is wrong
  // unless the model passes the user's IANA zone. `0 0 */N * *` is a
  // day-of-month step (days 1, 1+N, … resetting at each month start), not a
  // rolling N-day cadence — the source table and its caveat say so, and the
  // managed wording keeps that accurate.
  // 日本語
  // Managed の cron_create はタイムゾーンの既定が UTC なので、モデルがユーザーの IANA タイムゾーンを
  // 渡さない限り「ローカルの深夜 0 時」は誤りになる。`0 0 */N * *` は「日（day-of-month）のステップ」
  // （毎月 1 日、1+N 日、… で月初にリセット）であり、N 日ごとの連続した周期ではない — ソースの表と
  // その注意書きがそう述べており、Managed の文言でもその正確さを保つ。
  out = sub(
    out,
    '| `Nd`               | `0 0 */N * *`          | midnight local on days 1, 1+N, … of each month |',
    "| `Nd`               | `0 0 */N * *`          | midnight UTC on days 1, 1+N, … of each month (pass the user's IANA `timezone` for local midnight) |",
  );
  return out;
}

/** The home-only loop.md intro paragraph (just the intro, not the bullets). （ホーム側だけを対象とした loop.md の導入段落（導入部のみで、箇条書きは含まない）） */
function managedLoopMdIntro(section: string): string {
  const afterHeader = section.replace(/^## loop\.md task-file mode\n\n/, '');
  const introEnd = afterHeader.indexOf('\n\n');
  const intro = introEnd < 0 ? afterHeader : afterHeader.slice(0, introEnd);
  let out = sub(
    intro,
    "Tasks live in `.qwen/loop.md` (project) or `~/.qwen/loop.md` (home; project wins). Instead of a natural-language prompt, set the loop's `prompt` to a sentinel so each fire re-reads the file:",
    'Tasks live in `$QWEN_HOME/loop.md` (the global loop.md the wakeup fire reads; the workspace project copy is not read on Managed).',
  );
  // Drop the project-path trigger phrase too: the body must not advertise a
  // file it then says is not read.
  // 日本語
  // プロジェクトパスを含むトリガー表現も削除する: 本文が、後で「読まない」と言うファイルを宣伝してはならない。
  out = sub(out, '"loop over the tasks in .qwen/loop.md", or ', 'or ');
  return out;
}

/** The shared "At each fire" prose, derived from the source loop.md section.
 * Cut before the absent-file fallback: each profile appends that fallback and
 * the plain-language confirmation once, so they are not shipped twice.
 * （共通の「各発火時」の文章を、ソースの loop.md 節から導出する。ファイル不在時のフォールバックの手前で
 * 切る: 各プロファイルがそのフォールバックと平易な確認文を一度ずつ付け足すので、二重に出さないため。） */
function loopMdFireProse(section: string): string {
  const marker = 'At each fire you receive';
  const idx = section.indexOf(marker);
  if (idx < 0) {
    throw new Error(
      'Bundled loop.md section is missing the "At each fire" prose.',
    );
  }
  const prose = section.slice(idx);
  const cut = prose.indexOf(' If `.qwen/loop.md` is absent at fire time');
  if (cut < 0) {
    throw new Error(
      'Bundled loop.md section is missing the absent-file fallback marker.',
    );
  }
  return prose.slice(0, cut).trimEnd();
}

/** The shared steward prose, derived from the source Autonomous section. The
 * self-paced re-arm sentence is always dropped (each profile appends its own);
 * the "later fires send a short reminder" sentence is dropped for cron, whose
 * fires re-deliver the identical instruction rather than a sentinel reminder.
 * （共通の「スチュワード（管理人）」の文章を、ソースの Autonomous 節から導出する。自己ペースの再予約の文は
 * 常に削除する（各プロファイルが独自に付け足す）。「以降の発火では短いリマインダーを送る」という文は
 * cron の場合に削除する。cron の発火はセンチネルのリマインダーではなく、同一の指示を毎回届けるからである。） */
function stewardProse(section: string, dropReminder: boolean): string {
  const marker =
    'The first immediate check, and each scheduled fire, advance work';
  const idx = section.indexOf(marker);
  if (idx < 0) {
    throw new Error('Bundled Autonomous section is missing the steward prose.');
  }
  let prose = section.slice(idx);
  const cut = prose.indexOf(' In self-paced mode re-arm');
  if (cut < 0) {
    throw new Error(
      'Bundled Autonomous section is missing the self-paced re-arm marker.',
    );
  }
  prose = prose.slice(0, cut);
  if (dropReminder) {
    const reminder = prose.indexOf(
      ' The first fire (and the first after a compaction) delivers fuller guidance',
    );
    if (reminder < 0) {
      throw new Error(
        'Bundled Autonomous section is missing the short-reminder marker.',
      );
    }
    prose = prose.slice(0, reminder);
  }
  return prose.trimEnd();
}

/** The leading-interval detection, derived from the source Parsing rule so a
 * change to the interval syntax reaches every managed body.
 * （先頭の間隔トークンの検出規則を、ソースの Parsing 規則から導出する。間隔の構文が変われば
 * すべての Managed 本文に反映される。） */
function parsingIntervalGrammar(parsing: string): string {
  const start = parsing.indexOf(
    'the first whitespace-delimited token matches ',
  );
  const end = parsing.indexOf(
    ', this is the fixed-interval recurring path.',
    start,
  );
  if (start < 0 || end < 0) {
    throw new Error('Bundled Parsing is missing the leading-interval rule.');
  }
  return parsing.slice(start, end);
}

/** The trailing-"every" detection (both the compact and unit-word forms),
 * derived from the source Parsing rule.
 * （末尾の "every" 句の検出規則（短縮形と単位語の両形式）を、ソースの Parsing 規則から導出する。） */
function parsingEveryGrammar(parsing: string): string {
  const start = parsing.indexOf('the input ends with ');
  const end = parsing.indexOf(
    ', this is the fixed-interval recurring path.',
    start,
  );
  if (start < 0 || end < 0) {
    throw new Error('Bundled Parsing is missing the trailing-"every" rule.');
  }
  return parsing.slice(start, end);
}

/** Source Parsing rules each profile shell intentionally does not carry: cron
 * has no self-paced route, wakeup folds the two interval rules into one
 * "Interval requested" rule. Every other source rule's full text must appear in
 * the body, so a reworded or newly added rule reddens the generator.
 * （各プロファイルの枠組みが意図的に含めないソースの Parsing 規則: cron には自己ペースの経路がなく、
 * wakeup は 2 つの間隔規則を 1 つの "Interval requested" 規則にまとめている。それ以外のソース規則は全文が
 * 本文に現れなければならないので、言い回しが変わったり新しく追加されたりした規則はジェネレーターを失敗させる。） */
const PARSING_OMITTED_RULES: Record<ManagedLoopProfile, ReadonlySet<string>> = {
  union: new Set(),
  cron: new Set(['Empty input', 'Prompt-only input']),
  wakeup: new Set(['Leading interval token', 'Trailing "every" clause']),
};

// 【補足】ソースの Parsing 節の番号付き規則（`1. **名前**...`）がすべて生成本文に含まれているかを検証する。
// union プロファイルでは、箇条書きの例（`- 入力 → ...`）の入力部分も含まれているかを確認する。
function assertParsingDriftCovered(
  parsingSource: string,
  body: string,
  profile: ManagedLoopProfile,
): void {
  const omitted = PARSING_OMITTED_RULES[profile];
  for (const line of parsingSource.split('\n')) {
    const rule = /^\d+\. \*\*([^*]+)\*\*/.exec(line);
    if (rule) {
      if (omitted.has(rule[1])) continue;
      const text = line.replace(/^\d+\. /, '');
      if (!body.includes(text)) {
        throw new Error(
          `Bundled Parsing rule not carried into the ${profile} body: ${rule[1]}`,
        );
      }
      continue;
    }
    if (profile === 'union' && line.startsWith('- ')) {
      const input = line.slice(2).split('→')[0].trim();
      if (input && !body.includes(input)) {
        throw new Error(
          `Bundled Parsing example not carried into the union body: ${input}`,
        );
      }
    }
  }
}

/**
 * Build the Managed loop skill (description + body) for a profile from the
 * bundled local body (SKILL.md after its frontmatter) and frontmatter
 * description. The body never names a creator the profile lacks, never teaches
 * a cron sentinel (cron fires do not expand them), and never claims the
 * workspace project loop.md file.
 *
 * 日本語
 * あるプロファイル用の Managed loop スキル（description + 本文）を、同梱ローカル本文（フロントマター
 * 以降の SKILL.md）とフロントマターの description から組み立てる。本文は、プロファイルが持たない作成ツールの
 * 名前を決して出さず、cron 用のセンチネルを決して教えず（cron 発火はそれを展開しない）、ワークスペースの
 * プロジェクト loop.md ファイルについて決して言及しない。
 *
 * 【補足】処理手順:
 * 1. 本文を節に分割し、未分類の節があれば throw
 * 2. Parsing / loop.md / Autonomous 節から共通の文章を切り出す
 * 3. プロファイル別（cron / wakeup / union）に Parsing・各経路の節を組み立てる（description も決める）
 * 4. 最後に 4 種の検証: Parsing 規則の網羅、無い作成ツール名の混入、プロジェクト loop.md への言及、
 *    許可されていないセンチネルの混入。どれか違反すれば throw。
 */
export function buildManagedLoopSkill(
  profile: ManagedLoopProfile,
  bundledBody: string,
  frontmatterDescription: string,
): ManagedLoopSkill {
  const { preamble, sections } = splitSections(bundledBody);
  for (const name of sections.keys()) {
    if (!KNOWN_SECTIONS.has(name)) {
      throw new Error(`Unclassified bundled loop section: ${name}`);
    }
  }
  const get = (name: string): string => {
    const found = sections.get(name);
    if (found === undefined) {
      throw new Error(`Bundled loop body is missing section: ${name}`);
    }
    return found;
  };

  const parsingSource = get('Parsing');
  const intervalGrammar = parsingIntervalGrammar(parsingSource);
  const everyGrammar = parsingEveryGrammar(parsingSource);
  const loopMdSource = get(LOOP_MD);
  const autonomousSource = get(AUTONOMOUS);
  // The cut fire prose carries no file path; the home-only fallback and
  // confirmation appended per profile name only $QWEN_HOME/loop.md.
  // 日本語
  // 切り出した発火時の文章はファイルパスを含まない。プロファイルごとに付け足すホーム専用の
  // フォールバックと確認文は $QWEN_HOME/loop.md だけを挙げる。
  const fireProse = loopMdFireProse(loopMdSource);
  const steward = stewardProse(autonomousSource, profile === 'cron');
  const homeIntro = managedLoopMdIntro(loopMdSource);
  const loopMdFallback =
    'If `$QWEN_HOME/loop.md` is absent at fire time, the loop falls back to autonomous mode; a recreated file is picked up on the next fire.';

  const parts: string[] = [preamble, get('Subcommands')];
  let description: string;

  if (profile === 'cron') {
    description =
      'Create a loop that runs a prompt now and follows up on a fixed schedule. Usage - /loop 5m check the build, /loop check the PR every 30m. /loop list to show jobs, /loop clear to cancel all.';
    parts.push(
      `## Parsing\n\nParse the input after removing the \`/loop\` prefix:\n\n` +
        `1. **Leading interval token**: if ${intervalGrammar}, this is the fixed-interval recurring path. The rest is the prompt.\n` +
        `2. **Trailing "every" clause**: otherwise, if ${everyGrammar}, this is the fixed-interval recurring path. Extract that interval and strip it from the prompt. Only match when what follows "every" is a time expression — \`check every PR\` has no interval.\n` +
        '3. **No interval**: a Managed schedule on this Session requires a fixed interval. If the input has no interval, tell the user this Session schedules fixed-interval loops only and ask for an interval (for example `/loop 5m check the build`); do not schedule.\n\n' +
        'If an interval was given but the prompt is empty (e.g. `/loop 5m`), this is a fixed-interval **autonomous** loop — see the Autonomous mode section.\n\n' +
        'Examples:\n\n' +
        '- `5m /babysit-prs` → fixed interval `5m`, prompt `/babysit-prs` (leading interval token)\n' +
        '- `check the deploy every 20m` → fixed interval `20m`, prompt `check the deploy` (trailing "every" clause)\n' +
        '- `run tests every 5 minutes` → fixed interval `5m`, prompt `run tests` (trailing "every" clause)\n' +
        '- `check every PR` → no interval; ask for one ("every" is not followed by a time expression)\n' +
        '- `5m` → fixed-interval autonomous loop (interval `5m`)\n',
    );
    parts.push(managedFixedInterval(get(FIXED_INTERVAL)));
    // Cron fires do not expand sentinels and the model cannot open the home
    // file, so there is no loop.md task-file mode here; the autonomous loop is a
    // natural-language steward instruction the model executes each fire.
    // 日本語
    // cron の発火はセンチネルを展開せず、モデルはホームのファイルを開けないので、ここには loop.md
    // タスクファイルモードがない。自律ループは、モデルが毎回の発火で実行する自然言語のスチュワード指示になる。
    parts.push(
      `## ${AUTONOMOUS}\n\nUse this for a bare \`/loop <interval>\` (an interval, no prompt, no file) — the user wants you to keep their work moving while they're away.\n\n` +
        '- Fixed interval (`/loop <interval>`, no prompt) → CronCreate `prompt`: a natural-language steward instruction (with `recurring: true` and `durable: true`) telling you to advance the work this conversation already established. Each fire delivers that instruction.\n\n' +
        `${steward} Confirm to the user in plain language ("running an autonomous loop on your work…").`,
    );
  } else if (profile === 'wakeup') {
    description =
      'Create a loop that runs a prompt now and follows up through self-paced wakeups. Usage - /loop check the deploy. /loop list to show jobs, /loop clear to cancel all.';
    parts.push(
      `## Parsing\n\nParse the input after removing the \`/loop\` prefix:\n\n` +
        '1. **Empty input** (no prompt, no interval): the **autonomous path** — run a self-paced autonomous loop. See the Autonomous mode section.\n' +
        `2. **Interval requested**: if ${intervalGrammar} or ${everyGrammar}, strip the interval token (or trailing "every" clause) and run the remainder as the prompt now with a self-paced wakeup; tell the user this Session schedules self-paced follow-ups only, not a fixed cron schedule.\n` +
        '3. **Interval with no prompt**: if stripping the interval leaves no prompt (e.g. `/loop 5m`), run the self-paced autonomous loop instead (`<<autonomous-loop-dynamic>>`) and tell the user this Session schedules self-paced follow-ups only.\n' +
        '4. **Prompt-only input**: otherwise, the entire input is the prompt and this is the prompt-only self-paced path.\n\n' +
        'Examples:\n\n' +
        '- `5m /babysit-prs` → self-paced, prompt `/babysit-prs` (interval stripped; self-paced follow-ups only)\n' +
        '- `check the deploy every 20m` → self-paced, prompt `check the deploy` (interval stripped)\n' +
        '- `run tests every 5 minutes` → self-paced, prompt `run tests` (interval stripped)\n' +
        '- `check every PR` → prompt-only self-paced path, prompt `check every PR`\n' +
        '- `check the deploy` → prompt-only self-paced path, prompt `check the deploy`\n' +
        '- (empty) → self-paced autonomous loop (sentinel `<<autonomous-loop-dynamic>>`)\n' +
        '- `5m` → self-paced autonomous loop (sentinel `<<autonomous-loop-dynamic>>`; self-paced follow-ups only)\n',
    );
    const selfPaced = sub(
      get(SELF_PACED),
      '1. Do not call CronCreate for this path.',
      '1. This path follows up through self-paced wakeups only.',
    );
    parts.push(selfPaced);
    parts.push(
      `## ${LOOP_MD}\n\n${homeIntro} Set the loop's \`prompt\` to a sentinel so each wakeup re-reads the file:\n\n` +
        '- Self-paced (no interval) → LoopWakeup `prompt`: `<<loop.md-dynamic>>`\n\n' +
        `${fireProse} ${loopMdFallback} Confirm to the user in plain language ("looping over your \`$QWEN_HOME/loop.md\` task list…"), not the raw sentinel.`,
    );
    parts.push(
      `## ${AUTONOMOUS}\n\nUse this for a bare \`/loop\` (no prompt, no file) — the user wants you to keep their work moving while they're away. Arm the loop with an autonomous sentinel and run the first check now:\n\n` +
        '- Self-paced (empty input) → LoopWakeup `prompt`: `<<autonomous-loop-dynamic>>`\n\n' +
        `${steward} In self-paced mode re-arm LoopWakeup with \`<<autonomous-loop-dynamic>>\` (same "don't re-arm if complete/blocked" rules). Confirm to the user in plain language ("running an autonomous loop on your work…"), not the raw sentinel.`,
    );
  } else {
    description = frontmatterDescription;
    parts.push(
      `## Parsing\n\nParse the input after removing the \`/loop\` prefix:\n\n` +
        '1. **Empty input** (no prompt, no interval): the **autonomous path** — run a self-paced autonomous loop. See the Autonomous mode section.\n' +
        `2. **Leading interval token**: if ${intervalGrammar}, this is the fixed-interval recurring path. The rest is the prompt.\n` +
        `3. **Trailing "every" clause**: otherwise, if ${everyGrammar}, this is the fixed-interval recurring path. Extract that interval and strip it from the prompt. Only match when what follows "every" is a time expression — \`check every PR\` has no interval.\n` +
        '4. **Prompt-only input**: otherwise, the entire input is the prompt and this is the prompt-only self-paced path.\n\n' +
        'If an interval was given but the prompt is empty (e.g. `/loop 5m`), this is a fixed-interval **autonomous** loop — see the Autonomous mode section.\n\n' +
        'Examples:\n\n' +
        '- `5m /babysit-prs` → fixed interval `5m`, prompt `/babysit-prs` (leading interval token)\n' +
        '- `check the deploy every 20m` → fixed interval `20m`, prompt `check the deploy` (trailing "every" clause)\n' +
        '- `run tests every 5 minutes` → fixed interval `5m`, prompt `run tests` (trailing "every" clause)\n' +
        '- `check every PR` → prompt-only self-paced path, prompt `check every PR` ("every" is not followed by a time expression)\n' +
        '- `check the deploy` → prompt-only self-paced path, prompt `check the deploy`\n' +
        '- (empty) → self-paced autonomous loop (sentinel `<<autonomous-loop-dynamic>>`)\n' +
        '- `5m` → fixed-interval autonomous loop (interval `5m`, natural-language steward prompt)\n',
    );
    parts.push(get(SELF_PACED));
    parts.push(managedFixedInterval(get(FIXED_INTERVAL)));
    // loop.md task-file mode is self-paced only on Managed: the wakeup fire
    // resolves the sentinel, while a cron fire neither expands it nor lets the
    // model open the home file, so the cron half carries no loop.md mode.
    // 日本語
    // Managed では loop.md タスクファイルモードは自己ペース専用: wakeup の発火はセンチネルを解決するが、
    // cron の発火はそれを展開せず、モデルにホームのファイルを開かせることもないので、cron 側には
    // loop.md モードを持たせない。
    parts.push(
      `## ${LOOP_MD}\n\n${homeIntro} Set the loop's \`prompt\` to a sentinel so each wakeup re-reads the file:\n\n` +
        '- Self-paced (no interval) → LoopWakeup `prompt`: `<<loop.md-dynamic>>`\n\n' +
        `${fireProse} ${loopMdFallback} Confirm to the user in plain language ("looping over your \`$QWEN_HOME/loop.md\` task list…").`,
    );
    parts.push(
      `## ${AUTONOMOUS}\n\nUse this for a bare \`/loop\` (no prompt, no file) — the user wants you to keep their work moving while they're away. Run the first check now:\n\n` +
        '- Self-paced (empty input) → LoopWakeup `prompt`: `<<autonomous-loop-dynamic>>`\n' +
        '- Fixed interval (`/loop <interval>`, no prompt) → CronCreate `prompt`: a natural-language steward instruction (with `recurring: true` and `durable: true`). Cron fires do not expand sentinels, so each fire delivers that instruction.\n\n' +
        `${steward} In self-paced mode re-arm LoopWakeup with \`<<autonomous-loop-dynamic>>\` (same "don't re-arm if complete/blocked" rules). Confirm to the user in plain language ("running an autonomous loop on your work…").`,
    );
  }
  if (sections.has('Input')) parts.push(get('Input'));

  // 【補足】ここから生成本文の最終検証。どれか 1 つでも違反すれば throw してジェネレーターを失敗させる:
  // 1) ソースの Parsing 規則が漏れなく含まれているか
  // 2) cron/wakeup プロファイルの本文に、そのプロファイルが持たない作成ツール名が出てこないか
  // 3) ワークスペースのプロジェクト loop.md に言及していないか
  // 4) 展開されないセンチネルを教えていないか（assertSentinelsExpanded）

  const body = parts.join('\n').replace(/^\n+/, '');
  assertParsingDriftCovered(parsingSource, body, profile);
  const absent =
    profile === 'cron' ? /loop_wakeup|LoopWakeup/ : /cron_create|CronCreate/;
  if (profile !== 'union' && absent.test(body)) {
    throw new Error(
      `Managed ${profile} loop body names a creator the profile lacks.`,
    );
  }
  if (
    body.includes('.qwen/loop.md` (project)') ||
    body.includes('the tasks in .qwen/loop.md')
  ) {
    throw new Error(
      'Managed loop body still claims the workspace project file.',
    );
  }
  assertSentinelsExpanded(body, profile);
  return { description, body };
}

/** The only sentinels a Managed body may teach: the wakeup-expanded -dynamic
 * forms, taken from the runtime constants that actually expand them so "what
 * expands" has a single source — a runtime rename reddens the parity build
 * here rather than silently whitelisting a token nothing expands. An
 * allow-list, not a deny-list of known non-expanding forms, so a newly added
 * sentinel ships red instead of slipping through. Cron fires expand no
 * sentinel at all. Kept a top-level pure declaration so the parity test can
 * execute it against a hostile body.
 * （Managed 本文が教えてよい唯一のセンチネル: wakeup が展開する -dynamic 形式。実際にそれを展開する
 * 実行時の定数から取っているので、「何が展開されるか」の情報源は 1 つになる — 実行時側で名前が変われば、
 * 何も展開しないトークンを黙って許可するのではなく、ここでパリティビルドが失敗する。既知の展開されない形式を
 * 並べる拒否リストではなく許可リストなので、新しく追加されたセンチネルは素通りせず失敗した状態で出荷される。
 * cron の発火はセンチネルを一切展開しない。パリティテストが悪意ある本文に対して実行できるよう、
 * トップレベルの純粋な宣言として置いている。） */
const EXPANDING_SENTINELS: ReadonlySet<string> = new Set([
  LOOP_SENTINEL_DYNAMIC,
  AUTONOMOUS_SENTINEL_DYNAMIC,
]);

// 【補足】本文中の `<<...>>` 形式のトークンをすべて取り出し、cron なら 1 つでもあれば、それ以外なら
// 許可リスト外のものがあれば throw する。`?? []` は match が null（一致なし）のときに空配列にする。
export function assertSentinelsExpanded(
  body: string,
  profile: ManagedLoopProfile,
): void {
  for (const sentinel of body.match(/<<[^>]+>>/g) ?? []) {
    // Report only what the guard established. Cron fires expand no sentinel at
    // all, so any sentinel is wrong there. For the other profiles the fact is
    // membership, not expansion: an unknown sentinel may well expand
    // somewhere, and calling it "non-expanding" would assert something this
    // allow-list never checked.
    // 日本語
    // ガードが確かめたことだけを報告する。cron の発火はセンチネルを一切展開しないので、cron では
    // どのセンチネルも誤り。他のプロファイルで確かめているのは「展開されるか」ではなく「許可リストに
    // 含まれるか」である: 未知のセンチネルがどこかで展開される可能性は十分あり、それを「展開されない」と
    // 呼ぶと、この許可リストが一度も確認していないことを断言することになる。
    if (profile === 'cron') {
      throw new Error(
        `Managed cron loop body teaches a sentinel, but cron fires expand none: ${sentinel}.`,
      );
    }
    if (!EXPANDING_SENTINELS.has(sentinel)) {
      throw new Error(
        `Managed ${profile} loop body teaches a sentinel outside the expanding allow-list: ${sentinel}.`,
      );
    }
  }
}
