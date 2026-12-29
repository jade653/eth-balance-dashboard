/**
 * HTTP 층. "어떤 URL 이 오면 무엇을 부르고, 결과를 어떤 상태코드로 돌려주나"만 다룬다.
 * 노드에 무엇을 물을지는 explorer.js 가 안다. 포트를 여는 건 index.js 다.
 *
 * REST 규칙 (이 API 전체에 적용)
 *   - URL 은 "자원(명사)"을 가리킨다: /txs/{hash}, /blocks/{number}, /addresses/{address}
 *     동사(getTx, search …)는 URL 에 넣지 않는다. 동작은 HTTP 메서드(GET)가 말한다.
 *   - 상태코드가 결과를 말한다:
 *       200 찾음 · 400 형식이 틀림 · 404 형식은 맞는데 없음
 *       405 경로는 있는데 메서드가 틀림 · 503 노드(RPC)나 DB 에 못 닿음 · 500 우리 버그
 *   - 에러 본문은 항상 { "error": "<코드>" } 한 가지 모양이다. 클라이언트가 분기하기 쉽다.
 *   - /v1 : 응답 모양을 깨는 변경이 필요해지면 /v2 를 새로 열고 v1 은 남겨 둔다.
 */
import { getTx, getBlock, getAddress, getTrace, getStateDiff, getTokenInfo, contractsAmong, isUnsupported } from './explorer.js';
import { isTxHash, isBlockId, isAddress, parseLimit, parseCursor, parseIndexCursor, parseBlockCursor, parsePage } from './validate.js';
import { listBlocks } from './blocklist.js';
import { LegacyUnavailable } from './legacy.js';
import { readFileSync } from 'node:fs';

/**
 * API 명세 (OpenAPI 3.0). 라우트를 더하거나 응답 모양을 바꾸면 이 파일도 같이 고친다 —
 * test/app.test.js 가 "명세의 경로 = 실제 라우트"인지 확인한다.
 * 시작할 때 한 번 읽어 둔다 (요청마다 디스크를 읽지 않게).
 */
const OPENAPI = readFileSync(new URL('./openapi.json', import.meta.url), 'utf8');

/**
 * Swagger UI. 화면 파일은 CDN(jsDelivr)에서 버전을 고정해 받는다 — 서버 이미지에 수 MB 를 싣지 않으려고.
 * 같은 도메인의 /api/v1/openapi.json 을 읽으므로 "Try it out" 이 이 서버로 바로 요청을 보낸다.
 */
const SWAGGER_UI = '5.17.14';
const DOCS_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mustsem Explorer API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@${SWAGGER_UI}/swagger-ui.css">
<style>body { margin: 0; } .swagger-ui .topbar { display: none; }</style>
</head>
<body>
<div id="swagger-ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@${SWAGGER_UI}/swagger-ui-bundle.js"></script>
<script>
  window.ui = SwaggerUIBundle({
    url: '/api/v1/openapi.json',
    dom_id: '#swagger-ui',
    deepLinking: true,          // 펼친 API 가 주소(#/토큰/listTokenHolders)에 남아 링크로 공유된다
    tryItOutEnabled: true,      // 처음부터 "Try it out" 상태 — 값만 넣고 Execute
    displayRequestDuration: true,
    defaultModelsExpandDepth: 0,
  });
