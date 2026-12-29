/**
 * 블록 목록 한 페이지. 최신 블록에서 이전 체인의 0번까지 하나의 목록처럼 이어진다.
 *
 *   현재 체인의 최신 … 24시간 전  → DB (인덱서가 쌓은 것)
 *   그보다 오래된 블록 … 0번       → 지금 노드에 번호로 묻는다
 *   이전 체인의 마지막 … 0번       → 이전 체인 노드 (legacy.js). 설정돼 있을 때만
 *
 * 오래된 블록을 DB 에 쌓지 않는다 — 이전 체인만 1,500만 개가 넘는데, 한 페이지는 요청 한 번이면 받는다.
 */
import { getBlockSummaries } from './explorer.js';
import { LegacyUnavailable } from './legacy.js';

/**
 * @param cursor { legacy, before } (validate.js 의 parseBlockCursor). 없으면 최신부터
 * @returns { items, nextCursor, coverage, legacyUnavailable? }
 *          legacyUnavailable: 이전 체인의 블록이 올 자리인데 그 노드가 대답하지 않았다. 현재 체인의 블록은 그대로 준다
 */
export async function listBlocks({ rpc, store, legacy }, { limit, cursor }) {
  const coverage = await store.coverage();
  const { items, end: reached } = cursor?.legacy ? { items: [], end: null }
    : await currentBlocks(rpc, store, coverage, { limit, before: cursor?.before });
  const out = (nextCursor, extra) => ({ items, nextCursor, coverage, ...extra });

  // 받은 블록이 아니라 물어본 번호로 판단한다: 노드가 오래된 블록을 안 갖고 있어도 이전 체인으로 건너뛰지 않게
  if (reached !== null && reached !== '0') return out(reached);
  if (!legacy) return out(null);

  // 여기부터 이전 체인: 현재 체인의 0번까지 왔거나, 이전 체인 안을 넘기는 중이다
  try {
    const older = items.length < limit
      ? await legacy.listBlocks({ limit: limit - items.length, before: cursor?.legacy ? cursor.before : undefined })
      : [];
    items.push(...older);
    const end = older.at(-1);
    if (!end) return out(items.length ? `L${(await legacy.getHead()).number + 1}` : null);
    return out(end.number === '0' ? null : `L${end.number}`);
  } catch (err) {
    if (!(err instanceof LegacyUnavailable)) throw err;
    return out(null, { legacyUnavailable: true });
  }
}

/**
 * 현재 체인의 블록. DB 에 있는 것은 DB 에서, 없는 번호(보관 기간 이전)만 노드에서.
 * @returns { items, end } end: 이 페이지가 다룬 가장 작은 번호. 다룬 번호가 없으면 null
 */
async function currentBlocks(rpc, store, coverage, { limit, before }) {
  const newest = Number(coverage?.toBlock ?? BigInt(await rpc.call('eth_blockNumber')));
  const top = Math.min(before === undefined ? newest : before - 1, newest);
  const numbers = [];
  for (let n = top; n >= 0 && numbers.length < limit; n--) numbers.push(String(n));

  const stored = coverage && top >= Number(coverage.fromBlock) ? (await store.listBlocks({ limit, before })).items : [];
  const found = new Map(stored.map((b) => [b.number, b]));
  const missing = numbers.filter((n) => !found.has(n));
  let nodeDown = false;
  try {
    for (const b of await getBlockSummaries(rpc, missing)) found.set(b.number, b);
  } catch (err) {
    if (found.size === 0) throw err;
    nodeDown = true; // DB 에서 읽은 것은 보여준다. 다음 페이지에서 다시 묻는다
  }
  const items = numbers.map((n) => found.get(n)).filter(Boolean);
  return { items, end: (nodeDown ? items.at(-1).number : numbers.at(-1)) ?? null };
}
