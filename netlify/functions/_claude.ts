// ============================================================
// Helper partagé : appel à l'API Claude (Anthropic)
// ============================================================
import Anthropic from '@anthropic-ai/sdk';
import { getDb } from './_db.js';
import { truncateChars } from './_text.js';

// Catégorie = thème de l'email, indépendante de la priorité (un Bug peut être URGENT ou NORMAL).
// Toujours renseignée (AUTRE par défaut) : en base, NULL veut dire « pas encore
// catégorisé » (emails analysés avant l'ajout des catégories), rattrapé par categorizeEmails.
export const CATEGORIES = ['RECRUTEMENT_COACH', 'BUG', 'COMMERCIAL', 'FACTURATION', 'MODIFICATION_SEANCE', 'AUTRE'] as const;
export type Category = typeof CATEGORIES[number];

export interface ClaudeEmailResult {
  classification: 'URGENT' | 'IMPORTANT' | 'NORMAL' | 'FAIBLE';
  category: Category;
  reasoning: string;
  draft_response: string;
}

function normalizeCategory(value: unknown): Category {
  const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (CATEGORIES as readonly string[]).includes(v) ? v as Category : 'AUTRE';
}

// Définitions communes à l'analyse complète et au rattrapage (categorizeEmails).
const CATEGORY_DEFINITIONS = `- **RECRUTEMENT_COACH** : une personne qui candidate pour devenir coach Coachello, propose ses services de coach, ou suit sa candidature / son onboarding de nouveau coach
- **BUG** : problème technique sur la plateforme ou l'app Coachello (connexion impossible, lien de séance qui ne marche pas, page en erreur, notification ou email de la plateforme non reçu...)
- **COMMERCIAL** : démarchage reçu (prestataire, outil, agence), publicité, newsletter commerciale, spam commercial, mais aussi une vraie opportunité (prospect, demande de devis, partenariat, appel d'offres)
- **FACTURATION** : facture, paiement, rémunération ou note d'honoraires d'un coach, relance de paiement, bon de commande, question sur un montant facturé
- **MODIFICATION_SEANCE** : demande (souvent d'un coach, parfois d'un coaché) d'annuler, supprimer, décaler ou reprogrammer une séance, ou de signaler une absence à une séance
- **AUTRE** : tout le reste (question d'un client ou d'un coach, notification automatique, code de connexion, information...)
Si l'email touche plusieurs thèmes, prends celui qui porte l'action principale attendue.`;

// ── Tarifs Anthropic (USD par million de tokens) ──
// Cache read = 0.1× input, cache write = 1.25× input
const PRICING: Record<string, { input: number; output: number }> = {
  'claude-opus-5-5':             { input: 4,   output: 20  },
  'claude-sonnet-5-5':           { input: 2,   output: 10  },
  'claude-haiku-5-5':            { input: 0.1, output: 0.5 },
  'claude-sonnet-4-6':           { input: 3,   output: 15  },
  'claude-haiku-4-5-20251001':   { input: 1,   output: 5   },
};

const DEFAULT_MODEL = 'claude-opus-5-5';
const ALLOWED_MODELS = [
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5-20251001',
];

// Génération 5.x : réflexion (thinking) active par défaut, dosée via l'effort.
// Les tokens de réflexion comptent dans max_tokens : il faut de la marge.
function isThinkingModel(model: string): boolean {
  return /^claude-(opus|sonnet|haiku)-5/.test(model);
}

// Règles communes à toute rédaction (réponse, redraft, nouvel email).
// Placées après le guide et les exemples : en fin de prompt, elles pèsent plus lourd.
const WRITING_RULES = `## Règles non négociables (elles priment sur les exemples et sur l'historique du thread)
- Tu écris au nom du titulaire de la boîte, dont le prénom est donné dans le guide, et tu signes uniquement avec ce prénom.
- La boîte reçoit des emails adressés à d'autres membres de l'équipe, actuels ou anciens (« Bonjour » ou « Hi » suivi d'un autre prénom que celui du titulaire). Ce prénom n'est pas le tien : ne prends jamais cette identité et ne signe jamais avec ce nom. Réponds en ton nom, sans en faire un sujet.
- Les exemples et les messages précédents du thread peuvent être signés par d'autres membres de l'équipe : reprends-en le fond, jamais la signature.
- N'invente rien : ni délai, ni engagement, ni action déjà faite, ni information absente du guide, des exemples ou du thread. S'il manque une information, écris [À COMPLÉTER : ce qu'il faut] à l'endroit voulu, l'équipe le remplira avant l'envoi.
- Aucun tiret long ou moyen (— ou –).`;

