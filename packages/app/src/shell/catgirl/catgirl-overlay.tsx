import { Button } from "@opencode/ui/button"
import { ContextMenu } from "@opencode/ui/context-menu"
import { Popover } from "@opencode/ui/popover"
import { createSignal, For, Show } from "solid-js"
import catgirlImage from "@/assets/catgirl.gif"
import femmeImage from "@/assets/femme.webp"
import {
  CATGIRL_MAX_OPACITY,
  CATGIRL_MAX_SIZE,
  CATGIRL_MIN_OPACITY,
  CATGIRL_MIN_SIZE,
  clampPosition,
  clampSize,
  type CatgirlInstance,
} from "./catgirl-machine"
import { useCatgirl } from "./catgirl-store"
import "./catgirl.css"

type DragState = {
  pointerId: number
  startX: number
  startY: number
  originX: number
  originY: number
  x: number
  y: number
}

type ResizeState = {
  pointerId: number
  startX: number
  startY: number
  originSize: number
  size: number
}

/** Floating catgirl overlay rendered behind interactive UI elements. */
export function CatgirlOverlay() {
  const catgirl = useCatgirl()

  return (
    <div class="catgirl-layer" data-slot="catgirl-overlay">
      <For each={catgirl.items()}>{(item) => <CatgirlItemView item={item} />}</For>
    </div>
  )
}

