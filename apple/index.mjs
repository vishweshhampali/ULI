// Cloud Run entry point. Every setting comes from the environment (secrets via Secret Manager).
import http from 'node:http';
import { createHandler, buildPass, pushToApple } from './server.mjs';

const need = (k) => {
  if (!process.env[k]) throw new Error(`Set the environment variable ${k}`);
  return process.env[k];
};

const logo = await fetch(need('LOGO_URL'));
if (!logo.ok) throw new Error(`LOGO_URL returned ${logo.status}`);

const cfg = {
  passTypeId: need('PASS_TYPE_ID'),
  teamId: need('TEAM_ID'),
  publicUrl: need('PUBLIC_URL').replace(/\/$/, ''),
  serviceSecret: need('SERVICE_SECRET'),
  appsScriptUrl: need('APPS_SCRIPT_URL'),
  icon: Buffer.from(await logo.arrayBuffer()),
  certs: {
    wwdr: need('WWDR_CERT'),
    signerCert: need('SIGNER_CERT'),
    signerKey: need('SIGNER_KEY'),
  },
};

// Same text/plain POST the web pages use; fetch follows Apps Script's redirect to the result.
async function appsScript(body) {
  const res = await fetch(cfg.appsScriptUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`apps script ${res.status}`);
  return res.json();
}

const handler = createHandler({
  cfg,
  appsScript,
  buildPass: (view) => buildPass(view, cfg),
  push: (tokens) => pushToApple(tokens, cfg),
});

http.createServer(handler).listen(Number(process.env.PORT) || 8080);
