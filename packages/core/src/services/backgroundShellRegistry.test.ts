/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundShellRegistry,
  MAX_NOTIFICATION_OUTPUT_TAIL_BYTES,
  MAX_RETAINED_TERMINAL_SHELLS,
  statusFilePathFor,
  type ShellTaskRegistration,
} from './backgroundShellRegistry.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import { escapeXml } from '../utils/xml.js';
import { stripDisplayControlChars } from '../utils/terminalSafe.js';

// 【補足】このファイルの役割: backgroundShellRegistry.ts（BackgroundShellRegistry クラス）の単体テスト。
// このレジストリは shell ツールで `is_background: true` として起動したシェルプロセスを追跡し、
//   - 状態遷移 register → running → { completed | failed | cancelled }（確定は一度きり）
//   - 終了時にモデル向け <task-notification> XML と UI 向け 1 行メッセージを通知コールバックへ渡す
//   - 出力ファイルの隣に状態ファイル（<出力>.status、JSON のサイドカー）を書く
//   - 終了済みエントリを最大 MAX_RETAINED_TERMINAL_SHELLS 件だけ保持する
// といった責務を持つ。本番では Config が 1 インスタンスを持ち、packages/core/src/tools/shell.ts が
// register/complete/fail/cancel を、task-stop ツールや CLI の Background tasks ダイアログが requestCancel を呼ぶ。
// テストは実ファイルシステム（OS の一時ディレクトリ）を使い、通知 XML のエスケープ・制御文字除去、
// シンボリックリンク経由の読み書き拒否などセキュリティ上の性質も検証している。

/**
 * Builds the expected `<output-file>` element with the same
 * `stripDisplayControlChars` + `escapeXml` pipeline the registry applies.
 * Expected paths below come from `tmpdir()`, which can legally contain XML
 * metacharacters (`&` on Windows, `<` on POSIX) or bidi overrides, so
 * hand-rolling the escaping would make these cases depend on the host's TMPDIR.
 *
 * 日本語
 * 期待値となる `<output-file>` 要素を、レジストリと同じ `stripDisplayControlChars` + `escapeXml` の
 * 処理で組み立てる。下の期待パスは `tmpdir()` 由来であり、そこには XML のメタ文字（Windows なら `&`、
 * POSIX なら `<`）や双方向テキスト制御文字（bidi override）が正当に含まれうる。
 * 手書きでエスケープすると、テスト結果が実行マシンの TMPDIR に依存してしまう。
 */
function expectedOutputFileElement(path: string): string {
  return `<output-file>${escapeXml(stripDisplayControlChars(path))}</output-file>`;
}

// 【補足】各テストで作った一時ディレクトリ／ファイルを記録しておき、afterEach でまとめて削除する。
// テストが失敗しても後片付けされ、OS の一時領域にゴミが残らない。
let tmpDirs: string[] = [];
let tmpFiles: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const file of tmpFiles) {
    rmSync(file, { force: true });
  }
  tmpDirs = [];
  tmpFiles = [];
});

// 【補足】指定内容のシェル出力ファイルを一時ディレクトリに作ってパスを返す。通知の <output-tail> 検証用。
function makeOutputFile(content: string): string {
  const file = join(makeTempDir(), 'shell.output');
  writeFileSync(file, content);
  return file;
}

