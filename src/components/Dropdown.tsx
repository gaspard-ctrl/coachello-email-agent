// Menu déroulant léger (filtre catégorie, priorité / catégorie d'un email).
// Le bouton est stylé par l'appelant ; le menu s'ouvre dessous et se ferme au
// clic extérieur, sur Échap ou après un choix.

import { useEffect, useRef, useState, type ReactNode } from 'react'

export interface DropdownOption<T extends string> {
  value: T
  label: string
  /** Classes Tailwind de la pastille (ex. 'bg-[#F0024F]'). Absente = pas de pastille. */
  dot?: string
  /** Pastille carrée (catégories) plutôt que ronde (priorités). */
  square?: boolean
  count?: number
}

interface Props<T extends string> {
  /** null = aucune option cochée (ex. email pas encore catégorisé). */
  value: T | null
  options: DropdownOption<T>[]
  onChange: (value: T) => void
  /** Contenu du bouton (la flèche est ajoutée automatiquement). */
  trigger: ReactNode
  triggerClassName?: string
  chevronClassName?: string
  title?: string
  disabled?: boolean
  align?: 'left' | 'right'
  /** Titre en haut du menu. */
  heading?: string
}

export default function Dropdown<T extends string>({
  value, options, onChange, trigger, triggerClassName = '', chevronClassName = 'w-3 h-3',
  title, disabled, align = 'left', heading,
}: Props<T>) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => { if (disabled) setOpen(false) }, [disabled])

  return (
    <div ref={ref} className="relative flex-shrink-0">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        disabled={disabled}
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`inline-flex items-center gap-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${triggerClassName}`}
      >
        {trigger}
        <svg className={`${chevronClassName} flex-shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && (
        <div
          role="listbox"
          className={`absolute z-40 top-full mt-1.5 ${align === 'right' ? 'right-0' : 'left-0'} min-w-[220px] bg-white rounded-xl border border-[#EDE8E0] shadow-lg py-1.5 normal-case tracking-normal`}
        >
          {heading && (
            <div className="px-3 pt-0.5 pb-1.5 text-[10px] uppercase tracking-widest font-bold text-[#aaa]">
              {heading}
            </div>
          )}
          {options.map(o => {
            const selected = o.value === value
            return (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => { setOpen(false); if (!selected) onChange(o.value) }}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-left transition-colors ${
                  selected ? 'bg-[#FEE9E5]/60 text-[#1a1a1a] font-semibold' : 'text-[#555] font-normal hover:bg-[#F5F0EA]'
                }`}
              >
                <span className={`w-2.5 h-2.5 flex-shrink-0 ${o.square ? 'rounded-sm' : 'rounded-full'} ${o.dot ?? ''}`} />
                <span className="flex-1 truncate">{o.label}</span>
                {o.count !== undefined && (
                  <span className="text-[11px] font-bold text-[#aaa]">{o.count}</span>
                )}
                <svg className={`w-3.5 h-3.5 flex-shrink-0 text-[#F0024F] ${selected ? '' : 'invisible'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                </svg>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