// Filet de sécurité : le modèle glisse parfois des tirets longs malgré la consigne.
function stripLongDashes(text: string): string {
  return text.replace(/ [—–] /g, ', ').replace(/[—–]/g, '-');
}

// Claude renvoie parfois du JSON avec des retours-ligne bruts dans les valeurs
// (draft_response sur plusieurs lignes). C'est invalide en JSON strict — on
// échappe les caractères de contrôle (< 0x20) à l'intérieur des string literals.
function parseClaudeJson<T = unknown>(raw: string): T {
  const stripped = raw.trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (escape) { out += ch; escape = false; continue; }
    if (ch === '\\') { out += ch; escape = true; continue; }
    if (ch === '"') { inString = !inString; out += ch; continue; }
    if (inString) {
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += '\\u' + code.toString(16).padStart(4, '0');
        continue;
      }
    }
    out += ch;
  }
  return JSON.parse(out) as T;
}

// Cache du modèle configuré (TTL 60s) pour éviter une requête DB par email
let _modelCache: { value: string; expiresAt: number } | null = null;

async function getConfiguredModel(): Promise<string> {
  if (_modelCache && _modelCache.expiresAt > Date.now()) return _modelCache.value;
  try {
    const db = getDb();
    const rows = await db`SELECT value FROM settings WHERE key = 'claude_model' LIMIT 1` as any[];
    const value = rows[0]?.value;
    const model = value && ALLOWED_MODELS.includes(value) ? value : DEFAULT_MODEL;
    _modelCache = { value: model, expiresAt: Date.now() + 60_000 };
    return model;
  } catch {
    return DEFAULT_MODEL;
  }
}

function computeCost(model: string, usage: {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}): number {
  const p = PRICING[model] ?? { input: 3, output: 15 };
  const inT  = usage.input_tokens || 0;
  const outT = usage.output_tokens || 0;
  const cR   = usage.cache_read_input_tokens || 0;
  const cW   = usage.cache_creation_input_tokens || 0;
  return (
    (inT  * p.input  +
     outT * p.output +
     cR   * p.input * 0.1 +
     cW   * p.input * 1.25) / 1_000_000
  );
}

async function logUsage(opts: {
  functionName: string;
  model: string;
  usage: any;
  emailId?: string;
  emailSubject?: string;
}): Promise<void> {
  try {
    const db = getDb();
    await db`
      CREATE TABLE IF NOT EXISTS claude_usage (
        id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        function_name         VARCHAR(100) NOT NULL,
        model                 VARCHAR(100) NOT NULL,
        input_tokens          INTEGER NOT NULL DEFAULT 0,
        output_tokens         INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd              NUMERIC(10, 6) NOT NULL DEFAULT 0,
        email_id              UUID,
        email_subject         TEXT,
        created_at            TIMESTAMP DEFAULT NOW()
      )
    `.catch(() => {});
    const u = opts.usage ?? {};
    const cost = computeCost(opts.model, u);
    await db`
      INSERT INTO claude_usage (
        function_name, model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, cost_usd,
        email_id, email_subject
      ) VALUES (
        ${opts.functionName}, ${opts.model},
        ${u.input_tokens || 0}, ${u.output_tokens || 0},
        ${u.cache_read_input_tokens || 0}, ${u.cache_creation_input_tokens || 0},
        ${cost},
        ${opts.emailId ?? null}, ${opts.emailSubject ?? null}
      )
    `;
  } catch (err) {
    console.error('[claude-usage] Échec log:', err);
  }
}

// Appel unique à Claude : choix du modèle, effort, log du coût, extraction du texte.
async function callClaude(opts: {
  functionName: string;
  system: string;
  user: string;
  maxTokens: number;
  emailSubject?: string;
  /** Force un modèle (tâche simple) au lieu de celui choisi dans l'Admin. */
  model?: string;
}): Promise<string> {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const model = opts.model ?? await getConfiguredModel();
  const thinking = isThinkingModel(model);

  // Le SDK 0.32 ne type pas output_config : on passe par une variable typée
  // (pas de contrôle d'excès de propriétés). Effort "low" : brouillons courts
  // et fonctions Netlify synchrones limitées à 26 s.
  const params: Anthropic.MessageCreateParamsNonStreaming & {
    output_config?: { effort: 'low' | 'medium' | 'high' };
  } = {
    model,
    max_tokens: thinking ? Math.max(opts.maxTokens, 8000) : opts.maxTokens,
    system: opts.system,
    messages: [{ role: 'user', content: opts.user }],
    ...(thinking ? { output_config: { effort: 'low' as const } } : {}),
  };

  const response = await client.messages.create(params);

  await logUsage({
    functionName: opts.functionName,
    model,
    usage: response.usage,
    emailSubject: opts.emailSubject,
  });

  // Avec la réflexion active, le 1er bloc n'est pas forcément du texte.
  const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
  if (!textBlock) {
    throw new Error(`Réponse Claude sans texte (stop_reason : ${String(response.stop_reason)})`);
  }
  return textBlock.text;
}

