import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyInterruptedEffortFloor,
  autoEffort,
  classifyPrompt,
  effortFor,
  reportedOutcomeLabel,
  stripViewHeader,
} from '../../lib/reasoning.js'

test('strips wrapped context headers before classifying', () => {
  const text = [
    '<current_view>\ntab 1 "x" https://x\nscroll document y=0/0\n</current_view>',
    '<current_time>\nlocal Sun Nov 22\n</current_time>',
    '<session_rules>\n1. do not submit\n</session_rules>',
    'scroll down',
  ].join('\n\n')
  assert.equal(stripViewHeader(text), 'scroll down')
})

test('classifies pure navigation as navigate', () => {
  for (const text of ['list my tabs', 'go to my emails', 'switch to the github tab', 'jump to the docs']) {
    assert.equal(classifyPrompt(text), 'navigate', text)
  }
})

test('keeps reading and reporting at inspect or synthesize', () => {
  assert.equal(classifyPrompt('what is on this page?'), 'inspect')
  assert.equal(classifyPrompt('go to the google docs tab and tell me whats there'), 'inspect')
  assert.equal(classifyPrompt('scroll down and tell me which marker is visible'), 'inspect')
  assert.equal(classifyPrompt('tell me all about the emails on this page'), 'synthesize')
  assert.equal(classifyPrompt('compare these two tabs and explain the differences'), 'synthesize')
  assert.equal(classifyPrompt('summarize this page'), 'synthesize')
  assert.equal(classifyPrompt('a'.repeat(400)), 'synthesize')
})

test('classifies reactive game prompts as rapid', () => {
  assert.equal(classifyPrompt('play the canvas game and click the dots'), 'rapid')
  assert.equal(classifyPrompt('restart the game and click the dots as they appear'), 'rapid')
  assert.equal(classifyPrompt('whack the moles as fast as you can'), 'rapid')
})

test('classifies short imperative work prompts as act', () => {
  const prompts = [
    'delete it all',
    'ok now add some comments, and try to be faster this time.',
    'fix the issues outlined by the comments and resolve them one by one',
    'reply to my email to myself',
    'scroll down',
    'open the docs tab',
    'click the Bold button',
    'fill in the form and submit it',
  ]
  for (const text of prompts) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
})

test('synthesize still wins over act for question and report prompts', () => {
  assert.equal(classifyPrompt('summarize and fix the page'), 'synthesize')
  assert.equal(classifyPrompt('why should I delete it all?'), 'synthesize')
})

test('auto effort uses minimal for direct/trivial work, low for inspect, medium for synthesize', () => {
  for (const classification of ['trivial', 'navigate', 'rapid', 'act']) {
    assert.equal(autoEffort(classification), 'minimal', classification)
    assert.equal(effortFor('auto', classification), 'minimal', classification)
  }
  assert.equal(autoEffort('inspect'), 'low')
  assert.equal(effortFor('auto', 'inspect'), 'low')
  assert.equal(autoEffort('synthesize'), 'medium')
  assert.equal(effortFor('auto', 'synthesize'), 'medium')
})

test('auto keeps reading at low and synthesis at medium', () => {
  assert.equal(classifyPrompt('what is on this page?'), 'inspect')
  assert.equal(autoEffort('inspect'), 'low')
  assert.equal(classifyPrompt('go to docs and summarize'), 'synthesize')
  assert.equal(autoEffort('synthesize'), 'medium')
})

test('explicit policy overrides classification', () => {
  for (const classification of ['trivial', 'navigate', 'inspect', 'synthesize', 'rapid', 'act']) {
    for (const policy of ['off', 'low', 'medium', 'high']) {
      assert.equal(effortFor(policy, classification), policy, `${policy}/${classification}`)
    }
  }
})

test('explicit policy preserves minimal, xhigh, and max', () => {
  for (const classification of ['trivial', 'navigate', 'inspect', 'synthesize', 'rapid', 'act']) {
    for (const policy of ['minimal', 'xhigh', 'max']) {
      assert.equal(effortFor(policy, classification), policy, `${policy}/${classification}`)
    }
  }
})

