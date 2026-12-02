/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 拡張機能パッケージを有効化する前の「プリフライト（事前点検）」。
// MCP サーバーの起動コマンド、コマンド型フック、カスタムコマンドのプロンプト内 `!{...}`（シェル実行）について、
// 実行ファイルが PATH 上に実在し実行可能か、シバン（#!）のインタプリタが存在するか、引数に書かれた
// スクリプトファイル（.js/.py/.rb/.sh 等）が読めるかを静的に確認する。実際にはコマンドを実行しない。
// パイプ・置換・eval など実行時にしか決まらないものは検査できないので「動的コマンド」として件数だけ数える。
// 呼び出し元: managed-context-worker.ts の拡張機能パッケージ準備処理（hydrate 時）。
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ManagedPackageContributions } from '@qwen-code/qwen-code-core/extension/managed-package.js';

// 【補足】command を実行ファイルの絶対パスに解決する。'/' を含めば cwd 基準の相対/絶対パスとして、
// 含まなければ environment の PATH（無ければ /usr/bin:/bin）を順に探す。通常ファイルで実行権限（X_OK）が
// あるものを最初に見つけた時点で返し、見つからなければ例外を投げる。
async function executable(
  command: string,
  cwd: string,
  environment: Readonly<Record<string, string>>,
): Promise<string> {
  const candidates = command.includes('/')
    ? [path.resolve(cwd, command)]
    : (environment['PATH'] ?? '/usr/bin:/bin')
        .split(path.delimiter)
        .map((directory) => path.resolve(cwd, directory, command));
  for (const candidate of candidates) {
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* Try the next PATH entry. */
      // 次の PATH エントリを試す。
    }
  }
  throw new Error(`Extension executable is unavailable: ${command}`);
}

