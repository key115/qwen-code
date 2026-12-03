import assert from "node:assert/strict";
import { test } from "node:test";
import { ComputerUse, ComputerUseError } from "../index.js";

// 【補足】このファイルの役割: ComputerUse.getPlatform()（接続中のドライバーが動いている OS を返す）の単体テスト。
// プラットフォームは Node.js の process.platform ではなく、ドライバーの所有者（owner）の listToolsJson() が
// 返すメタデータから取る。リモートのデーモンに接続している場合、ホスト OS とドライバーの OS が違いうるため。
// fixture() はセッション側の callTool / listToolsJson が呼ばれたら即失敗するようにしてあり、
// 「画面を観測せず、owner だけに問い合わせる」ことを強制的に確かめる。

function fixture(listToolsJson) {
  const owner = { listToolsJson };
  const session = {
    callTool() { throw new Error("platform lookup must not observe the desktop"); },
    listToolsJson() { throw new Error("platform lookup must use the owner"); },
  };
  return { computer: new ComputerUse(session, { owner }), owner };
}

// 【補足】3 つの OS それぞれで、owner の報告どおりの値を返し、owner を this として 1 回だけ呼ぶこと。
// tools 配列の中身はプラットフォーム判定に使わない（モデル向けの出力と混同しない）。
for (const platform of ["macos", "windows", "linux"]) {
  test(`platform comes from the connected owner: ${platform}`, async () => {
    let calls = 0;
    const { computer, owner } = fixture(function () {
      assert.equal(this, owner);
      calls += 1;
      return JSON.stringify({ platform, tools: [{ name: "not-model-output" }] });
    });
    assert.equal(await computer.getPlatform(), platform);
    assert.equal(calls, 1);
  });
}

// 【補足】結果をキャッシュせず、呼ぶたびに owner に問い合わせること（接続先が変われば OS も変わりうるため）。
test("platform metadata is refreshed instead of cached across owner changes", async () => {
  let platform = "windows";
  const { computer } = fixture(() => JSON.stringify({ platform }));
  assert.equal(await computer.getPlatform(), "windows");
  platform = "linux";
  assert.equal(await computer.getPlatform(), "linux");
});

// 【補足】platform が無い・JSON が壊れている・未対応の値（"darwin" は Node 流の名前で、ドライバーの語彙は "macos"）・
// 数値などの場合は、ホスト OS で代用せず driver_platform_unavailable で失敗すること。
for (const raw of ["{}", "null", "{", '{"platform":"darwin"}', '{"platform":42}']) {
  test(`missing or invalid metadata refuses without a host fallback: ${raw}`, async () => {
    const { computer } = fixture(() => raw);
    await assert.rejects(computer.getPlatform(), {
      name: "ComputerUseError",
      code: "driver_platform_unavailable",
    });
  });
}

// 【補足】listToolsJson を持たない古い owner でも、推測せず明示的に失敗すること。
test("an older owner without platform inventory fails explicitly", async () => {
  const { computer } = fixture(undefined);
  await assert.rejects(computer.getPlatform(), {
    name: "ComputerUseError",
    code: "driver_platform_unavailable",
  });
});

// 【補足】owner が投げたエラーは包み直さず、同じオブジェクトのまま呼び出し元へ伝えること。
test("backend failure propagates without changing the selected desktop", async () => {
  const error = new ComputerUseError("daemon unavailable", { code: "transport_failed" });
  const { computer } = fixture(() => { throw error; });
  await assert.rejects(computer.getPlatform(), (actual) => actual === error);
});

// 【補足】中断済みの signal、AbortSignal でない signal（{}）、close 後の呼び出しでは、ドライバーに一切問い合わせないこと。
test("closed and pre-cancelled calls do not query the driver", async () => {
  let calls = 0;
  const { computer } = fixture(() => {
    calls += 1;
    return '{"platform":"macos"}';
  });
  await assert.rejects(computer.getPlatform({ signal: AbortSignal.abort() }), {
    code: "call_cancelled",
  });
  await assert.rejects(computer.getPlatform({ signal: {} }), /AbortSignal/);
  await computer.close();
  await assert.rejects(computer.getPlatform(), /closed/);
  assert.equal(calls, 0);
});

// 【補足】問い合わせを送った後は、ネイティブの Promise を signal.waitUntil に登録し、
// 途中で abort されても最終結果（"linux"）を待って返すこと（送信後のキャンセルは結果を捨てない）。
test("dispatched metadata registers the native terminal promise with cancellation", async () => {
  let finish;
  let waited;
  const controller = new AbortController();
  controller.signal.waitUntil = (promise) => {
    waited = promise;
    return promise;
  };
  const native = new Promise((resolve) => { finish = resolve; });
  const { computer } = fixture(() => native);
  const result = computer.getPlatform({ signal: controller.signal });
  assert.equal(waited, native);
  controller.abort();
  finish('{"platform":"linux"}');
  assert.equal(await result, "linux");
});
