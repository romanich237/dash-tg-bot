#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
echo "Установка зависимостей"
command -v node >/dev/null || { echo "Установите Node.js 24"; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)'
command -v pm2 >/dev/null || npm install -g pm2
npm install --omit=dev
mkdir -p data
if [ ! -f .env ]; then
  echo "База данных: SQLite (PostgreSQL пока не поддерживается)"
  read -r -p "Домен панели (необязательно): " domain
  read -r -p "Логин [admin]: " login
  login=${login:-admin}
  [[ "$login" =~ ^[a-zA-Z0-9_.-]+$ ]] || { echo "Некорректный логин"; exit 1; }
  [[ -z "$domain" || "$domain" =~ ^[a-zA-Z0-9.-]+$ ]] || { echo "Некорректный домен"; exit 1; }
  read -r -s -p "Пароль (от 12 символов, пустой — случайный): " password
  echo
  if [[ -z "$password" ]]; then password=$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))'); fi
  [[ ${#password} -ge 12 && "$password" != *\"* && "$password" != *\'* && "$password" != *\\* ]] || { echo "Пароль слишком короткий или содержит кавычки/обратную косую черту"; exit 1; }
  {
    printf 'PANEL_LOGIN=%s\nPANEL_PASSWORD="%s"\nPANEL_DOMAIN=%s\nDB_TYPE=sqlite\n' "$login" "$password" "$domain"
    node -e 'const c=require("crypto"); console.log("TOKEN_KEY="+c.randomBytes(32).toString("hex")+"\nINGEST_KEY="+c.randomBytes(32).toString("hex"))'
  } > .env
  unset password
  echo "Учётные данные сохранены в .env"
  if timeout 5 bash -c 'echo > /dev/tcp/gmail-smtp-in.l.google.com/25' 2>/dev/null; then
    echo "Исходящий TCP/25 доступен до тестового SMTP. Почтовый вход пока не реализован."
  else
    echo "Не удалось подтвердить доступность исходящего TCP/25."
  fi
fi
chmod 600 .env
npm run check
pm2 startOrReload ecosystem.config.cjs
pm2 save
echo "Панель: http://127.0.0.1:8198"
echo "Для домена настройте Nginx и HTTPS отдельно."