</script>
</body>
</html>
`;

/** 경로 → 처리 함수 표. 새 API 는 여기에 한 줄 추가하는 것으로 끝난다. */
export const routes = [
  {
    // API 문서 (Swagger UI). /api/docs 와 /api/docs/ 둘 다
    method: 'GET',
    path: /^\/api\/docs\/?$/,
    handle: () => [200, new Raw(DOCS_HTML, { 'content-type': 'text/html; charset=utf-8' })],
  },
  {
    // 기계가 읽는 명세. Postman·코드 생성기에 이 주소를 그대로 넣으면 된다
    method: 'GET',
    path: /^\/api\/v1\/openapi\.json$/,
    handle: () => [200, new Raw(OPENAPI, { 'content-type': 'application/json; charset=utf-8' })],
  },
  {
    method: 'GET',
    path: /^\/api\/v1\/health$/,
    handle: ({ rpc, store }) => health(rpc, store),
  },
  {
    // 화면에 표시할 체인 정보. 이름·단위는 .env(CHAIN_NAME, NATIVE_SYMBOL), chainId 는 노드에서.
    // 클라이언트는 이걸 보고 "Ethereum / ETH" 같은 글자를 정한다 — 화면 코드에 체인을 박지 않는다.
    method: 'GET',
    path: /^\/api\/v1\/chain$/,
    // legacy: 이전 체인 조회를 켰으면 그 마지막 블록 (아직 못 물어봤으면 lastBlock 이 null), 안 켰으면 null.
    handle: async ({ rpc, chain, legacy }) => {
      const chainId = Number(BigInt(await rpc.call('eth_chainId')));
      return [200, {
        chainId,
        name: chain.name ?? (chainId === 1 ? 'Ethereum' : `Chain ${chainId}`),
        symbol: chain.symbol ?? 'ETH',
        legacy: legacy && legacyInfo(legacy.peekHead()),
      }];
    },
  },
  {
    // 홈 화면 통계 (DB). 24시간 tx 수, 평균 블록 시간 등
    method: 'GET',
    path: /^\/api\/v1\/stats$/,
    handle: async ({ store }) => {
      const [stats, coverage] = await Promise.all([store.stats(), store.coverage()]);
      return [200, { ...stats, coverage }];
    },
  },
  {
    // 블록 목록 (최신순, blocklist.js). 컬렉션 자원: /blocks  ↔  단건 자원: /blocks/{number}
    // 페이지: ?limit=25&cursor=<응답의 nextCursor>
    method: 'GET',
    path: /^\/api\/v1\/blocks$/,
    handle: async (ctx, _, query) => {
      const limit = parseLimit(query.get('limit'), 10, 25);
      if (limit === null) return [400, { error: 'invalid_limit' }];
      const cursor = query.has('cursor') ? parseBlockCursor(query.get('cursor')) : undefined;
      if (cursor === null) return [400, { error: 'invalid_cursor' }];
      return [200, await listBlocks(ctx, { limit, cursor })];
    },
  },
  {
    // 최신 tx 목록 (DB)
    method: 'GET',
    path: /^\/api\/v1\/txs$/,
    handle: async ({ store }, _, query) => {
      const limit = parseLimit(query.get('limit'), 10, 25);
      if (limit === null) return [400, { error: 'invalid_limit' }];
      return [200, { items: await store.latestTxs(limit) }];
    },
  },
  {
    // 블록 안의 tx 목록 (DB). 보관 범위 밖 블록이면 items 가 비고 coverage 로 범위를 알려 준다.
    method: 'GET',
    path: /^\/api\/v1\/blocks\/([^/]+)\/txs$/,
    handle: async ({ store }, [id], query) => {
      if (!isBlockId(id) || id === 'latest') return [400, { error: 'invalid_block_id' }];
      const limit = parseLimit(query.get('limit'));
      if (limit === null) return [400, { error: 'invalid_limit' }];
      let before;
      if (query.has('cursor')) {
        before = parseIndexCursor(query.get('cursor'));
        if (before === null) return [400, { error: 'invalid_cursor' }];
      }
      const [page, coverage] = await Promise.all([store.listBlockTxs(id, { limit, before }), store.coverage()]);
      return [200, { blockNumber: id, ...page, coverage }];
    },
  },
  {
    method: 'GET',
    path: /^\/api\/v1\/txs\/([^/]+)$/,
    handle: async ({ rpc, store, legacy }, [hash]) => {
      if (!isTxHash(hash)) return [400, { error: 'invalid_tx_hash' }];
      const tx = await getTx(rpc, hash);
      if (tx) return [200, tx];
      // 지금 노드에 없다 → 이전 체인의 tx 인가. 그 노드에서 못 읽으면(꺼짐, 조회를 안 켬) DB 에 남은 만큼 보여준다
      const saved = await store.legacyTx(hash);
      let unavailable = false;
      if (saved && legacy) {
        try {
          const old = await legacy.getTx(rpc, saved.blockNumber, hash);
          if (old) return [200, old];
        } catch (err) {
          if (!(err instanceof LegacyUnavailable)) throw err;
          unavailable = true;
        }
      }
      if (saved) {
        const { blockNumber, timestamp, method, from, to, valueWei } = saved;
        return [200, {
          status: 'archived', hash, blockNumber, timestamp, method, from, to, valueWei,
          transfers: await store.archivedTransfers({ txHash: hash }), ...(unavailable && { legacyUnavailable: true }),
        }];
      }
      return foundOrArchived(null, store, { txHash: hash }, ([t]) => (
        { hash, blockNumber: t.blockNumber, timestamp: t.timestamp, method: t.method }));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/v1\/blocks\/([^/]+)$/,
    handle: ({ rpc, store }, [id]) => {
      if (!isBlockId(id)) return [400, { error: 'invalid_block_id' }];
      if (id === 'latest') return found(getBlock(rpc, id));
      return foundOrArchived(getBlock(rpc, id), store, { blockNumber: id }, ([t]) => ({ number: id, timestamp: t.timestamp }));
    },
  },

  /* ── 이전 체인 (노드를 바꾸기 전의 블록) ─────────────────────────────── */
  {
    // 블록 번호가 현재 체인과 겹치므로 경로를 따로 둔다. tx 는 해시가 겹치지 않아 /txs/{hash} 하나로 찾는다
    method: 'GET',
    path: /^\/api\/v1\/legacy\/blocks\/([^/]+)$/,
    handle: ({ legacy }, [id]) => {
      if (!isBlockId(id) || id === 'latest') return [400, { error: 'invalid_block_id' }];
      return found(legacy ? legacy.getBlock(id) : null);
    },
  },
  {
    method: 'GET',
    path: /^\/api\/v1\/legacy\/blocks\/([^/]+)\/txs$/,
    handle: async ({ store }, [id], query) => {
      if (!isBlockId(id) || id === 'latest') return [400, { error: 'invalid_block_id' }];
      const limit = parseLimit(query.get('limit'));
      if (limit === null) return [400, { error: 'invalid_limit' }];
      const before = query.has('cursor') ? parseIndexCursor(query.get('cursor')) : undefined;
      if (before === null) return [400, { error: 'invalid_cursor' }];
      return [200, { blockNumber: id, ...(await store.listLegacyBlockTxs(id, { limit, before })) }];
    },
  },

  {
    method: 'GET',
    path: /^\/api\/v1\/addresses\/([^/]+)$/,
    handle: ({ rpc }, [address]) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      return found(getAddress(rpc, address));
    },
  },
  {
    // 주소의 tx 목록. 노드가 아니라 DB(인덱서가 쌓은 것)에서 읽는다.
    // 하위 자원: "주소 X 의 tx 들" → /addresses/X/txs
    // 페이지: ?limit=25&cursor=<응답의 nextCursor>
    method: 'GET',
    path: /^\/api\/v1\/addresses\/([^/]+)\/txs$/,
    handle: async ({ store }, [address], query) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      const limit = parseLimit(query.get('limit'));
      if (limit === null) return [400, { error: 'invalid_limit' }];
      const cursor = query.has('cursor') ? parseCursor(query.get('cursor')) : undefined;
      if (cursor === null) return [400, { error: 'invalid_cursor' }];

      const [page, coverage, legacyTxs] = await Promise.all([
        store.listAddressTxs(address, { limit, before: cursor }),
        store.coverage(),
        store.hasLegacyTxs(),
      ]);
      // coverage: "DB 에 이 범위만 있다". 목록이 비어 있어도 '없음'이 아니라 '이 기간엔 없음'이다.
      // legacyTxs: 이전 체인의 tx 목록도 들어 있나 (기간과 상관없이 전부)
      return [200, { address, ...page, coverage, legacyTxs }];
    },
  },
  {
    // 내부 트랜잭션 (trace). 노드가 debug API 를 열어 두지 않았으면 501 — 고장(503)이 아니라 "이 노드로는 불가"
    method: 'GET',
    path: /^\/api\/v1\/txs\/([^/]+)\/trace$/,
    handle: ({ rpc }, [hash]) => {
      if (!isTxHash(hash)) return [400, { error: 'invalid_tx_hash' }];
      return traced(getTrace(rpc, hash));
    },
  },
  {
    // 상태 변화 (prestateTracer diff)
    method: 'GET',
    path: /^\/api\/v1\/txs\/([^/]+)\/state$/,
    handle: ({ rpc }, [hash]) => {
      if (!isTxHash(hash)) return [400, { error: 'invalid_tx_hash' }];
      return traced(getStateDiff(rpc, hash));
    },
  },

  /* ── 토큰 (홀더 추적) ───────────────────────────────────────────────── */
  {
    // 추적 중인 토큰 목록 (worker 의 TOKENS 설정). 홀더 수 많은 순
    method: 'GET',
    path: /^\/api\/v1\/tokens$/,
    handle: async ({ rpc, store }) => {
      const [items, head] = await Promise.all([store.listTokens(), rpc.call('eth_blockNumber')]);
      return [200, { items, head: BigInt(head).toString() }];
    },
  },
  {
    // 토큰 개요: 이름·심볼·소수점·총발행량은 노드에서 지금 값, 홀더 수·전송 수·수집 진행은 DB 에서.
    // 추적 대상이 아닌 ERC-20 도 개요는 보여준다 (tracked=false). DB 가 죽어 있으면 tracked=null.
    method: 'GET',
    path: /^\/api\/v1\/tokens\/([^/]+)$/,
    handle: async ({ rpc, store }, [address]) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      const [info, row, head] = await Promise.all([
        getTokenInfo(rpc, address),
        store.getToken(address).catch(() => undefined),
        rpc.call('eth_blockNumber'),
      ]);
      if (!info && !row) return [404, { error: 'not_found' }];
      return [200, {
        address: address.toLowerCase(),
        name: info?.name ?? row?.name ?? null,
        symbol: info?.symbol ?? row?.symbol ?? null,
        decimals: info?.decimals ?? row?.decimals ?? null,
        totalSupply: info?.totalSupply ?? null,
        tracked: row === undefined ? null : !!row,
        holders: row?.holders ?? null,
        transfers: row?.transfers ?? null,
        startBlock: row?.startBlock ?? null,
        syncedBlock: row?.syncedBlock ?? null,
        head: BigInt(head).toString(),
      }];
    },
  },
  {
    // 홀더 순위. ?page=1&limit=50 (Etherscan 처럼 페이지 번호로 넘긴다)
    method: 'GET',
    path: /^\/api\/v1\/tokens\/([^/]+)\/holders$/,
    handle: async ({ rpc, store }, [address], query) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      const limit = parseLimit(query.get('limit'), 50, 100);
      if (limit === null) return [400, { error: 'invalid_limit' }];
      const page = parsePage(query.get('page'));
      if (page === null) return [400, { error: 'invalid_page' }];
      const token = await store.getToken(address);
      if (!token) return [404, { error: 'not_tracked' }];
      const items = await store.tokenHolders(address, { limit, offset: (page - 1) * limit });
      // 컨트랙트 표시는 덤이다. 노드가 대답을 못 해도 표는 보여준다
      const contracts = new Set(await contractsAmong(rpc, items.map((x) => x.address)).catch(() => []));
      return [200, {
        items: items.map((x) => ({ ...x, isContract: contracts.has(x.address) })),
        page,
        limit,
        total: token.holders,
        totalPages: Math.max(1, Math.ceil(token.holders / limit)),
        syncedBlock: token.syncedBlock,
      }];
    },
  },
  {
    // 홀더 분포 요약 (상위 N 명 비중, 지니 계수, 보유량 구간)
    method: 'GET',
    path: /^\/api\/v1\/tokens\/([^/]+)\/holders\/summary$/,
    handle: async ({ store }, [address]) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      if (!(await store.getToken(address))) return [404, { error: 'not_tracked' }];
      return [200, await store.tokenHolderSummary(address)];
    },
  },
  {
    // 전체 홀더 CSV (순위, 주소, 잔액 정수, 잔액 소수점 적용)
    method: 'GET',
    path: /^\/api\/v1\/tokens\/([^/]+)\/holders\.csv$/,
    handle: async ({ store }, [address]) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      const token = await store.getToken(address);
      if (!token) return [404, { error: 'not_tracked' }];
      const rows = await store.allTokenHolders(address);
      const lines = ['rank,address,balance_raw,balance'];
      for (const r of rows) lines.push(`${r.rank},${r.address},${r.balance},${withDecimals(r.balance, token.decimals ?? 0)}`);
      const name = (token.symbol ?? 'token').replace(/[^\w.-]/g, '_');
      return [200, new Raw(lines.join('\n') + '\n', {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${name}-holders-${token.syncedBlock ?? 0}.csv"`,
      })];
    },
  },
  {
    // 토큰 전송 목록 (최신순). ?holder=0x… 를 주면 그 주소가 보내거나 받은 것만 + 그 주소의 잔액
    method: 'GET',
    path: /^\/api\/v1\/tokens\/([^/]+)\/transfers$/,
    handle: async ({ store }, [address], query) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      const limit = parseLimit(query.get('limit'));
      if (limit === null) return [400, { error: 'invalid_limit' }];
      const cursor = query.has('cursor') ? parseCursor(query.get('cursor')) : undefined;
      if (cursor === null) return [400, { error: 'invalid_cursor' }];
      const holder = query.get('holder') ?? undefined;
      if (holder !== undefined && !isAddress(holder)) return [400, { error: 'invalid_address' }];
      const token = await store.getToken(address);
      if (!token) return [404, { error: 'not_tracked' }];
      const [page, holderBalance] = await Promise.all([
        store.listTokenTransfers({ token: address, holder, limit, before: cursor }),
        holder ? store.tokenBalanceOf(address, holder) : undefined,
      ]);
      return [200, { ...page, holder: holder?.toLowerCase(), holderBalance, total: token.transfers, syncedBlock: token.syncedBlock }];
    },
  },
  {
    // 주소가 가진 (추적 중인) 토큰 잔액
    method: 'GET',
    path: /^\/api\/v1\/addresses\/([^/]+)\/tokens$/,
    handle: async ({ store }, [address]) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      return [200, { address, items: await store.addressTokenBalances(address) }];
    },
  },
  {
    // 주소의 토큰 전송 (추적 중인 모든 토큰). Etherscan 주소 페이지의 "Token Transfers (ERC-20)"
    method: 'GET',
    path: /^\/api\/v1\/addresses\/([^/]+)\/token-transfers$/,
    handle: async ({ store }, [address], query) => {
      if (!isAddress(address)) return [400, { error: 'invalid_address' }];
      const limit = parseLimit(query.get('limit'));
      if (limit === null) return [400, { error: 'invalid_limit' }];
      const cursor = query.has('cursor') ? parseCursor(query.get('cursor')) : undefined;
      if (cursor === null) return [400, { error: 'invalid_cursor' }];
      return [200, { address, ...(await store.listTokenTransfers({ holder: address, limit, before: cursor })) }];
    },
  },
];

