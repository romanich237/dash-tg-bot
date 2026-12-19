import { statSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { createHash, randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const title = 'Пользователи One Dash TG';
const metadataKey = 'one_dash_tg_users';
const scope = 'https://www.googleapis.com/auth/spreadsheets';
const limit = 500000;
const statusNames = {subscribed:'Подписан',not_subscribed:'Не подписан',not_required:'Не требуется',unknown:'Неизвестно'};
class SetupError extends Error {}

export function sheetsConfig(env) {
  const seconds = Number(env.GOOGLE_SHEETS_SYNC_INTERVAL || 60);
  return {
    enabled: env.GOOGLE_SHEETS_ENABLED === 'true',
    id: env.GOOGLE_SHEETS_ID || '',
    keyPath: env.GOOGLE_APPLICATION_CREDENTIALS || '',
    seconds: Number.isInteger(seconds) && seconds >= 60 && seconds <= 86400 ? seconds : 60,
    configured: /^[\w-]{10,200}$/.test(env.GOOGLE_SHEETS_ID || '') && isAbsolute(env.GOOGLE_APPLICATION_CREDENTIALS || '')
  };
}

function validateKey(path, root) {
  const resolved = realpathSync(path);
  const rel = relative(realpathSync(root), resolved);
  if (!isAbsolute(rel) && !rel.startsWith('..'+(process.platform === 'win32' ? '\\' : '/'))) {
    throw new SetupError('JSON-ключ должен находиться за пределами каталога проекта.');
  }
  const info = statSync(resolved);
  if (!info.isFile() || info.size > 65536 || (process.platform !== 'win32' && (info.mode & 0o077))) {
    throw new SetupError('Проверьте файл JSON-ключа и установите права 600.');
  }
  let key;
  try { key = JSON.parse(readFileSync(resolved, 'utf8')); }
  catch { throw new SetupError('Не удалось прочитать JSON-ключ сервисного аккаунта.'); }
  if (key.type !== 'service_account' || typeof key.client_email !== 'string' ||
      typeof key.private_key !== 'string' || !key.private_key.startsWith('-----BEGIN PRIVATE KEY-----')) {
    throw new SetupError('Нужен JSON-ключ сервисного аккаунта Google.');
  }
  return key;
}

async function googleClient(config, root) {
  let key;
  try { key = validateKey(config.keyPath, root); }
  catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError('JSON-ключ недоступен. Проверьте путь и права пользователя PM2.');
  }
  const { JWT } = await import('google-auth-library');
  // Используем только поля ключа сервисного аккаунта. Адреса запросов фиксированы.
  const client = new JWT({email:key.client_email,key:key.private_key,scopes:[scope]});
  const base = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(config.id);
  return {
    async get() {
      const url = new URL(base);
      url.searchParams.set('fields','sheets(properties(sheetId,title,gridProperties),developerMetadata(metadataKey,metadataValue))');
      return (await client.request({url:url.toString(),method:'GET',timeout:20000,retry:false})).data;
    },
    async batch(requests) {
      await client.request({url:base+':batchUpdate',method:'POST',data:{requests},timeout:60000,retry:false});
    }
  };
}

function readableError(error) {
  if (error instanceof SetupError) return error.message;
  const code = error.response?.status;
  if (code === 401 || code === 403) return 'Google отклонил доступ. Проверьте API, ключ и права редактора.';
  if (code === 404) return 'Таблица не найдена или не предоставлен доступ сервисному аккаунту.';
  if (code === 429) return 'Квота Google Sheets API исчерпана. Синхронизация повторится по расписанию.';
  if (code === 400) return 'Google отклонил запрос. Проверьте параметры и ограничения размера таблицы.';
  return 'Не удалось связаться с Google Sheets. Проверьте сеть, настройки и ключ.';
}

function managedSheet(spreadsheet, marker) {
  const sheets = spreadsheet.sheets || [];
  const owned = sheets.find(sheet => sheet.developerMetadata?.some(m =>
    m.metadataKey === metadataKey && m.metadataValue === marker));
  if (owned) return owned.properties.sheetId;
  if (sheets.some(sheet => sheet.properties.title === title)) {
    throw new SetupError('Лист «'+title+'» уже существует и принадлежит другому источнику. Переименуйте его или используйте новую таблицу.');
  }
  return null;
}

const colors = {
  present:{red:0.875,green:0.969,blue:0.918},
  absent:{red:0.984,green:0.898,blue:0.91},
  header:{red:0.92,green:0.94,blue:0.97}
};
function cell(value, format) {
  return {userEnteredValue:{stringValue:String(value ?? '')},...(format ? {userEnteredFormat:format} : {})};
}

export function sheetRows(snapshot) {
  const {bots,users,memberships} = snapshot;
  const byUser = new Map();
  for (const member of memberships) {
    if (!byUser.has(member.user_id)) byUser.set(member.user_id,new Map());
    byUser.get(member.user_id).set(member.bot_id,member.subscription_status);
  }
  const headings = ['Telegram ID','Имя','Фамилия','Username',...bots.map(b=>'@'+b.username),'Обновление (UTC)'];
  const headerFormat = {backgroundColor:colors.header,textFormat:{bold:true},wrapStrategy:'WRAP'};
  function* rows() {
    yield {values:headings.map(value=>cell(value,headerFormat))};
    for (const user of users) {
      const members = byUser.get(user.user_id) || new Map();
      const values = [user.user_id,user.first_name,user.last_name,user.username?'@'+user.username:''].map(value=>cell(value));
      for (const bot of bots) {
        const present = members.has(bot.id);
        const value = present ? 'Есть · '+(statusNames[members.get(bot.id)] || 'Неизвестно') : 'Нет';
        values.push(cell(value,{backgroundColor:present?colors.present:colors.absent,wrapStrategy:'WRAP'}));
      }
      values.push(cell(user.updated_at));
      yield {values};
    }
  }
  return {headings,rows:rows()};
}

export async function exportSnapshot(client, snapshot, marker, pause = delay) {
  const rowCount = snapshot.users.length + 1;
  const columnCount = snapshot.bots.length + 5;
  if (rowCount * columnCount > limit) throw new SetupError('Экспорт ограничен 500 000 ячеек. SQLite продолжает работать.');
  const spreadsheet = await client.get();
  let sheetId = managedSheet(spreadsheet, marker);
  const gridProperties = {rowCount,columnCount,frozenRowCount:rowCount>1?1:0};
  const requests = [];
  if (sheetId === null) {
    do { sheetId = randomInt(1,2147483647); }
    while (spreadsheet.sheets?.some(sheet=>sheet.properties.sheetId===sheetId));
    requests.push({addSheet:{properties:{sheetId,title,gridProperties}}});
    requests.push({createDeveloperMetadata:{developerMetadata:{metadataKey,metadataValue:marker,location:{sheetId},visibility:'DOCUMENT'}}});
  } else {
    // Изменяем размер только специально созданного нами листа, удаляя устаревшие строки и столбцы.
    requests.push({updateSheetProperties:{properties:{sheetId,gridProperties},fields:'gridProperties.rowCount,gridProperties.columnCount,gridProperties.frozenRowCount'}});
  }
  const update = (rows,startRow) => ({updateCells:{
    start:{sheetId,rowIndex:startRow,columnIndex:0},rows,fields:'userEnteredValue,userEnteredFormat'
  }});
  const {rows} = sheetRows(snapshot);
  let chunk = [], bytes = 0, offset = 0;
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row))+1;
    if (size > 1400000) throw new SetupError('Слишком широкая строка для экспорта.');
    if (chunk.length && bytes + size > 1400000) {
      await client.batch([...requests.splice(0),update(chunk,offset)]);
      offset += chunk.length;
      chunk = []; bytes = 0;
      await pause(1200);
    }
    chunk.push(row); bytes += size;
  }
  await client.batch([...requests,update(chunk,offset)]);
  return snapshot.users.length;
}

