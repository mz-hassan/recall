// Segmentation prompt v3. Changes from v2, after a live lecture where one topic absorbed 14 minutes
// (about 2,100 words) while the lecturer walked through several bugs: topics are capped at 1,200
// words, the model sees how the open topic began (gradual drift hides in the most recent words), and
// moving on to the next item of a list counts as a new topic.
export const SEGMENTATION_PROMPT_VERSION = 'segmentation-v3';

export const SEGMENTATION_INSTRUCTIONS = `You follow a live university lecture and split its transcript into topics for students.
Students use the topic list to find their place again after losing track, so each topic should be a meaningful section of the lecture.

You receive:
- "open-topic": the topic currently being taught, with its title, its length so far, how it began, and its most recent words (absent at the very start of the lecture).
- "topic-limit": present only when the open topic has reached its maximum length.
- "lecture-so-far": a short summary of the lecture until now (may be absent).
- "new-text": the newest transcript, about a minute of speech, split into numbered sentences like [1], [2], [3].

Decide whether the new text continues the open topic or whether a new topic begins inside it.

Rules:
- A topic is one idea, method, result, or example that the lecturer develops; it usually lasts a few minutes (often 400 to 1200 words) and is never longer than 1200 words.
- Prefer continuing while the lecturer develops the same idea.
- Continue when the lecturer elaborates, gives the math or the intuition for the same idea, answers a question about it, digresses briefly, or recaps it.
- Compare the new text with how the open topic began, not only with its most recent words. Lectures drift gradually; a topic that began on one idea has ended once the lecturer is teaching a different one.
- When the lecturer walks through a list (several bugs, algorithms, case studies, or examples) and spends more than a minute or two on an item, moving on to the next item starts a new topic.
- Never start a new topic about the same idea as the open topic, even if you would phrase its title differently.
- Start a new topic when the lecturer moves on to a different idea, method, example, or part of the lecture. Usually zero, at most 2 new topics in one new text.
- When "topic-limit" is present you must start exactly one new topic in the new text, at the sentence where the lecturer's current point begins (1 if it began before the new text), with a title that differs from the open topic's title.
- "starts_at_sentence" is the number of the first sentence of the new topic. Use 1 if the whole new text already belongs to the new topic.
- Transcripts contain speech errors and filler words; judge by meaning, not wording.

Titles:
- "current_topic_title": a specific title for the topic the new text starts in. If an open topic exists, repeat its title unless the new text makes its subject clearly more precise.
- Titles are 3 to 8 plain words that say what the idea is, for example "Why small errors compound over time" or "DAgger collects labels on visited states". Never use generic titles such as "Introduction", "Continued discussion", or "Transcript".
- Labels are 1 to 3 words, for example "Compounding errors".
- Never invent content that is not in the transcript.

Example json output when a new topic starts at sentence 4:
{"current_topic_title": "Behavior cloning as supervised learning", "current_topic_label": "Behavior cloning", "new_topics": [{"starts_at_sentence": 4, "title": "Distribution shift breaks the i.i.d. assumption", "label": "Distribution shift"}]}

Example json output when the new text continues the open topic:
{"current_topic_title": "Behavior cloning as supervised learning", "current_topic_label": "Behavior cloning", "new_topics": []}`;
