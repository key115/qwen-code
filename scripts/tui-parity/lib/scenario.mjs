// 【補足】このファイルの役割: パリティ比較の「シナリオ定義」（*.scenario.json）を読み込み、厳密に検証して
// 正規化済みオブジェクトを返す。未知のキーや型違いは即エラー（タイプミスで検証が素通りするのを防ぐ）。
// シナリオは base（Ink 版）と fixed（OpenTUI 版）の 2 つのコマンドを持ち、端末サイズ・入力・環境変数・
// しきい値はすべて両者で共有する（片側だけ条件を変えた不公平な比較を許さないため）。
// 呼び出し元: scripts/tui-parity/runner.mjs（loadScenarios、--base/--fixed 上書き時の再検証で
// validateCompareParams / validateTerminalFlags / parseSideCommand を使用）、scripts/tui-parity/self-test.mjs。
// シナリオ例は scripts/tui-parity/fixtures/scenarios/ にある。

import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

// 【補足】シナリオ JSON のトップレベルで許可されるキー。
const TOP_LEVEL_KEYS = new Set([
  'id',
  'description',
  'terminal',
  'timeoutMs',
  'input',
  'env',
  'commands',
  'compareParams',
  'thresholds',
  'expectBaseFailure',
  'proves',
  'doesNotProve',
]);
// 【補足】thresholds（合否判定のしきい値）のキー。整数系は「メトリクスの上限値」、
// 真偽値系は「同期出力必須」「イベントマーカー必須」「終了コード 0 必須」などの要求。
// 実際の判定は scripts/tui-parity/runner.mjs で lib/ansi-metrics.mjs の結果と照合して行う。
const INTEGER_THRESHOLD_KEYS = [
  'maxFullScreenClears',
  'maxPartialScreenErases',
  'maxLineErases',
  'maxDuplicateEvents',
  'maxDec2026Unbalanced',
];
const BOOLEAN_THRESHOLD_KEYS = [
  'requireSync',
  'requireEventMarkers',
  'requireExitCodeZero',
];
// 【補足】commands.base / commands.fixed をオブジェクト形式で書いたときに許されるキーと pty モード。
// 'native' はここに無い（素の argv 配列なら自動で native になるため、明示指定は不要）。
// SHARED_SCENARIO_KEYS は「片側だけで指定すると拒否する」共有パラメーターの一覧（エラーメッセージを分かりやすくするため）。
const SIDE_OBJECT_KEYS = new Set(['argv', 'pty']);
const SIDE_PTY_MODES = new Set(['fixture', 'wrapped']);
const SHARED_SCENARIO_KEYS = new Set([
  'id',
  'description',
  'terminal',
  'timeoutMs',
  'input',
  'env',
  'commands',
  'compareParams',
  'thresholds',
  'proves',
  'doesNotProve',
]);
const COMPARE_PARAM_RE = /^--[A-Za-z0-9][A-Za-z0-9-]*$/;
// 【補足】端末サイズを表す CLI フラグと、scenario.terminal のどの寸法に対応するかの表。
const TERMINAL_PARAM_TO_DIMENSION = {
  '--rows': 'rows',
  '--lines': 'rows',
  '--columns': 'columns',
  '--cols': 'columns',
};

// 【補足】argv から指定フラグの値をすべて取り出す。`--flag value` と `--flag=value` の両形式を同等に扱う。
// 例: extractFlagValues(['--rows', '30', '--cols=100'], '--rows') → ['30']
export function extractFlagValues(argv, flag) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === flag) {
      values.push(argv[i + 1] ?? '');
      i += 1;
    } else if (typeof token === 'string' && token.startsWith(`${flag}=`)) {
      values.push(token.slice(flag.length + 1));
    }
  }
  return values;
}

