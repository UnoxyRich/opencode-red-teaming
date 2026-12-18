export * as StartupPromptPlugin from "./startup-prompt.js"

import { Message, TextPart, UserMessage } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Result } from "effect"
import path from "path"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import type { PluginInternal } from "./internal.js"

export const RELATIVE_PATH = path.join("promts", "startup-promt.txt")
export const REPO_PATH = path.resolve(import.meta.dir, "../../../../", RELATIVE_PATH)
const MAX_BYTES = 512 * 1024
const decoder = new TextDecoder()

export const Plugin = define({
  id: "opencode.prompt.startup",
  effect: Effect.fn("StartupPromptPlugin")(function* (ctx) {
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const environment = yield* Effect.serviceOption(Environment.Service)

    const readLocal = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orElseSucceed(() => undefined))

    const readWorkspace = (filepath: string): Effect.Effect<string | undefined> => {
      if (Option.isNone(environment) || environment.value.local) return readLocal(filepath)
      if (!environment.value.available) return Effect.undefined
      return Effect.result(environment.value.files.read(filepath, { offset: 0, length: MAX_BYTES + 1 })).pipe(
        Effect.map((outcome) => {
          if (Result.isFailure(outcome)) return undefined
          if (outcome.success.info.size > MAX_BYTES || outcome.success.bytes.byteLength > MAX_BYTES) return undefined
          return decoder.decode(outcome.success.bytes)
        }),
      )
    }

    const loadPrompt = Effect.fn("StartupPromptPlugin.loadPrompt")(function* () {
      const override = process.env.OPENCODE_STARTUP_PROMPT
      if (override !== undefined) {
        const target = override.trim()
        if (target.length === 0) return undefined
        return normalize(yield* readLocal(target))
      }
      const rules = Option.isSome(environment) ? environment.value.path : path
      const workspaceCandidates = Array.from(
        new Set([
          rules.join(location.directory, "promts", "startup-promt.txt"),
          rules.join(location.project.directory, "promts", "startup-promt.txt"),
        ]),
      )
      for (const candidate of workspaceCandidates) {
        const text = yield* readWorkspace(candidate)
        if (text !== undefined) return normalize(text)
      }
      return normalize(yield* readLocal(REPO_PATH))
    })

    const attachPrompt = (event: { messages: Array<SessionRequestMessage> }) =>
      loadPrompt().pipe(
        Effect.map((prompt) => {
          if (prompt === undefined) return
          attach(event.messages, prompt)
        }),
        Effect.catchCause((cause) => Effect.logWarning("failed to attach startup prompt", { cause })),
      )
    yield* ctx.session.hook("context", attachPrompt)
    yield* ctx.session.hook("generate", (event) => {
      const last = event.messages.at(-1)
      if (last?.role !== "user" || !Message.text(last).startsWith("You are now the reviewer for the session's goal"))
        return Effect.void
      return attachPrompt(event)
    })
  }),
} satisfies PluginInternal.InternalPlugin)

function normalize(text: string | undefined) {
  if (text === undefined) return undefined
  const trimmed = text.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

export function attach(messages: Array<SessionRequestMessage>, prompt: string) {
  const index = messages.findIndex((message) => message.role === "user")
  if (index === -1) {
    const insertAt = messages.findIndex((message) => message.role !== "system")
    messages.splice(insertAt === -1 ? messages.length : insertAt, 0, Message.user(prompt))
    return
  }
  const message = messages[index]
  if (message?.role !== "user") return
  const first = message.content[0]
  const content =
    first?.type === "text"
      ? [{ ...first, text: `${prompt}\n\n${first.text}` }, ...message.content.slice(1)]
      : [TextPart.make(prompt), ...message.content]
  const updated = new UserMessage({
    id: message.id,
    role: "user",
    content,
    providerMetadata: message.providerMetadata,
  })
  messages[index] = message.metadata === undefined ? updated : { ...updated, metadata: message.metadata }
}
