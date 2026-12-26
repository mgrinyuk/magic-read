import http2 from "node:http2";
import {readFileSync} from "node:fs";
import jwt from "jsonwebtoken";

export const appleDevice = endpoint => typeof endpoint==="string" && /^apns:[a-f0-9]{64}$/.test(endpoint);
let cached;
export function appleAuth(){
  const kid=process.env.APNS_KEY_ID?.trim();
  if(!/^[A-Z0-9]{10}$/.test(kid||"")) throw Error("Missing Apple Key ID");
  if(cached?.kid===kid && cached.until>Date.now()) return cached.token;
  const key=readFileSync("/etc/secrets/apns.p8");
  const token=jwt.sign({iss:"7Q48DX4AH9"},key,{algorithm:"ES256",keyid:kid});
  cached={kid,token,until:Date.now()+45*60000};
  return token;
}

export function appleSender(connect=http2.connect,auth=appleAuth){
  let client;
  return {
    close(){ client?.close(); },
    async send(endpoint,{title,body,cta_action},ttl){
      if(!appleDevice(endpoint)) throw Error("Invalid Apple device");
      const token=auth();
      if(!client || client.closed || client.destroyed){
        client=connect("https://api.push.apple.com");
        client.on("error",()=>{ /* Each stream handles its own error. */ });
        const current=client; current.setTimeout(15000,()=>current.destroy());
      }
      const payload=JSON.stringify({aps:{alert:{title,body},sound:"default"},action:cta_action});
      if(Buffer.byteLength(payload)>4096) throw Error("Push too large");
      await new Promise((resolve,reject)=>{
        const stream=client.request({
          ":method":"POST",":path":"/3/device/"+endpoint.slice(5),
          authorization:"bearer "+token,"apns-topic":"com.magicread.ios",
          "apns-push-type":"alert","apns-expiration":String(Math.floor(Date.now()/1000)+ttl)
        });
        stream.on("error",reject);
        stream.setTimeout(8000,()=>stream.destroy(Error("APNs timeout")));
        stream.once("response",headers=>{
          const statusCode=headers[":status"];
          if(statusCode===200) resolve();
          else reject(Object.assign(Error("APNs rejected notification"),{statusCode}));
        });
        stream.once("close",()=>reject(Error("APNs closed")));
        stream.resume();
        stream.end(payload);
      });
    }
  };
}