test('classifies common editing and formatting verbs as act', () => {
  const prompts = [
    'change the heading to red',
    'update the status field',
    'modify the second row',
    'insert a row below this one',
    'put the cursor at the end',
    'make the title bigger',
    'resize the image to half width',
    'center the heading',
    'centre this paragraph',
    'upload the resume file',
    'attach the pdf to the email',
    'replace the title with the new one',
    'format the selected paragraph',
    'apply the heading 2 style',
    'align the image to the left',
    'bold the selected text',
    'italicize this word',
    'underline the heading',
    'increase the font size',
    'decrease the zoom level',
    'rename the document to notes',
    'please update the date field',
    'can you make the font larger',
  ]
  for (const text of prompts) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
})

test('classifies short work prompts whose verb is not first as act', () => {
  // 2026-10-23 run: these ran at low and cost 286-467 output tokens per call
  // against 101-176 on browser-work turns under the former off policy.
  for (const text of [
    'its a bit cramped, format it nicely',
    'format the entire document nicely. each question should be spaced apart.',
    'im doing engineering so remove the stuff i dont need to do',
    'unify the formatting. some is small some is bold some is serif',
    'make it nice serif font, bold necessary stuff',
    'do it and do it fast',
    'do that for the other tabs too',
  ]) {
    assert.equal(classifyPrompt(text), 'act', text)
  }
  // Short prompts that only ask for information stay inspectable.
  for (const text of [
    'list my tabs',
    'find the super matt email',
    'go to my email and see the newest one',
    'whats your name',
    'go to my emails and check what there is to respond to',
  ]) {
    const classified = classifyPrompt(text)
    assert.ok(classified === 'inspect' || classified === 'navigate', `${text} -> ${classified}`)
  }
})

test('classifies short follow-up corrections as act', () => {
  const prompts = [
    'smaller',
    'bigger',
    'again',
    'try again',
    'not that one',
    'you gotta scroll up',
    'scroll down',
    'go back',
    'undo that',
    'the other one',
    'the next one',
    'continue',
  ]
  for (const text of prompts) {
    assert.equal(classifyPrompt(text), 'act', text)
  }
})

test('questions and report prompts still win over follow-up detection', () => {
  assert.equal(classifyPrompt('is it smaller?'), 'inspect')
  assert.equal(classifyPrompt('what now?'), 'inspect')
  assert.equal(classifyPrompt('why is it bigger?'), 'synthesize')
  assert.equal(classifyPrompt('tell me again'), 'inspect')
  assert.equal(classifyPrompt('update me on what changed'), 'inspect')
  assert.equal(classifyPrompt('scroll down and tell me which marker is visible'), 'inspect')
  // A long prompt that mentions "again" is not a short correction.
  assert.equal(classifyPrompt('read the page and explain the whole flow again so I understand it'), 'synthesize')
})

// The prompts below are verbatim `turn.start` events from
// .dsh-home/browser-agent/logs/*/events.jsonl (65 logged turns). They are the
// evidence for the classification changes documented in lib/reasoning.js.

test('logged manipulation turns are act/minimal even with an observational side verb', () => {
  // A read word used to cancel `act` wherever it appeared. Here "check it" is a
  // side remark on top of the leading imperative, not a request for a report.
  const prompts = [
    'add a few paragraphs',
    'add a few paragraphs to the doc and check it',
    'write a title and subtite too. be quick and hasty with it',
    'write a title',
    'type the heading',
    'open each tab procedurally',
    'click the Bold button and check it worked',
    'export part studio. id you dont know how, use google in a new tab',
    'export it for me',
    'you can do it. please try.',
    'Reply with exactly one word: pong',
  ]
  for (const text of prompts) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
})

