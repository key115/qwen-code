/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import type { Application, Request, RequestHandler } from 'express';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { singleTokenCredentials } from '../local-control/credentials.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import semver from 'semver';

// 【補足】このファイルの役割: デーモン（qwen serve）自身の「ワンクリック自己アップデート」API を登録する。
//   GET  /daemon/update          : 更新状況の取得（refresh=true で再チェック）
//   POST /daemon/update/prepare  : 新バージョンをダウンロード・展開（ステージング）する
//   POST /daemon/update/restart  : ステージ済みの版を有効化し、デーモンを新しい版で再起動する
// 状態は DaemonUpdateStatus.state で表され、おおむね次のように遷移する:
//   unavailable / up-to-date / error ← check → available → (prepare) installing → ready
//   → (restart) restarting → 新プロセスへ置き換わる
// 登録元は packages/cli/src/serve/server.ts の registerDaemonUpdateRoutes 呼び出し。
// 実際の再起動処理（restartForUpdate）は run-qwen-serve.ts の createDaemonUpdateRestarter が提供する。
// インストール形態（スタンドアロン配布 / npm 系グローバルインストール）ごとにステージング方法が異なる。

// 【補足】更新チェック結果のキャッシュ時間。正常時は 15 分、エラー時は 1 分で再チェック可能にする
// （ポーリングされてもレジストリへ毎回問い合わせないため）。`60_000` の `_` は数値の桁区切り。
const CHECK_CACHE_MS = 15 * 60_000;
const ERROR_CACHE_MS = 60_000;

