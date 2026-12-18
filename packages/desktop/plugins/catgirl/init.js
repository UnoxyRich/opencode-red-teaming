const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const defaults = () => ({
    locked: false,
    hideHud: false,
    items: [{ id: "default", asset: "gif", x: 16, y: 16, size: 128, opacity: 1 }],
});
const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));
const title = (asset) => asset === "loop" ? "Femme" : "Catgirl";

module.exports = plugin.defineWindow((ctx) => {
    const store = ctx.GetService("Store").Value("overlays", defaults());
    const Images = ctx.GetService("Images");
    const Popover = ctx.GetService("Popover");
    const changed = ctx.CreateSignal();
    const animations = {};
    const drags = new Map();
    let bounds = { width: 1280, height: 800 };
    let hovered;
    let selected;
    let motion = true;

    function save(patch) {
        store.Set({ ...store.Get(), ...patch });
    }

    function position(item) {
        const size = clamp(item.size, 48, 400);
        return { ...item, size, x: clamp(item.x, 0, bounds.width - size), y: clamp(item.y, 0, bounds.height - size) };
    }

    function update(id, patch) {
        save({ items: store.Get().items.map((item) => item.id === id ? position({ ...item, ...patch }) : item) });
    }

    function add(asset, source) {
        const items = store.Get().items;
        const base = source || items[items.length - 1] || defaults().items[0];
        const next = position({
            ...base,
            id: "catgirl-" + Date.now() + "-" + Math.random().toString(36).slice(2),
            asset: asset || base.asset,
            x: base.x + (items.length ? 24 : 0),
            y: base.y + (items.length ? 24 : 0),
        });
        save({ items: [...items, next] });
    }

    function remove(id) {
        save({ items: store.Get().items.filter((item) => item.id !== id) });
    }

    // Rune's image nodes take individual images. Keep only one sequence per asset
    // and respect the original frame timing and the user's reduced-motion preference.
    function stop(asset) {
        const animation = animations[asset];
        if (!animation) return;
        if (animation.timer != null) task.cancel(animation.timer);
        delete animations[asset];
    }

    function tick(asset) {
        const animation = animations[asset];
        if (!animation || !motion) return;
        animation.timer = task.delay(animation.frames[animation.index][0] / 1000, () => {
            animation.index = (animation.index + 1) % animation.frames.length;
            changed.Fire();
            tick(asset);
        });
    }

    function syncAnimations() {
        const items = store.Get().items;
        for (const asset of ["gif", "loop"]) {
            if (!items.some((item) => item.asset === asset)) {
                stop(asset);
                continue;
            }
            if (animations[asset]) continue;
            const frames = asset === "gif" ? require("./frames-gif") : require("./frames-loop");
            animations[asset] = { frames, index: 0, timer: null };
            // Source loads are shared by the image cache. Preload frames off the UI thread.
            for (const frame of frames) Images.Load(String(frame[1]));
            tick(asset);
        }
    }
    store.Changed.Connect(syncAnimations);
    ctx.Disposing.Connect(() => { stop("gif"); stop("loop"); });
    syncAnimations();

    function drag(item, resize) {
        return (event) => {
            const key = item.id + (resize ? ":resize" : ":move");
            if (event.phase === "down") drags.set(key, item);
            const origin = drags.get(key);
            if (!origin) return;
            if (event.cancelled) update(item.id, origin);
            else if (event.phase === "move" || event.phase === "up") {
                const dx = event.dx || 0, dy = event.dy || 0;
                update(item.id, resize ? { size: origin.size + (Math.abs(dx) > Math.abs(dy) ? dx : -dy) } : { x: origin.x + dx, y: origin.y - dy });
            }
            if (event.phase === "up") drags.delete(key);
        };
    }

    const button = (text, run) => ui.button({ text, onPress: run });
    function controls(item) {
        return ui.col({ gap: 8, pad: 8, w: "full" }, [
            ui.row({ gap: 4 }, [
                button("Duplicate", () => add(item.asset, item)),
                button("Remove", () => { remove(item.id); Popover.Close(); }),
            ]),
            button(item.asset === "gif" ? "Switch to Femme" : "Switch to Catgirl", () => update(item.id, { asset: item.asset === "gif" ? "loop" : "gif" })),
            ui.slider({ label: "Opacity", min: 0.1, max: 1, step: 0.05, value: item.opacity,
                onChange: (event) => update(item.id, { opacity: clamp(event.numberValue ?? item.opacity, 0.1, 1) }) }),
            ui.slider({ label: "Size", min: 48, max: 400, step: 1, value: item.size,
                onChange: (event) => update(item.id, { size: event.numberValue ?? item.size }) }),
            ui.row({ gap: 4 }, [
                button("Hide HUD", () => { save({ hideHud: true }); Popover.Close(); }),
                button("Lock", () => { save({ locked: true }); Popover.Close(); }),
            ]),
        ]);
    }

    ctx.AddPopover({
        id: "controls", title: "Companion controls", width: 240,
        render: (view, props) => {
            const item = store.Get().items.find((item) => item.id === props.data?.id);
            return item ? controls(item) : null;
        },
    });

    ctx.AddSlot({
        id: "companions",
        at: "window.overlay",
        render: (view, props) => {
            if (props.width && props.height) bounds = { width: props.width, height: props.height };
            if (motion === view.reducedMotion) {
                motion = !view.reducedMotion;
                for (const asset of Object.keys(animations)) {
                    const animation = animations[asset];
                    if (animation.timer != null) task.cancel(animation.timer);
                    animation.index = 0;
                    if (motion) tick(asset);
                }
            }
            changed.Version();
            const { locked, hideHud, items } = store.Get();
            if (!items.length) return null;
            return ui.box({ w: "full", h: "full" }, items.map((raw) => {
                const item = position(raw);
                const animation = animations[item.asset];
                if (!animation) return null;
                const active = !locked && !hideHud && (hovered === item.id || (selected === item.id && Popover.IsOpen("controls")));
                const interactive = locked ? {} : {
                    onDrag: drag(item, false),
                    onHover: (event) => { hovered = event.entered ? item.id : undefined; changed.Fire(); },
                };
                return ui.box({
                    key: item.id, w: item.size, h: item.size, pin: { left: item.x, bottom: item.y },
                    ...interactive, ...(active ? { border: "border-weak", borderWidth: 1 } : {}),
                }, [
                    ui.image({ w: "full", h: "full", fit: "contain", opacity: item.opacity,
                        src: animation.frames[animation.index][1], label: title(item.asset) }),
                    active && ui.box({ w: 18, h: 18, pin: { right: 0, top: 0 }, fill: "surface-3", radius: 4, onDrag: drag(item, true), label: "Resize companion" }),
                    active && ui.button({
                        key: item.id + "-controls", text: "Controls", size: "small", pin: { left: 0, bottom: 0 },
                        onPress: () => {
                            selected = item.id;
                            Popover.Toggle({ id: "controls", anchorKey: item.id + "-controls", side: "top", data: { id: item.id } });
                        },
                    }),
                ]);
            }));
        },
    });

    /** @type {Array<[string, string, () => void]>} */
    const commands = [
        ["add", "Add Catgirl", () => add("gif")],
        ["addLoop", "Add Femme", () => add("loop")],
        ["toggleLock", "Toggle Lock & Click-Through", () => save({ locked: !store.Get().locked })],
        ["toggleHud", "Toggle HUD", () => save({ hideHud: !store.Get().hideHud })],
        ["reset", "Reset to Default", () => store.Set(defaults())],
        ["clear", "Remove All", () => save({ items: [] })],
    ];
    for (const [id, text, run] of commands) ctx.AddCommand({ id, title: "Catgirl: " + text, group: "View", run });
    ctx.AddSettingsPage({
        id: "appearance",
        title: "Catgirl Overlay",
        render: () => {
            const state = store.Get();
            return ui.col({ gap: 8 }, [
                ui.settingsRow({ id: "add", title: "Companions", description: "Add, duplicate, or reset the floating companions." },
                    ui.row({ gap: 4 }, [button("Add Catgirl", () => add("gif")), button("Add Femme", () => add("loop")), button("Reset", () => store.Set(defaults()))])),
                ui.settingsRow({ id: "lock", title: "Lock & Click-Through" }, ui.switch({ checked: state.locked, onChange: (e) => save({ locked: e.checked }) })),
                ui.settingsRow({ id: "hud", title: "Hide Catgirl HUD" }, ui.switch({ checked: state.hideHud, onChange: (e) => save({ hideHud: e.checked }) })),
                button("Remove All", () => save({ items: [] })),
                ...state.items.map((item, index) => ui.settingsRow({ id: item.id, title: title(item.asset) + " " + (index + 1) },
                    ui.row({ gap: 4 }, [button("Duplicate", () => add(item.asset, item)), button("Remove", () => remove(item.id))]))),
            ]);
        },
    });
});
