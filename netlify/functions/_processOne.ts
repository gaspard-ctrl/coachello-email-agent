// ============================================================
// Helpers partagés : quoi analyser, quoi purger, et traiter UN email Gmail
// (extraction + Claude + insert DB). Utilisés par manual-poll (plan d'analyse),
// sync-read (purge) et poll-emails-background (cron).
// ============================================================
import { getDb, withCategoryColumn, CATEGORY_LABELS } from './_db.js';
import { getGmailClient, extractBody, extractAttachments, getHeader, buildRawEmail, markAsRead, getThreadHistory } from './_gmail.js';
import type { UnreadMessageRef } from './_gmail.js';
import { classifyAndDraftEmail } from './_claude.js';

export type ProcessResult =
  | { status: 'processed'; emailDbId: string; classification: string }
  | { status: 'skipped'; reason: string }
  | { status: 'error'; error: string };

/**
 * Parmi les non-lus, ceux qui restent à analyser : le message le plus récent de
 * chaque thread, s'il n'a pas déjà une ligne en DB (quel que soit son statut ou
 * son ancienneté). Un nouveau message dans un thread déjà traité est donc analysé
 * lui aussi (Claude reçoit l'historique du thread pour ne pas sur-classer une relance).
 */
export async function findUnanalyzed(unread: UnreadMessageRef[]): Promise<UnreadMessageRef[]> {
  // listUnreadInbox renvoie du plus récent au plus ancien → 1er vu = dernier message du thread
  const seenThreads = new Set<string>();
  const latestPerThread: UnreadMessageRef[] = [];
  for (const m of unread) {
    if (seenThreads.has(m.threadId)) continue;
    seenThreads.add(m.threadId);
    latestPerThread.push(m);
  }
  if (latestPerThread.length === 0) return [];

  const db = getDb();
  const ids = latestPerThread.map(m => m.id);
  const rows = await db`SELECT gmail_id FROM emails WHERE gmail_id = ANY(${ids})` as any[];
  const analyzed = new Set(rows.map(r => r.gmail_id as string));
  return latestPerThread.filter(m => !analyzed.has(m.id));
}

/**
 * Supprime les analyses 'pending' dont le message n'est plus non-lu dans Gmail
 * (lu ou sorti de l'inbox). `unread` doit être la liste COMPLÈTE (listUnreadInbox) :
 * un mail ancien ou en 2e page garde son analyse tant qu'il est non lu.
 */
export async function purgeReadPending(unread: UnreadMessageRef[]): Promise<number> {
  const db = getDb();
  const unreadIds = new Set(unread.map(m => m.id));
  const pendingRows = await db`SELECT id, gmail_id FROM emails WHERE status = 'pending'` as any[];
  const toRemove = pendingRows.filter(r => r.gmail_id && !unreadIds.has(r.gmail_id));
  if (toRemove.length > 0) {
    const ids = toRemove.map(r => r.id);
    await db`DELETE FROM emails WHERE id = ANY(${ids})`;
  }
  return toRemove.length;
}

export async function loadClaudeContext() {
  const db = getDb();
  const [guideRows, exampleRows, ruleRows] = await Promise.all([
    db`SELECT content FROM guide ORDER BY updated_at DESC LIMIT 1`.catch(() => []),
    db`SELECT email_body, ideal_response, classification FROM examples ORDER BY created_at DESC LIMIT 20`.catch(() => []),
    db`SELECT rule_type, value, classification FROM classification_rules`.catch(() => []),
  ]);
  return {
    guide: (guideRows[0] as any)?.content ?? '',
    examples: exampleRows as any[],
    rules: ruleRows as any[],
  };
}

/**
 * Traite un email Gmail : extraction, classification Claude, insertion DB.
 *
 * @param gmailId  ID Gmail du message
 * @param threadId ID du thread Gmail (optionnel — si non fourni, sera lu depuis Gmail)
 * @param ctx      Contexte Claude (guide/examples/rules). Si absent, sera chargé depuis la DB.
 */
