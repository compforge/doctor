import {
  validateKnowledge as validateCommonKnowledge, knowledgeToMarkdown as commonMarkdown,
  type Knowledge as CommonKnowledge, type KnowledgeSource, type Markdown,
} from "@compforge/harness-common";

export {
  validateWorkflow, conceptToMarkdown,
  workflowToMarkdown, stepToMarkdown, articleToMarkdown, sectionToMarkdown,
  dictionaryToMarkdown, entryToMarkdown,
} from "@compforge/harness-common";
export type {
  Concept, Workflow, Step, Article, Section, Dictionary, Entry,
  KnowledgeSource, Markdown,
} from "@compforge/harness-common";

export interface Knowledge extends CommonKnowledge {
  readonly documents?: readonly KnowledgeDocument[];
}

/** @spec A document ID is its portable, source-relative archive path prefixed by the source name.
 * @link cli/docs/commands/knowledge.md
 */
export interface KnowledgeDocument extends Markdown {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly source: KnowledgeSource;
}

export function knowledgeDocument(source: KnowledgeSource, path: string, body: string): KnowledgeDocument {
  return {
    id: `${source.name}/${path}`, source, body,
    title: /^#[ \t]+(.+)$/m.exec(body)?.[1]?.trim() || path,
    markdown() { return this.body; },
  };
}

export function validateKnowledge(knowledge: Knowledge): void {
  validateCommonKnowledge(knowledge);
  const paths = new Set<string>();
  for (const document of knowledge.documents ?? []) {
    const { id, source } = document;
    const segments = id.split("/");
    if (segments.length < 2 || segments[0] !== source.name || !/\.md$/i.test(id)
      || segments.some(part => !part || part.startsWith(".") || /[\\:\x00-\x1f]/u.test(part))
      || segments.slice(0, -1).some(part => /\.md$/i.test(part))
      || /^(agents|claude|skill)\.md$/i.test(segments.at(-1)!)) {
      throw new Error(`Invalid knowledge document path: ${id}`);
    }
    const key = id.normalize("NFC").toLowerCase();
    if (paths.has(key)) throw new Error(`Duplicate knowledge document: ${id}`);
    paths.add(key);
  }
}

export function knowledgeToMarkdown(knowledge: Knowledge): string {
  return [commonMarkdown(knowledge), ...(knowledge.documents ?? []).map(doc => doc.markdown())]
    .filter(Boolean).join("\n\n");
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, nonEmpty = false): void {
  if (typeof value !== "string" || (nonEmpty && !value.trim())) throw new Error(`${label} must be ${nonEmpty ? "a non-empty string" : "a string"}`);
}

function records(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => record(item, `${label}[${index}]`));
}

function strings(value: unknown, label: string): void {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  value.forEach((item, index) => text(item, `${label}[${index}]`, true));
}

function markdown(value: Record<string, unknown>, label: string): void {
  if (typeof value.markdown !== "function") throw new Error(`${label}.markdown must be a function; restore methods after loading JSON`);
}

function validateSource(value: unknown, path: string): void {
  const source = record(value, path);
  text(source.name, `${path}.name`, true);
  text(source.version, `${path}.version`, true);
  if (source.reference !== undefined) text(source.reference, `${path}.reference`, true);
}

/** Validate callable Knowledge across installed ESM and injected Plugin boundaries without rendering it. */
export function validateKnowledgeDeclaration(value: unknown, label = "knowledge"): asserts value is Knowledge {
  const knowledge = record(value, label);
  const markdownObjects: { value: Record<string, unknown>; path: string }[] = [{ value: knowledge, path: label }];
  if (knowledge.documents !== undefined) {
    for (const doc of records(knowledge.documents, `${label}.documents`)) {
      text(doc.id, `${label}.documents.id`, true);
      const path = `${label}.documents.${doc.id}`;
      text(doc.title, `${path}.title`, true);
      text(doc.body, `${path}.body`, true);
      validateSource(doc.source, `${path}.source`);
      markdownObjects.push({ value: doc, path });
    }
  }
  for (const kind of ["concepts", "workflows", "articles", "dictionaries"] as const) {
    if (knowledge[kind] === undefined) continue;
    for (const item of records(knowledge[kind], `${label}.${kind}`)) {
      text(item.id, `${label}.${kind}.id`, true);
      const path = `${label}.${kind}.${String(item.id)}`;
      markdownObjects.push({ value: item, path });
      if (kind === "concepts") {
        text(item.name, `${path}.name`, true);
        text(item.description, `${path}.description`);
        continue;
      }
      text(item.title, `${path}.title`, true);
      text(item.summary, `${path}.summary`);
      if (kind === "workflows") {
        for (const step of records(item.steps, `${path}.steps`)) {
          text(step.id, `${path}.steps.id`, true);
          markdownObjects.push({ value: step, path: `${path}.steps.${String(step.id)}` });
          text(step.title, `${path}.steps.title`, true);
          text(step.description, `${path}.steps.description`);
          if (step.parentId !== undefined) text(step.parentId, `${path}.steps.parentId`, true);
        }
      } else if (kind === "articles") {
        for (const section of records(item.sections, `${path}.sections`)) {
          text(section.id, `${path}.sections.id`, true);
          markdownObjects.push({ value: section, path: `${path}.sections.${String(section.id)}` });
          text(section.title, `${path}.sections.title`, true);
          text(section.body, `${path}.sections.body`);
        }
      } else {
        for (const entry of records(item.entries, `${path}.entries`)) {
          text(entry.id, `${path}.entries.id`, true);
          markdownObjects.push({ value: entry, path: `${path}.entries.${String(entry.id)}` });
          text(entry.name, `${path}.entries.name`, true);
          text(entry.description, `${path}.entries.description`);
          if (entry.aliases !== undefined) strings(entry.aliases, `${path}.entries.aliases`);
        }
        if (item.source !== undefined) validateSource(item.source, `${path}.source`);
      }
    }
  }
  validateKnowledge(value as Knowledge);
  // Preserve structural/identity diagnostics before checking the callable contract.
  for (const { value, path } of markdownObjects) markdown(value, path);
}
