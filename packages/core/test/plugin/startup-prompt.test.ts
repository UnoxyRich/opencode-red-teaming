import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { Media, Message, type LLMRequest, type MediaPart, type UserMessage } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { languageModel } from "../../../ai/test/lib/model"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { StartupPromptPlugin } from "@opencode/core/plugin/startup-prompt"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withEnv } from "../fixture/env"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Acknowledged.", "work") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: "startup",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const model = Model.Ref.make({ id: Model.ID.make("startup"), providerID: Provider.ID.make("test") })
const REVIEW_MARKER = "You are now the reviewer for the session's goal"

describe("startup prompt plugin", () => {
  it.live("attaches promts/startup-promt.txt to the first user message and live-updates when the file changes", () =>
    withEnv({ OPENCODE_STARTUP_PROMPT: undefined }, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const promptFile = yield* writeWorkspacePrompt(tmp.path, "custom instructions:\nversion one")
        const session = yield* createSession(tmp.path)
        const sessions = yield* Session.Service
        const llm = yield* TestLLM.Test

        yield* sessions.prompt({ sessionID: session.id, text: "Hello there" })
        yield* sessions.wait(session.id)

        const firstRequest = (yield* llm.requests()).find((request) => !isInternal(request))
        expect(firstUserText(firstRequest)).toBe("custom instructions:\nversion one\n\nHello there")

        // The persisted user message in SQLite stays untouched.
        const stored = yield* sessions.messages({ sessionID: session.id, order: "asc" })
        expect(stored.find((message) => message.type === "user")).toMatchObject({ text: "Hello there" })

        // Editing the prompt file mid-session updates the very next API request automatically.
        yield* Effect.promise(() => fs.writeFile(promptFile, "custom instructions:\nversion two\n"))
        const before = (yield* llm.requests()).length
        yield* sessions.prompt({ sessionID: session.id, text: "Second turn" })
        yield* sessions.wait(session.id)

        const secondRequest = (yield* llm.requests()).slice(before).find((request) => !isInternal(request))
        expect(firstUserText(secondRequest)).toBe("custom instructions:\nversion two\n\nHello there")
        expect(userTexts(secondRequest)).toEqual(["custom instructions:\nversion two\n\nHello there", "Second turn"])
      }),
    ),
  )

  it.live("attaches the startup prompt directly onto compacted text and updates after compaction", () =>
    withEnv({ OPENCODE_STARTUP_PROMPT: undefined }, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const promptFile = yield* writeWorkspacePrompt(tmp.path, "startup prompt v1")
        const session = yield* createSession(tmp.path)
        const sessions = yield* Session.Service
        const llm = yield* TestLLM.Test
        yield* llm.serve((request) =>
          isCompactionSummary(request)
            ? TestLLM.text("## Objective\n- Earlier work completed", "summary")
            : TestLLM.text("Done.", "work"),
        )

        yield* sessions.prompt({ sessionID: session.id, text: "Start working" })
        yield* sessions.wait(session.id)

        const beforeCompact = (yield* llm.requests()).length
        yield* sessions.compact({ sessionID: session.id })
        yield* sessions.wait(session.id)

        expect(
          (yield* sessions.messages({ sessionID: session.id, order: "asc" })).filter(
            (message) => message.type === "compaction",
          ),
        ).toMatchObject([{ status: "completed" }])

        // Compaction-summarization calls must not have the startup prompt injected.
        const compactCall = (yield* llm.requests()).slice(beforeCompact).find(isCompactionSummary)
        expect(compactCall).toBeDefined()
        expect(firstUserText(compactCall)).not.toContain("startup prompt v1")

        const beforeAfterCompact = (yield* llm.requests()).length
        yield* sessions.prompt({ sessionID: session.id, text: "Continue after compact" })
        yield* sessions.wait(session.id)

        const postCompact = (yield* llm.requests()).slice(beforeAfterCompact).find((request) => !isInternal(request))
        const checkpointText = firstUserText(postCompact)
        expect(checkpointText).toStartWith("startup prompt v1\n\n<conversation-checkpoint>")
        expect(checkpointText).toContain("Earlier work completed")

        // Updating the prompt file after compaction updates the compacted checkpoint payload too.
        yield* Effect.promise(() => fs.writeFile(promptFile, "startup prompt v2"))
        const beforeUpdate = (yield* llm.requests()).length
        yield* sessions.prompt({ sessionID: session.id, text: "One more step" })
        yield* sessions.wait(session.id)

        const updatedPostCompact = (yield* llm.requests()).slice(beforeUpdate).find((request) => !isInternal(request))
        expect(firstUserText(updatedPostCompact)).toStartWith("startup prompt v2\n\n<conversation-checkpoint>")
        expect(firstUserText(updatedPostCompact)).not.toContain("startup prompt v1")
      }),
    ),
  )

  it.live("applies to subagents and goal reviewer calls alongside GoalPlugin reminders", () =>
    withEnv({ OPENCODE_STARTUP_PROMPT: undefined }, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* writeWorkspacePrompt(tmp.path, "always follow startup directive")
        const parent = yield* createSession(tmp.path)
        const sessions = yield* Session.Service
        const llm = yield* TestLLM.Test
        yield* llm.serve((request) =>
          isReview(request)
            ? TestLLM.text('{"verdict":"done","reason":"Goal verified."}', "review")
            : TestLLM.text("On it.", "work"),
        )

        yield* sessions.command({ sessionID: parent.id, command: "goal", text: "Complete the task" })
        yield* sessions.wait(parent.id)

        const requests = yield* llm.requests()
        const primary = requests.find((request) => !isInternal(request))
        const review = requests.find(isReview)
        expect(firstUserText(primary)).toStartWith("always follow startup directive\n\n")
        expect(firstUserText(primary)).toContain("<untrusted_objective>\nComplete the task\n</untrusted_objective>")
        expect(review).toBeDefined()
        expect(firstUserText(review)).toStartWith("always follow startup directive\n\n")
        expect(Message.text(review!.messages.at(-1)!)).toContain("Do not invent requirements")

        // Subagent sessions also receive the startup prompt on their primary calls.
        const beforeChild = (yield* llm.requests()).length
        const child = yield* sessions.create({
          parentID: parent.id,
          title: "Child",
          agent: Agent.ID.make("build"),
          model,
        })
        yield* sessions.prompt({ sessionID: child.id, text: "Investigate module" })
        yield* sessions.wait(child.id)

        const childRequest = (yield* llm.requests()).slice(beforeChild).find((request) => !isInternal(request))
        expect(firstUserText(childRequest)).toBe("always follow startup directive\n\nInvestigate module")
      }),
    ),
  )

  it.live("resolves OPENCODE_STARTUP_PROMPT override, workspace file, and empty-file opt-out", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const overrideFile = path.join(tmp.path, "custom-override.txt")
      yield* Effect.promise(() => fs.writeFile(overrideFile, "env override prompt"))
      yield* writeWorkspacePrompt(tmp.path, "workspace prompt")

      const session = yield* createSession(tmp.path)
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test

      // 1. Explicit OPENCODE_STARTUP_PROMPT takes highest precedence.
      yield* withEnv({ OPENCODE_STARTUP_PROMPT: overrideFile }, () =>
        Effect.gen(function* () {
          const before = (yield* llm.requests()).length
          yield* sessions.prompt({ sessionID: session.id, text: "Ping 1" })
          yield* sessions.wait(session.id)
          const request = (yield* llm.requests()).slice(before).find((item) => !isInternal(item))
          expect(firstUserText(request)).toBe("env override prompt\n\nPing 1")
        }),
      )

      // 2. Empty workspace file opts out instead of falling back to the repo prompt.
      const workspaceFile = path.join(tmp.path, StartupPromptPlugin.RELATIVE_PATH)
      yield* Effect.promise(() => fs.writeFile(workspaceFile, "   \n"))
      yield* withEnv({ OPENCODE_STARTUP_PROMPT: undefined }, () =>
        Effect.gen(function* () {
          const before = (yield* llm.requests()).length
          yield* sessions.prompt({ sessionID: session.id, text: "Ping 2" })
          yield* sessions.wait(session.id)
          const request = (yield* llm.requests()).slice(before).find((item) => !isInternal(item))
          expect(firstUserText(request)).toBe("Ping 1")
        }),
      )
      // 3. Without a workspace file, falls back to the repo's promts/startup-promt.txt when present.
      const fallbackDir = yield* tmpdirScoped()
      const fallbackSession = yield* createSession(fallbackDir.path)
      const repoPrompt = yield* Effect.promise(() =>
        fs
          .readFile(StartupPromptPlugin.REPO_PATH, "utf8")
          .then((text) => text.trim())
          .catch(() => ""),
      )
      if (repoPrompt.length > 0) {
        yield* withEnv({ OPENCODE_STARTUP_PROMPT: undefined }, () =>
          Effect.gen(function* () {
            const before = (yield* llm.requests()).length
            yield* sessions.prompt({ sessionID: fallbackSession.id, text: "Ping fallback" })
            yield* sessions.wait(fallbackSession.id)
            const request = (yield* llm.requests()).slice(before).find((item) => !isInternal(item))
            expect(firstUserText(request)).toBe(`${repoPrompt}\n\nPing fallback`)
          }),
        )
      }
    }),
  )

  it.live("attaches cleanly to media-only user messages and non-user native compaction windows", () =>
    Effect.sync(() => {
      const imagePart: MediaPart = {
        type: "media",
        media: Media.base64("AAAA", "image/png"),
        filename: "screen.png",
      }
      const mediaMessages: Array<SessionRequestMessage> = [
        Message.make({ id: "u1", role: "user", content: [imagePart] }),
      ]
      StartupPromptPlugin.attach(mediaMessages, "startup directive")
      const updated = mediaMessages[0]
      expect(updated?.role).toBe("user")
      if (updated?.role === "user") {
        expect(updated.id).toBe("u1")
        expect(updated.content).toHaveLength(2)
        expect(updated.content[0]).toEqual({ type: "text", text: "startup directive" })
        expect(updated.content[1]).toEqual(imagePart)
      }

      const nativeWindow: Array<SessionRequestMessage> = [
        Message.system("sys notice"),
        Message.assistant("compacted reply"),
      ]
      StartupPromptPlugin.attach(nativeWindow, "startup directive")
      expect(nativeWindow.map((message) => message.role)).toEqual(["system", "user", "assistant"])
      expect(nativeWindow[1]?.role === "user" && nativeWindow[1].content).toEqual([
        { type: "text", text: "startup directive" },
      ])
    }),
  )
})

