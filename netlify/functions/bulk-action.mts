// ============================================================
// POST /api/bulk-action
// Body: { action: 'mark-read' | 'trash', classification: 'FAIBLE' }
// ============================================================
import { getDb, corsHeaders, jsonResponse, errorResponse } from './_db.js';
import { markAsRead, getGmailClient, listUnreadInbox } from './_gmail.js';
import { requireAuth } from './_auth.js';

// Threads marqués en parallèle : une rafale sans limite déclenche les rate limits Gmail
const CONCURRENCY = 5;
// On ne démarre plus de nouveau thread après ce délai (timeout de la fonction : 26s)
const START_BUDGET_MS = 20_000;

export default async function handler(req: Request) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Toute l'API exige une session (cookie posé par /api/login)
  const denied = requireAuth(req);
  if (denied) return denied;

  if (req.method !== 'POST') {
    return errorResponse('Méthode non autorisée', 405);
  }

  const body = await req.json().catch(() => ({})) as any;
  const { action, classification } = body as { action: string; classification: string };

  if (!['mark-read', 'trash'].includes(action) || !classification) {
    return errorResponse('Paramètres invalides', 400);
  }

  const db = getDb();

  // Emails de cette classification : pending ou locked, plus ceux d'un autre statut encore
  // non lus dans Gmail (ex. 'rejected' après un échec), qui restent affichés dans la catégorie
  const unreadIds = new Set(
    action === 'mark-read' ? (await listUnreadInbox()).map(m => m.id) : []
  );
  const allRows = await db`
    SELECT id, gmail_id, thread_id, status FROM emails
    WHERE classification = ${classification}
  ` as any[];
  const rows = allRows.filter((r: any) =>
    ['pending', 'locked'].includes(r.status) || unreadIds.has(r.gmail_id)
  );

  if ((rows as any[]).length === 0) {
    return jsonResponse({ success: true, updated: 0 });
  }

  if (action === 'trash') {
    // Déplacer le thread entier dans la corbeille + supprimer de la DB
    const gmail = getGmailClient();
    const threadIds = Array.from(new Set(
      (rows as any[]).map((r: any) => r.thread_id).filter(Boolean) as string[]
    ));
    const trashResults = await Promise.allSettled(
      threadIds.map((tid: string) =>
        gmail.users.threads.trash({ userId: 'me', id: tid })
      )
    );
    const succeededThreadIds = new Set(
      threadIds.filter((_, i) => trashResults[i].status === 'fulfilled')
    );
    const idsToDelete = (rows as any[])
      .filter((r: any) => !r.thread_id || succeededThreadIds.has(r.thread_id))
      .map((r: any) => r.id);
    if (idsToDelete.length > 0) {
      await db`DELETE FROM emails WHERE id = ANY(${idsToDelete}::uuid[])`;
    }
    return jsonResponse({ success: true, deleted: idsToDelete.length, failed: threadIds.length - succeededThreadIds.size });
  }

  // action === 'mark-read' — on opère sur les threads (comme Gmail)
  const threadKey = (r: any): string => r.thread_id || r.gmail_id;
  const threadIds = Array.from(new Set(rows.map(threadKey)));
  const succeededThreadIds = new Set<string>();
  const startedAt = Date.now();
  let next = 0;

  const worker = async () => {
    while (next < threadIds.length && Date.now() - startedAt < START_BUDGET_MS) {
      const tid = threadIds[next++];
      if (await markAsRead(tid)) succeededThreadIds.add(tid);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Seuls les threads confirmés par Gmail sortent de la DB. Les autres gardent leur statut :
  // toujours visibles, et repris au prochain clic.
  const idsToDelete = rows
    .filter((r: any) => succeededThreadIds.has(threadKey(r)))
    .map((r: any) => r.id);
  if (idsToDelete.length > 0) {
    await db`DELETE FROM emails WHERE id = ANY(${idsToDelete}::uuid[])`;
  }

  const failed = threadIds.length - succeededThreadIds.size;
  return jsonResponse({ success: failed === 0, updated: succeededThreadIds.size, failed });
}
