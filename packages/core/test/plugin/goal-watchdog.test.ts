import { describe, expect } from "bun:test"
import { DateTime, Duration, Effect, Option, Queue, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import type { Plugin } from "@opencode/plugin/effect"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import type { SessionIdle } from "@opencode/plugin/effect/session"
import { Event } from "@opencode/schema/event"
import { Goal } from "@opencode/schema/goal"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import type { SessionEvent } from "@opencode/core/session/event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "../fixture/location"
import { offlineModels } from "../fixture/models"
import { testEffect } from "../lib/effect"
import { host } from "./host"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, SessionExecution.node, Database.node, SessionContext.node]), [
    Location.node.replace(tempLocationLayer),
    offlineModels,
  ]),
)
const sessionID = Session.ID.make("ses_goal_watchdog")
// A subagent working for the goal Session, and the subagent's own subagent.
const child = Session.ID.make("ses_goal_watchdog_child")
const grandchild = Session.ID.make("ses_goal_watchdog_grandchild")
const unrelated = Session.ID.make("ses_goal_watchdog_unrelated")
const parents: Record<string, Session.ID | undefined> = { [child]: sessionID, [grandchild]: child }

type Execution = SessionEvent.Execution.Started | SessionEvent.Execution.Succeeded
type Watched =
  | Execution
  | SessionEvent.Execution.Failed
  | SessionEvent.Execution.Interrupted
  | SessionEvent.Step.Started
  | SessionEvent.Step.Ended

const execution = (type: Execution["type"]): Execution => ({
  id: Event.ID.create(),
  created: 0,
  durable: { aggregateID: sessionID, seq: Event.Seq.make(0), version: Event.Version.make(1) },
  type,
  data: { sessionID },
})

// SAFETY: the plugin reads only the type, sessionID, error.message, and reason of these events.
const failed = (message: string) =>
  ({
    type: "session.execution.failed",
    data: { sessionID, error: { message } },
  }) as unknown as SessionEvent.Execution.Failed

const interrupted = (reason: "user" | "shutdown") =>
  ({
    type: "session.execution.interrupted",
    data: { sessionID, reason },
  }) as unknown as SessionEvent.Execution.Interrupted

// SAFETY: the plugin reads only the type and Session ID of a step event.
const step = (
  stepSessionID: Session.ID,
  type: "session.step.started" | "session.step.ended" = "session.step.started",
) => ({ type, data: { sessionID: stepSessionID } }) as unknown as SessionEvent.Step.Started | SessionEvent.Step.Ended

