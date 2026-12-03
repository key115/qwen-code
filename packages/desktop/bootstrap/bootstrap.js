// 【補足】このファイルの役割: Tauri デスクトップアプリの起動画面（bootstrap/index.html から読み込まれる）の
// ロジック。同梱ランタイム（デーモン + Web Shell）が起動するまでの状態表示と、失敗時の操作
// （ワークスペース選択・再試行・ログを開く・アプリ更新）を担う。ランタイムの準備ができると
// Rust 側（src-tauri/src/main.rs）がウィンドウをローカルの Web Shell へ遷移させるので、この画面は消える。
// Rust 側との通信:
//   - invoke('コマンド名'): main.rs の #[tauri::command] 関数（bootstrap_state / choose_workspace /
//     restart_runtime / open_logs / install_update）を呼ぶ IPC。Promise を返す
//   - listen('イベント名', handler): main.rs が app.emit() で送る runtime-starting / runtime-failed /
//     update-available イベントを受け取る
// テスト: scripts/test-release.js の createBootstrapHarness() が vm でこのファイルを実行し、状態遷移を検証する。
// 【補足】.agents/skills/desktop-brand-builder/scripts/brand-create.mjs がこのファイル内の製品名文字列を
// 一括置換するため、製品名は文字列リテラルにのみ直接書かれている。
// 【補足】window.__TAURI__ は Tauri が注入するグローバル API（withGlobalTauri 有効時）。
// 通常のブラウザで開いた場合などは存在しないので、`?.`（オプショナルチェーン）で undefined を許容し、
// 各関数の冒頭で `if (!invoke) return;` としてガードする。
const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const listen = tauri?.event?.listen;

// 【補足】index.html 側の要素参照。#title/#detail は見出しと説明文、#pulse は状態アニメーション、
// #workspace は対象フォルダーのパス表示、#error は失敗詳細、その他はボタン、#version はバージョン表示。
const title = document.querySelector('#title');
const detail = document.querySelector('#detail');
const pulse = document.querySelector('#pulse');
const workspace = document.querySelector('#workspace');
const error = document.querySelector('#error');
const choose = document.querySelector('#choose');
const retry = document.querySelector('#retry');
const logs = document.querySelector('#logs');
const update = document.querySelector('#update');
const version = document.querySelector('#version');
const macosTitlebar = document.querySelector('#macos-titlebar-drag-region');

// 【補足】macOS ではタイトルバーをコンテンツに重ねる設定のため、main.rs の初期化スクリプトが
// このフラグを true にする。そのときだけウィンドウをドラッグするための領域を表示する。
macosTitlebar.hidden = window.__QWEN_CODE_MACOS_TITLEBAR__ !== true;

// 【補足】画面の状態:
//   - currentWorkspace: 最後に起動を試みた（または選択された）ワークスペースのパス
//   - snapshotOverrideStatus: イベントやユーザー操作で状態が決まったことを示す印（'starting' | 'failed'）。
//     initialize() で非同期に取得する bootstrap_state のスナップショットは古い可能性があるため、
//     これが設定済みなら スナップショットで画面を上書きしない（古い情報で新しい操作結果を消さないため）
//   - updateVersion: update-available イベントで通知された新バージョン番号
let currentWorkspace = '';
let snapshotOverrideStatus;
let updateVersion;

// 【補足】ワークスペースのパス表示を更新する。空文字なら要素ごと非表示にする。
function setWorkspace(path) {
  workspace.hidden = !path;
  workspace.textContent = path || '';
}

// 【補足】画面全体の表示状態を一括で切り替える関数。
// kind は 'starting'（起動中）/ 'idle'（待機・ワークスペース未起動）/ 'error'（失敗）のいずれか。
// body の data-state 属性に kind を入れ、CSS（index.html）側で見た目を切り替える。
// failure（エラー詳細）があるときだけエラー欄を表示し、再試行ボタンは error 時のみ表示する。
// 起動中はワークスペース選択ボタンを隠して無効化し、パス表示も隠す（二重起動の防止）。
function setStatus(kind, heading, message, failure = '') {
  document.body.dataset.state = kind;
  title.textContent = heading;
  detail.textContent = message;
  pulse.className = `pulse ${kind === 'starting' ? '' : kind}`;
  error.style.display = failure ? 'block' : 'none';
  error.textContent = failure;
  retry.hidden = kind !== 'error';
  choose.hidden = kind === 'starting';
  choose.disabled = kind === 'starting';
  setWorkspace(kind === 'starting' ? '' : currentWorkspace);
}

// 【補足】「ワークスペースを選択」ボタンの処理。先に起動中表示にしてから、Rust 側の choose_workspace で
// フォルダー選択ダイアログを開く。選択されたら Rust 側がそのフォルダーでランタイムを起動し直し、
// パスが返る（以後の表示は runtime-starting / runtime-failed イベントで更新される）。
// キャンセル（null が返る）なら idle 表示に戻す。例外（ダイアログ表示失敗など）は error 表示にする。
async function chooseWorkspace() {
  if (!invoke) return;
  snapshotOverrideStatus = 'starting';
  setStatus(
    'starting',
    'Opening workspace',
    'Starting the bundled Qwen Code runtime…',
  );
  try {
    const path = await invoke('choose_workspace');
    if (path) currentWorkspace = path;
    else
      setStatus('idle', 'Choose another workspace', 'No folder was selected.');
  } catch (failure) {
    setStatus(
      'error',
      'Workspace could not start',
      'Review the details or open the desktop log.',
      String(failure),
    );
  }
}

