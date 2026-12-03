/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MonitorDebugStore,
  type MonitorDebugInfo,
  type MonitorDebugRecorder,
} from './monitor-debug-store.js';
// 【補足】このファイルの役割: monitor-debug-store.ts（知覚モニターが Realtime API に送った映像・音声・設定と
// モデルの応答を、デバッグ用にディスクへ保存する仕組み）の単体テスト。実際の一時ディレクトリにファイルを書いて検証する。
// 主な観点:
// - 送ったものを正確に（画像はバイト一致、音声は WAV にまとめてオフセット付きで）記録すること
// - API キー等の秘密情報を伏せ字（[redacted]）にし、ファイル/ディレクトリ権限を本人のみ（0600/0700）にすること
// - 最新 10 モニター分だけ残すこと、自分が作ったもの以外（無関係なデータ・シンボリックリンク先）を絶対に消さないこと
// - デバッグ機能の失敗（書き込み失敗・容量超過・ログ出力失敗）で通話本体を止めないこと
// 利用元は realtime-monitor.ts（create/sent/beginTransport/result/close）、生成元は daemon.ts。

// 【補足】テスト共通のモニター情報。映像と音声の両方を使う（映像を含まないモニターは記録対象外のため）。
const INFO: MonitorDebugInfo = {
  taskId: 'monitor-1',
  taskGeneration: 3,
  model: 'test-model',
  modalities: ['vision', 'audio'],
};

// 【補足】JSON ファイルを読んでオブジェクトとして返すヘルパー。
async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

// 【補足】以下 3 つは、モニターが Realtime API に送るイベント（画像追加・音声追加・音声バッファ確定）を
// 記録係（recorder）に渡すヘルパー。実際の送信と同じ形（Base64 文字列）で渡す。
function sendImage(recorder: MonitorDebugRecorder, bytes: Buffer): void {
  recorder.sent({
    type: 'input_image_buffer.append',
    image: bytes.toString('base64'),
    event_id: 'image-event',
  });
}

function sendAudio(recorder: MonitorDebugRecorder, bytes: Buffer): void {
  recorder.sent({
    type: 'input_audio_buffer.append',
    audio: bytes.toString('base64'),
    event_id: 'audio-event',
  });
}

function commit(recorder: MonitorDebugRecorder): void {
  recorder.sent({
    type: 'input_audio_buffer.commit',
    event_id: 'commit-event',
  });
}

