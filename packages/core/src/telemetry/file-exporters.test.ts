/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import { FileLogExporter, FileSpanExporter } from './file-exporters.js';

// 【補足】このファイルの役割: file-exporters.ts（テレメトリをファイルに書き出すエクスポーター）の単体テスト。
// 設定 telemetry.outfile（または --telemetry-outfile）が指定されると、スパンやログを OTLP で送る代わりに
// JSON としてファイルへ追記する。SDK 初期化処理（sdk.ts 系）からエクスポーターとして登録される【推測】。
// 検証の主眼は「テレメトリはベストエフォートで、どんな入力やファイル異常でもエージェント本体を落とさない」こと。
// テストは実ファイルシステム上の一時ディレクトリ（os.tmpdir() 配下）を使う。

// 【補足】serialize は private メソッドなので、この型にキャストして無理やり呼び出すための補助型。
// TypeScript の private はコンパイル時だけの制約なので、実行時には普通に呼べる。
type SerializeAccess = { serialize: (data: unknown) => string };

describe('FileExporter.serialize', () => {
  let tmpDir: string;
  let exporter: FileSpanExporter;
  let serialize: (data: unknown) => string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-exporters-test-'));
    exporter = new FileSpanExporter(path.join(tmpDir, 'out.jsonl'));
    // 【補足】bind(exporter) で this を固定した関数として取り出す（取り出した関数単体で呼ぶと this が失われるため）。
    serialize = (exporter as unknown as SerializeAccess).serialize.bind(
      exporter,
    );
  });

  afterEach(async () => {
    await exporter.shutdown();
    // Windows occasionally returns ENOTEMPTY when the underlying file
    // handle isn't fully released yet; retry a few times before failing.
    // Windows では内部のファイルハンドルがまだ完全に解放されておらず ENOTEMPTY が返ることがあるので、
    // 失敗とする前に何度か再試行する。
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  // Regression for upstream PR #4689: a raw JSON.stringify on a ReadableSpan
  // crashed because BatchSpanProcessor._shutdownOnce -> BindOnceFuture._that
  // forms a cycle. The exporter must delegate to safeJsonStringify so cycles
  // become "[Circular]" instead of throwing.
  //
  // 日本語
  // 上流（upstream）PR #4689 の回帰テスト。ReadableSpan をそのまま JSON.stringify すると、
  // BatchSpanProcessor._shutdownOnce -> BindOnceFuture._that が循環参照を作るため落ちていた。
  // エクスポーターは safeJsonStringify に処理を任せ、循環部分を例外ではなく "[Circular]" という文字列にする必要がある。
  // 【補足】末尾が改行であること（1 レコード = 1 行の JSON Lines 形式で追記するため）も確認している。
  it('does not throw on BatchSpanProcessor-shaped cycle', () => {
    const proc: Record<string, unknown> = { kind: 'BatchSpanProcessor' };
    const future: Record<string, unknown> = { kind: 'BindOnceFuture' };
    proc['_shutdownOnce'] = future;
    future['_that'] = proc;
    const span = { name: 'span-1', _spanProcessor: proc };

    expect(() => serialize(span)).not.toThrow();
    const out = serialize(span);
    expect(out).toContain('"name": "span-1"');
    expect(out).toContain('"[Circular]"');
    expect(out.endsWith('\n')).toBe(true);
  });

  // Pins the outfile sink's key-absent contract: when logPrompts is off the
  // producer emits request_text/response_text as undefined, and safeJsonStringify
  // (JSON.stringify) drops undefined-valued keys instead of writing `null` or an
  // empty string. FileLogExporter inherits FileExporter.serialize unchanged.
  //
  // 日本語
  // ファイル出力先の「キーが存在しない」という約束を固定する。logPrompts（プロンプト記録）が無効のとき、
  // 生成側は request_text/response_text を undefined として出す。safeJsonStringify（内部は JSON.stringify）は
  // 値が undefined のキーを、`null` や空文字にせずキーごと落とす。FileLogExporter は
  // FileExporter.serialize をそのまま継承している。
  // 【補足】export() はコールバック形式の API なので、new Promise で包んで await できるようにしている。
  it('FileLogExporter omits undefined-valued attributes (logPrompts off)', async () => {
    const outfile = path.join(tmpDir, 'logs.jsonl');
    const logExporter = new FileLogExporter(outfile);
    const logRecord = {
      body: 'api response',
      hrTime: [1000, 0] as [number, number],
      attributes: {
        request_text: undefined,
        response_text: 'visible',
      },
    } as unknown as ReadableLogRecord;

    await new Promise<void>((resolve) => {
      logExporter.export([logRecord], (result) => {
        expect(result.code).toBe(ExportResultCode.SUCCESS);
        resolve();
      });
    });
    await logExporter.shutdown();

    const out = fs.readFileSync(outfile, 'utf8');
    expect(out).not.toContain('request_text');
    expect(out).toContain('"response_text": "visible"');
  });
});

// Telemetry is best-effort and must never crash the agent. The outfile is often
// a relative path resolved against a cwd that lacks the directory (e.g. an ACP
// session whose process cwd is `/`), which makes createWriteStream emit an
// async `error` event that, if unhandled, takes down the whole process.
//
// 日本語
// テレメトリはベストエフォートであり、決してエージェントを落としてはならない。outfile はよく相対パスで指定され、
// そのディレクトリが存在しない cwd を基準に解決されることがある（例: プロセスの cwd が `/` の ACP セッション）。
// すると createWriteStream が非同期の `error` イベントを発行し、それを誰も処理しないとプロセス全体が終了してしまう。
// 【補足】Node.js の EventEmitter では、リスナーの無い 'error' イベントは例外として投げられ、プロセスが落ちる。
describe('FileExporter robustness', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-exporters-robust-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  // 【補足】存在しない親ディレクトリはコンストラクタで再帰的に作成されることを確認する。
  it('creates the parent directory when it does not exist', async () => {
    const nested = path.join(tmpDir, 'a', 'b', 'c');
    const exporter = new FileSpanExporter(path.join(nested, 'out.jsonl'));
    expect(fs.existsSync(nested)).toBe(true);
    await exporter.shutdown();
  });

  it('does not crash when the outfile path is unusable', async () => {
    // Make the parent a regular file so the directory — and therefore the
    // write stream — cannot be created. The async stream `error` must be
    // absorbed rather than crashing the process.
    // 親パスを通常のファイルにしておき、ディレクトリを（したがって書き込みストリームも）作れないようにする。
    // ストリームの非同期 `error` は、プロセスを落とさずに吸収されなければならない。
    // 【補足】その結果、export() は例外ではなく FAILED の結果コードを返す。`as never` は型チェックを黙らせるためのキャスト。
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    const badPath = path.join(blocker, 'out.jsonl');

    let exporter: FileSpanExporter | undefined;
    expect(() => {
      exporter = new FileSpanExporter(badPath);
    }).not.toThrow();

    const code = await new Promise<ExportResultCode>((resolve) => {
      exporter!.export([{ name: 'span' } as never], (result) =>
        resolve(result.code),
      );
    });
    expect(code).toBe(ExportResultCode.FAILED);
    await exporter!.shutdown();
  });
});
