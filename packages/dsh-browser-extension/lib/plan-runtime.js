import { randomUUID } from 'node:crypto'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import {
  BROWSER_PLAN_TOOL,
  createPlanState,
  decidePlanFinalAnswer,
  recordPlanActivity,
  replacePlan,
  seedPlanState,
  summarizePlan,
} from './plan.js'
import { unknownArgumentMessage } from './validate.js'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function turnKey(sessionId, turn) {
  return `${String(sessionId)}\0${turn}`
}

function sameItems(current, candidate) {
  return Array.isArray(candidate)
    && current.length === candidate.length
    && current.every((item, index) => isRecord(candidate[index])
      && typeof candidate[index].content === 'string'
      && candidate[index].content.trim() === item.content
      && candidate[index].status === item.status)
}

function callId(data) {
  const message = isRecord(data?.message) ? data.message : {}
  const source = isRecord(message.source) ? message.source : {}
  return message.toolCallId ?? source.callId ?? data?.callId
}

function planError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function runtimeMessage(text, summary) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    // Not 'runtime-context': the DSH loop replaces a claimed runtime-context
    // message with its context snapshot, so the nudge text would never reach
    // the model. 'agent-notice' is appended verbatim and skipped by the
    // provider's prompt tracking.
    source: Object.freeze({ kind: 'agent-notice', form: 'notice', summary }),
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
  })
}

function toolContent(plan, prefix) {
  const summary = summarizePlan(plan.state)
  return {
    content: [{
      type: 'text',
      text: `${prefix}\n${summary.text}\nUse expected_revision:${summary.revision} for the next browser_plan replacement.`,
    }],
    structuredContent: {
      revision: summary.revision,
      items: plan.state.items.map(item => ({ ...item })),
      counts: { ...summary.counts },
      active: summary.active ? { ...summary.active } : null,
    },
  }
}