describe('MonitorDebugStore', () => {
  // 【補足】各テストで共有する変数。temporary は mkdtemp で作るテスト専用の一時ディレクトリ、root はその中の保存先ルート。
  // stores に作ったストアを全部入れておき、afterEach で書き込みを待ってから（flush）一時ディレクトリごと削除する。
  let temporary: string;
  let root: string;
  let store: MonitorDebugStore;
  let log: ReturnType<typeof vi.fn>;
  let stores: MonitorDebugStore[];

  beforeEach(async () => {
    temporary = await mkdtemp(join(tmpdir(), 'qwen-live-monitor-store-test-'));
    root = join(temporary, 'archives');
    log = vi.fn();
    store = new MonitorDebugStore(log, root);
    stores = [store];
  });

  afterEach(async () => {
    await Promise.all(stores.map((item) => item.flush()));
    vi.restoreAllMocks();
    await rm(temporary, { recursive: true, force: true });
  });

  // 【補足】初期化してモニター 1 件分の記録係を作り、開始（ディレクトリ作成）まで済ませるヘルパー。
  // apiKey を渡すと、その文字列が保存内容から伏せ字にされるかを検証できる。`result!` の ! は「undefined ではない」と
  // コンパイラに断言する非 null アサーション（non-null assertion）。
  async function recorder(apiKey?: string): Promise<MonitorDebugRecorder> {
    expect(await store.initialize()).toBe(true);
    const result = store.create(INFO, apiKey);
    expect(result).toBeDefined();
    await result!.start();
    return result!;
  }

  // 【補足】「このストアが作ったモニターディレクトリ」を手作りするヘルパー。正しい形式の名前と、
  // 形式識別子（format）付きの monitor.json を持つディレクトリだけが、起動時の削除（prune）の対象になる。
  async function ownedDirectory(createdAt: number): Promise<string> {
    const directory = join(root, `monitor-${createdAt}-${randomUUID()}`);
    await mkdir(directory, { mode: 0o700 });
    await writeFile(
      join(directory, 'monitor.json'),
      JSON.stringify({ format: 'qwen-live-monitor-debug-v1', createdAt }),
      { mode: 0o600 },
    );
    return directory;
  }

  // 【補足】initialize()（デバッグ有効化）前は create() が undefined でルートも作られないこと、
  // 音声だけのモニターは記録対象外であることを確認する。デバッグ無効時にディスクを汚さないため。
  it('does not create files before debug initialization or for audio-only monitors', async () => {
    expect(store.create(INFO)).toBeUndefined();
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await store.initialize()).toBe(true);
    expect(store.create({ ...INFO, modalities: ['audio'] })).toBeUndefined();
    await store.flush();
    expect(await readdir(root)).toEqual([]);
  });

  // 【補足】1 回分の評価リクエストの記録内容を細かく検証する中心的なテスト:
  // 1. session.update 等のセッション設定は session 欄に入り、Authorization ヘッダーや apiKey は削除、
  //    本文中のキー文字列は [redacted] に置き換えられる（応答テキスト中のキーも同様）。
  // 2. 音声追加は input.wav の byteOffset（WAV ヘッダーを除く位置）と長さで、画像追加は image-000N.jpg と SHA-256 で記録され、
  //    送信順序が events 配列に保たれる。
  // 3. input.wav は正しい WAV ヘッダー（RIFF / PCM=1 / モノラル / 16kHz / 32000 バイト毎秒 / 16bit）を持ち、本体は送信音声の連結。
  // 4. 非 Windows ではディレクトリ 0700・ファイル 0600（他ユーザーから読めない）。
  // 5. 保存完了がログ（proactive.monitor_request_saved）に記録される。
  it('archives exact sent media, WAV offsets and ordering with private permissions', async () => {
    const key = 'sk-connection-secret';
    const archive = await recorder(key);
    const image = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
    const nextImage = Buffer.from([0xff, 0xd8, 3, 4, 0xff, 0xd9]);
    const audio = Buffer.from([0, 0, 0xff, 0x7f, 0, 0x80]);
    const silence = Buffer.alloc(8);
    archive.beginTransport(4);
    archive.sent({
      type: 'session.update',
      headers: { Authorization: `Bearer ${key}` },
      session: {
        instructions: `Remember the private-user-note; key=${key}`,
        apiKey: key,
      },
    });
    archive.sent({
      type: 'conversation.item.create',
      item: { role: 'user', text: 'Keep actual model context.' },
    });
    sendAudio(archive, audio);
    sendImage(archive, image);
    sendAudio(archive, silence);
    sendImage(archive, nextImage);
    commit(archive);
    archive.sent({ type: 'response.create', event_id: 'response-event' });
    archive.result({
      status: 'completed',
      text: `Reply ${key}`,
      result: 'reply',
    });
    await store.flush();

    const directory = join(archive.directory, 'requests', '000001');
    const request = await readJson(join(directory, 'request.json'));
    expect(request).toMatchObject({
      recordingStatus: 'saved',
      monitor: INFO,
      request: 1,
      transportGeneration: 4,
      audioFormat: {
        encoding: 'pcm16le',
        sampleRate: 16_000,
        channels: 1,
        byteOffsetsExcludeWavHeader: true,
      },
      session: [
        {
          type: 'session.update',
          session: {
            instructions: 'Remember the private-user-note; key=[redacted]',
          },
        },
        {
          type: 'conversation.item.create',
          item: { role: 'user', text: 'Keep actual model context.' },
        },
      ],
      events: [
        {
          type: 'input_audio_buffer.append',
          audio: 'input.wav',
          byteOffset: 0,
          bytes: audio.length,
          eventId: 'audio-event',
        },
        {
          type: 'input_image_buffer.append',
          image: 'image-0001.jpg',
          bytes: image.length,
          eventId: 'image-event',
          sha256: createHash('sha256').update(image).digest('hex'),
        },
        {
          type: 'input_audio_buffer.append',
          audio: 'input.wav',
          byteOffset: audio.length,
          bytes: silence.length,
          eventId: 'audio-event',
        },
        {
          type: 'input_image_buffer.append',
          image: 'image-0002.jpg',
          bytes: nextImage.length,
          eventId: 'image-event',
          sha256: createHash('sha256').update(nextImage).digest('hex'),
        },
        { type: 'input_audio_buffer.commit', event_id: 'commit-event' },
        { type: 'response.create', event_id: 'response-event' },
      ],
    });
    expect(JSON.stringify(request)).not.toContain(key);
    expect(JSON.stringify(request)).not.toContain('Authorization');
    expect(JSON.stringify(request)).not.toContain('apiKey');
    expect(await readFile(join(directory, 'image-0001.jpg'))).toEqual(image);
    expect(await readFile(join(directory, 'image-0002.jpg'))).toEqual(
      nextImage,
    );
    // 【補足】WAV ヘッダーのバイト位置ごとの検証（20: 形式 1=PCM、22: チャンネル数、24: サンプルレート、28: バイトレート、
    // 32: ブロックサイズ、34: ビット深度、40: データ長、44 以降: 音声本体）。
    const wav = await readFile(join(directory, 'input.wav'));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(28)).toBe(32_000);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(audio.length + silence.length);
    expect(wav.subarray(44)).toEqual(Buffer.concat([audio, silence]));
    expect(await readJson(join(directory, 'response.json'))).toEqual({
      status: 'completed',
      text: 'Reply [redacted]',
      result: 'reply',
    });
    // 【補足】`mode & 0o777` でパーミッションのビットだけを取り出して比較する（0o は 8 進数リテラル）。
    if (process.platform !== 'win32') {
      for (const path of [
        root,
        archive.directory,
        join(archive.directory, 'requests'),
        directory,
      ]) {
        expect((await lstat(path)).mode & 0o777).toBe(0o700);
      }
      for (const path of [
        join(archive.directory, 'monitor.json'),
        ...[
          'request.json',
          'response.json',
          'image-0001.jpg',
          'image-0002.jpg',
          'input.wav',
        ].map((file) => join(directory, file)),
      ]) {
        expect((await lstat(path)).mode & 0o777).toBe(0o600);
      }
    }
    expect(log).toHaveBeenCalledWith(
      'proactive.monitor_request_saved',
      expect.objectContaining({
        directory: archive.directory,
        requestDirectory: directory,
        imageFrames: 2,
        audioBytes: audio.length + silence.length,
      }),
    );
  });

  // 【補足】リクエスト（commit 単位）と接続（transport）の区切りを検証する:
  // - input_audio_buffer.clear より前に送ったメディアは記録しない（モデルにも届いていないため）。
  // - 各リクエストにはそのリクエストで送ったメディアだけが入り、前のリクエストのメディアはコピーしない（previousRequest で参照）。
  // - 応答が来ないまま次の commit になったリクエストは status='recycled'（未完了）、接続が切り替わる（beginTransport(2)）と
  //   古い接続で未確定だった画像は新しいリクエストに含めず、previousRequest も付けない。close() 時の未完了は status='closed'。
  it('separates requests and transports without copying old media or cleared inputs', async () => {
    const archive = await recorder();
    archive.beginTransport(1);
    sendImage(archive, Buffer.from('discarded image'));
    sendAudio(archive, Buffer.from('discarded audio'));
    archive.sent({ type: 'input_audio_buffer.clear' });
    sendImage(archive, Buffer.from('first image'));
    commit(archive);
    archive.result({ text: 'wait', status: 'completed' });
    sendImage(archive, Buffer.from('second image'));
    commit(archive);
    sendImage(archive, Buffer.from('uncommitted old transport image'));
    archive.beginTransport(2);
    commit(archive);
    archive.close();
    await store.flush();

    const requests = join(archive.directory, 'requests');
    expect(await readdir(requests)).toEqual(['000001', '000002', '000003']);
    expect(
      await readFile(join(requests, '000001', 'image-0001.jpg'), 'utf8'),
    ).toBe('first image');
    expect(
      await readFile(join(requests, '000002', 'image-0001.jpg'), 'utf8'),
    ).toBe('second image');
    expect(
      await readJson(join(requests, '000002', 'request.json')),
    ).toMatchObject({ previousRequest: '000001', transportGeneration: 1 });
    expect(
      await readJson(join(requests, '000002', 'response.json')),
    ).toMatchObject({ status: 'recycled', incomplete: true });
    const recycled = await readJson(join(requests, '000003', 'request.json'));
    expect(recycled).toMatchObject({
      request: 3,
      transportGeneration: 2,
      session: [],
      events: [{ type: 'input_audio_buffer.commit' }],
    });
    expect(recycled).not.toHaveProperty('previousRequest');
    expect(await readdir(join(requests, '000003'))).toEqual([
      'input.wav',
      'request.json',
      'response.json',
    ]);
    expect(
      await readJson(join(requests, '000003', 'response.json')),
    ).toMatchObject({ status: 'closed', incomplete: true });
  });

  // 【補足】巨大な応答テキスト（131,073 文字）は 131,072 文字に切り詰め、textTruncated=true を明示すること。
  // また close() 後に届いたメディアや commit は無視される（リクエストは 1 件のまま）。
  it('explicitly truncates large response text and ignores media after closing', async () => {
    const archive = await recorder();
    commit(archive);
    archive.result({ text: 'x'.repeat(131_073), status: 'completed' });
    archive.close();
    sendImage(archive, Buffer.from('closed'));
    commit(archive);
    await store.flush();
    const requests = join(archive.directory, 'requests');
    expect(await readdir(requests)).toEqual(['000001']);
    expect(await readJson(join(requests, '000001', 'response.json'))).toEqual({
      text: 'x'.repeat(131_072),
      textTruncated: true,
      status: 'completed',
    });
  });

  // 【補足】最新 10 モニター分だけを残すこと: 11 件目を作ると最古のディレクトリが消え、消された（evicted）モニターに
  // 後からメディアが届いてもディレクトリを作り直さず、ログに reason='evicted' でスキップを記録する。
  // 残っている最新モニターは正常に記録を続けられる。ディスク使用量を際限なく増やさないための上限。
  it('retains the latest ten created monitors and does not recreate an evicted active archive', async () => {
    const first = await recorder();
    sendImage(first, Buffer.from('pending old image'));
    commit(first);
    const latest: MonitorDebugRecorder[] = [];
    for (let index = 0; index < 10; index += 1) {
      latest.push(store.create({ ...INFO, taskId: `monitor-${index + 2}` })!);
    }
    await store.flush();
    expect((await readdir(root)).sort()).toEqual(
      latest.map((item) => basename(item.directory)).sort(),
    );
    sendImage(first, Buffer.from('later old image'));
    commit(first);
    first.result({ text: 'late response' });
    await store.flush();
    await expect(lstat(first.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(log).toHaveBeenCalledWith(
      'proactive.monitor_request_skipped',
      expect.objectContaining({
        directory: first.directory,
        reason: 'evicted',
        retained: false,
      }),
    );
    sendImage(latest[9]!, Buffer.from('new retained image'));
    commit(latest[9]!);
    await store.flush();
    expect(
      await readFile(
        join(latest[9]!.directory, 'requests', '000001', 'image-0001.jpg'),
        'utf8',
      ),
    ).toBe('new retained image');
  });

  // 【補足】起動時の掃除（prune）の安全性を検証する:
  // - 自分の形式のモニターディレクトリが 11 件あれば、作成時刻（monitor.json の createdAt）が最も古い 1 件を削除する。
  //   utimes で更新日時を新しくしても消されることから、ファイルの更新日時ではなく記録された作成時刻で判断していると分かる。
  // - 無関係なディレクトリ、monitor.json のないもの、形式が違うもの、monitor.json がシンボリックリンクのものは残す。
  // - ルート外を指すシンボリックリンクはたどらず、その先のファイルは消さない。
  // 誤ってユーザーのデータを消すと取り返しがつかないため、「確実に自分が作ったもの」だけを消す方針。
  it('prunes owned monitors by creation time at startup, preserving unrelated and symlink data', async () => {
    await mkdir(root, { mode: 0o700 });
    const owned: string[] = [];
    for (let time = 1; time <= 11; time += 1)
      owned.push(await ownedDirectory(time));
    await utimes(owned[0]!, new Date(), new Date());
    const unrelated = join(root, 'personal-notes');
    await mkdir(unrelated, { mode: 0o700 });
    await writeFile(join(unrelated, 'keep.txt'), 'keep');
    const unmarked = join(root, `monitor-0-${randomUUID()}`);
    await mkdir(unmarked, { mode: 0o700 });
    const wrongMarker = join(root, `monitor-0-${randomUUID()}`);
    await mkdir(wrongMarker, { mode: 0o700 });
    await writeFile(
      join(wrongMarker, 'monitor.json'),
      JSON.stringify({ format: 'different-owner', createdAt: 0 }),
    );
    const outside = join(temporary, 'outside');
    await mkdir(outside, { mode: 0o700 });
    await writeFile(join(outside, 'keep.txt'), 'outside');
    await symlink(outside, join(root, `monitor-0-${randomUUID()}`));
    const markerLink = join(root, `monitor-0-${randomUUID()}`);
    await mkdir(markerLink, { mode: 0o700 });
    await symlink(
      join(owned[0]!, 'monitor.json'),
      join(markerLink, 'monitor.json'),
    );
    expect(await store.initialize()).toBe(true);
    await expect(lstat(owned[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const directory of [
      ...owned.slice(1),
      unrelated,
      unmarked,
      wrongMarker,
      markerLink,
    ])
      expect((await lstat(directory)).isDirectory()).toBe(true);
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('outside');
    expect(await readFile(join(unrelated, 'keep.txt'), 'utf8')).toBe('keep');
    expect(log).toHaveBeenCalledWith('proactive.monitor_debug_pruned', {
      directory: owned[0],
    });
  });

  // 【補足】保存先ルートが他ユーザーからも読める権限（0755）の場合や、シンボリックリンクの場合は初期化を拒否し（false）、
  // 中身にも手を触れないこと。共有ディレクトリに機微なデバッグ記録を書いたり、リンクで別の場所へ誘導されたりするのを防ぐ。
  it('rejects shared or symlink archive roots without touching their contents', async () => {
    await mkdir(root, { mode: 0o700 });
    await writeFile(join(root, 'keep.txt'), 'keep');
    if (process.platform !== 'win32') {
      await chmod(root, 0o755);
      expect(await store.initialize()).toBe(false);
      expect(store.create(INFO)).toBeUndefined();
    }
    const linked = new MonitorDebugStore(
      log,
      join(temporary, 'linked-archives'),
    );
    stores.push(linked);
    await symlink(root, linked.root);
    expect(await linked.initialize()).toBe(false);
    expect(await readFile(join(root, 'keep.txt'), 'utf8')).toBe('keep');
  });

  // 【補足】同じルートを使う別のストア（別プロセス等）が上限超過でこちらの稼働中ディレクトリを削除した場合でも、
  // こちらはディレクトリを作り直さず、失敗（incomplete）としてログに残すだけで、例外も投げないこと。
  it('does not recreate an active directory pruned by another store', async () => {
    const archive = await recorder();
    const otherStore = new MonitorDebugStore(log, root);
    stores.push(otherStore);
    expect(await otherStore.initialize()).toBe(true);
    for (let index = 0; index < 10; index += 1)
      otherStore.create({ ...INFO, taskId: `other-${index}` });
    await otherStore.flush();
    await expect(lstat(archive.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    sendImage(archive, Buffer.from('old active monitor'));
    commit(archive);
    await expect(store.flush()).resolves.toBeUndefined();
    await expect(lstat(archive.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await readdir(root)).length).toBe(10);
    expect(log).toHaveBeenCalledWith(
      'proactive.monitor_debug_failed',
      expect.objectContaining({
        directory: archive.directory,
        incomplete: true,
      }),
    );
  });

  // 【補足】書き込み失敗（リクエスト用ディレクトリの位置に同名ファイルを置いて妨害）は致命的エラーにせず、
  // reason='write_failed' としてログに残し、既存ファイルは上書きしないこと。以後このモニターの記録は止まる（リクエストは増えない）。
  it('makes write failures nonfatal and logs explicitly incomplete recording', async () => {
    const archive = await recorder();
    const blocked = join(archive.directory, 'requests', '000001');
    await writeFile(blocked, 'existing-file');
    expect(() => {
      sendImage(archive, Buffer.from('image'));
      commit(archive);
    }).not.toThrow();
    await expect(store.flush()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      'proactive.monitor_debug_failed',
      expect.objectContaining({
        directory: archive.directory,
        reason: 'write_failed',
        incomplete: true,
      }),
    );
    expect(await readFile(blocked, 'utf8')).toBe('existing-file');
    commit(archive);
    await store.flush();
    expect(await readdir(join(archive.directory, 'requests'))).toEqual([
      '000001',
    ]);
  });

  // 【補足】完了済みの応答は、後から届いた無関係なエラー結果で上書きされないこと。
  // また循環参照を含んでいて JSON 化できない結果を渡しても例外を投げず、失敗をログに記録するだけであること。
  it('preserves a completed response and makes serialization failures nonfatal', async () => {
    const archive = await recorder();
    commit(archive);
    archive.result({ status: 'completed', text: 'first response' });
    archive.result({
      status: 'error',
      text: 'unrelated later transport error',
    });
    await store.flush();
    expect(
      await readJson(
        join(archive.directory, 'requests', '000001', 'response.json'),
      ),
    ).toEqual({ status: 'completed', text: 'first response' });
    commit(archive);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => archive.result(circular)).not.toThrow();
    await expect(store.flush()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      'proactive.monitor_debug_failed',
      expect.objectContaining({
        directory: archive.directory,
        incomplete: true,
      }),
    );
  });

  // 【補足】未書き込み（pending）または書き込み待ちキュー（queued）のメディア量が上限（32 MiB）を超えると、
  // モデル側の処理に例外を投げることなく記録を諦め、reason='pending_byte_limit' をログに残すこと。
  // 2 MiB の画像 16 枚で 32 MiB に達し、17 枚目で上限超過になる。メモリを使い果たさないための安全弁。
  it.each(['pending', 'queued'])(
    'bounds %s media without throwing into the model',
    async (boundary) => {
      const archive = await recorder();
      const image = Buffer.alloc(2 * 1024 * 1024).toString('base64');
      for (let index = 0; index < 16; index += 1)
        archive.sent({ type: 'input_image_buffer.append', image });
      if (boundary === 'queued') commit(archive);
      expect(() =>
        archive.sent({ type: 'input_image_buffer.append', image }),
      ).not.toThrow();
      commit(archive);
      await expect(store.flush()).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith(
        'proactive.monitor_debug_failed',
        expect.objectContaining({
          directory: archive.directory,
          reason: 'pending_byte_limit',
          incomplete: true,
        }),
      );
      expect(await readdir(join(archive.directory, 'requests'))).toEqual([]);
    },
  );

  // 【補足】ログ出力先そのものが例外を投げる状況でも、初期化・記録・後始末が止まらず、記録は保存されること。
  it('does not let a failing log sink break initialization, recording or cleanup', async () => {
    log.mockImplementation(() => {
      throw new Error('log sink unavailable');
    });
    const archive = await recorder();
    commit(archive);
    archive.close();
    await expect(store.flush()).resolves.toBeUndefined();
    expect(
      await readJson(
        join(archive.directory, 'requests', '000001', 'request.json'),
      ),
    ).toMatchObject({ recordingStatus: 'saved' });
  });
});
