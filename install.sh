#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
command -v node >/dev/null || { echo "Установите Node.js 24"; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)'
command -v pm2 >/dev/null || npm install -g pm2
npm install --omit=dev
mkdir -p data
if [ ! -f .env ]; then
  node -e 'const c=require("crypto"); console.log("PANEL_PASSWORD="+c.randomBytes(24).toString("hex")+"\nTOKEN_KEY="+c.randomBytes(32).toString("hex")+"\nINGEST_KEY="+c.randomBytes(32).toString("hex"))' > .env
  echo "Пароль панели находится в .env"
fi
npm run check
pm2 startOrReload ecosystem.config.cjs
pm2 save
echo "Панель: http://127.0.0.1:8198"
