/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: provider-media 系補助ファイルの単体テスト。vitest ではなく Node 組み込みの
// テストランナー（node:test）で書かれている（ファイル名 .node-test.ts。tsx 経由で `node --test` 実行する想定【推測】）。
// 検証内容:
// 1. stopFixtureProcess()（provider-media-process-cleanup.mjs）が実行中／終了済みの子プロセス、
//    停止を受け付けても終わらない子プロセスを確実に終了させること。
// 2. provider-media-read-probe.mjs が別プロセスの世代をまたいで読み取り記録を追記し、execFile の
//    promisify 形状を壊さないこと。
// 3. provider-media-fixtures.ts の画像・PDF が実際にデコード・Poppler（pdftotext/pdftoppm/pdfinfo）で処理でき、
//    サイズ境界が意図どおりであること。
// 【補足】`import './provider-media-read-probe.mjs'` はこのテストプロセス自体にもプローブを適用する副作用 import
// （execFile の promisify テストを、パッチ済みの状態で行うため）。
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { mediaFixture, pdfFixture } from './provider-media-fixtures.js';
import './provider-media-read-probe.mjs';
import {
  PROVIDER_MEDIA_FIXTURES_PREFIX,
  PROVIDER_MEDIA_PROBE_PREFIX,
  stopFixtureProcess,
} from './provider-media-process-cleanup.mjs';

// 【補足】「実行中の子」と「既にシグナルで終了済みの子」の 2 通り × 停止方法（既定の SIGKILL / 穏当な SIGTERM）
// の 2 通りを検証する。終了済みなら shutdown は呼ばれず（shutdowns === 0）、signalCode は SIGKILL のまま。
// 実行中なら穏当停止では shutdown が 1 回呼ばれて SIGTERM で終わる。
for (const alreadyExited of [false, true]) {
  test(
    `fixture cleanup handles ${alreadyExited ? 'an already signaled' : 'a running'} child`,
    { timeout: 3000 },
    async () => {
      for (const graceful of [false, true]) {
        const child = spawn(
          process.execPath,
          ['-e', 'setInterval(() => {}, 1000)'],
          { stdio: 'ignore' },
        );
        try {
          await once(child, 'spawn');
          if (alreadyExited) {
            const exited = once(child, 'exit');
            child.kill('SIGKILL');
            await exited;
            assert.equal(child.exitCode, null);
            assert.equal(child.signalCode, 'SIGKILL');
          }
          let shutdowns = 0;
          await stopFixtureProcess(
            child,
            graceful
              ? () => {
                  shutdowns++;
                  child.kill('SIGTERM');
                }
              : undefined,
          );
          assert.equal(shutdowns, graceful && !alreadyExited ? 1 : 0);
          assert.equal(child.exitCode, null);
          assert.equal(
            child.signalCode,
            graceful && !alreadyExited ? 'SIGTERM' : 'SIGKILL',
          );
        } finally {
          await stopFixtureProcess(child);
        }
      }
    },
  );
}

// 【補足】shutdown が何もしない（子が終わらない）場合でも、graceMs=50 経過後のタイマーで SIGKILL されることを検証する。
test(
  'fixture cleanup kills a child that accepts shutdown but never exits',
  { timeout: 3000 },
  async () => {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      { stdio: 'ignore' },
    );
    await once(child, 'spawn');
    try {
      await stopFixtureProcess(child, () => {}, 50);
      assert.equal(child.signalCode, 'SIGKILL');
    } finally {
      await stopFixtureProcess(child);
    }
  },
);

