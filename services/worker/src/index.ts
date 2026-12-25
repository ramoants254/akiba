import amqp from 'amqplib';
import pg from 'pg';
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const queue='akiba.events';
async function start(){
  const conn=await amqp.connect(process.env.RABBITMQ_URL!);
  const channel=await conn.createConfirmChannel();
  await channel.assertExchange('akiba.dead','direct',{durable:true});
  await channel.assertQueue('akiba.events.dlq',{durable:true});
  await channel.bindQueue('akiba.events.dlq','akiba.dead','failed');
  await channel.assertQueue('akiba.events.retry',{durable:true,arguments:{'x-message-ttl':10000,'x-dead-letter-exchange':'','x-dead-letter-routing-key':queue}});
  await channel.assertQueue(queue,{durable:true,arguments:{'x-dead-letter-exchange':'akiba.dead','x-dead-letter-routing-key':'failed'}});
  await channel.prefetch(10);
  await channel.consume(queue,async msg=>{
    if(!msg)return;
    const client=await pool.connect();
    try{
      const event=JSON.parse(msg.content.toString());
      await client.query('BEGIN');
      await client.query('INSERT INTO audit_log(event_id,event_type,payload) VALUES($1,$2,$3) ON CONFLICT(event_id) DO NOTHING',[event.id,event.type,event.payload]);
      if(event.type==='transaction.created'){
        const accounts=await client.query('SELECT id,user_id FROM accounts WHERE id=ANY($1::uuid[]) AND user_id IS NOT NULL',[ [event.payload.senderAccountId,event.payload.recipientAccountId] ]);
        for(const account of accounts.rows){
          const isSender=account.id===event.payload.senderAccountId;
          const held=event.payload.status==='flagged';
          await client.query('INSERT INTO notifications(event_id,user_id,title,body) VALUES($1,$2,$3,$4) ON CONFLICT(event_id,user_id) DO NOTHING',[
            event.id,account.user_id,held?'Transfer held for review':isSender?'Transfer sent':'Money received',
            held?'A transfer was held for a safety review. Your balance has not changed.':isSender?'Your transfer was completed.':'A transfer was added to your account.'
          ]);
        }
      }else if(event.type==='user.registered'){
        await client.query('INSERT INTO notifications(event_id,user_id,title,body) VALUES($1,$2,$3,$4) ON CONFLICT(event_id,user_id) DO NOTHING',[event.id,event.payload.userId,'Welcome to Akiba','Your account is ready to use.']);
      }else if(event.type==='deposit.completed'||event.type==='deposit.failed'){
        const user=(await client.query('SELECT user_id FROM accounts WHERE id=$1',[event.payload.accountId])).rows[0];
        if(user?.user_id)await client.query('INSERT INTO notifications(event_id,user_id,title,body) VALUES($1,$2,$3,$4) ON CONFLICT(event_id,user_id) DO NOTHING',[
          event.id,user.user_id,event.type==='deposit.completed'?'Deposit received':'Deposit not completed',event.type==='deposit.completed'?'Your M-Pesa deposit has been added to your account.':'Your M-Pesa deposit was not completed. No funds were added.'
        ]);
      }
      await client.query('COMMIT');
      channel.ack(msg);
    }catch(error){
      await client.query('ROLLBACK');console.error('Event processing failed',error);
      const retries=Number(msg.properties.headers?.['x-retry-count']||0);
      if(retries<5){channel.sendToQueue('akiba.events.retry',msg.content,{persistent:true,contentType:'application/json',headers:{...msg.properties.headers,'x-retry-count':retries+1}});await channel.waitForConfirms();channel.ack(msg)}
      else{channel.publish('akiba.dead','failed',msg.content,{persistent:true,contentType:'application/json',headers:{...msg.properties.headers,'x-retry-count':retries}});await channel.waitForConfirms();channel.ack(msg)}
    }
    finally{client.release()}
  });
  console.log('Akiba worker consuming durable events');
  const publishPending=async()=>{
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      const rows=await client.query('SELECT id,event_type,payload FROM outbox_events WHERE published_at IS NULL ORDER BY created_at LIMIT 25 FOR UPDATE SKIP LOCKED');
      for(const row of rows.rows){
        channel.sendToQueue(queue,Buffer.from(JSON.stringify({id:row.id,type:row.event_type,payload:row.payload})),{persistent:true,contentType:'application/json'});
        await channel.waitForConfirms();
        await client.query('UPDATE outbox_events SET published_at=now() WHERE id=$1',[row.id]);
      }
      await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK');console.error('Outbox publishing failed',error)}finally{client.release()}
  };
  setInterval(()=>void publishPending(),1000);
  void publishPending();
  conn.on('close',()=>process.exit(1));
}
start().catch(error=>{console.error(error);process.exit(1)});