/** "1234567", 6 → "1.234567" (CSV 용. 화면 표시는 클라이언트의 formatUnits) */
function withDecimals(raw, decimals) {
  if (!decimals) return raw;
  const s = raw.padStart(decimals + 1, '0');
  const frac = s.slice(-decimals).replace(/0+$/, '');
  return frac ? `${s.slice(0, -decimals)}.${frac}` : s.slice(0, -decimals);
}

/** JSON 이 아닌 응답 (CSV 등). handle 이 [200, new Raw(text, headers)] 로 돌려준다 */
class Raw {
  constructor(text, headers) {
    this.text = text;
    this.headers = headers;
  }
}

/** /chain 의 legacy 칸. 화면이 두 체인의 경계를 잇는 데 쓴다 */
const legacyInfo = (head) => ({ lastBlock: head?.number ?? null, lastHash: head?.hash ?? null, lastTime: head?.timestamp ?? null });

/** 트레이스 결과: null → 404, 노드가 debug API 를 지원하지 않음 → 501 */
async function traced(promise) {
  try {
    return await found(promise);
  } catch (err) {
    if (isUnsupported(err)) return [501, { error: 'trace_unsupported' }];
    throw err;
  }
}

/** explorer 함수의 결과가 null 이면 404, 아니면 200 */
async function found(promise) {
  const data = await promise;
  return data === null ? [404, { error: 'not_found' }] : [200, data];
}

