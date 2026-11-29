import type { LectureKey, TranscriptChunk } from '../../../../../shared/contracts/lecture.ts';
import { ProviderError, type Evidence, type ModelProvider } from '../../../llm/index.ts';
import type { MomentDraft } from '../store/types.ts';
import { formatLectureTime } from './passthrough.ts';
import { SEGMENTATION_INSTRUCTIONS, SEGMENTATION_PROMPT_VERSION } from './prompts/v3.ts';
import { SEGMENTATION_TASK, SegmentationDecision } from './schema.ts';
import { countWords, lastWords, splitSentences, type Sentence } from './sentences.ts';
import type { Segmenter, SegmenterContext } from './types.ts';

/** One model call's metadata, for logs and evaluations. Never contains transcript text. */
export type SegmentationCall = {
  task: string;
  promptVersion: string;
  chunkSeq: number;
  outcome: 'ok' | 'skipped' | 'fallback';
  provider?: string;
  model?: string;
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  newTopics?: number;
  /** True when the open topic reached its maximum length and had to end in this text. */
  limit?: boolean;
  error?: string;
};

export type ModelSegmenterOptions = {
  provider: ModelProvider;
  /**
   * New words gathered before the model decides. Until then they extend the open topic at once (so
   * the text stays live), and the decision then covers all of them: short live chunks are judged
   * together instead of a few sentences at a time.
   */
  minWords?: number;
  /** How many recent words of the open topic to send as context. */
  contextWords?: number;
  /** How many of the open topic's first words to send, so gradual drift away from it is visible. */
  openingWords?: number;
  /** A title may still be refined while its topic is shorter than this many words. */
  refineTitleBelowWords?: number;
  /** A topic that would grow past this many words ends inside the new text. */
  maxTopicWords?: number;
  /** A topic must reach this many words before a new one may start after it. */
  minTopicWords?: number;
  maxNewTopicsPerChunk?: number;
  onCall?: (call: SegmentationCall) => void;
};

/** A sentence with the chunk it came from and how many of that chunk's words precede it. */
type Located = Sentence & { piece: number; offset: number };
type Piece = { chunk: TranscriptChunk; sentences: Sentence[]; words: number };
/** `continues` = these sentences belong to the topic that was open before the gathered text. */
type Segment = { sentences: Located[]; title: string; label: string; continues: boolean };

const FALLBACK_TITLE = 'Lecture in progress';
/**
 * Words of live speech gathered per topic decision: about a minute at a typical lecture pace, the
 * amount the prompt describes. Microphone chunks are 12 seconds (~28 words), too little to judge alone.
 */
export const LIVE_DECISION_WORDS = 120;
const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const same = (a: { title: string; label: string }, b: { title: string; label: string }) =>
  normalize(a.title) === normalize(b.title) || normalize(a.label) === normalize(b.label);
/** "Bug hunting" → "Bug hunting (part 2)" → "Bug hunting (part 3)". */
const nextPart = (title: string) => {
  const match = /^(.*) \(part (\d+)\)$/.exec(title);
  return match ? `${match[1]} (part ${Number(match[2]) + 1})` : `${title} (part 2)`;
};

/**
 * Model-backed segmentation. For each decision it asks: does the new text continue the open topic,
 * or does a new topic start (and where)? A failed or invalid answer keeps the raw transcript by
 * extending the open topic, so the timeline never breaks. Text gathered while waiting for a decision
 * is shown in the open topic and moves to a new topic if the decision places a boundary inside it.
 */
