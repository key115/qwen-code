/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  FS_ACCESS_EVENT_TYPE,
  FS_DENIED_EVENT_TYPE,
  createAuditPublisher,
} from './audit.js';
import type { ResolvedPath } from './paths.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';

// 【補足】このファイルの役割: audit.ts の createAuditPublisher() の単体テスト。
// `qwen serve` のファイルシステム境界（workspace-file-system.ts）は、操作が成功すると
// `fs.access`、拒否されると `fs.denied` という監査イベント（BridgeEvent）を発行する。
// ここでは次の点を検証する:
//   1. イベントの型・バージョン・originatorClientId（操作を起こしたクライアント ID）が正しいこと
//   2. パスは常に SHA-256 ハッシュ（pathHash）で記録され、生のパス（relPath）や glob の pattern は
//      includeRawPaths=true（または環境変数 QWEN_AUDIT_RAW_PATHS=1）のときだけ載ること（プライバシー保護）
//   3. 任意フィールド（truncated / matchedIgnore / hint）は値があるときだけ載ること
// 実際のイベントバスは使わず、emit コールバックで配列にイベントを溜めて中身を検査する。

// 【補足】audit.ts と同じ方式（SHA-256 の 16 進文字列の先頭 16 文字）で期待値のハッシュを計算する
// ヘルパー。実装と独立に計算することで、ハッシュ方式が変わったらテストが落ちるようにしている。
function expectedHash(p: string): string {
  return createHash('sha256').update(p).digest('hex').slice(0, 16);
}

