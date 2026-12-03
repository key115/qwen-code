import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComputerUse } from '../index.js';
// 【補足】このファイルの役割: computer-use/index.js の ComputerUse クラス（cua-driver のネイティブ
// セッションを包む高水準ラッパー）の単体テスト。Node.js 標準のテストランナー（node:test）を使う。
// 本物のドライバーは使わず、`callTool(name, argsJson)` を持つ偽セッションを渡して、ラッパーが
// 「何をどの順序で何回ネイティブへ送るか」を検証する。重要な観点は次の 3 つ:
//   - 操作（mutation）は決して自動で再送（replay）しない（二重クリックなど副作用の重複を防ぐ）
//   - 同じアプリへの呼び出しは直列化し、別アプリへの呼び出しは並行に進められる
//   - キャンセル（AbortSignal）は送信前なら何も送らず、送信後ならネイティブの最終結果を待つ
// 【補足】以下 3 つは共通ヘルパー:
//   result(): ネイティブの戻り値（text / structuredJson / images）の形を作る
//   deferred(): 外から resolve できる Promise（テスト側で完了タイミングを制御するため）
//   transport(): callTool だけを持つ偽セッションで ComputerUse を作る
const result = (structured = {}, extra = {}) => ({ text: '', structuredJson: JSON.stringify(structured), images: [], ...extra });
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
function transport(callTool, options) { return new ComputerUse({ callTool }, options); }

// 【補足】getApp で 1 回、click で 1 回の合計 2 回だけネイティブを呼ぶこと。SDK 側でウィンドウ探索などの
// 余計な呼び出しをせず、getApp が返した正規のアプリ識別子（'/Fixture.app'）を click の引数に付け足すことを確認する。
test('one app action is one native call with no SDK discovery or target state', async () => {
  const calls = [];
  const computer = transport((name, args) => { calls.push([name, JSON.parse(args)]); return result({ app: '/Fixture.app', name: 'Fixture' }); });
  const { app } = await computer.getApp('Fixture');
  await app.call('click', { element: 3 });
  assert.deepEqual(calls, [['get_app', { app: 'Fixture' }], ['click', { element: 3, app: '/Fixture.app' }]]);
});

// 【補足】'Alias' と 'A' は get_app で同じ正規アプリ 'A' に解決されるので、同じアプリハンドルになる。
// A への type_text が gate で止まっている間、同じアプリの press_key は送られず待たされるが、
// 別アプリ B の click は先に完了できることを確認する（アプリ単位のロック）。
test('same canonical app serializes calls while another app can progress', async () => {
  const gate = deferred(); const calls = [];
  const computer = transport((name, raw) => {
    const args = JSON.parse(raw); calls.push([name, args.app]);
    if (name === 'get_app') return result({ app: args.app === 'Alias' ? 'A' : args.app, name: args.app });
    return args.app === 'A' && name === 'type_text' ? gate.promise : result();
  });
  const { app: a } = await computer.getApp('A');
  const { app: alias } = await computer.getApp('Alias');
  const { app: b } = await computer.getApp('B');
  assert.equal(a, alias);
  const first = a.call('type_text', { text: 'first' });
  const second = alias.call('press_key', { key: 'Enter' });
  await b.call('click', { element: 1 });
  assert(!calls.some(([name]) => name === 'press_key'));
  gate.resolve(result()); await Promise.all([first, second]);
  assert.equal(calls.at(-1)[0], 'press_key');
});

// 【補足】ドライバーがエラーを返したとき、メッセージ（text）と code / reason / sent / next をそのまま
// 例外に載せ、書き換えたり再実行したりしないこと。sent=true は「入力は送られた可能性がある」の意味で、
// 再送すると二重入力になりうるため、判断は呼び出し側（AI エージェント）に委ねる。
test('driver errors preserve code, reason, sent and next without rewriting or replay', async () => {
  let calls = 0;
  const error = { code: 'write_not_applied', reason: 'Value readback differs', sent: true, next: 'Observe the field.' };
  const computer = transport(() => { calls++; return result(error, { text: 'original driver explanation', isError: true }); });
  await assert.rejects(computer.appCall('set_value', { app: 'Fixture', element: 1, value: 'new' }), (actual) => {
    assert.equal(actual.message, 'original driver explanation');
    for (const key of Object.keys(error)) assert.equal(actual[key], error[key]);
    return true;
  });
  assert.equal(calls, 1);
});

