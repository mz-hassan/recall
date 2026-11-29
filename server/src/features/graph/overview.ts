import { z } from 'zod';
import { emptyGraph, extractionSchema, type Extraction, type IndexedLecture } from '../../../../shared/contracts/graph.ts';
import type { ModelProvider } from '../../llm/provider.ts';
import { mergeLecture } from './resolve.ts';
import { validateEvidence, type Checkpoints } from './harness.ts';
import { mainConceptLimit, overviewInstructions, overviewVersion, supportLimit, supportPerMain } from './prompts/overview.ts';

export { overviewVersion };
const selectionSchema = z.object({ conceptKeys: z.array(z.string()).max(mainConceptLimit), edgeIds: z.array(z.string()).max(8) });
export function selectOverview(selection: z.infer<typeof selectionSchema>, candidates: ReturnType<typeof mergeLecture>): Extraction {
  selectionSchema.parse(selection);
  const ids = new Set(selection.conceptKeys), edgeIds = new Set(selection.edgeIds);
  if (ids.size !== selection.conceptKeys.length || edgeIds.size !== selection.edgeIds.length) throw new Error('Overview IDs must be unique.');
  if (selection.conceptKeys.some(id => !candidates.nodes.some(node => node.id === id))) throw new Error('Overview contains an unknown concept ID.');
  if (selection.edgeIds.some(id => !candidates.edges.some(edge => edge.id === id))) throw new Error('Overview contains an unknown relationship ID.');
  // Between main ideas, keep only the relationships the model chose: a few informative ones.
  const mainEdges = candidates.edges.filter(edge => edgeIds.has(edge.id) && ids.has(edge.from) && ids.has(edge.to));
  // Each main idea brings its best-evidenced extracted details (most cited relationship first), so the
  // graph shows how the lecture builds each idea even when the main ideas never name each other.
  const evidence = (id: string) => candidates.nodes.find(node => node.id === id)?.references.length ?? 0;
  const support: string[] = [];
  for (const main of selection.conceptKeys) {
    const neighbours = candidates.edges
      .filter(edge => (edge.from === main) !== (edge.to === main))
      .map(edge => ({ id: edge.from === main ? edge.to : edge.from, weight: edge.references.length }))
      .filter(item => !ids.has(item.id) && !support.includes(item.id))
      .sort((a, b) => b.weight - a.weight || evidence(b.id) - evidence(a.id) || a.id.localeCompare(b.id));
    const picked = [...new Set(neighbours.map(item => item.id))].slice(0, supportPerMain);
    support.push(...picked.slice(0, supportLimit - support.length));
  }
  const shown = new Set([...ids, ...support]);
  // Every extracted relationship that touches a detail and stays inside the shown concepts.
  const supportEdges = candidates.edges.filter(edge => shown.has(edge.from) && shown.has(edge.to) && !(ids.has(edge.from) && ids.has(edge.to)));
  const citations = (refs: (typeof candidates.nodes)[number]['references']) => refs.slice(0, 8).map(({ sourceId, quote }) => ({ sourceId, quote }));
  const concept = (id: string, main: boolean) => {
    const node = candidates.nodes.find(node => node.id === id)!;
    return { key: node.id, label: node.label, aliases: node.aliases.slice(0, 12), citations: citations(node.references), main };
  };
  return extractionSchema.parse({
    concepts: [...selection.conceptKeys.map(id => concept(id, true)), ...support.map(id => concept(id, false))],
    edges: [...mainEdges, ...supportEdges].map(edge => ({ from: edge.from, to: edge.to, relation: edge.relation, citations: citations(edge.references) })),
  });
}
export async function mainConcepts(indexed: IndexedLecture, courseId: string, provider: ModelProvider, signal?: AbortSignal, checkpoints?: Checkpoints): Promise<IndexedLecture> {
  const key = 'lecture-overview';
  const cached = await checkpoints?.load(key);
  if (cached) {
    if (cached.extraction.concepts.filter(node => node.main !== false).length > mainConceptLimit) throw new Error('Cached overview exceeds the main concept budget.');
    validateEvidence(cached.extraction, indexed.sources);
    return { ...indexed, extractions: [cached.extraction], metadata: [...indexed.metadata, ...cached.metadata] };
  }
  const candidates = mergeLecture(emptyGraph(), indexed, { courseId, lectureId: indexed.lectureId, revision: 1 }, '', 'candidates');
  if (!candidates.nodes.length) return { ...indexed, extractions: [{ concepts: [], edges: [] }] };
  let validationError: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await provider.generateStructured({ task: 'graph.main-concepts', instructions: overviewInstructions, schema: selectionSchema, signal,
      evidence: { lecture: indexed.title, ...(validationError ? { validationError } : {}),
        materials: indexed.sources.map(source => ({ title: source.title, text: source.text })),
        concepts: candidates.nodes.map(node => ({ id: node.id, label: node.label, aliases: node.aliases, evidenceCount: node.references.length })),
        edges: candidates.edges.map(edge => ({ id: edge.id, from: edge.from, to: edge.to, relation: edge.relation })),
      },
    });
    try {
      const extraction = selectOverview(result.data, candidates);
      validateEvidence(extraction, indexed.sources);
      const metadata = [{ ...result.metadata, overviewVersion, attempt }];
      await checkpoints?.save(key, { extraction, metadata });
      return { ...indexed, extractions: [extraction], metadata: [...indexed.metadata, ...metadata] };
    } catch (error) {
      validationError = error instanceof Error ? error.message : 'Invalid lecture overview.';
      if (attempt === 1) throw error;
    }
  }
  throw new Error('Lecture overview selection failed.');
}