function makeTempDir(prefix = 'qwen-shell-notification-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// 【補足】レジストリに登録するエントリ（ShellTaskRegistration）の既定値を作るヘルパー。
// overrides で一部のフィールドだけ差し替えられる（`Partial<T>` は T の全プロパティを省略可能にした型）。
// 状態は 'running'、中断用に新しい AbortController を持たせる。
function makeEntry(
  overrides: Partial<ShellTaskRegistration> = {},
): ShellTaskRegistration {
  const shellId = overrides.shellId ?? 's1';
  return {
    shellId,
    command: 'sleep 60',
    cwd: '/tmp',
    status: 'running',
    startTime: 1000,
    abortController: new AbortController(),
    ...overrides,
    // Every register/complete/fail/cancel mirrors the entry into a
    // `<outputPath>.status` sidecar. A fixed `/tmp/s1.output` sent every
    // entry (across tests, workers and CI jobs) to the single path
    // `/tmp/s1.status`; `/tmp` is sticky, so once that file belongs to
    // another uid the atomic rename fails EPERM and `renameWithRetrySync`
    // burns its full 50+100+200ms backoff before the registry swallows the
    // error. A directory per entry shares no state and the write succeeds.
    //
    // 日本語
    // register/complete/fail/cancel のたびに、エントリの内容が `<outputPath>.status` サイドカーへ書き出される。
    // 固定の `/tmp/s1.output` を使うと、すべてのエントリ（テスト・ワーカー・CI ジョブをまたいで）が
    // 単一のパス `/tmp/s1.status` を指すことになる。`/tmp` はスティッキービット付きなので、そのファイルが
    // 他の uid の所有になるとアトミックなリネームが EPERM で失敗し、`renameWithRetrySync` が
    // 50+100+200ms のバックオフを使い切ってからレジストリがエラーを握りつぶす（テストが遅くなる）。
    // エントリごとにディレクトリを分ければ状態を共有せず、書き込みは成功する。
    outputPath:
      overrides.outputPath ?? join(makeTempDir(), `shell-${shellId}.output`),
  };
}

// 【補足】各テストの前に新しいレジストリを作るので、テスト間で状態は共有されない。
// add(...ids) は指定 ID のエントリを既定値で次々に登録する省略記法。
describe('BackgroundShellRegistry', () => {
  let reg: BackgroundShellRegistry;
  beforeEach(() => {
    reg = new BackgroundShellRegistry();
  });
  const add = (...ids: string[]) => {
    for (const shellId of ids) reg.register(makeEntry({ shellId }));
  };

  // 【補足】ヘルパー自体の確認: 既定の出力パスがエントリごとに異なる（上記の /tmp 衝突問題を避けられている）こと。
  it('gives each entry a unique default outputPath', () => {
    expect(makeEntry().outputPath).not.toBe(makeEntry().outputPath);
  });

  // 【補足】登録・取得の基本動作。
  describe('register / get / getAll', () => {
    // 【補足】todoWorkChainContext（AsyncLocalStorage ベースの「実行コンテキスト」）の中で register すると、
    // その時点の Todo 作業チェーン ID がエントリに記録される。後で通知を正しいチェーンへ届けるために使う。
    // AsyncLocalStorage は Java の ThreadLocal に近いが、非同期処理（Promise）をまたいで値を引き継げる。
    it('captures the Todo work-chain owner at registration', () => {
      const entry = todoWorkChainContext.run('work-chain-1', () =>
        reg.register(makeEntry()),
      );

      expect(entry.todoWorkChainId).toBe('work-chain-1');
    });

    // 【補足】get() は登録したのと同じオブジェクト（toBe で参照一致）を返す。
    it('round-trips a registered entry by id', () => {
      const e = makeEntry({ shellId: 'a' });
      reg.register(e);
      expect(reg.get('a')).toBe(e);
    });

    it('returns undefined for unknown id', () => {
      expect(reg.get('missing')).toBeUndefined();
    });

    it('lists all entries via getAll', () => {
      const a = makeEntry({ shellId: 'a' });
      const b = makeEntry({ shellId: 'b' });
      reg.register(a);
      reg.register(b);
      const all = reg.getAll();
      expect(all).toHaveLength(2);
      expect(all).toContain(a);
      expect(all).toContain(b);
    });
  });

  // 【補足】正常終了（complete）の遷移。running 以外からの遷移は無視される（一度きりの確定）ことも確認する。
  describe('complete', () => {
    it('transitions running → completed with exitCode and endTime', () => {
      add('a');
      reg.complete('a', 0, 2000);
      const e = reg.get('a')!;
      expect(e.status).toBe('completed');
      expect(e.exitCode).toBe(0);
      expect(e.endTime).toBe(2000);
    });

    it('is a no-op when entry is not running', () => {
      add('a');
      // 【補足】先にキャンセルされたエントリに後から complete が届いても上書きしない（遅延コールバック対策）。
      reg.cancel('a', 1500);
      reg.complete('a', 0, 2000);
      const e = reg.get('a')!;
      expect(e.status).toBe('cancelled');
      expect(e.exitCode).toBeUndefined();
    });

    it('is a no-op for unknown id', () => {
      expect(() => reg.complete('missing', 0, 0)).not.toThrow();
    });
  });

  // 【補足】起動失敗などの異常終了（fail）の遷移と、確定済みエントリへの遅い fail の無視。
  describe('fail', () => {
    it('transitions running → failed with error and endTime', () => {
      add('a');
      reg.fail('a', 'spawn error', 2000);
      const e = reg.get('a')!;
      expect(e.status).toBe('failed');
      expect(e.error).toBe('spawn error');
      expect(e.endTime).toBe(2000);
    });

    it('is a no-op when entry is not running', () => {
      add('a');
      reg.complete('a', 0, 1500);
      reg.fail('a', 'late error', 2000);
      const e = reg.get('a')!;
      expect(e.status).toBe('completed');
      expect(e.error).toBeUndefined();
    });
  });

  // 【補足】購読者（UI など）へ変化を伝えるコールバックの契約。
  // registerCallback は登録時、statusChangeCallback は登録と状態遷移時、notificationCallback は終了通知時に呼ばれる。
  describe('callbacks', () => {
    // 【補足】clearStatusChangeCallback(cb) は「今設定されているのが cb 自身のときだけ」解除する。
    // 古い購読者の後片付けが、後から設定された新しい購読者を誤って外さないための仕組み。
    // vi.fn() は呼び出し回数などを記録できるモック関数（Mockito の mock に相当）。
    it('clears the status callback only when identities match', () => {
      const installed = vi.fn();
      const replacement = vi.fn();

      reg.setStatusChangeCallback(installed);
      reg.clearStatusChangeCallback(replacement);
      add('a');
      expect(installed).toHaveBeenCalledOnce();

      reg.setStatusChangeCallback(replacement);
      reg.clearStatusChangeCallback(installed);
      add('b');
      expect(replacement).toHaveBeenCalledOnce();

      reg.clearStatusChangeCallback(replacement);
      add('c');
      expect(replacement).toHaveBeenCalledOnce();
    });

    // 【補足】登録コールバックは register() の中で同期的に呼ばれる（await 不要）。
    it('fires register callback synchronously when an entry is added', () => {
      const seen: string[] = [];
      reg.setRegisterCallback((entry) => seen.push(entry.shellId));
      add('a', 'b');
      expect(seen).toEqual(['a', 'b']);
    });

    // 【補足】サブエージェント用の BackgroundTaskRegistry と同じく、登録時にも statusChange が発火する。
    // UI 側は 1 つの購読口で一覧の更新を受け取れる。
    it('fires statusChange callback on register too (mirrors BackgroundTaskRegistry)', () => {
      const seen: string[] = [];
      reg.setStatusChangeCallback((entry) => {
        if (entry) seen.push(entry.shellId);
      });
      add('a', 'b');
      expect(seen).toEqual(['a', 'b']);
    });

    // 【補足】3 種類の終了遷移それぞれで、遷移後の状態を持ったエントリが渡される。
    it('fires statusChange callback on complete / fail / cancel', () => {
      add('a', 'b', 'c');
      const transitions: Array<{ id: string; status: string }> = [];
      reg.setStatusChangeCallback((entry) => {
        if (entry) {
          transitions.push({ id: entry.shellId, status: entry.status });
        }
      });

      reg.complete('a', 0, 1000);
      reg.fail('b', 'boom', 1100);
      reg.cancel('c', 1200);

      expect(transitions).toEqual([
        { id: 'a', status: 'completed' },
        { id: 'b', status: 'failed' },
        { id: 'c', status: 'cancelled' },
      ]);
    });

    // 【補足】確定済みエントリへの遷移要求は何も変えないので、購読者を無駄に起こさない。
    it('does not fire statusChange when a transition is a no-op', () => {
      const transitions: string[] = [];
      reg.setStatusChangeCallback((entry) => {
        if (entry) transitions.push(entry.shellId);
      });
      add('a');
      reg.complete('a', 0, 1000);
      transitions.length = 0;

      reg.complete('a', 0, 2000); // already terminal （すでに終了状態）
      reg.fail('a', 'late', 2000); // already terminal （すでに終了状態）
      reg.cancel('a', 2000); // already terminal （すでに終了状態）
      reg.requestCancel('a'); // already terminal — also no fire （終了済みなので発火しない）

      expect(transitions).toEqual([]);
    });

    // 【補足】購読者が例外を投げてもレジストリ本体は壊れず、エントリは登録済み（running）のまま残る。
    // 本番では UI 側のバグがシェル管理を道連れにしないための防御。
    it('keeps the registry usable when a callback throws', () => {
      reg.setRegisterCallback(() => {
        throw new Error('subscriber blew up');
      });

      expect(() => add('a')).not.toThrow();
      expect(reg.get('a')!.status).toBe('running');
    });

    // 【補足】undefined を渡すと購読解除になる。
    it('clears subscriber when set to undefined', () => {
      const seen: string[] = [];
      reg.setRegisterCallback((e) => seen.push(e.shellId));
      add('a');
      reg.setRegisterCallback(undefined);
      add('b');
      expect(seen).toEqual(['a']);
    });

    it('setNotificationCallback(undefined) clears the callback', () => {
      // useLlmStream's cleanup relies on this contract to avoid leaked
      // callbacks firing into torn-down React state on unmount; without this
      // guard a broken clearing path would fire stale callbacks silently.
      // useLlmStream のクリーンアップ処理はこの契約に依存し、アンマウント時に破棄済みの React state へ
      // 漏れたコールバックが発火するのを防いでいる。このガードが無いと、解除処理が壊れたときに
      // 古いコールバックが黙って発火し続けてしまう。
      const callback = vi.fn();
      reg.setNotificationCallback(callback);
      add('a');
      reg.setNotificationCallback(undefined);
      reg.complete('a', 0, 2000);
      expect(callback).not.toHaveBeenCalled();
    });
  });

  // 【補足】シェル終了時に生成される通知の内容を検証する。
  // 通知コールバックは (displayText: UI 用の 1 行, modelText: モデル用の <task-notification> XML, meta: 付随情報)
  // の 3 引数で呼ばれる。modelText は次のターンでモデルの入力に差し込まれるため、
  // 外部から制御可能な文字列（コマンド・出力・パス）が XML 構造を壊したり表示を偽装したりしないことが重要。
  describe('notifications', () => {
    // Binds a notification callback, registers one shell and settles it
    // (default: exit 0 at t=2000); returns the callback and its first call.
    // 通知コールバックを設定し、シェルを 1 つ登録して確定させる（既定: t=2000 に終了コード 0 で完了）。
    // コールバックと、その 1 回目の呼び出しの引数を返す。
    // 【補足】settle で終了のさせ方（fail など）を、registry で別インスタンスを差し替えられる。
    function notify(
      overrides: Partial<ShellTaskRegistration> & { shellId: string },
      settle = (r: BackgroundShellRegistry, id: string) =>
        r.complete(id, 0, 2000),
      registry = reg,
    ) {
      const callback = vi.fn();
      registry.setNotificationCallback(callback);
      registry.register(makeEntry(overrides));
      settle(registry, overrides.shellId);
      const [displayText, modelText, meta] = callback.mock.calls[0] ?? [];
      return { callback, displayText, modelText, meta };
    }

    // 【補足】正常完了時の通知の全体像: UI 文言、XML の各要素（ID・種別・状態・コマンド・cwd・pid・終了コード・
    // 出力末尾・出力ファイル）、meta の内容を確認する。出力末尾は最後の改行が除かれ、truncated="false"。
    it('emits one task-notification when a shell completes', () => {
      const outputPath = makeOutputFile('first line\nfinal result\n');
      const { callback, displayText, modelText, meta } = notify({
        shellId: 'a',
        command: 'npm test',
        cwd: '/repo',
        outputPath,
        pid: 1234,
      });

      expect(callback).toHaveBeenCalledTimes(1);
      expect(displayText).toBe('Background shell "npm test" completed.');
      expect(modelText).toContain('<task-notification>');
      expect(modelText).toContain('<task-id>a</task-id>');
      expect(modelText).toContain('<kind>shell</kind>');
      expect(modelText).toContain('<status>completed</status>');
      expect(modelText).toContain('<command>npm test</command>');
      expect(modelText).toContain('<cwd>/repo</cwd>');
      expect(modelText).toContain('<pid>1234</pid>');
      expect(modelText).toContain('<exit-code>0</exit-code>');
      expect(modelText).toContain(
        '<output-tail truncated="false">first line\nfinal result</output-tail>',
      );
      expect(modelText).toContain(expectedOutputFileElement(outputPath));
      expect(meta).toEqual({
        shellId: 'a',
        status: 'completed',
        exitCode: 0,
      });
    });

    // 【補足】promptIdContext.run('turn-42', ...) の中で登録すると、通知 meta の sourceTurnId に
    // そのターン ID が入る。どのターンで起動したシェルかを消費側が判別するため。
    it('carries the registering turn on the completion notification', () => {
      const callback = vi.fn();
      reg.setNotificationCallback(callback);
      promptIdContext.run('turn-42', () =>
        reg.register(makeEntry({ shellId: 'a' })),
      );
      reg.complete('a', 0, 2000);

      expect(callback).toHaveBeenCalledTimes(1);
      // The consumer gate (Session.#takeCurrentTurnBackgroundParts) drops any
      // queued item whose sourceTurnId is not the current turn, so a shell
      // that finishes mid-turn is only delivered mid-turn if the producer
      // stamps the registering turn here.
      // 消費側のゲート（Session.#takeCurrentTurnBackgroundParts）は、sourceTurnId が現在のターンでない
      // キュー項目を取り除く。そのため、ターンの途中で終了したシェルがターン途中で配信されるのは、
      // 生成側がここで登録時のターンを刻印したときだけである。
      expect(callback.mock.calls[0]![2].sourceTurnId).toBe('turn-42');
    });

    it('leaves the turn unattributed when registration has no turn context', () => {
      // Adjacent behaviour this fix must not break: with no turn context the
      // producer neither invents an attribution nor drops the result. The
      // item stays unattributed and the end-of-turn drain — which does not
      // filter on sourceTurnId — delivers it.
      // この修正で壊してはならない隣接の挙動: ターンのコンテキストが無い場合、生成側は帰属をでっち上げも
      // しないし結果を捨てもしない。項目は帰属なしのまま残り、ターン終了時の吐き出し（drain）
      // — sourceTurnId で絞り込まない — がそれを配信する。
      const callback = vi.fn();
      reg.setNotificationCallback(callback);
      reg.register(makeEntry({ shellId: 'b' }));
      reg.complete('b', 0, 2000);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback.mock.calls[0]![2].sourceTurnId).toBeUndefined();
    });

    // 【補足】長いコマンドの切り詰め: UI/summary 用は 77 文字＋'...'（計 80）、
    // モデル用 XML は 497 文字＋'...'（計 500）で、後者には truncated="true" 属性が付く。
    // 長大なコマンドで通知やコンテキストウィンドウが膨れるのを防ぐ。
    it('truncates long commands for display, summary, and model XML', () => {
      const command = `node -e ${'a'.repeat(700)}`;
      const displayCommand = command.slice(0, 77) + '...';
      const modelCommand = command.slice(0, 497) + '...';
      const { displayText, modelText } = notify({ shellId: 'a', command });

      expect(displayText).toBe(
        `Background shell "${displayCommand}" completed.`,
      );
      expect(modelText).toContain(
        `<summary>Shell command "${displayCommand}" completed.</summary>`,
      );
      expect(modelText).toContain(
        `<command truncated="true">${modelCommand}</command>`,
      );
      expect(modelText).not.toContain(command);
    });

    it('strips BIDI OVERRIDES from the OUTPUT TAIL — the biggest field', () => {
      // The sibling test below asserts modelText-wide absence, but its shell
      // has no output file, so <output-tail> renders the canned unreadable
      // form and is never exercised. The tail is the LARGEST
      // attacker-controllable field (up to 8 KiB of the shell's own output)
      // and renders through a different helper that stripped C0/C1 but
      // passed bidi overrides verbatim (probe-verified). Newlines must
      // survive the fix. The fixture holds ALL NINE codepoints of both
      // ranges: one per range let a bound typo (0x202a→0x202b,
      // 0x2066→0x2067) ship green (probe-verified).
      //
      // 日本語
      // 下の兄弟テストは modelText 全体に含まれないことを検証しているが、そのシェルには出力ファイルが無いため
      // <output-tail> は定型の「読めない」形になり、実際には通らない。出力末尾は攻撃者が制御しうる最大の
      // フィールド（シェル自身の出力を最大 8 KiB）であり、C0/C1 制御文字は除去するが双方向制御文字
      // （bidi override）はそのまま通す別のヘルパーで描画されていた（実験で確認済み）。修正後も改行は
      // 残らなければならない。フィクスチャには両範囲の 9 文字すべてを入れている: 範囲ごとに 1 文字だけだと、
      // 境界値の書き間違い（0x202a→0x202b、0x2066→0x2067）があってもテストが通ってしまった（実験で確認済み）。
      // 【補足】bidi 制御文字は文字の表示順を入れ替えるため、人間やモデルが見る内容を偽装できる（Trojan Source 攻撃）。
      const outputPath = makeOutputFile(
        'line one\nharmless‪‫‬‭‮evil⁦⁧⁨⁩ two\n',
      );
      const { modelText } = notify({ shellId: 'tail-bidi', outputPath });

      expect(modelText).toContain('<output-tail');
      const bidi = '‪‫‬‭‮⁦⁧⁨⁩';
      for (const ch of bidi) {
        expect(modelText).not.toContain(ch);
      }
      // The tail keeps its line structure AND the text after the stripped
      // characters survives — the strip must not eat \n or truncate at
      // the first bidi marker.
      // 出力末尾は行構造を保ち、除去した文字の後ろのテキストも残る — 除去処理が \n を消したり、
      // 最初の bidi 文字で切り詰めたりしてはならない。
      expect(modelText).toContain('line one\nharmlessevil two</output-tail>');
    });

    it('strips BIDI OVERRIDES from the notification, not just C0/C1', () => {
      // The shared helper this renders through strips U+202A-202E and
      // U+2066-2069 as well as C0/C1 (the registry's former copy did not).
      // They reorder how a path DISPLAYS without changing its bytes, so
      // `/tmp/a<RLO>evil<PDI>/out.log` can render as something else entirely
      // in a model-facing envelope; this pins the stronger shared behaviour.
      // これが描画に使う共通ヘルパーは、C0/C1 に加えて U+202A-202E と U+2066-2069 も除去する
      // （以前レジストリ内にあったコピー実装はしなかった）。これらはバイト列を変えずにパスの「表示」だけを
      // 並べ替えるので、`/tmp/a<RLO>evil<PDI>/out.log` はモデル向けの通知の中で全く別物に見えうる。
      // このテストはより強い共通ヘルパーの挙動を固定する。
      const outputPath = join(makeTempDir(), 'a‮evil⁩.log');
      const { modelText } = notify({
        shellId: 'bidi',
        // command and cwd render through the same shared helper — pin
        // them too, so a field-local bidi-blind sanitizer fails here.
        // command と cwd も同じ共通ヘルパーで描画される — これらも固定し、フィールド固有の
        // bidi を見落とすサニタイザーが使われたらここで失敗するようにする。
        command: 'cat ‮fd⁩.txt',
        cwd: '/repo/‮fd⁩',
        outputPath,
      });

      expect(modelText).toContain(expectedOutputFileElement(outputPath));
      expect(modelText).not.toContain('‮');
      expect(modelText).not.toContain('⁩');
    });

    // 【補足】失敗（fail）時の通知で、ID・コマンド・cwd・エラー文字列・出力パスに含まれる
    // `&` `<` `>` `"` が XML エスケープされ、ESC（\x1B）や bidi 文字が除去されることを確認する。
    // UI 用の displayText はエスケープしない（そのまま表示する）点にも注意。
    it('escapes XML and strips display control characters on failure', () => {
      const outputPath = join(makeTempDir(), 'out&err.log');
      const { displayText, modelText } = notify(
        {
          shellId: 'a&b',
          command: 'echo "<script>"',
          cwd: '/repo&work',
          outputPath,
        },
        (r, id) => r.fail(id, 'bad <thing>\x1B[31m ‮evil⁩', 2000),
      );

      expect(displayText).toBe('Background shell "echo "<script>"" failed.');
      expect(modelText).toContain('<task-id>a&amp;b</task-id>');
      expect(modelText).toContain(
        '<command>echo &quot;&lt;script&gt;&quot;</command>',
      );
      expect(modelText).toContain('<cwd>/repo&amp;work</cwd>');
      expect(modelText).toContain(
        '<result>bad &lt;thing&gt;[31m evil</result>',
      );
      // The bidi pair in the fixture pins the fourth render site: <result>
      // is the failed shell's error string and renders only on this path.
      // フィクスチャの bidi のペアは 4 つ目の描画箇所を固定する: <result> は失敗したシェルのエラー文字列で、
      // この経路でしか描画されない。
      expect(modelText).not.toContain('‮');
      expect(modelText).not.toContain('⁩');
      // Assert the whole element, not just the tail: the temp prefix is
      // random but the escaping is what this test is about.
      // 末尾だけでなく要素全体を検証する: 一時ディレクトリの接頭辞はランダムだが、このテストの主題はエスケープである。
      expect(modelText).toContain(expectedOutputFileElement(outputPath));
    });

    // 【補足】出力が MAX_NOTIFICATION_OUTPUT_TAIL_BYTES（8192 バイト）を超えたら末尾だけを載せ、
    // truncated="true" を付ける。先頭（'prefix-'）は含まれない。
    it('limits output-tail to the retained byte budget', () => {
      const outputPath = makeOutputFile(
        'prefix-' +
          'a'.repeat(MAX_NOTIFICATION_OUTPUT_TAIL_BYTES) +
          '\nlast line\n',
      );
      const { modelText } = notify({ shellId: 'a', outputPath });

      expect(modelText).toContain('<output-tail truncated="true">');
      expect(modelText).toContain('last line</output-tail>');
      expect(modelText).not.toContain('prefix-');
    });

    it('skips leading UTF-8 continuation bytes at the truncation boundary', () => {
      // A byte budget that cuts a multi-byte codepoint in half would make the
      // raw read produce U+FFFD. The 3-byte '€' (U+20AC → 0xE2 0x82 0xAC) is
      // placed so the truncation offset lands on its second byte.
      // バイト数の予算でマルチバイト文字の途中を切ると、そのまま読んだ場合 U+FFFD（置換文字）が出てしまう。
      // 3 バイトの '€'（U+20AC → 0xE2 0x82 0xAC）を、切り詰め位置がその 2 バイト目に来るよう配置している。
      // 【補足】実装は切り出し先頭の UTF-8 継続バイト（0b10xxxxxx）を読み飛ばして文字化けを防ぐ。
      const file = join(makeTempDir('qwen-shell-utf8-'), 'shell.output');
      const padding = 'a'.repeat(MAX_NOTIFICATION_OUTPUT_TAIL_BYTES - 1);
      // 1 byte of 'a' + 2 continuation bytes = 3 bytes before the clean text
      // 'a' 1 バイト + 継続バイト 2 つ = きれいなテキストの前に 3 バイト
      writeFileSync(file, padding + '€' + '\nfinal output\n');
      const { modelText } = notify({ shellId: 'a', outputPath: file });

      expect(modelText).toContain('<output-tail truncated="true">');
      expect(modelText).toContain('final output</output-tail>');
      // Must not contain the UTF-8 replacement character
      // UTF-8 の置換文字（�）を含んではならない
      expect(modelText).not.toContain('�');
    });

    // 【補足】cwd と出力ファイルパスから C0 制御文字（\x01 など）と bidi 文字が除去されることを確認する。
    it('strips control and bidi characters from cwd and output-file XML fields', () => {
      const dir = makeTempDir();
      const { modelText } = notify({
        shellId: 'a',
        cwd: '/repo\x01\x02/work',
        outputPath: join(dir, 'out\x03‮.log'),
      });

      expect(modelText).toContain('<cwd>/repo/work</cwd>');
      // Whole element: pins exactly which characters are stripped and that
      // the rest of the path survives intact.
      // 要素全体を検証する: どの文字が除去されるかと、パスの残りがそのまま残ることを正確に固定する。
      expect(modelText).toContain(
        expectedOutputFileElement(join(dir, 'out.log')),
      );
      expect(modelText).not.toContain('\x01');
      expect(modelText).not.toContain('\x02');
      expect(modelText).not.toContain('\x03');
      expect(modelText).not.toContain('‮');
    });

    // An output path that is a symlink to a secret file.
    // 秘密ファイルへのシンボリックリンクになっている出力パス。
    // 【補足】攻撃者が出力パスを機密ファイルへのリンクに差し替えた状況を作り、通知経由で中身が
    // モデルに漏れないかを検証するためのフィクスチャ。
    function symlinkedOutput(): string {
      const dir = makeTempDir();
      const secretPath = join(dir, 'secret.txt');
      const outputPath = join(dir, 'shell.output');
      writeFileSync(secretPath, 'secret credentials');
      symlinkSync(secretPath, outputPath);
      return outputPath;
    }

    // 【補足】O_NOFOLLOW（リンクを辿らずに open するフラグ）が無い OS（Windows）ではスキップする it。
    const itNoFollow = fsConstants.O_NOFOLLOW === undefined ? it.skip : it;

    // 【補足】リンク先の秘密の内容は通知に載らず、<output-tail error="unreadable" /> になる。
    itNoFollow('does not follow symlinked output files', () => {
      const { modelText } = notify({
        shellId: 'a',
        outputPath: symlinkedOutput(),
      });

      expect(modelText).not.toContain('secret credentials');
      expect(modelText).toContain('<output-tail error="unreadable"');
    });

    // 【補足】シンボリックリンクの作成に権限が要る Windows ではスキップする it。
    const itNoSymlink = process.platform === 'win32' ? it.skip : it;

    itNoSymlink(
      'does not follow symlinked output files when O_NOFOLLOW is unavailable (Windows flag set)',
      async () => {
        // Cross-product the test above misses: Windows has no O_NOFOLLOW
        // (the constant is `undefined` and `| (O_NOFOLLOW ?? 0)` collapses
        // to a plain open), so stub the constant away and pin that the
        // compensating check still refuses to read through the link (#8227).
        // 上のテストが漏らしている組み合わせ: Windows には O_NOFOLLOW が無い（定数が `undefined` で、
        // `| (O_NOFOLLOW ?? 0)` は普通の open になる）。そこで定数を消したスタブを用意し、
        // 代わりのチェックが依然としてリンク経由の読み取りを拒否することを固定する（#8227）。
        // 【補足】手順: (1) vi.resetModules() でモジュールキャッシュを捨てる (2) vi.doMock で node:fs を
        // O_NOFOLLOW 無しの版に差し替える (3) レジストリを動的 import し直す (4) finally でモックを戻す。
        // vi.mock と違い vi.doMock は巻き上げ（hoist）されないので、テストの途中で差し替えられる。
        const outputPath = symlinkedOutput();

        vi.resetModules();
        vi.doMock('node:fs', async (importOriginal) => {
          const actual = await importOriginal<typeof import('node:fs')>();
          const modified = {
            ...actual,
            constants: { ...actual.constants, O_NOFOLLOW: undefined },
          };
          return { ...modified, default: modified };
        });

        try {
          const { BackgroundShellRegistry: RegistryWithoutNoFollow } =
            await import('./backgroundShellRegistry.js');
          const { modelText } = notify(
            { shellId: 'a', outputPath },
            undefined,
            new RegistryWithoutNoFollow(),
          );

          expect(modelText).not.toContain('secret credentials');
          expect(modelText).toContain('<output-tail error="unreadable"');
        } finally {
          vi.doUnmock('node:fs');
          vi.resetModules();
        }
      },
    );

    it('skips output-tail when the output file does not exist', () => {
      // Guards the catch branch in `readOutputTail`. If the try/catch
      // ever regresses to throwing, `complete()` would propagate the
      // error and the entry would never reach a terminal status.
      // `readOutputTail` の catch 分岐を守る。もしこの try/catch が例外を投げる形に退行すると、
      // `complete()` がエラーを伝播させ、エントリが終了状態に到達しなくなる。
      const { callback, modelText } = notify(
        { shellId: 'a', outputPath: join(makeTempDir(), 'no-such-file.log') },
        (r, id) => expect(() => r.complete(id, 0, 2000)).not.toThrow(),
      );

      expect(callback).toHaveBeenCalledTimes(1);
      expect(modelText).toContain('<output-tail error="unreadable"');
      expect(reg.get('a')!.status).toBe('completed');
    });

    it('skips output-tail when outputPath is a directory (not a regular file)', () => {
      // Guards the `!stat.isFile()` early-return in `readOutputTail`.
      // `readOutputTail` の `!stat.isFile()` による早期 return を守る。
      const dir = makeTempDir();
      // A dir outputPath gets its `<dir>.status` sidecar as a sibling of
      // the temp dir, which the dir cleanup above never removes; tracking
      // it here lets afterEach delete it even if the assertions fail.
      // 出力パスがディレクトリの場合、その `<dir>.status` サイドカーは一時ディレクトリの兄弟として作られ、
      // 上の後片付け（ディレクトリ削除）では消えない。ここで記録しておけば、検証が失敗しても afterEach が削除できる。
      tmpFiles.push(statusFilePathFor(dir));
      const { callback, modelText } = notify({ shellId: 'a', outputPath: dir });

      expect(callback).toHaveBeenCalledTimes(1);
      expect(modelText).not.toContain('<output-tail');
    });

    it('skips output-tail when the output file is empty (stat.size === 0)', () => {
      // Guards the `stat.size <= 0` early-return in `readOutputTail`.
      // `readOutputTail` の `stat.size <= 0` による早期 return を守る（空ファイルなら <output-tail> 自体を出さない）。
      const { callback, modelText } = notify({
        shellId: 'a',
        outputPath: makeOutputFile(''),
      });

      expect(callback).toHaveBeenCalledTimes(1);
      expect(modelText).not.toContain('<output-tail');
    });

    // 【補足】通知コールバックが例外を投げても、状態遷移は完了し、エントリは「通知済み」になる。
    it('keeps the registry usable when the notification callback throws', () => {
      reg.setNotificationCallback(() => {
        throw new Error('subscriber blew up');
      });
      add('a', 'b');

      expect(() => reg.complete('a', 0, 2000)).not.toThrow();
      expect(() => reg.fail('b', 'boom', 3000)).not.toThrow();
      expect(reg.get('a')!.status).toBe('completed');
      expect(reg.get('b')!.status).toBe('failed');

      // Consume-before-invoke: a throwing subscriber must not leave the entry
      // eligible, or the next bind replays the same terminal notification.
      // 呼び出し前に消費済みにする（consume-before-invoke）: 例外を投げる購読者がエントリを通知待ちのまま
      // 残してはならない。さもないと次にコールバックを設定したとき、同じ終了通知が再送されてしまう。
      expect(reg.get('a')!.notified).toBe(true);
      expect(reg.get('b')!.notified).toBe(true);

      const rebound = vi.fn();
      reg.setNotificationCallback(rebound);
      expect(rebound).not.toHaveBeenCalled();
    });

    // 【補足】確定後に遅れて fail/cancel が届いても、通知は 1 回だけ。
    it('does not emit more than once for late terminal transitions', () => {
      const { callback } = notify({ shellId: 'a' }, (r, id) => {
        r.complete(id, 0, 2000);
        r.fail(id, 'late failure', 3000);
        r.cancel(id, 4000);
      });

      expect(callback).toHaveBeenCalledTimes(1);
    });

    // 【補足】requestCancel() は中断シグナル（AbortSignal）を送るだけで状態は running のまま。
    // 実際にプロセスが止まって shell.ts が cancel() を呼んだ時点で初めて通知が出る。
    it('waits until cancel() to notify after requestCancel()', () => {
      const callback = vi.fn();
      reg.setNotificationCallback(callback);
      add('a');

      reg.requestCancel('a');

      expect(callback).not.toHaveBeenCalled();

      reg.cancel('a', 2000);

      expect(callback).toHaveBeenCalledTimes(1);
      const [displayText, modelText, meta] = callback.mock.calls[0];
      expect(displayText).toBe('Background shell "sleep 60" was cancelled.');
      expect(modelText).toContain('<status>cancelled</status>');
      expect(meta).toEqual({
        shellId: 'a',
        status: 'cancelled',
        exitCode: undefined,
      });
    });

    // 【補足】CLI 終了や /clear 時の abortAll() ではキャンセル通知を出さず、通知済みフラグだけ立てる。
    // 終了処理中にモデルへ不要な通知を送らない／後で再送しないため。
    it('does not emit notifications from abortAll shutdown cleanup', () => {
      const callback = vi.fn();
      reg.setNotificationCallback(callback);
      add('a', 'b');

      reg.abortAll();

      expect(callback).not.toHaveBeenCalled();
      expect(reg.get('a')!.notified).toBe(true);
      expect(reg.get('b')!.notified).toBe(true);
    });

    // 【補足】通知コールバック未設定のうちに終了したシェルは notified=false のまま保留され、
    // 後で setNotificationCallback() したときに配信される（セッション切り替え等で購読者が一時不在でも取りこぼさない）。
    it('redelivers a retained terminal notification when the same registry is rebound', () => {
      const outputPath = makeOutputFile('done\n');
      reg.register(
        makeEntry({ shellId: 'a', command: 'npm test', outputPath }),
      );

      reg.complete('a', 0, 2000);
      expect(reg.get('a')!.notified).toBe(false);

      const callback = vi.fn();
      reg.setNotificationCallback(callback);

      expect(callback).toHaveBeenCalledTimes(1);
      const [displayText, modelText, meta] = callback.mock.calls[0];
      expect(displayText).toBe('Background shell "npm test" completed.');
      expect(modelText).toContain('<task-id>a</task-id>');
      expect(modelText).toContain('<status>completed</status>');
      expect(meta).toEqual({
        shellId: 'a',
        status: 'completed',
        exitCode: 0,
      });
      expect(reg.get('a')!.notified).toBe(true);
    });

    // 【補足】保留中の通知は確定した順（endTime 順: c→b→a）で 1 回だけ再送され、
    // abortAll で止めた 'shutdown' は再送されない。2 回目の再設定では何も送られない。
    it('redelivers retained terminal states in settle order once and suppresses shutdown cancellations', () => {
      add('a', 'b', 'c', 'shutdown');
      reg.cancel('c', 2000);
      reg.fail('b', 'boom', 2001);
      reg.complete('a', 0, 2002);
      reg.abortAll();

      const callback = vi.fn();
      reg.setNotificationCallback(callback);

      expect(callback.mock.calls.map((call) => call[2])).toEqual([
        { shellId: 'c', status: 'cancelled' },
        { shellId: 'b', status: 'failed' },
        { shellId: 'a', status: 'completed', exitCode: 0 },
      ]);
      expect(reg.get('shutdown')!.notified).toBe(true);

      const callback2 = vi.fn();
      reg.setNotificationCallback(callback2);
      expect(callback2).not.toHaveBeenCalled();
    });

    // 【補足】再設定時に送るのは終了済みのものだけ。実行中のシェルは後で終了したときに通常どおり通知される。
    it('does not replay a still-running shell and still delivers its real terminal notification', () => {
      add('running', 'done');
      reg.complete('done', 0, 2000);

      const callback = vi.fn();
      reg.setNotificationCallback(callback);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback.mock.calls[0][2]).toMatchObject({ shellId: 'done' });
      expect(reg.get('running')!.notified).toBe(false);

      reg.complete('running', 0, 3000);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(callback.mock.calls[1][2]).toMatchObject({
        shellId: 'running',
        status: 'completed',
      });
    });
  });

  // 【補足】AbortController を受け取れるように登録するヘルパー。signal.aborted で中断要求の有無を確認するため。
  const addWithController = (shellId: string) => {
    const ac = new AbortController();
    reg.register(makeEntry({ shellId, abortController: ac }));
    return ac;
  };

  // 【補足】requestCancel は「止めてほしい」という要求だけを送る（AbortController.abort()）。
  // 状態の確定はプロセスが実際に終了した後の cancel() に任せる 2 段階方式であることを検証する。
  describe('requestCancel', () => {
    it('aborts the signal but leaves status running and endTime undefined', () => {
      const ac = addWithController('a');

      reg.requestCancel('a');

      const e = reg.get('a')!;
      expect(e.status).toBe('running');
      expect(e.endTime).toBeUndefined();
      expect(ac.signal.aborted).toBe(true);
      expect(reg.hasRunningEntries()).toBe(true);

      reg.cancel('a', 2000);

      expect(reg.hasRunningEntries()).toBe(false);
    });

    it('is a no-op on a terminal entry', () => {
      const ac = addWithController('a');
      reg.complete('a', 0, 1500);

      reg.requestCancel('a');

      expect(reg.get('a')!.status).toBe('completed');
      expect(ac.signal.aborted).toBe(false);
    });

    it('is a no-op for unknown id', () => {
      expect(() => reg.requestCancel('missing')).not.toThrow();
    });
  });

  // 【補足】CLI 終了時や /clear 時に、実行中のシェルをすべて一括でキャンセルする処理。
  describe('abortAll', () => {
    it('cancels every running entry and leaves terminal entries alone', () => {
      const acRunning1 = addWithController('a');
      const acRunning2 = addWithController('b');
      const acDone = addWithController('c');
      reg.complete('c', 0, 1500);

      reg.abortAll();

      expect(reg.get('a')!.status).toBe('cancelled');
      expect(reg.get('b')!.status).toBe('cancelled');
      expect(reg.get('c')!.status).toBe('completed');
      expect(acRunning1.signal.aborted).toBe(true);
      expect(acRunning2.signal.aborted).toBe(true);
      expect(acDone.signal.aborted).toBe(false);
    });

    it('is a no-op when registry is empty', () => {
      expect(() => reg.abortAll()).not.toThrow();
    });

    it('fires statusChange exactly once regardless of how many entries cancel', () => {
      // The single subscriber (`useBackgroundTaskView`) re-pulls `getAll()`
      // from inside the callback, so per-entry fires here only cause a
      // flurry of redundant React re-renders on shutdown / `/clear`. Pin the
      // batch behavior so a refactor that loops `cancel()` again doesn't
      // silently re-introduce the wakeup churn.
      // 唯一の購読者（`useBackgroundTaskView`）はコールバックの中で `getAll()` を読み直すので、
      // エントリごとに発火させても、シャットダウンや `/clear` のときに冗長な React の再描画が連発するだけである。
      // 一括での挙動を固定し、リファクタリングで再び `cancel()` をループで呼ぶ形に戻って、
      // 無駄な起床が黙って再発するのを防ぐ。
      const transitions: Array<{ id: string; status: string }> = [];
      add('s-0', 's-1', 's-2', 's-3', 's-4');
      reg.setStatusChangeCallback((entry) => {
        if (entry) {
          transitions.push({ id: entry.shellId, status: entry.status });
        }
      });

      reg.abortAll();

      // All five entries end up cancelled, but the callback fires only once.
      // 5 つのエントリはすべてキャンセルされるが、コールバックは 1 回だけ発火する。
      for (let i = 0; i < 5; i++) {
        expect(reg.get(`s-${i}`)!.status).toBe('cancelled');
      }
      expect(transitions).toHaveLength(1);
      expect(transitions[0].status).toBe('cancelled');
    });

    it('does not fire statusChange when no entry was cancelled', () => {
      // Empty / all-already-terminal registries shouldn't wake the
      // subscriber for a no-op transition.
      // 空、またはすべて終了済みのレジストリでは、何も変わらない遷移のために購読者を起こすべきではない。
      add('a');
      reg.complete('a', 0, 1500);
      const cb = vi.fn();
      reg.setStatusChangeCallback(cb);

      reg.abortAll();

      expect(cb).not.toHaveBeenCalled();
    });
  });

  // 【補足】セッション切り替え時に使う補助メソッド。hasRunningEntries() は実行中シェルの有無
  // （切り替え前の確認に使う）、reset() は全エントリの破棄。
  describe('session switch helpers', () => {
    it('reports whether any shell is still running', () => {
      add('a');
      expect(reg.hasRunningEntries()).toBe(true);
      reg.complete('a', 0, 1234);
      expect(reg.hasRunningEntries()).toBe(false);
    });

    it('reset clears all tracked entries', () => {
      add('a', 'b');

      reg.reset();

      expect(reg.getAll()).toEqual([]);
    });
  });

  // 【補足】終了済みエントリは MAX_RETAINED_TERMINAL_SHELLS（32）件までしか保持しない。
  // 長時間のセッションでメモリと一覧表示が際限なく増えないようにするため。古い順（endTime 順）に捨て、
  // 実行中のエントリは決して捨てない。
  describe('terminal-entry retention cap', () => {
    // Registers and completes `count` entries `<prefix>0..`, with strictly
    // increasing endTimes so eviction order is deterministic.
    // `<prefix>0..` という ID のエントリを `count` 個登録して完了させる。endTime を厳密に増加させて、
    // 追い出し順が決定的になるようにする。
    const completeMany = (count: number, prefix: string, base = 0) => {
      for (let i = 0; i < count; i++) {
        const startTime = base + i * 10;
        reg.register(makeEntry({ shellId: `${prefix}${i}`, startTime }));
        reg.complete(`${prefix}${i}`, 0, startTime + 5);
      }
    };
    // Fills the cap with completed entries, then settles one more.
    // 上限いっぱいまで完了済みエントリで埋めてから、もう 1 つ確定させる。
    // 【補足】settle で確定方法（fail / cancel）を変え、complete 以外の経路でも刈り込みが走ることを確認する。
    const overflowWith = (settle: (id: string, endTime: number) => void) => {
      completeMany(MAX_RETAINED_TERMINAL_SHELLS, 'done-');
      const overflowStart = MAX_RETAINED_TERMINAL_SHELLS * 10 + 100;
      reg.register(
        makeEntry({ shellId: 'overflow', startTime: overflowStart }),
      );
      settle('overflow', overflowStart + 5);
      expect(reg.getAll()).toHaveLength(MAX_RETAINED_TERMINAL_SHELLS);
      expect(reg.get('done-0')).toBeUndefined();
    };

    it('retains only a bounded number of terminal entries (oldest by endTime evicted)', () => {
      // One more entry than the cap allows.
      // 上限で許されるより多くのエントリを入れる（ここでは上限＋2）。
      completeMany(MAX_RETAINED_TERMINAL_SHELLS + 2, 's-');
      expect(reg.getAll()).toHaveLength(MAX_RETAINED_TERMINAL_SHELLS);
      // The two oldest (`s-0`, `s-1`) get pruned; the newest survives.
      // 最も古い 2 つ（`s-0`、`s-1`）が刈り込まれ、最新のものは残る。
      expect(reg.get('s-0')).toBeUndefined();
      expect(reg.get('s-1')).toBeUndefined();
      expect(reg.get(`s-${MAX_RETAINED_TERMINAL_SHELLS + 1}`)).toBeDefined();
    });

    it('never evicts running entries even when the cap is exceeded', () => {
      // One extra terminal entry beyond the cap, after a single running
      // entry. The running entry must be retained regardless of its launch
      // order — pruning a still-running shell would lose the user's only
      // handle on a live process.
      // 上限を 1 つ超える終了済みエントリを、1 つの実行中エントリの後に登録する。実行中エントリは起動順に関係なく
      // 保持されなければならない — まだ動いているシェルを刈り込むと、ユーザーが生きたプロセスを操作する唯一の手段を失う。
      reg.register(makeEntry({ shellId: 'live', startTime: 1 }));
      completeMany(MAX_RETAINED_TERMINAL_SHELLS + 1, 'done-', 100);
      // Cap-of-32 terminals + 1 running survivor = 33 entries kept.
      // 上限 32 件の終了済み + 実行中の生き残り 1 件 = 33 件を保持。
      expect(reg.getAll()).toHaveLength(MAX_RETAINED_TERMINAL_SHELLS + 1);
      expect(reg.get('live')?.status).toBe('running');
      // The oldest terminal entry (lowest endTime) is the one evicted.
      // 追い出されるのは最も古い（endTime が最小の）終了済みエントリ。
      expect(reg.get('done-0')).toBeUndefined();
    });

    it('prunes after fail() too, not just complete()', () => {
      overflowWith((id, endTime) => reg.fail(id, 'boom', endTime));
      expect(reg.get('overflow')?.status).toBe('failed');
    });

    it('prunes after cancel() too, not just complete()', () => {
      overflowWith((id, endTime) => reg.cancel(id, endTime));
      expect(reg.get('overflow')?.status).toBe('cancelled');
    });
  });

  // 【補足】cancel() はプロセス終了後に「キャンセルで終わった」と確定させる。確定と同時に signal も abort する。
  describe('cancel', () => {
    it('transitions running → cancelled and aborts the signal', () => {
      const ac = addWithController('a');
      reg.cancel('a', 2000);
      const e = reg.get('a')!;
      expect(e.status).toBe('cancelled');
      expect(e.endTime).toBe(2000);
      expect(ac.signal.aborted).toBe(true);
    });

    it('is a no-op when entry is already terminal', () => {
      const ac = addWithController('a');
      reg.complete('a', 0, 1500);
      reg.cancel('a', 2000);
      const e = reg.get('a')!;
      expect(e.status).toBe('completed');
      expect(ac.signal.aborted).toBe(false);
    });

    it('is a no-op for unknown id', () => {
      expect(() => reg.cancel('missing', 0)).not.toThrow();
    });
  });

  // 【補足】出力ファイルの隣に書かれる状態ファイル（<名前>.status、JSON）の検証。
  // モデルはこのファイルを読んでバックグラウンドシェルの生死や終了コードを確認できる。
  // 完全なコマンド文字列を含むため、権限 0o600 とシンボリックリンク拒否が求められる。
  describe('status sidecar file', () => {
    function makeDirEntry(
      overrides: Partial<ShellTaskRegistration> = {},
    ): ShellTaskRegistration & { statusPath: string } {
      const entry = makeEntry(overrides);
      return { ...entry, statusPath: statusFilePathFor(entry.outputPath) };
    }
    const addDir = (shellId: string) => {
      const e = makeDirEntry({ shellId });
      reg.register(e);
      return e;
    };

    // 【補足】状態ファイルを JSON として読み込む。`Record<string, unknown>` は「任意キーで値の型は未確定」の
    // オブジェクト型で、Java の Map<String, Object> に近い。
    function readStatus(statusPath: string): Record<string, unknown> {
      return JSON.parse(readFileSync(statusPath, 'utf8')) as Record<
        string,
        unknown
      >;
    }

    // 【補足】登録直後は status=running。時刻は ISO 8601 文字列で、終了コードはまだ無い。
    it('writes a running sidecar on register, with pid and ISO times', () => {
      const e = makeDirEntry({ shellId: 'a', pid: 4242, startTime: 1000 });
      reg.register(e);
      const status = readStatus(e.statusPath);
      expect(status['id']).toBe('a');
      expect(status['status']).toBe('running');
      expect(status['pid']).toBe(4242);
      expect(status['command']).toBe('sleep 60');
      expect(status['cwd']).toBe('/tmp');
      expect(status['startTime']).toBe(new Date(1000).toISOString());
      expect(typeof status['updatedAt']).toBe('string');
      expect(status['exitCode']).toBeUndefined();
    });

    // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
    // 各行は [テスト名, 終了のさせ方, 状態ファイルに期待するキーと値] で、'%s' にテスト名が入る。
    it.each<[string, (r: BackgroundShellRegistry) => void, object]>([
      [
        'writes completed with exitCode and endTime on complete',
        (r) => r.complete('a', 0, 2000),
        {
          status: 'completed',
          exitCode: 0,
          endTime: new Date(2000).toISOString(),
        },
      ],
      [
        'writes failed with the error message on fail',
        (r) => r.fail('a', 'exited with code 3', 2000),
        { status: 'failed', error: 'exited with code 3' },
      ],
      [
        'writes cancelled on cancel',
        (r) => r.cancel('a', 2000),
        { status: 'cancelled' },
      ],
    ])('%s', (_title, settle, expected) => {
      const e = addDir('a');
      settle(reg);
      const status = readStatus(e.statusPath);
      for (const [key, value] of Object.entries(expected)) {
        expect(status[key]).toBe(value);
      }
    });

    // 【補足】abortAll でも各サイドカーが cancelled に更新される（終了済みの c は completed のまま）。
    // 古い running が残ると、次に読む者が「まだ動いている」と誤解するため。
    it('writes cancelled for every running entry on abortAll', () => {
      const a = addDir('a');
      const b = addDir('b');
      const done = addDir('c');
      reg.complete('c', 0, 1500);
      reg.abortAll();
      expect(readStatus(a.statusPath)['status']).toBe('cancelled');
      expect(readStatus(b.statusPath)['status']).toBe('cancelled');
      expect(readStatus(done.statusPath)['status']).toBe('completed');
    });

    // 【補足】アトミック書き込み（一時ファイルに書いてから rename）の一時ファイルが残らないことを確認する。
    it('leaves no temp-file residue next to the sidecar', () => {
      const e = addDir('a');
      reg.complete('a', 0, 2000);
      const residue = readdirSync(dirname(e.statusPath)).filter(
        (name) => !/^shell-a\.(output|status)$/.test(name),
      );
      expect(residue).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')(
      'forces 0o600 even when a looser sidecar pre-exists (forceMode)',
      () => {
        const e = makeDirEntry({ shellId: 'a' });
        writeFileSync(e.statusPath, '{}');
        chmodSync(e.statusPath, 0o644); // legacy bad perms
        // 【補足】上の行末コメントの訳: 以前の（緩すぎる）権限を再現。forceMode により 0o600 に戻されることを検証する。
        reg.register(e);
        expect(statSync(e.statusPath).mode & 0o777).toBe(0o600);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'replaces a pre-placed symlink instead of writing through it (noFollow)',
      () => {
        const e = makeDirEntry({ shellId: 'a' });
        const secretPath = join(dirname(e.statusPath), 'secret.txt');
        writeFileSync(secretPath, 'secret credentials');
        symlinkSync(secretPath, e.statusPath);
        reg.register(e);
        // The symlink target is untouched; the sidecar replaced the link.
        // リンク先は変更されず、サイドカーがリンクそのものを置き換えている。
        // 【補足】事前に置かれたリンク経由で任意のファイルを上書きされる攻撃（symlink attack）への防御。
        expect(readFileSync(secretPath, 'utf8')).toBe('secret credentials');
        expect(lstatSync(e.statusPath).isSymbolicLink()).toBe(false);
        expect(readStatus(e.statusPath)['status']).toBe('running');
      },
    );

    // 【補足】存在しないディレクトリ配下など書き込めない場合も例外を投げない（サイドカーは補助情報なので本処理を止めない）。
    it('swallows sidecar write failures without throwing', () => {
      const e = makeEntry({
        shellId: 'a',
        outputPath: join(makeTempDir(), 'no-such-dir', 'shell-a.output'),
      });
      expect(() => reg.register(e)).not.toThrow();
      expect(() => reg.complete('a', 0, 2000)).not.toThrow();
    });
  });
});

// 【補足】出力パスから状態ファイルのパスを導出する関数。`.output` で終わればそれを `.status` に置換し、
// そうでなければ末尾に `.status` を付け足す。
describe('statusFilePathFor', () => {
  it('derives the sidecar path from the output path', () => {
    expect(statusFilePathFor('/a/b/shell-x.output')).toBe(
      '/a/b/shell-x.status',
    );
  });

  it('appends .status when the path has no .output suffix', () => {
    expect(statusFilePathFor('/a/b/custom.log')).toBe('/a/b/custom.log.status');
  });
});
