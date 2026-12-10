/**
 * Reasoning-effort policy for browser turns.
 *
 * DSH fixes one effort per call. Auto requests `minimal` from the first model
 * step for trivial, navigation, action, and reactive game turns, `low` for
 * inspection (including long non-reporting, non-synthesis imperatives), and
 * `medium` for synthesis. Explicit policies remain authoritative. The resolved
 * effort is held for every step of the turn (no request-header churn) and tool
 * results never change it: `minimal` and `low` draw the same reasoning budget
 * on the default model, so escalating between them had no effect to escalate
 * into (S2, `docs/SPEED-AND-EFFORT-PLAN.md`).
 *
 * Prompt classification remains local, deterministic, and free.
 */

const VIEW_BLOCK = /<current_view\b[^>]*\/>|<(?:current_view|current_time|marathon_mode|marathon_off|confirm_mode|docs_mode|user_diary|session_rules)(?:\s[^>]*)?>[\s\S]*?<\/(?:current_view|current_time|marathon_mode|marathon_off|confirm_mode|docs_mode|user_diary|session_rules)>/giu
const HAS_USER_CONFIRM_TAG = /<user_confirmation\b[^>]*\/?>/iu
const USER_CONFIRM_TAG = /<user_confirmation\b[^>]*\/?>/giu

/** @param {unknown} text */
export function stripViewHeader(text) {
  return String(text ?? '').replace(VIEW_BLOCK, ' ').replace(/\s+/gu, ' ').trim()
}

// Strip double-quoted literal payloads when scanning for meta-intent keywords
// (e.g. `"What makes a good summary?"` or column name `"description"` inside
// quoted cell/document specs) without altering word/length measurements.
const QUOTED_LITERAL = /"[^"\n]{1,300}"/gu
// US Letter / Letter paper-size specs are page setup, never creative letters.
const PAPER_SIZE_LETTER = /\b(?:us\s+letter|letter(?:\s*(?:size|paper|format|page|portrait|landscape|\(8\.5)))\b/giu
// Noun uses of `type` in structured specs ("columns: name, type, description",
// "file type", "font type", "data type") are not authoring verbs.
const NOUN_TYPE_SPEC = /\b(?:(?:column|data|file|font|field|input|event|content|mime|cell|chart|list|border|line|document|tab|page|item|task|record|entry|error|status|role|kind)\s+type|type(?=\s*[,/|:;)\]]|\s+(?:and|or)\s+(?:description|value|status|name|size|color|format|id|count|date|notes?)\b))\b/giu

/** @param {string} text */
function stripQuotedLiterals(text) {
  return text.replace(QUOTED_LITERAL, ' ').replace(/\s+/gu, ' ').trim()
}

// Pure greetings/acknowledgments and wait/timer nudges need only minimal effort.
const TRIVIAL_GREETING = /^(?:hi|hey|hello|yo|sup|thanks|thank you|thx|ty|ok|okay|k|kk|cool|nice|great|awesome|good job|well done|got it|done|its done|it's done|all done|ready|never ?mind|nvm|yes|yeah|yep|yup|no|nope|nah|sure|sounds good|perfect|alright|aight)(?:\s+(?:there|bot|agent|bro|man|dude))?[!.]*$/iu
const TRIVIAL_WAIT = /^(?:(?:please|ok|okay|now|just)\s+)*(?:wait(?:\s+\d+\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?))?|\d+\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?)?\s*more|how (?:about|bout)\s+\d+(?:\s+\w+){0,2})[!.]*$/iu
// Immediate bare halt commands ("stop, what are you doing", "stop right now")
// must halt fast rather than spending synthesis reasoning before replying.
// Does NOT match "stop <verb>ing ..." redirects like "stop typing manually, use the tool".
const LEADING_HALT = /^(?:(?:please|hey|yo|ok|okay|wait)\s+)*stop(?:\s+(?:now|right now|immediately|it|that|this|everything|all|please))?(?:[,!.;—–-]+|$)/iu

