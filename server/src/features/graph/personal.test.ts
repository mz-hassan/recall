import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { CourseSource, graphIdFor, parsePersonalGraphId, personalGraphId, type LiveRuns } from './personal.ts';
import { registerGraphRoutes, type GraphAccess } from './routes.ts';
import { GraphError, GraphService } from './service.ts';
import { MemoryRepository, TestProvider, TestSource } from './testSupport.ts';
import { DatasetSource } from '../../data/dataset.ts';
import { microphoneRoutes } from '../lecture/microphone/routes.ts';
import { createLectureService } from '../lecture/service.ts';
import { createMemoryStore } from '../lecture/store/memory.ts';
import type { SpeechDecoder } from '../lecture/microphone/worker.ts';
import type { LectureKey } from '../../../../shared/contracts/lecture.ts';

const alice = randomUUID(), bob = randomUUID(), course = randomUUID();
const at = (iso: string) => new Date(iso);
type Run = Awaited<ReturnType<LiveRuns['latestRun']>> & { userId: string; courseId: string };

/** Live runs as the platform repository returns them: newest first, per student. */
function liveRuns(runs: Run[], titles: { userId: string; lectureId: string; title: string }[] = []): LiveRuns {
  const mine = (userId: string, courseId: string) => runs.filter(run => run.userId === userId && run.courseId === courseId)
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  return {
    async runs(userId, courseId) { return mine(userId, courseId).map(({ chunks: _c, snapshot: _s, ...run }) => run); },
    async latestRun(userId, courseId, lectureId, kind) { return mine(userId, courseId).find(run => run.lectureId === lectureId && run.kind === kind) ?? null; },
    async lectureTitles(userId) { return titles.filter(item => item.userId === userId); },
  };
}
const run = (userId: string, lectureId: string, updatedAt: string, quotes: string[], kind = 'live'): Run => ({
  userId, courseId: course, runId: randomUUID(), lectureId, kind, updatedAt: at(updatedAt),
  chunks: [{ text: quotes.join(' ') }], snapshot: { moments: quotes.map(quote => ({ quote })) },
});

test('a personal graph ID joins course and student, and built-in courses keep their shared graph', () => {
  const id = personalGraphId(course, alice);
  assert.deepEqual(parsePersonalGraphId(id), { courseId: course, userId: alice });
  assert.ok(id.length <= 80 && /^[a-zA-Z0-9_-]+$/.test(id), 'fits the graph contract');
  assert.equal(graphIdFor('ai', alice), 'ai');
  assert.equal(graphIdFor('cs50', alice), 'cs50');
  assert.equal(graphIdFor(course, alice), id);
  assert.equal(parsePersonalGraphId('ai'), null);
});

test('a student\'s own course lists and reads only their latest live capture of each lecture', async () => {
  const source = new CourseSource(new TestSource(), liveRuns([
    run(alice, '2', '2026-11-17T20:00:00', ['Old take.']),
    run(alice, '2', '2026-11-18T20:00:00', ['Kernel debugging needs a VM.', 'Format string bugs use %n.']),
    run(alice, '1', '2026-11-10T20:00:00', ['Replay text.'], 'replay'),
    run(bob, '3', '2026-11-18T20:00:00', ['Bob only.']),
  ], [{ userId: alice, lectureId: '2', title: 'Exploits week' }]));
  const id = personalGraphId(course, alice);
  assert.deepEqual(await source.list(id), [{ id: '2', title: 'Exploits week', available: true }]);
  const lecture = await source.load(id, '2');
  assert.equal(lecture.courseId, id);
  assert.equal(lecture.title, 'Exploits week');
  assert.equal(lecture.sources.length, 1);
  assert.equal(lecture.sources[0]!.text, 'Kernel debugging needs a VM.\n\nFormat string bugs use %n.', 'one paragraph per topic, newest capture');
  assert.equal((await source.load(id, '2')).contentHash, lecture.contentHash, 'stable while nothing changes');
  await assert.rejects(source.load(id, '1'), /No live transcript/, 'replays are not live captures');
  await assert.rejects(source.load(personalGraphId(course, bob), '2'), /No live transcript/, 'another student\'s capture is never read');
  assert.equal((await source.load('ai', '1')).courseId, 'ai', 'built-in courses still read their files');
});

test('an unnamed live lecture is named by its capture date, like the library', async () => {
  const source = new CourseSource(new TestSource(), liveRuns([run(alice, '4', '2026-11-17T20:00:00', ['Text.'])]));
  assert.equal((await source.list(personalGraphId(course, alice)))[0]!.title, 'Live Lecture - 11/17');
});