// 【補足】プローブを --import した別プロセスで proof.pdf を 2 回（2 プロセス）読み、記録ファイルが上書きされず
// 追記される（2 回目の内容が 1 回目の内容で始まり、より長い）ことを検証する。ワーカー再起動をまたいだ集計に必要。
test('worker read probe appends evidence across process generations', async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), PROVIDER_MEDIA_PROBE_PREFIX),
  );
  try {
    const file = path.join(temporary, 'proof.pdf');
    await writeFile(file, 'proof');
    const probe = new URL('./provider-media-read-probe.mjs', import.meta.url)
      .href;
    const code = 'require("node:fs").readFileSync(process.argv[1])';
    execFileSync(process.execPath, ['--import', probe, '-e', code, file]);
    const first = await readFile(
      path.join(temporary, '.provider-media-reads.json'),
      'utf8',
    );
    execFileSync(process.execPath, ['--import', probe, '-e', code, file]);
    const second = await readFile(
      path.join(temporary, '.provider-media-reads.json'),
      'utf8',
    );
    assert(second.startsWith(first));
    assert(second.length > first.length);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】このプロセスはプローブ適用済みなので、パッチ後の execFile を promisify しても
// { stdout, stderr } 形式の結果が返る（util.promisify.custom が引き継がれている）ことを検証する。
test('worker read probe preserves execFile promisify stdout and stderr', async () => {
  const result = await promisify(execFile)(process.execPath, [
    '-e',
    "process.stdout.write('out'); process.stderr.write('err');",
  ]);
  assert.equal(result.stdout, 'out');
  assert.equal(result.stderr, 'err');
});

// 【補足】画像 4 形式が sharp で実際にデコードでき、MIME と 8x6 のサイズが一致し、差し替え版はバイト列が異なることを検証する。
test('real image fixtures decode with the expected MIME and dimensions', async () => {
  for (const name of ['png', 'jpeg', 'webp', 'gif'] as const) {
    const fixture = await mediaFixture(name);
    const metadata = await sharp(fixture.bytes).metadata();
    assert.equal(`image/${metadata.format}`, fixture.mime);
    assert.equal(metadata.width, 8);
    assert.equal(metadata.height, 6);
    assert(!(await mediaFixture(name, true)).bytes.equals(fixture.bytes));
  }
});

// 【補足】PDF fixture の性質を Poppler の実コマンドで検証する:
// - テキスト版は pdftotext で文字列が取れ、画像版は空になる（＝テキスト抽出でなく描画経路が必要）。
// - 画像版を pdftoppm で PNG に描画でき、元画像より大きい解像度になる。
// - pdf-too-large は 576 KiB 超、native-pdf は 560〜576 KiB の範囲（サイズ上限の境界の両側）で、どちらも
//   pdfinfo が読める正しい PDF であること。
test('real PDF fixtures distinguish text extraction, Poppler rendering and size refusal', async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), PROVIDER_MEDIA_FIXTURES_PREFIX),
  );
  try {
    const text = path.join(temporary, 'text.pdf');
    const scan = path.join(temporary, 'scan.pdf');
    await writeFile(text, pdfFixture(true));
    await writeFile(scan, pdfFixture(false));
    assert(
      execFileSync('pdftotext', [text, '-'], { encoding: 'utf8' }).includes(
        'provider media text proof',
      ),
    );
    assert.equal(
      execFileSync('pdftotext', [scan, '-'], { encoding: 'utf8' }).trim(),
      '',
    );
    execFileSync(
      'pdftoppm',
      ['-f', '1', '-singlefile', '-png', scan, path.join(temporary, 'page')],
      { stdio: 'pipe' },
    );
    const metadata = await sharp(
      await readFile(path.join(temporary, 'page.png')),
    ).metadata();
    assert.equal(metadata.format, 'png');
    assert(metadata.width! > 8 && metadata.height! > 6);
    const oversized = await mediaFixture('pdf-too-large');
    assert(oversized.bytes.length > 576 * 1024);
    const large = path.join(temporary, 'large.pdf');
    await writeFile(large, oversized.bytes);
    assert(
      execFileSync('pdfinfo', [large], { encoding: 'utf8' }).includes('Pages:'),
    );
    const native = await mediaFixture('native-pdf');
    assert(
      native.bytes.length > 560 * 1024 && native.bytes.length < 576 * 1024,
    );
    await writeFile(large, native.bytes);
    assert(
      execFileSync('pdfinfo', [large], { encoding: 'utf8' }).includes('Pages:'),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