/**
 * 노드에 없으면 DB 에 남은 토큰 전송을 찾는다. 있으면 200 { status: 'archived', …, transfers }, 거기도 없으면 404.
 *
 * 노드를 "상태만 옮긴 새 체인"으로 바꾸면 예전 tx·블록은 노드에서 사라진다. 그래도 토큰 전송 목록에는
 * 예전 기록이 남아 있으므로, 거기서 눌러 들어온 tx·블록은 저장해 둔 만큼 보여준다.
 */
async function foundOrArchived(promise, store, query, describe) {
  const res = await found(promise);
  if (res[0] !== 404) return res;
  const transfers = await store.archivedTransfers(query);
  return transfers.length ? [200, { status: 'archived', ...describe(transfers), transfers }] : res;
}

async function health(rpc, store) {
  const [chainIdHex, blockHex] = await rpc.batch([
    { method: 'eth_chainId' },
    { method: 'eth_blockNumber' },
  ]);
  const block = BigInt(blockHex);
  // 인덱서 상태는 덤이다. DB 가 죽어 있어도 health 자체(=RPC 조회 가능)는 성공으로 둔다.
  const coverage = await store.coverage().catch(() => null);
  return [200, {
    ok: true,
    chainId: Number(BigInt(chainIdHex)),
    block: block.toString(),
    indexer: coverage && { ...coverage, lag: (block - BigInt(coverage.toBlock)).toString() },
  }];
}

