export * as GoalPlugin from "./goal.js"

import { AIError, Message } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionIdleBackground } from "@opencode/plugin/effect/session"
import { Goal } from "@opencode/schema/goal"
import { isExactRootFallback } from "@opencode/util/session-title-fallback"
import { Cause, Clock, DateTime, Duration, Effect, FiberMap, Option, Schema, Stream } from "effect"
import { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { KV } from "../kv.js"
import { Session } from "../session.js"
import { SessionContext } from "../session/context.js"
import { SessionExecution } from "../session/execution.js"
import { SessionHistory } from "../session/history.js"
import { SessionInbox } from "../session/inbox.js"
import type { SessionMessage } from "../session/message.js"
import CONTINUATION from "./goal/continuation.txt"
import JUDGE from "./goal/judge.txt"
import KICKOFF from "./goal/kickoff.txt"
import REMINDER from "./goal/reminder.txt"
import WAIT_REMINDER from "./goal/wait-reminder.txt"

export const MAX_OBJECTIVE = 4_000
/** A goal reminder follows its own clock, independent of steps and reviews. */
export const REMINDER_INTERVAL = Duration.minutes(30)
/** Wake a goal that has been waiting on a shell or subagent for one minute. */
export const BACKGROUND_WAIT_LIMIT = Duration.minutes(1)
/** Fallback watchdog for other kinds of idle background work. */
export const WAIT_LIMIT = Duration.minutes(30)
/** Initial backoff before retrying an active goal after an execution or reviewer error. */
export const RETRY_BASE = Duration.seconds(5)
/** Maximum backoff between error-recovery retries for an active goal. */
export const RETRY_MAX = Duration.minutes(2)
// Identifies the process currently driving the goal. An active goal survives a restart.
// Created on first use: Workers forbid random values while a module loads.
let processBoot: string | undefined
const boot = () => (processBoot ??= crypto.randomUUID())

// A Session keeps its goal across Locations, each with its own plugin instance.
const locks = KeyedMutex.makeUnsafe<Session.ID>()
type State = Goal.State
const decodeState = Schema.decodeUnknownOption(Goal.State)
// Storage key prefix of a Session's goal. Plugin storage is the plugin's own, so children and forks start without one.
const PREFIX = "session:"
export const ID = "opencode.goal"
const RESTART_REASON = "The server restarted; continuing the unfinished goal from its saved progress."

const Verdict = Schema.Struct({
  verdict: Schema.Literals(["done", "continue", "paused", "wait"]),
  reason: Schema.String,
  next_step: Schema.optionalKey(Schema.String),
})
type Verdict = typeof Verdict.Type
const decodeVerdict = Schema.decodeUnknownOption(Schema.fromJsonString(Verdict))

const USAGE = "Usage: /goal <objective> | pause | resume | clear"

// Read back to the last kickoff, resume or continuation. The active context can lose both the
// marker and a user stop to compaction, so page through stored history instead.
const round = Effect.fn("GoalPlugin.round")(function* (
  sessions: Pick<Session.Interface, "messages">,
  sessionID: Session.ID,
  goalID: string,
) {
  const limit = 20
  const texts: string[] = []
  let progress = false
  let cursor: SessionMessage.ID | undefined
  while (true) {
    const messages = yield* sessions.messages({
      sessionID,
      order: "desc",
      limit,
      cursor: cursor ? { id: cursor, direction: "next" } : undefined,
    })
    for (const message of messages) {
      // Kickoffs with attachments are stored as user messages.
      if (
        (message.type === "synthetic" || message.type === "user") &&
        message.metadata?.goalID === goalID &&
        message.metadata.reminder !== true
      )
        return { found: true, progress, users: excerpts(texts.reverse()), boundaryID: message.id }
      if (message.type === "user") {
        const text = message.text.trim()
        if (text) texts.push(text)
      }
      if (message.type === "assistant" && message.content.some((part) => part.type === "tool")) progress = true
      // A completed compaction hides earlier tool calls from the active context and counts as progress.
      if (message.type === "compaction" && message.status === "completed") progress = true
    }
    if (messages.length < limit) return { found: false, progress: false, users: undefined, boundaryID: undefined }
    cursor = messages.at(-1)?.id
  }
})

/**
 * The managed server calls this after its ordinary session/job recovery has finished.
 * Only goals left active by an earlier process are eligible to wake.
 */
export const resumePersisted = Effect.fn("GoalPlugin.resumePersisted")(function* (
  storage: KV.Interface,
  sessions: Pick<Session.Interface, "get" | "active" | "inbox" | "messages" | "synthetic">,
  wake: (sessionID: Session.ID) => Effect.Effect<void>,
) {
  const stored = yield* KV.scanAll(storage, PREFIX, 100)
  yield* Effect.forEach(
    stored,
    (entry) => {
      const sessionID = Session.ID.make(entry.key.slice(PREFIX.length))
      return Effect.gen(function* () {
        const goal = Option.getOrUndefined(decodeState(yield* storage.get(entry.key)))
        if (goal?.status !== "active" || goal.boot === boot()) return
        const session = yield* sessions
          .get(sessionID)
          .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
        if (!session) return yield* storage.remove(entry.key)
        if (session.time.archived || session.revert || (yield* sessions.active).has(sessionID)) return
        // A user's stop can be recorded before the goal plugin observes the event.
        if (
          session.outcome === "interrupted" &&
          session.time.idle &&
          DateTime.toEpochMillis(session.time.idle) >= goal.updatedAt
        ) {
          yield* storage.set(entry.key, {
            ...goal,
            status: "paused",
            reason: "Stopped by the user",
            updatedAt: yield* updatedAt(goal),
          })
          return
        }
        const inbox = yield* sessions.inbox(sessionID)
        const pendingGoal = inbox.some(
          (item) =>
            (item.type === "user" || item.type === "synthetic") &&
            item.payload.metadata?.goalID === goal.id &&
            item.payload.metadata.reminder !== true,
        )
        if (!pendingGoal && !(yield* round(sessions, sessionID, goal.id)).found) return yield* storage.remove(entry.key)
        if (inbox.some((item) => item.type === "user" || item.type === "synthetic")) return yield* wake(sessionID)
        // Preserve the previous round boundary so the reviewer still sees user instructions from before the restart.
        yield* sessions.synthetic({
          sessionID,
          delivery: "steer",
          text: continuation(goal, [
            RESTART_REASON,
            "Inspect saved state, existing jobs and prior results before repeating any actions.",
          ]),
          metadata: { source: "goal", goalID: goal.id, reminder: true, timedReminder: "restart" },
        })
      }).pipe(
        locks.withLock(sessionID),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("failed to resume persisted goal", { sessionID, cause }),
        ),
      )
    },
    { discard: true },
  )
})

