// ============================================================
// GET /api/sync-read — Supprime de la DB les emails lus dans Gmail
// Endpoint léger appelé toutes les 2 min par le dashboard
//
// Compare avec la liste COMPLÈTE des non-lus (toutes pages, sans fenêtre de date) :
// un mail ancien ou en 2e page garde son analyse tant qu'il n'est pas lu.
// ============================================================
import type { Config } from '@netlify/functions';
import { corsHeaders, jsonResponse } from './_db.js';
import { listUnreadInbox } from './_gmail.js';
import { purgeReadPending } from './_processOne.js';
import { requireAuth } from './_auth.js';

export default async function handler(req: Request) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Toute l'API exige une session (cookie posé par /api/login)
  const denied = requireAuth(req);
  if (denied) return denied;

  try {
    // Si Gmail échoue, on sort en erreur AVANT toute suppression
    const unread = await listUnreadInbox();
    const removed = await purgeReadPending(unread);
    return jsonResponse({ success: true, removed });
  } catch (err) {
    console.error('[sync-read] Erreur:', err);
    return jsonResponse({ success: false, removed: 0 });
  }
}

export const config: Config = {
  path: '/api/sync-read',
};