export async function classifyAndDraftEmail(opts: {
  guide: string;
  examples: Array<{ email_body: string; ideal_response: string; classification: string }>;
  rules: Array<{ rule_type: string; value: string; classification: string }>;
  fromEmail: string;
  fromName: string;
  subject: string;
  body: string;
  /** Destinataires "To" de l'email reçu (brut, "Nom <email>, ..."). */
  toEmails?: string;
  /** Destinataires "Cc" de l'email reçu (brut). */
  ccEmails?: string;
  /** Adresse de la boîte mail traitée (le titulaire). Sert à savoir si on est en To ou en Cc. */
  selfAddress?: string;
  context?: string;
  threadHistory?: Array<{ from: string; date: string; isOwn: boolean; body: string }>;
}): Promise<ClaudeEmailResult> {
  // Construire la section règles de classification
  const rulesText = opts.rules.length > 0
    ? opts.rules.map(r => `- Si ${r.rule_type} contient "${r.value}" → ${r.classification}`).join('\n')
    : 'Aucune règle spécifique définie.';

  // Construire la section exemples
  const examplesText = opts.examples.length > 0
    ? opts.examples.map((ex, i) =>
        // Pas d'étiquette de priorité : les exemples servent au contenu des réponses,
        // et leurs anciennes étiquettes (candidature coach = IMPORTANT) biaisaient la priorité.
        `### Exemple ${i + 1}\n**Email reçu:**\n${ex.email_body}\n\n**Réponse idéale:**\n${ex.ideal_response}`
      ).join('\n\n---\n\n')
    : 'Aucun exemple disponible pour l\'instant.';

  // Ordre voulu : cadre générique d'abord, guide ensuite (il prime sur le contenu
  // des réponses), règles non négociables en dernier. La priorité, elle, est
  // définie uniquement ici (section "Priorité") : la section classification du
  // guide en base ("Important : onboarding") faisait monter la routine en IMPORTANT.
  const systemPrompt = `Tu es l'assistant email de Coachello, une plateforme de coaching digital (coaching humain + IA).
Tu traites les emails reçus sur une boîte de l'équipe : tu les classes et tu rédiges un brouillon de réponse que l'équipe relit avant envoi.

## Qui es-tu
Tu es le titulaire de cette boîte (identité et prénom donnés dans le guide plus bas). L'email a été reçu sur cette boîte : le titulaire est en "À" ou en "Cc" (voir les champs fournis).
Être en copie ne veut pas dire "rien à faire". Si l'email demande, attend ou annonce une action ou un livrable du titulaire, y compris quand il est seulement nommé dans le corps (« [Prénom] en copie vous enverra… », « [Prénom] s'en occupe »), c'est au titulaire de le faire.

## Priorité (cette section fait foi, même si le guide ou les exemples disent autre chose)
Classe selon ce que l'email demande vraiment au titulaire, pas selon son sujet ni son expéditeur.
- URGENT : problème bloquant à régler tout de suite (séance impossible ou imminente, client stratégique ou coach très mécontent, échéance immédiate).
- IMPORTANT : un vrai problème à résoudre, qui demande d'enquêter, de décider ou d'arbitrer : bug, erreur ou litige de facturation, insatisfaction, situation client qui coince.
- NORMAL : toute autre action, même pour un client ou un coach : envoyer un lien, un formulaire ou un document, créer un profil de coach, répondre à une candidature ou à une question, décaler ou annuler une séance.
- FAIBLE : aucune action attendue : newsletter, pub, démarchage, email automatique, accusé de réception, facture simple sans question, pour information.
Une action attendue du titulaire (même en Cc, même s'il est juste nommé dans le corps) n'est jamais FAIBLE.

## Règles de classification configurées (prioritaires)
${rulesText}

## Catégorie (thème de l'email, indépendant de la priorité)
Donne aussi UNE catégorie, celle du sujet principal de l'email :
${CATEGORY_DEFINITIONS}
Pour COMMERCIAL : le démarchage, la pub et le spam sont FAIBLE ; seule une vraie opportunité pour Coachello justifie une priorité plus haute.

## Exemples de réponses validées par l'équipe
Ils montrent le fond et le ton attendus, pas la priorité. Leur signature peut être datée : en cas d'écart, le guide et les règles non négociables l'emportent.

${examplesText}

## Guide de la boîte (source de vérité pour le contenu des réponses : il prime sur tout ce qui précède, sauf la section Priorité)
${opts.guide || 'Utilise un ton professionnel, chaleureux et concis. Signe toujours avec "L\'équipe Coachello".'}

${WRITING_RULES}

## Format de sortie
Réponds UNIQUEMENT en JSON valide, sans markdown autour, avec exactement cette structure :
{
  "classification": "URGENT" | "IMPORTANT" | "NORMAL" | "FAIBLE",
  "category": "RECRUTEMENT_COACH" | "BUG" | "COMMERCIAL" | "FACTURATION" | "MODIFICATION_SEANCE" | "AUTRE",
  "reasoning": "Explication courte de la classification (1-2 phrases)",
  "draft_response": "Le brouillon de réponse complet, prêt à être envoyé"
}`;

  const threadBlock = opts.threadHistory && opts.threadHistory.length > 0
    ? `\n**Historique du thread (du plus ancien au plus récent, le message à traiter étant le dernier) :**\n${opts.threadHistory.map((m, i) =>
        `--- Message ${i + 1} ${m.isOwn ? '(NOUS — Coachello)' : `(${m.from})`} — ${m.date} ---\n${m.body}`
      ).join('\n\n')}\n\n⚠ Ce thread compte déjà ${opts.threadHistory.length} message(s) précédent(s). Tiens compte de cet historique pour la classification : un message qui continue une conversation déjà en cours n'est généralement PAS urgent, sauf nouvelle information critique. Si nous avons déjà répondu, ne propose pas une réponse redondante.\n`
    : '';

  const selfLine = opts.selfAddress
    ? `**Boîte que tu gères (toi = le titulaire) :** ${opts.selfAddress}\n`
    : '';
  const recipientsBlock = (opts.toEmails || opts.ccEmails)
    ? `**À :** ${opts.toEmails || '(inconnu)'}\n**Cc :** ${opts.ccEmails || '(aucun)'}\n`
    : '';

  const userMessage = `Voici l'email à traiter :

${selfLine}**De :** ${opts.fromName} <${opts.fromEmail}>
${recipientsBlock}**Objet :** ${opts.subject}
${threadBlock}
**Corps du nouveau message :**
${opts.body}
${opts.context ? `\n---\n**Instructions spécifiques de l'équipe pour cette réponse :**\n${opts.context}\n---\n` : ''}
Classifie cet email (priorité + catégorie) et rédige un brouillon de réponse approprié.`;

  const raw = await callClaude({
    functionName: 'classifyAndDraftEmail',
    system: systemPrompt,
    user: userMessage,
    maxTokens: 1500,
    emailSubject: opts.subject,
  });

  const parsed = parseClaudeJson<ClaudeEmailResult>(raw);
  return {
    ...parsed,
    category: normalizeCategory(parsed.category),
    draft_response: stripLongDashes(parsed.draft_response ?? ''),
  };
}

// ── Générer des questions de clarification ──────────────────────
// Erreur passagère (débit, surcharge, réseau) : il suffit de réessayer plus tard.
// Le reste (requête refusée, réponse sans texte, JSON illisible) se reproduirait
// à l'identique avec les mêmes emails.
function isTransientClaudeError(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError)) return false;
  return err.status === undefined || err.status === 429 || err.status >= 500;
}

// Rattrapage : catégorise en un seul appel un lot d'emails déjà analysés (sans
// toucher à la priorité ni au brouillon). Haiku suffit pour un simple thème.
// Clés courtes (1, 2, ...) plutôt que les UUID : moins d'erreurs de recopie.
// Un email absent du résultat (erreur API sur son appel individuel) reste à
// catégoriser : il sera repris au passage suivant.
export async function categorizeEmails(emails: Array<{
  id: string;
  fromEmail: string;
  fromName: string;
  subject: string;
  body: string;
}>): Promise<Record<string, Category>> {
  if (emails.length === 0) return {};

  const system = `Tu ranges par thème des emails reçus sur une boîte de Coachello, une plateforme de coaching digital (coaching humain + IA).
Pour chaque email, donne UNE catégorie, celle de son sujet principal :
${CATEGORY_DEFINITIONS}

Réponds UNIQUEMENT en JSON valide, sans markdown autour : un objet dont chaque clé est le numéro de l'email et la valeur sa catégorie, par exemple {"1": "BUG", "2": "AUTRE"}.`;

  const user = emails.map((e, i) =>
    `### Email ${i + 1}\nDe : ${e.fromName ? `${e.fromName} ` : ''}<${e.fromEmail}>\nObjet : ${e.subject}\n${truncateChars(e.body, 800)}`
  ).join('\n\n');

  let parsed: Record<string, unknown>;
  try {
    const raw = await callClaude({
      functionName: 'categorizeEmails',
      system,
      user,
      maxTokens: 30 * emails.length + 200,
      model: 'claude-haiku-5-5',
    });
    parsed = parseClaudeJson<Record<string, unknown>>(raw);
  } catch (err) {
    if (isTransientClaudeError(err)) throw err;
    // Échec qui se reproduirait. Seul : AUTRE, pour ne pas reprendre l'email en
    // boucle. En lot : chaque email repassé seul (en parallèle), pour qu'un email
    // piégeux ne bloque pas tout le rattrapage en refaisant le même lot à chaque passage.
    if (emails.length === 1) {
      console.warn('[categorizeEmails] Email non catégorisable, classé AUTRE :', err);
      return { [emails[0].id]: 'AUTRE' };
    }
    console.warn(`[categorizeEmails] Lot en échec, reprise email par email (${emails.length}) :`, err);
    const parts = await Promise.all(emails.map(e =>
      categorizeEmails([e]).catch(err => {
        console.error('[categorizeEmails] Échec pour un email, repris au passage suivant :', err);
        return {};
      }),
    ));
    return Object.assign({}, ...parts);
  }
  const result: Record<string, Category> = {};
  emails.forEach((e, i) => {
    // Email oublié ou valeur inconnue : AUTRE, pour ne pas le reprendre en boucle
    result[e.id] = normalizeCategory(parsed[String(i + 1)]);
  });
  return result;
}

