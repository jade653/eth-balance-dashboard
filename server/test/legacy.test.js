/**
 * 이전 체인 조회 (legacy.js · blocklist.js · /legacy/*). 두 노드 모두 가짜 응답을 쓴다.
 * 현재 체인: 0 ~ 99번, DB 에는 90 ~ 99번만.  이전 체인: 0 ~ 1000번.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { createLegacy, parseHistory, LegacyUnavailable } from '../src/legacy.js';
import { parseBlockCursor, parseCursor } from '../src/validate.js';

const ZERO = '0x' + '0'.repeat(40);
const SIGNER = '0x' + '5a'.repeat(20);
const A = '0x' + '11'.repeat(20);
const B = '0x' + '22'.repeat(20);
const OLD_TX = '0x' + 'dd'.repeat(32);
const hex = (n) => '0x' + BigInt(n).toString(16);
const hash = (tag, n) => '0x' + (tag + BigInt(n).toString(16)).padStart(64, '0');

const tx = {
  hash: OLD_TX, from: A, to: B, value: '0x1', nonce: '0x7', gas: '0x5208', gasPrice: '0x3b9aca00', type: '0x0',
  input: '0x', blockNumber: hex(500), transactionIndex: '0x0',
};
const receipt = { transactionHash: OLD_TX, status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', contractAddress: null, logs: [] };

const block = (tag, n, miner, txs = []) => ({
  number: hex(n), hash: hash(tag, n), parentHash: n === 0 ? '0x' + '0'.repeat(64) : hash(tag, n - 1),
  timestamp: n === 0 ? '0x0' : hex(1_700_000_000 + n), miner, gasUsed: '0x0', gasLimit: '0x1c9c380', baseFeePerGas: '0x7', transactions: txs,
});

let nowCalls;   // 지금 노드가 받은 호출
let oldCalls;   // 이전 노드가 받은 호출
let nowDown;
let nowPruned;  // 지금 노드가 이 번호 이하의 블록을 갖고 있지 않다
let oldDown;
let clock;

const node = (answer, calls, down) => ({
  async call(method, params = []) { return (await this.batch([{ method, params }]))[0]; },
  async batch(list) {
    if (down()) throw new Error('connect ECONNREFUSED http://secret-host:8545');
    calls().push(...list.map((c) => c.method));
    return list.map((c) => answer(c.method, ...(c.params ?? [])));
  },
});

const nowNode = node((method, id) => {
  if (method === 'eth_blockNumber') return hex(99);
  if (method === 'eth_chainId') return hex(7601);
  if (method === 'eth_getCode') return '0x';
  if (method === 'eth_call') return '0x';
  if (method.startsWith('eth_getTransaction')) return null;
  if (method === 'eth_getBlockByNumber') return Number(id) > 99 || Number(id) <= nowPruned ? null : block('b', Number(id), Number(id) ? A : ZERO);
  throw new Error(method);
}, () => nowCalls, () => nowDown);

const oldNode = node((method, id, full) => {
  const n = id === 'latest' ? 1000 : Number(id);
  if (method === 'eth_getBlockByNumber') return n > 1000 ? null : block('a', n, ZERO, n === 500 ? [full ? tx : OLD_TX] : []);
  if (method === 'eth_getBlockReceipts') return n === 500 ? [receipt] : [];
  if (method === 'clique_getSigner') {
    if (n === 0) throw new Error('recovery failed'); // 진짜 geth 도 0번은 서명이 없어 에러다
    return SIGNER;
  }
  throw new Error(method);
}, () => oldCalls, () => oldDown);

const coverage = { fromBlock: '90', toBlock: '99', fromTime: 'a', toTime: 'b' };
let archived;
const SAVED = { hash: OLD_TX, blockNumber: '500', txIndex: 0, timestamp: 't', method: '0x', from: A, to: B, valueWei: '1', legacy: true };
const store = {
  coverage: async () => coverage,
  listBlocks: async ({ limit, before = Infinity }) => {
    const all = [];
    for (let n = Math.min(99, before - 1); n >= 90; n--) all.push({ number: String(n), from: 'db' });
    return { items: all.slice(0, limit), nextCursor: null };
  },
  legacyTx: async (h) => (h === OLD_TX ? SAVED : null),
  listLegacyBlockTxs: async (n, opts) => ({ items: [{ n, opts }], nextCursor: null }),
  archivedTransfers: async () => archived,
};

const HEAD_HASH = hash('a', 1000);
const newLegacy = (opts) => createLegacy(oldNode, { headHash: HEAD_HASH, retryMs: 10_000, now: () => clock, log: () => {}, ...opts });
let app;
let server;
let base;
const get = async (path) => {
  const res = await fetch(`${base}/api/v1${path}`);
  return [res.status, await res.json()];
};
const numbers = (page) => page.items.map((b) => (b.legacy ? 'L' : '') + b.number);

before(async () => {
  server = http.createServer((req, res) => app(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  nowCalls = []; oldCalls = []; nowDown = false; nowPruned = -1; oldDown = false; clock = 0; archived = [];
  app = createApp({ rpc: nowNode, store, legacy: newLegacy() });
});

/* ── 커서 ───────────────────────────────────────────────────────────────── */