// 【補足】npm 系でインストールされた場合に、再起動に使うランチャー（cli-entry.js）の実パスを返す。
// bootstrap は環境変数 QWEN_CODE_CLI、stamp は QWEN_CODE_MANAGED_NPM_PIN（scripts/cli-entry.js が
// 起動時に設定する JSON）。次をすべて満たす場合のみ有効とみなし、1 つでも外れれば undefined:
//   1. stamp が JSON で bootstrap 文字列を持つ
//   2. bootstrap の実パス（シンボリックリンク解決後）のファイル名が cli-entry.js で、stamp 側と一致する
//   3. 隣の package.json が公開パッケージ @qwen-code/qwen-code（private でない）である
// 開発用チェックアウトや他のパッケージから起動された場合に誤って自己更新しないための身元確認。
// `'bootstrap' in pin` は型ガード（in 演算子による絞り込み）で、以降 pin.bootstrap にアクセスできる。
async function managedNpmLauncher(
  bootstrap: string | undefined,
  stamp: string | undefined,
): Promise<string | undefined> {
  if (!bootstrap || !stamp) return undefined;
  try {
    const pin: unknown = JSON.parse(stamp);
    if (
      typeof pin !== 'object' ||
      pin === null ||
      !('bootstrap' in pin) ||
      typeof pin.bootstrap !== 'string'
    ) {
      return undefined;
    }
    const resolved = await realpath(bootstrap);
    if (
      basename(resolved) !== 'cli-entry.js' ||
      resolved !== (await realpath(pin.bootstrap))
    ) {
      return undefined;
    }
    const manifest = JSON.parse(
      await readFile(join(dirname(resolved), 'package.json'), 'utf8'),
    ) as { name?: unknown; private?: unknown };
    return manifest.name === '@qwen-code/qwen-code' && manifest.private !== true
      ? resolved
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】ステージング（ダウンロード・展開）済みの更新を表す。
// - launcher: 再起動時に実行するランチャーのパス
// - activate(): ステージ済みの版を「現在の版」に切り替える（ポインタ更新など）
// - cleanup(): 一時ファイルなど後片付け（同期でも非同期でもよいので戻り値が void | Promise<void>）
interface PreparedUpdate {
  launcher: string;
  activate(): Promise<unknown>;
  cleanup(): void | Promise<void>;
}

async function standaloneUpdateLauncher(
  standaloneDir: string,
): Promise<string | undefined> {
  // Prefer the PATH wrapper: it lives outside the install and is refreshed
  // when an archive ships no launcher, so it survives either swap. Only a
  // wrapper that names this install may restart it.
  //
  // 日本語
  // PATH 上のラッパースクリプトを優先する。ラッパーはインストール先の外にあり、アーカイブが
  // ランチャーを同梱しない場合にも更新されるため、どちらの入れ替え方式でも生き残る。
  // ただし、このインストール先（standaloneDir）を参照しているラッパーだけが再起動に使ってよい。
  // 【補足】ラッパーは <standaloneDir の親>/../bin/qwen にあり、実行権限（X_OK）があって中身に
  // standaloneDir の文字列を含むことで「このインストールを指している」と判定する。
  const wrapper = join(dirname(standaloneDir), '..', 'bin', 'qwen');
  try {
    await access(wrapper, constants.X_OK);
    if ((await readFile(wrapper, 'utf8')).includes(standaloneDir)) {
      return wrapper;
    }
  } catch {
    // No wrapper; fall back to the archive's own launcher.
    // ラッパーが無い。アーカイブ自身のランチャーにフォールバックする。
  }
  const launcher = join(standaloneDir, 'bin', 'qwen');
  try {
    await access(launcher, constants.X_OK);
    return launcher;
  } catch {
    return undefined;
  }
}

// 【補足】ルート登録の依存。runtimeToken はデーモンの認証トークン（再接続可否の判定に使う）。
// restartForUpdate が無い構成（再起動用の argv が与えられていない等）では自己更新は常に unavailable。
interface UpdateRouteDeps {
  currentVersion?: string;
  runtimeToken?: string;
  restartForUpdate?: (launcher: string) => Promise<void>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
}

// 【補足】更新処理の状態機械（state machine）をクロージャで実装したコントローラー。
// クラスの private フィールドに相当する状態を let 変数として閉じ込め、メソッド群
// （check / prepare / reserveRestart / cleanup）を持つオブジェクトを返す。主な状態変数:
//   status        : 直近の DaemonUpdateStatus（API で返す値）
//   checkedAt     : 最後にチェックした時刻（キャッシュ判定用）
//   checking      : 実行中のチェックの Promise（同時要求を 1 回の問い合わせにまとめる）
//   prepare       : 「available」時にステージングを行う関数（ワンクリック不可なら undefined）
//   prepared      : ステージング完了済みの更新
//   closed        : アプリ破棄済み（以降は何もしない）
//   restartStarted: 再起動処理を開始済み（cleanup で片付けてはいけない）
// 戻り値の型は明示されておらず、TypeScript が返却オブジェクトから推論する。
function createUpdateController(deps: UpdateRouteDeps) {
  const startupDirectory = process.cwd();
  const bootstrap = process.env['QWEN_CODE_CLI'];
  const launcherStamp = process.env['QWEN_CODE_MANAGED_NPM_PIN'];
  let currentVersion = deps.currentVersion;
  let status: DaemonUpdateStatus | undefined;
  let checkedAt = 0;
  let checking: Promise<DaemonUpdateStatus> | undefined;
  let prepare: (() => Promise<PreparedUpdate>) | undefined;
  let prepared: PreparedUpdate | undefined;
  let closed = false;
  let restartStarted = false;

  // 【補足】自己更新が許可されているかを毎回ユーザー設定から読み直して判定する。
  // settings の general.enableAutoUpdate が false なら無効（ワークスペース設定は読まない）。
  // await の前後で closed が変わり得るため、最後にもう一度 !closed を確認している。
  // 設定モジュールは動的 import（await import(...)）で必要時にだけ読み込む。
  const enabled = async () => {
    if (!deps.restartForUpdate || closed) return false;
    const { loadSettings } = await import('../../config/settings.js');
    return (
      loadSettings(startupDirectory, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: true,
      }).merged.general?.enableAutoUpdate !== false && !closed
    );
  };
  const unavailable = (): DaemonUpdateStatus => ({
    state: 'unavailable',
    currentVersion,
    canInstall: false,
  });
  // 【補足】disable: ステージ済みの更新を破棄して unavailable にする（設定で無効化された場合など）。
  // fail: エラー状態にしてメッセージを保持する。checkedAt を更新するので ERROR_CACHE_MS の間は
  // （refresh=true 指定時を除き）再チェックしない。
  const disable = async (): Promise<DaemonUpdateStatus> => {
    const candidate = prepared;
    prepared = undefined;
    await candidate?.cleanup();
    return (status = unavailable());
  };
  const fail = (error: unknown): DaemonUpdateStatus => {
    checkedAt = Date.now();
    status = {
      ...status,
      state: 'error',
      currentVersion,
      canInstall: false,
      message: error instanceof Error ? error.message : String(error),
    };
    return status;
  };
  // Resolves how a given release can be staged. Shared by the periodic check
  // and the pre-activation re-resolve so both agree on what one-click covers.
  //
  // 日本語
  // 指定リリースをどうステージングできるかを決定する。定期チェックと、有効化直前の再解決の
  // 両方で共有し、ワンクリック更新の対象範囲について両者の判断が一致するようにする。
  // 【補足】戻り値は次のどちらか:
  //   - { prepare }      : ワンクリック更新可能（スタンドアロン配布、または npm/pnpm/yarn/bun の
  //                        グローバルインストールで、ランチャーの身元確認に通った場合）
  //   - { instructions } : 手動更新の手順文（それ以外のインストール形態）
  const resolveInstallTarget = async (
    latestVersion: string,
  ): Promise<{
    prepare?: () => Promise<PreparedUpdate>;
    instructions?: string[];
  }> => {
    const { getInstallationInfo, formatUpdateInstructions, PackageManager } =
      await import('../../utils/installationInfo.js');
    const installation = getInstallationInfo(startupDirectory, false);
    let prepare: (() => Promise<PreparedUpdate>) | undefined;
    if (installation.isStandalone && installation.standaloneDir) {
      const standaloneDir = installation.standaloneDir;
      const launcher = await standaloneUpdateLauncher(standaloneDir);
      if (launcher) {
        prepare = async () => {
          const { prepareStandaloneUpdate } = await import(
            '../../ui/standalone-update.js'
          );
          return {
            ...(await prepareStandaloneUpdate(standaloneDir, latestVersion)),
            launcher,
          };
        };
      }
    } else if (
      installation.isGlobal &&
      (installation.packageManager === PackageManager.NPM ||
        installation.packageManager === PackageManager.PNPM ||
        installation.packageManager === PackageManager.YARN ||
        installation.packageManager === PackageManager.BUN)
    ) {
      // Staging installs into a user-scoped isolated prefix and the
      // shared cli-entry.js launcher resolves the pointer, so neither
      // the installing package manager nor a root-owned global prefix
      // bars one-click; the launcher identity check below is the gate.
      //
      // 日本語
      // ステージングはユーザー単位の隔離されたプレフィックス（インストール先）へ行い、共有の
      // cli-entry.js ランチャーがポインタを解決して起動する版を選ぶ。そのため、どのパッケージ
      // マネージャーで入れたかも、root 所有のグローバルプレフィックスであることも、ワンクリック更新の
      // 妨げにはならない。可否を決める関門は下のランチャー身元確認（managedNpmLauncher）である。
      const launcher = await managedNpmLauncher(bootstrap, launcherStamp);
      if (launcher) {
        prepare = async () => {
          const {
            stageManagedNpmUpdate,
            activateManagedNpmUpdate,
            cleanupManagedNpmUpdate,
          } = await import('../../utils/managed-npm-update.js');
          const staged = await stageManagedNpmUpdate(latestVersion, launcher);
          return {
            launcher,
            activate: () =>
              activateManagedNpmUpdate(staged, latestVersion, launcher),
            cleanup: () => cleanupManagedNpmUpdate(staged),
          };
        };
      }
    }
    return prepare
      ? { prepare }
      : {
          instructions: formatUpdateInstructions(installation, latestVersion),
        };
  };
  // 【補足】更新チェック本体。判定の順序:
  //   1. closed なら unavailable
  //   2. 既に ready（ステージ済み）なら再ダウンロードせず、設定で無効化されていないかだけ確認する
  //      （await 中に restarting へ進んだ場合はその状態を優先して返す）
  //   3. installing / restarting 中は現在の状態をそのまま返す
  //   4. 実行中のチェックがあればその Promise を共有する（重複問い合わせ防止）
  //   5. キャッシュ有効期間内かつ refresh=false ならキャッシュを返す
  //   6. それ以外はレジストリへ問い合わせ、available なら resolveInstallTarget で
  //      ワンクリック可否（canInstall）や手動手順を決める
  // `currentVersion ??= x` は「currentVersion が null/undefined のときだけ代入」する演算子。
  const check = async (refresh = false): Promise<DaemonUpdateStatus> => {
    if (closed) return unavailable();
    const current = status;
    if (current?.state === 'ready') {
      try {
        const allowed = await enabled();
        if (status?.state === 'restarting') return status;
        return allowed ? (status ?? current) : await disable();
      } catch (error) {
        if (status?.state === 'restarting') return status;
        await disable();
        return fail(error);
      }
    }
    if (status?.state === 'installing' || status?.state === 'restarting')
      return status;
    if (checking) return checking;
    if (
      status &&
      !refresh &&
      Date.now() - checkedAt <
        (status.state === 'error' ? ERROR_CACHE_MS : CHECK_CACHE_MS)
    )
      return status;
    checking = (async () => {
      prepare = undefined;
      try {
        if (!(await enabled())) return (status = unavailable());
        const { checkForUpdatesDetailed, describeUpdateCheckFailure } =
          await import('../../ui/utils/updateCheck.js');
        const result = await checkForUpdatesDetailed();
        currentVersion ??=
          result.status === 'update'
            ? result.info.update.current
            : result.currentVersion;
        if (result.status !== 'update') {
          status = {
            state: result.status === 'skipped' ? 'unavailable' : result.status,
            currentVersion,
            canInstall: false,
            ...(result.status === 'skipped'
              ? { message: result.reason }
              : result.status === 'error'
                ? { message: describeUpdateCheckFailure(result.error) }
                : {}),
          };
          return status;
        }
        const latestVersion = result.info.update.latest;
        const target = await resolveInstallTarget(latestVersion);
        prepare = target.prepare;
        status = {
          state: 'available',
          currentVersion,
          latestVersion,
          canInstall: prepare !== undefined,
          ...(target.instructions ? { instructions: target.instructions } : {}),
        };
      } catch (error) {
        return fail(error);
      } finally {
        checkedAt = Date.now();
      }
      return status;
    })().finally(() => {
      checking = undefined;
    });
    return checking;
  };
  // `ready` pins the check so polling never re-downloads, which leaves a
  // long-lived daemon restarting into whatever was latest when it first
  // prepared. Re-resolve once at activation so a click lands on the current
  // latest, matching the CLI's install-at-startup. Runs after the 202 response
  // because staging can take minutes. Any failure keeps the prepared payload:
  // the user asked to update, and a registry hiccup must not strand them on
  // the running version.
  //
  // 日本語
  // `ready` 状態はチェック結果を固定するため、ポーリングで再ダウンロードは起きない。その結果、
  // 長時間動くデーモンは「最初にステージングした時点の最新版」で再起動してしまう。そこで有効化時に
  // 一度だけ再解決し、クリックした時点の最新版が適用されるようにする（CLI が起動時に最新版を
  // インストールする挙動と揃える）。ステージングは数分かかり得るので、これは 202 応答の後に実行する。
  // どの失敗でもステージ済みのペイロードは保持する。ユーザーは更新を求めたのであり、
  // レジストリの一時的な不調で現行版に取り残されてはならない。
  const restageIfNewer = async (
    candidate: PreparedUpdate,
    preparedVersion: string | undefined,
  ): Promise<PreparedUpdate> => {
    if (!preparedVersion) return candidate;
    try {
      const { checkForUpdatesDetailed, describeUpdateCheckFailure } =
        await import('../../ui/utils/updateCheck.js');
      const result = await checkForUpdatesDetailed();
      // A registry failure resolves as `error`; it does not throw. Without
      // this branch an unreachable registry and a routine "nothing newer"
      // would be indistinguishable afterwards, even though both apply the
      // older prepared release.
      //
      // 日本語
      // レジストリの失敗は例外ではなく `error` ステータスとして返る。この分岐が無いと、
      // 「レジストリに到達できない」場合と通常の「新しい版は無い」場合が後から区別できなくなる
      // （どちらも結果としてはステージ済みの古い版を適用するのだが）。そのためログに残す。
      if (result.status === 'error') {
        writeStderrLine(
          'qwen serve: update re-resolve failed, applying the prepared release: ' +
            describeUpdateCheckFailure(result.error),
        );
        return candidate;
      }
      if (result.status !== 'update') return candidate;
      const latestVersion = result.info.update.latest;
      if (!semver.gt(latestVersion, preparedVersion)) return candidate;
      const target = await resolveInstallTarget(latestVersion);
      if (!target.prepare) return candidate;
      const staged = await target.prepare();
      prepared = staged;
      if (status) status = { ...status, latestVersion };
      // Commit to the newer payload before discarding the old one. A failed
      // discard leaks disk, but must not orphan the payload just staged and
      // fall back to one that may already be half removed.
      //
      // 日本語
      // 古いペイロードを捨てる前に、新しいペイロードへ切り替えを確定させる。破棄の失敗は
      // ディスクを無駄にするだけだが、ステージしたばかりの版を見捨てて、半分消えているかもしれない
      // 古い版へ戻ることがあってはならない。
      // 【補足】`Promise.resolve().then(() => cleanup())` とするのは、cleanup が同期的に例外を
      // 投げた場合も Promise の reject として .catch で握りつぶせるようにするため。
      await Promise.resolve()
        .then(() => candidate.cleanup())
        .catch(() => undefined);
      return staged;
    } catch (error) {
      // What throws here is detection or staging, not the registry lookup,
      // which reports its own failures above.
      // ここで例外になるのはインストール形態の検出かステージングであり、レジストリ参照ではない
      // （レジストリ参照の失敗は上で独自に報告している）。
      writeStderrLine(
        'qwen serve: update restage failed, applying the prepared release: ' +
          (error instanceof Error ? error.message : String(error)),
      );
      return candidate;
    }
  };

  // 【補足】公開メソッド群。
  // - prepare(): available のときステージングを開始し、すぐ installing を返す（完了は待たない）。
  //   `void installer().then(...)` は Promise を意図的に待たない「投げっぱなし（fire-and-forget）」で、
  //   完了時に ready、失敗時に error へ遷移する。await を挟むたびに状態が変わり得るので何度も再確認する。
  // - reserveRestart(): ready のとき restarting に遷移させ、{ status, run, cancel } を返す。
  //   run は HTTP 応答送信後に実行され、restageIfNewer → activate → cleanup → 再起動 の順に進む。
  //   cancel は応答が届かなかった（接続が切れた）場合に元の状態へ戻す。
  // - cleanup(): アプリ破棄時に呼ばれ、再起動中でなければステージ済みの更新を片付ける。
  return {
    check,
    async prepare(): Promise<DaemonUpdateStatus> {
      const current = await check();
      if (current.state !== 'available' || !prepare) return current;
      try {
        if (!(await enabled())) return await disable();
      } catch (error) {
        return fail(error);
      }
      if (
        status?.state === 'installing' ||
        status?.state === 'ready' ||
        status?.state === 'restarting'
      )
        return status;
      if (current.state !== 'available' || !prepare) return current;
      const installer = prepare;
      status = { ...current, state: 'installing', canInstall: false };
      const installing = status;
      void installer()
        .then(async (result) => {
          if (closed) {
            await result.cleanup();
            return;
          }
          prepared = result;
          status = { ...installing, state: 'ready' };
        })
        .catch(fail);
      return installing;
    },
    async reserveRestart() {
      const current = await check();
      if (current.state !== 'ready') return { status: current };
      try {
        const allowed = await enabled();
        if (status?.state === 'restarting') return { status };
        if (!allowed) return { status: await disable() };
      } catch (error) {
        if (status?.state === 'restarting') return { status };
        await disable();
        return { status: fail(error) };
      }
      if (current.state !== 'ready' || !prepared || !deps.restartForUpdate)
        return { status: current };
      const candidate = prepared;
      const restart = deps.restartForUpdate;
      status = { ...current, state: 'restarting' };
      return {
        status,
        cancel: () => {
          if (!restartStarted) status = current;
        },
        run: async () => {
          restartStarted = true;
          let target = candidate;
          try {
            target = await restageIfNewer(candidate, current.latestVersion);
            await target.activate();
            await target.cleanup();
            prepared = undefined;
            await restart(target.launcher);
          } catch (error) {
            restartStarted = false;
            prepared = undefined;
            await Promise.resolve()
              .then(() => target.cleanup())
              .catch(() => undefined);
            fail(error);
            writeStderrLine(
              `qwen serve: update restart failed: ${status?.message}`,
            );
          }
        },
      };
    },
    async cleanup(): Promise<void> {
      if (restartStarted) return;
      closed = true;
      const candidate = prepared;
      prepared = undefined;
      await candidate?.cleanup();
    },
  };
}

// Runtime reloads rebuild the Express app without replacing the daemon process.
// ランタイムのリロードではデーモンのプロセスを置き換えずに Express アプリだけを作り直す。
// 【補足】そのためコントローラーはモジュールスコープ（プロセス単位のシングルトン）に保持し、
// アプリが再構築されても進行中のステージングや状態を引き継ぐ。
let processUpdate: ReturnType<typeof createUpdateController> | undefined;

export function registerDaemonUpdateRoutes(
  app: Application,
  deps: UpdateRouteDeps,
): void {
  const update = (processUpdate ??= createUpdateController(deps));
  app.locals['cleanupDaemonUpdate'] = update.cleanup;
  // 【補足】上の行で app.locals に cleanup を登録しておき、アプリ破棄時に server 側から呼べるようにする。
  // canReconnect: 再起動後にクライアントが再接続できる要求かを判定する。条件は
  //   1. プライマリリスナー（ローカル制御用など別リスナーではない）経由であること
  //   2. トークン不要の構成であるか、Authorization: Bearer <runtimeToken> が正しいこと
  // ペアリング等の別資格情報で入ってきたクライアントは再起動後に再接続できない恐れがあるため除外する【推測】。
  const credentials = singleTokenCredentials(deps.runtimeToken);
  const canReconnect = (req: Request): boolean => {
    const listener = listenerIdentityOf(req);
    if (listener.kind !== 'primary') return false;
    if (credentials.isOpen(listener)) return true;
    const header = req.headers.authorization ?? '';
    const separator = header.indexOf(' ');
    return (
      separator > 0 &&
      header.slice(0, separator).toLowerCase() === 'bearer' &&
      credentials.verify(
        header.slice(separator + 1).replace(/^[ \t]+/, ''),
        listener,
      )
    );
  };
  const reconnectableOnly: RequestHandler = (req, res, next) => {
    if (canReconnect(req)) {
      next();
      return;
    }
    res.status(403).json({
      error:
        'Updates require the primary daemon connection and runtime credential',
      code: 'update_connection_unsupported',
    });
  };
  // 【補足】更新系 POST はパラメータを一切受け付けない。ボディは「無い」か「空オブジェクト」のみ許可。
  const emptyBody: RequestHandler = (req, res, next) => {
    if (
      req.body !== undefined &&
      (req.body === null ||
        typeof req.body !== 'object' ||
        Array.isArray(req.body) ||
        Object.keys(req.body).length > 0)
    ) {
      res
        .status(400)
        .json({ error: 'Update does not accept request parameters' });
      return;
    }
    next();
  };
  // 【補足】状況取得。キャッシュさせない（no-store）。再接続できない要求にはエラーではなく
  // unavailable を返す（UI に更新ボタンを出さないだけで済ませる）。
  app.get('/daemon/update', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!canReconnect(req)) {
      res.json({
        state: 'unavailable',
        currentVersion: deps.currentVersion,
        canInstall: false,
      });
      return;
    }
    const refresh = req.query['refresh'];
    if (refresh !== undefined && refresh !== 'true' && refresh !== 'false') {
      res.status(400).json({ error: 'refresh must be true or false' });
      return;
    }
    res.json(await update.check(refresh === 'true'));
  });
  // 【補足】ステージング開始。ready なら 200、installing / restarting なら 202（処理中）、
  // それ以外（更新なし・ワンクリック不可・エラー）は 409 Conflict。
  app.post(
    '/daemon/update/prepare',
    deps.mutate({ strict: true }),
    reconnectableOnly,
    emptyBody,
    async (_req, res) => {
      const status = await update.prepare();
      if (
        status.state === 'installing' ||
        status.state === 'ready' ||
        status.state === 'restarting'
      ) {
        res.status(status.state === 'ready' ? 200 : 202).json(status);
        return;
      }
      res.status(409).json({
        ...status,
        error: status.message ?? 'No automatic update is available',
        code: 'update_unavailable',
      });
    },
  );
  app.post(
    '/daemon/update/restart',
    deps.mutate({ strict: true }),
    reconnectableOnly,
    emptyBody,
    async (_req, res) => {
      const reservation = await update.reserveRestart();
      if (reservation.status.state !== 'restarting') {
        res.status(409).json({
          ...reservation.status,
          error: 'No prepared update is available',
          code: 'update_not_ready',
        });
        return;
      }
      // 【補足】再起動はプロセスを終了させるので、202 応答をクライアントへ送り終えた（'finish'）後に
      // 実行する。応答前に接続が閉じた（'close' かつ未送信）場合は予約を取り消して ready に戻す。
      if (reservation.run) {
        res.once('finish', () => {
          void reservation.run?.();
        });
        res.once('close', () => {
          if (!res.writableFinished) reservation.cancel?.();
        });
      }
      res.status(202).json(reservation.status);
    },
  );
}
