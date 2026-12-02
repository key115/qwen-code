/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * ワークフロースクリプトを実行せずに調べます。承認ダイアログは、1,200 文字の抜粋だけから推測せずに済むよう、エージェントがステップ、parallel() や pipeline() の並列処理、ループのどこで呼ばれるかを示します。起動前の判定は、時刻や乱数を参照するスクリプトを、エージェントがトークンを使う前に拒否します。
 * 字句解析で文字列、テンプレート本文、コメントをマスクし、その中の agent( や Date.now( をコードとして扱いません。テンプレートの式はコードとして残します。正規表現リテラルやローカル変数の束縛、データフローは完全には解析しません。別の箇所で組み立てた関数を並列実行する場合、並列処理の行は独立して表示し、関数内の agent( は実際に書かれたステップやループの行に残します。
 * @fileoverview A static read of a workflow script, for two consumers that must
 * not run it:
 *
 * - the approval dialog, which shows where the agents are — a step, a
 *   `parallel()`/`pipeline()` fan-out, a loop — instead of leaving the user to
 *   infer it from a 1,200-character excerpt;
 * - the launch gate, which refuses a script that reads a clock or a random
 *   source before any agent has spent a token, rather than letting it fail on
 *   whichever call reaches the sandbox guard first.
 *
 * It is a tokenizer, not a parser. String contents, template text and comments
 * are masked out, so an `agent(` or `Date.now(` inside them is not code;
 * template `${...}` expressions are kept, because they are code. Three limits
 * are accepted: a regular-expression literal is not recognised (a quote inside
 * one can desynchronise the masking for the rest of that line); a local binding
 * that shadows `Date` or `Math` still counts as the global; and there is no
 * dataflow, so a call is placed where it is written. A fan-out over functions
 * built before the call (`const thunks = files.map(...); parallel(thunks)`)
 * gets a row of its own with no call sites, while the `agent(` calls inside
 * those functions stay on the step or loop row where they are written.
 */

export type WorkflowShapeRowKind = 'step' | 'parallel' | 'loop';

export interface WorkflowShapeRow {
  readonly kind: WorkflowShapeRowKind;
  /**
   * `agent(` call sites in this row — not a count of agents: a loop or a
   * fan-out runs each many times. `0` on a fan-out over functions built
   * elsewhere, whose call sites are counted where they are written.
   *
   * 日本語
   * この行にある agent( の呼び出し箇所の数です。ループや並列処理は各箇所を複数回実行できるため、実行したエージェントの件数とは異なります。ほかの場所で作った関数を並列実行する行は 0 で、呼び出し箇所は記述した場所で数えます。
   */
  count: number;
  /** The loop head, e.g. `while (budget.remaining() > 50_000)`. Loops only. （while (budget.remaining() > 50_000) など、ループの先頭部分です。ループにだけ付きます。） */
  readonly condition?: string;
  /** Leading string-literal prompts, summarised. At most two. （引数の先頭にある文字列リテラルのプロンプトの要約です。最大二件です。） */
  readonly prompts: string[];
  /** 1-based line of the row's first call site. （この行が表す最初の呼び出し箇所の行番号です。1 から数えます。） */
  readonly line: number;
}

export type WorkflowNonDeterministicCall =
  | 'Math.random()'
  | 'Date()'
  | 'Date.now()'
  | 'Date.parse()'
  | 'Date.UTC()'
  | 'new Date()';

export interface WorkflowDeterminismViolation {
  readonly call: WorkflowNonDeterministicCall;
  /** 1-based line in the script as written. （元のスクリプトでの行番号です。1 から数えます。） */
  readonly line: number;
}

export interface WorkflowScriptShape {
  readonly rows: readonly WorkflowShapeRow[];
  readonly agentCalls: number;
  readonly determinismViolations: readonly WorkflowDeterminismViolation[];
  /**
   * 1-based lines of `workflow(` call sites on the injected global; a
   * member call (`x.workflow(`) is not the injected global and is absent.
   *
   * 日本語
   * 注入したグローバル関数 workflow( の呼び出し箇所を示す、1 始まりの行番号です。x.workflow( などのメンバー呼び出しはこのグローバル関数ではないため含めません。
   */
  readonly nestedWorkflowCalls: readonly number[];
  /**
   * `agent(` call sites whose literal options object names a key that
   * reaches the dispatching host (tools, agentType, isolation, workingDir),
   * in source order. Lexical only: options built elsewhere are not seen,
   * so the runtime refusal stays the boundary and this is its early echo.
   *
   * 日本語
   * 実行先のホストに関わるキー（tools、agentType、isolation、workingDir）がオプションのリテラルにある agent( の呼び出し箇所を、ソース順で返します。字句解析による早期検出であり、実際の制限は実行時にも適用します。
   */
  readonly hostBoundAgentOptions: readonly WorkflowHostBoundAgentOption[];
}

export interface WorkflowHostBoundAgentOption {
  readonly option: (typeof HOST_BOUND_AGENT_OPTION_KEYS)[number];
  /** 1-based line of the option key. （オプションキーの行番号です。1 から数えます。） */
  readonly line: number;
}

const HOST_BOUND_AGENT_OPTION_KEYS = [
  'tools',
  'agentType',
  'isolation',
  'workingDir',
] as const;

const PROMPT_SUMMARY_CHARS = 60;
const LOOP_HEAD_CHARS = 40;
const MAX_PROMPTS_PER_ROW = 2;
const MAX_VIOLATIONS_LISTED = 5;
/** Prompt text read past this is never shown; stop accumulating it. （ここより先のプロンプトは表示しないため、テキストの蓄積を止めます。） */
const PROMPT_READ_LIMIT = 400;

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
const SPACE = /\s/;

/**
 * The source with every character that is not code replaced by a space.
 * Newlines survive, so indexes and line numbers match the original.
 *
 * 日本語
 * ソースからコード以外の文字を空白に置き換えます。改行は残すので、位置と行番号は元のソースと一致します。
 */
function maskNonCode(source: string): string {
  const n = source.length;
  const out = source.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) {
      if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
    }
  };
  // Brace depth just outside each open `${`, innermost last.
  //
  // 日本語
  // 開いている各テンプレート式の開始直前の波括弧の深さです。最も内側の式を末尾に置きます。
  const templateStack: number[] = [];
  let braceDepth = 0;

  // Template text from `from` (past a backtick, or past the `}` closing an
  // expression) up to where code resumes.
  //
  // 日本語
  // from からコードが再開する位置までのテンプレート本文です。
  // from はバッククォートの直後か、式を閉じる } の直後です。
  const scanTemplateText = (from: number): number => {
    let j = from;
    while (j < n) {
      const ch = source[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === '`') {
        blank(from, j + 1);
        return j + 1;
      }
      if (ch === '$' && source[j + 1] === '{') {
        blank(from, j + 2);
        templateStack.push(braceDepth);
        braceDepth++;
        return j + 2;
      }
      j++;
    }
    blank(from, n);
    return n;
  };

  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      // ECMAScript ends a single-line comment at any LineTerminator, not
      // just \n — a script whose comment ends in CR/LS/PS with no later
      // \n would otherwise be blanked to end-of-source.
      //
      // 日本語
      // ECMAScript では、どの LineTerminator でも一行コメントが終わります。
      let j = i + 2;
      while (
        j < n &&
        source[j] !== '\n' &&
        source[j] !== '\r' &&
        source[j] !== '\u2028' &&
        source[j] !== '\u2029'
      ) {
        j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && source[j] !== ch && source[j] !== '\n') {
        j += source[j] === '\\' ? 2 : 1;
      }
      const end = Math.min(n, j + 1);
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === '`') {
      blank(i, i + 1);
      i = scanTemplateText(i + 1);
      continue;
    }
    if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      if (
        templateStack.length > 0 &&
        templateStack[templateStack.length - 1] === braceDepth - 1
      ) {
        templateStack.pop();
        braceDepth--;
        blank(i, i + 1);
        i = scanTemplateText(i + 1);
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
    }
    i++;
  }
  return out.join('');
}

