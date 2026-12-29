/**
 * 이전 체인(geth · Clique) 조회. 지금 노드에는 없는 옛 블록·tx 를 조회 전용 geth 에서 읽는다.
 *
 * 이 노드는 "덤"이다. 꺼져 있거나 느려도 새 체인의 화면은 평소대로 나와야 한다. 그래서
 *   - 대답을 짧게만 기다리고 (index.js 의 timeoutMs)
 *   - 연결에 실패하면 retryMs 동안은 묻지 않고 바로 실패한다 (요청마다 기다리지 않게)
 *   - 실패는 legacy_unavailable 로 따로 구분한다 (지금 노드의 고장 rpc_unavailable 과 섞이지 않게)
 *
 * Clique 블록은 miner 칸이 0x0 이고 서명자는 extraData 끝 65바이트의 서명에 들어 있다.
 * 서명에서 주소를 계산하는 일은 geth 의 clique_getSigner 가 한다.
 */
import { blockSummary, blockDetail, describeTx } from './explorer.js';

const hex = (n) => '0x' + BigInt(n).toString(16);

export class LegacyUnavailable extends Error {}

/**
 * @param rpc           { call, batch } — 이전 체인 노드
 * @param opts.headHash 이전 체인의 마지막 블록 해시. 주면 노드의 마지막 블록이 이것과 같을 때만 믿는다
 *                      (데이터가 되감겼거나 다른 체인에 잘못 연결된 노드를 옛 기록으로 보여주지 않게)
 */
export function createLegacy(rpc, { headHash = null, retryMs = 10_000, now = Date.now, log = console.error } = {}) {
  let head = null;         // 마지막 블록. 더 늘지 않는 체인이라 한 번 확인하면 다시 묻지 않는다
  let checking = null;     // 확인 중인 요청 (동시에 여러 요청이 와도 한 번만 묻는다)
  let downUntil = 0;

  async function guarded(fn) {
    if (now() < downUntil) throw new LegacyUnavailable('이전 체인 노드 연결 실패 (잠시 후 다시 시도)');
    try {
      return await fn();
    } catch (err) {
      // rpcCode 가 있으면 노드는 살아서 "그 요청은 안 된다"고 답한 것이다 → 다른 요청까지 막지 않는다
      if (err.rpcCode === undefined) {
        downUntil = now() + retryMs;
        head = null; // 다시 살아났을 때 같은 데이터인지 다시 확인한다
      }
      log('[legacy]', err.message);
      throw new LegacyUnavailable(err.message, { cause: err });
    }
  }

  async function checkHead() {
    const b = await rpc.call('eth_getBlockByNumber', ['latest', false]);
    if (!b) throw new Error('마지막 블록을 받지 못했다');
    if (headHash && b.hash.toLowerCase() !== headHash.toLowerCase()) {
      throw new Error(`마지막 블록 해시가 LEGACY_HEAD_HASH 와 다르다 (${BigInt(b.number)}번 ${b.hash})`);
    }
    const { number, hash, timestamp } = blockSummary(b);
    return { number: Number(number), hash, timestamp };
  }

  /** 이전 체인의 마지막 블록 { number, hash, timestamp } */
  async function getHead() {
    if (head) return head;
    checking ??= guarded(checkHead).finally(() => { checking = null; });
    head = await checking;
    return head;
  }

  /** 블록들과 서명자를 요청 한 번으로 받는다. 0번(제네시스)은 서명이 없다 → 생성자 null */
  async function fetchBlocks(numbers, full = false) {
    const signed = numbers.filter((n) => n > 0);
    const res = await guarded(() => rpc.batch([
      ...numbers.map((n) => ({ method: 'eth_getBlockByNumber', params: [hex(n), full] })),
      ...signed.map((n) => ({ method: 'clique_getSigner', params: [hex(n)] })),
    ]));
    const signerOf = new Map(signed.map((n, i) => [n, res[numbers.length + i]]));
    return numbers.map((n, i) => ({ raw: res[i], signer: signerOf.get(n) ?? null }));
  }

  return {
    getHead,

    /** 이미 확인한 마지막 블록. 모르면 null 을 바로 돌려주고 뒤에서 확인한다 (화면을 기다리게 하지 않는다) */
    peekHead() {
      if (!head) getHead().catch(() => {});
      return head;
    },

    /** before 보다 작은 번호부터 limit 개 (최신순). before 가 없으면 마지막 블록부터 */
    async listBlocks({ limit, before }) {
      const last = (await getHead()).number;
      const from = Math.min(before == null ? last : before - 1, last);
      const numbers = [];
      for (let n = from; n >= 0 && numbers.length < limit; n--) numbers.push(n);
      if (numbers.length === 0) return [];
      const blocks = await fetchBlocks(numbers);
      return blocks.filter((b) => b.raw).map((b) => ({ ...blockSummary(b.raw), miner: b.signer, legacy: true }));
    },

    async getBlock(number) {
      const last = (await getHead()).number;
      if (Number(number) > last) return null;
      const [{ raw, signer }] = await fetchBlocks([Number(number)]);
      return raw && { ...blockDetail(raw), miner: signer, legacy: true, isLast: Number(number) === last };
    },

    /**
     * tx 상세. geth 는 최근 약 235만 블록의 tx 만 해시로 찾아 주므로 (history.transactions 기본값)
     * 블록 번호로 블록과 영수증을 통째로 받아 그 안에서 찾는다.
     * 토큰 이름·컨트랙트 여부는 상태를 이어받은 지금 노드(chainRpc)에 묻는다.
     */
    async getTx(chainRpc, blockNumber, hash) {
      await getHead();
      const [block, receipts] = await guarded(() => rpc.batch([
        { method: 'eth_getBlockByNumber', params: [hex(blockNumber), true] },
        { method: 'eth_getBlockReceipts', params: [hex(blockNumber)] },
      ]));
      const same = (h) => h?.toLowerCase() === hash.toLowerCase();
      const tx = block?.transactions.find((t) => same(t.hash));
      const receipt = receipts?.find((r) => same(r.transactionHash));
      if (!tx || !receipt) return null;
      return { ...(await describeTx(chainRpc, { tx, receipt, block })), legacy: true };
    },
  };
}

