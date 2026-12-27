import {appleDevice,appleSender} from "./apns.js";

// Only inspect accounts with an iOS subscription. Never return device tokens.
export async function testApplePush(db,address,createSender=appleSender){
  const email=String(address||"").trim().toLowerCase();
  if(!/^[^@\s]+@[^@\s]+$/.test(email)) return {error:"Enter your Magic Read account email."};
  const {data,error}=await db.from("news_devices").select("user_id").like("endpoint","apns:%").limit(101);
  if(error) throw error;
  if(data.length>100) return {error:"Too many devices for email lookup."};
  for(const id of new Set(data.map(d=>d.user_id))){
    const result=await db.auth.admin.getUserById(id);
    if(result.error) throw result.error;
    const user=result.data.user;
    if(user?.email?.toLowerCase()!==email || !user.email_confirmed_at) continue;
    const devices=await db.from("news_devices").select("endpoint").eq("user_id",id).like("endpoint","apns:%").limit(2);
    if(devices.error) throw devices.error;
    if(devices.data.length>1) return {error:"Multiple iOS devices. No test sent."};
    const endpoint=devices.data[0]?.endpoint;
    if(!appleDevice(endpoint)) break;
    const sender=createSender();
    try {
      await sender.send(endpoint,{title:"Magic Read",body:"Test notification 🔔",cta_action:"home"},120);
      return {accepted:true};
    } finally {sender.close();}
  }
  return {error:"No subscribed iOS device found for this verified Magic Read account."};
}