test('graph routes keep each student\'s graph of their own course apart', async t => {
  const fixtureTitle = 'Behavior cloning', text = 'Behavioral cloning learns a policy from expert demonstrations using supervised learning.';
  const runs = liveRuns([run(alice, '1', '2026-11-17T20:00:00', [text])], [{ userId: alice, lectureId: '1', title: fixtureTitle }]);
  const service = new GraphService(new MemoryRepository(), new CourseSource(new TestSource(), runs), new TestProvider());
  // Stand-in for the account check: the x-user header is the signed-in student.
  const access: GraphAccess = async (request, courseId) => {
    const user = request.headers['x-user'];
    if (typeof user !== 'string') throw new GraphError('Sign in first.', 401);
    return { graphId: graphIdFor(courseId, user), personal: graphIdFor(courseId, user) !== courseId };
  };
  const app = Fastify();
  app.setErrorHandler((error: GraphError, _request, reply) => reply.code(error.statusCode ?? 500).send({ error: error.message }));
  registerGraphRoutes(app, service, true, access);
  t.after(async () => { await service.close(); await app.close(); });

  assert.equal((await app.inject(`/api/courses/${course}/graph`)).statusCode, 401);
  const built = await app.inject({ method: 'POST', url: '/api/graph/lecture-completed', headers: { 'x-user': alice }, payload: { courseId: course, lectureId: '1', revision: 1 } });
  assert.equal(built.statusCode, 202);
  await service.idle();
  const mine = (await app.inject({ url: `/api/courses/${course}/graph`, headers: { 'x-user': alice } })).json();
  assert.equal(mine.personal, true);
  assert.deepEqual(mine.availableLectures, [{ id: '1', title: fixtureTitle, available: true }]);
  assert.ok(mine.nodes.length > 0, 'concepts from the live transcript');
  const ref = mine.nodes[0].references[0];
  const cited = await app.inject({ url: `/api/courses/${course}/lectures/1/sources/${ref.sourceId}?hash=${ref.sourceHash}`, headers: { 'x-user': alice } });
  assert.equal(cited.body, text, 'citations open the student\'s own transcript');
  const theirs = (await app.inject({ url: `/api/courses/${course}/graph`, headers: { 'x-user': bob } })).json();
  assert.deepEqual([theirs.nodes.length, theirs.jobs.length, theirs.availableLectures.length], [0, 0, 0], 'another student sees nothing');
  assert.equal((await app.inject({ url: `/api/courses/${course}/lectures/1/sources/${ref.sourceId}?hash=${ref.sourceHash}`, headers: { 'x-user': bob } })).statusCode, 404);
});

test('stopping a live capture hands the saved lecture to the graph hook, and a hook failure never fails the stop', async t => {
  const store = createMemoryStore(), service = createLectureService({ store });
  const decoder: SpeechDecoder = { status: () => ({ installed: true, ready: true, busy: false, model: 'test', device: 'test' }), warmup: async () => {}, close() {}, async transcribe() { return 'Kernel debugging needs a virtual machine.'; } };
  const finished: LectureKey[] = [];
  let fail = false;
  const app = Fastify();
  await app.register(microphoneRoutes, { service, decoder, onLiveFinished: async (_request, key) => { finished.push(key); if (fail) throw new Error('graph offline'); } });
  t.after(async () => { service.close(); await app.close(); });
  const headers = { 'x-recall-microphone': '1' };
  for (const attempt of [1, 2]) {
    fail = attempt === 2;
    const base = `/lectures/${course}/${attempt}`;
    const { runId } = (await app.inject({ method: 'POST', url: base + '/microphone', headers, payload: {} })).json();
    await app.inject({ method: 'POST', url: base + '/microphone/audio', headers, payload: { runId, seq: 1, time: 0, endTime: 12, audio: 'A'.repeat(64) } });
    const stop = await app.inject({ method: 'POST', url: base + '/microphone/finish', headers, payload: { runId } });
    assert.equal(stop.statusCode, 200);
    assert.equal(stop.json().state, 'completed');
  }
  assert.deepEqual(finished, [{ courseId: course, lectureId: '1' }, { courseId: course, lectureId: '2' }]);
});

test('the dataset reader serves every built-in course, not only AI Alignment', async () => {
  const source = new DatasetSource();
  const cs50 = await source.list('cs50');
  assert.ok(cs50.length > 0 && cs50.some(item => item.available));
  assert.ok((await source.load('cs50', cs50.find(item => item.available)!.id)).sources.length > 0);
  await assert.rejects(source.list(course), /No dataset source/);
});