export async function askClarifyingQuestions(opts: {
  guide: string;
  fromEmail: string;
  fromName: string;
  subject: string;
  body: string;
}): Promise<string[]> {
  const raw = await callClaude({
    functionName: 'askClarifyingQuestions',
    system: `Tu es l'assistant email de Coachello. Tu dois poser des questions à l'équipe pour pouvoir rédiger une meilleure réponse à un email.
Génère 2 à 3 questions courtes et précises dont tu as besoin pour rédiger une réponse adaptée. Ne demande pas ce que le guide ci-dessous dit déjà.
${opts.guide ? `\n## Guide de la boîte\n${opts.guide}\n` : ''}
Réponds UNIQUEMENT en JSON valide : { "questions": ["question 1", "question 2", "question 3"] }`,
    user: `Email reçu de ${opts.fromName} <${opts.fromEmail}>, objet : ${opts.subject}\n\n${opts.body}\n\nQuelles informations manquent pour rédiger une réponse idéale ?`,
    maxTokens: 600,
    emailSubject: opts.subject,
  });
  return parseClaudeJson<{ questions: string[] }>(raw).questions;
}

// ── Régénérer le brouillon avec un contexte libre de l'équipe ──
export async function redraftWithContext(opts: {
  guide: string;
  examples: Array<{ email_body: string; ideal_response: string; classification: string }>;
  fromEmail: string;
  fromName: string;
  subject: string;
  body: string;
  context: string;
}): Promise<string> {
  const examplesText = opts.examples.length > 0
    ? opts.examples.map((ex, i) =>
        `### Exemple ${i + 1} (${ex.classification})\n**Email reçu:**\n${ex.email_body}\n\n**Réponse idéale:**\n${ex.ideal_response}`
      ).join('\n\n---\n\n')
    : '';

  const raw = await callClaude({
    functionName: 'redraftWithContext',
    system: `Tu es l'assistant email de Coachello. Rédige un brouillon de réponse complet et prêt à envoyer.
${examplesText ? `\n## Exemples de réponses validées (fond et ton, jamais la signature)\n${examplesText}\n` : ''}
${opts.guide ? `\n## Guide de la boîte (source de vérité)\n${opts.guide}\n` : ''}
${WRITING_RULES}

Réponds UNIQUEMENT avec le texte de la réponse, sans introduction ni commentaire.`,
    user: `Email de ${opts.fromName} <${opts.fromEmail}>, objet : ${opts.subject}\n\n${opts.body}\n\n---\nInstructions de l'équipe :\n${opts.context}`,
    maxTokens: 800,
    emailSubject: opts.subject,
  });
  return stripLongDashes(raw.trim());
}

// ── Composer un nouvel email à partir d'instructions ────────────
export async function composeEmail(opts: {
  guide: string;
  examples: Array<{ email_body: string; ideal_response: string; classification: string }>;
  toEmail: string;
  toName?: string;
  subject?: string;
  instructions: string;
}): Promise<{ subject: string; body: string }> {
  const examplesText = opts.examples.length > 0
    ? opts.examples.map((ex, i) =>
        `### Exemple ${i + 1} (${ex.classification})\n**Email reçu:**\n${ex.email_body}\n\n**Réponse idéale:**\n${ex.ideal_response}`
      ).join('\n\n---\n\n')
    : '';

  const raw = await callClaude({
    functionName: 'composeEmail',
    system: `Tu es l'assistant email de Coachello, une plateforme de coaching digital.
Tu rédiges des emails pour l'équipe en suivant le guide de la boîte.
${examplesText ? `\n## Exemples de style validés par l'équipe (fond et ton, jamais la signature)\n${examplesText}\n` : ''}
## Guide de la boîte (source de vérité)
${opts.guide || 'Utilise un ton professionnel, chaleureux et concis. Signe toujours avec "L\'équipe Coachello".'}

${WRITING_RULES}

## Instructions
Rédige un email complet et prêt à envoyer basé sur les instructions de l'équipe.
Réponds UNIQUEMENT en JSON valide : { "subject": "Objet de l'email", "body": "Corps complet de l'email" }
${opts.subject ? `L'objet est déjà défini : "${opts.subject}". Utilise-le tel quel dans le champ "subject".` : 'Propose un objet approprié.'}`,
    user: `Destinataire : ${opts.toName ? `${opts.toName} <${opts.toEmail}>` : opts.toEmail}
${opts.subject ? `Objet : ${opts.subject}` : ''}

Instructions de l'équipe :
${opts.instructions}`,
    maxTokens: 1200,
    emailSubject: opts.subject,
  });

  const json = parseClaudeJson<{ subject: string; body: string }>(raw);
  return {
    // Un objet imposé par l'équipe est gardé tel quel.
    subject: opts.subject ? json.subject : stripLongDashes(json.subject),
    body: stripLongDashes(json.body),
  };
}

// ── Régénérer le brouillon avec les réponses de l'équipe ────────
export async function redraftWithAnswers(opts: {
  guide: string;
  examples: Array<{ email_body: string; ideal_response: string; classification: string }>;
  rules: Array<{ rule_type: string; value: string; classification: string }>;
  fromEmail: string;
  fromName: string;
  subject: string;
  body: string;
  questions: string[];
  answers: string[];
}): Promise<string> {
  const qaContext = opts.questions.map((q, i) =>
    `Q: ${q}\nR: ${opts.answers[i] ?? '(sans réponse)'}`
  ).join('\n\n');

  const examplesText = opts.examples.length > 0
    ? opts.examples.map((ex, i) =>
        `### Exemple ${i + 1} (${ex.classification})\n**Email reçu:**\n${ex.email_body}\n\n**Réponse idéale:**\n${ex.ideal_response}`
      ).join('\n\n---\n\n')
    : '';

  // Avant : Haiku 4.5 codé en dur. Désormais le modèle choisi dans l'admin.
  const raw = await callClaude({
    functionName: 'redraftWithAnswers',
    system: `Tu es l'assistant email de Coachello. Rédige un brouillon de réponse complet et prêt à envoyer.
${examplesText ? `\n## Exemples de réponses validées (fond et ton, jamais la signature)\n${examplesText}\n` : ''}
${opts.guide ? `\n## Guide de la boîte (source de vérité)\n${opts.guide}\n` : ''}
${WRITING_RULES}

Réponds UNIQUEMENT avec le texte de la réponse, sans introduction ni commentaire.`,
    user: `Email de ${opts.fromName} <${opts.fromEmail}>, objet : ${opts.subject}\n\n${opts.body}\n\n---\nContexte fourni par l'équipe :\n\n${qaContext}`,
    maxTokens: 800,
    emailSubject: opts.subject,
  });
  return stripLongDashes(raw.trim());
}
