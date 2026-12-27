import test from "node:test";
import assert from "node:assert/strict";
import {androidSender,androidDevice} from "../lib/fcm.js";
import {testAndroidPush} from "../lib/appleTest.js";
const token="AbC:"+"x".repeat(120);
const endpoint="fcm:"+token;
test("FCM preserves case and only removes unregistered tokens",async()=>{
  assert.ok(androidDevice(endpoint));
  assert.ok(!androidDevice("apns:"+token));
  let code="NOT_FOUND";
  const sender=androidSender(async()=>"mock",async(url,options)=>{
    const {message}=JSON.parse(options.body);
    assert.equal(message.token,token);
    assert.equal(message.android.ttl,"120s");
    assert.equal(message.data.action,"home");
    return {ok:false,status:404,json:async()=>({error:{details:[{errorCode:code}]}})};
  });
  const send=()=>sender.send(endpoint,{title:"Test",body:"Test",cta_action:"home"},120);
  await assert.rejects(send(),{statusCode:404});
  code="UNREGISTERED";
  await assert.rejects(send(),{statusCode:410});
});
test("Android test selects only FCM endpoints",async()=>{
  const db={from:()=>({select(){return this},like(k,v){assert.equal(v,"fcm:%");return this},limit(){return {data:[]}}})};
  assert.match((await testAndroidPush(db,"a@example.org")).error,/Android/);
});
