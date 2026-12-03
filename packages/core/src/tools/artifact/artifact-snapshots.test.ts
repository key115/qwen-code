/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteArtifactSnapshot,
  retainArtifactSnapshot,
  readArtifactSnapshot,
  saveArtifactSnapshot,
} from './artifact-snapshots.js';
import { MAX_ARTIFACT_BYTES } from './html.js';

// 【補足】このファイルの役割: artifact-snapshots.ts（公開した HTML アーティファクトの「その時点の版」を
// <runtime>/artifacts/snapshots/<uuid>/index.html に保存し、参照カウント方式で管理する仕組み）のテスト。
// 本物のファイルシステム（一時ディレクトリ）を使い、次を検証する:
//   1. 保存ごとに別の版になり、バイト列がそのまま読み戻せること
//   2. 改ざん・サイズ超過・削除されたファイルや、偽造された記述子（descriptor）、シンボリックリンクを拒否すること
//   3. 参照（所有者: セッションやフォーク操作）が全て外れたときだけ本体が削除されること
//   4. 書き込み失敗時の後始末や、非同期処理中に権限を失ったときの安全性
// スナップショットはセッション履歴から過去版を表示するために使われ（packages/cli/src/serve/routes/session.ts 等）、
// 記述子は外部から改ざんされうる入力なので、パス逸脱を厳しく防ぐ必要がある。
describe('saved Artifact versions', () => {
  // 【補足】テストごとに新しい一時ディレクトリをランタイムディレクトリとして使う。
  // vi.stubEnv で環境変数 QWEN_RUNTIME_DIR も差し替え、afterEach で元に戻す（他テストへの影響防止）。
  let runtime: string;
  beforeEach(async () => {
    runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-snapshot-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(runtime, { recursive: true, force: true });
  });

  // Saves `html` as an owner-held version of a 'Page' Artifact under `runtime`.
  // `html` を 'Page' というタイトルのアーティファクトの版として、セッション 'owner' の所有で `runtime` 配下に保存する。
  // 【補足】read は保存時の記述子（ToolArtifact）を受け取り、本文を読み戻すヘルパー。
  // Parameters<typeof fn>[0] は「fn の第 1 引数の型」を取り出す TypeScript のユーティリティ型。
  const save = (html: string, url = 'https://example.com/latest') =>
    saveArtifactSnapshot(html, 'Page', url, 'owner', runtime);
  const read = (snapshot: Parameters<typeof readArtifactSnapshot>[0]) =>
    readArtifactSnapshot(snapshot, runtime);

  // 【補足】同じ内容を 2 回保存しても別 ID（別の版）になること、日本語を含む UTF-8 が
  // 後続の保存で上書きされずにそのまま読めること、別のランタイムディレクトリを指定すると読めないことを確認する。
  it('saves distinct invocations, preserving exact UTF-8 bytes after later saves', async () => {
    const html = '<h1>第一版</h1><script>let count=0</script>';
    const first = await save(html);
    const repeated = await save(html);
    const second = await save('<h1>第二版</h1>');
    expect(
      new Set([first.managedId, repeated.managedId, second.managedId]).size,
    ).toBe(3);
    await expect(read(first)).resolves.toBe(html);
    await expect(read(second)).resolves.toBe('<h1>第二版</h1>');
    await expect(
      readArtifactSnapshot(first, path.join(runtime, 'other')),
    ).rejects.toThrow();
  });

  // 【補足】保存後にファイルを (1) 書き換える（SHA-256 不一致）、(2) 上限超のサイズに拡張する、
  // (3) 削除する、のいずれでも読み出しが失敗すること。「公開先の最新版を代わりに読む」ような
  // フォールバックをせず、エラーにすることが重要（過去版として誤った内容を見せないため）。
  it('rejects missing, changed and oversized files without reading latest', async () => {
    const snapshot = await save('original');
    const file = fileURLToPath(snapshot.url!);
    await fs.writeFile(file, 'changed');
    await expect(read(snapshot)).rejects.toThrow();
    const handle = await fs.open(file, 'r+');
    await handle.truncate(MAX_ARTIFACT_BYTES + 1);
    await handle.close();
    await expect(read(snapshot)).rejects.toThrow();
    await fs.unlink(file);
    await expect(read(snapshot)).rejects.toThrow();
  });

  // 【補足】記述子の一部を書き換えた偽物（source・toolName・managedId・metadata・storage・url）は
  // すべて拒否されること。後半では、index.html を外部ファイルへのシンボリックリンクに、
  // さらにスナップショットディレクトリ自体を別ディレクトリへのリンクに置き換え、
  // 中身のバイト列が一致していても拒否されることを確認する（リンク経由の任意ファイル読み出し対策）。
  // { ...snapshot, ...override } はスプレッド構文で、snapshot をコピーして override のキーだけ上書きする。
  it('rejects forged descriptors and symlink files or directories even with matching bytes', async () => {
    const snapshot = await save('original');
    for (const override of [
      { source: 'client' },
      { toolName: 'record_artifact' },
      { source: 'tool', toolName: 'record_artifact' },
      { managedId: '../outside' },
      { metadata: { artifactType: 'web_preview_snapshot' } },
      { storage: 'external_url' as const },
      { url: 'file:///tmp/elsewhere.html' },
    ]) {
      await expect(read({ ...snapshot, ...override })).rejects.toThrow();
    }
    const file = fileURLToPath(snapshot.url!);
    const outside = path.join(runtime, 'outside.html');
    await fs.writeFile(outside, 'original');
    await fs.unlink(file);
    await fs.symlink(outside, file);
    await expect(read(snapshot)).rejects.toThrow();
    const dir = path.dirname(file);
    await fs.rm(dir, { recursive: true });
    const otherDir = path.join(runtime, 'other');
    await fs.mkdir(otherDir);
    await fs.writeFile(path.join(otherDir, 'index.html'), 'original');
    await fs.symlink(otherDir, dir, 'dir');
    await expect(read(snapshot)).rejects.toThrow();
  });

  // 【補足】1 つの版を削除（回収: reclaim）しても他の版は読めること、
  // 既に削除済みの版をもう一度削除してもエラーにならない（冪等: idempotent）ことを確認する。
  it('reclaims an evicted snapshot while retained versions stay readable', async () => {
    const first = await save('<h1>v1</h1>');
    const second = await save('<h1>v2</h1>');
    await deleteArtifactSnapshot(first, runtime, 'owner');
    await expect(read(first)).rejects.toThrow();
    await expect(read(second)).resolves.toBe('<h1>v2</h1>');
    // Reclaiming an already-reclaimed snapshot is a quiet no-op.
    // 回収済みのスナップショットを再度回収しても、何も起きず静かに終わる。
    await expect(
      deleteArtifactSnapshot(first, runtime, 'owner'),
    ).resolves.toBeUndefined();
  });

  // 【補足】参照カウントの検証。手順:
  //   1. 'owner' セッションで保存（参照 1）
  //   2. 'fork' セッションが操作 ID 'committed-fork' と 'failed-fork' で参照を追加（参照 3）
  //   3. 失敗したフォーク操作の参照と 'owner' の参照を外す → 'committed-fork' が残るので読める
  //   4. 'fork' の参照を操作 ID なしで外す → そのセッションの操作別参照も全部外れ、ディレクトリごと削除される
  // セッションをメモリにロードしていない（unloaded）フォークの所有権も消さないことが目的。
  it('preserves unloaded fork ownership and removes bytes only for the final owner', async () => {
    const snapshot = await save('shared', 'https://example.com');
    await retainArtifactSnapshot(snapshot, runtime, 'fork', 'committed-fork');
    await retainArtifactSnapshot(snapshot, runtime, 'fork', 'failed-fork');
    await deleteArtifactSnapshot(snapshot, runtime, 'fork', 'failed-fork');
    await deleteArtifactSnapshot(snapshot, runtime, 'owner');
    await expect(read(snapshot)).resolves.toBe('shared');
    await deleteArtifactSnapshot(snapshot, runtime, 'fork');
    await expect(
      fs.stat(path.dirname(fileURLToPath(snapshot.url!))),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】(前半) 環境変数を別ディレクトリに変え、別のランタイムを指定して削除しても、
  // 保存時のランタイム配下のスナップショットは消えないこと（引数で渡されたランタイムだけを対象にする）。
  // (後半) 参照管理フラグ 'qwen.snapshot.references' を持たない古い形式（legacy）の記述子では
  // 削除しないこと。参照情報が無い旧データは誰が使っているか分からないため、残すのが安全。
  it('uses the captured runtime and never collects an untracked legacy snapshot', async () => {
    const snapshot = await save('history', 'https://example.com');
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(runtime, 'other'));
    await deleteArtifactSnapshot(
      snapshot,
      path.join(runtime, 'other'),
      'owner',
    );
    await expect(read(snapshot)).resolves.toBe('history');
    const legacy = { ...snapshot, metadata: { ...snapshot.metadata } };
    delete legacy.metadata['qwen.snapshot.references'];
    await deleteArtifactSnapshot(legacy, runtime, 'owner');
    await expect(read(snapshot)).resolves.toBe('history');
    await deleteArtifactSnapshot(snapshot, runtime, 'owner');
    await expect(read(snapshot)).rejects.toThrow();
  });

  // 【補足】回収処理と競合して references ディレクトリ（またはスナップショット全体）が
  // 消えた後に、フォーク操作が参照を追加（retain）しようとすると ENOENT で失敗すること。
  // フォークはコミット前に所有権を確実に得る必要があるため、黙って成功扱いにしてはいけない。
  it('fails a retain after reclamation claims the reference directory', async () => {
    const snapshot = await save('history', 'https://example.com');
    await fs.rm(
      path.join(path.dirname(fileURLToPath(snapshot.url!)), 'references'),
      { recursive: true },
    );
    await expect(
      retainArtifactSnapshot(snapshot, runtime, 'fork', 'operation'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rm(path.dirname(fileURLToPath(snapshot.url!)), {
      recursive: true,
    });
    await expect(
      retainArtifactSnapshot(snapshot, runtime, 'fork', 'operation'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】vi.spyOn で fs.writeFile を差し替え、index.html の書き込みだけ "disk full" で失敗させる
  // （それ以外は本物の writeFile に委譲）。失敗時に作りかけのディレクトリが残らないことを確認する。
  // finally で mockRestore() して、他のテストに差し替えが漏れないようにしている。
  it('cleans partial files when writing the snapshot fails', async () => {
    const write = fs.writeFile.bind(fs);
    const spy = vi
      .spyOn(fs, 'writeFile')
      .mockImplementation(async (...args) => {
        if (String(args[0]).endsWith('index.html'))
          throw new Error('disk full');
        return write(...args);
      });
    try {
      await expect(save('history', 'https://example.com')).rejects.toThrow(
        'disk full',
      );
    } finally {
      spy.mockRestore();
    }
    expect(
      await fs.readdir(path.join(runtime, 'artifacts', 'snapshots')),
    ).toEqual([]);
  });

  // 【補足】削除処理の途中（参照ディレクトリの非同期 readdir の後）で後始末の権限（リース: lease）を
  // 失った場合を再現する。readdir のスパイで lost フラグを立て、assertCleanupOwned コールバックが
  // 例外を投げるようにする。その例外が呼び出し元へ伝わり、ファイルは削除されずに残ることを確認する。
  // await の間に状況が変わりうる（Node.js のイベントループで他の処理が割り込む）ため、再確認が必要。
  it('rechecks deletion ownership after asynchronous reference lookup', async () => {
    const snapshot = await save('history', 'https://example.com');
    let lost = false;
    const readdir = fs.readdir.bind(fs);
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(async (...args) => {
      const result = await readdir(...args);
      lost = true;
      return result;
    });
    try {
      await expect(
        deleteArtifactSnapshot(snapshot, runtime, 'owner', undefined, () => {
          if (lost) throw new Error('lease lost');
        }),
      ).rejects.toThrow('lease lost');
    } finally {
      spy.mockRestore();
    }
    await expect(read(snapshot)).resolves.toBe('history');
  });

  // 【補足】偽造した記述子で削除を呼んでも、本物のスナップショットが消えないことを確認する。
  // 最後のケースは「形式チェックは通るが、URL が別のランタイム（foreign）配下を指す」もので、
  // それでも渡された runtime の外を辿って削除しないことを検証している。
  it('never deletes outside the exact file the descriptor points at', async () => {
    const snapshot = await save('original');
    const id = snapshot.managedId!.slice('preview-'.length);
    for (const override of [
      // Classifier rejects: wrong suffix, wrong metadata, wrong source.
      // 判定処理（classifier）が弾くケース: パスの末尾が違う、metadata が違う、source が違う。
      { url: 'file:///tmp/elsewhere.html' },
      { managedId: '../outside' },
      { metadata: { artifactType: 'web_preview_snapshot' } },
      { source: 'client' as const },
      // Classifier passes, but the url root is another runtime's tree:
      // reclamation must not follow it anywhere.
      // 判定処理は通るが、URL のルートが別ランタイムのツリーになっている場合:
      // 回収処理はその先を一切辿ってはならない。
      {
        url: pathToFileURL(
          path.join(
            runtime,
            'foreign',
            'artifacts',
            'snapshots',
            id,
            'index.html',
          ),
        ).href,
      },
    ]) {
      await deleteArtifactSnapshot(
        { ...snapshot, ...override },
        runtime,
        'owner',
      );
      await expect(read(snapshot)).resolves.toBe('original');
    }
  });
});
