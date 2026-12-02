/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: `qwen memory import codex` サブコマンドの定義。
// Codex（別の AI コーディングツール）のメモリーファイルを読み込み、Qwen Code のメモリーへ取り込む。
// - 既定はプレビューのみ（モデル呼び出し・書き込みなし）。--json で機械可読な一覧を出す。
// - --apply --selection <JSON ファイル> --idempotency-key <key> を指定したときだけ、LLM による統合と書き込みを行う。
// - 読み込み・プレビューは packages/cli/src/memory-import/source.ts、実行は
//   packages/cli/src/memory-import/local.ts（--apply 時のみ動的 import）と service.ts が担う。
// - packages/cli/src/commands/register-top-level-commands.ts と packages/cli/src/cli.ts の
//   runMemoryFastPath() から登録される。
import { commandMetadata } from './command-metadata.js';
import type { Argv, CommandModule } from 'yargs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { previewSource, readLocalSource } from '../memory-import/source.js';
import { ignoreBrokenPipe } from '../utils/stdioHelpers.js';

// This command's stdout is its result; exiting on an unflushed async write
// truncates it on a pipe. A reader that left (EPIPE) must not fail an
// already-committed import: the write is lost with the reader, so resolve it
// instead of rejecting.
// このコマンドは結果を標準出力に書く。
// 非同期の書き込みを待たずに終了するとパイプ経由の出力が途切れる。
// 読み手が先に閉じた場合（EPIPE）は、すでに確定したインポートを失敗扱いしないよう、書き込みの失敗をそのまま完了として扱う。
// 【補足】process.stdout.write のコールバック版を Promise で包み、await で書き込み完了を待てるようにしている。
// コールバックの error が EPIPE（読み手がパイプを閉じた）以外なら reject、それ以外は resolve。
// `(error as NodeJS.ErrnoException).code` は Node.js のシステムエラーのエラーコード参照（型アサーション）。
const writeStdoutLineFlushed = (message: string): Promise<void> =>
  new Promise((resolve, reject) =>
    process.stdout.write(
      message.endsWith('\n') ? message : `${message}\n`,
      (error) =>
        error && (error as NodeJS.ErrnoException).code !== 'EPIPE'
          ? reject(error)
          : resolve(),
    ),
  );

