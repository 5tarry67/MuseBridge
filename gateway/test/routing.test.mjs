import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {route,sessions,publicCommand} from '../src/routing.mjs';
const privateType='C2C_MESSAGE_CREATE', at='GROUP_AT_MESSAGE_CREATE', group='GROUP_MESSAGE_CREATE';
const pm={id:'p',author:{user_openid:'owner'}};
const g={...pm,group_openid:'g'};
const r=(type,data)=>route(type,data,['owner']);

test('C2C whitelist is fail-closed',()=>{
  assert.deepEqual(r(privateType,pm),{scope:'private',target:'owner'});
  assert.equal(route(privateType,pm,[]),null);
  assert.equal(r(privateType,{...pm,author:{user_openid:'other'}}),null);
  assert.equal(r(privateType,g),null);
  assert.equal(r(privateType,{id:'p',author:{member_openid:'owner'}}),null);
});
test('group requires explicit mention, ignores strings and unrelated mentions',()=>{
  assert.equal(r(group,{...g,content:'@Muse 助手'}),null);
  assert.equal(r(group,{...g,mentions:[{is_you:'false'}]}),null);
  assert.equal(r(group,{...g,mentions:[{is_you:false}]}),null);
  assert.equal(r(group,{...g,mentions:[{is_you:true}]}).scope,'group');
  assert.equal(r(at,g).scope,'group');
  assert.equal(r(at,pm),null);
  assert.equal(r(at,{...g,group_openid:'../wrong'}),null);
  assert.equal(r(at,{...g,author:{bot:true}}),null);
});
test('group commands cannot access private shortcuts',()=>{
  for(const s of ['车票','选课','/status','/calc 1','/help','<@123> 车票']) assert.equal(publicCommand(s),null);
  assert.match(publicCommand('<@!12> /ping'),/pong/);
  assert.ok(publicCommand('戳一戳'));
});
test('persistent mappings separate group A, group B, owner even if IDs collide',t=>{
  const d=mkdtempSync(join(tmpdir(),'routing-'));
  t.after(()=>rmSync(d,{recursive:true}));
  const a=sessions(d), priv=r(privateType,pm), one=r(at,{...g,group_openid:'owner'}), two=r(at,g);
  const ids=[...new Set([a(priv),a(one),a(two)])];
  assert.equal(ids.length,3);
  const restart=sessions(d);
  assert.deepEqual([restart(priv),restart(one),restart(two)],ids);
  writeFileSync(join(d,'qq-scoped-sessions.json'),JSON.stringify([['private:owner',ids[0]],['group:g',ids[0]]]));
  assert.throws(()=>sessions(d));
});
