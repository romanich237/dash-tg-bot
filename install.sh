#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
echo "Установка зависимостей"
command -v node >/dev/null || { echo "Установите Node.js 24"; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)'
command -v pm2 >/dev/null || npm install -g pm2
npm install --omit=dev
if [[ $EUID -eq 0 ]]; then SUDO=(); else SUDO=(sudo); fi
if ! command -v nginx >/dev/null || ! command -v certbot >/dev/null; then
  "${SUDO[@]}" apt-get update
  "${SUDO[@]}" apt-get install -y nginx certbot python3-certbot-nginx
fi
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
chmod 700 data
if ! grep -q '^PM2_ALLOWED_PROCESSES=' .env; then
  printf '\nPM2_ALLOWED_PROCESSES=\n' >> .env
fi
if ! grep -q '^PANEL_PORT=' .env; then
  port=$(node -e 'const s=require("net").createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
  printf '\nPANEL_PORT=%s\n' "$port" >> .env
fi
port=$(node --env-file=.env -p 'process.env.PANEL_PORT')
domain=$(node --env-file=.env -p 'process.env.PANEL_DOMAIN || ""')
[[ "$port" =~ ^[0-9]+$ ]] && (( port >= 1024 && port <= 65535 )) || exit 1
if [[ -z "$domain" ]]; then
  read -r -p "Домен для HTTPS (пустой — только локальный доступ): " domain
  if [[ -n "$domain" ]]; then
    [[ "$domain" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && "$domain" == *.* ]] || exit 1
    sed -i '/^PANEL_DOMAIN=/d' .env
    printf '\nPANEL_DOMAIN=%s\n' "$domain" >> .env
  fi
fi
npm run check
pm2 startOrReload ecosystem.config.cjs
pm2 save
echo "Локальный адрес: http://127.0.0.1:$port"
if [[ -n "$domain" ]]; then
  [[ "$domain" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && "$domain" == *.* ]] || exit 1
  conf="/etc/nginx/sites-available/dash-tg-bot"
  if ! "${SUDO[@]}" test -f "$conf"; then
    if "${SUDO[@]}" nginx -T 2>/dev/null | grep -F "$domain" >/dev/null; then
      echo "Домен уже встречается в конфигурации Nginx. Настройте существующий виртуальный хост вручную."
      exit 1
    fi
    "${SUDO[@]}" tee "$conf" >/dev/null <<EOF
server {
    listen 80;
    server_name $domain;
    location / {
        return 503;
    }
}
EOF
    "${SUDO[@]}" ln -s "$conf" /etc/nginx/sites-enabled/dash-tg-bot
    if ! "${SUDO[@]}" nginx -t; then
      "${SUDO[@]}" rm -f /etc/nginx/sites-enabled/dash-tg-bot "$conf"
      exit 1
    fi
    "${SUDO[@]}" systemctl enable --now nginx
    "${SUDO[@]}" systemctl reload nginx
  fi
  if ! "${SUDO[@]}" test -f "/etc/letsencrypt/live/$domain/fullchain.pem"; then
    "${SUDO[@]}" certbot certonly --nginx --cert-name "$domain" -d "$domain"
  fi
  tmp=$(mktemp)
  cat > "$tmp" <<EOF
server {
    listen 80;
    server_name $domain;
    return 301 https://$domain\$request_uri;
}
server {
    listen 443 ssl;
    server_name $domain;
    ssl_certificate /etc/letsencrypt/live/$domain/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$domain/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 256k;
    location ^~ /ingest/ { return 404; }
    location / {
        proxy_pass http://127.0.0.1:$port;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_read_timeout 3600s;
    }
}
EOF
  "${SUDO[@]}" cp "$conf" "$conf.bak"
  "${SUDO[@]}" install -m 644 "$tmp" "$conf"
  rm -f "$tmp"
  if ! "${SUDO[@]}" nginx -t; then
    "${SUDO[@]}" cp "$conf.bak" "$conf"
    exit 1
  fi
  "${SUDO[@]}" systemctl reload nginx
  echo "Панель: https://$domain"
fi
