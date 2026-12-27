import {google} from "googleapis";
import {readFileSync} from "node:fs";

const project="magic-read-a7571";
export const androidDevice=value=>typeof value==="string" && /^fcm:[A-Za-z0-9_:\-]{40,1024}$/.test(value);
let auth;
export async function firebaseAuth(){
  if(!auth){
    const key=JSON.parse(readFileSync("/etc/secrets/firebase.json","utf8"));
    if(key.project_id!==project || !key.client_email || !key.private_key) throw Error("Invalid Firebase configuration");
    auth=new google.auth.JWT({email:key.client_email,key:key.private_key,
      scopes:["https://www.googleapis.com/auth/firebase.messaging"]});
  }
  const {token}=await auth.getAccessToken();
  if(!token) throw Error("Firebase authentication failed");
  return token;
}

export function androidSender(access=firebaseAuth,post=fetch){
  return {
    close(){},
    async send(endpoint,{title,body,cta_action},ttl){
      if(!androidDevice(endpoint)) throw Error("Invalid device");
      const message={token:endpoint.slice(4),notification:{title,body},
        data:{action:cta_action||""},android:{ttl:ttl+"s",restricted_package_name:"com.magicread.app"}};
      const response=await post("https://fcm.googleapis.com/v1/projects/"+project+"/messages:send",{
        method:"POST",signal:AbortSignal.timeout(10000),
        headers:{Authorization:"Bearer "+await access(),"Content-Type":"application/json"},
        body:JSON.stringify({message})
      });
      if(!response.ok){
        const result=await response.json().catch(()=>null);
        const expired=result?.error?.details?.some(d=>d.errorCode==="UNREGISTERED");
        throw Object.assign(Error("FCM rejected push"),{statusCode:expired?410:response.status});
      }
    }
  };
}