/** Runs the goal plugin against stubbed domains: plugin storage in memory, and RPC that records what it publishes. */
const run = Effect.fnUntraced(function* (seed?: Goal.State) {
  const stored = new Map<string, Schema.Json>(seed ? [[`session:${sessionID}`, seed]] : [])
  const changed: unknown[] = []
  const synthetics: Array<{
    sessionID: string
    text: string
    description?: string
    metadata?: Record<string, unknown>
  }> = []
  let syntheticFailures = 0
  let idleHook: ((event: SessionIdle) => Effect.Effect<void>) | undefined
  const handlers: { get?: (input: { sessionID: string }) => Effect.Effect<Goal.State | null> } = {}
  const events = yield* Queue.unbounded<Watched>()
  const commands: CommandDefinition[] = []
  const info = (id: Session.ID) =>
    // SAFETY: the plugin reads only the id, parent, title and creation time of a Session.
    ({
      id,
      parentID: parents[id],
      title: "Release",
      time: { created: DateTime.makeUnsafe(0) },
    }) as unknown as Session.Info
  const session: Partial<Plugin.Context["session"]> = {
    // SAFETY: only the idle hook is exercised by this fixture.
    hook: ((name: string, callback: (event: SessionIdle) => Effect.Effect<void>) =>
      Effect.sync(() => {
        if (name === "experimental.idle") idleHook = callback
      })) as never,
    get: (input) => Effect.sync(() => info(input.sessionID)),
    update: () => Effect.void,
    synthetic: ((input: (typeof synthetics)[number]) =>
      Effect.suspend(() => {
        if (syntheticFailures > 0) {
          syntheticFailures--
          return Effect.fail(new Error("temporary synthetic admission failure"))
        }
        return Effect.sync(() => {
          synthetics.push(input)
        })
      })) as never,
  }
  yield* GoalPlugin.Plugin.effect(
    host({
      session,
      storage: {
        get: (key) => Effect.sync(() => stored.get(key)),
        set: (key, value) => Effect.sync(() => void stored.set(key, value)),
        remove: (key) => Effect.sync(() => void stored.delete(key)),
        scan: (options) =>
          Effect.sync(() => ({
            entries: [...stored].flatMap(([key, value]) => (key.startsWith(options.prefix) ? [{ key, value }] : [])),
          })),
      },
      rpc: Object.assign(
        () => {
          throw new Error("unused rpc.client")
        },
        {
          // SAFETY: the goal plugin registers one RPC, whose `get` handler and `changed` events these tests observe.
          register: ((_definition: unknown, registered: typeof handlers) =>
            Effect.sync(() => {
              handlers.get = registered.get
              return {
                dispose: Effect.void,
                events: { emit: (_name: string, data: unknown) => Effect.sync(() => void changed.push(data)) },
              }
            })) as never,
        },
      ),
      // SAFETY: the plugin only filters the stream by event type.
      event: { subscribe: () => Stream.fromQueue(events) as never },
      command: {
        list: () => Effect.die("unused command.list"),
        transform: (callback) =>
          Effect.sync(() => callback({ add: (definition) => void commands.push(definition) })) as never,
        reload: () => Effect.die("unused command.reload"),
      },
    }),
  )
  // Let the forked event watcher and startup sweep start.
  yield* Effect.yieldNow
  return {
    goal: () => Option.getOrUndefined(Schema.decodeUnknownOption(Goal.State)(stored.get(`session:${sessionID}`))),
    changed,
    synthetics,
    failNextSynthetic: () => {
      syntheticFailures++
    },
    ordinarySynthetics: () => synthetics.filter((item) => !item.metadata?.timedReminder),
    timedReminders: (kind: string) => synthetics.filter((item) => item.metadata?.timedReminder === kind),
    idle: (background: SessionIdle["background"]) =>
      idleHook?.({ sessionID, background }) ?? Effect.die("idle hook missing"),
    get: () => handlers.get?.({ sessionID }) ?? Effect.die("the goal RPC was not registered"),
    command: (text: string) =>
      Effect.forEach(commands, (definition) =>
        definition.execute({ sessionID, prompt: { text }, delivery: "steer" }).pipe(Effect.orDie),
      ),
    emit: (type: Execution["type"]) =>
      Queue.offer(events, execution(type)).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
    fail: (message: string) =>
      Queue.offer(events, failed(message)).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
    interrupt: (reason: "user" | "shutdown") =>
      Queue.offer(events, interrupted(reason)).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
    step: (stepSessionID: Session.ID, type: "session.step.started" | "session.step.ended" = "session.step.started") =>
      Queue.offer(events, step(stepSessionID, type)).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.andThen(Effect.yieldNow),
      ),
  }
})