test('커서: L 이 붙으면 이전 체인의 블록 번호다', () => {
  assert.deepEqual(parseBlockCursor('25'), { legacy: false, before: 25 });
  assert.deepEqual(parseBlockCursor('L25'), { legacy: true, before: 25 });
  assert.deepEqual(parseCursor('17-3'), [1, '17', 3]);
  assert.deepEqual(parseCursor('L17-3'), [0, '17', 3]);
  for (const bad of ['L', 'L0', 'l5', 'LL5', '5L', 'L-1', '', "L5'", 'L1234567890123456']) assert.equal(parseBlockCursor(bad), null, bad);
  for (const bad of ['L-1', 'l1-1', 'L1', '1-L1']) assert.equal(parseCursor(bad), null, bad);
});

/* ── 블록 목록 ──────────────────────────────────────────────────────────── */

test('첫 페이지는 DB 만 쓴다 (노드에 묻지 않는다)', async () => {
  const [status, page] = await get('/blocks?limit=5');
  assert.equal(status, 200);
  assert.deepEqual(numbers(page), ['99', '98', '97', '96', '95']);
  assert.equal(page.nextCursor, '95');
  assert.deepEqual([nowCalls, oldCalls], [[], []]);
});

test('보관 기간보다 오래된 블록은 지금 노드에서 이어진다', async () => {
  const [, page] = await get('/blocks?limit=5&cursor=92');
  assert.deepEqual(numbers(page), ['91', '90', '89', '88', '87']);
  assert.deepEqual(page.items.map((b) => b.from ?? 'node'), ['db', 'db', 'node', 'node', 'node']);
  assert.equal(nowCalls.length, 3); // DB 에 없는 것만 묻는다
});

