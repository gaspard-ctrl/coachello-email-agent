export type Classification = 'URGENT' | 'IMPORTANT' | 'NORMAL' | 'FAIBLE';
/** Thème de l'email, indépendant de la priorité. null = aucune catégorie. */
export type Category = 'RECRUTEMENT_COACH' | 'BUG' | 'COMMERCIAL' | 'FACTURATION' | 'MODIFICATION_SEANCE' | 'AUTRE';
export type EmailStatus = 'pending' | 'locked' | 'validated' | 'rejected' | 'sent' | 'draft_saved';

export interface EmailAttachment {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId: string;
  contentId?: string;  // Présent pour les images inline (cid:)
}

export interface Email {
  id: string;
  gmail_id: string;
  thread_id: string;
  message_id?: string;
  from_email: string;
  from_name: string;
  to_email: string;
  cc_emails?: string;
  subject: string;
  body_text?: string;
  body_html?: string;
  body_preview?: string;
  received_at: string;
  classification: Classification;
  category?: Category | null;
  reasoning: string;
  draft_response: string;
  draft_preview?: string;
  status: EmailStatus;
  locked_by: string | null;
  locked_at: string | null;
  validated_at: string | null;
  validated_by: string | null;
  final_response: string | null;
  created_at: string;
  attachments?: EmailAttachment[];
}

export interface GmailEmail {
  gmail_id: string;
  thread_id: string;
  folder: 'inbox' | 'sent' | 'drafts';
  from_email: string;
  from_name: string;
  to_email: string;
  to_name: string;
  subject: string;
  snippet: string;
  received_at: string;
  is_unread: boolean;
  is_starred: boolean;
  is_analyzed: boolean;
  classification?: Classification;
  category?: Category | null;
  email_db_id?: string;
  status?: EmailStatus;
  /** Nombre de messages dans le thread (présent uniquement pour les lignes regroupées par thread). */
  thread_count?: number;
}

export interface Stats {
  classification: Classification;
  status: EmailStatus;
  count: string;
}

export interface Example {
  id: string;
  email_subject: string;
  email_from: string;
  email_body_preview: string;
  ideal_response_preview: string;
  classification: Classification;
  notes: string;
  created_at: string;
}

export interface Rule {
  id: string;
  rule_type: 'sender' | 'keyword' | 'domain' | 'subject_keyword';
  value: string;
  classification: Classification;
  created_at: string;
}

export const CLASSIFICATIONS: Classification[] = ['URGENT', 'IMPORTANT', 'NORMAL', 'FAIBLE'];

export const CLASSIFICATION_CONFIG: Record<Classification, {
  label: string;
  /** Pastille de couleur (menus déroulants). */
  dot: string;
  color: string;
  bg: string;
  border: string;
  badge: string;
}> = {
  URGENT: {
    label:  'Urgent',
    dot:    'bg-[#F0024F]',
    color:  'text-white',
    bg:     'bg-[#F0024F]',
    border: 'border-[#F0024F]',
    badge:  'bg-[#F0024F] text-white',
  },
  IMPORTANT: {
    label:  'Important',
    dot:    'bg-[#F768A8]',
    color:  'text-white',
    bg:     'bg-[#F768A8]',
    border: 'border-[#F768A8]',
    badge:  'bg-[#F768A8] text-white',
  },
  NORMAL: {
    label:  'Normal',
    dot:    'bg-[#FBBED7]',
    color:  'text-[#A5002E]',
    bg:     'bg-[#FBBED7]',
    border: 'border-[#FBBED7]',
    badge:  'bg-[#FBBED7] text-[#A5002E]',
  },
  FAIBLE: {
    label:  'Faible',
    dot:    'bg-[#FDE8F2] border border-[#C8A0BE]',
    color:  'text-[#C8A0BE]',
    bg:     'bg-[#FDE8F2]',
    border: 'border-[#FDE8F2]',
    badge:  'bg-[#FDE8F2] text-[#C8A0BE]',
  },
};

// Catégories : teintes distinctes du rose des priorités pour ne pas les confondre.
// null en base = pas encore catégorisé (rattrapé en tâche de fond par /api/categorize).
export const CATEGORIES: Category[] = ['RECRUTEMENT_COACH', 'BUG', 'COMMERCIAL', 'FACTURATION', 'MODIFICATION_SEANCE', 'AUTRE'];

export const CATEGORY_CONFIG: Record<Category, {
  label: string;
  short: string;
  dot: string;
  badge: string;
}> = {
  RECRUTEMENT_COACH: {
    label: 'Recrutement de coach',
    short: 'Recrutement',
    dot:   'bg-[#8B6CD9]',
    badge: 'bg-[#EFEAFB] text-[#5B3FA8] border border-[#DCD2F5]',
  },
  BUG: {
    label: 'Bug',
    short: 'Bug',
    dot:   'bg-[#F08A24]',
    badge: 'bg-[#FFF0E0] text-[#A8530B] border border-[#FBDDBB]',
  },
  COMMERCIAL: {
    label: 'Commercial',
    short: 'Commercial',
    dot:   'bg-[#7A93B3]',
    badge: 'bg-[#EAF0F6] text-[#3E5878] border border-[#D3DEEA]',
  },
  FACTURATION: {
    label: 'Facturation',
    short: 'Facturation',
    dot:   'bg-[#3BAA6E]',
    badge: 'bg-[#E4F5EC] text-[#1F7A4A] border border-[#C8EAD6]',
  },
  MODIFICATION_SEANCE: {
    label: 'Modification de séance',
    short: 'Séance',
    dot:   'bg-[#2BA3CF]',
    badge: 'bg-[#E2F3FA] text-[#0B6C8F] border border-[#C5E6F3]',
  },
  AUTRE: {
    label: 'Autre',
    short: 'Autre',
    dot:   'bg-[#C9C2B8]',
    badge: 'bg-[#F5F0EA] text-[#888] border border-[#E5DDD0]',
  },
};
