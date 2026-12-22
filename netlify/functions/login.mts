// ============================================================
// /api/login
//   POST   { password } → pose le cookie de session (401 si mauvais mot de passe)
//   GET    → 200 si la session est valide, 401 sinon (vérifié au chargement du front)
//   DELETE → déconnexion (efface le cookie)
// ============================================================
import type { Config } from '@netlify/functions';
import { corsHeaders, jsonResponse, errorResponse } from './_db.js';
import { checkPassword, isAuthenticated, sessionCookie, clearedSessionCookie } from './_auth.js';

export default async function handler(req: Request) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method === 'GET') {
    return isAuthenticated(req) ? jsonResponse({ ok: true }) : errorResponse('Non authentifié', 401);
  }

  if (req.method === 'DELETE') {
    const res = jsonResponse({ ok: true });
    res.headers.append('Set-Cookie', clearedSessionCookie());
    return res;
  }

  if (req.method !== 'POST') return errorResponse('Méthode non autorisée', 405);

  const body = await req.json().catch(() => ({})) as { password?: unknown };
  const password = typeof body.password === 'string' ? body.password : '';

  if (!checkPassword(password)) {
    // Ralentit les essais en série (pas de vrai rate limit possible en fonction stateless)
    await new Promise(r => setTimeout(r, 1000));
    return errorResponse('Mot de passe incorrect', 401);
  }

  const res = jsonResponse({ ok: true });
  res.headers.append('Set-Cookie', sessionCookie());
  return res;
}

export const config: Config = {
  path: '/api/login',
};
