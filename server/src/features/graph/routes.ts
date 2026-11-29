import type { FastifyInstance, FastifyRequest } from 'fastify';
import { completionSchema } from '../../../../shared/contracts/graph.ts';
import { z } from 'zod';
import { GraphError, type GraphService } from './service.ts';

const courseParams = z.object({ courseId: completionSchema.shape.courseId });
const sourceParams = courseParams.extend({ lectureId: completionSchema.shape.lectureId, sourceId: z.string().regex(/^[a-f0-9]{24}$/) });
export type GraphServiceSource = GraphService | (() => GraphService | undefined);
/**
 * Maps a course in a request to the graph it reads and writes, after checking access: the course
 * itself for built-in courses, the signed-in student's own graph for theirs. Without accounts
 * (fixture mode) every course is its own graph.
 */
export type GraphAccess = (request: FastifyRequest, courseId: string) => Promise<{ graphId: string; personal: boolean }>;
const openAccess: GraphAccess = async (_request, courseId) => ({ graphId: courseId, personal: false });

export function resolveGraphService(source: GraphServiceSource) {
  return typeof source === 'function' ? source() : source;
}

export function registerGraphRoutes(app: FastifyInstance, source: GraphServiceSource, providerConfigured: boolean, access: GraphAccess = openAccess) {
  function requireService() {
    const service = resolveGraphService(source);
    if (!service) throw new GraphError('The knowledge graph is unavailable. The API reconnects automatically when MongoDB is available. Live lecture remains available.', 503);
    return service;
  }
  app.post('/api/graph/lecture-completed', async (request, reply) => {
    const service = requireService();
    const event = completionSchema.parse(request.body);
    const { graphId } = await access(request, event.courseId);
    const job = await service.complete({ ...event, courseId: graphId });
    return reply.code(job.state === 'completed' ? 200 : 202).send({ job });
  });
  app.get('/api/courses/:courseId/graph', async request => {
    const service = requireService();
    const { courseId } = courseParams.parse(request.params);
    const { graphId, personal } = await access(request, courseId);
    let available;
    try { available = await service.source.list(graphId); }
    catch (error) { throw new GraphError(error instanceof Error ? error.message : 'Course source unavailable.', 404); }
    const [graph, jobs] = await Promise.all([service.repository.graph(graphId), service.repository.jobs(graphId)]);
    return { ...graph, jobs, availableLectures: available, providerConfigured, personal };
  });
  app.get('/api/courses/:courseId/lectures/:lectureId/sources/:sourceId', async (request, reply) => {
    const service = requireService();
    const { courseId, lectureId, sourceId } = sourceParams.parse(request.params);
    const { hash } = z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.query);
    const { graphId } = await access(request, courseId);
    let lecture;
    try { lecture = await service.source.load(graphId, lectureId); }
    catch (error) { throw new GraphError(error instanceof Error ? error.message : 'Lecture source unavailable.', 404); }
    const source = lecture.sources.find(item => item.id === sourceId);
    if (!source) throw new GraphError('Source no longer exists in the dataset.', 404);
    if (source.hash !== hash) throw new GraphError('Source has changed since this citation was indexed. Complete a new revision to refresh citations.');
    return reply.header('Content-Type', 'text/plain; charset=utf-8').header('X-Content-Type-Options', 'nosniff').send(source.text);
  });
}