test('logged retry nudges stay act with minimal reasoning', () => {
  const prompts = [
    'alright one last try',
    'yo one more time\\',
    'ok try again =, see if you can do better!',
    'alright one last try! good luck',
    'ok ill give you one more try. lets beat it',
    'ok try again!',
  ]
  for (const text of prompts) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
})

test('logged reading turns stay inspect with low reasoning', () => {
  // These turns need the page contents read and turned into an answer, so the
  // inner "check"/"see"/"find" must not make them action turns.
  const prompts = [
    'go to my emails and check what there is to respond to',
    'go to my emails and see',
    'go to my email and see the newest one',
    'check each courses calendar to see',
    'ok can you go to my schoology and check what homewoerk i have',
    'find the super matt email.',
    'go to my emails, find the email i sent myself, then add an html email as a reply. Make sure it looks nice.',
    'click the link and tell me where it goes',
    'add a few paragraphs and tell me what you wrote',
    // "scroll"/"open" only reach the content here; the reading is the task.
    'scroll and see everything',
    'open the dashboard and check the numbers',
    'whats your name',
  ]
  for (const text of prompts) {
    assert.equal(classifyPrompt(text), 'inspect', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'low', text)
  }
})

test('logged navigation and game turns request minimal reasoning', () => {
  for (const text of ['go to a google doc and click through the menus.', 'go to a new tab google docs']) {
    assert.equal(classifyPrompt(text), 'navigate', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
  // Typing a title after navigating is browser work whichever side of the
  // act/navigate line it lands on.
  const titleInNewDoc = 'go to a new doc and make a title. do it quickly.'
  assert.ok(['act', 'navigate'].includes(classifyPrompt(titleInNewDoc)), titleInNewDoc)
  assert.equal(autoEffort(classifyPrompt(titleInNewDoc)), 'minimal', titleInNewDoc)
  // "first 20" is a quantity, not a synthesis request; opening the emails is
  // browser manipulation.
  const openEmails = 'go to email and click open each email, first 20'
  assert.notEqual(classifyPrompt(openEmails), 'synthesize', openEmails)
  assert.equal(autoEffort(classifyPrompt(openEmails)), 'minimal', openEmails)
  const game = 'do it as quickly as possible, the game'
  assert.equal(classifyPrompt(game), 'rapid')
  assert.equal(autoEffort(classifyPrompt(game)), 'minimal')
})

test('long-form writing is synthesize/medium, short page authoring is act/minimal', () => {
  const prompts = [
    'write a paragraph about my summer and explain the theme',
    'write a paragraph about the museum trip',
    'draft an email to my boss',
    'compose a cover letter',
    'write me a list of steps',
  ]
  for (const text of prompts) {
    assert.equal(classifyPrompt(text), 'synthesize', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'medium', text)
  }
  // Short typing into a page is an edit, not content synthesis.
  for (const text of ['write a title', 'type the heading', 'write a title and subtitle']) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
})

test('speed adjectives do not push a non-game prompt to rapid', () => {
  assert.equal(classifyPrompt('read the page as fast as you can and tell me the title'), 'inspect')
  assert.equal(classifyPrompt('be quick and hasty with it'), 'inspect')
})

test('browsing and observing prompts are not mistaken for navigation', () => {
  // "browse the headlines" reads page content even though it opens with "go".
  assert.equal(classifyPrompt('go to the news site and browse the headlines'), 'inspect')
  assert.equal(classifyPrompt('go to my email and find the latest invoice'), 'inspect')
  assert.equal(classifyPrompt('open the dashboard and check the numbers'), 'inspect')
})

test('greetings are trivial/minimal while ambiguous short continuations stay inspect/low', () => {
  assert.equal(classifyPrompt('hi'), 'trivial')
  assert.equal(autoEffort('trivial'), 'minimal')
  for (const text of ['more', 'wrong', 'what else can you do']) {
    assert.equal(classifyPrompt(text), 'inspect', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'low', text)
  }
})

test('classifies imperative task-execution verbs as act while keeping question prompts inspectable', () => {
  for (const text of [
    'do the medium level. 100% accuracy. fast  as possible.',
    'complete the form',
    'solve the challenge',
    'finish the checkout',
    'run the benchmark',
    'start the medium level',
    'beat the high score',
    'pass the verification check',
    'clear the popup notifications',
  ]) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
  for (const text of [
    'do you see any errors?',
    'do i have unread emails',
    'do they match?',
    'do the numbers add up?',
  ]) {
    assert.equal(classifyPrompt(text), 'inspect', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'low', text)
  }
})

test('classifies trivial greetings, acknowledgments, and waits as trivial/minimal', () => {
  for (const text of [
    'hi',
    'hello',
    'good job',
    'done',
    'its done',
    'wait 30 seconds',
    '30 more',
    '60 more',
    'how bout 20 acc',
  ]) {
    assert.equal(classifyPrompt(text), 'trivial', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }
})

test('classifies user_confirmation approvals as act/minimal unless paired with a long or report follow-up', () => {
  assert.equal(classifyPrompt('<user_confirmation decision="approve" action="Submit the answer for Easy task 1 (Button hunt)"/>'), 'act')
  assert.equal(autoEffort('act'), 'minimal')
  assert.equal(classifyPrompt('<user_confirmation decision="approve" action="Compare options and submit"/>\n\ngo ahead'), 'act')
  assert.equal(classifyPrompt('<user_confirmation decision="deny" action="Submit"/>\n\nwhy did it try to submit and summarize the fields?'), 'synthesize')
  assert.equal(classifyPrompt('<user_confirmation decision="deny" action="Submit"/>\n\nwhat is currently in the form?'), 'inspect')
})

test('classifies logged action, delegation, steering, and correction turns as act/minimal while preserving inspect/synthesize negatives', () => {
  const actPrompts = [
    'login to my myschoolapp for crescent school.',
    'give the prompt to kimi, thats all im asking you to do',
    'just a propmt. kimi can do research itself. keep',
    'wrong model',
    'use kimi k3.1 pro on max thinking please. start over.',
    'try medium mode, get 100% accuracy',
    'faster',
    'oi stop overtinking',
    'do the damn thing',
    'no just do dont think',
    'dont even save just fill in the stuff.',
    'bro this is too many M dashes no M dashes no M dashes',
    'myschoolapp is called greenroom. remmeber that',
    'in recently opened',
    'get started on this, keep it simple as possible',
  ]
  for (const text of actPrompts) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'minimal', text)
  }

  for (const text of [
    'what is on this page?',
    'does gpt show thinking nowadays',
    'read this readme and tell me what could be better',
    'How many millimeter diameter is the tap hole for a 32 screw?',
    'open my account and check the numbers',
    "alright don't change this i checked it up a little bit mark it for me and go hard like do not go easy tell me if it's full marks or any suggestions",
  ]) {
    assert.equal(classifyPrompt(text), 'inspect', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'low', text)
  }

  for (const text of [
    'compare these two tabs and explain the differences',
    'summarize this page',
  ]) {
    assert.equal(classifyPrompt(text), 'synthesize', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'medium', text)
  }
})

test('long non-reporting imperatives classify as inspect/low while long synthesis, report, observe, author, or prose stay synthesize/medium', () => {
  assert.equal(classifyPrompt('create a 3x3 table'), 'act')
  assert.equal(autoEffort('act'), 'minimal')

  const inspectPrompts = [
    'Create a 3x3 table in the Google Doc with columns Item, Status, and Owner; set row 1 to Alpha, Ready, Mia; set row 2 to Beta, Blocked, Leo; set row 3 to Gamma, Active, Zoe; apply bold white text on dark slate shading #3f3f3f to row 1, center-align the Status column, border every header cell cleanly, and keep 12pt Georgia throughout.',
    'In the active Google Doc, format each table row with light gray alternating fill #f3f3f3, bold the first column labels across all six entries, set cell padding to crisp spacing, underline every header label cleanly, italicize the third column notes, apply dark navy #1c4587 text, and resize column one wider.',
  ]
  for (const text of inspectPrompts) {
    assert.ok(text.length > 220, text)
    assert.equal(classifyPrompt(text), 'inspect', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'low', text)
  }

  const synthesizePrompts = [
    'a'.repeat(400),
    'The monthly newsletter needs a refreshed look for the spring showcase event across our regional offices, and the title on page two feels flat next to the banner artwork we picked last week so something warmer and better spaced would fit the mood overall.',
    'Open the invoice spreadsheet across our regional accounts, extract every overdue line item across all four quarterly tabs from January through December, compare those subtotals against last year, and summarize which vendor owes the largest balance.',
    'Open the invoice table on this regional billing dashboard page, click each expanded row from top to bottom, scroll down to the footer section, and tell me which account numbers appear next to the pending balance column today.',
    'Create a 3x3 table in the Google Doc with columns Item, Status, and Owner, set row 1 to Alpha, Ready, Mia, set row 2 to Beta, Blocked, Leo, set row 3 to Gamma, Active, Zoe, apply 12pt Georgia throughout — should we apply #3f3f3f shading?',
    'Read all the table cells on the first regional billing tab, check every status badge across the six regional sheets, apply the yellow filter preset to the visible header, and scroll slowly down the footer container until the very bottom row.',
    'Write a detailed paragraph about the quarterly engineering milestones, product launch lessons, and customer onboarding feedback across all regional teams so our leadership group has clear written context before tomorrow afternoon.',
  ]
  for (const text of synthesizePrompts) {
    assert.ok(text.length > 220, text)
    assert.equal(classifyPrompt(text), 'synthesize', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'medium', text)
  }
})

test('mid-task process pushbacks, agent-tool redirects, wheres queries, and interrupted-turn floors avoid minimal tunnel-vision', () => {
  for (const text of [
    'what are you doing, use the tool',
    'wtf are you doing',
    "why didn't you use the docs tool",
    'why arent you using browser_docs_write',
  ]) {
    assert.equal(classifyPrompt(text), 'synthesize', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'medium', text)
  }

  for (const text of [
    'use docs write tool now',
    'use browser_docs_write',
    'stop typing manually, use the tool',
    'wheres the equation; wheres the TOC',
    'wheres the equation, add it',
  ]) {
    assert.equal(classifyPrompt(text), 'inspect', text)
    assert.equal(autoEffort(classifyPrompt(text)), 'low', text)
  }

  // Interrupted medium turn preserves medium on inspect/tool-redirect follow-ups
  // and clamps act follow-ups up to low, without overriding trivial/rapid/anti-think.
  assert.equal(
    applyInterruptedEffortFloor('low', 'inspect', 'medium', 'use docs write tool now'),
    'medium',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'medium', 'fix the title first'),
    'low',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'low', 'fix the title first'),
    'low',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'medium', 'oi stop overtinking'),
    'minimal',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'medium', 'no just do dont think'),
    'minimal',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'trivial', 'medium', 'done'),
    'minimal',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'rapid', 'medium', 'play the game and click the dots'),
    'minimal',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'medium', '<user_confirmation decision="approve" action="Submit"/>'),
    'minimal',
  )
})

