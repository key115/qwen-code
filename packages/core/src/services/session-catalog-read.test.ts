/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionService.listSessions({ forCatalog: true }) の
// 「カタログ用の制限付きトランスクリプト読み取り（bounded reader）」を検証するテスト。
// デーモンのセッション一覧（packages/cli/src/serve/server/session-list.ts）はこのモードで
// 多数の <sessionId>.jsonl を走査するため、各ファイルを「1 回だけ open し、先頭と末尾の
// 限られた範囲だけ読む」ことで高速化している。テストでは次を確認する:
//   1. 通常モード（forCatalog なし）と同じ結果を返しつつ、open が 1 回で済むこと
//   2. 高速経路で扱えない形（長い先頭レコード・壊れた行・managed ヘッダー等）は
//      旧リーダー（legacy reader）にフォールバックし、catalogReadFallbacks が数えられること
//   3. 読込途中のファイル追記・キャンセル（AbortSignal）・シンボリックリンクに安全に対処すること
// fs をスパイ（vi.spyOn）して「どの API が何回呼ばれたか」を数えるのが主な手法。
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from './sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

// 【補足】テストで使う固定のセッション ID（UUID 形式でないとセッションとして認識されないため）。
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('SessionService catalog transcript reads', () => {
  let root: string;
  let transcript: string;
  let service: SessionService;

  // 【補足】一時ディレクトリをプロジェクトルートとして SessionService を作り、
  // そのセッションのトランスクリプト（JSONL）パスと親ディレクトリを用意する。
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'qwen-session-catalog-read-'));
    service = new SessionService(root, {
      runtimeBaseDir: path.join(root, '.qwen'),
    });
    transcript = service.getSessionTranscriptPath(SESSION_ID);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
  });

  // 【補足】vi.restoreAllMocks() で各テストの spyOn を元の実装に戻す（Mockito の reset に相当）。
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { force: true, recursive: true });
  });

  // 【補足】トランスクリプト 1 行分（JSONL の 1 レコード）を作るヘルパー。
  // 共通フィールドを埋め、fields で上書き・追加する（`...fields` はスプレッド構文でのマージ）。
  function line(type: string, fields: Record<string, unknown> = {}): string {
    return JSON.stringify({
      type,
      uuid: 'message',
      parentUuid: null,
      cwd: root,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      ...fields,
    });
  }

  // 【補足】タイトル記録（system/custom_title）を作る。source は 'auto' / 'manual' などタイトルの出所。
  function title(value: string, source?: string): string {
    return line('system', {
      subtype: 'custom_title',
      systemPayload: { customTitle: value, titleSource: source },
    });
  }

  // 【補足】セッションの作成元（session_source。例: 'channel' 経由で作られたセッション）を表す記録を作る。
  function source(value: string): string {
    return line('system', {
      subtype: 'session_source',
      systemPayload: { sourceType: value, sourceId: 'source-id' },
    });
  }

  // 【補足】ユーザーの最初の発話を作る。一覧に表示される「最初のプロンプト」の元になる。
  function prompt(text = '初次提问'): string {
    return line('user', { message: { role: 'user', parts: [{ text }] } });
  }

  // 【補足】高速経路が使われたことを確認する共通アサーション:
  //   1. まず通常モードで一覧を取り、比較の基準（baseline）とする
  //   2. fs.promises.open / fs.createReadStream / fs.openSync をスパイする
  //   3. forCatalog モードで一覧を取り、結果が baseline と同一かつフォールバック 0 件であること
  //   4. 対象トランスクリプトの open がちょうど 1 回で、ストリーム読みや同期 open が無いこと
  // 戻り値は先頭のセッション項目で、各テストが内容（タイトル等）を個別に検証する。
  async function expectSingleOpen() {
    const baseline = await service.listSessions();
    const open = vi.spyOn(fs.promises, 'open');
    const stream = vi.spyOn(fs, 'createReadStream');
    const openSync = vi.spyOn(fs, 'openSync');
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({ ...baseline, catalogReadFallbacks: 0 });
    expect(
      open.mock.calls.filter(([file]) => file === transcript),
    ).toHaveLength(1);
    expect(
      stream.mock.calls.filter(([file]) => file === transcript),
    ).toHaveLength(0);
    expect(
      openSync.mock.calls.filter(([file]) => file === transcript),
    ).toHaveLength(0);
    return actual.items[0];
  }

  // 【補足】CRLF 改行の短いファイルでも 1 回の open で読み切れること。
  // 作成元（sourceType）は「最初に現れたもの（先頭側）」、タイトルは「後勝ち」で、
  // 手動タイトル（source なし）が自動タイトルより後にあればそれが採用されることを確認する。
  it('reads short CRLF transcripts once and preserves head source and winning title', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt(),
        source('channel'),
        title('自动', 'auto'),
        source('default'),
        title('手动'),
      ].join('\r\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      prompt: '初次提问',
      sourceType: 'channel',
      sourceId: 'source-id',
      customTitle: '手动',
      titleSource: undefined,
    });
  });

  // 【補足】古い形式で type が空の作成元記録が先頭にある場合、末尾側も調べて
  // 有効な作成元（'channel'）を拾うことを確認する。
  it('checks the tail when a legacy source record has an empty type', async () => {
    fs.writeFileSync(
      transcript,
      [prompt(), source(''), source('channel')].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      sourceType: 'channel',
      sourceId: 'source-id',
    });
  });

  // 【補足】長いファイル（先頭読み範囲と末尾 64KB 窓の間に巨大な中間レコードがある）でも、
  // 1 つのファイルハンドルで「先頭のタイトル」と「末尾窓の境界ちょうどに置いた作成元」を読めること。
  // padding は末尾部分がちょうど 64KB になるよう計算しており、境界の取りこぼしを検出する。
  // 後半では excludeSourceTypes: ['channel'] で作成元によるフィルタが効くことも確認する。
  it('reads one long transcript handle with head title and boundary-aligned tail source', async () => {
    const tailSource = `${source('channel')}\n`;
    const emptyTail = `${line('assistant', { padding: '' })}\n`;
    const padding = 'x'.repeat(
      64 * 1024 - Buffer.byteLength(tailSource + emptyTail),
    );
    const tail = tailSource + line('assistant', { padding }) + '\n';
    const prefix = [
      prompt(),
      title('旧标题', 'manual'),
      ...Array(8).fill(line('assistant')),
    ];
    const middle = line('assistant', { padding: 'x'.repeat(130 * 1024) });
    fs.writeFileSync(transcript, [...prefix, middle, tail].join('\n'));
    expect(await expectSingleOpen()).toMatchObject({
      customTitle: '旧标题',
      titleSource: 'manual',
      sourceType: 'channel',
    });
    expect(
      (
        await service.listSessions({
          forCatalog: true,
          excludeSourceTypes: ['channel'],
        })
      ).items,
    ).toEqual([]);
  });

  // 【補足】トランスクリプトにタイトル記録が無くても、タイトルのサイドカーファイル
  // （session-title-sidecar）に保存済みのタイトルが一覧に反映されることを確認する。
  it('retains the title sidecar when the transcript only has later records', async () => {
    fs.writeFileSync(transcript, line('assistant'));
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(path.dirname(transcript), SESSION_ID),
      '此前的标题',
      'manual',
    );
    expect(await expectSingleOpen()).toMatchObject({
      customTitle: '此前的标题',
      titleSource: 'manual',
    });
  });

  // 【補足】高速経路では扱えず旧リーダーへフォールバックすべき 3 パターン:
  //   - 先頭レコードが長すぎて先頭読み範囲に収まらない
  //   - 改行が欠けて 2 レコードが 1 行に連結された壊れた行
  //   - managed セッションのヘッダー記録で始まるファイル
  // フォールバックでも結果は通常モードと同一で、catalogReadFallbacks が 1 になること、
  // さらに fs.createReadStream(パス) や openSync ではなく、検証済みのファイルハンドル経由で
  // ストリームを 1 回だけ作ること（パスで開き直すと途中でファイルが差し替えられる恐れがある）を確認する。
  it.each([
    [
      'a long first record',
      () =>
        [
          prompt('字'.repeat(30_000)),
          ...Array(10).fill(line('assistant')),
          source('channel'),
          title('long'),
        ].join('\n'),
    ],
    ['malformed joined lines', () => prompt() + title('recovered')],
    [
      'a managed header',
      () =>
        [
          line('system', { subtype: 'managed_session_header_v1' }),
          prompt(),
        ].join('\n'),
    ],
  ])('uses the legacy reader for %s', async (_label, contents) => {
    fs.writeFileSync(transcript, contents());
    const baseline = await service.listSessions();
    expect(baseline.items).toHaveLength(1);
    const realOpen = fs.promises.open.bind(fs.promises);
    const stream = vi.spyOn(fs, 'createReadStream');
    const openSync = vi.spyOn(fs, 'openSync');
    const openedStreams = vi.fn();
    // 【補足】本物の open を呼んだ後、返されたハンドルの createReadStream をスパイで包み、
    // 呼ばれた回数を openedStreams で数える。
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (args[0] === transcript) {
        const createStream = handle.createReadStream.bind(handle);
        vi.spyOn(handle, 'createReadStream').mockImplementation((options) => {
          openedStreams();
          return createStream(options);
        });
      }
      return handle;
    });
    expect(await service.listSessions({ forCatalog: true })).toEqual({
      ...baseline,
      catalogReadFallbacks: 1,
    });
    expect(stream.mock.calls.some(([file]) => file === transcript)).toBe(false);
    expect(
      openSync.mock.calls.some(
        ([file, flags]) => file === transcript && flags === 'r',
      ),
    ).toBe(false);
    expect(openedStreams).toHaveBeenCalledOnce();
  });

  // 【補足】フォールバック時の安全な open（ファイル同一性の検証付き）が失敗した場合、
  // そのセッションは一覧から除外され（items: []）、例外で一覧全体が失敗しないことを確認する。
  // 1 回目の open は本物、2 回目だけ EUNVERIFIABLE で reject させている。
  it('skips legacy fallback if its safe open is refused', async () => {
    fs.writeFileSync(transcript, prompt('字'.repeat(30_000)));
    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open')
      .mockImplementationOnce(realOpen)
      .mockRejectedValueOnce(
        Object.assign(new Error('Cannot verify file identity'), {
          code: 'EUNVERIFIABLE',
        }),
      );
    expect(await service.listSessions({ forCatalog: true })).toMatchObject({
      items: [],
      catalogReadFallbacks: 1,
    });
  });

  // 【補足】最初の stat の後にファイルが追記された（書き込み中のセッション）場合、
  // 読んだ範囲が古くなるので旧リーダーへフォールバックし、追記されたタイトルも拾うことを確認する。
  // handle.stat を包み、初回呼び出し時にファイル末尾へ追記して競合状態を再現している。
  it('uses the legacy reader if the file grows after the initial stat', async () => {
    fs.writeFileSync(transcript, prompt() + '\n');
    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realStat = handle.stat.bind(handle);
      let appended = false;
      vi.spyOn(handle, 'stat').mockImplementation(async (options) => {
        const stats = await realStat(options);
        if (options === undefined && !appended) {
          fs.appendFileSync(transcript, title('appended', 'manual') + '\n');
          appended = true;
        }
        return stats;
      });
      return handle;
    });
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual.catalogReadFallbacks).toBe(1);
    expect(actual.items[0]).toMatchObject({
      customTitle: 'appended',
      titleSource: 'manual',
    });
  });

  // 【補足】open 直後に AbortSignal を中断させ、listSessions が中断理由（reason）そのもので
  // reject されること、かつファイルハンドルが必ず close される（FD リークしない）ことを確認する。
  it('closes the file and preserves the cancellation reason', async () => {
    fs.writeFileSync(transcript, prompt() + '\n');
    const controller = new AbortController();
    const reason = new Error('catalog canceled');
    const realOpen = fs.promises.open.bind(fs.promises);
    const close = vi.fn();
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        close();
        await realClose();
      };
      controller.abort(reason);
      return handle;
    });
    await expect(
      service.listSessions({ forCatalog: true, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(close).toHaveBeenCalledOnce();
  });

  // 【補足】フォールバックのストリーム読み中にキャンセルされた場合、ストリームが即座に破棄され、
  // 開いた 2 つのハンドルが両方とも閉じられる（fd が -1 になる）ことを確認する。
  // close は非同期に完了するため vi.waitFor でポーリングして待つ。
  it('closes the verified fallback stream when a catalog read is canceled', async () => {
    fs.writeFileSync(transcript, prompt('字'.repeat(30_000)));
    const controller = new AbortController();
    const reason = new Error('catalog canceled during fallback');
    const realOpen = fs.promises.open.bind(fs.promises);
    const handles: FileHandle[] = [];
    let streamDestroyedOnAbort = false;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      handles.push(handle);
      const createStream = handle.createReadStream.bind(handle);
      vi.spyOn(handle, 'createReadStream').mockImplementation((options) => {
        const stream = createStream(options);
        stream.once('data', () => {
          controller.abort(reason);
          streamDestroyedOnAbort = stream.destroyed;
        });
        return stream;
      });
      return handle;
    });

    await expect(
      service.listSessions({ forCatalog: true, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(streamDestroyedOnAbort).toBe(true);
    await vi.waitFor(() =>
      expect(handles.map((handle) => handle.fd)).toEqual([-1, -1]),
    );
  });

  // 【補足】トランスクリプトがプロジェクト外を指すシンボリックリンクの場合、旧リーダー経由で
  // パスを開き直して外部ファイルを読んでしまわないこと（セキュリティ上の境界）を確認する。
  // Windows ではシンボリックリンク作成に権限が要るため skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'does not reopen a symlink through the legacy path',
    async () => {
      const target = path.join(root, 'outside-chat.jsonl');
      fs.writeFileSync(target, prompt());
      fs.symlinkSync(target, transcript);
      const stream = vi.spyOn(fs, 'createReadStream');
      expect(await service.listSessions({ forCatalog: true })).toMatchObject({
        items: [],
        catalogReadFallbacks: 0,
      });
      expect(stream).not.toHaveBeenCalled();
    },
  );
});
