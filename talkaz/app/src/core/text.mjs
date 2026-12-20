// Shared text normalisation: the spoken phrase and every alias go through the same pipeline (D1).
export const normalize = s => String(s).normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const STOP_WORDS = /\b(la|le|les|l|du|de|des|d|dans|lumiere|lumieres|eclairage)\b/g;

/** True when the phrase names light as a family ("la lumière du salon"): only a light or a switch may answer. The words stay stop words for matching (an alias "Lumières entrée" is "entrée"). */
export const LIGHT_HINT = /\b(?:lumieres?|eclairages?)\b/;

// Canonical form used for every comparison: normalised, without filler words.
export const canon = s => normalize(s).replace(STOP_WORDS, ' ').replace(/\s+/g, ' ').trim();
