/*
 * Names other people chose (display names, project names, the names of apps and tokens) reach
 * agents and other people. These keep invisible characters out of them.
 */

/**
 * Characters that are invisible or change how text around them reads: C0 and C1 controls, the soft
 * hyphen, bidi marks, embeddings, overrides and isolates (U+061C, U+200E/F, U+202A-E, U+2066-9),
 * zero-width and word-joiner characters (U+180E, U+200B-D, U+2060-4, U+FEFF) and tag characters.
 */
const HIDDEN_CHARS = "[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff\\u{e0000}-\\u{e007f}]";
const HIDDEN = new RegExp(HIDDEN_CHARS, "gu");
const HAS_HIDDEN = new RegExp(HIDDEN_CHARS, "u");

/** True when the text holds any character `cleanName` removes. */
export function hasHiddenChars(text: string): boolean {
  return HAS_HIDDEN.test(text);
}

/**
 * A name cleaned of hidden characters, with whitespace collapsed and at most `max` characters;
 * "someone" when nothing is left. No quotation marks: callers that speak to agents add them.
 */
export function cleanName(name: string, max = 80): string {
  return [...name.replace(HIDDEN, "").replace(/\s+/g, " ").trim()].slice(0, max).join("").trim() || "someone";
}
