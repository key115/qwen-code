/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions new <path> [template]` の実装。
// - template 指定あり: 同梱の examples/<template>/（starter, mcp-server, commands, agent, skills,
//   context など）の中身を <path> にコピーする。
// - template 指定なし: <path> を作り、最小限の qwen-extension.json（name と version のみ）を書く。
// 作成後は `qwen extensions link <path>` で試すよう案内する。既存パスへの上書きはしない。
// テンプレート一覧は yargs の builder 実行時に examples ディレクトリを読んで動的に決める。

import { access, cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import type { CommandModule } from 'yargs';
import { isNodeError, resolveBundleDir } from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';

interface NewArgs {
  path: string;
  template?: string;
}

// Anchor the bundled extension-examples directory at the on-disk sibling of
// `cli.js` (i.e. `dist/examples/`, populated by `prepare-package.js`). Today
// this module is bundled into `cli.js` itself, so the `chunks/` strip in
// `resolveBundleDir` is a no-op — but using the same helper as the other
// asset-anchor sites means this code stays correct if esbuild later hoists
// this module into a shared chunk.
// 同梱の拡張機能の例は、ディスク上の cli.js と同じ階層にあるディレクトリ（prepare-package.js が配置する dist/examples/）を基準に探す。
// 今はこのモジュールが cli.js に入るので resolveBundleDir が chunks/ を除く処理に出番はない。
// 他のアセットと同じヘルパーを使えば、esbuild が将来このモジュールを共有チャンクへ移しても正しい場所を指す。
const EXAMPLES_PATH = join(resolveBundleDir(import.meta.url), 'examples');

// 【補足】fs.access() が例外を投げなければ存在するとみなす（Node の fs/promises には exists が無いため）。
async function pathExists(path: string) {
  try {
    await access(path);
    return true;
  } catch (_e) {
    return false;
  }
}

async function createDirectory(path: string) {
  if (await pathExists(path)) {
    throw new Error(`Path already exists: ${path}`);
  }
  await mkdir(path, { recursive: true });
}

// 【補足】まず出力先を新規作成し（既存なら例外）、テンプレートディレクトリ直下の各エントリを
// fs.cp で再帰コピーする。template の値は yargs の choices 制約で一覧との一致が保証済み
// （テンプレートが 0 件のときは check() が template 指定自体を拒否する）。
async function copyDirectory(template: string, path: string) {
  await createDirectory(path);

  const examplePath = join(EXAMPLES_PATH, template);
  const entries = await readdir(examplePath, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(examplePath, entry.name);
    const destPath = join(path, entry.name);
    await cp(srcPath, destPath, { recursive: true });
  }
}

// 【補足】雛形作成の本体。拡張機能名はパスの末尾ディレクトリ名（basename）を使う。
// エラーは stderr に出したうえで再送出し、終了処理は呼び出し元（yargs / CLI 共通処理）に任せる。
async function handleNew(args: NewArgs) {
  try {
    if (args.template) {
      await copyDirectory(args.template, args.path);
      writeStdoutLine(
        `Successfully created new extension from template "${args.template}" at ${args.path}.`,
      );
    } else {
      await createDirectory(args.path);
      const extensionName = basename(args.path);
      const manifest = {
        name: extensionName,
        version: '1.0.0',
      };
      await writeFile(
        join(args.path, 'qwen-extension.json'),
        JSON.stringify(manifest, null, 2),
      );
      writeStdoutLine(`Successfully created new extension at ${args.path}.`);
    }
    writeStdoutLine(
      `You can install this using "qwen extensions link ${args.path}" to test it out.`,
    );
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    throw error;
  }
}

async function getBoilerplateChoices(): Promise<{
  choices: string[];
  readFailed: boolean;
}> {
  // The examples directory may be absent from a given install (e.g. a package
  // built without bundled assets). Degrade to "no templates" so the
  // template-less `new <path>` form keeps working — but warn on unexpected
  // errors (EACCES, EMFILE, ...) so a broken install doesn't silently
  // masquerade as a template-less one.
  // アセットを同梱しなかったビルドなどでは、例のディレクトリが存在しないことがある。
  // このときはテンプレートなしとして new <path> を使えるようにする。
  // EACCES や EMFILE などの想定外のエラーでは警告し、壊れたインストールを単なるテンプレートなしと取り違えないようにする。
  try {
    const entries = await readdir(EXAMPLES_PATH, { withFileTypes: true });
    return {
      choices: entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
      readFailed: false,
    };
  } catch (e) {
    const isMissing = isNodeError(e) && e.code === 'ENOENT';
    if (!isMissing) {
      writeStderrLine(
        `Warning: failed to read extension templates: ${getErrorMessage(e)}`,
      );
    }
    return { choices: [], readFailed: !isMissing };
  }
}

export const newCommand: CommandModule = {
  command: 'new <path> [template]',
  describe: 'Create a new extension from a boilerplate example.',
  // 【補足】builder を async にしてテンプレート一覧を読み込み、yargs の choices（列挙制約）に渡す。
  // yargs は builder が返す Promise を待ってから引数を検証する。
  builder: async (yargs) => {
    const { choices, readFailed } = await getBoilerplateChoices();
    return yargs
      .positional('path', {
        describe: 'The path to create the extension in.',
        type: 'string',
      })
      .positional('template', {
        describe: 'The boilerplate template to use.',
        type: 'string',
        // An empty choices list would reject every value with a blank
        // "Choices:" hint; yargs treats undefined as "no constraint".
        // choices が空の配列だと、どの値も空欄の「Choices:」とともに拒否される。
        // undefined なら yargs は選択肢を制限しない。
        choices: choices.length > 0 ? choices : undefined,
      })
      .check((argv) => {
        // With no templates available the positional is unconstrained, so an
        // arbitrary value would otherwise reach the copy step — creating the
        // destination directory before failing on a raw ENOENT (or escaping
        // EXAMPLES_PATH via a ".."-laden value). When templates exist, the
        // `choices` constraint above already validates membership.
        // テンプレートがないときは位置引数に制約がない。
        // 事前に検証しないと任意の値がコピー処理まで届き、コピー先を作った後で生の ENOENT で失敗したり、`..` を含む値で EXAMPLES_PATH の外を参照したりする。
        // テンプレートがあれば先の choices が一覧との一致を検証する。
        if (argv['template'] && choices.length === 0) {
          throw new Error(
            readFailed
              ? 'Extension templates could not be read in this installation.'
              : 'No boilerplate templates are available in this installation.',
          );
        }
        return true;
      });
  },
  handler: async (args) => {
    await handleNew({
      path: args['path'] as string,
      template: args['template'] as string | undefined,
    });
  },
};