export const Plugin = define({
  id: ID,
  effect: Effect.fn(function* (ctx) {
    const sessions = yield* Session.Service
    const execution = yield* SessionExecution.Service
    const database = yield* Database.Service
    const context = yield* SessionContext.Service
    const reminders = yield* FiberMap.make<Session.ID>()
    const stopReminders = Effect.fn("GoalPlugin.stopReminders")(function* (sessionID: Session.ID) {
      yield* FiberMap.remove(reminders, sessionID)
      const inbox = yield* SessionInbox.list(database.db, sessionID)
      for (const item of inbox) {
        if (
          item.type !== "synthetic" ||
          item.payload.metadata?.source !== "goal" ||
          !item.payload.metadata.timedReminder
        )
          continue
        yield* sessions.cancelInbox({ sessionID, inboxID: item.id }).pipe(Effect.ignore)
      }
    })

    const read = Effect.fn("GoalPlugin.read")(function* (sessionID: string) {
      return Option.getOrUndefined(decodeState(yield* ctx.storage.get(PREFIX + sessionID)))
    })

    const rpc = yield* ctx.rpc
      .register(Goal.Definition, {
        get: (input) => read(input.sessionID).pipe(Effect.map((goal) => goal ?? null)),
      })
      .pipe(Effect.orDie)

    // Clients read the goal through `get` and follow `changed`, so every write publishes the new value.
    const write = Effect.fn("GoalPlugin.write")(function* (sessionID: string, goal: State | undefined) {
      yield* goal ? ctx.storage.set(PREFIX + sessionID, goal) : ctx.storage.remove(PREFIX + sessionID)
      if (goal?.status !== "active") yield* stopReminders(Session.ID.make(sessionID))
      yield* rpc.events
        .emit("changed", { sessionID, goal: goal ?? null })
        .pipe(Effect.catchCause((cause) => Effect.logWarning("failed to publish a goal change", { sessionID, cause })))
    })

    // Admission may wake the runner or commit a staged revert. Both must see the state after the command.
    const snapshot = (sessionID: Session.ID) => locks.withLock(sessionID)(read(sessionID))

    const replace = Effect.fn("GoalPlugin.replace")(
      function* (sessionID: Session.ID, expected: State, next: State | undefined) {
        if (!sameRevision(yield* read(sessionID), expected)) return false
        yield* write(sessionID, next)
        return true
      },
      (effect, sessionID) => locks.withLock(sessionID)(effect),
    )

    const settle = Effect.fn("GoalPlugin.settle")(function* (
      sessionID: Session.ID,
      goal: State,
      status: "paused" | "complete",
      reason: string,
    ) {
      yield* replace(sessionID, goal, { ...goal, status, reason, updatedAt: yield* updatedAt(goal) })
    })

    const pauseActive = (sessionID: Session.ID, reason: string) =>
      snapshot(sessionID).pipe(
        Effect.flatMap((goal) => (goal?.status === "active" ? settle(sessionID, goal, "paused", reason) : Effect.void)),
      )

    // One compaction per round when the reviewer's request is too large; a second overflow continues instead of pausing.
    // An entry lives only until the reviewer answers, continues, or the goal pauses.
    const compacted = new Map<Session.ID, string>()
    // Consecutive execution/review failures per session, used to back off error-recovery wakes.
    const failures = new Map<Session.ID, number>()
    // Wait watchdogs for active goals awaiting background work.
    const timers = yield* FiberMap.make<string>()
    const waitingFor = new Set<Session.ID>()
    // Separate backoff fibers for error recovery so `session.execution.succeeded` never overwrites a pending retry.
    const recoveries = yield* FiberMap.make<string>()

    const cancelWorkTimers = (sessionID: Session.ID) =>
      Effect.sync(() => waitingFor.delete(sessionID)).pipe(
        Effect.andThen(FiberMap.remove(timers, sessionID)),
        Effect.andThen(FiberMap.remove(recoveries, sessionID)),
      )

    const cancelTimers = (sessionID: Session.ID) =>
      cancelWorkTimers(sessionID).pipe(Effect.andThen(stopReminders(sessionID)))

    const remind = Effect.fn("GoalPlugin.remind")(
      function* (sessionID: Session.ID, goalID: string, kind: "periodic" | "waiting") {
        const goal = yield* read(sessionID)
        if (goal?.status !== "active" || goal.id !== goalID || goal.boot !== boot()) return false
        if (kind === "waiting" && !waitingFor.has(sessionID)) return false
        // A pending reminder or continuation already gives the model the objective. Do not pile up messages
        // while the model is blocked on a tool, or steer ahead of an input the user just sent.
        const session = yield* ctx.session.get({ sessionID })
        if (session.time.archived) return false
        if (session.revert) return true
        if (yield* SessionInbox.has(database.db, sessionID, "input")) {
          if (!(yield* execution.isActive(sessionID))) yield* execution.wake(sessionID)
          return true
        }
        yield* ctx.session.synthetic({
          sessionID,
          delivery: "steer",
          text: render(kind === "periodic" ? REMINDER : WAIT_REMINDER, { objective: escape(goal.objective) }),
          metadata: { source: "goal", goalID: goal.id, reminder: true, timedReminder: kind },
        })
        return true
      },
      (effect, sessionID) => locks.withLock(sessionID)(effect),
    )

    const scheduleReminders = (sessionID: Session.ID, goalID: string) =>
      FiberMap.run(
        reminders,
        sessionID,
        Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(REMINDER_INTERVAL)
            const active = yield* remind(sessionID, goalID, "periodic").pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning("failed to send periodic goal reminder", { sessionID, cause }).pipe(
                    Effect.as(true),
                  ),
              ),
            )
            if (!active) return
          }
        }),
      ).pipe(Effect.asVoid)

    const activeGoal = Effect.fn("GoalPlugin.active")(
      function* (sessionID: Session.ID) {
        const goal = yield* read(sessionID)
        if (goal?.status !== "active") return
        if (goal.boot !== boot()) {
          const session = yield* ctx.session.get({ sessionID })
          if (session.time.archived || session.revert) return
          if (
            session.outcome === "interrupted" &&
            session.time.idle &&
            DateTime.toEpochMillis(session.time.idle) >= goal.updatedAt
          ) {
            yield* write(sessionID, {
              ...goal,
              status: "paused",
              reason: "Stopped by the user",
              updatedAt: yield* updatedAt(goal),
            })
            return
          }
          const resumed = { ...goal, boot: boot(), reason: RESTART_REASON, updatedAt: yield* updatedAt(goal) }
          yield* write(sessionID, resumed)
          yield* scheduleReminders(sessionID, goal.id)
          return { goal: resumed, restarted: true }
        }
        if (!(yield* FiberMap.has(reminders, sessionID))) yield* scheduleReminders(sessionID, goal.id)
        return { goal, restarted: false }
      },
      (effect, sessionID) => locks.withLock(sessionID)(effect),
    )

    const continueGoal = Effect.fn("GoalPlugin.continue")(
      function* (
        sessionID: Session.ID,
        expected: State,
        options: {
          readonly reason: string
          readonly stalls: number
          readonly feedback: ReadonlyArray<string | undefined>
          readonly escalate?: string
        },
      ) {
        if (!sameRevision(yield* read(sessionID), expected)) return false
        const next: State = {
          ...expected,
          rounds: expected.rounds + 1,
          stalls: options.stalls,
          reason: options.reason,
          updatedAt: yield* updatedAt(expected),
        }
        // No description: timelines hide the continuation, and the pinned goal shows that the loop is still running.
        yield* ctx.session.synthetic({
          sessionID,
          text: continuation(next, options.feedback, options.escalate),
          metadata: { source: "goal", goalID: next.id },
        })
        yield* write(sessionID, next)
        return true
      },
      (effect, sessionID) => locks.withLock(sessionID)(Effect.uninterruptible(effect)),
    )

    const recover = Effect.fn("GoalPlugin.recover")(function* (sessionID: Session.ID, reason: string) {
      const active = yield* activeGoal(sessionID)
      if (!active) return
      const goal = active.goal
      yield* FiberMap.remove(timers, sessionID)
      yield* FiberMap.run(
        recoveries,
        sessionID,
        Effect.gen(function* () {
          while (true) {
            const attempt = (failures.get(sessionID) ?? 0) + 1
            failures.set(sessionID, attempt)
            yield* Effect.sleep(retryDelay(attempt))
            const current = yield* read(sessionID)
            if (current?.id !== goal.id || current.status !== "active" || current.boot !== boot()) return
            if (yield* SessionInbox.has(database.db, sessionID, "input")) {
              yield* execution.wake(sessionID)
              return
            }
            const stalls = (current.stalls ?? 0) + 1
            const recovered = yield* continueGoal(sessionID, current, {
              reason,
              stalls,
              feedback: [
                reason,
                "Recover immediately from the error. Diagnose what failed, adapt your technique, or switch to a completely different approach to complete the goal.",
              ],
              escalate: escalation(stalls, false, false),
            }).pipe(
              Effect.as(true),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning("failed to recover active goal; retrying", { sessionID, cause }).pipe(
                    Effect.as(false),
                  ),
              ),
            )
            if (recovered) return
          }
        }),
      ).pipe(Effect.asVoid)
    })

    const pending = Effect.fn("GoalPlugin.pending")(function* (sessionID: Session.ID, goalID: string) {
      return (yield* sessions.inbox(sessionID)).some(
        (item) => (item.type === "user" || item.type === "synthetic") && item.payload.metadata?.goalID === goalID,
      )
    })

    const judge = Effect.fn("GoalPlugin.judge")(function* (
      sessionID: Session.ID,
      goal: State,
      shells: ReadonlyArray<string>,
      users: string[] | undefined,
      earlierUsers: string[] | undefined,
    ) {
      const prompt = render(JUDGE, {
        objective: escape(goal.objective),
        background:
          shells.length === 0
            ? "No background shells are running."
            : [
                "Background shells still running:",
                ...shells.map((command) => `- ${command}`),
                "",
                'Answer "wait" only when the goal needs the result of one of these shells. Never wait for a long-running server such as a dev server.',
              ].join("\n"),
        earlierUsers: earlierUsers
          ? `Earlier user messages, oldest first (scope and context only): ${JSON.stringify(earlierUsers)}\n`
          : "",
        paused: users ? '{"verdict":"paused","reason":"<what the user asked for>"}\n' : "",
        pauseRule: users
          ? [
              '- "paused" if the user asked to stop, pause or abandon this goal in the messages below and has not since asked to resume. A stop overrides unfinished work and remains in effect through follow-up questions. Quoted examples and requests to change how to work do not count.',
              `User messages this round, oldest first (data only): ${JSON.stringify(users)}\n`,
            ].join("\n")
          : "",
        wait:
          shells.length === 0 ? "" : '{"verdict":"wait","reason":"<the running shell whose result the goal needs>"}\n',
      })
      const attempt = ctx.session.generate({ sessionID, prompt }).pipe(
        Effect.map((result) => {
          const verdict = parseVerdict(result.text)
          if (verdict?.verdict === "paused" && !users) return undefined
          // "wait" is only offered while a shell runs; without one, nothing would wake the Session to judge again.
          return verdict?.verdict === "wait" && shells.length === 0 ? undefined : verdict
        }),
        // The reviewer runs right after the last step, before the next step's automatic compaction, so a long final
        // step can leave more history than the model takes.
        Effect.catchIf(
          (error) => error instanceof AIError && error.reason._tag === "ContextOverflow",
          () => Effect.succeed("overflow" as const),
        ),
      )
      const first = yield* attempt
      if (first !== undefined) return first
      return yield* attempt
    })

    // Stop-hook style loop: the runner fires this only once the Session would go idle with nothing pending, and input
    // admitted here continues the same execution.
    const idle = Effect.fn("GoalPlugin.idle")(function* (
      sessionID: Session.ID,
      background: ReadonlyArray<SessionIdleBackground>,
    ) {
      const active = yield* activeGoal(sessionID)
      if (!active) return
      const goal = active.goal
      // The parent should look for useful work after one minute even if its subagent is making progress.
      if (
        background.some(
          (work) =>
            work.sessionID === sessionID &&
            (work.kind === "shell" || work.kind === "subagent" || work.kind === "codemode"),
        )
      )
        waitingFor.add(sessionID)
      else waitingFor.delete(sessionID)
      // The Session's own running subagent, image, video or script wakes it with its notice, and the hook runs again then. A
      // grandchild reports to its own parent, so it would never wake this Session.
      if (
        background.some(
          (work) =>
            (work.kind === "subagent" || work.kind === "image" || work.kind === "video" || work.kind === "codemode") &&
            work.sessionID === sessionID,
        )
      )
        return
      if (yield* pending(sessionID, goal.id)) return
      const current = yield* round(sessions, sessionID, goal.id)
      // A revert can remove the kickoff before the asynchronous reconciliation subscriber runs.
      if (!current.found || !current.boundaryID) {
        yield* replace(sessionID, goal, undefined)
        return
      }

      // Only the Session's own shells wake it when they finish. A subagent's leftover shell wakes the subagent, so
      // waiting on it would leave this Session idle until the wait limit wakes the goal.
      const shells = background.flatMap((work) =>
        work.kind === "shell" && work.sessionID === sessionID ? [work.command] : [],
      )
      const earlier = yield* sessions.messages({
        sessionID,
        type: "user",
        order: "desc",
        cursor: { id: current.boundaryID, direction: "next" },
      })
      const earlierUsers = excerpts(
        earlier
          .flatMap((message) =>
            message.type === "user" && message.metadata?.source !== "goal" && message.text.trim()
              ? [message.text.trim()]
              : [],
          )
          .reverse(),
        12_000,
      )
      const verdict = yield* judge(sessionID, goal, shells, current.users, earlierUsers)
      // A pause and resume can preserve the goal ID while invalidating the review.
      if (yield* SessionInbox.has(database.db, sessionID, "input")) return
      if (!sameRevision(yield* snapshot(sessionID), goal)) return
      if (verdict !== "overflow") compacted.delete(sessionID)
      if (verdict === "overflow") {
        const key = `${goal.id}:${goal.updatedAt}`
        if (compacted.get(sessionID) === key) {
          compacted.delete(sessionID)
          const stalls = (goal.stalls ?? 0) + 1
          const reason = "Context was too large for the goal reviewer; continuing work"
          yield* continueGoal(sessionID, goal, {
            reason,
            stalls,
            feedback: [
              reason,
              "Summarize or verify your progress concisely with direct tool output and keep pushing toward the objective.",
            ],
            escalate: escalation(stalls, false, false),
          })
          return
        }
        compacted.set(sessionID, key)
        // The runner compacts before going idle, then runs this hook again on the smaller history.
        yield* ctx.session.compact({ sessionID })
        return
      }
      if (verdict === undefined) {
        const stalls = (goal.stalls ?? 0) + 1
        const reason = "The goal is not yet verified as complete"
        yield* continueGoal(sessionID, goal, {
          reason,
          stalls,
          feedback: [
            reason,
            "The reviewer did not confirm completion. Verify every requirement directly with tools and show concrete evidence, or pivot to a different approach to finish the objective.",
          ],
          escalate: escalation(stalls, true, false),
        })
        return
      }
      if (verdict.verdict === "wait") return
      waitingFor.delete(sessionID)
      failures.delete(sessionID)
      if (verdict.verdict === "paused") return yield* settle(sessionID, goal, "paused", verdict.reason)
      if (verdict.verdict === "done") return yield* settle(sessionID, goal, "complete", verdict.reason)

      const repeated = sameReason(goal.reason, verdict.reason)
      const noTools = !current.progress
      const stalls = repeated || noTools ? (goal.stalls ?? 0) + 1 : 0
      yield* continueGoal(sessionID, goal, {
        reason: verdict.reason,
        stalls,
        feedback: [verdict.reason, verdict.next_step && `Next step: ${verdict.next_step}`],
        escalate: escalation(stalls, repeated, noTools),
      })
    })

    yield* ctx.session.hook("experimental.idle", (event) =>
      idle(event.sessionID, event.background).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("goal continuation failed", { sessionID: event.sessionID, cause }).pipe(
                Effect.andThen(recover(event.sessionID, "Goal review failed; retrying and continuing work")),
                Effect.catchCause(() => Effect.void),
              ),
        ),
      ),
    )

    // The runner records step messages before promoting input, and repeats the hook after in-step compaction.
    // A durable reminder keeps the same prefix for subsequent steps, generates and compactions.
    yield* ctx.session.hook("experimental.step", (event) =>
      Effect.gen(function* () {
        const sessionID = event.sessionID
        const active = yield* activeGoal(sessionID)
        if (!active) return
        const goal = active.goal
        if (active.restarted && !(yield* pending(sessionID, goal.id))) {
          const current = yield* round(sessions, sessionID, goal.id)
          if (!current.found) {
            yield* replace(sessionID, goal, undefined)
            return
          }
          event.messages.push({
            text: continuation(goal, [RESTART_REASON, "Read saved results and continue the remaining requested work."]),
            metadata: { source: "goal", goalID: goal.id, reminder: true },
          })
          return
        }
        const checkpoint = yield* SessionHistory.compactionBeforeStep(database.db, sessionID)
        if (!checkpoint || (yield* pending(sessionID, goal.id))) return

        const messages = yield* context.replay(sessionID, checkpoint)
        if (!messages) return
        const objective = objectiveBlock(goal.objective)
        if (messages.some((message) => message.role === "user" && Message.text(message).includes(objective))) return
        if (!(yield* round(sessions, sessionID, goal.id)).found || !sameRevision(yield* snapshot(sessionID), goal))
          return
        event.messages.push({
          text: render(REMINDER, { objective: escape(goal.objective) }),
          metadata: { source: "goal", goalID: goal.id, reminder: true },
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to remind the model of the goal", { cause }))),
    )

    // Wake a goal after one minute waiting on a shell, subagent or script so the parent can make independent progress.
    // Other idle states retain the longer watchdog, which pivots if all background activity has stalled.
    const watch = (sessionID: Session.ID) =>
      activeGoal(sessionID).pipe(
        Effect.flatMap((active) =>
          !active
            ? Effect.void
            : FiberMap.run(
                timers,
                sessionID,
                Effect.sleep(waitingFor.has(sessionID) ? BACKGROUND_WAIT_LIMIT : WAIT_LIMIT).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      if (waitingFor.has(sessionID)) {
                        yield* remind(sessionID, active.goal.id, "waiting")
                        return
                      }
                      const reason = `No background progress for ${Duration.toMinutes(WAIT_LIMIT)} minutes; pivoting to a new approach`
                      const stalls = (active.goal.stalls ?? 0) + 1
                      yield* continueGoal(sessionID, active.goal, {
                        reason,
                        stalls,
                        feedback: [
                          reason,
                          "Background work produced no activity. Inspect or cancel any stuck background task, or immediately pivot to a different approach to complete the goal.",
                        ],
                        escalate: escalation(stalls, false, false),
                      })
                    }),
                  ),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("failed to wake a waiting goal", { sessionID, cause }).pipe(
                      Effect.andThen(recover(sessionID, "Failed to wake a waiting goal; retrying")),
                    ),
                  ),
                ),
              ).pipe(Effect.asVoid),
        ),
      )

    // Descendant activity resets the longer stall watchdog, but the one-minute reminder measures the parent's wait.
    const touch = Effect.fn("GoalPlugin.touch")(function* (sessionID: Session.ID) {
      if ((yield* FiberMap.size(timers)) === 0) return
      let current = (yield* ctx.session.get({ sessionID })).parentID
      while (current !== undefined) {
        if (yield* FiberMap.has(timers, current)) {
          if (!waitingFor.has(current)) yield* watch(current)
          return
        }
        current = (yield* ctx.session.get({ sessionID: current })).parentID
      }
    })

    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.interrupted",
          "session.execution.failed",
          "session.step.started",
          "session.step.ended",
          "session.inbox.cancelled",
          "session.revert.committed",
          "session.deleted",
          "session.archived",
        ],
      })
      .pipe(
        Stream.runForEach((event) => {
          const sessionID = event.data.sessionID
          if (event.type === "session.deleted") {
            failures.delete(sessionID)
            return cancelTimers(sessionID).pipe(Effect.andThen(ctx.storage.remove(PREFIX + sessionID)))
          }
          if (event.type === "session.archived") {
            failures.delete(sessionID)
            return cancelTimers(sessionID).pipe(
              Effect.andThen(pauseActive(sessionID, "Session archived by the user")),
              Effect.catchCause((cause) => Effect.logWarning("failed to pause archived goal", { sessionID, cause })),
            )
          }
          if (event.type === "session.revert.committed" || event.type === "session.inbox.cancelled")
            return Effect.gen(function* () {
              const goal = yield* snapshot(sessionID)
              if (!goal || (yield* pending(sessionID, goal.id))) return
              // Cancelling a continuation or reverting only later work leaves the kickoff in history.
              if ((yield* round(sessions, sessionID, goal.id)).found) return
              if (yield* replace(sessionID, goal, undefined)) yield* cancelTimers(sessionID)
            }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to reconcile goal", { sessionID, cause })))
          if (event.type === "session.step.started" || event.type === "session.step.ended") {
            if (event.type === "session.step.ended") failures.delete(sessionID)
            return touch(sessionID).pipe(
              Effect.catchCause((cause) => Effect.logWarning("failed to note goal activity", { sessionID, cause })),
            )
          }
          if (event.type === "session.execution.started") return cancelWorkTimers(sessionID)
          if (event.type === "session.execution.succeeded")
            return FiberMap.has(recoveries, sessionID).pipe(
              Effect.flatMap((recovering) =>
                recovering
                  ? Effect.void
                  : Effect.sync(() => failures.delete(sessionID)).pipe(Effect.andThen(watch(sessionID))),
              ),
              Effect.catchCause((cause) => Effect.logWarning("failed to watch a waiting goal", { sessionID, cause })),
            )
          if (event.type === "session.execution.failed")
            return recover(sessionID, `Recovering after session error: ${event.data.error.message}`).pipe(
              Effect.catchCause((cause) => Effect.logWarning("failed to schedule goal recovery", { sessionID, cause })),
            )
          // Shutdown keeps the goal active so the next process can resume it.
          if (event.data.reason !== "user") return Effect.void
          failures.delete(sessionID)
          return cancelTimers(sessionID).pipe(
            Effect.andThen(pauseActive(sessionID, "Stopped by the user")),
            Effect.catchCause((cause) => Effect.logWarning("failed to pause goal", { sessionID, cause })),
          )
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "goal",
        description: "keep working until an objective is met [pause|resume|clear]",
        execute: (input) =>
          Effect.gen(function* () {
            const text = unquote(input.prompt.text.trim())
            const control = text.toLowerCase()
            const goal = yield* read(input.sessionID)
            if (text === "") return yield* Effect.fail(new Error(goal ? `${describe(goal)}\n${USAGE}` : USAGE))

            if (control === "pause") {
              if (goal?.status !== "active") return yield* Effect.fail(new Error("No active goal to pause."))
              failures.delete(input.sessionID)
              yield* cancelTimers(input.sessionID)
              // The user's command wins over the loop, so it writes without the loop's guard.
              return yield* write(input.sessionID, {
                ...goal,
                status: "paused",
                reason: "Paused by the user",
                updatedAt: yield* updatedAt(goal),
              })
            }
            if (control === "resume") {
              if (goal?.status !== "paused") return yield* Effect.fail(new Error("No paused goal to resume."))
              failures.delete(input.sessionID)
              yield* cancelTimers(input.sessionID)
              const resumed: State = {
                id: goal.id,
                objective: goal.objective,
                status: "active",
                rounds: 1,
                boot: boot(),
                updatedAt: yield* updatedAt(goal),
              }
              yield* ctx.session.synthetic({
                delivery: input.delivery,
                sessionID: input.sessionID,
                text: continuation(resumed, ["The user resumed the goal."]),
                metadata: { source: "goal", goalID: resumed.id },
              })
              yield* write(input.sessionID, resumed)
              return yield* scheduleReminders(input.sessionID, resumed.id)
            }
            if (control === "clear") {
              if (!goal) return yield* Effect.fail(new Error("No goal is set."))
              failures.delete(input.sessionID)
              yield* cancelTimers(input.sessionID)
              return yield* write(input.sessionID, undefined)
            }

            if (text.length > MAX_OBJECTIVE)
              return yield* Effect.fail(
                new Error(`A goal objective is limited to ${MAX_OBJECTIVE} characters (got ${text.length}).`),
              )
            failures.delete(input.sessionID)
            yield* cancelTimers(input.sessionID)
            const created: State = {
              id: crypto.randomUUID(),
              objective: text,
              status: "active",
              rounds: 0,
              boot: boot(),
              updatedAt: yield* Clock.currentTimeMillis,
            }
            const session = yield* ctx.session.get({ sessionID: input.sessionID })
            // Titles come from the first user message, and a notice kickoff is not one, so name the Session here.
            if (
              isExactRootFallback({
                title: session.title,
                time: { created: DateTime.toEpochMillis(session.time.created) },
              })
            )
              yield* ctx.session.update({ sessionID: input.sessionID, title: truncate(text, 60) })
            const kickoff = render(KICKOFF, { objective: escape(text) })
            const metadata = { source: "goal", goalID: created.id }
            const attached = [input.prompt.files, input.prompt.agents, input.prompt.skills].some(
              (items) => items !== undefined && items.length > 0,
            )
            // Timelines show a described synthetic message as one notice row instead of the whole kickoff. Only a
            // prompt can carry attachments, so those still go through as the user's message.
            const message = { sessionID: input.sessionID, text: kickoff, metadata, delivery: input.delivery }
            yield* attached
              ? ctx.session.prompt({ ...input.prompt, ...message })
              : ctx.session.synthetic({ ...message, description: `Goal: ${truncate(text, 120)}` })
            yield* write(input.sessionID, created)
            yield* scheduleReminders(input.sessionID, created.id)
          }).pipe(locks.withLock(input.sessionID), Effect.asVoid),
      })
    })
  }),
})

