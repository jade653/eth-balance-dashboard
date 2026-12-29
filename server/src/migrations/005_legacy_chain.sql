-- 이전 체인(노드를 "상태만 옮긴 새 체인"으로 바꾸기 전)의 기록.
--
-- 새 체인은 블록 번호가 0 부터 다시 시작한다. 그래서 블록 번호만으로는 "어느 체인의 몇 번 블록"인지도,
-- 무엇이 더 최근인지도 알 수 없다. 체인의 순서를 era 로 적고 (era, 블록, 순서)로 정렬하면 그대로 시간순이다.
--   era 1 = 현재 체인 (기본값),  era 0 = 이전 체인

-- 이전 체인의 tx. 24시간 보관(prune)은 blocks 를 지우고 txs 는 그 CASCADE 로 지워진다.
-- 이 표는 blocks 를 가리키지 않으므로 지워지지 않는다. worker 가 시작할 때 LEGACY_HISTORY_FILE 에서 넣는다.
CREATE TABLE legacy_txs (
  hash         TEXT          PRIMARY KEY,
  block_number BIGINT        NOT NULL,      -- 이전 체인에서의 블록 번호
  tx_index     INT           NOT NULL,
  from_addr    TEXT          NOT NULL,
  to_addr      TEXT,
  value_wei    NUMERIC(78,0) NOT NULL,
  ts           TIMESTAMPTZ   NOT NULL,
  method       TEXT
);
CREATE INDEX legacy_txs_from  ON legacy_txs (from_addr, block_number DESC, tx_index DESC);
CREATE INDEX legacy_txs_to    ON legacy_txs (to_addr,   block_number DESC, tx_index DESC);
CREATE INDEX legacy_txs_block ON legacy_txs (block_number DESC, tx_index DESC);

-- 토큰 전송은 두 체인의 것이 한 표에 있다. 이전 체인의 행은 legacy_txs 를 넣을 때 era 0 으로 표시한다 (db.js importLegacyTxs).
ALTER TABLE token_transfers ADD COLUMN era SMALLINT NOT NULL DEFAULT 1;
-- 기본키에도 era 를 넣는다. 없으면 새 체인의 전송이 이전 체인의 같은 (블록, 로그 순서)와 부딪혀 조용히 빠진다.
ALTER TABLE token_transfers DROP CONSTRAINT token_transfers_pkey;
ALTER TABLE token_transfers ADD PRIMARY KEY (token, era, block_number, log_index);
DROP INDEX token_transfers_from;
DROP INDEX token_transfers_to;
CREATE INDEX token_transfers_from ON token_transfers (from_addr, era DESC, block_number DESC, log_index DESC);
CREATE INDEX token_transfers_to   ON token_transfers (to_addr,   era DESC, block_number DESC, log_index DESC);