export function createSheetsSync({env,root,registry,marker,makeClient=googleClient}) {
  const config = sheetsConfig(env);
  let running = false, checking = false, lastSuccess = null, lastAttempt = null, lastError = null, exportedUsers = null, lastFingerprint = null;
  const status = () => ({
    enabled:config.enabled,configured:config.configured,interval:config.seconds,running,checking,lastSuccess,lastAttempt,lastError,exportedUsers
  });
  async function check() {
    if (!config.configured) return {ok:false,error:'Укажите ID таблицы и абсолютный путь к JSON-ключу в .env.'};
    if (running || checking) return {ok:false,error:'Операция уже выполняется.'};
    checking = true;
    try {
      const client = await makeClient(config,root);
      managedSheet(await client.get(),marker);
      return {ok:true};
    } catch(error) { return {ok:false,error:readableError(error)}; }
    finally { checking=false; }
  }
  async function run(force) {
    running = true;
    lastAttempt = new Date().toISOString();
    try {
      if (!config.configured) throw new SetupError('Укажите ID таблицы и абсолютный путь к JSON-ключу в .env.');
      const snapshot = registry.snapshot(limit);
      if (!snapshot) throw new SetupError('Экспорт ограничен 500 000 ячеек. SQLite продолжает работать.');
      const fingerprint = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      if (!force && !lastError && lastFingerprint === fingerprint) return;
      const client = await makeClient(config,root);
      exportedUsers = await exportSnapshot(client,snapshot,marker);
      lastFingerprint = fingerprint;
      lastSuccess = new Date().toISOString();
      lastError = null;
    } catch(error) { lastError=readableError(error); }
    finally { running=false; }
  }
  function trigger(force = true) {
    if (!config.enabled || !config.configured || running || checking) return false;
    void run(force);
    return true;
  }
  if (config.enabled && config.configured) {
    setTimeout(()=>trigger(false),1000).unref();
    setInterval(()=>trigger(false),config.seconds*1000).unref();
  }
  return {status,check,trigger};
}