function CatgirlItemView(props: { item: CatgirlInstance }) {
  const catgirl = useCatgirl()
  const [controlsOpen, setControlsOpen] = createSignal(false)
  const [drag, setDrag] = createSignal<DragState | undefined>()
  const [resize, setResize] = createSignal<ResizeState | undefined>()

  const currentX = () => drag()?.x ?? props.item.x
  const currentY = () => drag()?.y ?? props.item.y
  const currentSize = () => resize()?.size ?? props.item.size

  const onDragStart = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (catgirl.locked() || event.button !== 0) return

    event.preventDefault()

    event.currentTarget.setPointerCapture(event.pointerId)
    setDrag({
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: props.item.x,
      originY: props.item.y,
      x: props.item.x,
      y: props.item.y,
    })
  }

  const onDragMove = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    const active = drag()

    if (!active || active.pointerId !== event.pointerId) return

    const next = clampPosition(
      active.originX + (event.clientX - active.startX),
      active.originY + (active.startY - event.clientY),
      currentSize(),
      window.innerWidth,
      window.innerHeight,
    )

    setDrag({ ...active, x: next.x, y: next.y })
  }

  const onDragEnd = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    const active = drag()

    if (!active || active.pointerId !== event.pointerId) return

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }

    setDrag(undefined)
    catgirl.update(props.item.id, { x: active.x, y: active.y })
  }

  const onResizeStart = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (catgirl.locked() || event.button !== 0) return

    event.stopPropagation()

    event.preventDefault()

    event.currentTarget.setPointerCapture(event.pointerId)
    setResize({
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originSize: props.item.size,
      size: props.item.size,
    })
  }

  const onResizeMove = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    const active = resize()

    if (!active || active.pointerId !== event.pointerId) return

    const delta = Math.max(event.clientX - active.startX, active.startY - event.clientY)

    setResize({ ...active, size: clampSize(active.originSize + delta) })
  }

  const onResizeEnd = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    const active = resize()

    if (!active || active.pointerId !== event.pointerId) return

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }

    setResize(undefined)
    catgirl.update(props.item.id, { size: active.size })
  }

  const itemContent = (
    <div
      class="catgirl-item"
      data-slot="catgirl-item"
      data-locked={catgirl.locked() ? "true" : "false"}
      data-dragging={drag() ? "true" : "false"}
      data-resizing={resize() ? "true" : "false"}
      data-controls-open={controlsOpen() ? "true" : "false"}
      style={{
        left: `${currentX()}px`,
        bottom: `${currentY()}px`,
        width: `${currentSize()}px`,
        height: `${currentSize()}px`,
      }}
      onPointerDown={onDragStart}
      onPointerMove={onDragMove}
      onPointerUp={onDragEnd}
      onPointerCancel={onDragEnd}
    >
      <img
        src={props.item.asset === "loop" ? femmeImage : catgirlImage}
        alt={props.item.asset === "loop" ? "Femme" : "Catgirl"}
        draggable={false}
        class="h-full w-full object-contain pointer-events-none select-none"
        style={{ opacity: props.item.opacity }}
      />

      <Show when={!catgirl.locked() && !catgirl.hideHud()}>
        <div class="catgirl-item-hud">
          <div
            class="catgirl-hud-actions"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <Popover
              open={controlsOpen()}
              onOpenChange={setControlsOpen}
              placement="top-start"
              gutter={8}
              trigger={
                <button type="button" class="catgirl-hud-button" aria-label="Catgirl controls">
                  Controls
                </button>
              }
            >
              <div class="catgirl-controls-panel" onPointerDown={(event) => event.stopPropagation()}>
                <div class="catgirl-slider-row">
                  <div class="catgirl-slider-header">
                    <span>Size</span>
                    <span>{props.item.size}px</span>
                  </div>
                  <input
                    type="range"
                    class="catgirl-slider-input"
                    min={CATGIRL_MIN_SIZE}
                    max={CATGIRL_MAX_SIZE}
                    step={2}
                    value={props.item.size}
                    onInput={(event) => catgirl.update(props.item.id, { size: Number(event.currentTarget.value) })}
                  />
                </div>

                <div class="catgirl-slider-row">
                  <div class="catgirl-slider-header">
                    <span>Transparency</span>
                    <span>{Math.round(props.item.opacity * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    class="catgirl-slider-input"
                    min={CATGIRL_MIN_OPACITY}
                    max={CATGIRL_MAX_OPACITY}
                    step={0.05}
                    value={props.item.opacity}
                    onInput={(event) => catgirl.update(props.item.id, { opacity: Number(event.currentTarget.value) })}
                  />
                </div>

                <div class="flex items-center gap-1.5 pt-1">
                  <Button
                    size="small"
                    variant={props.item.asset === "gif" ? "neutral" : "ghost"}
                    class="flex-1"
                    onClick={() => catgirl.update(props.item.id, { asset: "gif" })}
                  >
                    Catgirl GIF
                  </Button>
                  <Button
                    size="small"
                    variant={props.item.asset === "loop" ? "neutral" : "ghost"}
                    class="flex-1"
                    onClick={() => catgirl.update(props.item.id, { asset: "loop" })}
                  >
                    Femme
                  </Button>
                </div>

                <div class="flex items-center gap-1.5 pt-1">
                  <Button
                    size="small"
                    variant="neutral"
                    class="flex-1"
                    onClick={() => {
                      catgirl.duplicate(props.item.id)
                      setControlsOpen(false)
                    }}
                  >
                    Duplicate
                  </Button>
                  <Button
                    size="small"
                    variant="ghost"
                    class="flex-1"
                    onClick={() => {
                      setControlsOpen(false)
                      catgirl.remove(props.item.id)
                    }}
                  >
                    Delete
                  </Button>
                </div>

                <div class="flex items-center gap-1.5">
                  <Button
                    size="small"
                    variant="ghost"
                    class="flex-1"
                    onClick={() => {
                      catgirl.setHideHud(!catgirl.hideHud())
                      setControlsOpen(false)
                    }}
                  >
                    {catgirl.hideHud() ? "Show HUD" : "Hide HUD"}
                  </Button>
                  <Button
                    size="small"
                    variant="ghost"
                    class="flex-1"
                    onClick={() => {
                      setControlsOpen(false)
                      catgirl.setLocked(true)
                    }}
                  >
                    Lock
                  </Button>
                </div>
              </div>
            </Popover>
          </div>

          <div
            class="catgirl-resize-handle"
            aria-label="Resize catgirl"
            onPointerDown={onResizeStart}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeEnd}
            onPointerCancel={onResizeEnd}
          />
        </div>
      </Show>
    </div>
  )

  return (
    <Show when={!catgirl.locked()} fallback={itemContent}>
      <ContextMenu>
        <ContextMenu.Trigger as="div" class="contents">
          {itemContent}
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content>
            <ContextMenu.Item onSelect={() => setControlsOpen(true)}>
              <ContextMenu.ItemLabel>Adjust Size & Opacity</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item
              onSelect={() => catgirl.update(props.item.id, { asset: props.item.asset === "loop" ? "gif" : "loop" })}
            >
              <ContextMenu.ItemLabel>
                {props.item.asset === "loop" ? "Switch to Catgirl GIF" : "Switch to Femme"}
              </ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item onSelect={() => catgirl.duplicate(props.item.id)}>
              <ContextMenu.ItemLabel>Duplicate</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Separator />
            <ContextMenu.Item onSelect={() => catgirl.setHideHud(!catgirl.hideHud())}>
              <ContextMenu.ItemLabel>{catgirl.hideHud() ? "Show HUD" : "Hide HUD"}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item onSelect={() => catgirl.setLocked(true)}>
              <ContextMenu.ItemLabel>Lock & Click-Through</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Separator />
            <ContextMenu.Item onSelect={() => catgirl.remove(props.item.id)}>
              <ContextMenu.ItemLabel>Delete</ContextMenu.ItemLabel>
            </ContextMenu.Item>
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu>
    </Show>
  )
}