// 【補足】「再試行」ボタンの処理。Rust 側の restart_runtime は最後のワークスペース（無ければ初期ワークスペース）で
// ランタイムを非同期に起動し直す。起動の成否は後からイベントで届くので、ここで捕捉するのはコマンド自体の失敗だけ。
async function retryRuntime() {
  if (!invoke) return;
  snapshotOverrideStatus = 'starting';
  setStatus(
    'starting',
    'Restarting Qwen Code',
    'Checking the bundled runtime and workspace…',
  );
  try {
    await invoke('restart_runtime');
  } catch (failure) {
    setStatus(
      'error',
      'Qwen Code could not restart',
      'Review the details or choose another workspace.',
      String(failure),
    );
  }
}

// 【補足】「更新をインストール」ボタンの処理。Rust 側 install_update が確認ダイアログを出し、承認されれば
// ダウンロード・インストール後にアプリを再起動する。処理中はボタンを無効化して連打を防ぎ、
// 成功・失敗・キャンセルにかかわらず finally でボタンを元に戻す。
async function installUpdate() {
  if (!invoke) return;
  update.disabled = true;
  update.textContent = `Installing ${updateVersion || 'update'}…`;
  try {
    await invoke('install_update');
  } catch (failure) {
    setStatus(
      'error',
      'Update failed',
      'Qwen Code remains usable. Try again or update manually.',
      String(failure),
    );
  } finally {
    update.disabled = false;
    update.textContent = 'Install update';
  }
}

// 【補足】「ログを開く」ボタンの処理。Rust 側 open_logs がデスクトップのランタイムログを OS の既定アプリで開く。
// 開けなかった場合はエラー表示にするが、ワークスペースのパス表示は残る（test-release.js で検証）。
async function openLogs() {
  if (!invoke) return;
  try {
    await invoke('open_logs');
  } catch (failure) {
    setStatus(
      'error',
      'Logs could not open',
      'Review the details or try again.',
      String(failure),
    );
  }
}

choose.addEventListener('click', chooseWorkspace);
retry.addEventListener('click', retryRuntime);
logs.addEventListener('click', openLogs);
update.addEventListener('click', installUpdate);

// 【補足】起動画面の初期化。手順:
//   1. Tauri ブリッジ（invoke / listen）が無ければエラー表示にして終了する。
//   2. 3 つのイベントリスナーを登録する（listen は登録完了を Promise で返すので Promise.all で全部待つ）。
//      - runtime-starting: 起動開始。payload は対象ワークスペースのパス
//      - runtime-failed: 起動失敗または実行中の異常終了。payload はエラーメッセージ
//      - update-available: 新バージョンあり。payload はバージョン番号で、更新ボタンを表示する
//   3. リスナー登録後に bootstrap_state で現在の状態のスナップショットを取得する。
//      先にリスナーを登録するのは、取得中に発生したイベントを取りこぼさないため。
//   4. 取得を待つ間にイベントやボタン操作で状態が決まっていれば（snapshotOverrideStatus）、
//      古いスナップショットで画面を上書きしない。failed の場合だけワークスペース表示を補う。
//   5. それ以外はスナップショットの status（starting / ready / idle）と error に応じて表示する。
//      ready は「ランタイム起動済みで Web Shell へ遷移する直前」の状態。
async function initialize() {
  if (!invoke || !listen) {
    setStatus(
      'error',
      'Desktop bridge unavailable',
      'The packaged desktop bridge did not initialize.',
      'Restart Qwen Code.',
    );
    return;
  }

  await Promise.all([
    listen('runtime-starting', ({ payload }) => {
      snapshotOverrideStatus = 'starting';
      currentWorkspace = String(payload || '');
      setStatus(
        'starting',
        'Starting Qwen Code',
        'Launching the bundled runtime and checking its health…',
      );
    }),
    listen('runtime-failed', ({ payload }) => {
      snapshotOverrideStatus = 'failed';
      setStatus(
        'error',
        'Qwen Code could not start',
        'Review the details, open the log, or choose another workspace.',
        String(payload),
      );
    }),
    listen('update-available', ({ payload }) => {
      updateVersion = String(payload);
      update.hidden = false;
      update.textContent = `Install ${updateVersion}`;
    }),
  ]);

  const state = await invoke('bootstrap_state');
  version.textContent = `Desktop ${state.desktopVersion}`;
  // 【補足】`||=` は論理 OR 代入。currentWorkspace が空文字（falsy）のときだけ右辺を代入する。
  // イベントで既に分かっているワークスペースをスナップショットの値で上書きしないため。
  currentWorkspace ||= String(state.workspace || '');
  if (snapshotOverrideStatus) {
    if (snapshotOverrideStatus === 'failed') setWorkspace(currentWorkspace);
    return;
  }
  if (state.status === 'starting') {
    setStatus(
      'starting',
      'Starting Qwen Code',
      'Launching the bundled runtime and checking its health…',
    );
  } else if (state.status === 'ready') {
    setStatus(
      'starting',
      'Loading Qwen Code',
      'Connecting to the local Web Shell…',
    );
  } else if (state.error) {
    setStatus(
      'error',
      'Qwen Code could not start',
      'Review the details, open the log, or choose another workspace.',
      state.error,
    );
  } else {
    setStatus(
      'idle',
      'Choose another workspace',
      'The automatic workspace did not start.',
    );
  }
}

// 【補足】スクリプト読み込み時に初期化を開始する。async 関数内の未処理例外（bootstrap_state の失敗など）は
// ここで捕捉してエラー表示にする（catch しないと Promise の未処理拒否になり画面が起動中のまま止まる）。
initialize().catch((failure) => {
  setStatus(
    'error',
    'Desktop initialization failed',
    'Restart Qwen Code or inspect the desktop log.',
    String(failure),
  );
});
