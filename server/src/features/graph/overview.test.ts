import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mainConcepts, selectOverview } from './overview.ts';
import { emptyGraph, type Graph, type IndexedLecture } from '../../../../shared/contracts/graph.ts';
import { TestProvider, TestSource } from './testSupport.ts';
import { mergeLecture } from './resolve.ts';

async function candidates() {
  const lecture = await new TestSource().load('ai', '1');
  const citations = [{ sourceId: lecture.sources[0].id, quote: lecture.sources[0].text }];
  const indexed: IndexedLecture = { lectureId: lecture.id, title: lecture.title, sources: lecture.sources, metadata: [],
    extractions: [0, 1, 2].map(segment => ({ concepts: Array.from({ length: 5 }, (_, index) => ({
      key: `topic-${segment}-${index}`, label: `Topic ${segment}-${index}`, aliases: [], citations,
    })), edges: [] })),
  };
  const graph = mergeLecture(emptyGraph(), indexed, { courseId: 'ai', lectureId: '1', revision: 1 }, lecture.contentHash, 'test');
  return { indexed, graph };
}
test('main-topic budget applies to the entire lecture across multiple source segments', async () => {
  const { indexed } = await candidates();
  const result = await mainConcepts(indexed, 'ai', new TestProvider());
  assert.equal(indexed.extractions.flatMap(part => part.concepts).length, 15);
  assert.equal(result.extractions.length, 1);
  assert.equal(result.extractions[0].concepts.length, 6);
  assert.ok(result.extractions[0].concepts.every(node => node.citations[0].quote === indexed.sources[0].text));
});
test('overview rejects excess or fabricated topics', async () => {
  const { graph } = await candidates();
  assert.throws(() => selectOverview({ conceptKeys: graph.nodes.slice(0, 7).map(node => node.id), edgeIds: [] }, graph));
  assert.throws(() => selectOverview({ conceptKeys: ['invented'], edgeIds: [] }, graph), /unknown concept/);
});
const edge = (graph: Graph, id: string, from: number, to: number, weight = 1): Graph['edges'][number] =>
  ({ id, from: graph.nodes[from]!.id, to: graph.nodes[to]!.id, relation: 'uses', lectureIds: ['1'], references: Array(weight).fill(graph.nodes[from]!.references[0]) });
test('each main idea brings its best-supported details and their connections, marked as supporting', async () => {
  const { graph } = await candidates();
  // Main 0 relates to details 1 (cited twice), 2 and 3; detail 1 also relates to detail 2.
  const linked: Graph = { ...graph, edges: [edge(graph, 'a', 0, 1, 2), edge(graph, 'b', 2, 0), edge(graph, 'c', 0, 3), edge(graph, 'd', 1, 2)] };
  const result = selectOverview({ conceptKeys: [graph.nodes[0]!.id], edgeIds: [] }, linked);
  assert.deepEqual(result.concepts.map(node => [node.key, node.main]), [[graph.nodes[0]!.id, true], [graph.nodes[1]!.id, false], [graph.nodes[2]!.id, false]],
    'two details per main idea, the most cited first');
  assert.equal(result.edges.length, 3, 'main–detail and detail–detail links among the shown concepts');
});
test('links between main ideas stay limited to the ones the model chose', async () => {
  const { graph } = await candidates();
  const linked: Graph = { ...graph, edges: [edge(graph, 'chosen', 0, 1), edge(graph, 'skipped', 1, 2)] };
  const result = selectOverview({ conceptKeys: [0, 1, 2].map(index => graph.nodes[index]!.id), edgeIds: ['chosen'] }, linked);
  assert.deepEqual(result.edges.map(item => [item.from, item.to]), [[graph.nodes[0]!.id, graph.nodes[1]!.id]]);
  assert.ok(result.concepts.every(node => node.main));
});
test('supporting details are capped for the whole lecture', async () => {
  const { graph } = await candidates();
  // Six main ideas (0–5), each linked to two different details (6–14 wrap around): at most ten details.
  const edges = [0, 1, 2, 3, 4, 5].flatMap(main => [edge(graph, `x${main}`, main, 6 + (main * 2) % 9), edge(graph, `y${main}`, main, 6 + (main * 2 + 1) % 9)]);
  const result = selectOverview({ conceptKeys: [0, 1, 2, 3, 4, 5].map(index => graph.nodes[index]!.id), edgeIds: [] }, { ...graph, edges });
  assert.ok(result.concepts.filter(node => !node.main).length <= 10);
  assert.equal(result.concepts.filter(node => node.main).length, 6);
});
