/*
 * Quiz Answer Assistant – what the models can do (shared by the background worker and the popup).
 * The API's model list doesn't say which reasoning levels a model takes, so the levels from OpenAI's model pages
 * are kept here. Anything the API reports differently is learned at run time (storage key "effortInfo").
 */
'use strict';

globalThis.AQXModels = (() => {
  const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const range = (from, to) => EFFORTS.slice(EFFORTS.indexOf(from), EFFORTS.indexOf(to) + 1);
  const without = (list, x) => list.filter((e) => e !== x);

  // First match wins: [name, levels, default]. [] = the model has no reasoning setting.
  // The default is the level used when none is sent: "medium" per the API reference unless the model page says otherwise.
  const RULES = [
    [/chat-latest$|^chatgpt-|^gpt-[34]|^o1-(mini|preview)|-search-/, []],
    [/^(o\d|codex-mini|gpt-oss)/, range('low', 'high'), 'medium'],
    [/^gpt-5-pro/, ['high'], 'high'],
    [/^gpt-5-codex|^gpt-5\.1-codex(-mini)?$/, range('low', 'high'), 'medium'],
    [/^gpt-5(-mini|-nano)?$/, range('minimal', 'high'), 'medium'],
    [/^gpt-5\.\d+-codex/, range('low', 'xhigh'), 'medium'],
    [/^gpt-5\.1$/, without(range('none', 'high'), 'minimal'), 'none'],
    [/^gpt-5\.5-pro/, range('medium', 'xhigh'), 'high'],
    [/^gpt-5\.[2-4]-pro/, range('medium', 'xhigh'), 'medium'],
    [/^gpt-5\.5$/, without(range('none', 'xhigh'), 'minimal'), 'medium'],
    [/^gpt-5\.[2-4](-mini|-nano)?$/, without(range('none', 'xhigh'), 'minimal'), 'none'],
    [/^gpt-5\.6-(sol|terra|luna)|^gpt-6-(sol|luna)|^gpt-6\.1-terra/, without(range('none', 'max'), 'minimal'), 'medium'],
    [/^gpt-6-astra|^gpt-6\.1-sol|^gpt-6\.[23]-/, range('low', 'max'), 'medium'],
  ];
  const UNKNOWN = range('low', 'high'); // what practically every reasoning model accepts

  const SNAPSHOT = /-(\d{4}-\d{2}-\d{2}|\d{4})$/;
  /** "ft:gpt-4.1-2025-04-14:org::id" / "gpt-5-2025-08-07" -> the plain model name. */
  const baseName = (id) => String(id || '').replace(/^ft:([^:]+).*$/, '$1').replace(SNAPSHOT, '');

  const infoKey = (baseUrl, model) => `${String(baseUrl || '').trim().replace(/\/+$/, '')}|${model}`;

  const ruleFor = (model) => RULES.find(([re]) => re.test(baseName(model)));

  /** Reasoning levels of a model; `info` is the learned part from storage. */
  function effortsFor(model, baseUrl, info) {
    const learned = info && info[infoKey(baseUrl, model)];
    if (learned) return learned;
    const rule = ruleFor(model);
    return rule ? rule[1] : UNKNOWN;
  }

  /** The level a model uses when none is sent, '' = not known; `defaults` are the ones the API reported. */
  function defaultEffort(model, baseUrl, defaults) {
    const rule = ruleFor(model);
    return (defaults && defaults[infoKey(baseUrl, model)]) || (rule && rule[2]) || '';
  }

  /** `wanted` if the model has it, else the closest level it has (the cheaper one on a tie), '' = don't send. */
  function closestEffort(wanted, levels) {
    if (!wanted || !levels.length) return '';
    const at = EFFORTS.indexOf(wanted);
    const dist = (e) => Math.abs(EFFORTS.indexOf(e) - at);
    return EFFORTS.filter((e) => levels.includes(e)).reduce((a, b) => (dist(b) < dist(a) ? b : a));
  }

  // Models in the list that can't answer a text question (speech, images, embeddings, …).
  const NOT_TEXT = /embedding|whisper|tts|transcribe|translate|realtime|audio|image|dall-e|moderation|sora|^gpt-live|^babbage|^davinci|instruct|deep-research|computer-use/;
  const answersText = (id) => !NOT_TEXT.test(id);
  const isSnapshot = (id) => !id.startsWith('ft:') && SNAPSHOT.test(id);

  return { EFFORTS, effortsFor, defaultEffort, closestEffort, infoKey, answersText, isSnapshot };
})();