test('reportedOutcomeLabel parses DONE/PARTIAL/BLOCKED prefixes and incomplete-turn floor keeps repair prompts off minimal', () => {
  assert.equal(reportedOutcomeLabel('DONE\n- updated the doc'), 'DONE')
  assert.equal(reportedOutcomeLabel('**PARTIAL** — equation still plain text'), 'PARTIAL')
  assert.equal(reportedOutcomeLabel('  BLOCKED: login required'), 'BLOCKED')
  assert.equal(reportedOutcomeLabel('Partially done, still checking'), undefined)
  assert.equal(reportedOutcomeLabel(''), undefined)

  // PARTIAL / BLOCKED follow-ups lift repair imperatives off minimal (even if
  // the failed turn itself ran at minimal), while trivial/rapid/anti-think/confirm stay minimal.
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'medium', 'fix all the issues. dont return once theyr all fixed. redo things that you dont wanna fix', 'partial'),
    'low',
  )
  assert.equal(
    applyInterruptedEffortFloor('low', 'inspect', 'medium', 'check what is still missing', 'partial'),
    'medium',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'minimal', 'retry the send now', 'blocked'),
    'low',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'minimal', 'retry the send now', 'aborted'),
    'minimal',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'trivial', 'medium', 'thanks', 'partial'),
    'minimal',
  )
  assert.equal(
    applyInterruptedEffortFloor('minimal', 'act', 'medium', 'no just do dont think', 'blocked'),
    'minimal',
  )
})

