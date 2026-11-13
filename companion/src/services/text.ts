// Small text helpers shared by the website-question code (aliases, knowledge, answers).

// Words that carry no meaning for finding an item or a guide.
export const STOPWORDS = new Set((
  "a an the and or but if so of to in on at by for from with without about into onto over under up down out off " +
  "is are was were be been being am do does did done doing have has had having can could would should will shall may might must " +
  "i me my mine we us our you your yours he she it its they them their this that these those there here " +
  "what whats which who whom whose where when why how whether any some every each all both more most much many very too also just only " +
  "get gets got getting find finds finding make makes made making craft crafts crafting need needs needed want wants " +
  "use uses used using work works working know tell show give take takes please pls help thanks thank " +
  "new old good best better way ways thing things stuff one two ingame game online " +
  "like really actually still then than not no yes ok okay"
).split(/\s+/));

// Lowercase, letters and digits only, single spaces. "Barney's BBQ Kit" -> "barney s bbq kit".
export function normalizeText(s: string): string {
  return String(s || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokens(s: string): string[] {
  const n = normalizeText(s);
  return n ? n.split(" ") : [];
}

// Light stemming for matching only (never shown): "earned" and "earn" meet, "making" and "make" meet.
export function stem(word: string): string {
  let w = singular(word);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

// "planks" -> "plank", "berries" -> "berry", "boxes" -> "box". Leaves short words and "ss" words alone.
export function singular(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 4) return word.slice(0, -3) + "y";
  if (/(?:ches|shes|xes|zes|sses)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us")) return word.slice(0, -1);
  return word;
}

export function singularPhrase(phrase: string): string {
  const parts = phrase.split(" ");
  if (!parts.length) return phrase;
  parts[parts.length - 1] = singular(parts[parts.length - 1]);
  return parts.join(" ");
}

// Every word singularised: "iron bars" -> "iron bar" (used to compare player wording with item names)
export function singularAll(phrase: string): string {
  return phrase.split(" ").map(singular).join(" ");
}

export function containsPhrase(haystackNormalized: string, phraseNormalized: string): boolean {
  if (!phraseNormalized) return false;
  return (" " + haystackNormalized + " ").indexOf(" " + phraseNormalized + " ") !== -1;
}