test('끝까지 넘기면 두 체인의 모든 블록이 빠짐·겹침 없이 한 번씩 나온다', async () => {
  for (const limit of [25, 7]) {
    const seen = [];
    let cursor = null;
    do {
      const [status, page] = await get(`/blocks?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(status, 200);
      assert.ok(page.items.length === limit || page.nextCursor === null, '중간 페이지는 꽉 찬다');
      seen.push(...numbers(page));
      cursor = page.nextCursor;
    } while (cursor);
    const want = [...Array.from({ length: 100 }, (_, i) => String(99 - i)), ...Array.from({ length: 1001 }, (_, i) => `L${1000 - i}`)];
    assert.deepEqual(seen, want);
  }
});

test('현재 체인의 0번에서 페이지가 딱 끝나면 다음은 이전 체인의 마지막 블록', async () => {
  const [, page] = await get('/blocks?limit=10&cursor=10');
  assert.equal(page.items.at(-1).number, '0');
  assert.equal(page.nextCursor, 'L1001');
  assert.deepEqual(numbers((await get('/blocks?limit=2&cursor=L1001'))[1]), ['L1000', 'L999']);
});

test('제네시스 블록의 시각은 1970년이 아니라 null, 이전 체인의 생성자는 서명에서 (0번은 없음)', async () => {
  const [, page] = await get('/blocks?limit=2&cursor=L2');
  assert.deepEqual(page.items.map((b) => [b.number, b.timestamp === null, b.miner]), [['1', false, SIGNER], ['0', true, null]]);
  assert.equal(page.nextCursor, null);
  assert.equal((await get('/blocks/0'))[1].timestamp, null);
  assert.equal((await get('/blocks/0'))[1].parentHash, '0x' + '0'.repeat(64)); // 부모 해시는 그대로
});

test('이전 체인 노드가 꺼져도 현재 체인의 블록은 나온다', async () => {
  oldDown = true;
  const [status, page] = await get('/blocks?limit=10&cursor=5');
  assert.equal(status, 200);
  assert.deepEqual(numbers(page), ['4', '3', '2', '1', '0']);
  assert.deepEqual([page.nextCursor, page.legacyUnavailable], [null, true]);
  assert.equal((await get('/blocks?limit=5'))[1].legacyUnavailable, undefined); // 경계가 아닌 페이지는 모른다
  assert.deepEqual((await get('/blocks?limit=5&cursor=L10'))[1], { items: [], nextCursor: null, coverage, legacyUnavailable: true });
});

test('이전 체인을 켜지 않으면 현재 체인의 0번에서 끝난다', async () => {
  app = createApp({ rpc: nowNode, store });
  const [, page] = await get('/blocks?limit=10&cursor=5');
  assert.deepEqual([page.items.length, page.nextCursor, page.legacyUnavailable], [5, null, undefined]);
  assert.equal((await get('/legacy/blocks/5'))[0], 404);
  // 조회를 껐어도 주소 화면의 옛 tx 는 눌러볼 수 있다 (DB 에 남은 만큼)
  assert.deepEqual(await get(`/txs/${OLD_TX}`), [200, { status: 'archived', hash: OLD_TX, blockNumber: '500', timestamp: 't', method: '0x', from: A, to: B, valueWei: '1', transfers: [] }]);
  assert.equal((await get('/chain'))[1].legacy, null);
});

test('지금 노드에 오래된 블록이 없어도 이전 체인으로 건너뛰지 않는다', async () => {
  nowPruned = 50;
  const [, half] = await get('/blocks?limit=5&cursor=53');
  assert.deepEqual([numbers(half), half.nextCursor], [['52', '51'], '48']);
  const [, none] = await get('/blocks?limit=5&cursor=48');
  assert.deepEqual([none.items, none.nextCursor], [[], '43']);
  assert.deepEqual(numbers((await get('/blocks?limit=5&cursor=3'))[1]), ['L1000', 'L999', 'L998', 'L997', 'L996']); // 0번까지 다 물어봤다
});

test('지금 노드가 끊겨도 DB 에 있는 블록은 보여주고, 다음 페이지에서 다시 묻는다', async () => {
  nowDown = true;
  const [status, page] = await get('/blocks?limit=5&cursor=92');
  assert.deepEqual([status, numbers(page), page.nextCursor], [200, ['91', '90'], '90']);
  assert.deepEqual(await get('/blocks?limit=5&cursor=90'), [503, { error: 'rpc_unavailable' }]);
});

/* ── 블록·tx 상세 ───────────────────────────────────────────────────────── */

test('GET /legacy/blocks/{n}: 지금 블록과 같은 항목 + legacy 표시', async () => {
  const [status, b] = await get('/legacy/blocks/500');
  assert.equal(status, 200);
  const now = (await get('/blocks/50'))[1];
  assert.deepEqual(Object.keys(b).filter((k) => !['legacy', 'isLast'].includes(k)).sort(), Object.keys(now).sort());
  assert.deepEqual([b.number, b.miner, b.txCount, b.transactions, b.legacy, b.isLast], ['500', SIGNER, 1, [OLD_TX], true, false]);
  assert.equal((await get('/legacy/blocks/1000'))[1].isLast, true);
  assert.equal((await get('/legacy/blocks/0'))[1].miner, null);
  assert.equal((await get('/legacy/blocks/1001'))[0], 404);
  for (const bad of ['latest', '0x10', '01', 'abc']) assert.equal((await get(`/legacy/blocks/${bad}`))[0], 400, bad);
});

test('GET /legacy/blocks/{n}/txs 는 DB 에서. 노드가 꺼져도 나온다', async () => {
  oldDown = true;
  const [status, page] = await get('/legacy/blocks/500/txs?limit=3&cursor=2');
  assert.equal(status, 200);
  assert.deepEqual(page, { blockNumber: '500', items: [{ n: '500', opts: { limit: 3, before: 2 } }], nextCursor: null });
  assert.equal((await get('/legacy/blocks/latest/txs'))[0], 400);
  assert.equal((await get('/legacy/blocks/5/txs?cursor=x'))[0], 400);
});

test('GET /txs/{hash}: 지금 노드에 없으면 이전 체인에서 블록 번호로 찾는다', async () => {
  const [status, t] = await get(`/txs/${OLD_TX}`);
  assert.equal(status, 200);
  assert.deepEqual([t.legacy, t.blockNumber, t.nonce, t.gasPriceWei, t.feeWei, t.status, t.position],
    [true, '500', '7', '1000000000', '21000000000000', 'success', '0']);
  assert.ok(oldCalls.includes('eth_getBlockReceipts'));
  assert.ok(!oldCalls.includes('eth_getTransactionByHash')); // 오래된 tx 는 해시 색인이 없다
  assert.equal((await get('/txs/0x' + 'ee'.repeat(32)))[0], 404);
});

test('이전 체인 노드가 꺼진 상세 조회 → 503 legacy_unavailable (주소는 숨긴다). tx 는 DB 에 남은 만큼', async () => {
  oldDown = true;
  assert.deepEqual(await get('/legacy/blocks/500'), [503, { error: 'legacy_unavailable' }]);
  assert.equal((await get('/blocks/50'))[0], 200);
  archived = [{ blockNumber: '500', timestamp: 't', method: '0x' }];
  const [status, t] = await get(`/txs/${OLD_TX}`);
  assert.deepEqual([status, t.status, t.legacyUnavailable, t.from, t.valueWei, t.transfers.length], [200, 'archived', true, A, '1', 1]);
});

test('지금 노드가 꺼진 것은 rpc_unavailable 그대로', async () => {
  nowDown = true;
  assert.deepEqual(await get('/blocks/50'), [503, { error: 'rpc_unavailable' }]);
  assert.equal((await get('/legacy/blocks/500'))[0], 200);
});

/* ── 노드 상태 ──────────────────────────────────────────────────────────── */

test('GET /chain: 이전 체인의 마지막 블록. 노드가 꺼져 있어도 기다리지 않고 null', async () => {
  await get('/legacy/blocks/1');
  assert.deepEqual((await get('/chain'))[1].legacy, { lastBlock: 1000, lastHash: HEAD_HASH, lastTime: new Date(1_700_001_000_000).toISOString() });
  oldDown = true;
  app = createApp({ rpc: nowNode, store, legacy: newLegacy() });
  assert.deepEqual((await get('/chain'))[1].legacy, { lastBlock: null, lastHash: null, lastTime: null });
});

test('한 번 실패하면 잠시 묻지 않고, 시간이 지나면 다시 붙는다', async () => {
  let tries = 0;
  const legacy = createLegacy({
    call: async () => { tries += 1; if (tries === 1) throw new Error('timeout'); return block('a', 1000, ZERO); },
  }, { retryMs: 10_000, now: () => clock, log: () => {} });
  await assert.rejects(legacy.getHead(), LegacyUnavailable);
  await assert.rejects(legacy.getHead(), LegacyUnavailable);
  assert.equal(tries, 1);
  clock = 10_000;
  assert.equal((await legacy.getHead()).number, 1000);
});

test('노드가 살아서 에러로 답한 요청은 그 요청만 실패한다 (다른 옛 블록은 계속 보인다)', async () => {
  const legacy = createLegacy({
    call: oldNode.call.bind(oldNode),
    batch: async (list) => {
      if (list[0].params[0] === hex(7)) throw Object.assign(new Error('clique_getSigner: bad'), { rpcCode: -32000 });
      return oldNode.batch(list);
    },
  }, { retryMs: 10_000, now: () => clock, log: () => {} });
  await assert.rejects(legacy.getBlock('7'), LegacyUnavailable);
  assert.equal((await legacy.getBlock('8')).number, '8');
});

test('마지막 블록의 해시가 다르면 (되감긴 데이터, 다른 체인) 쓰지 않는다', async () => {
  app = createApp({ rpc: nowNode, store, legacy: newLegacy({ headHash: hash('a', 1001) }) });
  assert.deepEqual(await get('/legacy/blocks/500'), [503, { error: 'legacy_unavailable' }]);
});

/* ── tx 목록 파일 ───────────────────────────────────────────────────────── */

const row = (over) => ({ block: 5, hash: OLD_TX, from: A.replace('11', 'Aa'), to: null, value: '12345678901234567890', input: '0xa9059cbb00', timestamp: 1_700_000_000, ...over });
const file = (txs, over) => JSON.stringify({ chainId: 7601, transactionCount: txs.length, transactions: txs, ...over });

test('parseHistory: 주소는 소문자로, 금액은 문자열 그대로, 같은 블록 안은 적힌 순서로', () => {
  const got = parseHistory(file([row(), row({ hash: hash('e', 1) })]), '7601');
  assert.deepEqual(got.map((t) => [t.blockNumber, t.txIndex, t.to, t.valueWei]), [['5', 0, null, '12345678901234567890'], ['5', 1, null, '12345678901234567890']]);
  assert.equal(got[0].from, got[0].from.toLowerCase());
  assert.equal(got[0].timestamp.toISOString(), '2023-11-14T22:13:20.000Z');
});

test('parseHistory: 다른 체인의 파일이나 깨진 값은 통째로 거절한다', () => {
  assert.throws(() => parseHistory(file([row()], { chainId: 1 }), '7601'), /chainId/);
  assert.throws(() => parseHistory(file([row()], { transactionCount: 371 }), '7601'), /건수/);
  assert.throws(() => parseHistory(file([row(), row()]), '7601'), /중복/);
  for (const over of [{ hash: '0x1' }, { from: null }, { to: '0x1' }, { block: '5' }, { timestamp: 0 }, { value: '0x10' }, { value: '-1' }]) {
    assert.throws(() => parseHistory(file([row(over)]), '7601'), /올바르지 않다/, JSON.stringify(over));
  }
});