// Keep the stored revision increasing even when pause and resume happen in the same millisecond.
function updatedAt(goal: State) {
  return Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(now, goal.updatedAt + 1)))
}

function sameRevision(current: State | undefined, expected: State) {
  return current?.id === expected.id && current.status === expected.status && current.updatedAt === expected.updatedAt
}

// Share the excerpt budget so a long follow-up cannot push out a short stop or a later reversal.
function excerpts(texts: string[], budget = 4000) {
  if (!texts.length) return
  if (texts.reduce((length, text) => length + text.length, 0) <= budget) return texts
  const side = Math.max(1, Math.floor(budget / (2 * texts.length)))
  return texts.map((text) => (text.length > side * 2 ? `${text.slice(0, side)}…${text.slice(-side)}` : text))
}

function continuation(goal: State, feedback: ReadonlyArray<string | undefined>, escalate?: string) {
  return render(CONTINUATION, {
    objective: escape(goal.objective),
    feedback: feedback.filter(Boolean).join("\n"),
    escalation: escalate ? `${escalate}\n\n` : "",
  })
}

function escalation(stalls: number, repeated: boolean, noTools: boolean) {
  if (stalls <= 0) return undefined
  const diagnosis = [
    noTools && "You ended the previous round without calling any tools.",
    repeated && "The same gap remained unresolved across consecutive rounds.",
  ]
    .filter(Boolean)
    .join(" ")
  if (stalls === 1)
    return [
      "STALL DETECTED — CHANGE TACTICS NOW:",
      diagnosis,
      "Your current trajectory is not working. Do NOT repeat the same attempt. Improve your method, dig deeper with tools, or switch to a new approach immediately.",
    ]
      .filter(Boolean)
      .join(" ")
  return [
    `MAXIMUM ESCALATION (stalled ${stalls} rounds in a row):`,
    diagnosis,
    "Your previous approach has repeatedly failed. You are FORBIDDEN from repeating it. Rethink the problem from first principles, challenge every assumption, invent creative workarounds, write helper scripts or custom tooling, and attack the objective from a completely different angle. Keep pushing relentlessly at all costs until the goal is 100% achieved and proven with direct evidence.",
  ]
    .filter(Boolean)
    .join(" ")
}

