import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import argon2 from 'argon2';
import pg from 'pg';
import { z } from 'zod';
import { Redis } from 'ioredis';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { requestStkPush, MpesaProviderError } from './payments/mpesa.js';

const { Pool } = pg;
const jwtSecret=process.env.JWT_SECRET||'';
if(jwtSecret.length<32||jwtSecret.includes('replace-this'))throw new Error('Set JWT_SECRET to a unique random value of at least 32 characters before starting the API.');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const metrics=new Registry();collectDefaultMetrics({register:metrics});
const httpRequests=new Counter({name:'akiba_http_requests_total',help:'HTTP requests by route and status.',labelNames:['method','route','status_code'],registers:[metrics]});
const httpLatency=new Histogram({name:'akiba_http_request_duration_seconds',help:'HTTP request duration in seconds.',labelNames:['method','route'],registers:[metrics],buckets:[0.01,0.025,0.05,0.1,0.25,0.5,1,2,5]});
const redis=new Redis(process.env.REDIS_URL||'redis://redis:6379',{maxRetriesPerRequest:1});
await redis.ping();
async function migrate(){
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  const directory=fileURLToPath(new URL('../migrations/',import.meta.url));
  const files=(await readdir(directory)).filter(x=>/^\d+_[a-z0-9_-]+\.sql$/i.test(x)).sort();
  for(const file of files){
    const version=file.slice(0,-4),migration=await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'),client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('akiba-schema-migrations'))");
      const found=await client.query('SELECT version FROM schema_migrations WHERE version=$1',[version]);
      if(!found.rowCount){await client.query(migration);await client.query('INSERT INTO schema_migrations(version) VALUES($1)',[version]);}
      await client.query('COMMIT');
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }
}
await migrate();
const app = Fastify({
  logger:{serializers:{req:(req:any)=>({method:req.method,url:String(req.url).replace(/(\/webhooks\/mpesa\/)[^/?]+/,'$1[redacted]'),hostname:req.hostname,remoteAddress:req.ip})}},
  requestIdHeader:false,genReqId:()=>randomUUID()
});
const allowedOrigins=(process.env.WEB_ORIGIN||'http://localhost:3000').split(',').map(x=>x.trim());
await app.register(cors, { origin: allowedOrigins, credentials: true });
await app.register(cookie);
await app.register(helmet);
await app.register(rateLimit, { redis, max: 120, timeWindow: '1 minute' });
await app.register(jwt, { secret: jwtSecret, cookie: { cookieName: 'akiba_access', signed: false } });
app.addHook('onClose',async()=>{await redis.quit();await pool.end()});
app.addHook('onRequest',async(req,reply)=>{reply.header('x-request-id',req.id);const origin=req.headers.origin;if(origin&&!allowedOrigins.includes(origin))return reply.code(403).send({error:'Origin not allowed'});});
app.addHook('onRequest',async(req:any)=>{req.metricStart=process.hrtime.bigint()});
app.addHook('onResponse',async(req:any,reply)=>{const route=req.routeOptions?.url||'unmatched';httpRequests.inc({method:req.method,route,status_code:String(reply.statusCode)});if(req.metricStart)httpLatency.observe({method:req.method,route},Number(process.hrtime.bigint()-req.metricStart)/1e9)});
const auth = async (request: any, reply: any) => {
  try {
    const bearer=request.headers.authorization?.replace(/^Bearer\s+/i,'');
    const claims=await request.jwtVerify(bearer?{token:bearer}:{onlyCookie:true});
    if(claims.mfa)return reply.code(401).send({error:'Complete authenticator verification to continue'});
  } catch { return reply.code(401).send({ error: 'Sign in to continue' }); }
};
const publicUser = (u: any) => ({ id: u.id, name: u.name, email: u.email });
const cookieOptions={httpOnly:true,secure:process.env.COOKIE_SECURE==='true',sameSite:'strict' as const};
const cookiePathPrefix=(process.env.COOKIE_PATH_PREFIX||'').replace(/\/$/,'');
const setSession=async(reply:any,user:any)=>{
  const access=app.jwt.sign({id:user.id,email:user.email},{expiresIn:'15m'});
  const refresh=randomBytes(48).toString('base64url');
  await pool.query("INSERT INTO refresh_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '30 days')",[user.id,createHash('sha256').update(refresh).digest('hex')]);
  reply.setCookie('akiba_access',access,{...cookieOptions,path:'/',maxAge:900});
  reply.setCookie('akiba_refresh',refresh,{...cookieOptions,path:`${cookiePathPrefix}/auth`,maxAge:2592000});
};
const base32Alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(data:Buffer){let bits=0,value=0,out='';for(const byte of data){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=base32Alphabet[(value>>>(bits-5))&31];bits-=5;}}if(bits)out+=base32Alphabet[(value<<(5-bits))&31];return out;}
function base32Decode(input:string){let bits=0,value=0,out:number[]=[];for(const c of input.toUpperCase().replace(/=+$/,'')){const n=base32Alphabet.indexOf(c);if(n<0)throw new Error('Invalid TOTP secret');value=(value<<5)|n;bits+=5;if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8;}}return Buffer.from(out);}
function encryptTotp(secret:string){const raw=process.env.MFA_ENCRYPTION_KEY||'';if(!/^[0-9a-fA-F]{64}$/.test(raw))throw new Error('MFA_ENCRYPTION_KEY must be 32 bytes encoded as 64 hex characters');const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(raw,'hex'),iv),encrypted=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);return `${iv.toString('hex')}.${cipher.getAuthTag().toString('hex')}.${encrypted.toString('hex')}`;}
function decryptTotp(value:string){const raw=process.env.MFA_ENCRYPTION_KEY||'';if(!/^[0-9a-fA-F]{64}$/.test(raw))throw new Error('MFA encryption is not configured');const [iv,tag,data]=value.split('.'),decipher=createDecipheriv('aes-256-gcm',Buffer.from(raw,'hex'),Buffer.from(iv,'hex'));decipher.setAuthTag(Buffer.from(tag,'hex'));return Buffer.concat([decipher.update(Buffer.from(data,'hex')),decipher.final()]).toString('utf8');}
function totp(secret:string,at=Date.now()){const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(at/30000)));const digest=createHmac('sha1',base32Decode(secret)).update(counter).digest();const offset=digest[digest.length-1]&15;const code=((digest.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0');return code;}
function matchingTotpStep(secret:string,code:string){if(!/^\d{6}$/.test(code))return null;const current=Math.floor(Date.now()/30000);for(const step of [current-1,current,current+1]){const expected=Buffer.from(totp(secret,step*30000)),actual=Buffer.from(code);if(timingSafeEqual(expected,actual))return step;}return null;}
function verifyTotp(secret:string,code:string){return matchingTotpStep(secret,code)!==null;}
const accountFor = async (userId: string) => (await pool.query('SELECT id,name,currency FROM accounts WHERE user_id=$1 ORDER BY created_at LIMIT 1', [userId])).rows[0];
function rulesScore(input:{amount:number;account_age_days:number;transfers_last_hour:number;new_recipient:boolean}){
  let value=0.02;const reasons:string[]=[];
  if(input.amount>=5_000_000){value+=0.65;reasons.push('Transfer amount is unusually large');}
  else if(input.amount>=1_000_000){value+=0.25;reasons.push('Transfer amount is above the usual range');}
  if(input.account_age_days<2){value+=0.25;reasons.push('Account is less than two days old');}
  if(input.transfers_last_hour>=8){value+=0.35;reasons.push('High transfer activity in the last hour');}
  if(input.new_recipient){value+=0.08;reasons.push('Recipient has not received a transfer from this account before');}
  value=Math.min(value,0.99);
  return {score:Number(value.toFixed(4)),risk:value>=0.7?'high':value>=0.35?'medium':'low',reasons,model_version:'rules-v1'};
}
app.get('/health', async () => ({ status: 'ok', service: 'core-api' }));
app.get('/metrics',async(_req,reply)=>{reply.header('content-type',metrics.contentType);return metrics.metrics()});
app.get('/openapi.yaml',async(_req,reply)=>{reply.type('application/yaml');return readFile(fileURLToPath(new URL('../openapi.yaml',import.meta.url)),'utf8')});
app.post('/auth/register', {config:{rateLimit:{max:8,timeWindow:'1 minute'}}}, async (request, reply) => {
  const parsed = z.object({ name:z.string().trim().min(2).max(80), email:z.string().email().max(254), password:z.string().min(12).max(100) }).safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: 'Enter a name, valid email, and password of at least 12 characters' });
  const { name, email, password } = parsed.data;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = (await client.query('INSERT INTO users(name,email,password_hash) VALUES($1,lower($2),$3) RETURNING id,name,email', [name,email,await argon2.hash(password,{type:argon2.argon2id})])).rows[0];
    const account=(await client.query('INSERT INTO accounts(user_id,name) VALUES($1,$2) RETURNING id', [user.id, `${name.split(' ')[0]}'s account`])).rows[0];
    await client.query('INSERT INTO outbox_events(event_type,payload) VALUES($1,$2)', ['user.registered', JSON.stringify({userId:user.id,email:user.email})]);
    await client.query('COMMIT');
    await setSession(reply,user);
    return reply.code(201).send({user:publicUser(user)});
  } catch (e:any) { await client.query('ROLLBACK'); if(e.code==='23505') return reply.code(409).send({error:'An account with this email already exists'}); throw e; }
  finally { client.release(); }
});
app.post('/auth/login', {config:{rateLimit:{max:8,timeWindow:'1 minute'}}}, async (request, reply) => {
  const parsed=z.object({email:z.string().email(),password:z.string().min(1)}).safeParse(request.body);
  if(!parsed.success) return reply.code(400).send({error:'Enter your email and password'});
  const normalized=parsed.data.email.toLowerCase();
  const lock=(await pool.query('SELECT locked_until FROM auth_lockouts WHERE email=$1',[normalized])).rows[0];
  if(lock?.locked_until&&new Date(lock.locked_until).getTime()>Date.now())return reply.code(423).send({error:'Sign-in is temporarily locked. Try again later.'});
  const user=(await pool.query('SELECT id,name,email,password_hash,totp_enabled FROM users WHERE email=$1',[normalized])).rows[0];
  if(!user || !(await argon2.verify(user.password_hash,parsed.data.password))){
    const attempt=await pool.query(`INSERT INTO auth_lockouts(email,failed_count,locked_until,last_failed_at) VALUES($1,1,NULL,now())
      ON CONFLICT(email) DO UPDATE SET failed_count=CASE WHEN auth_lockouts.last_failed_at<now()-interval '15 minutes' THEN 1 ELSE auth_lockouts.failed_count+1 END,
      locked_until=CASE WHEN (CASE WHEN auth_lockouts.last_failed_at<now()-interval '15 minutes' THEN 1 ELSE auth_lockouts.failed_count+1 END)>=5 THEN now()+interval '15 minutes' ELSE NULL END,
      last_failed_at=now() RETURNING failed_count`,[normalized]);
    return reply.code(attempt.rows[0].failed_count>=5?423:401).send({error:attempt.rows[0].failed_count>=5?'Sign-in is temporarily locked. Try again later.':'Email or password is incorrect'});
  }
  await pool.query('DELETE FROM auth_lockouts WHERE email=$1',[normalized]);
  if(user.totp_enabled)return {mfaRequired:true,challenge:app.jwt.sign({id:user.id,email:user.email,mfa:true},{expiresIn:'5m'})};
  await setSession(reply,user);
  return {user:publicUser(user)};
});
app.post('/auth/mfa/verify',{config:{rateLimit:{max:8,timeWindow:'1 minute'}}},async(req:any,reply)=>{
  const p=z.object({challenge:z.string().min(20),code:z.string().length(6)}).safeParse(req.body);
  if(!p.success)return reply.code(400).send({error:'Enter the six-digit authenticator code'});
  let claims:any;try{claims=app.jwt.verify(p.data.challenge)}catch{return reply.code(401).send({error:'Authenticator challenge expired. Sign in again.'})}
  if(!claims.mfa||!claims.id)return reply.code(401).send({error:'Invalid authenticator challenge'});
  const user=(await pool.query('SELECT id,name,email,totp_secret,totp_enabled,totp_last_step FROM users WHERE id=$1',[claims.id])).rows[0];
  if(!user?.totp_enabled||!user.totp_secret)return reply.code(401).send({error:'Authenticator code is incorrect'});
  const step=matchingTotpStep(decryptTotp(user.totp_secret),p.data.code);
  if(step===null)return reply.code(401).send({error:'Authenticator code is incorrect'});
  const accepted=await pool.query('UPDATE users SET totp_last_step=$1 WHERE id=$2 AND (totp_last_step IS NULL OR totp_last_step<$1)',[step,user.id]);
  if(!accepted.rowCount)return reply.code(401).send({error:'This authenticator code was already used. Wait for the next code.'});
  await setSession(reply,user);return {user:publicUser(user)};
});
app.post('/auth/refresh',async(req:any,reply)=>{
  const old=req.cookies.akiba_refresh;
  if(!old)return reply.code(401).send({error:'Sign in again to continue'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const session=(await client.query('SELECT s.id,s.user_id,u.name,u.email FROM refresh_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() FOR UPDATE OF s',[createHash('sha256').update(old).digest('hex')])).rows[0];
    if(!session){await client.query('ROLLBACK');reply.clearCookie('akiba_access',{path:'/'});reply.clearCookie('akiba_refresh',{path:`${cookiePathPrefix}/auth`});return reply.code(401).send({error:'Session expired. Sign in again.'});}
    await client.query('UPDATE refresh_sessions SET revoked_at=now() WHERE id=$1',[session.id]);
    const refresh=randomBytes(48).toString('base64url');
    await client.query("INSERT INTO refresh_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '30 days')",[session.user_id,createHash('sha256').update(refresh).digest('hex')]);
    await client.query('COMMIT');
    const access=app.jwt.sign({id:session.user_id,email:session.email},{expiresIn:'15m'});
    reply.setCookie('akiba_access',access,{...cookieOptions,path:'/',maxAge:900});
    reply.setCookie('akiba_refresh',refresh,{...cookieOptions,path:`${cookiePathPrefix}/auth`,maxAge:2592000});
    return {user:publicUser(session)};
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
});
app.post('/auth/logout',async(req:any,reply)=>{
  const refresh=req.cookies.akiba_refresh;
  if(refresh)await pool.query('UPDATE refresh_sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL',[createHash('sha256').update(refresh).digest('hex')]);
  reply.clearCookie('akiba_access',{path:'/'});reply.clearCookie('akiba_refresh',{path:`${cookiePathPrefix}/auth`});
  return reply.code(204).send();
});
app.get('/me',{preHandler:auth},async(req:any)=>({user:publicUser((await pool.query('SELECT id,name,email FROM users WHERE id=$1',[req.user.id])).rows[0])}));
app.patch('/me',{preHandler:auth},async(req:any,reply)=>{
  const p=z.object({name:z.string().trim().min(2).max(80)}).safeParse(req.body);
  if(!p.success)return reply.code(400).send({error:'Enter a name between 2 and 80 characters'});
  const user=(await pool.query('UPDATE users SET name=$1 WHERE id=$2 RETURNING id,name,email',[p.data.name,req.user.id])).rows[0];
  return {user:publicUser(user)};
});
app.post('/auth/password',{preHandler:auth},async(req:any,reply)=>{
  const p=z.object({currentPassword:z.string().min(1),newPassword:z.string().min(12).max(100)}).safeParse(req.body);
  if(!p.success)return reply.code(400).send({error:'Use a new password with at least 12 characters'});
  const row=(await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.user.id])).rows[0];
  if(!await argon2.verify(row.password_hash,p.data.currentPassword))return reply.code(400).send({error:'Current password is incorrect'});
  await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2',[await argon2.hash(p.data.newPassword,{type:argon2.argon2id}),req.user.id]);
  await pool.query('UPDATE refresh_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',[req.user.id]);
  reply.clearCookie('akiba_access',{path:'/'});reply.clearCookie('akiba_refresh',{path:`${cookiePathPrefix}/auth`});
  return reply.code(204).send();
});
app.post('/auth/mfa/setup',{preHandler:auth},async(req:any,reply)=>{
  try{const secret=base32Encode(randomBytes(20));await pool.query('UPDATE users SET totp_pending_secret=$1 WHERE id=$2',[encryptTotp(secret),req.user.id]);const email=encodeURIComponent(req.user.email);return {secret,otpauthUrl:`otpauth://totp/Akiba:${email}?secret=${secret}&issuer=Akiba&algorithm=SHA1&digits=6&period=30`};}
  catch(e:any){return reply.code(503).send({error:e.message||'MFA encryption is not configured'});}
});
app.get('/auth/mfa/status',{preHandler:auth},async(req:any)=>({enabled:Boolean((await pool.query('SELECT totp_enabled FROM users WHERE id=$1',[req.user.id])).rows[0]?.totp_enabled)}));
app.post('/auth/mfa/enable',{preHandler:auth,config:{rateLimit:{max:8,timeWindow:'1 minute'}}},async(req:any,reply)=>{
  const p=z.object({code:z.string().length(6)}).safeParse(req.body);if(!p.success)return reply.code(400).send({error:'Enter the six-digit authenticator code'});
  const row=(await pool.query('SELECT totp_pending_secret FROM users WHERE id=$1',[req.user.id])).rows[0];
  if(!row?.totp_pending_secret)return reply.code(400).send({error:'Start authenticator setup first'});
  if(!verifyTotp(decryptTotp(row.totp_pending_secret),p.data.code))return reply.code(400).send({error:'Authenticator code is incorrect'});
  const step=matchingTotpStep(decryptTotp(row.totp_pending_secret),p.data.code);
  await pool.query('UPDATE users SET totp_secret=totp_pending_secret,totp_pending_secret=NULL,totp_enabled=true,totp_last_step=$1 WHERE id=$2',[step,req.user.id]);
  return {enabled:true};
});
app.post('/auth/mfa/disable',{preHandler:auth,config:{rateLimit:{max:8,timeWindow:'1 minute'}}},async(req:any,reply)=>{
  const p=z.object({password:z.string().min(1),code:z.string().length(6)}).safeParse(req.body);if(!p.success)return reply.code(400).send({error:'Enter your password and authenticator code'});
  const row=(await pool.query('SELECT password_hash,totp_secret,totp_enabled FROM users WHERE id=$1',[req.user.id])).rows[0];
  if(!await argon2.verify(row.password_hash,p.data.password)||!row.totp_enabled||!verifyTotp(decryptTotp(row.totp_secret),p.data.code))return reply.code(400).send({error:'Password or authenticator code is incorrect'});
  await pool.query('UPDATE users SET totp_secret=NULL,totp_pending_secret=NULL,totp_enabled=false WHERE id=$1',[req.user.id]);
  return {enabled:false};
});
app.get('/accounts',{preHandler:auth},async(req:any,reply)=>{
  const account=await accountFor(req.user.id); if(!account) return reply.code(404).send({error:'Account not found'});
  const result=await pool.query('SELECT COALESCE(sum(amount),0)::bigint AS balance FROM ledger_entries WHERE account_id=$1',[account.id]);
  return {accounts:[{...account,balance:Number(result.rows[0].balance)}]};
});
app.get('/transactions',{preHandler:auth},async(req:any)=>{
  const account=await accountFor(req.user.id); if(!account) return {transactions:[]};
  const rows=await pool.query(`SELECT t.id,t.amount,t.description,t.status,t.risk_score,t.risk_reasons,t.created_at,
    CASE WHEN t.sender_account_id=$1 THEN 'outgoing' ELSE 'incoming' END AS direction,
    CASE WHEN t.sender_account_id=$1 THEN ru.name ELSE COALESCE(su.name,CASE WHEN t.source_payment_id IS NOT NULL THEN 'M-Pesa' END) END AS counterparty,
    CASE WHEN t.sender_account_id=$1 THEN ru.email ELSE su.email END AS counterparty_email
    FROM transactions t LEFT JOIN accounts ra ON ra.id=t.recipient_account_id LEFT JOIN users ru ON ru.id=ra.user_id
    LEFT JOIN accounts sa ON sa.id=t.sender_account_id LEFT JOIN users su ON su.id=sa.user_id
    WHERE t.sender_account_id=$1 OR t.recipient_account_id=$1 ORDER BY t.created_at DESC LIMIT 100`,[account.id]);
  return {transactions:rows.rows};
});
app.post('/transfers',{preHandler:auth},async(req:any,reply)=>{
  const parsed=z.object({recipientEmail:z.string().email(),amount:z.number().int().positive().max(100000000),description:z.string().trim().max(140).default('')}).safeParse(req.body);
  if(!parsed.success) return reply.code(400).send({error:'Enter a valid recipient email and amount in cents'});
  const idem=String(req.headers['idempotency-key']||''); if(!idem || idem.length>120) return reply.code(400).send({error:'A valid idempotency-key header is required'});
  const fingerprint=createHash('sha256').update(JSON.stringify({recipientEmail:parsed.data.recipientEmail.toLowerCase(),amount:parsed.data.amount,description:parsed.data.description})).digest('hex');
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const old=(await client.query('SELECT id,request_fingerprint FROM transactions WHERE idempotency_key=$1 AND sender_account_id=(SELECT id FROM accounts WHERE user_id=$2 ORDER BY created_at LIMIT 1)',[idem,req.user.id])).rows[0];
    if(old){await client.query('COMMIT');if(old.request_fingerprint!==fingerprint)return reply.code(409).send({error:'This idempotency key was already used for a different transfer'});return {transactionId:old.id,replayed:true};}
    const accounts=await client.query(`SELECT a.id,a.user_id FROM accounts a JOIN users u ON u.id=a.user_id WHERE (a.user_id=$1 OR u.email=lower($2)) ORDER BY a.id FOR UPDATE`,[req.user.id,parsed.data.recipientEmail]);
    const sender=accounts.rows.find((x:any)=>x.user_id===req.user.id),recipient=accounts.rows.find((x:any)=>x.user_id!==req.user.id);
    if(!recipient) {await client.query('ROLLBACK');return reply.code(404).send({error:'No Akiba user found with that email'});}
    const balance=Number((await client.query('SELECT COALESCE(sum(amount),0)::bigint AS n FROM ledger_entries WHERE account_id=$1',[sender.id])).rows[0].n);
    if(balance<parsed.data.amount){await client.query('ROLLBACK');return reply.code(400).send({error:'Insufficient funds'});}
    const signals=await client.query(`SELECT GREATEST(0,floor(extract(epoch FROM (now()-u.created_at))/86400))::int AS account_age_days,
      (SELECT count(*)::int FROM transactions WHERE sender_account_id=$1 AND created_at>now()-interval '1 hour') AS transfers_last_hour,
      NOT EXISTS(SELECT 1 FROM transactions WHERE sender_account_id=$1 AND recipient_account_id=$2) AS new_recipient
      FROM users u WHERE u.id=$3`,[sender.id,recipient.id,req.user.id]);
    const fraudInput={amount:parsed.data.amount,...signals.rows[0]};
    let score=rulesScore(fraudInput);
    try {
      const r=await fetch(`${process.env.FRAUD_ML_URL||'http://fraud-ml:8000'}/score`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(fraudInput),signal:AbortSignal.timeout(1500)});
      if(r.ok){const candidate=await r.json() as any;if(Number.isFinite(candidate.score)&&['low','medium','high'].includes(candidate.risk)&&Array.isArray(candidate.reasons))score=candidate;}
    }catch{req.log.warn('Fraud scoring service unavailable; using the local rules fallback');}
    const status=score.risk==='high'?'flagged':'completed';
    const tx=(await client.query('INSERT INTO transactions(sender_account_id,recipient_account_id,amount,description,status,risk_score,risk_reasons,idempotency_key,request_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,created_at,status,risk_score,risk_reasons',[sender.id,recipient.id,parsed.data.amount,parsed.data.description,status,score.score,score.reasons,idem,fingerprint])).rows[0];
    if(status!=='flagged') await client.query('INSERT INTO ledger_entries(transaction_id,account_id,amount) VALUES($1,$2,$3),($1,$4,$5)',[tx.id,sender.id,-parsed.data.amount,recipient.id,parsed.data.amount]);
    await client.query('INSERT INTO outbox_events(event_type,payload) VALUES($1,$2)', ['transaction.created', JSON.stringify({transactionId:tx.id,senderAccountId:sender.id,recipientAccountId:recipient.id,amount:parsed.data.amount,status})]);
    await client.query('COMMIT');
    return reply.code(201).send({transaction:{...tx,amount:parsed.data.amount},message:status==='flagged'?'Transfer recorded and flagged for review':'Transfer complete'});
  }catch(e:any){await client.query('ROLLBACK');if(e.code==='23505') {const old=await pool.query('SELECT id,request_fingerprint FROM transactions WHERE idempotency_key=$1 AND sender_account_id=(SELECT id FROM accounts WHERE user_id=$2 ORDER BY created_at LIMIT 1)',[idem,req.user.id]);if(old.rowCount){if(old.rows[0].request_fingerprint!==fingerprint)return reply.code(409).send({error:'This idempotency key was already used for a different transfer'});return {transactionId:old.rows[0].id,replayed:true};}}throw e;}finally{client.release();}
});
app.post('/deposits/mpesa',{preHandler:auth,config:{rateLimit:{max:4,timeWindow:'1 minute'}}},async(req:any,reply)=>{
  const p=z.object({phone:z.string().min(9).max(20),amountKes:z.number().int().min(1).max(250000)}).safeParse(req.body);
  if(!p.success)return reply.code(400).send({error:'Enter a Kenyan M-Pesa number and a whole-KES amount up to 250,000'});
  const digits=p.data.phone.replace(/\D/g,'');
  const phone=digits.startsWith('0')?`254${digits.slice(1)}`:digits;
  if(!/^254(?:7|1)\d{8}$/.test(phone))return reply.code(400).send({error:'Use a phone number such as 0712345678 or 254712345678'});
  const idem=String(req.headers['idempotency-key']||'');if(!idem||idem.length>120)return reply.code(400).send({error:'A valid idempotency-key header is required'});
  const account=await accountFor(req.user.id);if(!account)return reply.code(404).send({error:'Account not found'});
  const existing=(await pool.query('SELECT id,status,checkout_request_id,phone_number,amount_kes FROM payment_intents WHERE account_id=$1 AND idempotency_key=$2',[account.id,idem])).rows[0];
  if(existing){if(existing.phone_number!==phone||Number(existing.amount_kes)!==p.data.amountKes)return reply.code(409).send({error:'This idempotency key was already used for a different deposit request'});return {payment:existing,replayed:true};}
  let payment=(await pool.query('INSERT INTO payment_intents(account_id,phone_number,amount_kes,idempotency_key) VALUES($1,$2,$3,$4) ON CONFLICT(account_id,idempotency_key) DO NOTHING RETURNING id,status,created_at',[account.id,phone,p.data.amountKes,idem])).rows[0];
  if(!payment){payment=(await pool.query('SELECT id,status,checkout_request_id,phone_number,amount_kes FROM payment_intents WHERE account_id=$1 AND idempotency_key=$2',[account.id,idem])).rows[0];if(payment.phone_number!==phone||Number(payment.amount_kes)!==p.data.amountKes)return reply.code(409).send({error:'This idempotency key was already used for a different deposit request'});return {payment,replayed:true};}
  try{
    const data=await requestStkPush({phone,amountKes:p.data.amountKes,accountReference:`AK${payment.id.replaceAll('-','').slice(0,10)}`,description:'Akiba deposit',callbackUrl:process.env.MPESA_CALLBACK_URL||''});
    await pool.query('UPDATE payment_intents SET merchant_request_id=$1,checkout_request_id=$2 WHERE id=$3',[data.MerchantRequestID,data.CheckoutRequestID,payment.id]);
    return reply.code(202).send({payment:{...payment,checkoutRequestId:data.CheckoutRequestID},message:'M-Pesa prompt sent. Confirm it on your phone; the account updates after Safaricom confirms payment.'});
  }catch(error:any){
    if(error instanceof MpesaProviderError&&error.definite)await pool.query("UPDATE payment_intents SET status='failed',result_description=$1 WHERE id=$2",[error.message,payment.id]);
    return reply.code(error instanceof MpesaProviderError&&!error.definite?202:503).send({payment:{...payment,status:error instanceof MpesaProviderError&&!error.definite?'pending':'failed'},error:error.message||'M-Pesa request failed'});
  }
});
app.get('/deposits/:id',{preHandler:auth},async(req:any,reply)=>{
  const result=await pool.query('SELECT p.id,p.amount_kes,p.status,p.receipt_number,p.result_description,p.created_at,p.completed_at FROM payment_intents p JOIN accounts a ON a.id=p.account_id WHERE p.id=$1 AND a.user_id=$2',[req.params.id,req.user.id]);
  if(!result.rowCount)return reply.code(404).send({error:'Deposit not found'});
  return {payment:result.rows[0]};
});
app.post('/webhooks/mpesa/:secret',async(req:any,reply)=>{
  const secret=process.env.MPESA_CALLBACK_SECRET||'';
  if(secret.length<32||req.params.secret.length!==secret.length||!timingSafeEqual(Buffer.from(req.params.secret),Buffer.from(secret)))return reply.code(404).send({error:'Not found'});
  const callback=req.body?.Body?.stkCallback;
  if(!callback?.CheckoutRequestID||callback.ResultCode===undefined)return reply.code(400).send({error:'Invalid M-Pesa callback'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const payment=(await client.query('SELECT * FROM payment_intents WHERE checkout_request_id=$1 FOR UPDATE',[String(callback.CheckoutRequestID)])).rows[0];
    if(!payment){await client.query('ROLLBACK');return reply.code(404).send({error:'Payment intent not found'});}
    if(String(callback.MerchantRequestID)!==String(payment.merchant_request_id)){await client.query('ROLLBACK');return reply.code(400).send({error:'Payment callback merchant request does not match'});}
    if(payment.status!=='pending'){await client.query('COMMIT');return {ResultCode:0,ResultDesc:'Callback already processed'};}
    if(Number(callback.ResultCode)!==0){await client.query("UPDATE payment_intents SET status='failed',result_code=$1,result_description=$2 WHERE id=$3",[String(callback.ResultCode),String(callback.ResultDesc||'Payment failed').slice(0,500),payment.id]);await client.query('INSERT INTO outbox_events(event_type,payload) VALUES($1,$2)',['deposit.failed',JSON.stringify({paymentId:payment.id,accountId:payment.account_id})]);await client.query('COMMIT');return {ResultCode:0,ResultDesc:'Callback processed'};}
    const items=callback.CallbackMetadata?.Item||[];
    const metadata=Object.fromEntries(items.map((x:any)=>[x.Name,x.Value]));
    const amountKes=Number(metadata.Amount),receipt=String(metadata.MpesaReceiptNumber||''),callbackPhone=String(metadata.PhoneNumber||'');
    if(!Number.isInteger(amountKes)||amountKes!==Number(payment.amount_kes)||!receipt||callbackPhone!==payment.phone_number){await client.query('ROLLBACK');return reply.code(400).send({error:'Payment callback does not match the pending request'});}
    const reserve='00000000-0000-4000-8000-000000000001',cents=amountKes*100;
    const tx=(await client.query(`INSERT INTO transactions(sender_account_id,recipient_account_id,amount,description,source_payment_id,idempotency_key)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[reserve,payment.account_id,cents,`M-Pesa deposit ${receipt}`,payment.id,`mpesa:${payment.id}`])).rows[0];
    await client.query('INSERT INTO ledger_entries(transaction_id,account_id,amount) VALUES($1,$2,$3),($1,$4,$5)',[tx.id,reserve,-cents,payment.account_id,cents]);
    await client.query("UPDATE payment_intents SET status='completed',receipt_number=$1,result_code=$2,result_description=$3,completed_at=now() WHERE id=$4",[receipt,String(callback.ResultCode),String(callback.ResultDesc||'Success').slice(0,500),payment.id]);
    await client.query('INSERT INTO outbox_events(event_type,payload) VALUES($1,$2)',['deposit.completed',JSON.stringify({paymentId:payment.id,accountId:payment.account_id,amountCents:cents,receiptNumber:receipt})]);
    await client.query('COMMIT');return {ResultCode:0,ResultDesc:'Callback processed'};
  }catch(error){await client.query('ROLLBACK');req.log.error({err:error},'M-Pesa callback processing failed');return reply.code(500).send({error:'Callback processing failed'});}finally{client.release();}
});
app.get('/recipients',{preHandler:auth},async(req:any)=>({recipients:(await pool.query('SELECT u.name,u.email FROM users u WHERE u.id<>$1 ORDER BY u.name LIMIT 50',[req.user.id])).rows}));
app.get('/notifications',{preHandler:auth},async(req:any)=>({notifications:(await pool.query('SELECT id,title,body,read_at,created_at FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',[req.user.id])).rows}));
app.patch('/notifications/:id/read',{preHandler:auth},async(req:any,reply)=>{
  const result=await pool.query('UPDATE notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND user_id=$2 RETURNING id,read_at',[req.params.id,req.user.id]);
  if(!result.rowCount)return reply.code(404).send({error:'Notification not found'});
  return {notification:result.rows[0]};
});
app.get('/goals',{preHandler:auth},async(req:any)=>({goals:(await pool.query('SELECT id,name,target_amount,saved_amount,created_at FROM savings_goals WHERE user_id=$1 ORDER BY created_at DESC',[req.user.id])).rows}));
app.get('/assistant/balance',{preHandler:auth},async(req:any,reply)=>{
  const account=await accountFor(req.user.id);if(!account)return reply.code(404).send({error:'Account not found'});
  const balance=(await pool.query('SELECT COALESCE(sum(amount),0)::bigint AS cents FROM ledger_entries WHERE account_id=$1',[account.id])).rows[0].cents;
  return {currency:account.currency,balanceCents:Number(balance)};
});
app.get('/assistant/transactions',{preHandler:auth},async(req:any)=>{
  const account=await accountFor(req.user.id);if(!account)return {transactions:[]};
  const limit=Math.min(20,Math.max(1,Number(req.query?.limit)||10));
  const result=await pool.query(`SELECT t.id,t.amount,t.description,t.status,t.created_at,
    CASE WHEN t.sender_account_id=$1 THEN 'outgoing' ELSE 'incoming' END AS direction,
    CASE WHEN t.sender_account_id=$1 THEN ru.name ELSE su.name END AS counterparty
    FROM transactions t LEFT JOIN accounts ra ON ra.id=t.recipient_account_id LEFT JOIN users ru ON ru.id=ra.user_id
    LEFT JOIN accounts sa ON sa.id=t.sender_account_id LEFT JOIN users su ON su.id=sa.user_id
    WHERE t.sender_account_id=$1 OR t.recipient_account_id=$1 ORDER BY t.created_at DESC LIMIT $2`,[account.id,limit]);
  return {transactions:result.rows};
});
app.get('/assistant/summary',{preHandler:auth},async(req:any)=>{
  const account=await accountFor(req.user.id);if(!account)return {currency:'KES',incomingCents:0,outgoingCents:0,transactionCount:0};
  const result=await pool.query(`SELECT COALESCE(sum(CASE WHEN amount>0 THEN amount ELSE 0 END),0)::bigint AS incoming,
    COALESCE(-sum(CASE WHEN amount<0 THEN amount ELSE 0 END),0)::bigint AS outgoing,count(*)::int AS count
    FROM ledger_entries WHERE account_id=$1 AND created_at>now()-interval '30 days'`,[account.id]);
  return {currency:account.currency,incomingCents:Number(result.rows[0].incoming),outgoingCents:Number(result.rows[0].outgoing),transactionCount:result.rows[0].count,periodDays:30};
});
app.get('/assistant/flagged',{preHandler:auth},async(req:any)=>{
  const account=await accountFor(req.user.id);if(!account)return {transactions:[]};
  const result=await pool.query(`SELECT id,amount,description,risk_score,risk_reasons,created_at,
    CASE WHEN sender_account_id=$1 THEN 'outgoing' ELSE 'incoming' END AS direction
    FROM transactions WHERE status='flagged' AND (sender_account_id=$1 OR recipient_account_id=$1) ORDER BY created_at DESC`,[account.id]);
  return {transactions:result.rows};
});
app.post('/assistant/tool-audit',{preHandler:auth},async(req:any,reply)=>{
  const p=z.object({tool:z.enum(['get_balance','list_transactions','spending_summary','explain_fee','get_flagged_transactions','prepare_transfer'])}).safeParse(req.body);
  if(!p.success)return reply.code(400).send({error:'Unknown assistant tool'});
  await pool.query('INSERT INTO outbox_events(event_type,payload) VALUES($1,$2)',['assistant.tool_called',JSON.stringify({userId:req.user.id,tool:p.data.tool})]);
  return reply.code(204).send();
});
app.post('/goals',{preHandler:auth},async(req:any,reply)=>{
  const p=z.object({name:z.string().trim().min(2).max(80),targetAmount:z.number().int().positive().max(10000000000)}).safeParse(req.body);
  if(!p.success)return reply.code(400).send({error:'Enter a goal name and target amount in cents'});
  const goal=(await pool.query('INSERT INTO savings_goals(user_id,name,target_amount) VALUES($1,$2,$3) RETURNING id,name,target_amount,saved_amount,created_at',[req.user.id,p.data.name,p.data.targetAmount])).rows[0];
  return reply.code(201).send({goal});
});
app.patch('/goals/:id/contributions',{preHandler:auth},async(req:any,reply)=>{
  const p=z.object({amount:z.number().int().positive().max(100000000)}).safeParse(req.body);
  if(!p.success)return reply.code(400).send({error:'Enter a contribution amount in cents'});
  const result=await pool.query('UPDATE savings_goals SET saved_amount=saved_amount+$1 WHERE id=$2 AND user_id=$3 RETURNING id,name,target_amount,saved_amount',[p.data.amount,req.params.id,req.user.id]);
  if(!result.rowCount)return reply.code(404).send({error:'Savings goal not found'});
  return {goal:result.rows[0]};
});
app.delete('/goals/:id',{preHandler:auth},async(req:any,reply)=>{
  const result=await pool.query('DELETE FROM savings_goals WHERE id=$1 AND user_id=$2',[req.params.id,req.user.id]);
  if(!result.rowCount)return reply.code(404).send({error:'Savings goal not found'});
  return reply.code(204).send();
});
await app.listen({port:Number(process.env.PORT||4000),host:'0.0.0.0'});
