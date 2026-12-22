// ============================================================
// GET /api/manual-poll : plan d'analyse des non-lus (bouton "Analyser tous les non lus")
//
// Ne fait AUCUN appel Claude : renvoie la liste des emails non lus encore non
// analysés (dernier message de chaque thread). Le dashboard appelle ensuite
// /api/analyze-email pour chacun, en parallèle limité : chaque appel reste sous
// le timeout de 26s et un email en erreur ne bloque pas les autres.
//
// Modes annexes : ?count=true (non-lus Gmail) et ?drafts=true (brouillons Gmail).
// ============================================================
import type { Config } from '@netlify/functions';
import { corsHeaders, jsonResponse } from './_db.js';
import { getGmailClient, listUnreadInbox, gmailErrorMessage } from './_gmail.js';
import { findUnanalyzed } from './_processOne.js';
import { requireAuth } from './_auth.js';

export default async function handler(req: Request) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Toute l'API exige une session (cookie posé par /api/login)
  const denied = requireAuth(req);
  if (denied) return denied;

  const gmail = getGmailClient();
  const url = new URL(req.url);

  // ── Mode compteur : nombre de threads non lus dans INBOX ──
  // On lit directement le label INBOX qui expose threadsUnread —
  // c'est exactement la valeur affichée par Gmail dans sa sidebar.
  if (url.searchParams.get('count') === 'true') {
    try {
      const labelRes = await gmail.users.labels.get({ userId: 'me', id: 'INBOX' });
      return jsonResponse({ count: labelRes.data.threadsUnread ?? 0 });
    } catch (err) {
      return jsonResponse({ count: 0 });
    }
  }

  // ── Mode brouillons : retourne le nombre de brouillons Gmail ──
  if (url.searchParams.get('drafts') === 'true') {
    try {
      const draftsRes = await gmail.users.drafts.list({ userId: 'me', maxResults: 50 });
      return jsonResponse({ drafts: draftsRes.data.drafts?.length ?? 0 });
    } catch {
      return jsonResponse({ drafts: 0 });
    }
  }

  try {
    const unread = await listUnreadInbox();
    const toProcess = await findUnanalyzed(unread);
    console.log(`[manual-poll] ${unread.length} non-lu(s), ${toProcess.length} thread(s) à analyser`);

    return jsonResponse({
      success: true,
      total: unread.length,
      toProcess: toProcess.map(m => ({ gmail_id: m.id, thread_id: m.threadId })),
    });
  } catch (err) {
    console.error('[manual-poll] Erreur fatale:', err);
    return new Response(JSON.stringify({ success: false, error: gmailErrorMessage(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}

export const config: Config = {
  path: '/api/manual-poll',
};
