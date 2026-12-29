import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatInteger, weiToEth, formatUnits, shortHex, routeForQuery, blockPager } from '../public/js/format.js';

test('routeForQuery: 입력 모양으로 화면을 고른다', () => {
  const tx = '0x' + 'ab'.repeat(32);
  const addr = '0x' + 'cd'.repeat(20);
  assert.equal(routeForQuery(` ${tx} `), `#/tx/${tx}`);
  assert.equal(routeForQuery(addr), `#/address/${addr}`);
  assert.equal(routeForQuery('23,272,543'), '#/block/23272543');
  assert.equal(routeForQuery('007'), '#/block/7');
  assert.equal(routeForQuery('latest'), '#/block/latest');
  for (const bad of ['', 'hello', '0x1234', '-1', null]) assert.equal(routeForQuery(bad), null, String(bad));
});

test('formatInteger: 세 자리마다 쉼표', () => {
  assert.equal(formatInteger('0'), '0');
  assert.equal(formatInteger('999'), '999');
  assert.equal(formatInteger('1000'), '1,000');
  assert.equal(formatInteger('23272543'), '23,272,543');
});

test('formatInteger: 정수 문자열이 아니면 던진다', () => {
  for (const bad of ['', '-1', '1.5', '0x10', 'abc']) {
    assert.throws(() => formatInteger(bad), TypeError, bad);
  }
});

test('weiToEth: 기본 변환과 꼬리 0 제거', () => {
  assert.equal(weiToEth('0'), '0');
  assert.equal(weiToEth('1000000000000000000'), '1');
  assert.equal(weiToEth('1500000000000000000'), '1.5');
  assert.equal(weiToEth('1'), '0');                 // 1 wei 는 소수 6자리 아래라 0
  assert.equal(weiToEth('1', 18), '0.000000000000000001');
});

test('weiToEth: Number 로는 뭉개지는 큰 값도 정확하다', () => {
  // WETH 컨트랙트 수준의 잔액. Number(…)/1e18 로 계산하면 끝자리가 틀어진다.
  assert.equal(weiToEth('2841337123456789012345678', 18), '2,841,337.123456789012345678');
});

test('weiToEth: 반올림하지 않고 자른다', () => {
  assert.equal(weiToEth('1999999999999999999'), '1.999999'); // 반올림이면 2 가 된다
});

test('shortHex: 앞뒤만 남긴다', () => {
  const tx = '0x' + 'ab'.repeat(32);
  assert.equal(shortHex(tx), '0xababab…ababab');
  assert.equal(shortHex('0x1234'), '0x1234');      // 짧으면 그대로
});

import { timeAgo, methodLabel, percent } from '../public/js/format.js';

test('timeAgo: 초·분·시간·일', () => {
  const now = Date.parse('2026-11-05T12:00:00Z');
  assert.equal(timeAgo('2026-11-05T11:59:48Z', now), '12초 전');
  assert.equal(timeAgo('2026-11-05T11:57:00Z', now), '3분 전');
  assert.equal(timeAgo('2026-11-05T09:30:00Z', now), '2시간 30분 전');
  assert.equal(timeAgo('2026-11-03T12:00:00Z', now), '2일 전');
  assert.equal(timeAgo('2026-11-05T12:00:05Z', now), '0초 전'); // 시계가 살짝 앞서도 음수 안 됨
});

test('methodLabel: 아는 선택자는 이름, 모르면 선택자, 송금은 Transfer', () => {
  assert.equal(methodLabel('0xA9059CBB'), 'Transfer');
  assert.equal(methodLabel('0x'), 'Transfer');
  assert.equal(methodLabel('0x12345678'), '0x12345678');
  assert.equal(methodLabel(null), '-');
});

test('percent', () => {
  assert.equal(percent('15000000', '30000000'), '50.00%');
  assert.equal(percent('1', '0'), '-');
});

import { formatGasPrice } from '../public/js/format.js';

test('formatGasPrice: Gwei 로 0 이 되는 작은 값은 wei 로', () => {
  assert.equal(formatGasPrice('2500000000'), '2.5 Gwei');   // 이더리움 수준
  assert.equal(formatGasPrice('100000'), '0.0001 Gwei');    // Gwei 소수 4자리로 보이는 가장 작은 값
  assert.equal(formatGasPrice('99999'), '99,999 wei');      // 그보다 작으면 wei
  assert.equal(formatGasPrice('7'), '7 wei');               // Mustsem base fee 0x7
  assert.equal(formatGasPrice('0'), '0 Gwei');              // 진짜 0 은 0
});

test('formatUnits: 토큰마다 다른 decimals', () => {
  assert.equal(formatUnits('1500000', 6), '1.5');               // USDT 1.5
  assert.equal(formatUnits('123456789', 8, 8), '1.23456789');   // WBTC
  assert.equal(formatUnits('1000', 0), '1,000');                // 소수점 없는 토큰
  assert.equal(formatUnits('1234567000000000000000', 18), '1,234.567');
});

