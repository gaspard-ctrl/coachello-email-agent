// ============================================================
// Authentification de l'API : cookie de session signé (HttpOnly).
//
// Le mot de passe vit uniquement côté serveur (variable APP_PASSWORD dans
// Netlify, jamais dans le code ni dans le front). /api/login le vérifie et pose
// un cookie "session" = <expiration>.<HMAC(expiration)> ; chaque fonction appelle
// requireAuth(req). Le navigateur renvoie le cookie tout seul, y compris pour
// les <img>/<a> des pièces jointes. Changer APP_PASSWORD invalide les sessions.
// ============================================================
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { errorResponse } from './_db.js';

const COOKIE_NAME = 'session';
const SESSION_DAYS = 30;

// VITE_APP_PASSWORD : ancienne variable, gardée en secours pour que le déploiement
// ne casse pas le dashboard tant qu'APP_PASSWORD n'est pas défini. Elle a été
// exposée dans le JS du site : la remplacer par APP_PASSWORD (nouvelle valeur).
function getSecret(): string | null {
  return process.env.APP_PASSWORD || process.env.VITE_APP_PASSWORD || null;
}

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

// Comparaison à temps constant (via hash pour avoir des longueurs égales)
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export function checkPassword(password: string): boolean {
  const secret = getSecret();
  return !!secret && safeEqual(password, secret);
}

export function isAuthenticated(req: Request): boolean {
  const secret = getSecret();
  const token = readCookie(req, COOKIE_NAME);
  if (!secret || !token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, sign(secret, exp));
}

/** À appeler en tête de chaque fonction : renvoie une réponse d'erreur si non connecté, sinon null. */
export function requireAuth(req: Request): Response | null {
  if (!getSecret()) return errorResponse('APP_PASSWORD manquant dans les variables Netlify', 500);
  return isAuthenticated(req) ? null : errorResponse('Non authentifié', 401);
}

export function sessionCookie(): string {
  const secret = getSecret();
  if (!secret) throw new Error('APP_PASSWORD manquant');
  const exp = String(Date.now() + SESSION_DAYS * 24 * 3600 * 1000);
  return `${COOKIE_NAME}=${exp}.${sign(secret, exp)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 24 * 3600}`;
}

export function clearedSessionCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
