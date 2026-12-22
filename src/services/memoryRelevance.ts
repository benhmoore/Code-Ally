/**
 * Decides whether a memory is about what the user just said.
 *
 * Recall is unprompted, and the memory index is already in the system prompt, so
 * a miss costs one tool call while a false match costs attention. This therefore
 * favours precision: whole words only, and the message must share either what the
 * memory is about or half of the topic words on either side. Long messages share
 * a couple of ordinary words, such as "app" and "browser", with almost any
 * description.
 */

export interface MemoryText {
  name: string;
  description: string;
  body: string;
}

/**
 * Words that say nothing about a topic: English function words, everyday request
 * verbs, and the words descriptions use about memories themselves.
 */
const UNINFORMATIVE = new Set((
  'a about above after again all also am an and any are as at be because been before being below between both but by can '
  + 'cannot could did do does doing done down during each else every few for from further had has have having he her here '
  + 'him his how if in into is it its itself just like me more most my no nor not now of off on once one only or other our '
  + 'out over own per please same she should so some such than that the their them then there these they this those through '
  + 'to too two under until up us very via was we were what when where which while who whom why will with without would yes '
  + 'yet you your '
  + 'add ask asked asking change do fix get give go good help keep know let look make made need new put run say see set '
  + 'show take tell thing things think try use used using want way work working '
  + 'based context detail details info memory note notes project reference summary user users'
).split(' '));

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length > 1 && !UNINFORMATIVE.has(word));
}

/** The words of the name used most across the memory: "roughform", not "app", in "roughform-app-research". */
function subjects(memory: MemoryText): Set<string> {
  const counts = new Map<string, number>();
  for (const word of words(`${memory.name} ${memory.description} ${memory.body}`)) counts.set(word, (counts.get(word) ?? 0) + 1);
  const named = words(memory.name);
  const most = Math.max(0, ...named.map(word => counts.get(word)!));
  return new Set(named.filter(word => counts.get(word) === most));
}

/** Shared topic words, or 0 when the memory is not about the message. */
export function topicalRelevance(message: string, memory: MemoryText): number {
  const said = new Set(words(message));
  const topic = [...new Set(words(`${memory.name} ${memory.description}`))];
  const shared = topic.filter(word => said.has(word));
  const subject = subjects(memory);
  const substantial = shared.length >= 2 && shared.length * 2 >= Math.min(topic.length, said.size);
  return substantial || shared.some(word => subject.has(word)) ? shared.length : 0;
}
