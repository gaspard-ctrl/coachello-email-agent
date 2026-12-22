// ============================================================
// Helpers texte partagés
// ============================================================

/**
 * Coupe un texte à `max` caractères sans casser un emoji (ou tout caractère hors
 * BMP). String.slice coupe en unités UTF-16 et peut laisser une moitié de paire
 * (surrogate isolé) : l'API Claude refuse alors toute la requête (400).
 */
export function truncateChars(text: string, max: number): string {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join('');
}