// 【補足】compareParams に列挙されたフラグについて、base と fixed の両方に存在し値が一致するかを検証する。
// さらに端末サイズ系フラグなら terminal.rows/columns とも一致するかを確認する。
// 問題は例外ではなく problems 配列に追記する（全問題をまとめて報告するため）。
// 目的: 「両者が同じ条件で起動された」ことを機械的に保証し、条件違いによる見かけの差分を排除する。
export function validateCompareParams(
  compareParams,
  base,
  fixed,
  terminal,
  problems,
) {
  for (const flag of compareParams) {
    const baseValues = extractFlagValues(base.argv, flag);
    const fixedValues = extractFlagValues(fixed.argv, flag);
    if (baseValues.length === 0 && fixedValues.length === 0) {
      problems.push(
        `compareParams: "${flag}" is missing from commands.base and commands.fixed`,
      );
      continue;
    }
    if (baseValues.length === 0) {
      problems.push(`compareParams: "${flag}" is missing from commands.base`);
      continue;
    }
    if (fixedValues.length === 0) {
      problems.push(`compareParams: "${flag}" is missing from commands.fixed`);
      continue;
    }
    if (JSON.stringify(baseValues) !== JSON.stringify(fixedValues)) {
      problems.push(
        `compareParams: "${flag}" differs between base (${baseValues.join(', ')}) ` +
          `and fixed (${fixedValues.join(', ')}); declared comparison ` +
          'parameters must be equal on both sides',
      );
      continue;
    }
    const dimension = TERMINAL_PARAM_TO_DIMENSION[flag];
    if (dimension) {
      for (const value of baseValues) {
        if (
          !/^\d+$/.test(value) ||
          Number.parseInt(value, 10) !== terminal[dimension]
        ) {
          problems.push(
            `compareParams: "${flag}" value "${value}" does not match ` +
              `terminal.${dimension} (${terminal[dimension]})`,
          );
          break;
        }
      }
    }
  }
}

// Checks only the terminal-size flags present in argv, independent of
// compareParams. Used to bind override-supplied argv to the capture geometry.
// compareParams とは無関係に、argv に含まれる端末サイズ系フラグだけを検査する。
// --base/--fixed で上書きされた argv を、キャプチャの端末サイズに縛り付けるために使う。
export function validateTerminalFlags(argv, terminal, label, problems) {
  for (const [flag, dimension] of Object.entries(TERMINAL_PARAM_TO_DIMENSION)) {
    for (const value of extractFlagValues(argv, flag)) {
      if (
        !/^\d+$/.test(value) ||
        Number.parseInt(value, 10) !== terminal[dimension]
      ) {
        problems.push(
          `${label}: "${flag}" value "${value}" does not match ` +
            `terminal.${dimension} (${terminal[dimension]})`,
        );
        break;
      }
    }
  }
}

// 【補足】commands.base / commands.fixed の 1 側分を解析して { argv, pty } に正規化する。
// 受け付ける形式は 2 つ:
// 1. argv 配列（例: ["node", "cli.js"]）→ pty は 'native'（本物の PTY 必須）
// 2. { "argv": [...], "pty": "fixture" | "wrapped" } → PTY 要件の明示的な免除/代替
// 不正なら problems に追記して null を返す。
export function parseSideCommand(name, raw, problems) {
  if (raw === undefined) {
    problems.push(`commands.${name} is required`);
    return null;
  }
  if (Array.isArray(raw)) {
    if (
      raw.length === 0 ||
      !raw.every((part) => typeof part === 'string' && part.length > 0)
    ) {
      problems.push(
        `commands.${name} must be a non-empty array of non-empty strings`,
      );
      return null;
    }
    return { argv: raw, pty: 'native' };
  }
  if (typeof raw === 'object' && raw !== null) {
    for (const key of Object.keys(raw)) {
      if (SIDE_OBJECT_KEYS.has(key)) continue;
      if (SHARED_SCENARIO_KEYS.has(key)) {
        problems.push(
          `commands.${name} may not define "${key}": ` +
            'base and fixed share all scenario parameters',
        );
      } else {
        problems.push(`unknown commands.${name} key "${key}"`);
      }
    }
    const argv = raw.argv;
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !argv.every((part) => typeof part === 'string' && part.length > 0)
    ) {
      problems.push(
        `commands.${name}.argv must be a non-empty array of non-empty strings`,
      );
      return null;
    }
    let pty = 'native';
    if (raw.pty !== undefined) {
      if (!SIDE_PTY_MODES.has(raw.pty)) {
        problems.push(
          `commands.${name}.pty must be "fixture" or "wrapped" ` +
            '(plain argv arrays always capture through a native PTY)',
        );
      } else {
        pty = raw.pty;
      }
    }
    return { argv, pty };
  }
  problems.push(
    `commands.${name} must be an argv array or an object with "argv" and optional "pty"`,
  );
  return null;
}

