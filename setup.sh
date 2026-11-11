#!/usr/bin/env bash
# 새 리눅스 머신(amd64/arm64 무관)에서 이 프로젝트를 처음 세팅할 때 실행하는 스크립트.
# - .env 파일들을 .env.example로부터 만들고
# - 이 머신에서의 실제 절대경로(HOST_JUDGE_TMP_DIR)를 자동으로 채워 넣고
# - JWT_SECRET을 무작위로 생성해준다.
#
# 이 값들은 머신마다 달라서 저장소에 커밋된 예시 값을 그대로 쓰면 안 되고,
# 그렇다고 손으로 매번 절대경로를 계산해서 채우는 건 실수하기 쉽다
# (실제로 이 프로젝트에서 Windows 개발 중 겪었던 버그의 원인이 이 값의 경로 불일치였다).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

echo "==> 프로젝트 루트: $ROOT_DIR"

# 1. .env 파일 생성 (이미 있으면 건드리지 않음)
if [ ! -f ".env" ]; then
  cp ".env.example" ".env"
  echo "==> 루트 .env 생성됨"
else
  echo "==> 루트 .env 이미 존재, 건너뜀"
fi

if [ ! -f "oj-backend/.env" ]; then
  cp "oj-backend/.env.example" "oj-backend/.env"
  echo "==> oj-backend/.env 생성됨"
else
  echo "==> oj-backend/.env 이미 존재, 건너뜀"
fi

# DB 비밀번호·JWT_SECRET·서비스 토큰이 들어가므로 소유자만 읽고 쓸 수 있게 한다.
# (docker compose는 이 스크립트를 실행한 계정으로 돌리므로 그대로 읽힌다)
chmod 600 ".env" "oj-backend/.env"

# 2. judge-tmp 디렉토리 생성 + 이 머신에서의 절대경로 계산
JUDGE_TMP_HOST_PATH="$ROOT_DIR/oj-backend/judge-tmp"
mkdir -p "$JUDGE_TMP_HOST_PATH"
echo "==> judge-tmp 디렉토리: $JUDGE_TMP_HOST_PATH"

# judge-worker는 Docker-outside-of-Docker라서 언어별 채점 이미지가 워커
# 컨테이너 안이 아니라 "호스트" 도커 데몬에 있어야 한다. 미리 안 받아두면
# 첫 제출에서 "no such image" 에러가 난다.
if command -v docker >/dev/null 2>&1; then
  echo "==> 채점용 언어 이미지 pull 중 (호스트 기준, 시간이 좀 걸릴 수 있음)..."
  docker pull gcc:13-bookworm
  docker pull python:3.12-slim
  docker pull eclipse-temurin:21-jdk-jammy
  docker pull node:20-slim
  docker pull golang:1.22-bookworm
else
  echo "==> docker 명령을 못 찾아서 채점용 이미지 pull은 건너뜀. 직접 pull할 것:"
  echo "    docker pull gcc:13-bookworm python:3.12-slim eclipse-temurin:21-jdk-jammy node:20-slim golang:1.22-bookworm"
fi

set_env_var() {
  # set_env_var <file> <key> <value>  -- 없으면 추가, 있으면 교체
  local file="$1" key="$2" value="$3"
  if grep -q "^${key}=" "$file"; then
    # '|' 를 구분자로 써서 경로에 슬래시가 있어도 안전하게 치환
    sed -i.bak "s|^${key}=.*|${key}=${value}|" "$file" && rm -f "${file}.bak"
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}

get_env_var() {
  # get_env_var <file> <key> -- 키가 없어도 set -e/pipefail을 건드리지 않고 빈 문자열 반환
  local file="$1" key="$2"
  awk -v key="$key" '
    index($0, key "=") == 1 {
      sub("^[^=]*=", "")
      gsub("\"", "")
      print
      exit
    }
  ' "$file"
}

set_env_var ".env" "HOST_JUDGE_TMP_DIR" "$JUDGE_TMP_HOST_PATH"
set_env_var "oj-backend/.env" "HOST_JUDGE_TMP_DIR" "$JUDGE_TMP_HOST_PATH"
echo "==> HOST_JUDGE_TMP_DIR을 두 .env 파일에 채워 넣었다"

# 배포 에이전트가 이 저장소를 마운트할 때 쓰는 절대경로.
# 컨테이너 안팎을 같은 경로로 맞춰야 한다 - 에이전트가 실행하는 docker compose가 만드는
# 바인드 마운트 경로는 호스트의 도커 데몬이 해석하기 때문에, 컨테이너 안에서만 통하는
# 경로(/repo 같은)를 쓰면 다음 배포 때 엉뚱한 빈 디렉터리가 마운트된다.
set_env_var ".env" "HOST_REPO_DIR" "$ROOT_DIR"
echo "==> HOST_REPO_DIR을 $ROOT_DIR 로 채웠다"

# 3. DB 비밀번호와 JWT_SECRET이 예시 값 그대로면 무작위로 생성
current_db_password="$(get_env_var ".env" "POSTGRES_PASSWORD")"
if [ -z "$current_db_password" ] || [ "$current_db_password" = "oj_password" ] || [ "$current_db_password" = "changeme-run-setup-sh" ]; then
  new_db_password="$(openssl rand -hex 32)"
  set_env_var ".env" "POSTGRES_PASSWORD" "$new_db_password"
  set_env_var "oj-backend/.env" "POSTGRES_PASSWORD" "\"$new_db_password\""
  echo "==> PostgreSQL 비밀번호를 무작위로 새로 생성했다"
