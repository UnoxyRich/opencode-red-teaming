import { createSimpleContext } from "@opencode/ui/context"
import { Schema } from "effect"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { Persistence } from "@/runtime/persistence/schema"
import {
  CATGIRL_DEFAULT_ASSET,
  CATGIRL_DEFAULT_OPACITY,
  CATGIRL_DEFAULT_SIZE,
  CATGIRL_DEFAULT_X,
  CATGIRL_DEFAULT_Y,
  createDefaultCatgirl,
  duplicateCatgirl,
  removeCatgirl,
  updateCatgirl,
  type CatgirlAsset,
  type CatgirlInstance,
} from "./catgirl-machine"

const CatgirlAssetSchema = Schema.Literals(["gif", "loop"])

const CatgirlItemSchema = Persistence.struct({
  id: Schema.String,
  asset: Persistence.fallback(CatgirlAssetSchema, () => CATGIRL_DEFAULT_ASSET),
  x: Persistence.fallback(Schema.Number, () => CATGIRL_DEFAULT_X),
  y: Persistence.fallback(Schema.Number, () => CATGIRL_DEFAULT_Y),
  size: Persistence.fallback(Schema.Number, () => CATGIRL_DEFAULT_SIZE),
  opacity: Persistence.fallback(Schema.Number, () => CATGIRL_DEFAULT_OPACITY),
})

const CatgirlStateSchema = Persistence.struct({
  locked: Persistence.fallback(Schema.Boolean, () => false),
  hideHud: Persistence.fallback(Schema.Boolean, () => false),
  items: Persistence.array(CatgirlItemSchema),
})

function nextId() {
  const generated = globalThis.crypto?.randomUUID?.()

  if (generated) return generated

  return `catgirl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function viewport() {
  if (typeof window === "undefined") return { width: 1280, height: 800 }

  return { width: window.innerWidth, height: window.innerHeight }
}

export const { use: useCatgirl, provider: CatgirlProvider } = createSimpleContext({
  name: "Catgirl",
  gate: false,
  init: () => {
    const [store, setStore, , ready] = persisted(Persist.global("catgirl.overlays"), CatgirlStateSchema, {
      locked: false,
      hideHud: false,
      items: [createDefaultCatgirl("default")],
    })

    const add = (asset?: CatgirlAsset) => {
      const bounds = viewport()
      const last = store.items[store.items.length - 1]
      const nextAsset = asset ?? last?.asset ?? CATGIRL_DEFAULT_ASSET

      const item = last
        ? { ...duplicateCatgirl(last, nextId(), bounds.width, bounds.height), asset: nextAsset }
        : createDefaultCatgirl(nextId(), nextAsset)

      setStore("items", [...store.items, item])
    }

    const duplicate = (id: string) => {
      const source = store.items.find((item) => item.id === id)

      if (!source) return

      const bounds = viewport()
      setStore("items", [...store.items, duplicateCatgirl(source, nextId(), bounds.width, bounds.height)])
    }

    const remove = (id: string) => {
      setStore("items", removeCatgirl(store.items, id))
    }

    const update = (id: string, patch: Partial<Omit<CatgirlInstance, "id">>) => {
      const bounds = viewport()
      setStore("items", updateCatgirl(store.items, id, patch, bounds.width, bounds.height))
    }

    const setLocked = (locked: boolean) => {
      setStore("locked", locked)
    }

    const setHideHud = (hideHud: boolean) => {
      setStore("hideHud", hideHud)
    }

    const clear = () => {
      setStore("items", [])
    }

    const reset = () => {
      setStore("locked", false)
      setStore("hideHud", false)
      setStore("items", [createDefaultCatgirl("default")])
    }

    return {
      ready,
      items: () => store.items,
      locked: () => store.locked,
      hideHud: () => store.hideHud,
      add,
      duplicate,
      remove,
      update,
      setLocked,
      setHideHud,
      clear,
      reset,
    }
  },
})
