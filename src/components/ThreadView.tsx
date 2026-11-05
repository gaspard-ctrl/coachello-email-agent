// Affiche tous les messages d'un thread Gmail récupérés via /api/gmail-thread.
// Chaque message est une ligne repliable (chevron + sender, date) ; le plus
// récent est ouvert par défaut, les autres collapsés. Détails From/To/Cc à la
// demande.

import { useEffect, useMemo, useState } from 'react'
import DOMPurify from 'dompurify'
import { apiGet } from '../lib/api'
import { decodeHtmlEntities } from '../lib/htmlEntities'

interface ThreadAttachment {
  filename: string
  mimeType: string
  size: number
  attachmentId: string
  contentId?: string
}

interface ThreadMessage {
  gmail_id: string
  from: string
  to: string
  cc?: string
  subject: string
  date: string
  snippet: string
  body_text: string
  body_html: string
  is_me: boolean
  is_unread: boolean
  attachments?: ThreadAttachment[]
}

// Cible de réponse choisie dans le thread (pour répondre à un message précis,
// pas seulement au dernier arrivé).
export interface ReplyTarget {
  gmail_id: string
  from: string
  to: string
  cc?: string
  name: string
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} Ko`
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`
}

function parseAddress(raw: string): { name: string; email: string } {
  const m = raw.match(/^(.*?)\s*<(.+?)>$/)
  if (m) return { name: m[1].replace(/"/g, '').trim(), email: m[2].trim() }
  return { name: '', email: raw }
}

function formatDate(raw: string): string {
  if (!raw) return ''
  const d = new Date(raw)
  if (isNaN(d.getTime())) return raw
  return d.toLocaleString('fr-FR', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

function isForwardedSubject(subject: string): boolean {
  return /^\s*(Fwd?|FW|TR|Tr)\s*:/i.test(subject ?? '')
}

// Sépare la portion citée ("On X wrote: ..." / blockquote / -----Original-----)
// du message lui-même, sans jamais la jeter : elle fait souvent doublon avec le
// thread affiché, mais elle peut aussi être la seule trace du message d'origine
// quand celui-ci n'est pas dans la boîte (notification plateforme, mail transféré).
// Pour les emails forwardés (subject Fwd:/Fw:/TR:), on garde tout — le contenu
// "transféré" EST le message que l'utilisateur veut voir.
function splitQuotedHtml(html: string, isForward = false): { main: string; quoted: string } {
  if (!html || typeof window === 'undefined' || isForward) return { main: html, quoted: '' }
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const quoted = doc.createElement('div')

  // Outlook : tout ce qui suit le séparateur "divRplyFwdMsg" ou "appendonsend"
  const moveFollowingSiblings = (el: Element | null) => {
    if (!el) return
    let node: ChildNode | null = el
    while (node) {
      const next: ChildNode | null = node.nextSibling
      quoted.appendChild(node)
      node = next
    }
  }
  moveFollowingSiblings(doc.getElementById('appendonsend'))
  doc.querySelectorAll('[id^="divRplyFwdMsg"], [id^="OLK_SRC_BODY_SECTION"]').forEach(n => {
    if (doc.body.contains(n)) moveFollowingSiblings(n)
  })

  // Le test évite de sortir un nœud imbriqué de son parent déjà déplacé
  doc.querySelectorAll('.gmail_quote, blockquote, .gmail_attr').forEach(n => {
    if (doc.body.contains(n)) quoted.appendChild(n)
  })

  return { main: doc.body.innerHTML, quoted: quoted.innerHTML }
}

function splitQuotedText(text: string, isForward = false): { main: string; quoted: string } {
  if (!text || isForward) return { main: text, quoted: '' }
  const idx = text.search(/\n?(?:On .{5,200} wrote:\s*\n|Le .{5,200} a écrit\s*:\s*\n|-{3,}\s*(?:Forwarded message|Original Message|Message d'origine|Message transféré).{0,40}-{3,})/i)
  if (idx === -1) return { main: text.trimEnd(), quoted: '' }
  return { main: text.slice(0, idx).trimEnd(), quoted: text.slice(idx).trim() }
}

// Le HTML est injecté dans la page (pas d'iframe) : un <style> d'email
// s'appliquerait à toute l'app, d'où son retrait.
function sanitizeEmailHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'style'],
    FORBID_ATTR: ['onerror', 'onclick', 'onload', 'onmouseover'],
    ADD_ATTR: ['target', 'src', 'alt', 'width', 'height', 'style'],
    ALLOW_DATA_ATTR: true,
  })
}

function hasVisibleContent(html: string): boolean {
  return /<img\b/i.test(html) || html.replace(/<[^>]*>|&nbsp;/g, '').trim() !== ''
}

function buildAttachmentUrl(gmailId: string, att: ThreadAttachment, opts: { download?: boolean } = {}): string {
  const params = new URLSearchParams({
    gmailId,
    attachmentId: att.attachmentId,
    mimeType: att.mimeType,
    filename: att.filename,
  })
  if (opts.download) params.set('download', '1')
  return `/api/attachment?${params.toString()}`
}

function MessageBlock({ msg, initiallyOpen, isOldest, onPreview, onReply, isActiveReply }: {
  msg: ThreadMessage
  initiallyOpen: boolean
  isOldest: boolean
  onPreview: (a: { url: string; filename: string; mimeType: string }) => void
  onReply?: (t: ReplyTarget) => void
  isActiveReply?: boolean
}) {
  const [open, setOpen] = useState(initiallyOpen)
  const [showDetails, setShowDetails] = useState(false)
  const { name, email } = parseAddress(msg.from)
  // Mémoïsé : EmailDetail re-rend le thread à chaque frappe dans le brouillon
  const { sanitizedHtml, sanitizedQuoted, bodyText, quotedText } = useMemo(() => {
    const isForward = isForwardedSubject(msg.subject)
    const html = splitQuotedHtml(msg.body_html, isForward)
    const text = splitQuotedText(msg.body_text, isForward)
    const main = html.main ? sanitizeEmailHtml(html.main) : ''
    const quoted = html.quoted ? sanitizeEmailHtml(html.quoted) : ''
    return {
      sanitizedHtml: main,
      sanitizedQuoted: quoted,
      bodyText: text.main,
      // La citation texte ne sert que sans HTML (sinon elle y figure déjà)
      quotedText: main || quoted ? '' : text.quoted,
    }
  }, [msg.subject, msg.body_html, msg.body_text])
  // Citation ouverte d'office si elle n'est visible nulle part ailleurs (rien
  // au-dessus dans le thread) ou si le message n'a rien d'autre à montrer.
  const hasOwnContent = sanitizedHtml ? hasVisibleContent(sanitizedHtml) : !!bodyText?.trim()
  const [showQuoted, setShowQuoted] = useState(isOldest || !hasOwnContent)

  return (
    <div className="border-b border-[#F0EDE8] last:border-b-0">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-start gap-2 py-2.5 text-left hover:bg-[#F7F5F2]/60 transition-colors -mx-2 px-2 rounded"
      >
        <svg className={`w-3.5 h-3.5 text-[#bbb] mt-1 flex-shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9 5l7 7-7 7" />
        </svg>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-0.5">
            <span className={`truncate ${open ? 'text-[14px] font-semibold text-[#1a1a1a]' : 'text-[13px] font-medium text-[#444]'}`}>
              {name || email}
            </span>
            {msg.is_me && <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-[#FEE9E5] text-[#E8452A]">moi</span>}
            {open && (
              <button
                onClick={e => { e.stopPropagation(); setShowDetails(v => !v) }}
                className="text-[#bbb] hover:text-[#666] transition-colors p-0.5 rounded"
                title={showDetails ? 'Masquer détails' : 'Détails'}
              >
                <svg className={`w-3 h-3 transition-transform ${showDetails ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
          </div>
          {!open && <p className="text-[12px] text-[#aaa] truncate">{decodeHtmlEntities(msg.snippet)}</p>}
          {open && showDetails && (
            <div className="mt-1.5 text-[11.5px] text-[#888] space-y-0.5 leading-snug">
              <div><span className="text-[#aaa]">De </span>{name ? `${name} <${email}>` : email}</div>
              {msg.to && <div><span className="text-[#aaa]">À </span>{msg.to}</div>}
              {msg.cc && <div><span className="text-[#aaa]">Cc </span>{msg.cc}</div>}
            </div>
          )}
        </div>
        <span className="text-[11px] text-[#aaa] whitespace-nowrap flex-shrink-0">{formatDate(msg.date)}</span>
      </button>
      {open && (
        <div className="pb-4 pt-1 pl-5 text-[14px] text-[#444] leading-relaxed">
          {sanitizedHtml ? (
            <div className="email-html-body email-html-body-full" dangerouslySetInnerHTML={{ __html: sanitizedHtml }} />
          ) : (
            <div className="whitespace-pre-wrap">{bodyText || decodeHtmlEntities(msg.snippet)}</div>
          )}
          {/* Choisir ce message comme cible de réponse */}
          {onReply && !msg.is_me && (
            <button
              onClick={() => onReply({ gmail_id: msg.gmail_id, from: msg.from, to: msg.to, cc: msg.cc, name: name || email })}
              className={`mt-3 inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1 rounded-lg border transition-colors ${
                isActiveReply
                  ? 'bg-[#FEE9E5] text-[#E8452A] border-[#F5C4BB]'
                  : 'text-[#888] border-[#EDE8E0] hover:text-[#E8452A] hover:border-[#F5C4BB] hover:bg-[#FEF6F4]'
              }`}
              title={`Répondre à ${name || email}`}
            >
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10l6-6m-6 6l6 6m-6-6h10a8 8 0 018 8v2" />
              </svg>
              {isActiveReply ? 'Réponse à ce message' : 'Répondre à ce message'}
            </button>
          )}
          {/* Pièces jointes du message — filtrer les images inline */}
          {msg.attachments && msg.attachments.filter(a => !a.contentId || a.filename !== 'inline').length > 0 && (
            <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
              {msg.attachments.filter(a => !a.contentId || a.filename !== 'inline').map((att, i) => {
                const previewUrl = buildAttachmentUrl(msg.gmail_id, att)
                const downloadUrl = buildAttachmentUrl(msg.gmail_id, att, { download: true })
                const isImage = att.mimeType.startsWith('image/')
                const isPdf = att.mimeType === 'application/pdf'
                const canPreview = isImage || isPdf
                const ext = att.filename.split('.').pop()?.toUpperCase() || '?'
                return (
                  <div
                    key={i}
                    className="flex items-center gap-1 bg-white border border-[#EDE8E0] rounded-xl pl-3 pr-1.5 py-1.5 hover:bg-[#F7F5F2] hover:border-[#D8D0C5] transition-all"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (canPreview) onPreview({ url: previewUrl, filename: att.filename, mimeType: att.mimeType })
                        else window.location.assign(downloadUrl)
                      }}
                      className="flex items-center gap-3 flex-1 min-w-0 text-left py-1"
                      title={canPreview ? 'Aperçu' : 'Télécharger'}
                    >
                      <div className="w-9 h-9 rounded-lg bg-[#F5F0EA] flex items-center justify-center shrink-0">
                        {isImage ? <span className="text-[10px] font-bold text-[#E8452A]">IMG</span>
                          : isPdf ? <span className="text-[10px] font-bold text-red-500">PDF</span>
                            : <span className="text-[9px] font-bold text-[#888]">{ext}</span>}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-medium text-[#444] truncate">{att.filename}</p>
                        <p className="text-[10px] text-[#aaa]">{formatSize(att.size)}</p>
                      </div>
                    </button>
                    <a
                      href={downloadUrl}
                      download={att.filename}
                      onClick={e => e.stopPropagation()}
                      className="p-2 rounded-lg text-[#888] hover:text-[#E8452A] hover:bg-[#F5F0EA] transition-colors shrink-0"
                      title="Télécharger"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5 5-5M12 15V3" />
                      </svg>
                    </a>
                  </div>
                )
              })}
            </div>
          )}
          {/* Après les actions et les pièces jointes : une longue citation ne doit pas les repousser */}
          {(sanitizedQuoted || quotedText) && (
            <div className="mt-3">
              <button
                onClick={() => setShowQuoted(v => !v)}
                className="text-[11px] text-[#aaa] hover:text-[#555] underline underline-offset-2 transition-colors"
              >
                {showQuoted ? 'Masquer le message cité' : 'Voir le message cité'}
              </button>
              {showQuoted && (sanitizedQuoted ? (
                <div className="mt-2 pl-3 border-l-2 border-[#EDE8E0] email-html-body email-html-body-full" dangerouslySetInnerHTML={{ __html: sanitizedQuoted }} />
              ) : (
                <div className="mt-2 pl-3 border-l-2 border-[#EDE8E0] whitespace-pre-wrap text-[#888]">{quotedText}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default function ThreadView({ threadId, latestGmailId, onReply, activeReplyGmailId }: {
  threadId: string
  latestGmailId?: string
  onReply?: (t: ReplyTarget) => void
  activeReplyGmailId?: string
}) {
  const [messages, setMessages] = useState<ThreadMessage[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [previewAtt, setPreviewAtt] = useState<{ url: string; filename: string; mimeType: string } | null>(null)

  useEffect(() => {
    if (!threadId) return
    setMessages(null); setError(null)
    apiGet<{ messages: ThreadMessage[] }>(`/gmail-thread?id=${encodeURIComponent(threadId)}`)
      .then(res => setMessages(res.messages ?? []))
      .catch(err => setError(err?.message ?? 'Erreur de chargement du thread'))
  }, [threadId])

  if (error) return <p className="text-[12px] text-red-600">Impossible de charger le thread : {error}</p>
  if (!messages) {
    return (
      <div className="flex items-center justify-center py-8">
        <div className="animate-spin h-4 w-4 border-2 border-[#E8452A] border-t-transparent rounded-full" />
      </div>
    )
  }
  if (messages.length === 0) return <p className="text-[12px] text-[#aaa]">Aucun message dans ce thread.</p>

  // Afficher du plus récent au plus ancien (ordre habituel d'un thread Gmail).
  const ordered = [...messages].reverse()

  // Pour le bouton "Télécharger" du modal : reconstruire l'URL forçant l'attachment Content-Disposition.
  const previewDownloadUrl = previewAtt
    ? (() => {
        const u = new URL(previewAtt.url, window.location.origin)
        u.searchParams.set('download', '1')
        return u.pathname + '?' + u.searchParams.toString()
      })()
    : ''

  return (
    <div>
      {ordered.map((msg, idx) => {
        const isLatest = latestGmailId ? msg.gmail_id === latestGmailId : idx === 0
        const onlyOne = ordered.length === 1
        const initiallyOpen = onlyOne || isLatest
        return <MessageBlock key={msg.gmail_id} msg={msg} initiallyOpen={initiallyOpen} isOldest={idx === ordered.length - 1} onPreview={setPreviewAtt} onReply={onReply} isActiveReply={activeReplyGmailId === msg.gmail_id} />
      })}

      {previewAtt && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={() => setPreviewAtt(null)}>
          <div className="bg-white rounded-2xl shadow-2xl flex flex-col overflow-hidden" style={{ width: '85vw', height: '85vh', maxWidth: '1200px' }} onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-3 border-b border-[#EDE8E0] flex-shrink-0">
              <p className="text-sm font-semibold truncate">{previewAtt.filename}</p>
              <div className="flex items-center gap-3 flex-shrink-0 ml-4">
                <a href={previewDownloadUrl} download={previewAtt.filename} className="text-xs text-[#E8452A] font-medium underline underline-offset-2">Télécharger</a>
                <button onClick={() => setPreviewAtt(null)} className="p-1.5 hover:bg-[#F5F0EA] rounded-full text-[#aaa]">
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto flex items-center justify-center bg-[#F7F5F2] p-4">
              {previewAtt.mimeType.startsWith('image/') ? (
                <img src={previewAtt.url} alt={previewAtt.filename} className="max-w-full max-h-full object-contain rounded-lg" />
              ) : (
                <iframe src={previewAtt.url} title={previewAtt.filename} className="w-full h-full rounded-lg border-0" />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