// Prompt shapes that need reading or synthesis no matter which action verb
// appears: comparing, summarizing, deciding, enumerating everything.
// "research itself / themselves / on its own" delegates research to another AI,
// so it does not force synthesis effort on the browser agent.
const SYNTHESIZE = /\b(summar\w*|compare|contrast|analy[sz]\w*|evaluate|explain|why|how come|recommend|prioriti[sz]\w*|extract|list all|all about|detailed|in detail|step by step|outline|review|critique|assess|research(?!\s+(?:itself|themselves|on its own))|plan|organi[sz]e)\b/iu
// Authoring verbs. A short one ("write a title", "type the heading") is a page
// edit; the long-form markers below turn it into a content request.
const AUTHOR = /\b(write|rewrite|compose|draft|type|transcribe)\b/iu
const AUTHOR_LONG_FORM = /\b(about|explain\w*|describ\w*|essay|article|paragraph|sentences?|story|poem|letter|e-?mail|message|report|summary|in detail|detailed|step by step|steps?|argue|persuade|analy[sz]\w*|compare|review|critique|theme|topic|content|blog|post|proposal|cover letter|resume|script)\b/iu
// Reactive game bursts: a game noun, or rapid clicking of dot/target/mole style
// targets. Speed adjectives alone are not enough, so "be quick and hasty" on a
// typing task does not become `rapid`.
const GAME = /\b(play|playing|game|games|whack(?:-a-mole)?|aim trainer|chimp test|sequence memory|reaction time|reflex|combo)\b/iu
const GAME_TARGET = /\b(dots?|targets?|moles?)\b/iu
const GAME_ACTION = /\b(click|tap|hit|shoot|catch|whack)\b/iu
const NAVIGATE_VERB = /^(?:(?:please|ok|okay|now|can you|could you)\s+)*(?:go|switch|jump|move|take me|open|focus|scroll|page|list|show)\b/iu
// The prompt asks for information back, so it must stay inspectable even when
// it also contains action verbs ("scroll down and tell me which marker is
// visible").
const REPORT = /\b(tell me|what(?:'s|s| is| are| was| were| else)?|which|where(?:'s|s| is| are| was| were)?|who|whom|whose|why|describe|explain\w*|summar\w*|report|give me|update me|show me|how (?:many|much|come|do|does|can|should|would|is|are|did))\b/iu
// Mid-task process pushbacks where the user challenges what the agent is doing
// ("what are you doing, use the tool", "why didn't you use docs write") need
// synthesis-level reflection so the model diagnoses its mistake and pivots.
const PROCESS_PUSHBACK = /\b(?:what(?:\s+the\s+\w+)?\s+are\s+you\s+doing|wtf\s+are\s+you\s+doing|why\s+(?:did(?:n't|nt)|are(?:n't|nt)|do(?:n't|nt)|won't|wont|can't|cant)\s+you)\b/iu
// Explicit instructions to stop thinking stay minimal even on redirects.
const ANTI_THINK = /\b(?:stop\s+(?:overthinking|overtinking|thinking)|do(?:n't|nt|\s+not)\s+(?:even\s+)?think)\b/iu
// Explicit agent-tool redirections ("use docs write tool now", "use the tool",
// "use browser_docs_table") are strategy corrections, not routine UI clicks.
const AGENT_TOOL_REDIRECT = /\b(?:browser_[a-z_]+|agent_request_\w+|(?:docs(?:\s+(?:write|replace|format|read|table|page[- ]setup|rename|select(?:[- ]text)?))?|table|write|replace|format|read|batch|click[- ]role|find|select[- ]text)\s+tools?|use\s+(?:the\s+)?tools?)\b/iu
// Observational verbs may be part of the action ("add a few paragraphs and
// check it"), so they do not cancel a leading imperative. They do mean the
// turn touches page content, so navigation alone is not enough for a prompt
// that contains one ("go to my email and see the newest one"), and a prompt
// that *starts* with one is an inspection ("check each course calendar") even
// though "check the box" would be manipulation.
const OBSERVE = /\b(check|look|looks|looking|see|sees|saw|find|finds|read|reading|search|locate|verify|inspect|make sure|whether|browse|scan|skim|glance)\b/iu
const OBSERVE_LEAD = /^(?:(?:please|ok|okay|now|hey|just|quickly|can you|could you|would you|will you)\s+)*(?:check|look|see|find|read|search|verify|inspect|scan|browse)\b/iu
const ACT = /^(?:(?:please|ok|okay|now|hey|just|quickly|can you|could you|would you|will you)\s+)*(?:add|align|apply|attach|beat|bold|cancel|center|centre|change|clear|click|close|complete|compose|confirm|copy|create|decrease|delete|dismiss|do(?!\s+(?:you|i|we|they|he|she|there|not|n't)\b)|download|drag|draft|edit|enter|export|fill|finish|fix|format|give(?!\s+me\b)|highlight|increase|insert|italicize|log ?in|log ?out|make|modify|move|navigate|open|pass|paste|pause|pick|press|prompt|put|redo|refresh|reload|remember|remmeber|remove|rename|reply|replace|resize|resolve|restart|resume|retry|run|save|scroll|scrub|select|send|set|sign ?in|sign ?out|skip|solve|start|stop|submit|toggle|transcribe|try|type|underline|undo|update|upload|use|wait|write)\b/iu
// Short corrections on the previous step ("smaller", "try again", "the other
// one") carry no verb but are still pure browser work. Only short prompts
// qualify so a long request that happens to say "again" stays inspectable.
const FOLLOW_UP = /\b(smaller|bigger|larger|wider|narrower|taller|shorter|faster|slower|again|retry|not (?:that|this) (?:one|tab|button)|the other (?:one|tab|button)|other one|scroll(?:ed)? (?:up|down)|go back|go forward|undo(?: that)?|redo(?: that)?|wrong (?:one|tab|button|model|page|field|account|site)|next (?:one|tab|button)|previous (?:one|tab|button)|keep going|continue|start over|skip(?:ped)?(?: it| that| this)?|stop (?:overthinking|overtinking|thinking|submitting|clicking|saving)|do(?:n't|nt| not) (?:even )?(?:submit|save|think|click|edit|change)|get started|keep it simple|in recently (?:opened|closed)|just a promp?t|just a propmt|thats all|that's all)\b/iu
const FOLLOW_UP_MAX_WORDS = 8
// "one last try", "you can do it, please try": retry nudges on a turn that is
// already doing browser work. Longer than a correction, but still not a request
// for prose.
const RETRY = /\b(try again|try it again|one more (?:try|time|go|round)|one last (?:try|time|attempt)|another (?:try|go|attempt)|last try|give it another|do it again|please try|just try|try harder|keep trying|do your best)\b/iu
const RETRY_MAX_WORDS = 12
// Page-work verbs that can appear anywhere in a short prompt, not just first:
// "its a bit cramped, format it nicely" opens with an opinion, "unify the
// formatting. some is small some is bold" opens with the noun, and both are
// pure formatting work. Observation verbs are deliberately absent so a short
// lookup ("find the super matt email") is not mistaken for an edit.
const WORK = /\b(format|reformat|unify|restyle|tidy|clean(?: ?up)?|spacing?|remove|delete|strip|prune|trim|add|insert|append|replace|rename|restructure|reorgani[sz]e|reorder|merge|split|convert|fix|correct|adjust|resize|indent|align|center|centre|bold|italicize|underline|bullet|heading|title|font|serif|sans|paste|apply|cramped|cluttered|messy|ugly|nicer|prettier|submit|save|log ?in|sign ?in|scrub|skip|prompt|propmt|dashes|em[- ]?dashes|m[- ]?dashes|remember|remmeber)\b/iu
// "do it", "do it and do it fast": a continuation of the previous turn's work
// with no object of its own, so it is action work, not inspection.
const CONTINUATION = /\b(do it|just do it|do that|do this|go ahead|finish it|wrap it up|proceed|carry on|keep going|same for|all of them|the rest|get started|start over)\b/iu
// Prompts this short that name page work anywhere are action turns.
const SHORT_WORK_MAX_WORDS = 14

/** @typedef {'trivial'|'navigate'|'inspect'|'synthesize'|'rapid'|'act'} TurnClass */

/**
 * @param {string} text user prompt without the view header
 * @returns {TurnClass}
 */
export function classifyPrompt(text) {
  let clean = stripViewHeader(text)
  if (clean.length === 0) return 'inspect'
  if (HAS_USER_CONFIRM_TAG.test(clean)) {
    const rem = clean.replace(USER_CONFIRM_TAG, ' ').replace(/\s+/gu, ' ').trim()
    if (rem.length === 0) return 'act'
    const remWords = rem.split(/\s+/u).filter(Boolean).length
    const remQuestions = (rem.match(/\?/gu) ?? []).length
    if (remWords <= SHORT_WORK_MAX_WORDS && remQuestions === 0 && !REPORT.test(rem) && !SYNTHESIZE.test(rem)) return 'act'
    clean = rem
  }
  if (TRIVIAL_GREETING.test(clean) || TRIVIAL_WAIT.test(clean)) return 'trivial'
  if (LEADING_HALT.test(clean)) return 'act'
  const words = clean.split(/\s+/u).filter(Boolean).length
  const unquoted = stripQuotedLiterals(clean)
  const scan = unquoted.length > 0 ? unquoted : clean
  const authorScan = scan.replace(NOUN_TYPE_SPEC, ' ')
  const longFormScan = scan.replace(PAPER_SIZE_LETTER, ' ')
  const questions = (scan.match(/\?/gu) ?? []).length
  const reports = REPORT.test(scan)
  const observes = OBSERVE.test(scan)
  // 1. Explicit synthesis, multiple questions, process pushbacks, or long-form
  //    authoring always need medium effort.
  if (questions >= 2 || SYNTHESIZE.test(scan) || PROCESS_PUSHBACK.test(scan)) return 'synthesize'
  // 2. Authoring is manipulation for a short page edit, synthesis for
  //    long-form content ("write a paragraph about ...", "draft an email to").
  if (AUTHOR.test(authorScan) && (questions > 0 || words > 30 || AUTHOR_LONG_FORM.test(longFormScan))) return 'synthesize'
  // 3. Long prompts: a long non-reporting imperative specification (e.g. a
  //    multi-step Docs formatting or table checklist) starts at inspect/low
  //    rather than defaulting to synthesize/medium, while long non-imperative,
  //    question, or report prompts remain synthesize/medium.
  if (words > 60 || clean.length > 220) {
    const scopedLead = /^(?:on|in|for|from)\s+(?:this|the)\b[^.?!]{0,60}[,:]\s+/iu
    const leadImperative = ACT.test(clean) || (scopedLead.test(clean) && ACT.test(clean.replace(scopedLead, '')))
    return !reports && questions === 0 && !OBSERVE_LEAD.test(clean) && leadImperative ? 'inspect' : 'synthesize'
  }
  // 3. Reactive game bursts.
  if (!reports && (GAME.test(clean) || (GAME_TARGET.test(clean) && GAME_ACTION.test(clean)))) return 'rapid'
  // 3b. Explicit agent-tool redirections ("use docs write tool now", "use the
  //     tool") need at least low reasoning to pivot off a broken approach.
  if (!ANTI_THINK.test(clean) && AGENT_TOOL_REDIRECT.test(clean)) return 'inspect'
  // 4. A short prompt that names page work anywhere is an action turn, even
  //    when the verb is not first ("its a bit cramped, format it nicely",
  //    "unify the formatting", "do it and do it fast").
  if (!reports && !OBSERVE_LEAD.test(clean) && questions === 0 && words <= SHORT_WORK_MAX_WORDS
    && !(observes && NAVIGATE_VERB.test(clean))
    && (WORK.test(clean) || CONTINUATION.test(clean))) return 'act'
  // 5. A leading imperative dominates an observational verb ("add a few
  //    paragraphs and check it"), but not a prompt that asks for a report back,
  //    opens with an observation, or only uses the leading verb to reach the
  //    content ("open the dashboard and check the numbers").
  if (!reports && !OBSERVE_LEAD.test(clean) && !(questions > 0 && /^(?:(?:please|ok|okay|now|hey|just|quickly|can you|could you|would you|will you)\s+)*do\b/iu.test(clean))
    && ACT.test(clean) && !(observes && NAVIGATE_VERB.test(clean))) return 'act'
  // 6. Short retry and continuation nudges are browser work, not prose, unless
  //    they open with an explicit observation verb ("check again, ...").
  if (!reports && !OBSERVE_LEAD.test(clean) && questions === 0 && words <= RETRY_MAX_WORDS && RETRY.test(clean)) return 'act'
  if (!reports && !OBSERVE_LEAD.test(clean) && questions === 0 && words <= FOLLOW_UP_MAX_WORDS && FOLLOW_UP.test(clean)) return 'act'
  // 7. Navigation, only when nothing asks the agent to read page content.
  if (!reports && !observes && NAVIGATE_VERB.test(clean) && words <= 25 && questions === 0) return 'navigate'
  return 'inspect'
}

const EXPLICIT_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/**
 * Effort for one turn under the `auto` policy. Direct/trivial browser work
 * starts `minimal`, inspection starts `low`, and synthesis keeps `medium`.
 * Auto never resolves to `off`: disabling reasoning raised duplicate submits
 * and wrong final states in the S2 off-vs-low eval, so `off` stays an explicit
 * operator policy only.
 * @param {TurnClass} classification
 * @returns {'minimal'|'low'|'medium'}
 */
export function autoEffort(classification) {
  if (classification === 'synthesize') return 'medium'
  if (classification === 'inspect') return 'low'
  return 'minimal'
}

/**
 * Resolve the effort to request for one turn.
 * @param {'auto'|'off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'} policy
 * @param {TurnClass} classification
 * @returns {'off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'}
 */
export function effortFor(policy, classification) {
  if (policy === 'auto') return autoEffort(classification)
  if (EXPLICIT_EFFORTS.has(policy)) return policy
  return autoEffort(classification)
}

const EFFORT_RANK = new Map([
  ['off', 0],
  ['minimal', 1],
  ['low', 2],
  ['medium', 3],
  ['high', 4],
  ['xhigh', 5],
  ['max', 6],
])

const REPORTED_LABEL = /^\s*(?:\*{1,2}|_{1,2}|#+\s*)?(DONE|PARTIAL|BLOCKED)(?:\*{1,2}|_{1,2})?(?=$|[\s:.,;—–\-/()])/iu

/**
 * Extract the leading reported completion label (`DONE`, `PARTIAL`, or
 * `BLOCKED`) from a final assistant message, or `undefined` when absent.
 * @param {unknown} text
 * @returns {'DONE'|'PARTIAL'|'BLOCKED'|undefined}
 */
export function reportedOutcomeLabel(text) {
  const match = REPORTED_LABEL.exec(String(text ?? ''))
  return match ? /** @type {'DONE'|'PARTIAL'|'BLOCKED'} */ (match[1].toUpperCase()) : undefined
}

/**
 * Prevent `auto` reasoning from dropping to `minimal` (or dropping `inspect`
 * below a preceding `medium` turn) right after a user-aborted turn or an
 * incomplete (`PARTIAL`/`BLOCKED`) turn, unless the new prompt is trivial,
 * a reactive game burst, a confirmation tag, or an explicit instruction to
 * stop thinking.
 * @param {'off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'} effort
 * @param {TurnClass} classification
 * @param {string | undefined} interruptedEffort
 * @param {string} [promptText]
 * @param {'aborted'|'interrupted'|'partial'|'blocked'} [reason]
 * @returns {'off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'}
 */
export function applyInterruptedEffortFloor(effort, classification, interruptedEffort, promptText = '', reason = 'aborted') {
  const prevRank = EFFORT_RANK.get(interruptedEffort)
  const nextRank = EFFORT_RANK.get(effort)
  const minPrevRank = reason === 'partial' || reason === 'blocked' ? 1 : 2
  if (prevRank === undefined || nextRank === undefined || prevRank < minPrevRank) return effort
  if (classification === 'trivial' || classification === 'rapid') return effort
  const raw = String(promptText ?? '')
  if (HAS_USER_CONFIRM_TAG.test(raw)) return effort
  const clean = stripViewHeader(raw)
  if (clean.length === 0 || ANTI_THINK.test(clean) || LEADING_HALT.test(clean)) return effort
  if (classification === 'inspect' && prevRank >= 3 && nextRank < 3) return 'medium'
  if (nextRank < 2) return 'low'
  return effort
}