else
  # 백엔드의 로컬 DATABASE_URL과 compose 설정이 같은 자격증명을 사용하도록 맞춘다.
  set_env_var "oj-backend/.env" "POSTGRES_PASSWORD" "\"$current_db_password\""
  echo "==> PostgreSQL 비밀번호가 이미 설정되어 있어 건너뜀"
fi
db_user="$(get_env_var ".env" "POSTGRES_USER")"
db_name="$(get_env_var ".env" "POSTGRES_DB")"
effective_db_password="$(get_env_var ".env" "POSTGRES_PASSWORD")"
set_env_var "oj-backend/.env" "DATABASE_URL" "\"postgresql://${db_user:-oj_user}:${effective_db_password}@localhost:5432/${db_name:-oj_db}?schema=public\""

current_secret="$(get_env_var "oj-backend/.env" "JWT_SECRET")"
if [ -z "$current_secret" ] || [ "$current_secret" = "changeme-run-setup-sh" ]; then
  new_secret="$(openssl rand -hex 48)"
  set_env_var "oj-backend/.env" "JWT_SECRET" "\"$new_secret\""
  echo "==> JWT_SECRET을 무작위로 새로 생성했다"
else
  echo "==> JWT_SECRET이 이미 설정되어 있어 건너뜀"
fi

# 인터체인저/배포 에이전트 등 각 신뢰 경계에 쓰는 서비스 토큰을 루트 .env에서 각각 독립적으로 생성한다.
for service_token_key in INTERNAL_API_TOKEN JUDGE_SERVICE_TOKEN DEPLOY_SERVICE_TOKEN; do
  current_service_token="$(get_env_var ".env" "$service_token_key")"
  if [ -z "$current_service_token" ] || [ "$current_service_token" = "changeme-run-setup-sh" ]; then
    set_env_var ".env" "$service_token_key" "$(openssl rand -hex 32)"
    echo "==> ${service_token_key}을 무작위로 새로 생성했다"
  else
    echo "==> ${service_token_key}이 이미 설정되어 있어 건너뜀"
  fi
done

# 4. 이 머신의 LAN IP를 감지해서 CORS_ORIGIN/FRONTEND_URL을 채운다.
# 프론트의 VITE_API_URL은 비워둬야 같은 origin의 nginx /api 프록시를 사용한다.
# 이를 LAN_IP:3000으로 채우면 API 포트가 127.0.0.1에만 바인딩된 현재 Compose
# 보안 설정과 충돌하므로 setup.sh에서는 절대 URL을 만들지 않는다.
detect_lan_ip() {
  local ip
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  if [ -z "$ip" ]; then
    ip="$(ip route get 1.1.1.1 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p')"
  fi
  echo "$ip"
}

LAN_IP="$(detect_lan_ip)"

if [ -n "$LAN_IP" ]; then
  current_cors="$(get_env_var "oj-backend/.env" "CORS_ORIGIN")"
  if [ -z "$current_cors" ] || [ "$current_cors" = "http://localhost:5173" ] || [ "$current_cors" = "http://localhost:8080" ]; then
    set_env_var "oj-backend/.env" "CORS_ORIGIN" "\"http://$LAN_IP:8080,http://localhost:8080\""
    echo "==> CORS_ORIGIN을 이 머신의 IP 기준으로 채웠다"
  else
    echo "==> CORS_ORIGIN이 이미 커스텀 값이라 건너뜀"
  fi

  current_frontend_url="$(get_env_var "oj-backend/.env" "FRONTEND_URL")"
  if [ -z "$current_frontend_url" ] || [ "$current_frontend_url" = "http://localhost:5173" ] || [ "$current_frontend_url" = "http://localhost:8080" ]; then
    set_env_var "oj-backend/.env" "FRONTEND_URL" "\"http://$LAN_IP:8080\""
    echo "==> FRONTEND_URL을 이 머신의 IP 기준으로 채웠다"
  else
    echo "==> FRONTEND_URL이 이미 커스텀 값이라 건너뜀"
  fi
  # DEV/ADMIN 관리자 페이지에 표시할 값. 컨테이너 안에서는 호스트의 실제 LAN IP를
  # 알아낼 방법이 없어서(도커 브리지 IP만 보임) setup.sh가 감지한 값을 그대로 넘겨준다.
  # 재실행할 때마다 최신 값으로 덮어쓴다(DHCP로 IP가 바뀔 수 있음).
  set_env_var ".env" "SERVER_LAN_IP" "$LAN_IP"
  echo "==> SERVER_LAN_IP을 $LAN_IP 로 채웠다"
else
  echo "==> LAN IP를 자동으로 못 찾았다. CORS_ORIGIN/FRONTEND_URL을 직접 확인할 것"
fi

cat <<EOF

==> 세팅 완료. 다음 단계:
    1. 실제 도메인이나 HTTPS로 배포한다면 oj-backend/.env의 CORS_ORIGIN,
       FRONTEND_URL을 그 도메인으로 바꾼다. 루트 .env의 VITE_API_URL은
       같은 origin nginx 프록시를 쓰도록 비워두는 것이 기본이다
       (CORS/FRONTEND_URL은 감지된 IP ${LAN_IP:-<감지 실패>} 기준).
    2. oj-backend/.env의 SIGNUP_EMAIL_DOMAIN, SMTP_* 값도 이 배포 환경에 맞게 확인한다.
    3. docker compose build
    4. docker compose up -d
       (api 컨테이너가 기동 시 자동으로 prisma migrate deploy를 실행한다)
EOF