test('blockPager: 최신 페이지에서는 앞으로 갈 곳이 없다', () => {
  assert.deepEqual(blockPager({ cursor: undefined, nextCursor: '1076', latest: '1100', limit: 25 }),
    { newest: null, newer: null, older: '#/blocks?cursor=1076', oldest: '#/blocks?cursor=25' });
  assert.equal(blockPager({ cursor: '9999', nextCursor: '1076', latest: '1100', limit: 25 }).newest, null);
});

test('blockPager: 가운데 페이지는 네 방향 모두 갈 수 있다', () => {
  assert.deepEqual(blockPager({ cursor: '1051', nextCursor: '1026', latest: '1100', limit: 25 }),
    { newest: '#/blocks', newer: '#/blocks?cursor=1076', older: '#/blocks?cursor=1026', oldest: '#/blocks?cursor=25' });
});

test('blockPager: 최신에 닿으면 cursor 없는 주소로, 마지막 페이지나 빈 DB 에서는 뒤로 갈 곳이 없다', () => {
  assert.equal(blockPager({ cursor: '1076', nextCursor: '1051', latest: '1100', limit: 25 }).newer, '#/blocks');
  const last = blockPager({ cursor: '25', nextCursor: null, latest: '1100', limit: 25 });
  assert.deepEqual([last.older, last.oldest], [null, null]);
  assert.deepEqual(blockPager({ nextCursor: null, latest: null, limit: 25 }), { newest: null, newer: null, older: null, oldest: null });
});

test('blockPager: 이전 체인까지 끝까지 갔다가 "이전"으로 돌아와도 같은 페이지들을 지난다', () => {
  // 현재 체인 0~59, 이전 체인 0~99. 한 줄로 세운 자리로 서버의 nextCursor 를 흉내낸다
  const [latest, legacyLast, limit] = [59, 99, 25];
  const cursorAt = (pos) => (pos <= 0 ? null : pos <= 100 ? `L${pos}` : String(pos - 100));
  const pages = [];
  for (let pos = 160; pos > 0; pos -= limit) pages.push({ cursor: pos === 160 ? undefined : cursorAt(pos), nextCursor: cursorAt(pos - limit) });
  assert.ok(pages.some((p) => p.cursor === '10' && p.nextCursor === 'L85')); // 두 체인이 섞인 경계 페이지
  const hash = (c) => (c ? `#/blocks?cursor=${c}` : '#/blocks');
  pages.forEach((p, i) => {
    const to = blockPager({ ...p, latest, legacyLast, limit });
    assert.equal(to.newer, i === 0 ? null : hash(pages[i - 1].cursor), `newer ${p.cursor}`);
    assert.equal(to.older, i === pages.length - 1 ? null : hash(pages[i + 1].cursor), `older ${p.cursor}`);
  });
});

test('blockPager: 맨 뒤는 보고 있는 체인의 0번이 있는 페이지다', () => {
  const oldest = (cursor, nextCursor, latest = '1100') => blockPager({ cursor, nextCursor, latest, legacyLast: 99, limit: 25 }).oldest;
  assert.equal(oldest(undefined, '1076'), '#/blocks?cursor=25');
  assert.equal(oldest('1051', '1026'), '#/blocks?cursor=25');
  assert.equal(oldest('26', '1'), '#/blocks?cursor=25');
  assert.equal(oldest('25', 'L100'), null); // 현재 체인의 0번이 보인다. "다음"은 이전 체인으로 이어진다
  assert.equal(oldest('10', 'L85'), null);  // 두 체인이 섞인 페이지
  assert.equal(oldest(undefined, 'L90', '14'), null); // 현재 체인이 한 페이지보다 짧다
  assert.equal(oldest('L100', 'L75'), '#/blocks?cursor=L25');
  assert.equal(oldest('L25', null), null);
});

test('blockPager: 맨 앞은 보고 있는 체인의 마지막 블록부터다', () => {
  const at = (cursor, nextCursor) => blockPager({ cursor, nextCursor, latest: '1100', legacyLast: 99, limit: 25 });
  assert.equal(at('1051', '1026').newest, '#/blocks');
  assert.equal(at('10', 'L85').newest, '#/blocks'); // 두 체인이 섞인 페이지는 현재 체인으로 본다
  assert.equal(at('L50', 'L25').newest, '#/blocks?cursor=L100');
  assert.equal(at('L25', null).newest, '#/blocks?cursor=L100');
  assert.equal(at('L100', 'L75').newest, null);
  assert.equal(at('L100', 'L75').newer, '#/blocks?cursor=25'); // "이전"은 현재 체인으로 이어진다
});

test('blockPager: 이전 체인의 길이를 모르면 앞으로는 맨 앞 페이지로만', () => {
  for (const cursor of ['L50', 'L15678291']) { // 실제로는 옛 번호가 현재 체인의 길이보다 훨씬 크다
    const to = blockPager({ cursor, nextCursor: null, latest: '59', legacyLast: null, limit: 25 });
    assert.deepEqual([to.newest, to.newer], ['#/blocks', '#/blocks'], cursor);
  }
  const empty = blockPager({ cursor: '500', nextCursor: '475', latest: null, limit: 25 }); // 현재 체인의 길이를 모를 때도 같다
  assert.deepEqual([empty.newest, empty.newer], ['#/blocks', '#/blocks']);
});
