/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';

// 【補足】このファイルの役割: ./error-handlers.ts の installJsonBodyParser()（qwen serve の共通 JSON
// ボディパーサー。内部は express.json()）が、gzip 圧縮ボディの「後ろに余計なデータが付いた」
// 悪意あるリクエストを受けてもプロセスごと落ちない（DoS にならない）ことを確認するセキュリティ回帰テスト。
// 【補足】なぜ子プロセスで動かすか: 圧縮解凍まわりで未捕捉例外が発生してプロセスが終了するかどうかを
// 観測したいため。同じプロセスで動かすと、クラッシュが vitest のワーカー自体を巻き込んでしまう。
// 子プロセスは `node --import tsx --eval` で TypeScript ソースを直接読み込み、ポート 0（OS が空きポートを割当）
// で待ち受け、実際のポート番号を stdout に出力する。

// 【補足】テスト手順:
//   1. 子プロセスを起動し、stdout に出たポート番号を待つ（先に終了したら/10 秒経ったら失敗）。
//   2. /health が 200 を返すことを確認（起動確認）。
//   3. 「gzip した {"safe":true}」＋「0x00 1 バイト」＋「100KB の 'X'」という、gzip ストリームの後ろに
//      ゴミが続くボディを Content-Encoding: gzip で /echo に POST する（fetch ではなく http.request を
//      使うのは Content-Encoding / Content-Length を生のまま送るため【推測】）。
//   4. 先頭の正しい gzip 部分だけが解凍され 200 で {safe:true} が返ることを確認。
//   5. 200ms 待ってもプロセスが生きていること（exitCode が null）、その後も /health と通常の /echo が
//      正常に動くことを確認する。
//   6. finally で SIGTERM → 3 秒待っても終わらなければ SIGKILL で後始末（ゾンビプロセスを残さない）。
it('keeps the JSON parser alive after trailing compressed data', async () => {
  const parserUrl = new URL('./error-handlers.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `import express from 'express';
       import { installJsonBodyParser } from ${JSON.stringify(parserUrl)};
       const app = express();
       installJsonBodyParser(app);
       app.get('/health', (_req, res) => res.sendStatus(200));
       app.post('/echo', (req, res) => res.json(req.body));
       const server = app.listen(0, '127.0.0.1', () => {
         console.log(server.address().port);
       });`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (data) => (stderr += data));
  const exited = once(child, 'exit');
  try {
    // 【補足】Promise.race で「ポート番号の出力」「子プロセスの早期終了」「10 秒タイムアウト」の
    // 最初に決着したものを採用する。`{ ref: false }` はこのタイマーがイベントループを生かし続けないための指定。
    const ready = await Promise.race([
      once(child.stdout, 'data').then(([data]) => String(data).trim()),
      exited.then(() => {
        throw new Error(`Parser process exited before listening: ${stderr}`);
      }),
      setTimeout(10_000, undefined, { ref: false }).then(() => {
        throw new Error(`Parser startup timed out: ${stderr}`);
      }),
    ]);
    const origin = `http://127.0.0.1:${Number(ready)}`;
    expect((await fetch(`${origin}/health`)).status).toBe(200);
    const body = Buffer.concat([
      gzipSync(Buffer.from('{"safe":true}')),
      Buffer.from([0]),
      Buffer.alloc(100 * 1024, 0x58),
    ]);
    const malformed = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          `${origin}/echo`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Encoding': 'gzip',
              'Content-Length': body.length,
            },
          },
          (res) => {
            let responseBody = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => (responseBody += chunk));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body: responseBody }),
            );
            res.on('error', reject);
          },
        );
        req.setTimeout(3_000, () =>
          req.destroy(new Error('Compressed request timed out')),
        );
        req.on('error', reject);
        req.end(body);
      },
    );
    expect(malformed.status).toBe(200);
    expect(JSON.parse(malformed.body)).toEqual({ safe: true });
    await setTimeout(200);
    expect(child.exitCode).toBeNull();
    expect((await fetch(`${origin}/health`)).status).toBe(200);
    const healthy = await fetch(`${origin}/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"safe":true}',
    });
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ safe: true });
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([exited, setTimeout(3_000, undefined, { ref: false })]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}, 15_000);