function collapse(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A summary of the string literal starting at the first non-space character at
 * or after `from` in the original source, or `undefined` when the argument is
 * not a literal. Template expressions are shown as `…`.
 *
 * 日本語
 * 元のソースで、from 以降の最初の空白でない文字から始まる文字列リテラルの要約です。引数がリテラルでなければ undefined を返します。テンプレートの式は … で示します。
 */
function readPromptSummary(source: string, from: number): string | undefined {
  let p = from;
  while (p < source.length && SPACE.test(source[p])) p++;
  const quote = source[p];
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined;
  let text = '';
  let j = p + 1;
  while (j < source.length && text.length < PROMPT_READ_LIMIT) {
    const ch = source[j];
    if (ch === '\\') {
      const escaped = source[j + 1] ?? '';
      text +=
        escaped === 'n' || escaped === 't' || escaped === 'r' ? ' ' : escaped;
      j += 2;
      continue;
    }
    if (ch === quote) break;
    if (quote !== '`' && ch === '\n') break;
    if (quote === '`' && ch === '$' && source[j + 1] === '{') {
      let depth = 1;
      j += 2;
      while (j < source.length && depth > 0) {
        if (source[j] === '{') depth++;
        else if (source[j] === '}') depth--;
        j++;
      }
      text += '…';
      continue;
    }
    text += ch;
    j++;
  }
  const summary = collapse(text, PROMPT_SUMMARY_CHARS);
  return summary.length > 0 ? summary : undefined;
}

interface Context {
  readonly kind: 'parallel' | 'loop';
  readonly id: number;
  /** 1-based line of the keyword that opened the context. （このコンテキストを開始するキーワードの行番号です。1 から数えます。） */
  readonly line: number;
  /** `rows.length` when the context opened: no row since means none inside. （コンテキストを開いたときの rows.length です。その後に行が追加されなければ、中には一行もありません。） */
  readonly rowsAtOpen: number;
  /** Bracket depth outside the context. （コンテキストの外側での括弧の深さです。） */
  readonly openDepth: number;
  /** Index where the body starts; calls before it (a loop head) are outside. （本体が始まる位置です。それより前のループの先頭などにある呼び出しは、ループの本体に含めません。） */
  readonly bodyStart: number;
  /** A braceless loop body ends with its statement, not with a bracket. （波括弧のないループの本体は、括弧ではなく文の終端で終わります。） */
  readonly statement: boolean;
  readonly condition?: string;
  /** Statement bodies only: whether any token of the body has been seen. （本体が単一の文の場合に、その本体のトークンを一つでも読み取ったかを示します。） */
  consumed: boolean;
  readonly isDo: boolean;
}

/** Read a workflow script's agent layout and its non-deterministic calls. （ワークフロースクリプトでのエージェント呼び出しの配置と、非決定的な呼び出しを読み取ります。） */
export function scanWorkflowScriptShape(source: string): WorkflowScriptShape {
  const code = maskNonCode(source);
  const n = code.length;
  const rows: WorkflowShapeRow[] = [];
  const rowByContext = new Map<number, WorkflowShapeRow>();
  const violations: WorkflowDeterminismViolation[] = [];
  const nestedWorkflowCalls: number[] = [];
  const hostBoundAgentOptions: WorkflowHostBoundAgentOption[] = [];
  const stack: Context[] = [];
  // Indexes of the `}` that closed a `do { }` body, so its `while (...)` tail
  // is not read as a new loop around the next statement.
  //
  // 日本語
  // do { } の本体を閉じた } の位置です。これによって後続の while (...) を、
  // 次の文を囲む新しいループと誤認しません。
  const doBodyCloses = new Set<number>();
  let lastRow: WorkflowShapeRow | undefined;
  let lastRowWasTopLevel = false;
  let agentCalls = 0;
  let depth = 0;
  let line = 1;
  let nextId = 0;

  const skipSpace = (from: number): number => {
    let k = from;
    while (k < n && SPACE.test(code[k])) k++;
    return k;
  };
  const readIdent = (from: number): string => {
    let k = from;
    while (k < n && IDENT_PART.test(code[k])) k++;
    return code.slice(from, k);
  };
  const previousNonSpaceIndex = (from: number): number => {
    let k = from - 1;
    while (k >= 0 && SPACE.test(code[k])) k--;
    return k;
  };
  const followsNew = (start: number): boolean => {
    const k = previousNonSpaceIndex(start);
    return (
      k >= 2 &&
      code.slice(k - 2, k + 1) === 'new' &&
      !IDENT_PART.test(code[k - 3] ?? '')
    );
  };
  const matchingClose = (open: number): number => {
    let d = 0;
    for (let k = open; k < n; k++) {
      const c = code[k];
      if (c === '(' || c === '[' || c === '{') d++;
      else if (c === ')' || c === ']' || c === '}') {
        d--;
        if (d === 0) return k;
      }
    }
    return -1;
  };
  const innermost = (at: number): Context | undefined => {
    for (let s = stack.length - 1; s >= 0; s--) {
      if (at >= stack[s].bodyStart) return stack[s];
    }
    return undefined;
  };
  const popClosedBlocks = (closeIndex: number): void => {
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const closes = top.statement
        ? depth < top.openDepth
        : closeIndex > top.bodyStart && depth <= top.openDepth;
      if (!closes) break;
      stack.pop();
      if (top.isDo) doBodyCloses.add(closeIndex);
      if (top.kind === 'parallel') recordEmptyFanOut(top);
    }
  };
  // A fan-out with no `agent(` call site in its own span runs functions built
  // elsewhere. It still gets a row, so the dialog does not present its agents
  // as a sequential step only; an enclosing fan-out takes the row instead.
  //
  // 日本語
  // 自分の範囲に agent( の呼び出し箇所を持たない並列処理は、ほかの場所で作った関数を実行します。
  // ダイアログでエージェントが逐次ステップにしか見えないことを防ぐため、この並列処理にも行を作ります。
  // 外側に並列処理がある場合は、外側の処理がその行を受け持ちます。
  const recordEmptyFanOut = (closed: Context): void => {
    if (rows.length !== closed.rowsAtOpen) return;
    if (stack.some((context) => context.kind === 'parallel')) return;
    const row: WorkflowShapeRow = {
      kind: 'parallel',
      count: 0,
      prompts: [],
      line: closed.line,
    };
    rows.push(row);
    lastRow = row;
    lastRowWasTopLevel = false;
  };
  const popEndedStatements = (): void => {
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top.statement || !top.consumed || depth !== top.openDepth) break;
      stack.pop();
    }
  };

  const recordAgent = (start: number, open: number): void => {
    agentCalls++;
    const context = innermost(start);
    const prompt = readPromptSummary(source, open + 1);
    let row: WorkflowShapeRow | undefined;
    if (context) {
      row = rowByContext.get(context.id);
      if (!row) {
        row = {
          kind: context.kind,
          count: 0,
          ...(context.condition ? { condition: context.condition } : {}),
          prompts: [],
          line,
        };
        rowByContext.set(context.id, row);
        rows.push(row);
      }
    } else if (lastRow?.kind === 'step' && lastRowWasTopLevel) {
      row = lastRow;
    } else {
      row = { kind: 'step', count: 0, prompts: [], line };
      rows.push(row);
    }
    row.count++;
    if (prompt !== undefined && row.prompts.length < MAX_PROMPTS_PER_ROW) {
      row.prompts.push(prompt);
    }
    lastRow = row;
    lastRowWasTopLevel = context === undefined;
  };

  // Keys of an object literal that sits directly in the argument list:
  // nested objects (a schema's own `tools` property) are not options.
  //
  // 日本語
  // 引数の一覧に直接置いたオブジェクトリテラルのキーです。
  // スキーマ自身の tools プロパティなど、入れ子のオブジェクトのキーはオプションに含めません。
  const recordHostBoundOptions = (open: number): void => {
    const close = matchingClose(open);
    if (close < 0) return;
    let parens = 0;
    let braces = 0;
    let keyLine = line;
    for (let k = open + 1; k < close; k++) {
      const c = code[k];
      if (c === '\n') keyLine++;
      if (c === '(' || c === '[') parens++;
      else if (c === ')' || c === ']') parens--;
      else if (c === '{') braces++;
      else if (c === '}') braces--;
      else if (
        parens === 0 &&
        braces === 1 &&
        IDENT_START.test(c) &&
        !IDENT_PART.test(code[k - 1] ?? '')
      ) {
        const key = readIdent(k);
        const after = skipSpace(k + key.length);
        const before = previousNonSpaceIndex(k);
        if (
          (HOST_BOUND_AGENT_OPTION_KEYS as readonly string[]).includes(key) &&
          (code[before] === '{' || code[before] === ',') &&
          (code[after] === ':' || code[after] === ',' || code[after] === '}')
        ) {
          hostBoundAgentOptions.push({
            option: key as WorkflowHostBoundAgentOption['option'],
            line: keyLine,
          });
        }
        k += key.length - 1;
      }
    }
  };

  const recordMemberCall = (
    object: 'Date' | 'Math',
    end: number,
    names: readonly string[],
  ): void => {
    const dot = skipSpace(end);
    if (code[dot] !== '.') return;
    const nameStart = skipSpace(dot + 1);
    const name = readIdent(nameStart);
    if (!names.includes(name)) return;
    if (code[skipSpace(nameStart + name.length)] !== '(') return;
    violations.push({
      call: `${object}.${name}()` as WorkflowNonDeterministicCall,
      line,
    });
  };

  const handleWord = (word: string, start: number, end: number): void => {
    switch (word) {
      case 'agent': {
        const open = skipSpace(end);
        if (code[open] === '(') {
          recordAgent(start, open);
          recordHostBoundOptions(open);
        }
        return;
      }
      case 'workflow': {
        // A nested launch resolves script bytes the parent's launch block
        // never pinned; the hosted profile refuses the script at admission
        // on this signal, so the launched bytes stay exactly the pinned
        // ones.
        //
        // 日本語
        // 入れ子の起動処理では、親の起動設定で固定していないスクリプトを読み込むことになります。
        // ホスト型のプロファイルは、この検出結果を使って起動前に拒否します。
        // これにより、実際に起動するスクリプトは
        // 固定した内容とバイト単位で一致します。
        if (code[skipSpace(end)] === '(') nestedWorkflowCalls.push(line);
        return;
      }
      case 'parallel':
      case 'pipeline': {
        const open = skipSpace(end);
        if (code[open] !== '(') return;
        stack.push({
          kind: 'parallel',
          id: nextId++,
          line,
          rowsAtOpen: rows.length,
          openDepth: depth,
          bodyStart: open,
          statement: false,
          consumed: false,
          isDo: false,
        });
        return;
      }
      case 'while':
      case 'for': {
        if (
          word === 'while' &&
          doBodyCloses.has(previousNonSpaceIndex(start))
        ) {
          return;
        }
        let open = skipSpace(end);
        if (
          word === 'for' &&
          code.startsWith('await', open) &&
          !IDENT_PART.test(code[open + 5] ?? '')
        ) {
          open = skipSpace(open + 5);
        }
        if (code[open] !== '(') return;
        const close = matchingClose(open);
        if (close === -1) return;
        const body = skipSpace(close + 1);
        if (body >= n || code[body] === ';') return;
        stack.push({
          kind: 'loop',
          id: nextId++,
          line,
          rowsAtOpen: rows.length,
          openDepth: depth,
          bodyStart: body,
          statement: code[body] !== '{',
          condition: `${word} (${collapse(source.slice(open + 1, close), LOOP_HEAD_CHARS)})`,
          consumed: false,
          isDo: false,
        });
        return;
      }
      case 'do': {
        const body = skipSpace(end);
        if (code[body] !== '{') return;
        stack.push({
          kind: 'loop',
          id: nextId++,
          line,
          rowsAtOpen: rows.length,
          openDepth: depth,
          bodyStart: body,
          statement: false,
          condition: 'do … while',
          consumed: false,
          isDo: true,
        });
        return;
      }
      case 'Math':
        recordMemberCall('Math', end, ['random']);
        return;
      case 'Date': {
        // `Date()` called bare returns the current time as a string; the
        // `new Date(` spelling is reported by the `new` case instead.
        //
        // 日本語
        // new を付けずに Date() を呼ぶと、現在時刻を文字列で返します。
        // new Date( は new を扱う分岐で報告します。
        if (code[skipSpace(end)] === '(') {
          if (!followsNew(start)) violations.push({ call: 'Date()', line });
          return;
        }
        recordMemberCall('Date', end, ['now', 'parse', 'UTC']);
        return;
      }
      case 'new': {
        const target = skipSpace(end);
        if (
          readIdent(target) === 'Date' &&
          code[skipSpace(target + 4)] !== '.'
        ) {
          violations.push({ call: 'new Date()', line });
        }
        return;
      }
      default:
        return;
    }
  };

  for (let i = 0; i < n; i++) {
    const ch = code[i];
    if (ch === '\n') {
      line++;
      popEndedStatements();
      continue;
    }
    if (SPACE.test(ch)) continue;
    const top = stack[stack.length - 1];
    if (top?.statement && i >= top.bodyStart) top.consumed = true;
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      popClosedBlocks(i);
      continue;
    }
    if (ch === ';') {
      popEndedStatements();
      continue;
    }
    if (!IDENT_START.test(ch) || (i > 0 && IDENT_PART.test(code[i - 1]))) {
      continue;
    }
    const word = readIdent(i);
    const end = i + word.length;
    const prev = previousNonSpaceIndex(i);
    if (prev < 0 || code[prev] !== '.') handleWord(word, i, end);
    i = end - 1;
  }

  return {
    rows,
    agentCalls,
    determinismViolations: violations,
    nestedWorkflowCalls,
    hostBoundAgentOptions,
  };
}

/**
 * The launch refusal for a script that reads a clock or a random source. A
 * resume replays agent results keyed on the call sequence, and a script whose
 * sequence depends on the time or a random draw cannot be replayed.
 *
 * 日本語
 * 時刻や乱数を参照するスクリプトを起動前に拒否する理由です。再開では呼び出し順をキーにエージェントの結果を再生するため、その順序が時刻や乱数で変わるスクリプトは再現できません。
 */
export function describeWorkflowDeterminismViolations(
  violations: readonly WorkflowDeterminismViolation[],
): string {
  const listed = violations
    .slice(0, MAX_VIOLATIONS_LISTED)
    .map((v) => `${v.call} on line ${v.line}`);
  const more = violations.length - listed.length;
  const where =
    more > 0 ? `${listed.join(', ')} and ${more} more` : listed.join(', ');
  return (
    `Workflow scripts must be deterministic so a resume replays the same calls, and this script calls ${where}. ` +
    'None of these is available in a workflow script: pass timestamps or seeds in through `args`, or stamp the result after the workflow returns.'
  );
}