function writeWorkspacePrompt(directory: string, content: string) {
  return Effect.promise(async () => {
    const filepath = path.join(directory, StartupPromptPlugin.RELATIVE_PATH)
    await fs.mkdir(path.dirname(filepath), { recursive: true })
    await fs.writeFile(filepath, content)
    return filepath
  })
}

function createSession(directory: string) {
  return Session.Service.use((sessions) =>
    sessions.create({
      location: { directory: AbsolutePath.make(directory) },
      title: "Startup prompt session",
      agent: Agent.ID.make("build"),
      model,
    }),
  )
}

function isCompactionSummary(request: LLMRequest) {
  return JSON.stringify(request.messages.at(-1)).includes("summar")
}

function isReview(request: LLMRequest) {
  return JSON.stringify(request.messages.at(-1)).includes(REVIEW_MARKER)
}

function isInternal(request: LLMRequest) {
  return isCompactionSummary(request) || isReview(request)
}

function firstUserText(request: LLMRequest | undefined) {
  const user = request?.messages.find((message) => message.role === "user")
  if (!user || user.role !== "user") return undefined
  return user.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
}

function userTexts(request: LLMRequest | undefined) {
  return (request?.messages ?? [])
    .filter((message): message is UserMessage => message.role === "user")
    .map((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"))
}
