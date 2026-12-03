/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reply, userText } from './helpers/fake-model.js';
import { frames, runQwen } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: プロンプトの渡し方（-p / --prompt / 位置引数 / パイプした stdin /
// stream-json 形式の stdin）が旧 CLI（0.28）と同じく動くかを確認する E2E 互換テスト。さらに、
// テスト実行が本物の HOME を汚さず外部へ通信しないこと（サンドボックスの健全性）も確認する。
// runQwen()（helpers/run-qwen.ts）が隔離環境で CLI を起動し、偽モデルへのリクエスト内容を記録する。

describe('prompt input', () => {
  // 【補足】-p で渡した文字列がユーザーメッセージとしてモデルに届き、応答が stdout に出る。
  it('[H-ARG-prompt] -p "…" runs one turn', async () => {
    const r = await runQwen({ args: ['-p', 'say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(userText(r.model.requests[0]!)).toContain('say hi');
  });

  it('[H-ARG-prompt] --prompt "…" runs one turn', async () => {
    const r = await runQwen({
      args: ['--prompt', 'say hi'],
      model: [reply('hi')],
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
  });

  // 【補足】フラグなしの位置引数もプロンプトとして扱われる。
  it('[H-IN-positional] a positional prompt runs one turn', async () => {
    const r = await runQwen({ args: ['say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
  });

  // 【補足】パイプで渡した stdin と -p のプロンプトは結合されて 1 つのユーザーメッセージになる（例: cat file | qwen -p '要約して'）。
  it('[H-IN-stdin] piped stdin is joined with the -p prompt', async () => {
    const r = await runQwen({
      args: ['-p', 'summarize this'],
      stdin: 'PIPED-CONTENT',
      model: [reply('ok')],
    });
    expect(r.exitCode).toBe(0);
    const text = userText(r.model.requests[0]!);
    expect(text).toContain('PIPED-CONTENT');
    expect(text).toContain('summarize this');
  });

  // 【補足】引数なしで stdin だけを渡した場合は、stdin の内容がそのままプロンプトになる。
  it('[H-IN-stdin] piped stdin alone is the prompt', async () => {
    const r = await runQwen({
      args: [],
      stdin: 'PIPED-ONLY',
      model: [reply('ok')],
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('ok\n');
    expect(userText(r.model.requests[0]!)).toContain('PIPED-ONLY');
  });

  // 【補足】--input-format stream-json では stdin の 1 行ごとが 1 つのユーザーメッセージ（content は文字列でも
  // [{type:'text', ...}] の配列でもよい）で、行ごとに 1 ターンずつ処理し、それぞれの result フレームを出す。
  it('[H-IN-sj-user] stream-json input handles each user line', async () => {
    const line = (content: unknown) =>
      JSON.stringify({ type: 'user', message: { role: 'user', content } });
    const r = await runQwen({
      args: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
      stdin: `${line('FIRST')}\n${line([{ type: 'text', text: 'SECOND' }])}\n`,
      model: [reply('one'), reply('two')],
    });
    expect(r.exitCode).toBe(0);
    expect(r.model.requests).toHaveLength(2);
    expect(userText(r.model.requests[0]!)).toContain('FIRST');
    expect(userText(r.model.requests[1]!)).toContain('SECOND');
    const results = frames(r.stdout).filter((f) => f['type'] === 'result');
    expect(results.map((f) => f['result'])).toEqual(['one', 'two']);
  });
});

describe('sandbox', () => {
  // The CLI writes the global git ignore file and logs under the config
  // home, so a leak out of the sandbox would show up in these paths.
  // CLI はグローバルな git ignore ファイルやログを設定ホーム配下に書くので、サンドボックスから
  // 漏れていればこれらのパスに変化が現れる。
  // 【補足】fingerprint() は監視対象パスの更新時刻・サイズ・ディレクトリ内容を記録する（無ければ missing）。
  const watched = [
    path.join(os.homedir(), '.qwen'),
    path.join(os.homedir(), '.config', 'git', 'ignore'),
  ];
  const fingerprint = () =>
    watched.map((p) => {
      try {
        const stat = fs.statSync(p);
        const entries = stat.isDirectory() ? fs.readdirSync(p).sort() : [];
        return { p, mtime: stat.mtimeMs, size: stat.size, entries };
      } catch {
        return { p, missing: true };
      }
    });

  // 【補足】実行前後で本物の HOME の指紋が変わらないこと、ブラックホールプロキシへの外部通信（egress）が 0、
  // 偽モデルへの想定外リクエストが 0 であることを確認する。他の全 E2E テストの前提となる隔離の検証。
  it('a run leaves the real HOME untouched and makes no outside calls', async () => {
    const before = fingerprint();
    const r = await runQwen({ args: ['-p', 'say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(fingerprint()).toEqual(before);
    expect(r.egress).toBe(0);
    expect(r.model.unexpected).toBe(0);
  });
});
