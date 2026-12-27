import test from "node:test";
import assert from "node:assert/strict";
import {testApplePush} from "../lib/appleTest.js";
test("iOS test requires one matching verified device and never broadcasts",async()=>{
  const device={user_id:"a",endpoint:"apns:"+"1".repeat(64)};
  const rows=[{user_id:"b",endpoint:"apns:"+"2".repeat(64)},device];
  const db={from:()=>({data:rows,select(){return this},like(){return this},eq(k,v){this.data=this.data.filter(r=>r[k]===v);return this},limit(){return this}}),
    auth:{admin:{getUserById:async id=>({data:{user:{email:id+"@example.org",email_confirmed_at:"verified"}}})}}};
  const sent=[];
  const run=email=>testApplePush(db,email,()=>({send:endpoint=>sent.push(endpoint),close(){}}));
  assert.ok((await run("nobody@example.org")).error);
  assert.ok((await run("A@example.org")).accepted);
  rows.push({...device,endpoint:"apns:"+"3".repeat(64)});
  assert.ok((await run("a@example.org")).error);
  assert.deepEqual(sent,[device.endpoint]);
});
