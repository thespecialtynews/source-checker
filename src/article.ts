/* The article shape the source checker reads.
 *
 * In the newspaper this is a much larger type (Spanish and French translations, photos, a diagram,
 * the X thread's other lines...). Only the fields the checker actually uses are declared here; any
 * other field is allowed and ignored, so a full article from the newspaper can be passed as is. */

/** How a story opens in the site's stories viewer: a figure, a quote or a "duel" taken from its own text. */
export type StoryHook =
  | { kind: "figure"; value: string; label: string }
  | { kind: "quote"; text: string; by: string }
  | { kind: "duel"; a: string; b: string; stake: string };

/** The English version of the story, the one the checker verifies. */
export interface EnglishArticle {
  title: string;
  subtitle: string;
  /** Optional short headline (4-6 words) shown in the stories strip; its figures are checked too. */
  shortTitle?: string;
  /** Optional hook for the stories viewer; its figures are checked too. */
  hook?: StoryHook;
  intro: string;
  keyPoints: string[];
  /**
   * Body sections. Inside `body`, paragraphs are separated by a blank line; a paragraph starting with
   * `> ` is a verbatim quote and one starting with `%% ` is the highlighted figure (`%% 42% | label`).
   */
  sections: { title: string; body: string }[];
  [extra: string]: unknown;
}

/** The X (Twitter) thread that goes with the story, when there is one: only its first and last lines are checked. */
export interface Thread {
  hook?: string;
  punchy?: string;
  [extra: string]: unknown;
}

export interface ArticleFile {
  /** The primary source: the post or page the story started from. Downloaded first when it is a plain web page. */
  guardado: string;
  en: EnglishArticle;
  hilo?: Thread | null;
  /** The sources cited in the story. The checker downloads up to five of them (the primary source included). */
  fuentes: { title: string; url: string }[];
  [extra: string]: unknown;
}
