// One observer and one lifecycle listener pair for the entire viewport. The video element
// stays mounted for native controls; only attach its source while it can be seen.
type Watch = { visible: boolean; sync: () => void };
const watches = new Map<HTMLVideoElement, Watch>();
let observer: IntersectionObserver | undefined;
const syncAll = () => watches.forEach(watch => watch.sync());

export function attachVisibleVideo(element: HTMLVideoElement, source: string) {
    if (!watches.size) {
        document.addEventListener("visibilitychange", syncAll);
        document.addEventListener("fullscreenchange", syncAll);
        if (typeof IntersectionObserver !== "undefined") {
            observer = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    const watch = watches.get(entry.target as HTMLVideoElement);
                    if (!watch) continue;
                    watch.visible = entry.isIntersecting;
                    watch.sync();
                }
            });
        }
    }
    let position = 0;
    let attached = false;
    const detach = () => {
        if (!attached) return;
        attached = false;
        position = element.currentTime;
        element.pause();
        element.removeAttribute("src");
        element.load();
    };
    const resume = () => {
        if (attached && position > 0 && position < element.duration) element.currentTime = position;
    };
    const sync = () => {
        const protectedPlayer = document.fullscreenElement === element || document.pictureInPictureElement === element;
        if (!protectedPlayer && (!watch.visible || document.hidden)) return detach();
        if (!attached) {
            attached = true;
            element.src = source;
        }
    };
    const watch: Watch = { visible: !observer, sync };
    watches.set(element, watch);
    element.addEventListener("loadedmetadata", resume);
    element.addEventListener("leavepictureinpicture", sync);
    observer?.observe(element);
    sync();
    return () => {
        observer?.unobserve(element);
        watches.delete(element);
        element.removeEventListener("loadedmetadata", resume);
        element.removeEventListener("leavepictureinpicture", sync);
        detach();
        if (!watches.size) {
            observer?.disconnect();
            observer = undefined;
            document.removeEventListener("visibilitychange", syncAll);
            document.removeEventListener("fullscreenchange", syncAll);
        }
    };
}