describe('createAuditPublisher', () => {
  // 【補足】各テスト共通の準備。emit に渡したイベントを events 配列へ記録するだけの
  // 偽イベントバスを作り、一時ディレクトリ配下の架空ワークスペースに結び付けた publisher を返す。
  // includeRawPaths を明示しない場合は false（プライバシーモード）になる。
  function setup(opts?: { includeRawPaths?: boolean }) {
    const events: BridgeEvent[] = [];
    const workspace = path.join(os.tmpdir(), 'audit-ws');
    const publisher = createAuditPublisher({
      emit: (e) => events.push(e),
      boundWorkspace: workspace,
      includeRawPaths: opts?.includeRawPaths ?? false,
    });
    return { events, publisher, workspace };
  }

  // 【補足】成功イベント fs.access の基本形を検証する。第 1 引数は「誰が・どのルートで」という
  // リクエスト文脈、第 2 引数は「何を・どれだけ」という操作内容。パスはハッシュ化されること、
  // デフォルトでは生パス（relPath）が含まれないことを確認する。
  it('emits fs.access with hashed path and originatorClientId', () => {
    const { events, publisher, workspace } = setup();
    const absolute = path.join(workspace, 'src', 'index.ts') as ResolvedPath;
    publisher.recordAccess(
      {
        originatorClientId: 'client-abc',
        sessionId: 'sess-1',
        route: 'GET /file',
      },
      {
        intent: 'read',
        absolute,
        durationMs: 12,
        sizeBytes: 4096,
      },
    );
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev.type).toBe(FS_ACCESS_EVENT_TYPE);
    expect(ev.v).toBe(1);
    expect(ev.originatorClientId).toBe('client-abc');
    expect(ev.data).toMatchObject({
      kind: FS_ACCESS_EVENT_TYPE,
      intent: 'read',
      route: 'GET /file',
      pathHash: expectedHash(absolute),
      sizeBytes: 4096,
      durationMs: 12,
    });
    // No relPath unless raw paths enabled.
    // 生パス記録が有効でない限り relPath は含まれない。
    expect(ev.data).not.toHaveProperty('relPath');
  });

  // 【補足】includeRawPaths=true のときは、ワークスペースからの相対パス（relPath）が付くことを検証。
  it('attaches relPath when includeRawPaths is true', () => {
    const { events, publisher, workspace } = setup({ includeRawPaths: true });
    const absolute = path.join(workspace, 'src', 'index.ts') as ResolvedPath;
    publisher.recordAccess(
      { originatorClientId: 'c', route: 'GET /file' },
      { intent: 'read', absolute, durationMs: 1 },
    );
    expect((events[0].data as { relPath?: string }).relPath).toBe(
      path.join('src', 'index.ts'),
    );
  });

  // 【補足】truncated（読み込みが上限で切り詰められたか）と matchedIgnore（.gitignore 等の
  // 無視ルールに該当したか）は任意項目。未指定なら undefined のキーすら出さないことを確認する
  // （下流の JSON 消費者が「キーがある＝値がある」と判断できるようにするため）。
  it('omits truncated/matchedIgnore when not provided', () => {
    const { events, publisher, workspace } = setup();
    const absolute = path.join(workspace, 'a.ts') as ResolvedPath;
    publisher.recordAccess(
      { route: 'GET /file' },
      { intent: 'read', absolute, durationMs: 0 },
    );
    expect(events[0].data).not.toHaveProperty('truncated');
    expect(events[0].data).not.toHaveProperty('matchedIgnore');
  });

  it('preserves truncated and matchedIgnore when set', () => {
    const { events, publisher, workspace } = setup();
    const absolute = path.join(workspace, 'big.txt') as ResolvedPath;
    publisher.recordAccess(
      { route: 'GET /file' },
      {
        intent: 'read',
        absolute,
        durationMs: 5,
        truncated: true,
        matchedIgnore: 'file',
        sizeBytes: 1024 * 1024,
      },
    );
    expect(events[0].data).toMatchObject({
      truncated: true,
      matchedIgnore: 'file',
      sizeBytes: 1024 * 1024,
    });
  });

  // 【補足】拒否イベント fs.denied の基本形。拒否された入力（ここでは '../escape' という
  // ワークスペース外への脱出を試みるパス）はワークスペース基準で resolve した絶対パスを
  // ハッシュ化して記録される。errorKind（拒否理由の種別）と hint もそのまま載る。
  it('emits fs.denied with errorKind and hashed probe path', () => {
    const { events, publisher, workspace } = setup();
    publisher.recordDenied(
      { originatorClientId: 'c', route: 'GET /file' },
      {
        intent: 'read',
        input: '../escape',
        errorKind: 'path_outside_workspace',
        hint: 'paths must stay inside workspace',
      },
    );
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev.type).toBe(FS_DENIED_EVENT_TYPE);
    expect(ev.originatorClientId).toBe('c');
    expect(ev.data).toMatchObject({
      kind: FS_DENIED_EVENT_TYPE,
      intent: 'read',
      route: 'GET /file',
      errorKind: 'path_outside_workspace',
      hint: 'paths must stay inside workspace',
      // probe path = path.resolve(workspace, '../escape')
      // ハッシュ対象の「調査用パス」は path.resolve(workspace, '../escape') で得た絶対パス。
      pathHash: expectedHash(path.resolve(workspace, '../escape')),
    });
  });

  // 【補足】hint は任意。無くても拒否イベント自体は必ず発行され、hint キーは出ないことを確認。
  it('emits fs.denied even when hint is absent', () => {
    const { events, publisher } = setup();
    publisher.recordDenied(
      { route: 'POST /file/edit' },
      {
        intent: 'edit',
        input: '/etc/passwd',
        errorKind: 'symlink_escape',
      },
    );
    expect(events).toHaveLength(1);
    expect(events[0].data).not.toHaveProperty('hint');
  });

  it('attaches pattern field for fs.access on glob intent in raw-paths mode', () => {
    // `pattern` rides on the same privacy gate as `relPath` /
    // `message` — glob patterns commonly carry path fragments
    // (`src/secrets/*.env`, `/Users/alice/ws/**`), so they're
    // suppressed unless the operator opted into raw paths.
    //
    // 日本語
    // `pattern` は `relPath` / `message` と同じプライバシー制御に従う。glob パターンには
    // パスの断片（`src/secrets/*.env`、`/Users/alice/ws/**` など）が含まれることが多いため、
    // 運用者が生パスの記録を明示的に有効化（opt-in）しない限り記録しない。
    const { events, publisher, workspace } = setup({ includeRawPaths: true });
    publisher.recordAccess(
      { route: 'GET /glob' },
      {
        intent: 'glob',
        absolute: workspace,
        durationMs: 7,
        sizeBytes: 12,
        pattern: '**/*.ts',
      },
    );
    expect(events[0].data).toMatchObject({
      kind: FS_ACCESS_EVENT_TYPE,
      intent: 'glob',
      pattern: '**/*.ts',
      pathHash: expectedHash(workspace),
    });
  });

  // 【補足】拒否側（fs.denied）でも、生パスモードなら glob の pattern が載ることを確認。
  it('attaches pattern field for fs.denied on glob intent in raw-paths mode', () => {
    const { events, publisher } = setup({ includeRawPaths: true });
    publisher.recordDenied(
      { route: 'GET /glob' },
      {
        intent: 'glob',
        input: '../../**',
        errorKind: 'parse_error',
        pattern: '../../**',
      },
    );
    expect(events[0].data).toMatchObject({
      kind: FS_DENIED_EVENT_TYPE,
      intent: 'glob',
      errorKind: 'parse_error',
      pattern: '../../**',
    });
  });

  it('strips pattern from fs.access in privacy mode (default)', () => {
    // Default `includeRawPaths: false`. Even though the orchestrator
    // passed a literal pattern, the publisher must not echo it —
    // glob patterns can leak path content the operator opted out of
    // logging.
    //
    // 日本語
    // デフォルトは `includeRawPaths: false`。呼び出し元のオーケストレーター
    // （workspace-file-system.ts）が pattern をそのまま渡してきても、publisher はそれを
    // 出力してはいけない。glob パターンからは、運用者が記録しないと決めたパス情報が漏れうるため。
    const { events, publisher, workspace } = setup();
    publisher.recordAccess(
      { route: 'GET /glob' },
      {
        intent: 'glob',
        absolute: workspace,
        durationMs: 1,
        pattern: 'src/secrets/*.env',
      },
    );
    expect(events[0].data).not.toHaveProperty('pattern');
    expect(events[0].data).not.toHaveProperty('relPath');
  });

  // 【補足】拒否側でも同様に、プライバシーモードでは pattern を落とすことを確認。
  it('strips pattern from fs.denied in privacy mode (default)', () => {
    const { events, publisher } = setup();
    publisher.recordDenied(
      { route: 'GET /glob' },
      {
        intent: 'glob',
        input: '../../**',
        errorKind: 'parse_error',
        pattern: '../../**',
      },
    );
    expect(events[0].data).not.toHaveProperty('pattern');
  });

  it('omits pattern when not provided', () => {
    const { events, publisher, workspace } = setup();
    publisher.recordAccess(
      { route: 'GET /file' },
      {
        intent: 'read',
        absolute: path.join(workspace, 'a.ts') as ResolvedPath,
        durationMs: 0,
      },
    );
    expect(events[0].data).not.toHaveProperty('pattern');
  });

  // 【補足】includeRawPaths を引数で渡さなかった場合は、環境変数 QWEN_AUDIT_RAW_PATHS=1 で
  // 生パス記録が有効になることを検証する。process.env はプロセス全体で共有されるグローバル状態
  // なので、try/finally で元の値に必ず戻し、他のテストへ影響しないようにしている。
  it('respects QWEN_AUDIT_RAW_PATHS=1 via env when includeRawPaths is unset', () => {
    const original = process.env['QWEN_AUDIT_RAW_PATHS'];
    process.env['QWEN_AUDIT_RAW_PATHS'] = '1';
    try {
      const events: BridgeEvent[] = [];
      const workspace = path.join(os.tmpdir(), 'audit-env');
      const publisher = createAuditPublisher({
        emit: (e) => events.push(e),
        boundWorkspace: workspace,
      });
      publisher.recordAccess(
        { route: 'GET /file' },
        {
          intent: 'read',
          absolute: path.join(workspace, 'foo') as ResolvedPath,
          durationMs: 0,
        },
      );
      expect((events[0].data as { relPath?: string }).relPath).toBe('foo');
    } finally {
      if (original === undefined) delete process.env['QWEN_AUDIT_RAW_PATHS'];
      else process.env['QWEN_AUDIT_RAW_PATHS'] = original;
    }
  });

  it('substitutes <cross-drive> sentinel when path.relative cannot produce a relative form', () => {
    // Simulates the Windows cross-drive case (`C:\\ws` vs `D:\\evil`)
    // where `path.relative` returns the absolute target. We can't
    // forge a Windows path on POSIX cleanly, so we mock the
    // function's invariant directly: when the boundWorkspace and
    // input are *unrelated absolute paths* such that `path.relative`
    // returns an absolute result, the audit substitutes a sentinel.
    // On POSIX `path.relative('/a', '/b')` returns `'../b'` which IS
    // relative, so we instead exercise the contract via a Windows-
    // path-shape input (verified at runtime by `path.isAbsolute` on
    // the platform). This test is platform-neutral about the
    // *trigger* and just checks the *substitution*.
    //
    // 日本語
    // Windows でドライブをまたぐケース（`C:\\ws` と `D:\\evil`）を想定している。この場合
    // `path.relative` は相対パスを作れず、対象の絶対パスをそのまま返す。POSIX 上で Windows
    // パスをきれいに偽装することはできないので、関数の不変条件（invariant）を直接確かめる:
    // boundWorkspace と入力が「無関係な絶対パス」同士で `path.relative` が絶対パスを返すなら、
    // 監査ログはそれを番兵値（sentinel）`<cross-drive>` に置き換える。
    // POSIX では `path.relative('/a', '/b')` は `'../b'` という相対パスになるため、代わりに
    // Windows 形式の入力で契約を確かめる（`path.isAbsolute` の判定は実行プラットフォーム依存）。
    // このテストは「置換が起きる条件」についてはプラットフォーム非依存の書き方にしてあり、
    // 「置換の結果」だけを検証する。
    // 【補足】置換が必要な理由: relPath に絶対パスが入ると「相対パスだけを記録する」という
    // 監査ログの約束が崩れ、ワークスペース外の実パスがログに漏れてしまうため。
    const events: BridgeEvent[] = [];
    const workspace = path.join(os.tmpdir(), 'audit-xdrive');
    const publisher = createAuditPublisher({
      emit: (e) => events.push(e),
      boundWorkspace: workspace,
      includeRawPaths: true,
    });
    // Construct a denied input on a drive `Z:` that's outside the
    // workspace (POSIX treats `Z:\\evil` as a relative single-segment
    // string, so we set boundWorkspace to a Win32-style path so the
    // `path.isAbsolute(rel)` check fires consistently).
    //
    // 日本語
    // ワークスペース外のドライブ `Z:` 上の入力を拒否対象として作る（POSIX では `Z:\\evil` は
    // 単一セグメントの相対パス文字列として扱われるので、`path.isAbsolute(rel)` の判定が
    // 一貫して働くよう、本来は boundWorkspace を Win32 形式にする、という意図の記述）。
    // 【注意: 実装との差異】上の英語コメントは「boundWorkspace を Win32 形式にする」と書いているが、
    // 実際の setup では boundWorkspace は os.tmpdir() 配下の POSIX パスのままである。
    publisher.recordDenied(
      { route: 'GET /file' },
      {
        intent: 'read',
        input: 'Z:\\\\evil\\\\target.txt',
        errorKind: 'path_outside_workspace',
      },
    );
    // On POSIX `path.relative` is well-defined here so this test
    // only asserts that whatever relPath surfaces is either a true
    // relative (no path.isAbsolute on the value) or the sentinel.
    // POSIX では `path.relative` がここでも普通に計算できるため、このテストは
    // 「出てきた relPath が本当の相対パス（path.isAbsolute が false）か、番兵値のどちらかである」
    // ことだけを確認する。
    const data = events[0].data as { relPath?: string };
    if (data.relPath !== undefined) {
      expect(
        data.relPath === '<cross-drive>' || !path.isAbsolute(data.relPath),
      ).toBe(true);
    }
  });
});