export function createPlanRuntime({ ctx, bridge }) {
  let pendingTurnId = null
  let pendingMarathon = false
  let pendingSeed = null
  let active = null
  let disposed = false
  let toolUnregister = null

  const log = (type, data, severity = 'info') => {
    bridge.logEvent(type, data, severity)
  }

  try {
    const definition = createMcpToolDefinition(ctx, {
      ...BROWSER_PLAN_TOOL,
      call: (args, exec) => replace(args, exec),
    })
    toolUnregister = ctx.tools.register(definition)
  } catch (error) {
    log('plan.mode.error', {
      message: error instanceof Error ? error.message : String(error),
    }, 'error')
  }

  function setMode(frame) {
    if (disposed) return
    if (typeof frame?.turnId !== 'string' || frame.turnId.length === 0) {
      pendingTurnId = null
      pendingMarathon = false
      pendingSeed = null
      return
    }
    if (active?.turnId === frame.turnId) return
    pendingTurnId = frame.turnId
    pendingMarathon = frame.enabled === true
    // M2 / mid-turn rerun: the companion may carry the previous turn's open
    // marathon plan OR the current turn's plan on a MALFORMED_RESPONSE rerun.
    // Validation happens at claim (seedPlanState); an invalid seed falls back
    // to an empty plan and logs plan.seed.rejected — fail closed.
    pendingSeed = isRecord(frame.seed) ? frame.seed : null
  }

  async function replace(args, exec) {
    if (isRecord(args)) {
      const allowed = Object.keys(BROWSER_PLAN_TOOL.inputSchema.properties)
      const unknown = Object.keys(args).find(key => !allowed.includes(key))
      if (unknown !== undefined) {
        throw planError('PLAN_ARGUMENT_FIELDS_INVALID', unknownArgumentMessage(BROWSER_PLAN_TOOL.name, unknown, allowed))
      }
    }
    const execSessionId = exec?.agent?.session?.id
    if (disposed || active === null
      || (execSessionId !== undefined && execSessionId !== null && String(execSessionId) !== active.sessionId)) {
      throw planError('PLAN_MODE_INACTIVE', 'browser_plan can only be called during an active turn')
    }
    const plan = active
    if (isRecord(args) && args.user_input_needed !== undefined && typeof args.user_input_needed !== 'boolean') {
      throw planError('PLAN_WAIT_INVALID', 'user_input_needed must be a boolean')
    }
    const waiting = isRecord(args) && args.user_input_needed === true
    const planArgs = isRecord(args) ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'user_input_needed')) : args
    const result = replacePlan(plan.state, planArgs)

    if (waiting) {
      if (plan.state.items.length === 0) {
        throw planError('PLAN_WAIT_REQUIRES_PLAN', 'create a plan before declaring that user input is needed')
      }
      if (result.ok || !sameItems(plan.state.items, planArgs?.items)) {
        throw planError('PLAN_WAIT_UNCHANGED_REQUIRED', 'user_input_needed:true requires the unchanged complete plan; update statuses in a separate call first')
      }
      if (result.error.code !== 'PLAN_UNCHANGED') {
        throw planError(result.error.code, result.error.message)
      }
      plan.waitingForUser = true
      log('plan.waiting_for_user', {
        turnId: plan.turnId,
        sessionId: plan.sessionId,
        turn: plan.turn,
        revision: plan.state.revision,
      })
      bridge.activity({
        kind: 'plan',
        revision: plan.state.revision,
        items: plan.state.items.map(item => ({ ...item })),
        awaitingUser: true,
      })
      return toolContent(plan, 'Plan is waiting for user input. Ask the user now; do not mark open items completed or blocked merely to finish.')
    }

    if (!result.ok) throw planError(result.error.code, result.error.message)
    plan.state = result.state
    plan.waitingForUser = false
    log('plan.updated', {
      turnId: plan.turnId,
      sessionId: plan.sessionId,
      turn: plan.turn,
      ...result.audit,
    })
    bridge.activity({
      kind: 'plan',
      revision: plan.state.revision,
      items: plan.state.items.map(item => ({ ...item })),
      awaitingUser: false,
    })
    return toolContent(plan, `Plan revision ${plan.state.revision} updated. Status is model-reported, not independent verification.`)
  }

  function claim(agent, turn) {
    if (disposed || !Number.isSafeInteger(turn) || !agent?.session) return
    const sessionId = String(agent.session.id)
    if (active?.key === turnKey(sessionId, turn)) {
      pendingTurnId = null
      pendingMarathon = false
      pendingSeed = null
      return
    }
    if (active) {
      if (active.marathon || active.seeded || active.planCalls > 0) {
        log('plan.mode.ended', { turnId: active.turnId, reason: 'superseded' })
      }
      active = null
    }
    const turnId = pendingTurnId ?? `turn-${turn}`
    const marathon = pendingMarathon
    const seed = pendingSeed
    pendingTurnId = null
    pendingMarathon = false
    pendingSeed = null
    let state = createPlanState()
    let seeded = false
    if (seed !== null) {
      const seededState = seedPlanState(seed)
      if (seededState === null) {
        log('plan.seed.rejected', { turnId, sessionId, turn }, 'warn')
      } else {
        state = seededState
        seeded = true
        // V4 (§3.5, G1): the seed becomes visible — emit ONE plan activity so the
        // ledger and planTurnSnapshot see the armed seed at turn start (open-flat
        // can fire on continuation wander). A rejected seed emits nothing (above),
        // so ledger and model see the same empty plan. awaitingUser:false; the
        // seeded flag distinguishes it from a model browser_plan update.
        bridge.activity({
          kind: 'plan',
          revision: state.revision,
          items: state.items.map(item => ({ ...item })),
          awaitingUser: false,
          seeded: true,
        })
      }
    }
    active = {
      key: turnKey(sessionId, turn),
      turnId,
      sessionId,
      turn,
      agent,
      marathon,
      state,
      seeded,
      callIds: new Set(),
      planCalls: 0,
      nonPlanResults: 0,
      waitingForUser: false,
      finalOutcome: null,
    }
    if (marathon || seeded) {
      log('plan.mode.started', {
        turnId,
        sessionId,
        turn,
        revision: state.revision,
        seeded,
        ...(marathon ? {} : { mode: 'normal' }),
      })
    }
  }

  function forTurn(sessionId, turn) {
    return active?.key === turnKey(sessionId, turn) ? active : null
  }

  function observeToolCall(session, data) {
    if (!Number.isSafeInteger(data?.turn)) return
    const plan = forTurn(session?.id, data.turn)
    if (!plan || data.name !== BROWSER_PLAN_TOOL.name || typeof data.callId !== 'string') return
    plan.callIds.add(data.callId)
    plan.planCalls += 1
  }

  function observeToolResult(session, data) {
    if (!Number.isSafeInteger(data?.turn)) return
    const plan = forTurn(session?.id, data.turn)
    if (!plan) return
    const id = callId(data)
    if (typeof id === 'string' && plan.callIds.delete(id)) return
    plan.nonPlanResults += 1
    const result = recordPlanActivity(plan.state)
    plan.state = result.state
    if (!result.reminder) return
    log('plan.stale', {
      turnId: plan.turnId,
      sessionId: plan.sessionId,
      turn: plan.turn,
      revision: result.reminder.revision,
      reminder: result.reminder.reminder,
      openItemCount: result.reminder.openItemCount,
    }, 'warn')
    queueMicrotask(() => {
      if (disposed || active !== plan) return
      try {
        plan.agent.steer(runtimeMessage(result.reminder.text, 'Stale plan reminder'))
      } catch (error) {
        log('plan.stale.error', {
          turnId: plan.turnId,
          message: error instanceof Error ? error.message : String(error),
        }, 'warn')
      }
    })
  }

  function stopping({ agent, turn, signal, awaitingUser = false }) {
    const plan = forTurn(agent?.session?.id, turn)
    if (!plan) return false
    if (!plan.marathon && !plan.seeded && plan.planCalls === 0 && plan.state.revision === 0) return false
    // M2 seeded-but-untouched rule: a carried plan must not hijack an unrelated
    // quick question. When the plan was seeded, the model made no browser_plan
    // call, and the turn had zero non-plan tool results, allow the answer with
    // outcome not-assessed. Any tool activity makes the ordinary nudge apply.
    if (plan.seeded && plan.planCalls === 0 && plan.nonPlanResults === 0
      && signal?.aborted !== true && !plan.waitingForUser && awaitingUser !== true) {
      plan.finalOutcome = 'not-assessed'
      log('plan.final', {
        turnId: plan.turnId,
        sessionId: plan.sessionId,
        turn,
        action: 'allow',
        reason: 'seeded-untouched',
        outcome: 'not-assessed',
        revision: plan.state.revision,
        completionNudges: 0,
      })
      return false
    }
    const decision = decidePlanFinalAnswer(plan.state, {
      aborted: signal?.aborted === true,
      userInputNeeded: plan.waitingForUser || (awaitingUser === true && plan.state.items.length > 0),
    })
    plan.state = decision.state
    plan.finalOutcome = decision.outcome
    log('plan.final', {
      turnId: plan.turnId,
      sessionId: plan.sessionId,
      turn,
      action: decision.action,
      reason: decision.reason,
      outcome: decision.outcome,
      revision: plan.state.revision,
      completionNudges: decision.completionNudges,
    }, decision.outcome === 'unfinished' ? 'warn' : 'info')
    if (decision.action !== 'nudge') return decision.action === 'ask_user' || decision.outcome === 'aborted'
    try {
      agent.steer(runtimeMessage(decision.message, 'Unfinished plan'))
    } catch (error) {
      log('plan.final.error', {
        turnId: plan.turnId,
        message: error instanceof Error ? error.message : String(error),
      }, 'warn')
    }
    return true
  }

  function endTurn(session, turn, data) {
    const plan = forTurn(session?.id, turn)
    if (!plan) return
    if (plan.marathon || plan.seeded || plan.planCalls > 0 || plan.state.revision > 0) {
      const summary = summarizePlan(plan.state)
      const outcome = plan.finalOutcome ?? (summary.counts.open > 0
        ? 'unfinished'
        : summary.total === 0
          ? 'not-assessed'
          : summary.counts.blocked > 0 ? 'blocked' : 'reported-complete')
      if (isRecord(data)) {
        data.planOutcome = outcome
        data.planRevision = plan.state.revision
        data.planCounts = { ...summary.counts }
      }
      log('plan.mode.ended', {
        turnId: plan.turnId,
        sessionId: plan.sessionId,
        turn,
        outcome,
        revision: plan.state.revision,
        counts: summary.counts,
        ...(plan.marathon ? {} : { mode: 'normal' }),
      }, outcome === 'unfinished' ? 'warn' : 'info')
    }
    if (active === plan) active = null
  }

  function dispose() {
    disposed = true
    pendingTurnId = null
    pendingMarathon = false
    pendingSeed = null
    active = null
    if (!toolUnregister) return
    try {
      toolUnregister()
    } catch (error) {
      log('plan.mode.cleanup_error', {
        message: error instanceof Error ? error.message : String(error),
      }, 'warn')
    }
    toolUnregister = null
  }

  /** True while a Marathon turn, a seeded plan, or a model-written plan is in play. */
  function isActive() {
    return active !== null && (active.marathon === true || active.seeded === true || active.planCalls > 0)
  }

  return Object.freeze({
    setMode,
    isActive,
    claim,
    observeToolCall,
    observeToolResult,
    stopping,
    endTurn,
    dispose,
  })
}
