import type { PluginDefinition } from "@compforge/doctor-plugin";
import {
  knowledgeItems, knowledgeReference, ownerIdentity, selectKnowledgeOwners,
  type KnowledgeItem, type KnowledgeOwner, type KnowledgeSelection,
} from "./catalog";

interface SearchDocument {
  id: string;
  title: string;
  fields: readonly string[];
  line?: number;
  context?: string;
  childKind?: "step" | "section" | "entry";
}

/** @rule Keep a table row with its headings so that candidate and retired cases retain their status. */
function markdownBlocks(id: string, title: string, body: string): SearchDocument[] {
  const blocks: SearchDocument[] = [];
  const headings: string[] = [];
  let fence: string | undefined;
  let paragraph: string[] = [];
  let line = 0;
  function block(content: string, start: number) {
    const context = headings.filter(Boolean).join(" › ");
    blocks.push({ id, title: context || title, line: start, context, fields: [content] });
  }
  function flush() {
    if (!paragraph.length) return;
    block(paragraph.join(" "), line);
    paragraph = [];
  }
  for (const [i, raw] of body.split(/\r?\n/).entries()) {
    const text = raw.trim();
    const marker = /^(`{3,}|~{3,})/.exec(text)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (text.startsWith(fence) && text === marker) fence = undefined;
    }
    const heading = !fence && /^(#{1,6})\s+(.+)/.exec(text);
    const row = !fence && text.startsWith("|");
    if (heading || !text || row) flush();
    if (heading) {
      headings.length = heading[1]!.length - 1;
      headings.push(heading[2]!);
      if (headings.length > 1 || heading[2] !== title) block(heading[2]!, i + 1);
    } else if (text) {
      if (!paragraph.length) line = i + 1;
      paragraph.push(text);
      if (row) flush();
    }
  }
  flush();
  return blocks;
}

function documents(item: KnowledgeItem): SearchDocument[] {
  if (item.kind === "concept") {
    const { id, name, description } = item.value;
    return [{ id, title: name, fields: [id, name, description] }];
  }
  if (item.kind === "document") {
    const { id, title, source, body } = item.value;
    return [{ id, title, fields: [id, title, source.name, source.version, source.reference ?? ""] },
      ...markdownBlocks(id, title, body)];
  }
  const { id, title, summary } = item.value;
  const root: SearchDocument = { id, title, fields: [id, title, summary] };
  if (item.kind === "workflow") {
    return [root, ...item.value.steps.map(step => ({ id: step.id, title: step.title,
      fields: [step.id, step.title, step.description], childKind: "step" as const }))];
  }
  if (item.kind === "article") {
    return [root, ...item.value.sections.map(section => ({ id: section.id, title: section.title,
      fields: [section.id, section.title, section.body], childKind: "section" as const }))];
  }
  const source = item.value.source;
  if (source) root.fields = [...root.fields, source.name, source.version, ...(source.reference ? [source.reference] : [])];
  return [root, ...item.value.entries.map(entry => ({ id: entry.id, title: entry.name,
    fields: [entry.id, entry.name, entry.description, ...(entry.aliases ?? [])], childKind: "entry" as const }))];
}

/** Short context around the first matching keyword; the complete body stays addressable through show. */
function snippet(text: string, terms: readonly string[]): string {
  const folded = text.toLowerCase();
  const first = Math.min(...terms.map(term => folded.indexOf(term)));
  const start = Math.max(0, first - 60);
  const end = Math.min(text.length, start + 198);
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function searchOwner(owner: KnowledgeOwner, terms: readonly string[]) {
  return knowledgeItems(owner.knowledge).flatMap(item => documents(item).flatMap(document => {
    const text = document.fields.join("\n").replace(/\s+/gu, " ").trim();
    const folded = text.toLowerCase();
    // Ancestor headings qualify a match, but must not produce one result per descendant.
    const matched = terms.filter(term => folded.includes(term));
    if (!matched.length || !terms.every(term => matched.includes(term) || document.context?.toLowerCase().includes(term))) return [];
    return [{ ...ownerIdentity(owner), ref: knowledgeReference(owner, item, document.childKind ? document.id : undefined),
      line: document.line, ...(item.kind === "document" ? { source: item.value.source } : {}),
      kind: item.kind, id: item.value.id, childKind: document.childKind,
      childId: document.childKind ? document.id : undefined, title: document.title, snippet: snippet(text, matched) }];
  }));
}

/**
 * @spec Search covers Product and all Services by default; an explicit Service selection includes only those Services.
 * @rule Search reads structured fields only. Parent summaries and child bodies are separate documents; Markdown methods never run.
 * @case id=knowledge_search_scope,desc=`Same term appears in Product and Services`,expect=`Default returns all; -s returns selected Services only`
 * @see {@link component://docs/commands/knowledge.md}
 */
export function searchKnowledge(plugin: PluginDefinition | undefined, query: string,
  selection: Pick<KnowledgeSelection, "services"> = {}) {
  const normalized = query.replace(/\s+/gu, " ").trim();
  if (!normalized) throw new Error("Knowledge search query must not be empty");
  const terms = normalized.toLowerCase().split(" ");
  const owners = selectKnowledgeOwners(plugin,
    selection.services === undefined ? { all: true } : { services: selection.services });
  return { query: normalized, matches: owners.flatMap(owner => searchOwner(owner, terms)) };
}
