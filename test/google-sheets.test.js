import test from 'node:test';
import assert from 'node:assert/strict';
import { sheetsConfig, exportSnapshot, sheetRows, createSheetsSync } from '../backend/google-sheets.js';

const snapshot={
  bots:[{id:10,username:'one_bot'},{id:20,username:'two_bot'}],
  users:[{user_id:'123',first_name:'=NOT_A_FORMULA',last_name:'Фамилия',username:'example',updated_at:'2026-12-19 10:00:00'}],
  memberships:[{user_id:'123',bot_id:10,subscription_status:'not_subscribed'}]
};
const fake=(sheets=[])=>{
  const batches=[];
  return {batches,get:async()=>({sheets}),batch:async requests=>{batches.push(requests);}};
};

test('профили записываются текстом, цвет зависит от наличия в боте',()=>{
  const {headings,rows}=sheetRows(snapshot);
  assert.deepEqual(headings,['Telegram ID','Имя','Фамилия','Username','@one_bot','@two_bot','Обновление (UTC)']);
  const [header,user]=[...rows];
  assert.equal(header.values.length,7);
  assert.equal(user.values[0].userEnteredValue.stringValue,'123');
  assert.equal(user.values[1].userEnteredValue.stringValue,'=NOT_A_FORMULA');
  assert.equal(user.values[4].userEnteredValue.stringValue,'Есть · Не подписан');
  assert.equal(user.values[5].userEnteredValue.stringValue,'Нет');
  assert.ok(user.values[4].userEnteredFormat.backgroundColor.green > user.values[5].userEnteredFormat.backgroundColor.green);
});

test('первый экспорт создаёт только отдельный лист, повторный обновляет принадлежащий установке лист',async()=>{
  const other={properties:{sheetId:42,title:'Важные данные'}};
  const first=fake([other]);
  assert.equal(await exportSnapshot(first,snapshot,'marker'),1);
  const [add,metadata,write]=first.batches[0];
  const id=add.addSheet.properties.sheetId;
  assert.notEqual(id,42);
  assert.equal(metadata.createDeveloperMetadata.developerMetadata.location.sheetId,id);
  assert.equal(metadata.createDeveloperMetadata.developerMetadata.metadataValue,'marker');
  assert.equal(write.updateCells.start.sheetId,id);
  const existing={properties:{sheetId:id,title:'Пользователи One Dash TG'},developerMetadata:[{metadataKey:'one_dash_tg_users',metadataValue:'marker'}]};
  const next=fake([other,existing]);
  await exportSnapshot(next,{...snapshot,users:[],memberships:[],bots:[]},'marker');
  assert.equal(next.batches[0][0].updateSheetProperties.properties.sheetId,id);
  assert.deepEqual(next.batches[0][0].updateSheetProperties.properties.gridProperties,{rowCount:1,columnCount:5,frozenRowCount:0});
  assert.equal(next.batches[0][1].updateCells.rows.length,1);
});

test('чужой одноимённый лист не перезаписывается',async()=>{
  const client=fake([{properties:{sheetId:1,title:'Пользователи One Dash TG'},developerMetadata:[{metadataKey:'one_dash_tg_users',metadataValue:'other'}]}]);
  await assert.rejects(exportSnapshot(client,snapshot,'marker'),/уже существует/);
  assert.equal(client.batches.length,0);
});

test('отключённая интеграция не отправляет персональные данные, проверка только читает',async()=>{
  const env={GOOGLE_SHEETS_ID:'valid_spreadsheet_id',GOOGLE_APPLICATION_CREDENTIALS:'/safe/credentials.json'};
  let called=0;
  const client=fake();
  const sync=createSheetsSync({env,root:'/app',registry:{snapshot:()=>{throw Error('не должен вызываться');}},marker:'marker',makeClient:async()=>{called++;return client;}});
  assert.equal(sync.status().enabled,false);
  assert.equal(sync.trigger(),false);
  assert.equal(called,0);
  assert.deepEqual(await sync.check(),{ok:true});
  assert.equal(called,1);
  assert.equal(client.batches.length,0);
  assert.equal(sheetsConfig({...env,GOOGLE_SHEETS_SYNC_INTERVAL:'1'}).seconds,60);
  assert.equal(sheetsConfig({...env,GOOGLE_APPLICATION_CREDENTIALS:'relative.json'}).configured,false);
});

test('выгрузка разбивается на части, индексы строк не теряются',async()=>{
  const users=Array.from({length:1400},(_,i)=>({...snapshot.users[0],user_id:String(i+1),first_name:'Имя'.repeat(85),last_name:'Фам'.repeat(85),username:'x'.repeat(256)}));
  const client=fake();
  await exportSnapshot(client,{...snapshot,users,memberships:[]},'marker',async()=>{});
  assert.ok(client.batches.length>1);
  let total=0;
  for(const batch of client.batches){
    const update=batch.at(-1).updateCells;
    assert.equal(update.start.rowIndex,total);
    total+=update.rows.length;
    assert.ok(Buffer.byteLength(JSON.stringify({requests:batch}))<2000000);
  }
  assert.equal(total,users.length+1);
});