// 【補足】既に中断済みの AbortSignal を渡すと、ネイティブを 1 回も呼ばず call_cancelled で失敗すること。
test('cancellation before dispatch sends nothing', async () => {
  let calls = 0;
  const computer = transport(() => { calls++; return result(); });
  await assert.rejects(computer.appCall('click', { app: 'Fixture', element: 1 }, { signal: AbortSignal.abort() }), { code: 'call_cancelled' });
  assert.equal(calls, 0);
});

// 【補足】送信後に中断しても、ラッパーはネイティブの最終結果を待ってから終わること（途中で見捨てない）。
// signal.waitUntil は Node REPL 側のキャンセル用バリアを模したもので、ラッパーがネイティブの Promise を
// そこへ登録することも確認する。再送はしない（calls は 1 のまま）。
test('post-dispatch cancellation waits for the native terminal result without replay', async () => {
  const gate = deferred(); const controller = new AbortController(); let barrier; let calls = 0; let done = false;
  controller.signal.waitUntil = (promise) => { barrier = promise; return promise; };
  const computer = transport(() => { calls++; return gate.promise; });
  const pending = computer.appCall('click', { app: 'Fixture', element: 1 }, { signal: controller.signal }).then((value) => { done = true; return value; });
  controller.abort(); await new Promise(setImmediate);
  assert.equal(done, false); assert.equal(barrier, gate.promise);
  gate.resolve(result()); await pending;
  assert.equal(calls, 1);
});

// 【補足】認可コンテキストの期限切れ（authorization_context_expired）の扱い:
//   - click（操作）は期限切れでもセッションを作り直して再送しない → エラーのまま
//   - getState（読み取り）は副作用が無いので、新しいセッションを 1 回だけ作って再実行してよい
// sessionFactory は再接続時に新セッションを作る関数、ownsSession はこのインスタンスがセッションの所有者である印。
test('expired mutations are never replayed; an expired read can bind one replacement session', async () => {
  let reads = 0; let mutations = 0; let replacements = 0;
  const expired = () => result({ code: 'authorization_context_expired', sent: false }, { isError: true });
  const replacement = { callTool() { reads++; return result({}, { text: 'new session state' }); } };
  const computer = new ComputerUse({ callTool(name) { if (name === 'click') mutations++; else reads++; return expired(); } }, {
    ownsSession: true, sessionFactory() { replacements++; return replacement; },
  });
  await assert.rejects(computer.appCall('click', { app: 'Fixture', element: 1 }), { code: 'authorization_context_expired' });
  assert.equal(replacements, 0); assert.equal(mutations, 1);
  const observed = await computer.getState();
  assert.equal(observed.text, 'new session state'); assert.equal(replacements, 1); assert.equal(reads, 2);
});

// 【補足】close() の後始末は、endSession が失敗しても残りの手順（closeAsync → セッション破棄 →
// owner の shutdown → owner 破棄）を最後まで実行すること。最初の close() は endSession の失敗を報告し、
// 2 回目の close() は何もしない（冪等）。close 後の呼び出しは closed エラーになる。
// uniffiDestroy は Rust ネイティブ側オブジェクトの解放（UniFFI バインディング）に当たる。
test('close tears down both handles after an endSession failure and is idempotent', async () => {
  const calls = [];
  const session = { callTool() { return result(); }, endSession() { calls.push('end'); throw Error('end failure'); }, async closeAsync() { calls.push('close'); }, uniffiDestroy() { calls.push('session destroy'); } };
  const owner = { shutdown() { calls.push('shutdown'); }, uniffiDestroy() { calls.push('owner destroy'); } };
  const computer = new ComputerUse(session, { owner, ownsSession: true });
  await assert.rejects(computer.close(), /end failure/);
  await computer.close();
  assert.deepEqual(calls, ['end', 'close', 'session destroy', 'shutdown', 'owner destroy']);
  await assert.rejects(computer.getState(), /closed/);
});
