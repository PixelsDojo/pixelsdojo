// Live published wiki pages from the pixelsdojo site database.
// The site registers a provider at start-up; companion search prefers these
// pages over the seeded wiki_entries table when both cover a topic.

export interface LiveWikiDoc {
  slug: string;
  title: string;
  text: string;
  url: string;
  category: string;
  summary: string;
  updatedAt: string;
  expiresOn?: string;
  eventLocation?: string;
}

type LiveWikiProvider = () => LiveWikiDoc[];

let provider: LiveWikiProvider = function () { return []; };

export function setLiveWikiProvider(fn: LiveWikiProvider | null): void {
  provider = typeof fn === "function" ? fn : function () { return []; };
}

export function getLiveWikiDocs(): LiveWikiDoc[] {
  try {
    const docs = provider();
    return Array.isArray(docs) ? docs : [];
  } catch (err) {
    console.warn("[live-wiki] provider failed:", err instanceof Error ? err.message : err);
    return [];
  }
}

export function liveWikiFingerprint(): string {
  const docs = getLiveWikiDocs();
  return docs.map(function (d) {
    return d.slug + ":" + (d.updatedAt || "") + ":" + String((d.text || "").length) + ":" + String((d.summary || "").length) + ":" + String(d.expiresOn || "");
  }).join("|");
}
