/** Perceive, act, and externally verify with the same-process TypeScript SDK. （同一プロセスの TypeScript SDK で、知覚→操作→外部からの検証を行う） */

// 【補足】このファイルの役割: native_driver.py の TypeScript 版。LLM を使わず @qwen-code/cua-sdk を直接呼ぶ
// 最小サンプルで、fixture_server.py（入力欄 1 つのテスト用ページ。既定 http://127.0.0.1:8765、
// 環境変数 CUA_FIXTURE_URL で変更可）と組み合わせて使う。手順:
//   1. /reset でフィクスチャを初期化し、一意なトークンを作る。
//   2. デスクトップをキャプチャ（知覚）。
//   3. トークンを文字入力して ENTER（操作）。失敗・タイムアウトしても「結果不明」の印を付けて続行。
//   4. /state をポーリングし、送信値がトークンと一致するか確認（外部検証）。
//   5. 再キャプチャし、最後に必ずドライバを停止・ネイティブハンドルを解放する。
// 実行は `npm run native`（README.md 参照）。モジュール直下でトップレベル await を使っている。

import { randomUUID } from 'node:crypto';

import {
  ActionTarget,
  CuaDriver,
  GetDesktopStateInput,
  PressKeyInput,
  TypeTextInput,
} from '@qwen-code/cua-sdk';

const fixture = process.env.CUA_FIXTURE_URL ?? 'http://127.0.0.1:8765';
const timeoutMs = 10_000;
const desktopTarget = new ActionTarget.Desktop({ displayId: 'primary' });

// 【補足】Promise.race でタイムアウト付き実行にする（native-tools.ts の bounded と同じ考え方）。
// タイムアウトしても元の処理自体はキャンセルされない点に注意。
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function resetFixture(): Promise<void> {
  const response = await fetch(`${fixture}/reset`, { method: 'POST' });
  if (!response.ok) throw new Error(`fixture reset failed: ${response.status}`);
}

// 【補足】締め切りまで 100ms 間隔で /state を確認し、submitted がトークンと一致したら戻る。
// ドライバの応答ではなく、独立した外部状態で成功を判定するための関数。
async function waitForSubmission(token: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${fixture}/state`);
    const state = (await response.json()) as { submitted: string | null };
    if (state.submitted === token) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the fixture did not observe the submitted value');
}

const token = `cua-${randomUUID().slice(0, 10)}`;
await resetFixture();

const driver = CuaDriver.create(undefined);
let mutationOutcomeUnknown = false;

try {
  const before = await bounded(
    driver.getDesktopState(GetDesktopStateInput.new({})),
    'get_desktop_state'
  );
  if (before.isError || before.images.length === 0) {
    throw new Error(before.text || 'desktop capture returned no image');
  }
  console.log(`perceived desktop: ${before.images[0]?.mimeType}`);

  try {
    const typed = await bounded(
      driver.typeText(
        TypeTextInput.new({
          text: token,
          target: desktopTarget,
        })
      ),
      'type_text'
    );
    if (typed.isError) throw new Error(typed.text);

    const submitted = await bounded(
      driver.pressKey(
        PressKeyInput.new({
          key: 'ENTER',
          target: desktopTarget,
        })
      ),
      'press_key'
    );
    if (submitted.isError) throw new Error(submitted.text);
  } catch {
    // 【補足】失敗扱いにはせず「結果不明」の印だけ付ける。入力が実際には届いている可能性があるため、
    // 下の外部検証で成否を判断する。
    mutationOutcomeUnknown = true;
  }

  // A timed-out mutation may still have landed. Observe the independent
  // fixture before considering any retry.
  // タイムアウトした操作でも実際には反映されているかもしれない。再試行を検討する前に、
  // 独立したフィクスチャの状態を観察する。
  await waitForSubmission(token);
  const after = await bounded(
    driver.getDesktopState(GetDesktopStateInput.new({})),
    'post-action get_desktop_state'
  );
  if (after.isError || after.images.length === 0) {
    throw new Error(after.text || 'post-action capture returned no image');
  }
  console.log(`verified submitted value: ${token}`);
  if (mutationOutcomeUnknown) {
    console.log('the driver response was uncertain; the external postcondition resolved it');
  }
} finally {
  try {
    await driver.shutdown();
  } finally {
    // shutdown() drains the runtime; this generated destructor releases the
    // native UniFFI handle immediately instead of waiting for JavaScript GC.
    // shutdown() はランタイムの処理を完了させる。この自動生成されたデストラクタは、JavaScript の
    // GC を待たずにネイティブの UniFFI ハンドルを即座に解放する。
    // 【補足】UniFFI は Rust ライブラリの多言語バインディング生成ツール。型定義に無いメソッドなので
    // `as unknown as {...}` で型を付け替えて呼んでいる。
    (driver as unknown as { uniffiDestroy(): void }).uniffiDestroy();
  }
}