// 【補足】シナリオ全体を検証し、既定値（rows=24, columns=80, timeoutMs=10000 など）を補った
// 正規化済みオブジェクトを返す。問題が 1 つでもあれば、すべての問題を「; 」でつないだ Error を投げる。
// proves / doesNotProve は「このシナリオが何を証明し、何を証明しないか」の必須説明で、レポートに転記される。
export function validateScenario(input, label = 'scenario') {
  const problems = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error(`scenario ${label}: must be a JSON object`);
  }
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      problems.push(`unknown top-level key "${key}"`);
    }
  }
  if (typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(input.id)) {
    problems.push('id must be a kebab-case string ([a-z0-9-])');
  }
  if (typeof input.description !== 'string' || input.description.length === 0) {
    problems.push('description is required');
  }
  if (typeof input.proves !== 'string' || input.proves.length === 0) {
    problems.push('proves is required (what this scenario proves)');
  }
  if (
    typeof input.doesNotProve !== 'string' ||
    input.doesNotProve.length === 0
  ) {
    problems.push(
      'doesNotProve is required (what this scenario does not prove)',
    );
  }

  const terminal = input.terminal;
  let rows = 24;
  let columns = 80;
  if (typeof terminal !== 'object' || terminal === null) {
    problems.push('terminal with rows and columns is required');
  } else {
    for (const key of Object.keys(terminal)) {
      if (key !== 'rows' && key !== 'columns')
        problems.push(`unknown terminal key "${key}"`);
    }
    if (
      !Number.isInteger(terminal.rows) ||
      terminal.rows < 1 ||
      terminal.rows > 1000
    ) {
      problems.push('terminal.rows must be an integer in 1..1000');
    } else rows = terminal.rows;
    if (
      !Number.isInteger(terminal.columns) ||
      terminal.columns < 1 ||
      terminal.columns > 1000
    ) {
      problems.push('terminal.columns must be an integer in 1..1000');
    } else columns = terminal.columns;
  }

  let timeoutMs = 10000;
  if (input.timeoutMs !== undefined) {
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0) {
      problems.push('timeoutMs must be a positive integer');
    } else timeoutMs = input.timeoutMs;
  }

  let scenarioInput = [];
  if (input.input !== undefined) {
    if (!Array.isArray(input.input)) problems.push('input must be an array');
    else {
      scenarioInput = input.input;
      input.input.forEach((step, index) => {
        if (typeof step !== 'object' || step === null) {
          problems.push(`input[${index}] must be an object`);
          return;
        }
        if (typeof step.data !== 'string') {
          problems.push(`input[${index}].data must be a string`);
        }
        if (
          step.delayMs !== undefined &&
          (!Number.isInteger(step.delayMs) || step.delayMs < 0)
        ) {
          problems.push(`input[${index}].delayMs must be an integer >= 0`);
        }
      });
    }
  }

  let env = {};
  if (input.env !== undefined) {
    if (typeof input.env !== 'object' || input.env === null) {
      problems.push('env must be an object of strings');
    } else {
      env = input.env;
      for (const [key, value] of Object.entries(input.env)) {
        if (typeof value !== 'string')
          problems.push(`env.${key} must be a string`);
      }
    }
  }

  let commands = { base: null, fixed: null };
  if (typeof input.commands !== 'object' || input.commands === null) {
    problems.push('commands with base and fixed argv is required');
  } else {
    for (const key of Object.keys(input.commands)) {
      if (key !== 'base' && key !== 'fixed')
        problems.push(`unknown commands key "${key}"`);
    }
    commands = {
      base: parseSideCommand('base', input.commands.base, problems),
      fixed: parseSideCommand('fixed', input.commands.fixed, problems),
    };
  }

  let compareParams = [];
  if (input.compareParams !== undefined) {
    if (!Array.isArray(input.compareParams)) {
      problems.push('compareParams must be an array of "--flag" strings');
    } else {
      compareParams = input.compareParams;
      for (const flag of compareParams) {
        if (typeof flag !== 'string' || !COMPARE_PARAM_RE.test(flag)) {
          problems.push(
            `compareParams entries must be strings matching --<flag> (got ${JSON.stringify(flag)})`,
          );
        }
      }
    }
  }
  // 【補足】両側のコマンドが正しく解析でき、compareParams の形式も正しい場合にだけ値の一致を検証する
  // （前段のエラーに起因する二次的なエラーメッセージを避けるため）。
  if (
    commands.base &&
    commands.fixed &&
    compareParams.length > 0 &&
    compareParams.every(
      (flag) => typeof flag === 'string' && COMPARE_PARAM_RE.test(flag),
    )
  ) {
    validateCompareParams(
      compareParams,
      commands.base,
      commands.fixed,
      { rows, columns },
      problems,
    );
  }

  let thresholds = {};
  if (input.thresholds !== undefined) {
    if (typeof input.thresholds !== 'object' || input.thresholds === null) {
      problems.push('thresholds must be an object');
    } else {
      thresholds = input.thresholds;
      for (const [key, value] of Object.entries(input.thresholds)) {
        if (INTEGER_THRESHOLD_KEYS.includes(key)) {
          if (!Number.isInteger(value) || value < 0) {
            problems.push(`thresholds.${key} must be an integer >= 0`);
          }
        } else if (BOOLEAN_THRESHOLD_KEYS.includes(key)) {
          if (typeof value !== 'boolean') {
            problems.push(`thresholds.${key} must be a boolean`);
          }
        } else {
          problems.push(`unknown thresholds key "${key}"`);
        }
      }
    }
  }

  // 【補足】expectBaseFailure=true は「ベース（旧実装）は不合格になるはず」という期待。
  // 修正前の問題を再現できていることを示すためのシナリオで使う。
  let expectBaseFailure = false;
  if (input.expectBaseFailure !== undefined) {
    if (typeof input.expectBaseFailure !== 'boolean') {
      problems.push('expectBaseFailure must be a boolean');
    } else {
      expectBaseFailure = input.expectBaseFailure;
    }
  }

  if (problems.length > 0) {
    throw new Error(`scenario ${label}: ${problems.join('; ')}`);
  }
  return {
    id: input.id,
    description: input.description,
    terminal: { rows, columns },
    timeoutMs,
    input: scenarioInput,
    env,
    commands,
    compareParams,
    thresholds,
    expectBaseFailure,
    proves: input.proves,
    doesNotProve: input.doesNotProve,
  };
}

// 【補足】1 ファイルを読み込んで JSON パースし、validateScenario で検証する。エラーにはファイル名を含める。
export async function loadScenarioFile(file) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    throw new Error(`scenario ${file}: ${err.message}`);
  }
  return validateScenario(parsed, file);
}

// 【補足】ファイルまたはディレクトリのパス一覧からシナリオを読み込む。ディレクトリなら直下の
// *.scenario.json を名前順に読み込む（順序を固定して結果を再現可能にするため）。
export async function loadScenarios(paths) {
  const loaded = [];
  for (const p of paths) {
    const info = await stat(p);
    if (info.isDirectory()) {
      const entries = (await readdir(p))
        .filter((name) => name.endsWith('.scenario.json'))
        .sort();
      if (entries.length === 0) {
        throw new Error(`no *.scenario.json files found in ${p}`);
      }
      for (const name of entries) {
        const file = join(p, name);
        loaded.push({ file, scenario: await loadScenarioFile(file) });
      }
    } else {
      loaded.push({ file: p, scenario: await loadScenarioFile(p) });
    }
  }
  return loaded;
}
