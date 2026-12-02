/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP エージェント子プロセス（Node.js）の V8 ヒープ上限
// （--max-old-space-size）を強制するために、起動引数（execArgv）と環境変数 NODE_OPTIONS から
// 既存のヒープ指定を取り除き、デーモンが決めた上限値を付け直す。
// spawnChannel.ts の createSpawnChannelFactory から、ヒープポリシーが 'enforce' モードのときに
// 呼ばれる（ファクトリ作成時の事前検証と、子プロセス起動ごとの適用の 2 か所）。
// 上限値そのものの決定は child-heap-policy.ts / daemon-memory-budget.ts が担う。

// NODE_OPTIONS uses Node's double-quote/escape rules, not shell tokenization.
// NODE_OPTIONS はシェルの字句分割ではなく、Node 独自のダブルクォート/エスケープ規則に従う。
// 【補足】Node の規則: 空白で区切る。"..." の中では空白も引数の一部になり、"..." の中の
// バックスラッシュは次の 1 文字をそのまま取り込む。例: `--a "x y" --b` → ['--a', 'x y', '--b']。
// 不正な形式（末尾のエスケープ、閉じていない引用符）は TypeError を投げる。
function parseNodeOptions(value: string): string[] {
  const args: string[] = [];
  let quoted = false;
  let newArg = true;
  for (let i = 0; i < value.length; i++) {
    let char = value[i];
    if (char === '\\' && quoted) {
      if (++i === value.length) {
        throw new TypeError('Invalid escape in NODE_OPTIONS.');
      }
      char = value[i];
    } else if (char === ' ' && !quoted) {
      newArg = true;
      continue;
    } else if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (newArg) {
      args.push(char);
      newArg = false;
    } else {
      args[args.length - 1] += char;
    }
  }
  if (quoted) throw new TypeError('Unterminated string in NODE_OPTIONS.');
  return args;
}

// 【補足】引数リストから継承された --max-old-space-size（値付き/値が次要素の両形式）を除去する。
// Node は `--max_old_space_size` のように `_` も受け付けるため、`-` に正規化して比較する。
// --max-old-space-size-percentage（割合指定）は固定上限と両立できないので TypeError で拒否する。
function withoutInheritedHeapOptions(args: readonly string[]): string[] {
  const retained: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].split('=', 1)[0].replaceAll('_', '-');
    if (flag === '--max-old-space-size-percentage') {
      throw new TypeError(
        'ACP heap enforcement cannot be combined with --max-old-space-size-percentage.',
      );
    }
    if (flag === '--max-old-space-size') {
      if (!args[i].includes('=')) {
        if (i + 1 === args.length || args[i + 1].startsWith('--')) {
          throw new TypeError('Missing value for --max-old-space-size.');
        }
        i++;
      }
    } else {
      retained.push(args[i]);
    }
  }
  return retained;
}

/** Applies a fixed old-space ceiling to argv and the private child environment. （起動引数と子プロセス専用の環境変数に、固定の old-space（ヒープ）上限を適用する） */
// 【補足】処理の流れ:
// 1. execArgs から既存のヒープ指定を除去する。
// 2. childEnv の NODE_OPTIONS（Windows では大文字小文字を区別しないキー）も解析して同様に除去し、
//    各引数をダブルクォートで囲み直して書き戻す（childEnv は引数で渡されたオブジェクトを直接変更する）。
// 3. 戻り値は `--max-old-space-size=<ceilingMb>` と `--expose-gc` を末尾に足した起動引数。
//    --expose-gc は子プロセスのメモリ圧迫監視（core/src/services/memoryPressureMonitor.ts）が
//    global.gc() で明示的に GC できるようにするため。
export function applyChildHeapLimit(
  execArgs: readonly string[],
  childEnv: NodeJS.ProcessEnv,
  ceilingMb: number,
): string[] {
  const args = withoutInheritedHeapOptions(execArgs);
  for (const key of Object.keys(childEnv)) {
    if (
      (process.platform === 'win32' ? key.toUpperCase() : key) !==
      'NODE_OPTIONS'
    ) {
      continue;
    }
    const options = withoutInheritedHeapOptions(
      parseNodeOptions(childEnv[key] ?? ''),
    );
    childEnv[key] = options
      .map((arg) => `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)
      .join(' ');
  }
  return [...args, `--max-old-space-size=${ceilingMb}`, '--expose-gc'];
}
