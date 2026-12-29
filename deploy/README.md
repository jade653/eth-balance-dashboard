# 서버 배포

`main` 에 머지하고 CI 를 통과하면 **5분 안에 서버에 자동으로 배포된다.** 손으로 할 일은 `.env` 를 바꿀 때뿐이다.

| 하려는 일 | 볼 곳 |
|---|---|
| 이전 체인(geth)의 블록을 보이게 하기 | [이전 체인 조회 켜기](#이전-체인-조회-켜기) |
| 로그 보기, 되돌리기, 백업 | [평소 운영](#평소-운영) |
| 뭔가 안 될 때 | [문제 해결](#문제-해결) |
| 새 서버에 설치하기 | [처음 설치](#처음-설치) |
| 연결할 체인을 바꾸기 | [다른 체인으로 바꾸기](#다른-체인으로-바꾸기) |

## 준비: 짧은 명령 만들기

아래의 모든 명령은 서버의 배포 폴더에서 실행한다. 터미널을 새로 열 때마다 이것부터 붙여 넣는다.

```bash
cd <배포 폴더>
dc() { docker compose -f compose.yaml -f deploy/compose.prod.yaml "$@"; }
PORT=$(grep -s '^WEB_PORT=' .env | tail -1 | cut -d= -f2); PORT=${PORT:-8080}
```

## 이전 체인 조회 켜기

노드를 바꾸기 전 체인(geth · Clique)의 블록과 트랜잭션을 보여준다. 켜기 전에도 나머지 화면은 정상이다.

> 이 기능이 든 버전은 처음 뜰 때 DB 구조를 자동으로 바꾼다(`005_legacy_chain.sql`). 잔액과 전송 기록은 그대로다.
> 백업은 그 전, 즉 머지하기 전에 받는다 → [DB 백업](#평소-운영)

### 1. 새 버전이 배포됐는지 확인

```bash
curl -s 127.0.0.1:$PORT/api/v1/chain
```

`"legacy":null` 이 보이면 다음으로 간다. `legacy` 라는 글자가 없으면 아직 예전 버전이다 → [문제 해결](#문제-해결)

### 2. 이전 체인 데이터의 사본 준비

폴더 하나에 두 가지가 들어 있어야 한다.

```
<이전 체인 사본>/
├── geth/chaindata/           이전 체인의 블록
└── mst-7601-history.json     이전 체인의 tx 목록
```

**원본이 아니라 사본을 쓴다.** 켜질 때 geth 가 파일을 정리하고, 한 폴더는 geth 하나만 열 수 있다.

### 3. `.env` 에 추가 (한 번만)

첫 줄의 경로만 바꿔서 통째로 붙여 넣는다. 폴더에 빠진 것이 있으면 `.env` 를 건드리지 않고 멈춘다.

```bash
OLD=/절대/경로/이전-체인-사본

if grep -q '^LEGACY_RPC_URL=' .env; then echo "이미 추가돼 있다"
elif [ ! -d "$OLD/geth/chaindata" ] || [ ! -f "$OLD/mst-7601-history.json" ]; then echo "폴더를 확인할 것: $OLD"
else cat >> .env <<END

COMPOSE_PROFILES=legacy
LEGACY_RPC_URL=http://legacy-geth:8545
LEGACY_HEAD_HASH=0x7c56937d9c445568b2cf1c89634cb2f5f65f954871dd3de15b7c7b7438f24408
LEGACY_DATA_DIR=$OLD
LEGACY_HISTORY_FILE=$OLD/mst-7601-history.json
LEGACY_USER=$(stat -c %u:%g "$OLD/geth/chaindata")
END
echo "추가했다"; fi
```

### 4. 적용하고 확인

```bash
dc up -d
```

1분쯤 뒤에 확인한다. api 가 다시 뜨는 몇 초 동안은 화면이 끊길 수 있다.

```bash
curl -s 127.0.0.1:$PORT/api/v1/chain         # "lastBlock":15678290 이 나오면 연결됐다
dc logs worker | grep legacy                 # "이전 체인의 tx 371건" 이 나오면 tx 목록도 들어갔다
```

브라우저에서 `1` 을 검색해 오른쪽 위의 `이전 체인` 버튼을 눌러 보면 끝이다.

### 끄기

`.env` 에서 `COMPOSE_PROFILES` 줄과 `LEGACY_` 로 시작하는 줄을 지우고 실행한다. DB 에 넣은 tx 목록은 남는다.

```bash
dc --profile legacy stop legacy-geth
dc up -d
```

## 평소 운영

| 하고 싶은 것 | 명령 |
|---|---|
| 지금 바로 배포 | `./deploy/update.sh` (새 버전이 없으면 아무 말 없이 끝난다) |
| 상태 보기 | `dc ps` |
| 로그 보기 | `dc logs -f --tail 100 worker` (`web` · `api` · `db` · `legacy-geth` 도 같다) |
| 배포 기록 | `tail -20 deploy.log` |
| 인덱서 지연 | `curl -s 127.0.0.1:$PORT/api/v1/health` 의 `indexer.lag`. 0~2 면 정상 |
| `.env` 를 바꾼 뒤 적용 | `dc up -d` |
| DB 백업 | `dc exec -T db pg_dump -U explorer explorer > backup-$(date +%F).sql` |

**이전 버전으로 되돌리기**: `.env` 에 되돌릴 쪽만 적고 `./deploy/update.sh` 를 실행한다. 다시 최신으로 가려면 그 줄을 지우고 한 번 더 실행한다.

```bash
API_TAG=sha-xxxxxxx     # 서버(api · worker)
WEB_TAG=sha-xxxxxxx     # 화면(web)
```

태그는 GitHub 저장소의 Packages 에서 고른다. 바뀐 쪽만 이미지가 올라가므로 두 태그가 서로 다를 수 있다.

## 문제 해결

| 증상 | 확인할 것 |
|---|---|
| 머지했는데 새 버전이 안 보인다 | GitHub Actions 가 통과했는지 본 뒤 `./deploy/update.sh` 를 직접 실행한다. 이미지를 받지 못하면 서버의 GHCR 로그인을, `git pull` 에서 멈추면 서버에서 손으로 고친 파일이 있는지(`git status`) 본다 |
| `이전 체인` 버튼이 없다 | `/api/v1/chain` 의 `legacy` 가 `null` 이면 `.env` 에 `LEGACY_RPC_URL` 이 없거나 `dc up -d` 를 안 한 것이다 |
| "이전 체인 노드에 연결할 수 없습니다" | `dc ps -a legacy-geth` 와 `dc logs --tail 50 legacy-geth`. 다른 geth 가 같은 폴더를 열고 있거나 폴더 권한이 다르면 뜨지 않는다. `LEGACY_HEAD_HASH` 가 데이터와 달라도 이렇게 나온다 |
| 주소 화면에 이전 체인의 tx 가 없다 | `dc logs worker \| grep legacy`. 파일을 고친 뒤 `dc restart worker` |
| 배포 중 몇 초 끊긴다 | 정상이다. api 3개가 함께 교체되는 동안 `/api` 가 502 를 낼 수 있다 |

## 처음 설치

**1. 확인.** `docker compose version` 이 v2 여야 하고, `docker ps` 가 sudo 없이 돼야 한다 (안 되면 4번을 root 의 crontab 에 넣는다).

**2. 받고 `.env` 만들기.** `.env` 는 커밋되지 않는다. `<…>` 는 서버에 맞게 바꾼다.

```bash
git clone https://github.com/jade653/eth-balance-dashboard.git <배포 폴더>
cd <배포 폴더>
mkdir -p <데이터 폴더>/pgdata
cat > .env <<END
POSTGRES_PASSWORD=$(openssl rand -hex 16)
RPC_HTTP_URL=<MST 노드의 RPC 주소>
CHAIN_NAME=Mustsem
NATIVE_SYMBOL=MST
WEB_PORT=8080
PGDATA_DIR=<데이터 폴더>/pgdata
END
chmod 600 .env
```

- `RPC_HTTP_URL` 을 비우면 MST 가 아니라 **이더리움 메인넷**에 붙는다.
- `PGDATA_DIR` 는 절대경로로 적는다. 빼면 서버 디스크의 Docker 볼륨에 저장된다.
- 나머지 설정은 [README 의 설정 표](../README.md#docker-로-실행-배포와-같은-모양)에 있다.

**3. 첫 배포.** worker 가 최근 24시간치를 채우는 동안에도 블록과 tx 는 조회된다.

```bash
./deploy/update.sh
```

**4. 자동 배포 등록.** `crontab -e` 로 한 줄을 넣는다.

```
*/5 * * * * <배포 폴더>/deploy/update.sh >> <배포 폴더>/deploy.log 2>&1
```

**5. 도메인 연결.** 서비스는 서버 안(127.0.0.1)에만 열린다. 서버의 nginx(443)에서 `proxy_pass http://127.0.0.1:<WEB_PORT>;` 로 넘긴 뒤 `sudo nginx -t && sudo systemctl reload nginx` 를 실행한다.

<details>
<summary>DB 를 NAS 에 둘 때: 먼저 시험해 보기</summary>

Postgres 는 파일 잠금과 소유권 변경에 민감하다. NFS 는 대체로 되지만 SMB/CIFS 는 안 뜨는 경우가 많다.

```bash
findmnt -T <데이터 폴더>              # FSTYPE 확인 (nfs / nfs4 / cifs …)
mkdir -p <데이터 폴더>/pgtest
docker run -d --name pg-nas-test -e POSTGRES_PASSWORD=t \
  -v <데이터 폴더>/pgtest:/var/lib/postgresql/data postgres:17-alpine
sleep 20; docker exec pg-nas-test pg_isready      # "accepting connections" 면 쓸 수 있다
docker rm -f pg-nas-test
docker run --rm -v <데이터 폴더>:/d alpine rm -rf /d/pgtest
```

</details>

<details>
<summary>예전 잔액 대시보드(legacy/)가 돌고 있던 서버라면</summary>

도메인을 새 서비스로 넘기고, 며칠 문제없으면 예전 앱을 끈다. 되돌리려면 `proxy_pass` 의 포트를 8787 로 바꾼다.

```bash
sudo grep -n proxy_pass /etc/nginx/sites-available/eth-dashboard     # 127.0.0.1:8787 → <WEB_PORT> 로 바꾼다
sudo nginx -t && sudo systemctl reload nginx

sudo systemctl disable --now eth-dashboard     # 며칠 뒤: 예전 앱 끄기
crontab -e                                     # notify.js 줄 삭제 (남겨 두면 장애 메일이 계속 온다)
```

</details>

## 다른 체인으로 바꾸기

DB 에는 한 체인의 기록만 쌓는다. worker 는 시작할 때 DB 와 노드가 같은 체인인지 비교하고, 다르면 멈춘 채 로그에 안내를 남긴다.

```bash
# .env
RPC_HTTP_URL=<새 노드의 RPC 주소>
CHAIN_NAME=<화면에 보일 이름>
NATIVE_SYMBOL=<잔액 단위>
RESET_ON_CHAIN_CHANGE=1        # DB 를 비우고 새로 쌓는다. 끝나면 이 줄을 꼭 지운다
```

`dc up -d` 로 적용하고 `dc logs -f worker` 로 확인한다.

**이전 체인의 기록이 들어 있는 DB 는 `RESET_ON_CHAIN_CHANGE=1` 이어도 지우지 않고 멈춘다.** 지운 토큰 기록은 다시 만들 수 없기 때문이다.

## 동작 방식

```
머지 ─▶ GitHub Actions: 테스트 ─▶ 이미지를 GHCR 에 올림
                                        ▲
서버 cron (5분마다) ─▶ deploy/update.sh ─┘ 새 이미지가 있으면 받아서 교체 ─▶ 점검(smoke test)
```

- **GitHub 은 서버를 모른다.** 서버가 GitHub 을 보러 간다. 서버 주소·비밀번호·RPC 키는 서버의 `.env` 에만 있다.
- **테스트를 통과한 것만 배포된다.** `main` 에 깨진 코드가 들어가도 서버에는 마지막 정상 버전이 남는다.
- **바뀐 쪽만 교체된다.** `client/` 만 고치면 web, `server/` 만 고치면 api 와 worker. 문서만 고치면 아무것도 교체되지 않는다.
- 컨테이너 로그는 서비스마다 최대 30MB 만 남는다.
- 보관 기간(`RETENTION_HOURS`)을 늘려도 과거를 거슬러 채우지는 않는다. 늘린 때부터 더 오래 남는다.
