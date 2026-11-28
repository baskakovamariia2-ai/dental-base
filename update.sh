#!/usr/bin/env bash
# Обновление до новой версии из GitHub. Данные в базе сохраняются.
# Обычно скачивает готовую версию, собранную GitHub (1–3 минуты); если её нет — собирает на месте.
set -euo pipefail
cd /opt/dental-base
git pull --ff-only
# не даём запустить два обновления сразу (на 1 ГБ памяти сервер от этого встаёт)
exec 9>/tmp/dental-update.lock
flock -n 9 || { echo "Обновление уже идёт — дождитесь его окончания"; exit 0; }

REL=https://github.com/baskakovamariia2-ai/dental-base/releases/download/image-latest
HEAD=$(git rev-parse HEAD)
ready=""
echo "Жду готовую версию от GitHub…"
for i in $(seq 1 40); do   # до ~10 минут: GitHub собирает версию после каждого изменения
  c=$(curl -fsSL --max-time 20 "$REL/commit.txt" 2>/dev/null || true)
  if [ "$c" = "$HEAD" ]; then ready=1; break; fi
  [ "$i" = 1 ] && echo "GitHub ещё собирает новую версию — подождите несколько минут"
  sleep 15
done

if [ -n "$ready" ]; then
  echo "Скачиваю готовую версию…"
  if curl -fL --retry 3 --max-time 900 -o /tmp/dental-base.tar.gz "$REL/dental-base.tar.gz" \
     && gunzip -c /tmp/dental-base.tar.gz | docker load; then
    rm -f /tmp/dental-base.tar.gz
    docker compose up -d --no-build
  else
    rm -f /tmp/dental-base.tar.gz
    echo "Скачать не получилось — собираю на сервере"
    ready=""
  fi
fi

if [ -z "$ready" ]; then
  # запасной путь: сборка на сервере
  docker builder prune -f --keep-storage 1500mb >/dev/null 2>&1 || true
  docker compose up -d --build
fi

docker image prune -af >/dev/null 2>&1 || true
docker builder prune -f --keep-storage 1500mb >/dev/null 2>&1 || true
df -h / | tail -1 | awk '{print "Свободно на диске: " $4 " (занято " $5 ")"}'
echo "Обновлено"