describe("goal plugin waiting", () => {
  it.effect("advances the goal revision on pause and resume within one clock tick", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      const original = yield* plugin.get()
      yield* plugin.command("pause")
      const paused = yield* plugin.get()
      yield* plugin.command("resume")
      const resumed = yield* plugin.get()
      expect(paused!.updatedAt).toBeGreaterThan(original!.updatedAt)
      expect(resumed!.updatedAt).toBeGreaterThan(paused!.updatedAt)
      expect(resumed).toEqual(plugin.goal() ?? null)
    }),
  )

  it.effect("rearms a saved active goal when its execution resumes after a restart", () =>
    Effect.gen(function* () {
      const plugin = yield* run({
        id: "goal-earlier",
        objective: "Ship the release",
        status: "active",
        rounds: 1,
        maxRounds: 50,
        boot: "an-earlier-process",
        updatedAt: 0,
      })

      yield* plugin.idle([
        { kind: "subagent", sessionID, childSessionID: child, agent: "build", description: "finish CI" },
      ])
      expect(plugin.goal()).toMatchObject({
        status: "active",
        rounds: 1,
        reason: "The server restarted; continuing the unfinished goal from its saved progress.",
      })
      expect(plugin.goal()?.boot).not.toBe("an-earlier-process")
      yield* TestClock.adjust(GoalPlugin.REMINDER_INTERVAL)
      expect(plugin.timedReminders("periodic")).toHaveLength(1)
    }),
  )

  it.effect(
    "wakes a goal with a pivot continuation when it sits idle past the limit, and not while the Session keeps running",
    () =>
      Effect.gen(function* () {
        const plugin = yield* run()
        yield* plugin.command("Ship the release")
        expect(plugin.goal()).toMatchObject({ status: "active" })
        const initialSynthetics = plugin.ordinarySynthetics().length

        // Waiting on background work: the execution ended with the goal still active.
        yield* plugin.emit("session.execution.succeeded")
        yield* TestClock.adjust(Duration.subtract(GoalPlugin.WAIT_LIMIT, Duration.minutes(1)))
        // The background work reports: the Session runs again, which cancels the wait.
        yield* plugin.emit("session.execution.started")
        yield* TestClock.adjust(Duration.minutes(5))
        expect(plugin.goal()).toMatchObject({ status: "active", rounds: 0 })
        expect(plugin.ordinarySynthetics()).toHaveLength(initialSynthetics)

        yield* plugin.emit("session.execution.succeeded")
        yield* TestClock.adjust(GoalPlugin.WAIT_LIMIT)
        expect(plugin.goal()).toMatchObject({
          status: "active",
          rounds: 1,
          stalls: 1,
          reason: "No background progress for 30 minutes; pivoting to a new approach",
        })
        expect(plugin.ordinarySynthetics()).toHaveLength(initialSynthetics + 1)
        expect(plugin.ordinarySynthetics().at(-1)?.text).toContain("No background progress for 30 minutes")
      }),
  )

  it.effect("keeps waiting while a descendant Session keeps running steps, then wakes instead of pausing", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      const initialSynthetics = plugin.ordinarySynthetics().length
      yield* plugin.emit("session.execution.succeeded")

      // A subagent below the goal Session works past the limit; each of its steps restarts the wait.
      yield* TestClock.adjust(Duration.subtract(GoalPlugin.WAIT_LIMIT, Duration.minutes(1)))
      yield* plugin.step(child)
      yield* TestClock.adjust(Duration.subtract(GoalPlugin.WAIT_LIMIT, Duration.minutes(1)))
      yield* plugin.step(grandchild)
      yield* TestClock.adjust(Duration.subtract(GoalPlugin.WAIT_LIMIT, Duration.minutes(1)))
      expect(plugin.goal()).toMatchObject({ status: "active", rounds: 0 })
      expect(plugin.ordinarySynthetics()).toHaveLength(initialSynthetics)

      // Another Session's steps say nothing about this goal's work.
      yield* plugin.step(unrelated)
      yield* TestClock.adjust(Duration.minutes(2))
      expect(plugin.goal()).toMatchObject({
        status: "active",
        rounds: 1,
        stalls: 1,
        reason: "No background progress for 30 minutes; pivoting to a new approach",
      })
      expect(plugin.ordinarySynthetics()).toHaveLength(initialSynthetics + 1)
    }),
  )

  it.effect("reminds an active goal every 30 minutes across execution changes and stops on pause", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      yield* plugin.emit("session.execution.started")
      yield* TestClock.adjust(Duration.minutes(29))
      yield* plugin.step(sessionID, "session.step.ended")
      expect(plugin.timedReminders("periodic")).toHaveLength(0)
      yield* TestClock.adjust(Duration.minutes(1))
      expect(plugin.timedReminders("periodic")).toHaveLength(1)
      expect(plugin.timedReminders("periodic")[0]?.text).toContain("Ship the release")
      expect(plugin.timedReminders("periodic")[0]?.text).toContain("Stay on track")
      yield* plugin.emit("session.execution.started")
      yield* TestClock.adjust(GoalPlugin.REMINDER_INTERVAL)
      expect(plugin.timedReminders("periodic")).toHaveLength(2)
      expect(plugin.goal()?.rounds).toBe(0)
      yield* plugin.command("pause")
      yield* TestClock.adjust(GoalPlugin.REMINDER_INTERVAL)
      expect(plugin.timedReminders("periodic")).toHaveLength(2)
      yield* plugin.command("resume")
      yield* TestClock.adjust(GoalPlugin.REMINDER_INTERVAL)
      expect(plugin.timedReminders("periodic")).toHaveLength(3)
      yield* plugin.command("clear")
      yield* TestClock.adjust(GoalPlugin.REMINDER_INTERVAL)
      expect(plugin.timedReminders("periodic")).toHaveLength(3)
    }),
  )

  it.effect("nudges a parent after a minute waiting on a subagent even when the child is progressing", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      const background: SessionIdle["background"] = [
        { kind: "subagent", sessionID, childSessionID: child, agent: "build", description: "Run CI" },
      ]
      yield* plugin.idle(background)
      yield* plugin.emit("session.execution.succeeded")
      yield* TestClock.adjust(Duration.seconds(45))
      yield* plugin.step(child)
      yield* TestClock.adjust(Duration.seconds(14))
      expect(plugin.timedReminders("waiting")).toHaveLength(0)
      yield* TestClock.adjust(Duration.seconds(1))
      expect(plugin.timedReminders("waiting")).toHaveLength(1)
      expect(plugin.timedReminders("waiting")[0]?.text).toContain("Do not procrastinate")
      expect(plugin.goal()).toMatchObject({ status: "active", rounds: 0 })
      yield* plugin.emit("session.execution.started")
      yield* plugin.idle(background)
      yield* plugin.emit("session.execution.succeeded")
      yield* plugin.command("pause")
      yield* TestClock.adjust(GoalPlugin.BACKGROUND_WAIT_LIMIT)
      expect(plugin.timedReminders("waiting")).toHaveLength(1)
    }),
  )

  it.effect("never overwrites what the user did after the loop decided", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      const initialSynthetics = plugin.synthetics.length
      yield* plugin.emit("session.execution.succeeded")
      yield* plugin.command("pause")

      // The wait was decided on the active goal; the user's pause cancels it and wins.
      yield* TestClock.adjust(GoalPlugin.WAIT_LIMIT)
      expect(plugin.goal()).toMatchObject({ status: "paused", reason: "Paused by the user" })
      expect(plugin.synthetics).toHaveLength(initialSynthetics)
    }),
  )

  it.effect("recovers from session.execution.failed with exponential backoff and resets after a step ends", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      const initialSynthetics = plugin.synthetics.length

      // 1st failure: retries after RETRY_BASE (5s).
      yield* plugin.fail("upstream 503")
      yield* TestClock.adjust(Duration.subtract(GoalPlugin.RETRY_BASE, Duration.seconds(1)))
      expect(plugin.synthetics).toHaveLength(initialSynthetics)
      yield* TestClock.adjust(Duration.seconds(1))
      expect(plugin.goal()).toMatchObject({
        status: "active",
        rounds: 1,
        stalls: 1,
        reason: "Recovering after session error: upstream 503",
      })
      expect(plugin.synthetics).toHaveLength(initialSynthetics + 1)
      expect(plugin.synthetics.at(-1)?.text).toContain("Recover immediately from the error.")

      // 2nd consecutive failure: backs off to 2 * RETRY_BASE (10s).
      yield* plugin.emit("session.execution.started")
      yield* plugin.fail("still 503")
      yield* TestClock.adjust(GoalPlugin.RETRY_BASE)
      expect(plugin.synthetics).toHaveLength(initialSynthetics + 1)
      yield* TestClock.adjust(GoalPlugin.RETRY_BASE)
      expect(plugin.goal()).toMatchObject({ status: "active", rounds: 2, stalls: 2 })
      expect(plugin.synthetics).toHaveLength(initialSynthetics + 2)

      // Completing a step resets the backoff counter back to RETRY_BASE (5s).
      yield* plugin.emit("session.execution.started")
      yield* plugin.step(sessionID, "session.step.ended")
      yield* plugin.fail("fresh error")
      yield* TestClock.adjust(GoalPlugin.RETRY_BASE)
      expect(plugin.goal()).toMatchObject({ status: "active", rounds: 3, stalls: 3 })
      expect(plugin.synthetics).toHaveLength(initialSynthetics + 3)
    }),
  )

  it.effect("retries a failed recovery message without advancing the goal until it is admitted", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      const initialSynthetics = plugin.synthetics.length
      plugin.failNextSynthetic()
      yield* plugin.fail("temporary execution failure")
      yield* TestClock.adjust(GoalPlugin.RETRY_BASE)
      expect(plugin.goal()).toMatchObject({ status: "active", rounds: 0 })
      expect(plugin.synthetics).toHaveLength(initialSynthetics)
      yield* TestClock.adjust(Duration.times(GoalPlugin.RETRY_BASE, 2))
      expect(plugin.goal()).toMatchObject({ status: "active", rounds: 1, stalls: 1 })
      expect(plugin.synthetics).toHaveLength(initialSynthetics + 1)
    }),
  )

  it.effect("cancels pending failure recovery on user interrupt", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      yield* plugin.command("Ship the release")
      const initialSynthetics = plugin.synthetics.length

      yield* plugin.fail("transient failure")
      yield* plugin.interrupt("user")
      yield* TestClock.adjust(GoalPlugin.RETRY_MAX)

      expect(plugin.goal()).toMatchObject({ status: "paused", reason: "Stopped by the user" })
      expect(plugin.synthetics).toHaveLength(initialSynthetics)
    }),
  )

  it.effect("serves the goal over RPC and publishes every change", () =>
    Effect.gen(function* () {
      const plugin = yield* run()
      expect(yield* plugin.get()).toBeNull()

      yield* plugin.command("Ship the release")
      yield* plugin.command("pause")
      expect(yield* plugin.get()).toMatchObject({ objective: "Ship the release", status: "paused" })
      yield* plugin.command("clear")

      expect(yield* plugin.get()).toBeNull()
      expect(plugin.changed).toMatchObject([
        { sessionID, goal: { objective: "Ship the release", status: "active" } },
        { sessionID, goal: { status: "paused", reason: "Paused by the user" } },
        { sessionID, goal: null },
      ])
    }),
  )
})