// 【補足】トップレベルの `qwen memory` コマンド。command/describe は commandMetadata.memory からスプレッドで取り込み、
// builder 内で `import codex` サブコマンドを 1 つだけ登録する。親の handler は空（demandCommand(1) で
// サブコマンド必須にしているため呼ばれない）。
export const memoryCommand: CommandModule = {
  ...commandMetadata.memory,
  builder: (argv: Argv) =>
    argv
      .command({
        command: 'import codex',
        describe:
          'Preview Codex memory; explicitly confirm selected sections to consolidate',
        builder: (args: Argv) =>
          args
            .positional('codex', {
              type: 'string',
              describe: 'External memory source',
              choices: ['codex'],
            })
            .option('source', {
              type: 'string',
              describe: 'Codex memories directory',
            })
            .option('dry-run', {
              type: 'boolean',
              default: false,
              describe: 'Offline preview; no model or memory writes',
            })
            .option('json', { type: 'boolean', default: false })
            .option('apply', {
              type: 'boolean',
              default: false,
              describe:
                'Authorize model consolidation of an explicit selection',
            })
            .option('selection', {
              type: 'string',
              describe: 'JSON array of {id, scope: project|user}',
            })
            .option('idempotency-key', {
              type: 'string',
              describe: 'Stable caller key for this selection',
            })
            .option('retry', {
              type: 'boolean',
              default: false,
              describe: 'Retry unfinished items of this submitted batch',
            })
            .strict(),
        // 【補足】ハンドラーの流れ:
        //   1. オプションの組み合わせ検証（--apply と --dry-run の併用禁止、bare/safe モードでの --apply 禁止など）
        //   2. 読み込み元ディレクトリの決定（--source > $CODEX_HOME/memories > ~/.codex/memories）
        //   3. ソースを読み込みプレビューを作る
        //   4. --apply が無ければプレビュー（テキストまたは JSON）を出力して終了
        //   5. --apply なら選択ファイルを検証・読み込み、MemoryImportService に submit → (retry) → idle で完了待ち
        //   6. 完了以外・衝突（conflict）ありなら process.exitCode = 1（即時終了せず、出力のフラッシュを待つ）
        handler: async (args) => {
          ignoreBrokenPipe();
          if (args['apply'] && args['dry-run'])
            throw new Error('--apply and --dry-run cannot be combined.');
          if (
            args['apply'] &&
            (args['bare'] || args['safeMode'] || args['safe-mode'])
          )
            throw new Error(
              'Confirmed memory import is unavailable in bare or safe mode. Offline preview remains available.',
            );
          if (
            args['source'] !== undefined &&
            typeof args['source'] !== 'string'
          )
            throw new Error('Provide a single --source directory.');
          const directory =
            typeof args['source'] === 'string'
              ? args['source']
              : path.join(
                  process.env['CODEX_HOME']?.trim() ||
                    path.join(homedir(), '.codex'),
                  'memories',
                );
          const source = await readLocalSource(directory);
          const preview = previewSource(source);
          if (!args['apply']) {
            if (args['json'])
              await writeStdoutLineFlushed(JSON.stringify(preview));
            else {
              const lines = [
                `Preview only: ${preview.sections.length} source sections. No memory was written.`,
                ...preview.groups.map(
                  (group) =>
                    `[${group.sectionIds.length} sections] ${group.scope}: ${JSON.stringify(group.sourceProject ?? 'No project hint')}`,
                ),
                `Estimated usage (all selectable sections): ${preview.estimate.modelCalls} model calls, ${preview.estimate.sourceTokens} source tokens, up to ${preview.estimate.maxOutputTokens} output tokens; ${preview.estimate.reservedTokens} reserved token units including context.`,
                `Task limits: ${preview.estimate.limits.maxCalls} calls / ${preview.estimate.limits.maxReservedTokens} reserved token units. Estimates are not billing quotes; explicit selection and existing context affect usage.`,
              ];
              if (preview.estimate.exceedsBudget)
                lines.push(
                  'Warning: the full selection may exceed the task budget; select fewer sections before confirming.',
                );
              for (const warning of preview.warnings)
                lines.push(`Warning: ${JSON.stringify(warning)}`);
              lines.push(
                'Use --json for section IDs, details and source text. To import, provide --apply --selection <JSON file> --idempotency-key <key>. Unassigned sections require an explicit scope.',
              );
              await writeStdoutLineFlushed(lines.join('\n'));
            }
            return;
          }
          if (
            typeof args['selection'] !== 'string' ||
            typeof args['idempotency-key'] !== 'string'
          )
            throw new Error(
              '--apply requires --selection and --idempotency-key.',
            );
          // 【補足】lstat はシンボリックリンクを辿らずに情報を取る（stat は辿る）。リンクや巨大ファイル（512KiB 超）、
          // 通常ファイル以外を拒否して、意図しないファイルの読み込みやメモリ消費を防ぐ安全策。
          const stat = await fs.lstat(args['selection']);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024)
            throw new Error('Selection must be a bounded regular JSON file.');
          const selection: unknown = JSON.parse(
            await fs.readFile(args['selection'], 'utf8'),
          );
          // 【補足】動的 import()。認証・モデル初期化を伴う重いモジュールを --apply 時だけ読み込み、プレビューを軽く保つ。
          // idempotency-key は同じ選択の二重実行を防ぐための呼び出し側キーで、retry は未完了項目だけを再実行する。
          const { createLocalMemoryImportService } = await import(
            '../memory-import/local.js'
          );
          const service = await createLocalMemoryImportService();
          let task = await service.submit(
            source,
            selection,
            args['idempotency-key'],
          );
          if (args['retry']) task = await service.retry(task.id);
          task = await service.idle(task.id);
          await writeStdoutLineFlushed(JSON.stringify(task));
          if (
            task.status !== 'completed' ||
            task.items.some((item) => item.status === 'conflict')
          )
            process.exitCode = 1;
        },
      })
      .demandCommand(1)
      .version(false),
  handler: () => {},
};