/**
 * 이전 체인의 tx 목록 파일(JSON) → legacy_txs 에 넣을 행.
 * 파일이 이 체인의 것인지, 값이 온전한지 확인하고 틀리면 던진다 — 반만 맞는 기록을 넣지 않는다.
 */
export function parseHistory(text, chainId) {
  const data = JSON.parse(text);
  if (String(data.chainId) !== String(chainId)) throw new Error(`chainId 가 다르다 (파일 ${data.chainId}, 노드 ${chainId})`);
  const list = data.transactions;
  if (!Array.isArray(list)) throw new Error('transactions 목록이 없다');
  if (data.transactionCount != null && data.transactionCount !== list.length) {
    throw new Error(`건수가 다르다 (transactionCount ${data.transactionCount}, 실제 ${list.length})`);
  }
  const isHex = (v, digits) => typeof v === 'string' && new RegExp(`^0x[0-9a-fA-F]{${digits}}$`).test(v);
  const seen = new Set();
  const inBlock = new Map();
  return list.map((t, i) => {
    const bad = (what) => new Error(`${i}번째 tx 의 ${what} 이 올바르지 않다`);
    if (!isHex(t.hash, 64)) throw bad('hash');
    if (!isHex(t.from, 40)) throw bad('from');
    if (t.to != null && !isHex(t.to, 40)) throw bad('to');
    if (!Number.isSafeInteger(t.block) || t.block < 0) throw bad('block');
    if (!Number.isSafeInteger(t.timestamp) || t.timestamp <= 0) throw bad('timestamp');
    if (!/^\d+$/.test(String(t.value))) throw bad('value');
    const hash = t.hash.toLowerCase();
    if (seen.has(hash)) throw bad('hash (중복)');
    seen.add(hash);
    // 파일에는 블록 안 순서가 없다. 적힌 순서가 곧 블록 안 순서다
    const txIndex = inBlock.get(t.block) ?? 0;
    inBlock.set(t.block, txIndex + 1);
    return {
      hash,
      blockNumber: String(t.block),
      txIndex,
      from: t.from.toLowerCase(),
      to: t.to?.toLowerCase() ?? null,
      valueWei: String(t.value),
      timestamp: new Date(t.timestamp * 1000),
      input: t.input ?? '0x',
    };
  });
}
