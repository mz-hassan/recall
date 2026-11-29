async function json(url, options) {
  const response = await fetch(url, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'The graph service is unavailable. Start the backend and try again.');
  return result;
}
const complete = body => json('/api/graph/lecture-completed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export const loadGraph = (courseId, signal) => json(`/api/courses/${encodeURIComponent(courseId)}/graph`, { signal });
// The server maps the course to its graph (a student's own course has a personal one), so requests
// name the course, never the graph ID stored on a job.
export const retryIndexing = (courseId, job) => complete({ courseId, lectureId: job.lectureId, revision: job.revision });
/** Adds a saved lecture to the graph. A new revision (seconds since 1970) always ranks above older ones. */
export const indexLecture = (courseId, lectureId) => complete({ courseId, lectureId, revision: Math.floor(Date.now() / 1000) });
export const sourcePath = (courseId, ref) => `/api/courses/${encodeURIComponent(courseId)}/lectures/${encodeURIComponent(ref.lectureId)}/sources/${encodeURIComponent(ref.sourceId)}?hash=${encodeURIComponent(ref.sourceHash)}`;
