import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createUserRegistry, parseProfile, parseUserQuery } from '../backend/users.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE bots(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE chats(bot INTEGER,chat TEXT,name TEXT);
    INSERT INTO bots VALUES(10,'bot_one'),(20,'bot_two');`);
  return db;
}
const profile = (status, fields={}) => parseProfile({
  user_id:123456789,first_name:'Иван',last_name:'Иванов',username:'example',subscription_status:status,...fields
});
const query = fields => parseUserQuery(fields ?? {});

test('один профиль и независимые статусы по разным ботам', () => {
  const db=fixture(), registry=createUserRegistry(db);
  registry.save(10,profile('subscribed'));
  registry.save(20,profile('not_subscribed'));
  registry.save(10,profile(undefined,{first_name:'Иван',username:'new_name'}));
  const {users,total}=registry.list(query());
  assert.equal(total,1);
  assert.equal(users[0].username,'new_name');
  assert.deepEqual(users[0].bots.map(b=>b.subscription_status),['subscribed','not_subscribed']);
  assert.equal(registry.list(query({q:'иван'})).total,1);
  assert.equal(registry.list(query({q:'@new_name'})).total,1);
  assert.equal(registry.list(query({q:'%'})).total,0);
  assert.equal(registry.list(query({bot:'10',status:'not_subscribed'})).total,0);
  assert.equal(registry.list(query({bot:'20',status:'not_subscribed'})).total,1);
  db.close();
});

test('ключи изолированы и перестают работать после ротации и отзыва', () => {
  const db=fixture(),registry=createUserRegistry(db);
  const one=registry.rotateKey(10), two=registry.rotateKey(20);
  assert.equal(registry.authenticate('Bearer '+one),10);
  assert.equal(registry.authenticate('Bearer '+two),20);
  assert.notEqual(db.prepare('SELECT digest FROM bot_api_keys WHERE bot_id=10').get().digest,one);
  const next=registry.rotateKey(10);
  assert.equal(registry.authenticate('Bearer '+one),null);
  assert.equal(registry.authenticate('Bearer '+next),10);
  registry.revokeKey(20);
  assert.equal(registry.authenticate('Bearer '+two),null);
  db.close();
});

test('перенос существующих чатов без выдумывания статуса и повторной записи', () => {
  const db=fixture();
  db.exec("INSERT INTO chats VALUES(10,'123','Старое имя'),(20,'123','Имя'),(10,'-1','Группа')");
  let registry=createUserRegistry(db);
  assert.equal(registry.list(query()).total,1);
  assert.equal(registry.list(query()).users[0].bots[0].subscription_status,'unknown');
  registry.save(10,profile('subscribed',{user_id:123,first_name:'Новое имя'}));
  // На повторном старте профиль и известный статус не перезаписываются.
  registry=createUserRegistry(db);
  assert.equal(registry.list(query()).users[0].first_name,'Новое имя');
  assert.equal(registry.list(query()).users[0].bots[0].subscription_status,'subscribed');
  db.close();
});

test('валидация данных и фильтров',()=>{
  for(const id of [null,0,-1,1.2,'0001','1e3',Number.MAX_SAFE_INTEGER+1])assert.equal(profile('unknown',{user_id:id}),null);
  assert.equal(profile('invalid'),null);
  assert.equal(profile('unknown',{first_name:' '}),null);
  assert.equal(profile('unknown',{username:12}),null);
  assert.equal(parseUserQuery({offset:'-1'}),null);
  assert.equal(parseUserQuery({status:['unknown']}),null);
  assert.equal(profile('not_required',{user_id:'123'}).user_id,'123');
});

test('матрица включает всех ботов, даже без пользователей и при фильтрации',()=>{
  const db=fixture(),registry=createUserRegistry(db);
  db.exec("INSERT INTO bots VALUES(30,'empty_bot')");
  registry.save(10,profile('not_subscribed'));
  registry.save(20,profile('subscribed',{user_id:'456'}));
  const all=registry.list(query());
  assert.deepEqual(all.bots.map(b=>[b.id,b.username]),[[10,'bot_one'],[20,'bot_two'],[30,'empty_bot']]);
  const user=all.users.find(u=>u.user_id==='123456789');
  assert.deepEqual(user.bots.map(b=>b.bot_id),[10]);
  assert.equal(user.bots[0].subscription_status,'not_subscribed');
  assert.deepEqual(registry.list(query({bot:'10'})).bots,all.bots);
  assert.deepEqual(registry.list(query({q:'не существует'})).bots,all.bots);
  db.exec("UPDATE bots SET name='renamed_bot' WHERE id=10");
  const renamed=registry.list(query());
  assert.equal(renamed.bots[0].username,'renamed_bot');
  assert.equal(renamed.users.find(u=>u.user_id==='123456789').bots[0].bot_id,10);
  db.close();
});
