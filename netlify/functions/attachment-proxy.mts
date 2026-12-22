// ============================================================
// GET /api/attachment?gmailId=xxx&attachmentId=yyy
// Proxy pour servir les pièces jointes/images inline depuis Gmail
// ============================================================
import type { Config } from '@netlify/functions';
import { getGmailClient } from './_gmail.js';
import { requireAuth } from './_auth.js';

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// Images affichables sans risque (pas de SVG : il peut contenir du JS)
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);

export default async function handler(req: Request) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Toute l'API exige une session (cookie posé par /api/login)
  const denied = requireAuth(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const gmailId      = url.searchParams.get('gmailId');
  const attachmentId = url.searchParams.get('attachmentId');
  const mimeType     = url.searchParams.get('mimeType') ?? 'image/png';
  const filename     = url.searchParams.get('filename') ?? '';
  const download     = url.searchParams.get('download') === '1';

  if (!gmailId || !attachmentId) {
    return new Response('Missing gmailId or attachmentId', { status: 400, headers: corsHeaders });
  }

  try {
    const gmail = getGmailClient();
    const res = await gmail.users.messages.attachments.get({
      userId: 'me',
      messageId: gmailId,
      id: attachmentId,
    });

    // Gmail renvoie du base64url, convertir en buffer
    const base64 = res.data.data!.replace(/-/g, '+').replace(/_/g, '/');
    const buffer = Buffer.from(base64, 'base64');

    // Le type vient de la pièce jointe, donc de l'expéditeur : un SVG ou un HTML piégé
    // ouvert directement dans un onglet exécuterait son JS sur le domaine du dashboard
    // (avec la session). Seuls images bitmap et PDF s'affichent ; le reste est téléchargé,
    // et le CSP sandbox coupe tout script si le fichier est quand même ouvert.
    const validType = /^[\w.+-]+\/[\w.+-]+$/.test(mimeType) ? mimeType.toLowerCase() : 'application/octet-stream';
    const isPdf = validType === 'application/pdf';
    const inlineSafe = isPdf || INLINE_IMAGE_TYPES.has(validType);
    const disposition = download || !inlineSafe ? 'attachment' : 'inline';

    const headers: Record<string, string> = {
      ...corsHeaders,
      'Content-Type': validType,
      // private : contenu authentifié, le CDN Netlify ne doit pas le mettre en cache
      // (sa clé de cache ignore les cookies : il le resservirait sans session).
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    };
    // Pas de sandbox sur les PDF : Chrome refuse d'afficher un PDF dans un document sandboxé.
    if (!isPdf) headers['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";

    if (filename) {
      // RFC 5987 — supporte accents/caractères non-ASCII
      const asciiName = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
      const encodedName = encodeURIComponent(filename);
      headers['Content-Disposition'] = `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
    } else {
      headers['Content-Disposition'] = disposition;
    }

    return new Response(buffer, {
      status: 200,
      headers,
    });
  } catch (err) {
    console.error('[attachment-proxy] Erreur:', err);
    return new Response('Attachment not found', { status: 404, headers: corsHeaders });
  }
}

export const config: Config = {
  path: '/api/attachment',
};
