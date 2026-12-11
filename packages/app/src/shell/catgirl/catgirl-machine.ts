export type CatgirlAsset = "gif" | "loop"

export type CatgirlInstance = {
  id: string
  asset: CatgirlAsset
  x: number
  y: number
  size: number
  opacity: number
}

export const CATGIRL_MIN_SIZE = 48

export const CATGIRL_MAX_SIZE = 400

export const CATGIRL_DEFAULT_SIZE = 128

export const CATGIRL_MIN_OPACITY = 0.1

export const CATGIRL_MAX_OPACITY = 1

export const CATGIRL_DEFAULT_OPACITY = 1

export const CATGIRL_DEFAULT_X = 16

export const CATGIRL_DEFAULT_Y = 16

export const CATGIRL_DEFAULT_ASSET: CatgirlAsset = "gif"

const DUPLICATE_OFFSET = 24

/** Clamps a catgirl size in pixels to the supported range. */
export function clampSize(size: number) {
  if (!Number.isFinite(size)) return CATGIRL_DEFAULT_SIZE

  return Math.min(Math.max(Math.round(size), CATGIRL_MIN_SIZE), CATGIRL_MAX_SIZE)
}

/** Clamps a catgirl opacity to [0.1, 1.0] rounded to two decimal places. */
export function clampOpacity(opacity: number) {
  if (!Number.isFinite(opacity)) return CATGIRL_DEFAULT_OPACITY

  return Math.round(Math.min(Math.max(opacity, CATGIRL_MIN_OPACITY), CATGIRL_MAX_OPACITY) * 100) / 100
}

/** Clamps bottom-left coordinates so the entire catgirl stays inside the viewport. */
export function clampPosition(x: number, y: number, size: number, viewportWidth: number, viewportHeight: number) {
  const maxX = Math.max(0, Math.floor(viewportWidth - size))
  const maxY = Math.max(0, Math.floor(viewportHeight - size))
  const safeX = Number.isFinite(x) ? Math.round(x) : CATGIRL_DEFAULT_X
  const safeY = Number.isFinite(y) ? Math.round(y) : CATGIRL_DEFAULT_Y

  return {
    x: Math.min(Math.max(0, safeX), maxX),
    y: Math.min(Math.max(0, safeY), maxY),
  }
}

/** Creates a default bottom-left catgirl instance. */
export function createDefaultCatgirl(id: string, asset: CatgirlAsset = CATGIRL_DEFAULT_ASSET): CatgirlInstance {
  return {
    id,
    asset,
    x: CATGIRL_DEFAULT_X,
    y: CATGIRL_DEFAULT_Y,
    size: CATGIRL_DEFAULT_SIZE,
    opacity: CATGIRL_DEFAULT_OPACITY,
  }
}

/** Duplicates an existing catgirl instance with a visible offset inside the viewport. */
export function duplicateCatgirl(
  source: CatgirlInstance,
  id: string,
  viewportWidth: number,
  viewportHeight: number,
): CatgirlInstance {
  const maxX = Math.max(0, Math.floor(viewportWidth - source.size))
  const maxY = Math.max(0, Math.floor(viewportHeight - source.size))
  const nextX = source.x + DUPLICATE_OFFSET <= maxX ? source.x + DUPLICATE_OFFSET : source.x - DUPLICATE_OFFSET
  const nextY = source.y + DUPLICATE_OFFSET <= maxY ? source.y + DUPLICATE_OFFSET : source.y - DUPLICATE_OFFSET
  const position = clampPosition(nextX, nextY, source.size, viewportWidth, viewportHeight)

  return {
    id,
    asset: source.asset,
    x: position.x,
    y: position.y,
    size: clampSize(source.size),
    opacity: clampOpacity(source.opacity),
  }
}

/** Removes a catgirl instance by id. */
export function removeCatgirl(items: readonly CatgirlInstance[], id: string) {
  return items.filter((item) => item.id !== id)
}

/** Updates a catgirl instance by id while clamping size, opacity, and viewport position. */
export function updateCatgirl(
  items: readonly CatgirlInstance[],
  id: string,
  patch: Partial<Omit<CatgirlInstance, "id">>,
  viewportWidth: number,
  viewportHeight: number,
) {
  return items.map((item) => {
    if (item.id !== id) return item

    const size = patch.size !== undefined ? clampSize(patch.size) : item.size

    const opacity = patch.opacity !== undefined ? clampOpacity(patch.opacity) : item.opacity

    const position = clampPosition(
      patch.x !== undefined ? patch.x : item.x,
      patch.y !== undefined ? patch.y : item.y,
      size,
      viewportWidth,
      viewportHeight,
    )

    return {
      id: item.id,
      asset: patch.asset ?? item.asset,
      x: position.x,
      y: position.y,
      size,
      opacity,
    }
  })
}