test('Auto preserves distinct minimal/low/medium tiers and explicit medium', () => {
  assert.equal(autoEffort('act'), 'minimal')
  assert.equal(autoEffort('inspect'), 'low')
  assert.equal(autoEffort('synthesize'), 'medium')
  assert.equal(effortFor('medium', 'act'), 'medium')
})

test('S2 decision: Auto never resolves to off and explicit policies pass through unchanged', () => {
  // 2026-11-30 off-vs-low model-eval: with reasoning off the model submitted an
  // "exactly once" form two or three times in 3 of 8 runs and left the wrong
  // drag order in 2 of 8, so simple classes keep `minimal` rather than `off`.
  for (const classification of ['trivial', 'navigate', 'act', 'rapid', 'inspect', 'synthesize']) {
    assert.notEqual(autoEffort(classification), 'off', classification)
    assert.notEqual(effortFor('auto', classification), 'off', classification)
  }
  // `off` stays available only as an explicit operator choice.
  for (const policy of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(effortFor(policy, 'act'), policy)
    assert.equal(effortFor(policy, 'synthesize'), policy)
  }
})

test('S2 classifier fixes: leading halt, US Letter paper size, noun type/quoted specs, and check again', () => {
  // Leading bare halt commands must not spend synthesis reasoning before stopping.
  for (const text of ['stop, what are you doing', 'stop! wtf are you doing', 'stop right now']) {
    assert.equal(classifyPrompt(text), 'act', text)
    assert.equal(applyInterruptedEffortFloor('minimal', 'act', 'medium', text, 'aborted'), 'minimal', text)
  }
  // Non-halt "stop typing..." tool redirects stay inspect/low; pushbacks stay synthesize.
  assert.equal(classifyPrompt('stop typing manually, use the tool'), 'inspect')
  assert.equal(classifyPrompt('what are you doing, use the tool'), 'synthesize')

  // Paper size "US Letter" with a short write verb is not a creative letter.
  assert.equal(classifyPrompt('write the title on US Letter paper'), 'act')
  assert.equal(classifyPrompt('compose a cover letter'), 'synthesize')

  // Noun "type" in a >30-word table/form spec does not trigger long-form authoring synthesis.
  const tableSpec = 'Create a 4x3 table with columns name, type, description and fill row 1 with Alpha, string, primary entry; row 2 with Beta, number, secondary entry; row 3 with Gamma, boolean, active flag; bold the header row and shade it dark gray.'
  assert.equal(classifyPrompt(tableSpec), 'inspect')

  // Quoted literal text containing question/report/synthesis words does not force synthesize on an imperative.
  const quotedEdit = 'Insert the line "What makes a good summary?" under the heading and bold the label "Description" in blue.'
  assert.equal(classifyPrompt(quotedEdit), 'act')

  // Leading observation verbs with "again" stay inspect/low rather than FOLLOW_UP act/minimal.
  for (const text of ['check again, you missed item 2', 'look again', 'verify again please']) {
    assert.equal(classifyPrompt(text), 'inspect', text)
  }
  assert.equal(classifyPrompt('try again'), 'act')
  assert.equal(classifyPrompt('again'), 'act')
})