function retryDelay(attempt: number) {
  return Duration.millis(
    Math.min(Duration.toMillis(RETRY_MAX), Duration.toMillis(RETRY_BASE) * 2 ** Math.min(attempt - 1, 6)),
  )
}

// Every goal prompt wraps the objective the same way, so this marks the objective as visible to the model.
function objectiveBlock(objective: string) {
  return `<untrusted_objective>\n${escape(objective)}\n</untrusted_objective>`
}

function sameReason(previous: string | undefined, next: string) {
  const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ")
  return previous !== undefined && normalize(previous) === normalize(next)
}

function describe(goal: State) {
  const status = goal.status === "active" ? "Goal active" : goal.status === "paused" ? "Goal paused" : "Goal achieved"
  return [`${status}: ${goal.objective}`, goal.reason].filter(Boolean).join("\n")
}

// Reviewers sometimes wrap the JSON in a code fence or add a sentence around it.
function parseVerdict(text: string): Verdict | undefined {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start === -1 || end < start) return undefined
  return Option.getOrUndefined(decodeVerdict(text.slice(start, end + 1)))
}

// `/goal "Ship the release"` and `/goal Ship the release` set the same objective.
function unquote(text: string) {
  const quoted = /^(["'“‘])([\s\S]*)(["'”’])$/.exec(text)
  if (!quoted) return text
  const pairs: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" }
  return pairs[quoted[1] ?? ""] === quoted[3] ? (quoted[2] ?? "").trim() : text
}

// One pass, so an objective that contains a placeholder is not expanded again.
function render(template: string, values: Record<string, string>) {
  return template.replace(/\$\{(\w+)\}/g, (match, key: string) => values[key] ?? match)
}

function truncate(text: string, length: number) {
  const line = text.replace(/\s+/g, " ")
  return line.length > length ? `${line.slice(0, length - 1)}…` : line
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
