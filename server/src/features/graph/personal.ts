import type { Lecture } from '../../../../shared/contracts/graph.ts';
import { digest, isDatasetCourse, type LectureSource } from '../../data/dataset.ts';

/**
 * Courses a student creates have no shared materials: their knowledge graph is built from that
 * student's own live lectures, so it is personal. Its graph ID joins the course and the student,
 * which keeps every student's graph, jobs, and citations apart in the shared graph collections.
 */
const PERSONAL = /^(.+)_u_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const personalGraphId = (courseId: string, userId: string) => `${courseId}_u_${userId}`;
export function parsePersonalGraphId(id: string): { courseId: string; userId: string } | null {
  const match = PERSONAL.exec(id);
  return match ? { courseId: match[1]!, userId: match[2]! } : null;
}

/** The graph ID a course reads and writes: the course itself, or the student's personal graph. */
export const graphIdFor = (courseId: string, userId: string) => isDatasetCourse(courseId) ? courseId : personalGraphId(courseId, userId);

type SavedLive = { runId: string; lectureId: string; kind: string; updatedAt: Date; chunks?: { text: string }[]; snapshot?: { moments: { quote: string }[] } };
/** The parts of the platform repository this source reads. */
export type LiveRuns = {
  runs(userId: string, courseId: string): Promise<Omit<SavedLive, 'chunks' | 'snapshot'>[]>;
  latestRun(userId: string, courseId: string, lectureId: string, kind: 'live'): Promise<SavedLive | null>;
  lectureTitles(userId: string, courseId: string): Promise<{ lectureId: string; title: string }[]>;
};

const pad = (value: number) => String(value).padStart(2, '0');
/** Same default name the library gives an unlisted live lecture. */
const liveTitle = (date: Date) => `Live Lecture - ${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;

export class CourseSource implements LectureSource {
  constructor(private datasets: LectureSource, private live: LiveRuns) {}

  private async title(userId: string, courseId: string, lectureId: string, updatedAt: Date) {
    const named = (await this.live.lectureTitles(userId, courseId)).find(item => item.lectureId === lectureId)?.title;
    return named || liveTitle(new Date(updatedAt));
  }

  async list(id: string) {
    const personal = parsePersonalGraphId(id);
    if (!personal) return this.datasets.list(id);
    const runs = (await this.live.runs(personal.userId, personal.courseId)).filter(run => run.kind === 'live');
    const latest = new Map<string, Date>();
    // Runs arrive newest first: the first one per lecture is its latest capture.
    for (const run of runs) if (!latest.has(run.lectureId)) latest.set(run.lectureId, run.updatedAt);
    const titles = new Map((await this.live.lectureTitles(personal.userId, personal.courseId)).map(item => [item.lectureId, item.title]));
    return [...latest].sort(([a], [b]) => Number(a) - Number(b))
      .map(([lectureId, updatedAt]) => ({ id: lectureId, title: titles.get(lectureId) || liveTitle(new Date(updatedAt)), available: true }));
  }

  async load(id: string, lectureId: string): Promise<Lecture> {
    const personal = parsePersonalGraphId(id);
    if (!personal) return this.datasets.load(id, lectureId);
    const run = await this.live.latestRun(personal.userId, personal.courseId, lectureId, 'live');
    // One paragraph per topic keeps the lecture's structure; the words are exactly the transcript.
    const paragraphs = run?.snapshot?.moments.length ? run.snapshot.moments.map(moment => moment.quote) : (run?.chunks ?? []).map(chunk => chunk.text);
    const text = paragraphs.map(paragraph => paragraph.trim()).filter(Boolean).join('\n\n');
    if (!run || !text) throw new Error('No live transcript is saved for this lecture yet. Capture it live first.');
    const title = await this.title(personal.userId, personal.courseId, lectureId, run.updatedAt);
    const source = { id: digest(`live/${run.runId}`).slice(0, 24), title: `${title} · live transcript`, text, path: `live/${lectureId}`, hash: digest(text) };
    return { courseId: id, id: lectureId, title, sources: [source],
      contentHash: digest(JSON.stringify({ title, sources: [{ id: source.id, hash: source.hash }] })) };
  }
}
