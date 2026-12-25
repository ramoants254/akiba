import { Buffer } from 'node:buffer';

type StkRequest={phone:string;amountKes:number;accountReference:string;description:string;callbackUrl:string};
type StkResponse={MerchantRequestID:string;CheckoutRequestID:string;ResponseCode:string;ResponseDescription?:string;CustomerMessage?:string};
let cachedToken:string|undefined;
let tokenExpiresAt=0;
export class MpesaProviderError extends Error { constructor(message:string,readonly definite:boolean){super(message);this.name='MpesaProviderError'} }

function configuration(){
  const key=process.env.MPESA_CONSUMER_KEY,secret=process.env.MPESA_CONSUMER_SECRET,shortcode=process.env.MPESA_SHORTCODE,passkey=process.env.MPESA_PASSKEY,callback=process.env.MPESA_CALLBACK_URL;
  if(!key||!secret||!shortcode||!passkey||!callback)throw new MpesaProviderError('M-Pesa deposits are not configured. Add the Daraja credentials and a public HTTPS callback URL.',true);
  const base=(process.env.MPESA_BASE_URL||(process.env.MPESA_ENV==='production'?'https://api.safaricom.co.ke':'https://sandbox.safaricom.co.ke')).replace(/\/$/,'');
  if(!callback.startsWith('https://'))throw new MpesaProviderError('MPESA_CALLBACK_URL must use public HTTPS.',true);
  return {key,secret,shortcode,passkey,callback,base,partyB:process.env.MPESA_PARTY_B||shortcode};
}

async function accessToken(cfg:ReturnType<typeof configuration>){
  if(cachedToken&&Date.now()<tokenExpiresAt)return cachedToken;
  let response:Response;
  try{response=await fetch(`${cfg.base}/oauth/v1/generate?grant_type=client_credentials`,{headers:{authorization:`Basic ${Buffer.from(`${cfg.key}:${cfg.secret}`).toString('base64')}`},signal:AbortSignal.timeout(10000)})}
  catch{throw new MpesaProviderError('Could not reach Daraja. The deposit request was not sent.',false)}
  const data:any=await response.json().catch(()=>({}));
  if(!response.ok||!data.access_token)throw new MpesaProviderError(`Daraja token request failed: ${data.errorMessage||response.statusText}`,true);
  cachedToken=data.access_token;tokenExpiresAt=Date.now()+Math.max(60,Number(data.expires_in||3600)-60)*1000;
  return cachedToken;
}

export async function requestStkPush(input:StkRequest){
  const cfg=configuration(),token=await accessToken(cfg);
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Nairobi',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date());
  const part=(type:string)=>parts.find(x=>x.type===type)?.value||'';
  const timestamp=`${part('year')}${part('month')}${part('day')}${part('hour')}${part('minute')}${part('second')}`;
  const password=Buffer.from(`${cfg.shortcode}${cfg.passkey}${timestamp}`).toString('base64');
  const transactionType=process.env.MPESA_TRANSACTION_TYPE||'CustomerPayBillOnline';
  let response:Response;
  try{response=await fetch(`${cfg.base}/mpesa/stkpush/v1/processrequest`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({BusinessShortCode:cfg.shortcode,Password:password,Timestamp:timestamp,TransactionType:transactionType,Amount:String(input.amountKes),PartyA:input.phone,PartyB:cfg.partyB,PhoneNumber:input.phone,CallBackURL:cfg.callback,AccountReference:input.accountReference.slice(0,12),TransactionDesc:input.description.slice(0,13)}),signal:AbortSignal.timeout(15000)})}
  catch{throw new MpesaProviderError('Daraja did not return a response. The request may have reached the provider; check its status before retrying.',false)}
  const data=await response.json().catch(()=>({})) as StkResponse&{errorMessage?:string};
  if(!response.ok||String(data.ResponseCode)!=='0')throw new MpesaProviderError(`Daraja rejected the deposit request: ${data.errorMessage||data.ResponseDescription||response.statusText}`,true);
  if(!data.MerchantRequestID||!data.CheckoutRequestID)throw new MpesaProviderError('Daraja returned an incomplete response. Check the provider request status before retrying.',false);
  return data;
}
