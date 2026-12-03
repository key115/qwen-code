/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: installManagedLocalRuntime（managed-local-download.ts）の単体テスト。
// この関数は `qwen serve` のマネージドローカルモードで使う Java 製サーバー（server.jar）を、
// 初回利用時に配布元（Alibaba Cloud OSS → 失敗時は GitHub Releases）からダウンロードし、
// SHA-256 チェックサムで検証してからキャッシュディレクトリへインストールする。
// テストでは global の fetch を vi.stubGlobal でモックに差し替え、実ネットワークには出ない。
// 主な観点: 正しい URL 順、チェックサム検証、ミラーへのフォールバック、同時実行の直列化、
// 失敗時に中途半端なファイルを残さない（部分的な公開をしない）こと、タイムアウト、バージョン文字列の安全性。
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installManagedLocalRuntime } from './managed-local-download.js';

// 【補足】進捗メッセージの stderr 出力を無効化するモック（テスト出力を汚さないため）。
vi.mock('../utils/stdioHelpers.js', () => ({ writeStderrLine: vi.fn() }));

describe('Managed server first-use download', () => {
  // 【補足】テスト用のフィクスチャ。jar は ZIP のマジックナンバー（504b0304 = "PK\x03\x04"）で始まる偽の JAR。
  // 本体は JAR らしさ（ZIP 署名）も検査するので、先頭バイトを本物と同じにしている。
  // response() は URL が .sha256 で終わればチェックサムファイル（"<ハッシュ>  <ファイル名>" 形式）、それ以外は JAR 本体を返す。
  const version = '0.25.4-preview.1';
  const target = 'darwin-arm64';
  const name = `qwen-managed-agent-server-${version}.jar`;
  const jar = Buffer.concat([
    Buffer.from('504b0304', 'hex'),
    Buffer.from('server fixture'),
  ]);
  const digest = createHash('sha256').update(jar).digest('hex');
  let root: string;
  let directory: string;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  const response = (url: string) =>
    url.endsWith('.sha256')
      ? new Response(`${digest}  ${name}\n`)
      : new Response(jar);

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'managed-download-'));
    directory = path.join(root, version, target);
    fetchMock = vi.fn<typeof fetch>(async (url) => response(String(url)));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const install = () => installManagedLocalRuntime(version, target, directory);

  // 【補足】検証内容: チェックサム → JAR の順に OSS から 1 回ずつ取得し、server.jar と manifest.json だけを
  // 0o700 ディレクトリ / 0o600 ファイルで配置すること。2 回目の install はネットワークを使わない（キャッシュ再利用）。
  // fetch をオフライン（常に失敗）にしても 2 回目が成功し、呼び出し回数が増えないことで再利用を確認している。
  it('downloads the exact CLI version once, checks it, and installs a system-Java payload', async () => {
    await install();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v${version}/${name}.sha256`,
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v${version}/${name}`,
    ]);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
    expect(
      JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')),
    ).toEqual({
      schemaVersion: 1,
      cliVersion: version,
      target,
      javaMajor: 21,
      javaSource: 'system',
      serverSha256: digest,
    });
    expect((await readdir(directory)).sort()).toEqual([
      'manifest.json',
      'server.jar',
    ]);
    if (process.platform !== 'win32') {
      expect((await lstat(directory)).mode & 0o777).toBe(0o700);
      expect(
        (await lstat(path.join(directory, 'server.jar'))).mode & 0o777,
      ).toBe(0o600);
    }
    fetchMock.mockRejectedValue(new Error('offline'));
    await install();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】検証内容: OSS が 404 のときは同じバージョンを GitHub Releases から取得する（別バージョンには逃げない）。
  it('falls back to the same version on GitHub when the OSS release is unavailable', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('aliyuncs.com')
        ? new Response('', { status: 404 })
        : response(String(url)),
    );
    await install();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v${version}/${name}.sha256`,
      `https://github.com/QwenLM/qwen-code/releases/download/v${version}/${name}.sha256`,
      `https://github.com/QwenLM/qwen-code/releases/download/v${version}/${name}`,
    ]);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
  });

  // 【補足】検証内容: OSS の JAR が壊れていてチェックサムが合わない場合、それを捨てて GitHub から取り直す。
  // 合計 4 回の fetch（OSS のチェックサムと JAR、GitHub のチェックサムと JAR）になり、作業用ディレクトリは残らない。
  it('discards a corrupt mirror download before installing a verified fallback', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('aliyuncs.com') && !String(url).endsWith('.sha256')
        ? new Response('corrupt')
        : response(String(url)),
    );
    await install();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
    expect(await readdir(path.dirname(directory))).toEqual([target]);
  });

  // 【補足】検証内容: 同時に 2 回 install しても、ロックで直列化され、ダウンロードは 1 回分（2 リクエスト）だけ。
  it('serializes simultaneous installations and reuses the winner without downloading again', async () => {
    await Promise.all([install(), install()]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
  }, 10_000);

  // 【補足】検証内容: 以前に放置された作業用（staging）ディレクトリを掃除し、ネットワーク失敗時はエラー
  // （CLI バージョンとターゲットを含むメッセージ）で終わって何も残さず、その後の再試行は成功すること。
  it('cleans abandoned staging directories and safely retries a failed installation', async () => {
    await mkdir(
      path.join(path.dirname(directory), `.${target}-download-abandoned`),
      { recursive: true },
    );
    fetchMock.mockRejectedValue(new Error('connection interrupted'));
    await expect(install()).rejects.toThrow(`CLI ${version}, ${target}`);
    expect(await readdir(path.dirname(directory))).toEqual([]);
    fetchMock.mockImplementation(async (url) => response(String(url)));
    await install();
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
  });

  // 【補足】検証内容: 既にインストール先に server.jar があれば（壊れていても）置き換えない。
  // 【推測】既存ファイルの検証や修復は呼び出し側（managed-local-runtime.ts）の責務として分けているため。
  it('does not replace an existing payload even if it is incomplete', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'server.jar'),
      'existing damaged payload',
    );
    await install();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(path.join(directory, 'server.jar'), 'utf8')).toBe(
      'existing damaged payload',
    );
  });

  // 【補足】検証内容（it.each で 6 パターン）: チェックサム不一致 / ファイル名違い / チェックサムファイルが大きすぎる /
  // JAR でない内容 / JAR が大きすぎる（256 MiB 超）/ 受信ストリームの途中失敗。
  // いずれも 'Could not install Managed runtime' で失敗し、部分的なランタイムを一切公開しない（ディレクトリが空）。
  it.each([
    'mismatch',
    'wrong-name',
    'oversized-checksum',
    'wrong-jar',
    'oversized-jar',
    'broken-stream',
  ])('refuses %s without publishing any partial runtime', async (failure) => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('.sha256')) {
        if (failure === 'mismatch')
          return new Response(`${'0'.repeat(64)}  ${name}\n`);
        if (failure === 'wrong-name')
          return new Response(`${digest}  another.jar\n`);
        if (failure === 'oversized-checksum')
          return new Response('x'.repeat(1025));
        if (failure === 'wrong-jar')
          return new Response(
            `${createHash('sha256').update('not a jar').digest('hex')}  ${name}\n`,
          );
        return response(String(url));
      }
      if (failure === 'wrong-jar') return new Response('not a jar');
      if (failure === 'oversized-jar')
        return new Response(jar, {
          headers: { 'content-length': String(256 * 1024 * 1024 + 1) },
        });
      if (failure === 'broken-stream')
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('truncated body'));
            },
          }),
        );
      return new Response(jar);
    });
    await expect(install()).rejects.toThrow(
      'Could not install Managed runtime',
    );
    expect(await readdir(path.dirname(directory))).toEqual([]);
  });

  // 【補足】検証内容: 各ミラーへの取得は AbortSignal.timeout(300_000)（5 分）で上限付きになり、
  // User-Agent ヘッダーに CLI バージョンが入ること。両方タイムアウトしたら失敗し、作業用ファイルを掃除する。
  it('bounds both mirror attempts and cleans up when the download times out', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockImplementation(async (_url, options) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.headers).toEqual({
        'User-Agent': `qwen-code/${version}`,
      });
      throw new DOMException('fixture timeout', 'TimeoutError');
    });
    await expect(install()).rejects.toThrow('fixture timeout');
    expect(timeout.mock.calls).toEqual([[300_000], [300_000]]);
    expect(await readdir(path.dirname(directory))).toEqual([]);
  });

  // 【補足】検証内容: '../escape'（パストラバーサル）や 'latest'・'v' 付き・'/' を含む文字列など、
  // 厳密なバージョン形式でない値は、ファイル操作やネットワーク通信の前に拒否する。
  it.each(['../escape', 'latest', 'v0.25.3', '0.25.3/escape'])(
    'refuses unsafe or unversioned release %s before filesystem or network changes',
    async (invalid) => {
      await expect(
        installManagedLocalRuntime(invalid, target, directory),
      ).rejects.toThrow('release version');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual([]);
    },
  );
});
