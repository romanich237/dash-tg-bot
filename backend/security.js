import { createHash, timingSafeEqual } from 'node:crypto';

export function equal(a,b) {
  const digest = value => createHash('sha256').update(String(value || '')).digest();
  return timingSafeEqual(digest(a),digest(b));
}

export function protect(app, env) {
  const domain = env.PANEL_DOMAIN || '';
  const expected = 'Basic '+Buffer.from((env.PANEL_LOGIN || 'admin')+':'+env.PANEL_PASSWORD).toString('base64');
  app.locals.allowedProcesses = new Set((env.PM2_ALLOWED_PROCESSES || '').split(',').map(s=>s.trim()).filter(Boolean));
  const attempts = new Map();
  let global = { count:0, until:0 };
  const windowMs = 60000;
  setInterval(()=>{for(const [ip,v] of attempts) if(v.until <= Date.now()) attempts.delete(ip);},windowMs).unref();
  app.use((req,res,next)=>{
    res.set({
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options':'nosniff',
      'X-Frame-Options':'DENY',
      'Referrer-Policy':'no-referrer',
      'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
      'Cache-Control':'no-store'
    });
    if(domain && req.headers['x-forwarded-proto']==='https') res.set('Strict-Transport-Security','max-age=31536000');
    if(!['GET','HEAD','POST'].includes(req.method)) return res.sendStatus(405);
    if(req.method==='POST' && !req.is('application/json')) return res.sendStatus(415);
    next();
  });
  app.locals.authenticate = (req,res,next)=>{
    if(domain && req.headers.host !== domain && req.headers.host !== '127.0.0.1:'+env.PANEL_PORT) return res.sendStatus(403);
    if(!equal(req.headers.authorization,expected)){
      const now=Date.now();
      if(global.until<=now) global={count:0,until:now+windowMs};
      if(++global.count>100) return res.sendStatus(429);
      const ip=String(req.headers['x-real-ip'] || req.socket.remoteAddress).slice(0,64);
      let v=attempts.get(ip);
      if(!v || v.until<=now) v={count:0,until:now+windowMs};
      if(attempts.size<10000 || attempts.has(ip)) attempts.set(ip,v);
      if(++v.count>8){res.set('Retry-After','60');return res.sendStatus(429);}
      res.set('WWW-Authenticate','Basic realm="Dash TG Bot"');
      return res.sendStatus(401);
    }
    if(req.method==='POST'){
      if(req.headers['x-panel-request']!=='1') return res.sendStatus(403);
      const origin=req.headers.origin;
      const allowed=domain?'https://'+domain:'http://'+req.headers.host;
      if(origin && origin!==allowed) return res.sendStatus(403);
      if(req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) return res.sendStatus(403);
    }
    next();
  };
}