// 【補足】引数: contributions はパッケージの貢献物（mcpServers / hooks / commands）、root は展開先ディレクトリ、
// cwd はコマンドの作業ディレクトリ（ワークスペース）、environment は許可リスト済みの環境変数。
// 戻り値の dynamicCommands は静的に検査できなかったコマンドの数（managed-context-worker.ts では戻り値を
// 使っておらず、例外が出なければ合格という扱い。件数は managed-extension-preflight.test.ts で検証されている）。
// 拡張機能から参照される変数 QWEN_EXTENSION_ROOT / CLAUDE_PLUGIN_ROOT / extensionPath に root を設定し、
// `${VAR}` / `$VAR` 形式の変数を展開してから検査する（未定義の変数は元の文字列のまま残す）。
export async function preflightManagedExtensionPackage(
  contributions: ManagedPackageContributions,
  root: string,
  cwd: string,
  environment: Readonly<Record<string, string>>,
): Promise<{ dynamicCommands: number }> {
  const env: Record<string, string> = {
    ...environment,
    QWEN_EXTENSION_ROOT: root,
    CLAUDE_PLUGIN_ROOT: root,
    extensionPath: root,
  };
  const expand = (value: string, executionEnvironment = env) =>
    value.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu,
      (original, braced: string, plain: string) =>
        executionEnvironment[braced ?? plain] ?? original,
    );
  let dynamicCommands = 0;
  // 【補足】check: 実行ファイル + 引数の形のコマンドを検査する。
  //   1. 実行ファイルを解決し、先頭 512 バイトを読んでシバン（#!）があればインタプリタも解決する
  //      （`#!/usr/bin/env node` のような env 経由なら、その次のコマンド名も解決する）
  //   2. 実行ファイル自体が env なら、最初の引数を新たなコマンドとして再帰的に検査する
  //      （env のオプションや VAR=値 形式なら動的扱い）
  //   3. -e / --eval / -c（インラインコード実行）があれば動的扱い
  //   4. それ以外は、スクリプトらしい拡張子の引数がファイルとして存在し読めるかを確認
  const check = async (
    command: string,
    args: readonly string[],
    executionEnvironment = env,
  ) => {
    const resolved = await executable(
      expand(command, executionEnvironment),
      cwd,
      executionEnvironment,
    );
    const handle = await fs.open(resolved, 'r');
    let head: string;
    try {
      const buffer = Buffer.alloc(512);
      const read = await handle.read(buffer, 0, 512, 0);
      head = buffer.subarray(0, read.bytesRead).toString();
    } finally {
      await handle.close();
    }
    if (head.startsWith('#!')) {
      const shebang = head.split('\n')[0]!.slice(2).trim().split(/\s+/u);
      await executable(shebang[0]!, cwd, executionEnvironment);
      if (
        path.basename(shebang[0]!) === 'env' &&
        shebang[1] &&
        !shebang[1].startsWith('-')
      )
        await executable(shebang[1], cwd, executionEnvironment);
    }
    if (path.basename(resolved) === 'env' && args.length) {
      if (args[0]!.startsWith('-') || args[0]!.includes('=')) {
        dynamicCommands++;
        return;
      }
      await check(args[0]!, args.slice(1), executionEnvironment);
      return;
    }
    if (args.includes('-e') || args.includes('--eval') || args.includes('-c')) {
      dynamicCommands++;
      return;
    }
    for (const argument of args.filter(
      (value) =>
        !value.startsWith('-') && /\.(?:[cm]?js|py|rb|sh)$/u.test(value),
    )) {
      const script = path.resolve(cwd, expand(argument, executionEnvironment));
      if (!(await fs.stat(script)).isFile())
        throw new Error('Extension script is unavailable.');
      await fs.access(script, constants.R_OK);
    }
  };
  const shell = async (command: string, executionEnvironment = env) => {
    // Operators, substitutions and conditional commands need runtime resolution.
    // 演算子（パイプ・リダイレクト・連結）、コマンド置換、条件付きコマンドは実行時でないと解決できない。
    // 【補足】shell: シェルのコマンド文字列を検査する。上記の記号を含む、展開できない変数を含む、先頭が
    // VAR=値（一時的な環境変数代入）、eval のいずれかなら動的扱い。シェル組み込みコマンド（cd, export 等）は
    // 実行ファイルが不要なので検査を省略する。exec / command の接頭辞は取り除き、残りを check() に渡す。
    // トークン分割は二重引用符・単一引用符・空白区切りだけの簡易版。
    if (/[|;&><`\n]|\$\(/u.test(command)) {
      dynamicCommands++;
      return;
    }
    const tokens = [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s]+)/gu)].map(
      (match) => match[1] ?? match[2] ?? match[3]!,
    );
    if (!tokens.length) return;
    if (
      tokens.some(
        (token) =>
          token.includes('$') && expand(token, executionEnvironment) === token,
      )
    ) {
      dynamicCommands++;
      return;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[0]!)) {
      dynamicCommands++;
      return;
    }
    if (
      [
        ':',
        '[',
        'alias',
        'bg',
        'break',
        'cd',
        'continue',
        'exit',
        'export',
        'false',
        'fg',
        'getopts',
        'hash',
        'jobs',
        'pwd',
        'read',
        'readonly',
        'return',
        'set',
        'shift',
        'test',
        'times',
        'trap',
        'true',
        'type',
        'ulimit',
        'umask',
        'unalias',
        'unset',
        'wait',
      ].includes(tokens[0]!)
    )
      return;
    if (tokens[0] === 'eval') {
      dynamicCommands++;
      return;
    }
    if (['exec', 'command'].includes(tokens[0]!)) tokens.shift();
    if (tokens.length)
      await check(tokens[0]!, tokens.slice(1), executionEnvironment);
  };
  // 【補足】検査対象 3 種: stdio 型 MCP サーバーの command + args（レシピの env を合成）、
  // command 型フックのコマンド文字列（フックの env を合成）、カスタムコマンドのプロンプト中の `!{...}`。
  for (const value of Object.values(contributions.mcpServers)) {
    const recipe = value as {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
    };
    if (recipe.command)
      await check(recipe.command, recipe.args ?? [], { ...env, ...recipe.env });
  }
  for (const groups of Object.values(contributions.hooks)) {
    for (const group of groups as Array<{
      hooks?: Array<{
        type?: string;
        command?: string;
        env?: Record<string, string>;
      }>;
    }>) {
      for (const hook of group.hooks ?? [])
        if (hook.type === 'command' && hook.command)
          await shell(hook.command, { ...env, ...hook.env });
    }
  }
  for (const command of contributions.commands)
    for (const match of command.prompt.matchAll(/!\{([^}]*)\}/gu))
      await shell(match[1]!);
  return { dynamicCommands };
}
