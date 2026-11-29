import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import type { Config } from './config.ts';
import { datasetRoutes } from './data/routes.ts';
import type { ModelProvider } from './llm/index.ts';
import {
  createLectureService, createMemoryStore, createModelEnricher, createModelSegmenter, LIVE_DECISION_WORDS, lectureFeature, registerLectureFixtures,
  type LectureStore,
} from './features/lecture/index.ts';
import type { LectureService } from './features/lecture/service.ts';
import { readingsFeature, registerReadingsFixtures } from './features/readings/index.ts';
import { registerGraphRoutes, resolveGraphService, type GraphAccess, type GraphServiceSource } from './features/graph/routes.ts';
import { personalGraphId } from './features/graph/personal.ts';
import { isDatasetCourse } from './data/dataset.ts';
import type { LectureKey } from '../../shared/contracts/lecture.ts';
import { GraphError, type GraphService } from './features/graph/service.ts';
import type { PlatformRepository } from './platform/repository.ts';
import { createUserLectureRuntimes } from './platform/lectureRuntime.ts';
import { platformRoutes } from './platform/routes.ts';
import { AccountError, requireCourse } from './platform/auth.ts';

function baseApp(logger: boolean) {
  const app = Fastify({ logger, forceCloseConnections: true, bodyLimit: 16384 });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: 'Invalid request.', details: error.issues });
    if (error instanceof GraphError) return reply.code(error.statusCode).send({ error: error.message });
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    request.log.error(error);
    return reply.code(500).send({ error: 'API unavailable. Check the server terminal and retry.' });
  });
  return app;
}

/** Focused graph app retained for its isolated API/browser tests. Production uses buildApp. */
export function createApp(service: GraphService, providerConfigured = true) {
  const app = baseApp(true);
  app.get('/api/health', async () => ({ ok: true }));
  registerGraphRoutes(app, service, providerConfigured);
  return app;
}

export type AppDependencies = {
  config: Config;
  provider: ModelProvider;
  logger?: boolean;
  lectureStore?: LectureStore;
  lectureService?: LectureService;
  speechDecoder?: import('./features/lecture/microphone/worker.ts').SpeechDecoder;
  repository?:PlatformRepository;
  graphService?: GraphServiceSource;
  graphProviderConfigured?: boolean;
};

/** One shared API; a missing graph database must not disable the live lecture service. */
export async function buildApp({
  config, provider, logger = false, lectureStore, lectureService, speechDecoder,repository,
  graphService = () => undefined, graphProviderConfigured = config.llm.provider !== 'fixture',
}: AppDependencies): Promise<FastifyInstance> {
  const app = baseApp(logger);
  registerLectureFixtures(provider);
  registerReadingsFixtures(provider);
  const store = lectureStore ?? createMemoryStore();
  const service = lectureService ?? createLectureService({
    store,
    createSegmenter: () => createModelSegmenter({ provider, onCall: call => app.log.info({ segmentation: call }, 'segmentation') }),
    createMicrophoneSegmenter: () => createModelSegmenter({ provider, minWords: LIVE_DECISION_WORDS, onCall: call => app.log.info({ segmentation: call }, 'segmentation') }),
    createEnricher: () => createModelEnricher({ provider, includeOpen: true, onCall: call => app.log.info({ enrichment: call }, 'enrichment') }),
    onError: error => app.log.error(error),
  });
  app.addHook('onClose', async () => service.close());
  // Skipped calls (text gathered for the next decision) would log every 12 seconds; decisions are enough.
  const runtimes=repository?createUserLectureRuntimes(repository,provider,error=>app.log.error(error),
    call=>{ if(call.outcome!=='skipped')app.log.info({ segmentation: call }, 'segmentation'); }):undefined;
  if(runtimes)app.addHook('onClose',async()=>runtimes.close());
  // Built-in courses share one graph (CV only for enrolled students, like its files). A student's
  // own course has a personal graph, built from their live lectures and visible only to them.
  const graphAccess: GraphAccess | undefined = repository ? async (request, courseId) => {
    if (isDatasetCourse(courseId)) {
      if (courseId === 'cv') await requireCourse(request, repository, 'cv');
      return { graphId: courseId, personal: false };
    }
    const user = await requireCourse(request, repository, courseId);
    return { graphId: personalGraphId(courseId, user.id), personal: true };
  } : undefined;
  // Stopping a live capture adds that lecture to the student's graph of their own course. Built-in
  // courses are indexed from their files instead, and the fixture provider cannot build graphs.
  const onLiveFinished = graphAccess && graphProviderConfigured ? async (request: FastifyRequest, key: LectureKey) => {
    const graph = resolveGraphService(graphService);
    if (isDatasetCourse(key.courseId) || !graph) return;
    const { graphId } = await graphAccess(request, key.courseId);
    await graph.complete({ courseId: graphId, lectureId: key.lectureId, revision: Math.floor(Date.now() / 1000) });
  } : undefined;
  await app.register(async api => {
    if (repository) api.addHook('preHandler', async request => {
      if (request.routeOptions.url === '/api/datasets/:courseId/*' && (request.params as {courseId:string}).courseId === 'cv') {
        await requireCourse(request, repository, 'cv');
      }
    });
    if (repository) api.addHook('preHandler', async request => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method) || !request.headers.origin) return;
      let sameOrigin = false;
      try { sameOrigin = new URL(request.headers.origin).host === request.headers.host; } catch {}
      if (!sameOrigin) throw new AccountError(403, 'Open this action in Recall.');
    });
    api.get('/health', async () => ({ ok: true, provider: provider.name, model: provider.model,accounts:repository?'database':'fixture' }));
    if(repository&&runtimes)await api.register(platformRoutes,{repository,runtimes,store,service,provider});
    await api.register(datasetRoutes);
    await api.register(lectureFeature, { service, store, provider, decoder: speechDecoder,repository,resolve:runtimes?(request=>runtimes.resolve(request)):undefined, onLiveFinished });
    await api.register(readingsFeature, { provider });
  }, { prefix: '/api' });
  registerGraphRoutes(app, graphService, graphProviderConfigured, graphAccess);
  return app;
}
