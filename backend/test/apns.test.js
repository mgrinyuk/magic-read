import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {appleSender,appleDevice} from "../lib/apns.js";

const endpoint="apns:"+"a".repeat(64);
test("Apple tokens are distinct from web push endpoints",()=>{
  assert.ok(appleDevice(endpoint));
  assert.ok(!appleDevice("https://web.push.apple.com/abc"));
  assert.ok(!appleDevice(endpoint+"/extra"));
});
test("Apple production topic, payload and expired token handling",async()=>{
  let status=200;
  const sender=appleSender(host=>{
    assert.equal(host,"https://api.push.apple.com");
    return Object.assign(new EventEmitter(),{
      close(){},setTimeout(){},
      request(headers){
        assert.equal(headers["apns-topic"],"com.magicread.ios");
        assert.equal(headers[":path"],"/3/device/"+endpoint.slice(5));
        return Object.assign(new EventEmitter(),{
          setTimeout(){},resume(){},end(payload){
            assert.equal(JSON.parse(payload).aps.alert.title,"Новости");
            this.emit("response",{":status":status});
          }
        });
      }
    });
  },()=>"mock");
  const send=()=>sender.send(endpoint,{title:"Новости",body:"Тест"},60);
  await send();
  status=410;
  await assert.rejects(send(),{statusCode:410});
  sender.close();
});