/**
 * "바깥(노드·DB)이 실패한 것"과 "우리 코드가 틀린 것"을 구분하기 위한 표시.
 * 앞의 것은 503(잠시 후 다시), 뒤의 것은 500(고쳐야 함)이다.
 * rpc·store 를 한 겹 감싸서, 거기서 나온 에러에만 표시(code)를 붙인다.
 */
class UpstreamError extends Error {
  constructor(code, cause) {
    super(cause.message, { cause });
    this.code = code;
  }
}

/** obj 의 모든 함수를 감싸서, 실패하면 UpstreamError(code) 로 바꿔 던지게 한다 */
function markUpstream(obj, code) {
  return Object.fromEntries(
    Object.entries(obj)
      .filter(([, fn]) => typeof fn === 'function')
      .map(([name, fn]) => [
        name,
        (...args) => fn.apply(obj, args).catch((err) => { throw new UpstreamError(code, err); }),
      ]),
  );
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

/**
 * @param deps.rpc   { call, batch }               — 이더리움 노드
 * @param deps.store createStore() 의 결과 (DB)     — 테스트에서는 둘 다 가짜를 넣는다
 * @param deps.legacy createLegacy() 의 결과 (이전 체인 노드). 없으면 이전 체인 조회를 끈다
 */
export function createApp({ rpc, store, chain = {}, legacy = null }) {
  const ctx = {
    chain,
    legacy,
    rpc: markUpstream({ call: rpc.call.bind(rpc), batch: rpc.batch.bind(rpc) }, 'rpc_unavailable'),
    store: markUpstream(store, 'db_unavailable'),
  };

  return async function handler(req, res) {
    // Host 헤더를 믿지 않는다. 경로만 필요하므로 고정된 base 로 파싱한다.
    const url = new URL(req.url, 'http://localhost');

    const matches = routes
      .map((r) => ({ route: r, m: url.pathname.match(r.path) }))
      .filter((x) => x.m);

    if (matches.length === 0) return sendJson(res, 404, { error: 'not_found' });

    const hit = matches.find((x) => x.route.method === req.method);
    if (!hit) {
      res.setHeader('allow', [...new Set(matches.map((x) => x.route.method))].join(', '));
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    try {
      const params = hit.m.slice(1).map(decodeURIComponent);
      const [status, body] = await hit.route.handle(ctx, params, url.searchParams);
      if (body instanceof Raw) {
        res.writeHead(status, { ...body.headers, 'cache-control': 'no-store' });
        return res.end(body.text);
      }
      return sendJson(res, status, body);
    } catch (err) {
      if (err instanceof UpstreamError) {
        // 원문에는 RPC URL(=API 키)이 섞일 수 있으므로 로그에만 남긴다
        console.error(`[${err.code} ${url.pathname}]`, err.message);
        return sendJson(res, 503, { error: err.code });
      }
      if (err instanceof LegacyUnavailable) return sendJson(res, 503, { error: 'legacy_unavailable' });
      if (err instanceof URIError) return sendJson(res, 400, { error: 'bad_request' });
      console.error(`[${req.method} ${url.pathname}]`, err);
      return sendJson(res, 500, { error: 'internal_error' });
    }
  };
}
