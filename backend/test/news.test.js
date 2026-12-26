import test from 'node:test';
import assert from 'node:assert/strict';
import {eligible,localized,validDevice,newsPush} from '../lib/news.js';
const now=Date.parse("2026-12-26");
const profile={effectivePlan:"free",accountCreatedAt:"2026-12-20",trialEndsAt:"2026-12-23"};
const matches=(audience,plan)=>eligible({audience,created_at:"2026-12-26"},plan,now);
test("Existing excludes future signups, ambiguous dates and exact cutoff",()=>{
  assert(matches("existing",profile));
  for(const accountCreatedAt of [null,"invalid","2026-12-26","2026-12-27"])
    assert(!matches("existing",{accountCreatedAt}));
});
test("Free and expired overlap, active trials are not paid",()=>{
  const trial={...profile,effectivePlan:"pro",trialEndsAt:"2026-12-28"};
  const paid={...profile,effectivePlan:"pro",isPaidPro:true};
  assert(matches("all",trial));
  assert(matches("free",profile)); assert(matches("expired",profile));
  assert(!matches("expired",{...profile,trialEndsAt:null}));
  assert(matches("pro",paid));
  for(const segment of ["expired","free"]) for(const p of [trial,paid]) assert(!matches(segment,p));
  assert(!matches("pro",trial));assert(!matches("unknown",profile));
});
test("One card in eight languages with working CTA",()=>{
  const row={template:"free-v3"};
  const versions=["en","ru","es","tr","zh","ja","de","fr"].map(l=>localized(row,l));
  assert.equal(new Set(versions.map(x=>x.title)).size,8);
  for(const v of versions) {assert(v.body.length<=600 && v.body.includes("50"));assert.equal(v.cta_action,"cards");}
  assert.deepEqual(localized(row,"it"),versions[0]);
});
test("Only supported push endpoints and valid key lengths",()=>{
  const keys={auth:"A".repeat(22),p256dh:"B".repeat(87)};
  assert(validDevice({keys,endpoint:"https://web.push.apple.com/sample"}));
  assert(!validDevice({keys,endpoint:"https://example.com"}));
  assert(!validDevice({keys,endpoint:"http://web.push.apple.com/sample"}));
});

test("Push dispatch skips accounts created after the announcement",async t=>{
  const service=(await import("web-push")).default;
  const sent=[];
  t.mock.method(service,"sendNotification",async(device,payload)=>sent.push([device.endpoint,JSON.parse(payload).title]));
  const devices=["early","late"].map(user_id=>({user_id,lang:"ru",endpoint:"https://fcm.googleapis.com/"+user_id,
    keys:{auth:"A".repeat(22),p256dh:"B".repeat(87)}}));
  const db={from(name){
    return {select(){return this},eq(){return this},order(){return this},limit(){
      assert.equal(name,"news_devices");return {data:devices}
    },maybeSingle(){assert.equal(name,"news_keys");return {data:{}}}};
  }};
  const send=newsPush({get(){},post(){}},db,null,null,async id=>({...profile,accountCreatedAt:id==="early"?"2026-12-20":"2026-12-27"}));
  const result=await send({audience:"existing",template:"free-v3",created_at:"2026-12-26"});
  assert.deepEqual(result,{accepted:1,failed:0});
  assert.deepEqual(sent,[[devices[0].endpoint,"Больше возможностей бесплатно"]]);
});