export async function processOneEmail(
  gmailId: string,
  threadId?: string,
  ctx?: Awaited<ReturnType<typeof loadClaudeContext>>,
): Promise<ProcessResult> {
  const db = getDb();
  const gmail = getGmailClient();
  const gmailAddress = (process.env.GMAIL_ADDRESS ?? '').toLowerCase();
  const context = ctx ?? await loadClaudeContext();

  try {
    // ── Déjà analysé entre-temps (dashboard ouvert en parallèle du cron) → pas de 2e appel Claude ──
    const existing = await db`SELECT id FROM emails WHERE gmail_id = ${gmailId} LIMIT 1` as any[];
    if (existing.length > 0) return { status: 'skipped', reason: 'already analyzed' };

    const msgRes = await gmail.users.messages.get({
      userId: 'me',
      id: gmailId,
      format: 'full',
    });

    const payload = msgRes.data.payload;
    if (!payload) return { status: 'skipped', reason: 'no payload' };

    const msgThreadId = threadId ?? msgRes.data.threadId ?? '';

    // ── Ignorer les messages envoyés (label SENT) ──
    const labelIds = msgRes.data.labelIds ?? [];
    if (labelIds.includes('SENT')) {
      if (msgThreadId) await markAsRead(msgThreadId);
      return { status: 'skipped', reason: 'label SENT' };
    }

    const headers = payload.headers ?? [];
    const fromRaw = getHeader(headers, 'From');
    const toRaw = getHeader(headers, 'To');
    const ccRaw = getHeader(headers, 'Cc');
    const messageId = getHeader(headers, 'Message-ID');
    const subject = getHeader(headers, 'Subject') || '(sans objet)';
    const dateStr = getHeader(headers, 'Date');
    const receivedAt = dateStr ? new Date(dateStr).toISOString() : new Date().toISOString();
    const effectiveThreadId = msgThreadId;

    const fromMatch = fromRaw.match(/^(.*?)\s*<(.+?)>$/) ?? [null, fromRaw, fromRaw];
    const fromName = (fromMatch[1] ?? '').replace(/"/g, '').trim();
    const fromEmail = (fromMatch[2] ?? fromRaw).trim();

    // ── Ignorer nos propres envois ──
    if (gmailAddress && fromEmail.toLowerCase() === gmailAddress) {
      if (effectiveThreadId) await markAsRead(effectiveThreadId);
      return { status: 'skipped', reason: 'own email' };
    }

    const { text: bodyText, html: bodyHtml } = extractBody(payload);
    const attachments = extractAttachments(payload);

    let effectiveBody = bodyText.trim();
    if (effectiveBody.length < 10 && bodyHtml) {
      effectiveBody = bodyHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }

    if (effectiveBody.length < 5 && subject === '(sans objet)') {
      return { status: 'skipped', reason: 'empty body' };
    }

    // ── Historique du thread (pour éviter de re-classer URGENT une simple relance) ──
    const threadHistory = await getThreadHistory(effectiveThreadId, gmailId, gmailAddress);

    // ── Appel Claude ──
    const result = await classifyAndDraftEmail({
      guide: context.guide,
      examples: context.examples,
      rules: context.rules,
      fromEmail,
      fromName,
      subject,
      body: effectiveBody,
      toEmails: toRaw,
      ccEmails: ccRaw,
      selfAddress: gmailAddress,
      threadHistory,
    });

    // ── Stocker en base (fallback progressif si colonnes manquantes) ──
    let inserted: any[] = [];
    try {
      inserted = await withCategoryColumn(() => db`
        INSERT INTO emails (
          gmail_id, thread_id, message_id, from_email, from_name, to_email, cc_emails,
          subject, body_text, body_html, received_at,
          classification, category, reasoning, draft_response, status, attachments
        ) VALUES (
          ${gmailId}, ${effectiveThreadId}, ${messageId ?? ''}, ${fromEmail}, ${fromName}, ${toRaw ?? ''}, ${ccRaw ?? ''},
          ${subject}, ${effectiveBody ?? ''}, ${bodyHtml ?? ''}, ${receivedAt},
          ${result.classification}, ${result.category}, ${result.reasoning}, ${result.draft_response}, 'pending',
          ${JSON.stringify(attachments)}::jsonb
        )
        ON CONFLICT (gmail_id) DO UPDATE SET
          body_html   = EXCLUDED.body_html,
          attachments = EXCLUDED.attachments,
          classification = EXCLUDED.classification,
          category       = EXCLUDED.category,
          reasoning      = EXCLUDED.reasoning,
          draft_response = EXCLUDED.draft_response
        WHERE emails.status = 'pending'
        RETURNING id, (xmax = 0) AS inserted
      `) as any[];
    } catch (insertErr) {
      console.error('[processOneEmail] INSERT principal échoué, fallback legacy:', insertErr);
      inserted = await db`
        INSERT INTO emails (
          gmail_id, thread_id, from_email, from_name, to_email,
          subject, body_text, body_html, received_at,
          classification, reasoning, draft_response, status
        ) VALUES (
          ${gmailId}, ${effectiveThreadId}, ${fromEmail}, ${fromName}, ${toRaw ?? ''},
          ${subject}, ${effectiveBody ?? ''}, ${bodyHtml ?? ''}, ${receivedAt},
          ${result.classification}, ${result.reasoning}, ${result.draft_response}, 'pending'
        )
        ON CONFLICT (gmail_id) DO UPDATE SET
          body_html = EXCLUDED.body_html
        WHERE emails.status = 'pending'
        RETURNING id, (xmax = 0) AS inserted
      ` as any[];
    }

    // ── Alerte si URGENT (seulement si c'est nous qui avons créé la ligne :
    //    une analyse concurrente du même email n'envoie pas une 2e alerte) ──
    if (result.classification === 'URGENT' && inserted[0]?.inserted) {
      try {
        const senderEmail = process.env.GMAIL_ADDRESS ?? 'contact@coachello.io';
        const alertAddress = process.env.URGENT_ALERT_EMAIL ?? 'gaspard@coachello.io';
        const alertRaw = buildRawEmail({
          to: alertAddress,
          from: senderEmail,
          subject: '🚨 MAIL URGENT SUR LA BOITE COACH',
          body: `Un email urgent vient d'arriver.\n\nDe : ${fromName ? `${fromName} ` : ''}${fromEmail}\nObjet : ${subject}${result.category ? `\nCatégorie : ${CATEGORY_LABELS[result.category]}` : ''}\n\nAnalyse : ${result.reasoning}\n\n→ Traiter sur ${process.env.URL ?? 'https://coachello-mail-agent.netlify.app'}`,
        });
        await gmail.users.messages.send({ userId: 'me', requestBody: { raw: alertRaw } });
      } catch (alertErr) {
        console.error('[processOneEmail] Échec envoi alerte URGENT:', alertErr);
      }
    }

    const emailDbId = inserted[0]?.id ?? '';
    return { status: 'processed', emailDbId, classification: result.classification };

  } catch (err) {
    console.error(`[processOneEmail] ✗ Erreur sur ${gmailId}:`, err);
    return { status: 'error', error: String(err) };
  }
}
