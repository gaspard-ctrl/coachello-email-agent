// ============================================================
// POST /api/categorize — Rattrapage des catégories manquantes
// Catégorise un lot d'emails déjà analysés dont la catégorie est vide (analysés
// avant l'ajout des catégories), sans toucher à la priorité ni au brouillon.
// Appelé en boucle par le dashboard tant que `remaining` > 0.
// Réponse : { updated: [{ gmail_id, category }], remaining }
// ============================================================
import type { Config } from '@netlify/functions';
import { getDb, withCategoryColumn, corsHeaders, jsonResponse, errorResponse } from './_db.js';
import { categorizeEmails } from './_claude.js';
import { requireAuth } from './_auth.js';

// Un seul appel Haiku par lot : 20 emails tiennent largement dans les 26 s
const BATCH_SIZE = 20;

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

  try {
    const db = getDb();

    // Les plus récents d'abord : ce sont ceux affichés dans le dashboard
    const rows = await withCategoryColumn(() => db`
      SELECT id, gmail_id, from_email, from_name, subject,
             COALESCE(LEFT(body_text, 800), '') AS body
      FROM emails
      WHERE category IS NULL
      ORDER BY received_at DESC
      LIMIT ${BATCH_SIZE}
    `) as unknown as Array<{
      id: string; gmail_id: string; from_email: string; from_name: string | null;
      subject: string | null; body: string;
    }>;

    const updated: Array<{ gmail_id: string; category: string }> = [];

    if (rows.length > 0) {
      const categories = await categorizeEmails(rows.map(r => ({
        id: r.id,
        fromEmail: r.from_email,
        fromName: r.from_name ?? '',
        subject: r.subject ?? '(sans objet)',
        body: r.body,
      })));

      for (const r of rows) {
        const category = categories[r.id];
        if (!category) continue; // erreur API sur cet email : repris au passage suivant
        // « IS NULL » : ne pas écraser une catégorie posée entre-temps (analyse, choix manuel)
        await db`UPDATE emails SET category = ${category} WHERE id = ${r.id} AND category IS NULL`;
        updated.push({ gmail_id: r.gmail_id, category });
      }
    }

    const [{ remaining }] = await db`
      SELECT COUNT(*)::int AS remaining FROM emails WHERE category IS NULL
    ` as unknown as Array<{ remaining: number }>;

    console.log(`[categorize] ${updated.length} email(s) catégorisé(s), ${remaining} restant(s)`);
    return jsonResponse({ updated, remaining });
  } catch (err) {
    console.error('[categorize] Erreur:', err);
    // Route authentifiée : la cause aide à diagnostiquer sans accès aux logs Netlify
    return errorResponse(`Erreur serveur : ${err instanceof Error ? err.message : 'inconnue'}`, 500);
  }
}

export const config: Config = {
  path: '/api/categorize',
};
