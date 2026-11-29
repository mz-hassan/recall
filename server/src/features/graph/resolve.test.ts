import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeLecture } from './resolve.ts';
import { emptyGraph } from '../../../../shared/contracts/graph.ts';
import { TestSource } from './testSupport.ts';

test('shared mathematical aliases do not merge state, action, and optimal value concepts', async () => {
  const lecture = await new TestSource().load('ai', '1');
  const citations = [{ sourceId: lecture.sources[0].id, quote: lecture.sources[0].text }];
  const concepts = [
    { key: 'state_value', label: 'State Value Function', aliases: ['V', 'V*'], citations },
    { key: 'action_value', label: 'Action Value Function', aliases: ['Q', 'Q*'], citations },
    { key: 'optimal_value', label: 'Optimal Value Function', aliases: ['V*', 'Q*'], citations },
  ];
  const result = mergeLecture(emptyGraph(), { lectureId: lecture.id, title: lecture.title, sources: lecture.sources,
    extractions: [{ concepts, edges: [] }], metadata: [] }, { courseId: 'ai', lectureId: '1', revision: 1 }, lecture.contentHash, 'test');
  assert.equal(result.nodes.length, 3);
  assert.deepEqual(result.nodes.map(node => node.label), concepts.map(node => node.label));
});

test('a concept is a main idea in the lectures that teach it as one, and older graphs count as main', async () => {
  const lecture = await new TestSource().load('ai', '1');
  const citations = [{ sourceId: lecture.sources[0].id, quote: lecture.sources[0].text }];
  const index = (graph: ReturnType<typeof emptyGraph>, lectureId: string, main: boolean | undefined) => mergeLecture(graph, {
    lectureId, title: lecture.title, sources: lecture.sources, metadata: [],
    extractions: [{ concepts: [{ key: 'aslr', label: 'ASLR', aliases: [], citations, ...(main === undefined ? {} : { main }) }], edges: [] }],
  }, { courseId: 'c', lectureId, revision: 1 }, lecture.contentHash, 'test');
  let graph = index(emptyGraph(), '1', true);
  assert.deepEqual(graph.nodes[0]!.mainLectureIds, ['1']);
  graph = index(graph, '2', false);
  assert.deepEqual(graph.nodes[0]!.mainLectureIds, ['1'], 'a detail in lecture 2 is still a main idea of lecture 1');
  graph = index(graph, '1', false);
  assert.deepEqual(graph.nodes[0]!.mainLectureIds, [], 're-indexed lecture 1 now treats it as a detail');
  const legacy = index(emptyGraph(), '1', undefined);
  delete legacy.nodes[0]!.mainLectureIds;
  assert.deepEqual(index(legacy, '2', false).nodes[0]!.mainLectureIds, ['1'], 'graphs from before the split keep their main ideas');
});
