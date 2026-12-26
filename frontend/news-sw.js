self.addEventListener("push",event=>{
  const msg=event.data?.json();
  if (!msg?.title) return;
  event.waitUntil(self.registration.showNotification(msg.title,{
    body:msg.body,tag:"news-"+msg.id,icon:"/favicon-192x192.png",data:msg.action
  }));
});
self.addEventListener("notificationclick",event=>{
  event.notification.close();
  const action=event.notification.data;
  const path=["read","cards","video","home"].includes(action) ? "/?news="+action : "/";
  event.waitUntil(self.clients.openWindow(typeof action==="string" && action.startsWith("https://") ? action : path));
});