export function createModelSegmenter({
  provider, minWords = 50, contextWords = 200, openingWords = 60, refineTitleBelowWords = 300, maxTopicWords = 1200,
  minTopicWords = 150, maxNewTopicsPerChunk = 3, onCall = () => {},
}: ModelSegmenterOptions): Segmenter {
  let open: MomentDraft | null = null;
  // The open topic as it was before the gathered text, and the gathered text itself.
  let anchor: MomentDraft | null = null;
  let pending: Piece[] = [];
  let count = 0;
  // Topics opened by a fallback get a placeholder title the model may replace at any length.
  const provisional = new Set<string>();

  function newMoment(key: LectureKey, chunk: TranscriptChunk, text: string, fraction: number, title: string, label: string): MomentDraft {
    count += 1;
    const time = chunk.time + Math.max(0, chunk.endTime - chunk.time) * fraction;
    const formatted = formatLectureTime(time);
    return {
      id: `${key.courseId}/${key.lectureId}/moment/${count}`,
      time, label: formatted, title, short: label, type: 'TOPIC',
      summary: '', quote: text,
      quoteTime: chunk.timeSource === 'transcript' ? formatted + ' in the recording' : 'Simulation time',
      intuition: '', slides: [], equations: [], artifacts: [], graph: null,
      status: 'open', enrichment: 'none', timeSource: chunk.timeSource,
      chunkSeqs: [chunk.seq], sources: [chunk.span],
    };
  }

  function extend(moment: MomentDraft, chunk: TranscriptChunk, text: string, title?: string, label?: string): MomentDraft {
    const refine = title !== undefined && (provisional.has(moment.id) || countWords(moment.quote) < refineTitleBelowWords);
    if (refine && title !== FALLBACK_TITLE) provisional.delete(moment.id);
    return {
      ...moment,
      quote: moment.quote ? moment.quote + ' ' + text : text,
      ...(refine && { title, short: label ?? moment.short }),
      chunkSeqs: moment.chunkSeqs.at(-1) === chunk.seq ? moment.chunkSeqs : [...moment.chunkSeqs, chunk.seq],
      sources: moment.chunkSeqs.at(-1) === chunk.seq ? moment.sources : [...moment.sources, chunk.span],
    };
  }

  /** The first sentence that would take the open topic past the limit (1 if it is already there). */
  function limitSentence(topic: MomentDraft, sentences: Located[]): number | null {
    let words = countWords(topic.quote);
    for (const [index, sentence] of sentences.entries()) {
      if (words + sentence.words > maxTopicWords) return index + 1;
      words += sentence.words;
    }
    return null;
  }

  /** Turns the model's decision into ordered segments over the gathered sentences. */
  function toSegments(decision: SegmentationDecision, sentences: Located[], openTopic: MomentDraft | null, limit: number | null): Segment[] {
    const hasOpen = openTopic !== null;
    const starts = decision.new_topics
      .filter(topic => topic.starts_at_sentence <= sentences.length)
      .sort((a, b) => a.starts_at_sentence - b.starts_at_sentence)
      .filter((topic, index, all) => index === 0 || topic.starts_at_sentence !== all[index - 1]!.starts_at_sentence)
      .slice(0, maxNewTopicsPerChunk);
    const boundaries = [
      { start: 1, title: decision.current_topic_title, label: decision.current_topic_label, continues: hasOpen },
      ...starts.map(topic => ({ start: topic.starts_at_sentence, title: topic.title, label: topic.label, continues: false })),
    ];
    // A "new" topic named like the one before it is the same topic: merge it instead of splitting.
    for (let index = boundaries.length - 1; index >= 1; index -= 1) {
      const previous = index === 1 && openTopic ? [boundaries[0]!, { title: openTopic.title, label: openTopic.short }] : [boundaries[index - 1]!];
      if (previous.some(item => same(boundaries[index]!, item))) boundaries.splice(index, 1);
    }
    // A topic shorter than the minimum is not a section a student can find their place in: a
    // boundary that would close one is dropped, and its sentences stay with the topic before it.
    const wordsBefore = (start: number) => sentences.slice(0, start - 1).reduce((sum, sentence) => sum + sentence.words, 0);
    let previousStart = openTopic ? -countWords(openTopic.quote) : 0;
    for (let index = 1; index < boundaries.length;) {
      const at = wordsBefore(boundaries[index]!.start);
      if (at - previousStart < minTopicWords) boundaries.splice(index, 1);
      else { previousStart = at; index += 1; }
    }
    // A topic at its limit ends here even if the model kept it going: at the sentence that crosses
    // the limit, under a new title (or the open title marked as its next part).
    if (openTopic && limit !== null && boundaries.length === 1) {
      const differs = !same(boundaries[0]!, { title: openTopic.title, label: openTopic.short });
      boundaries.push({ start: limit, title: differs ? boundaries[0]!.title : nextPart(openTopic.title),
        label: differs ? boundaries[0]!.label : openTopic.short, continues: false });
      boundaries[0] = { ...boundaries[0]!, title: openTopic.title, label: openTopic.short };
    }
    // A new topic at sentence 1 means nothing continues the current one. Without an open topic,
    // the first segment is the lecture's first topic either way.
    if (boundaries[1]?.start === 1) boundaries.shift();
    if (!hasOpen && boundaries[0]!.start !== 1) boundaries[0]!.start = 1;

    return boundaries.map((boundary, index) => {
      const end = (boundaries[index + 1]?.start ?? sentences.length + 1) - 1;
      return { sentences: sentences.slice(boundary.start - 1, end), title: boundary.title, label: boundary.label, continues: boundary.continues };
    }).filter(segment => segment.sentences.length > 0);
  }

  function evidenceFor(context: SegmenterContext, topic: MomentDraft | null, sentences: Located[], limit: number | null): Evidence[] {
    const evidence: Evidence[] = [];
    const summary = context.store.getRunningSummary(context.key);
    if (summary) evidence.push({ id: 'lecture-so-far', kind: 'text', text: summary });
    if (topic) {
      const length = countWords(topic.quote);
      const opening = length > contextWords ? `\nHow it began: ${topic.quote.match(/\S+/g)!.slice(0, openingWords).join(' ')}` : '';
      evidence.push({
        id: 'open-topic', kind: 'text',
        text: `Title: ${topic.title}\nLabel: ${topic.short}\nLength so far: ${length} words${opening}\nMost recent words: ${lastWords(topic.quote, contextWords)}`,
      });
      if (limit !== null) evidence.push({
        id: 'topic-limit', kind: 'text',
        text: `The open topic reaches the ${maxTopicWords}-word limit at sentence [${limit}] of the new text. Start a new topic in the new text, no later than sentence [${limit}] if you can.`,
      });
    }
    evidence.push({ id: 'new-text', kind: 'text', text: sentences.map((sentence, index) => `[${index + 1}] ${sentence.text}`).join('\n') });
    return evidence;
  }

  return {
    async onChunk(chunk, context) {
      const { key, store, signal } = context;
      const sentences = splitSentences(chunk.text);
      if (!sentences.length) return;
      const words = sentences.reduce((sum, sentence) => sum + sentence.words, 0);

      if (open && pending.reduce((sum, piece) => sum + piece.words, 0) + words < minWords) {
        anchor ??= open;
        pending.push({ chunk, sentences, words });
        open = extend(open, chunk, chunk.text);
        store.saveMoment(key, open);
        onCall({ task: SEGMENTATION_TASK, promptVersion: SEGMENTATION_PROMPT_VERSION, chunkSeq: chunk.seq, outcome: 'skipped' });
        return;
      }

      // Decide over everything gathered since the last decision, against the topic as it was then.
      const pieces = [...pending, { chunk, sentences, words }];
      const topic = anchor ?? open;
      pending = [];
      anchor = null;
      const located: Located[] = pieces.flatMap((piece, index) => {
        let offset = 0;
        return piece.sentences.map(sentence => { const item = { ...sentence, piece: index, offset }; offset += sentence.words; return item; });
      });
      const limit = topic ? limitSentence(topic, located) : null;

      let decision: SegmentationDecision;
      try {
        const result = await provider.generateStructured({
          task: SEGMENTATION_TASK,
          instructions: SEGMENTATION_INSTRUCTIONS,
          evidence: evidenceFor(context, topic, located, limit),
          schema: SegmentationDecision,
          signal,
          options: { reasoning: 'off', temperature: 0.2, maxOutputTokens: 400 },
        });
        decision = result.data;
        onCall({
          task: SEGMENTATION_TASK, promptVersion: SEGMENTATION_PROMPT_VERSION, chunkSeq: chunk.seq, outcome: 'ok',
          provider: result.provider, model: result.model, latencyMs: Math.round(result.latencyMs),
          inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, newTopics: result.data.new_topics.length,
          ...(limit !== null && { limit: true }),
        });
      } catch (error) {
        if (signal.aborted) return;
        onCall({
          task: SEGMENTATION_TASK, promptVersion: SEGMENTATION_PROMPT_VERSION, chunkSeq: chunk.seq, outcome: 'fallback',
          error: error instanceof ProviderError ? `${error.code}: ${error.message}` : String(error),
          ...(limit !== null && { limit: true }),
        });
        // Keep the words visible: extend the open topic, or start a plainly titled one.
        decision = { current_topic_title: topic?.title ?? FALLBACK_TITLE, current_topic_label: topic?.short ?? 'In progress', new_topics: [] };
      }
      if (signal.aborted) return;

      // Rebuild from the topic as it was before the gathered text; the saved draft replaces the one
      // that showed the gathered text in the meantime.
      open = topic;
      for (const segment of toSegments(decision, located, topic, limit)) {
        if (segment.continues && open) {
          const [first, ...rest] = groupByPiece(segment.sentences);
          open = extend(open, pieces[first![0]]!.chunk, first![1], segment.title, segment.label);
          for (const [piece, text] of rest) open = extend(open, pieces[piece]!.chunk, text);
          store.saveMoment(key, open);
          continue;
        }
        if (open) store.saveMoment(key, { ...open, status: 'closed' });
        const [[firstPiece, firstText], ...rest] = groupByPiece(segment.sentences) as [[number, string], ...Array<[number, string]>];
        const start = pieces[firstPiece]!;
        // Placed in time by the word position of its first sentence within that sentence's chunk.
        open = newMoment(key, start.chunk, firstText, start.words ? segment.sentences[0]!.offset / start.words : 0, segment.title, segment.label);
        for (const [piece, text] of rest) open = extend(open, pieces[piece]!.chunk, text);
        if (open.title === FALLBACK_TITLE) provisional.add(open.id);
        store.saveMoment(key, open);
      }
    },
    finish({ key, store }) {
      if (open) store.saveMoment(key, { ...open, status: 'closed' });
      open = null;
      anchor = null;
      pending = [];
    },
  };
}

/** Consecutive sentences grouped by the chunk they came from: [piece index, joined text]. */
function groupByPiece(sentences: Located[]): Array<[number, string]> {
  const groups: Array<[number, string[]]> = [];
  for (const sentence of sentences) {
    const last = groups.at(-1);
    if (last && last[0] === sentence.piece) last[1].push(sentence.text);
    else groups.push([sentence.piece, [sentence.text]]);
  }
  return groups.map(([piece, texts]) => [piece, texts.join(' ')]);
}
