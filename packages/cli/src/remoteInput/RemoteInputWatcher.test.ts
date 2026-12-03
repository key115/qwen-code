/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RemoteInputWatcher } from './RemoteInputWatcher.js';

// 【補足】このファイルの役割: RemoteInputWatcher（--input-file で指定した JSONL ファイルを監視し、
// 外部プロセスが書いたコマンドを TUI に流し込むクラス）の単体テスト。
// モックは使わず、実際の一時ディレクトリにファイルを作って追記・切り詰めを行い、
// checkForNewInput() を直接呼んで「どのコマンドがコールバックに届いたか」を確かめる。
// 検証の柱: (1) submit / confirmation_response の振り分け、(2) TUI 応答中のキュー再試行、
// (3) 壊れた行・改行前の途中書き込みの扱い、(4) ファイル切り詰め（truncate）後の再読込、(5) shutdown 後の停止。

describe('RemoteInputWatcher', () => {
  let tmpDir: string;
  let inputFile: string;
  let watcher: RemoteInputWatcher | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-remote-input-'));
    inputFile = path.join(tmpDir, 'input.jsonl');
    fs.writeFileSync(inputFile, '');
  });

  afterEach(async () => {
    watcher?.shutdown();
    watcher = null;
    // Give fs handles a tick to release (needed on Windows)
    // ファイルハンドルが解放されるまで少し待つ（Windows で必要）
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows where file handles may linger
      // Windows ではハンドルが残って削除に失敗することがあるので、後片付けのエラーは無視する
    }
  });

  // 【補足】最も基本的な経路: submit 行を 1 行追記すると、setSubmitFn で登録した関数に text が渡ること。
  it('forwards submit commands to the registered submit fn', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const submitted: string[] = [];
    watcher.setSubmitFn((text) => {
      submitted.push(text);
    });

    fs.appendFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: 'hello' }) + '\n',
    );

    await watcher.checkForNewInput();
    expect(submitted).toEqual(['hello']);
  });

  // 【補足】ツール実行の承認応答（confirmation_response）は submit 用キューを通らず即座にハンドラへ届くこと。
  // 承認待ちの間 TUI は「応答中」なので、キューに入れると永遠に処理されずデッドロックするのを防ぐ意図。
  it('dispatches confirmation_response immediately, bypassing the queue', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const handler = vi.fn();
    watcher.setConfirmationHandler(handler);

    fs.appendFileSync(
      inputFile,
      JSON.stringify({
        type: 'confirmation_response',
        request_id: 'req-7',
        allowed: true,
      }) + '\n',
    );

    await watcher.checkForNewInput();
    expect(handler).toHaveBeenCalledWith('req-7', true);
  });

  // 【補足】TUI が応答中（submitFn が false を返す）のときはキューに残し、
  // notifyIdle() で「アイドルになった」と通知されたら再送されることを確認する。
  it('retries queued submits when the TUI signals it has become idle', async () => {
    watcher = new RemoteInputWatcher(inputFile);

    let busy = true;
    const accepted: string[] = [];
    watcher.setSubmitFn((text) => {
      if (busy) return false; // simulate TUI rejecting because it is responding （TUI が応答中のため拒否する状況を模擬）
      accepted.push(text);
      return true;
    });

    fs.appendFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: 'queued' }) + '\n',
    );

    // Trigger read — command will be queued then submitted, but TUI rejects (busy)
    // 読み込みを起動する。コマンドはキューに入って送信されるが、TUI は応答中なので拒否する
    await watcher.checkForNewInput();
    // processQueue runs async; give it a tick
    // processQueue は非同期に動くので、少し待つ
    await new Promise((r) => setTimeout(r, 50));
    expect(accepted).toEqual([]);

    busy = false;
    watcher.notifyIdle();

    // processQueue runs async; give it a tick
    // processQueue は非同期に動くので、少し待つ
    await new Promise((r) => setTimeout(r, 50));
    expect(accepted).toEqual(['queued']);
  });

  // 【補足】JSON として壊れた行があっても例外で監視が止まらず、後続の正しい行は処理されること。
  it('skips malformed JSON lines without throwing', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const submitted: string[] = [];
    watcher.setSubmitFn((text) => {
      submitted.push(text);
    });

    fs.appendFileSync(inputFile, 'not-json\n');
    fs.appendFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: 'after-bad-line' }) + '\n',
    );

    await watcher.checkForNewInput();
    expect(submitted).toEqual(['after-bad-line']);
  });

  // 【補足】外部プロセスが 1 行を分割して書き込む途中（改行がまだ無い）で読んでも、
  // その断片を消費（読み済みオフセットを進める）しないこと。改行が来た時点で 1 行として処理される。
  // これが無いと "spl" と "it\"}" が別々に解釈されて両方 JSON エラーで捨てられてしまう。
  it('does not consume a trailing partial submit command before newline', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const submitted: string[] = [];
    watcher.setSubmitFn((text) => {
      submitted.push(text);
    });

    fs.appendFileSync(inputFile, '{"type":"submit","text":"spl');
    await watcher.checkForNewInput();
    expect(submitted).toEqual([]);

    fs.appendFileSync(inputFile, 'it"}\n');
    await watcher.checkForNewInput();

    expect(submitted).toEqual(['split']);
  });

  // 【補足】1 回の読み込みに「完全な行」と「末尾の途中行」が混在する場合、完全な行だけ処理して途中行は次回に回すこと。
  it('consumes complete records but defers a trailing partial in the same poll', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const submitted: string[] = [];
    watcher.setSubmitFn((text) => {
      submitted.push(text);
    });

    fs.appendFileSync(
      inputFile,
      '{"type":"submit","text":"first"}\n{"type":"submit","text":"sec',
    );
    await watcher.checkForNewInput();
    expect(submitted).toEqual(['first']);

    fs.appendFileSync(inputFile, 'ond"}\n');
    await watcher.checkForNewInput();

    expect(submitted).toEqual(['first', 'second']);
  });

  // 【補足】即時処理される confirmation_response でも、改行前の途中行は消費しないこと（submit と同じ規則）。
  it('does not consume a trailing partial confirmation before newline', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const handler = vi.fn();
    watcher.setConfirmationHandler(handler);

    fs.appendFileSync(
      inputFile,
      '{"type":"confirmation_response","request_id":"req-7"',
    );
    await watcher.checkForNewInput();
    expect(handler).not.toHaveBeenCalled();

    fs.appendFileSync(inputFile, ',"allowed":true}\n');
    await watcher.checkForNewInput();

    expect(handler).toHaveBeenCalledWith('req-7', true);
  });

  // 【補足】ファイルが writeFileSync で上書き（切り詰め）された場合も新しい内容を先頭から読むこと。
  // ここでは新しい内容の方が長いため、単純な「サイズが縮んだら切り詰め」判定だけでは検出できないケース。
  it('reads commands written after the input file is truncated', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const submitted: string[] = [];
    watcher.setSubmitFn((text) => {
      submitted.push(text);
    });

    fs.appendFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: 'before-truncate' }) + '\n',
    );
    await watcher.checkForNewInput();
    const consumedSize = fs.statSync(inputFile).size;

    const afterTruncate = 'after-truncate-with-a-longer-command';
    fs.writeFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: afterTruncate }) + '\n',
    );
    expect(fs.statSync(inputFile).size).toBeGreaterThan(consumedSize);
    await watcher.checkForNewInput();

    expect(submitted).toEqual(['before-truncate', afterTruncate]);
  });

  // 【補足】切り詰め後のファイルがサイズも更新時刻（mtime）も前回と同じ、という最も検出しにくいケース。
  // utimesSync で mtime を固定し、サイズ・mtime 以外（実装では内容のハッシュ）で書き換えを見分けられることを確認する。
  it('reads commands after truncation rewrites the file to the same size', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const submitted: string[] = [];
    watcher.setSubmitFn((text) => {
      submitted.push(text);
    });

    const beforeTruncate = 'before-truncate';
    const afterTruncate = 'after--truncate';
    const fixedMtime = new Date('2026-06-20T00:00:00.000Z');
    expect(afterTruncate).toHaveLength(beforeTruncate.length);

    fs.appendFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: beforeTruncate }) + '\n',
    );
    fs.utimesSync(inputFile, fixedMtime, fixedMtime);
    await watcher.checkForNewInput();
    const consumedSize = fs.statSync(inputFile).size;

    fs.writeFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: afterTruncate }) + '\n',
    );
    fs.utimesSync(inputFile, fixedMtime, fixedMtime);
    expect(fs.statSync(inputFile).size).toBe(consumedSize);
    await watcher.checkForNewInput();

    expect(submitted).toEqual([beforeTruncate, afterTruncate]);
  });

  // 【補足】shutdown() 後は新しい行が追記されてもコールバックが呼ばれないこと。
  it('stops watching after shutdown', async () => {
    watcher = new RemoteInputWatcher(inputFile);
    const submitted: string[] = [];
    watcher.setSubmitFn((text) => {
      submitted.push(text);
    });
    watcher.shutdown();

    fs.appendFileSync(
      inputFile,
      JSON.stringify({ type: 'submit', text: 'too-late' }) + '\n',
    );

    // checkForNewInput should be a no-op after shutdown (active=false)
    // shutdown 後（active=false）の checkForNewInput は何もしないはず
    await watcher.checkForNewInput();
    expect(submitted).toEqual([]);
  });
});
