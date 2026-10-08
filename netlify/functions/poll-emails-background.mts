// ============================================================
// Polling Gmail automatique : cron horaire (schedule dans netlify.toml)
//
// Une fonction planifiée Netlify est coupée à 30s. On analyse donc les non-lus
// restants par petits lots (parallélisme limité) et on arrête de lancer de nouvelles
// analyses après un budget de temps : le reste passe au run suivant, ou est traité
// par le dashboard (analyse automatique à l'ouverture).
// ============================================================
import { corsHeaders, jsonResponse } from './_db.js';
import { listUnreadInbox } from './_gmail.js';
import { findUnanalyzed, purgeReadPending, processOneEmail, loadClaudeContext } from './_processOne.js';

const CONCURRENCY = 3;
// On ne démarre plus de nouvel email après ce délai (un email prend ~5-15s)
const START_BUDGET_MS = 12_000;

export default async function handler(_req: Request) {
  const startedAt = Date.now();
  console.log('[poll-emails] Démarrage du polling Gmail —', new Date().toISOString());

  try {
    const unread = await listUnreadInbox();
    const removed = await purgeReadPending(unread);
    const toProcess = await findUnanalyzed(unread);
    console.log(`[poll-emails] ${unread.length} non-lu(s), ${removed} analyse(s) purgée(s) (lus), ${toProcess.length} thread(s) à analyser`);

    const ctx = await loadClaudeContext();
    const counts = { processed: 0, skipped: 0, error: 0 };
    let next = 0;

    const worker = async () => {
      while (next < toProcess.length && Date.now() - startedAt < START_BUDGET_MS) {
        const { id, threadId } = toProcess[next++];
        const res = await processOneEmail(id, threadId, ctx);
        counts[res.status]++;
        if (res.status === 'processed') console.log(`[poll-emails] ✓ ${id} → ${res.classification}`);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    const remaining = toProcess.length - next;
    console.log(`[poll-emails] Terminé : ${counts.processed} traité(s), ${counts.skipped} ignoré(s), ${counts.error} erreur(s), ${remaining} reporté(s)`);
    return jsonResponse({ success: true, ...counts, remaining, total: unread.length });

  } catch (err) {
    console.error('[poll-emails] Erreur fatale:', err);
    return new Response(JSON.stringify({ success: false, error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}
